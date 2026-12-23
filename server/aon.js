// Live lookups against Archives of Nethys (https://2e.aonprd.com).
//
// The site keeps its rules data in a search index that its own pages query
// from the browser. That index refuses requests coming from other websites'
// pages, so the app has to ask from the server. This module is that server
// side. It has two callers: server/index.js (local dev server) and
// api/aon.js (the function the hosted app runs).
//
// The answers use this app's own shape, not the Foundry pf2e format, so they
// stay valid if the offline catalog source changes.
//
// Archives of Nethys publishes no API and no terms for automated access. Keep
// this gentle: answers are cached, calls to the site are rationed, nothing
// about the caller is passed on, and AON_LIVE=off switches the route off.

const AON_SITE_URL = 'https://2e.aonprd.com';
const AON_INDEX_URL = 'https://elasticsearch.aonprd.com/aon';
const SOURCE = 'archives-of-nethys';

const MAX_QUERY_LENGTH = 100;
const MAX_QUERY_WORDS = 8;
const MAX_FILTER_VALUES = 5;
const MAX_FILTER_VALUE_LENGTH = 60;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const MAX_WINDOW = 2000;
const MIN_LEVEL = -1;
const MAX_LEVEL = 30;

const UPSTREAM_TIMEOUT_MS = 8000;
const UPSTREAM_BURST = 30;
const UPSTREAM_REFILL_PER_SECOND = 1;
const UPSTREAM_DEFAULT_PAUSE_SECONDS = 60;
const UPSTREAM_MAX_PAUSE_SECONDS = 600;

const SEARCH_TTL_MS = 10 * 60 * 1000;
const ENTRY_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 300;

const SEARCH_CACHE_CONTROL = 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400';
const ENTRY_CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800';

// A value matches when the entry has any of the given values.
const ANY_OF_FILTERS = ['type', 'category', 'tradition', 'rarity'];
// An entry must carry every given trait.
const ALL_OF_FILTERS = ['trait'];
const EDITIONS = ['remaster', 'legacy', 'all'];
const SORTS = ['relevance', 'name', 'level'];
const ORDERS = ['asc', 'desc'];
const ENTRY_ID_PATTERN = /^[a-z][a-z0-9-]{0,79}$/;

export class AonError extends Error {
    constructor(status, message, headers = {}) {
        super(message);
        this.name = 'AonError';
        this.status = status;
        this.headers = headers;
    }
}

function readList(searchParams, name) {
    const seen = new Set();
    const values = [];
    for (const raw of searchParams.getAll(name)) {
        for (const part of raw.split(',')) {
            const value = part.trim().replace(/\s+/g, ' ');
            if (!value) continue;
            if (value.length > MAX_FILTER_VALUE_LENGTH) {
                throw new AonError(400, `A ${name} value can be at most ${MAX_FILTER_VALUE_LENGTH} characters long.`);
            }
            const key = value.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            values.push(value);
        }
    }
    if (values.length > MAX_FILTER_VALUES) {
        throw new AonError(400, `${name} takes at most ${MAX_FILTER_VALUES} values.`);
    }
    return values;
}

function readInt(searchParams, name, min, max, fallback) {
    const raw = searchParams.get(name);
    if (raw === null || raw.trim() === '') return fallback;
    if (!/^-?\d{1,6}$/.test(raw.trim())) {
        throw new AonError(400, `${name} must be a whole number.`);
    }
    const value = Number(raw);
    if (value < min || value > max) {
        throw new AonError(400, `${name} must be between ${min} and ${max}.`);
    }
    return value;
}

function readChoice(searchParams, name, choices, fallback) {
    const raw = searchParams.get(name);
    if (raw === null || raw.trim() === '') return fallback;
    const value = raw.trim().toLowerCase();
    if (!choices.includes(value)) {
        throw new AonError(400, `${name} must be one of: ${choices.join(', ')}.`);
    }
    return value;
}

// Turns the query string of a search request into checked, bounded values.
// Clients never send index query syntax. They only fill these fields.
export function parseSearchParams(searchParams) {
    const q = (searchParams.get('q') ?? '').trim().replace(/\s+/g, ' ');
    if (q.length > MAX_QUERY_LENGTH) {
        throw new AonError(400, `q can be at most ${MAX_QUERY_LENGTH} characters long.`);
    }
    if (q && q.split(' ').length > MAX_QUERY_WORDS) {
        throw new AonError(400, `q can have at most ${MAX_QUERY_WORDS} words.`);
    }

    const filters = {};
    for (const name of [...ANY_OF_FILTERS, ...ALL_OF_FILTERS]) {
        filters[name] = readList(searchParams, name);
    }

    const level = readInt(searchParams, 'level', MIN_LEVEL, MAX_LEVEL, null);
    let levelMin = readInt(searchParams, 'levelMin', MIN_LEVEL, MAX_LEVEL, null);
    let levelMax = readInt(searchParams, 'levelMax', MIN_LEVEL, MAX_LEVEL, null);
    if (level !== null) {
        levelMin = level;
        levelMax = level;
    }
    if (levelMin !== null && levelMax !== null && levelMin > levelMax) {
        throw new AonError(400, 'levelMin cannot be higher than levelMax.');
    }

    const hasFilter = Object.values(filters).some((values) => values.length > 0)
        || levelMin !== null
        || levelMax !== null;
    if (!q && !hasFilter) {
        throw new AonError(400, 'Give a search text in q, or at least one filter.');
    }

    const edition = readChoice(searchParams, 'edition', EDITIONS, 'remaster');
    const requestedSort = readChoice(searchParams, 'sort', SORTS, q ? 'relevance' : 'name');
    // Without a search text every hit scores the same, so fall back to names.
    const sort = !q && requestedSort === 'relevance' ? 'name' : requestedSort;
    const order = readChoice(searchParams, 'order', ORDERS, 'asc');
    const limit = readInt(searchParams, 'limit', 1, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE);
    const offset = readInt(searchParams, 'offset', 0, MAX_WINDOW, 0);
    if (offset + limit > MAX_WINDOW) {
        throw new AonError(400, `offset plus limit can be at most ${MAX_WINDOW}.`);
    }

    return { q, ...filters, levelMin, levelMax, edition, sort, order, limit, offset };
}

export function parseEntryId(searchParams) {
    const id = (searchParams.get('id') ?? '').trim();
    if (!ENTRY_ID_PATTERN.test(id)) {
        throw new AonError(400, 'id must look like "spell-1530".');
    }
    return id;
}

// The text clauses mirror what the site's own search bar sends, so ranking
// matches what people see on the site.
function buildTextClauses(q) {
    return [
        { match_phrase_prefix: { 'name.sayt': { query: q } } },
        { match_phrase_prefix: { 'legacy_name.sayt': { query: q } } },
        { match_phrase_prefix: { 'remaster_name.sayt': { query: q } } },
        { match_phrase_prefix: { 'text.sayt': { query: q, boost: 0.1 } } },
        { term: { name: q } },
        { term: { legacy_name: q } },
        { term: { remaster_name: q } },
        {
            bool: {
                must: q.split(' ').map((word) => ({
                    multi_match: {
                        query: word,
                        type: 'best_fields',
                        fields: ['name', 'legacy_name', 'remaster_name', 'text^0.1', 'trait_raw', 'type'],
                        fuzziness: 'auto',
                    },
                })),
            },
        },
    ];
}

function buildSort({ sort, order }) {
    if (sort === 'name') return [{ 'name.keyword': { order } }, '_doc'];
    if (sort === 'level') {
        return [{ level: { order, missing: '_last' } }, { 'name.keyword': { order: 'asc' } }, '_doc'];
    }
    return ['_score', '_doc'];
}

export function buildSearchBody(params) {
    const filter = [];
    for (const name of ANY_OF_FILTERS) {
        if (params[name].length > 0) filter.push({ terms: { [name]: params[name] } });
    }
    for (const name of ALL_OF_FILTERS) {
        for (const value of params[name]) filter.push({ term: { [name]: value } });
    }
    if (params.levelMin !== null || params.levelMax !== null) {
        const range = {};
        if (params.levelMin !== null) range.gte = params.levelMin;
        if (params.levelMax !== null) range.lte = params.levelMax;
        filter.push({ range: { level: range } });
    }

    // Same exclusions as the site: hidden entries, item bonus rows, and parent
    // items whose variants are listed on their own.
    const mustNot = [
        { term: { exclude_from_search: true } },
        { term: { category: 'item-bonus' } },
        { exists: { field: 'item_child_id' } },
    ];
    // A legacy entry that was reprinted points at its remaster through
    // remaster_id, and the remaster points back through legacy_id. Hiding
    // the entries that have the other edition's id leaves one of each pair.
    if (params.edition === 'remaster') mustNot.push({ exists: { field: 'remaster_id' } });
    if (params.edition === 'legacy') mustNot.push({ exists: { field: 'legacy_id' } });

    const bool = { filter, must_not: mustNot };
    let query = { bool };
    if (params.q) {
        bool.should = buildTextClauses(params.q);
        bool.minimum_should_match = 1;
        query = {
            function_score: {
                query: { bool },
                boost_mode: 'multiply',
                functions: [
                    { filter: { terms: { type: ['Ancestry', 'Class', 'Versatile Heritage'] } }, weight: 1.2 },
                    { filter: { terms: { type: ['Trait'] } }, weight: 1.05 },
                ],
            },
        };
    }

    return {
        query,
        from: params.offset,
        size: params.limit,
        sort: buildSort(params),
        _source: { excludes: ['text', '*markdown'] },
    };
}

function asList(value) {
    if (Array.isArray(value)) return value;
    return value === undefined || value === null || value === '' ? [] : [value];
}

// The short form of an entry, shared by search results and full entries.
// legacyIds and remasterIds name the same content in the other edition.
export function toSummary(id, doc) {
    return {
        id,
        name: doc.name ?? null,
        type: doc.type ?? null,
        category: doc.category ?? null,
        level: typeof doc.level === 'number' ? doc.level : null,
        rarity: doc.rarity ?? null,
        traits: asList(doc.trait),
        summary: doc.summary ?? null,
        sources: asList(doc.source_raw ?? doc.source),
        releaseDate: doc.release_date ?? null,
        url: typeof doc.url === 'string' && doc.url.startsWith('/') ? `${AON_SITE_URL}${doc.url}` : null,
        legacyIds: asList(doc.legacy_id),
        remasterIds: asList(doc.remaster_id),
    };
}

// A full entry: the short form, the readable text, and every other field
// the site holds for it under data. markdown is the site's own markup with
// custom tags. It is not HTML and must be converted or sanitized before it
// is shown.
export function toEntry(id, doc) {
    const data = { ...doc };
    delete data.text;
    delete data.markdown;
    delete data.search_markdown;
    return {
        ...toSummary(id, doc),
        text: doc.text ?? null,
        markdown: doc.markdown ?? null,
        data,
    };
}

function readHeader(headers, name) {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
    const value = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
}

// The index ignores letter case in filter values, and their order does not
// change the answer, so questions that only differ there share one cache slot.
function searchCacheKey(params) {
    const key = { ...params };
    for (const name of [...ANY_OF_FILTERS, ...ALL_OF_FILTERS]) {
        key[name] = params[name].map((value) => value.toLowerCase()).sort();
    }
    return `search:${JSON.stringify(key)}`;
}

function isSwitchedOff(env) {
    return ['off', 'false', '0', 'no'].includes(String(env?.AON_LIVE ?? '').trim().toLowerCase());
}

function pauseSeconds(response) {
    const seconds = Number(response.headers?.get?.('retry-after'));
    if (!Number.isFinite(seconds) || seconds <= 0) return UPSTREAM_DEFAULT_PAUSE_SECONDS;
    return Math.min(Math.ceil(seconds), UPSTREAM_MAX_PAUSE_SECONDS);
}

// fetchImpl, now and env can be replaced in tests. The cache and the ration
// live in memory, so each running server (or function instance) has its own.
export function createAonService({ fetchImpl = globalThis.fetch, now = Date.now, env = process.env } = {}) {
    const cache = new Map();
    const pending = new Map();
    let tokens = UPSTREAM_BURST;
    let lastRefill = now();
    let pausedUntil = 0;

    function takeToken() {
        const time = now();
        const elapsedSeconds = (time - lastRefill) / 1000;
        if (elapsedSeconds > 0) {
            tokens = Math.min(UPSTREAM_BURST, tokens + elapsedSeconds * UPSTREAM_REFILL_PER_SECOND);
            lastRefill = time;
        }
        if (tokens < 1) return false;
        tokens -= 1;
        return true;
    }

    async function callIndex(path, body) {
        const waitMs = pausedUntil - now();
        if (waitMs > 0) {
            throw new AonError(503, 'Archives of Nethys asked for a pause. Try again later.', {
                'Retry-After': String(Math.ceil(waitMs / 1000)),
            });
        }
        if (!takeToken()) {
            throw new AonError(429, 'Too many live lookups right now. Try again in a moment.', {
                'Retry-After': '5',
            });
        }

        const headers = { 'content-type': 'application/json', accept: 'application/json' };
        if (env?.AON_USER_AGENT) headers['user-agent'] = env.AON_USER_AGENT;

        let response;
        try {
            response = await fetchImpl(`${AON_INDEX_URL}${path}`, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            });
        } catch (err) {
            if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
                throw new AonError(504, 'Archives of Nethys took too long to answer.');
            }
            throw new AonError(502, 'Archives of Nethys could not be reached.');
        }

        if (response.status === 429 || response.status === 503) {
            const seconds = pauseSeconds(response);
            pausedUntil = now() + seconds * 1000;
            throw new AonError(503, 'Archives of Nethys is busy. Try again later.', {
                'Retry-After': String(seconds),
            });
        }
        if (response.status === 401 || response.status === 403) {
            // The site is turning this server away. Stop asking for a while
            // instead of knocking again on every lookup.
            pausedUntil = now() + UPSTREAM_MAX_PAUSE_SECONDS * 1000;
            throw new AonError(502, 'Archives of Nethys refused the request.');
        }
        if (!response.ok) {
            throw new AonError(502, `Archives of Nethys answered with status ${response.status}.`);
        }
        try {
            return await response.json();
        } catch {
            throw new AonError(502, 'Archives of Nethys sent an answer that could not be read.');
        }
    }

    function remember(key, value, ttlMs) {
        cache.delete(key);
        cache.set(key, { value, expires: now() + ttlMs });
        while (cache.size > MAX_CACHE_ENTRIES) {
            cache.delete(cache.keys().next().value);
        }
    }

    // Answers repeat questions from memory and lets identical questions that
    // arrive together share one call to the site.
    function cached(key, ttlMs, load) {
        const hit = cache.get(key);
        if (hit && hit.expires > now()) return Promise.resolve(hit.value);
        const running = pending.get(key);
        if (running) return running;
        const promise = (async () => {
            const value = await load();
            remember(key, value, ttlMs);
            return value;
        })().finally(() => pending.delete(key));
        pending.set(key, promise);
        return promise;
    }

    function search(params) {
        return cached(searchCacheKey(params), SEARCH_TTL_MS, async () => {
            const json = await callIndex('/_search', buildSearchBody(params));
            const hits = json?.hits?.hits;
            if (!Array.isArray(hits)) {
                throw new AonError(502, 'Archives of Nethys sent an answer that could not be read.');
            }
            return {
                source: SOURCE,
                total: json.hits.total?.value ?? hits.length,
                // The site stops counting at 10,000 hits.
                totalIsLowerBound: json.hits.total?.relation === 'gte',
                offset: params.offset,
                limit: params.limit,
                results: hits.map((hit) => toSummary(hit._id, hit._source ?? {})),
            };
        });
    }

    // Resolves to null when the site has no entry with this id.
    function getEntry(id) {
        return cached(`entry:${id}`, ENTRY_TTL_MS, async () => {
            const json = await callIndex('/_mget', { docs: [{ _id: id }] });
            const doc = json?.docs?.[0];
            if (!doc) {
                throw new AonError(502, 'Archives of Nethys sent an answer that could not be read.');
            }
            if (!doc.found || !doc._source) return null;
            return { source: SOURCE, entry: toEntry(doc._id ?? id, doc._source) };
        });
    }

    // One entry point for every caller. Never throws: problems come back as
    // a status with { error } in the body.
    async function handle(request) {
        const result = await answer(request);
        result.headers['X-Content-Type-Options'] = 'nosniff';
        return result;
    }

    async function answer({ method = 'GET', searchParams, headers } = {}) {
        try {
            if (String(method).toUpperCase() !== 'GET') {
                throw new AonError(405, 'Use GET.', { Allow: 'GET' });
            }
            if (isSwitchedOff(env)) {
                throw new AonError(503, 'Live Archives of Nethys lookups are switched off.');
            }
            // Browsers label requests that another website's page started.
            // Those are refused, so other sites cannot use this route from
            // their pages. Scripts can still call it. This is not a login.
            if (readHeader(headers, 'sec-fetch-site') === 'cross-site') {
                throw new AonError(403, 'This route only answers the app itself.');
            }

            const params = searchParams ?? new URLSearchParams();
            const op = (params.get('op') ?? '').trim().toLowerCase();
            if (op === 'search') {
                const body = await search(parseSearchParams(params));
                return { status: 200, headers: { 'Cache-Control': SEARCH_CACHE_CONTROL }, body };
            }
            if (op === 'entry') {
                const id = parseEntryId(params);
                const body = await getEntry(id);
                if (!body) throw new AonError(404, `Archives of Nethys has no entry "${id}".`);
                return { status: 200, headers: { 'Cache-Control': ENTRY_CACHE_CONTROL }, body };
            }
            throw new AonError(400, 'Set op to "search" or "entry".');
        } catch (err) {
            if (err instanceof AonError) {
                return {
                    status: err.status,
                    headers: { 'Cache-Control': 'no-store', ...err.headers },
                    body: { error: err.message },
                };
            }
            console.error('[AoN] Unexpected error:', err);
            return {
                status: 500,
                headers: { 'Cache-Control': 'no-store' },
                body: { error: 'The live lookup failed unexpectedly.' },
            };
        }
    }

    return { handle, search, getEntry };
}

const defaultService = createAonService();

export const handleAonRequest = (request) => defaultService.handle(request);

// Express adapter for the local dev server (server/index.js).
export async function aonExpressHandler(req, res) {
    const { searchParams } = new URL(req.originalUrl, 'http://localhost');
    const result = await handleAonRequest({ method: req.method, searchParams, headers: req.headers });
    res.status(result.status).set(result.headers).json(result.body);
}
