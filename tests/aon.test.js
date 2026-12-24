import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildSearchBody,
    createAonService,
    parseSearchParams,
    toEntry,
    toSummary,
} from '../server/aon.js';
import { GET } from '../api/aon.js';

const FIREBALL = {
    name: 'Fireball',
    type: 'Spell',
    category: 'spell',
    level: 3,
    rarity: 'common',
    trait: ['Concentrate', 'Fire', 'Manipulate'],
    summary: 'An explosion of fire in an area burns creatures.',
    source: ['Player Core'],
    source_raw: ['Player Core pg. 331'],
    release_date: '2023-11-15',
    url: '/Spells.aspx?ID=1530',
    legacy_id: ['spell-119'],
    tradition: ['Arcane', 'Primal'],
};

const jsonResponse = (body, init = {}) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
});

const searchAnswer = (hits = [{ _id: 'spell-1530', _source: FIREBALL }], total = { value: hits.length, relation: 'eq' }) => (
    jsonResponse({ hits: { total, hits } })
);

// A stand-in for the site: records every call and answers from a queue or a function.
function makeUpstream(answer = () => searchAnswer()) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        return answer(calls.length);
    };
    return { calls, fetchImpl };
}

function makeService({ answer, env = {}, startTime = 1_000_000 } = {}) {
    const upstream = makeUpstream(answer);
    const clock = { time: startTime };
    const service = createAonService({ fetchImpl: upstream.fetchImpl, now: () => clock.time, env });
    const ask = (query, extra = {}) => service.handle({
        method: 'GET',
        searchParams: new URLSearchParams(query),
        headers: {},
        ...extra,
    });
    return { ...upstream, clock, service, ask };
}

test('search sends the site\'s own text query and maps hits to the app shape', async () => {
    const { calls, ask } = makeService();
    const result = await ask('op=search&q=fireball');

    assert.equal(result.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://elasticsearch.aonprd.com/aon/_search');
    assert.equal(calls[0].init.method, 'POST');

    const { bool } = calls[0].body.query.function_score.query;
    assert.equal(bool.should.length, 8);
    assert.equal(bool.minimum_should_match, 1);
    assert.deepEqual(bool.should[0], { match_phrase_prefix: { 'name.sayt': { query: 'fireball' } } });
    assert.ok(bool.must_not.some((clause) => clause.exists?.field === 'remaster_id'));
    assert.deepEqual(calls[0].body._source, { excludes: ['text', '*markdown'] });
    assert.equal(calls[0].body.size, 20);
    assert.equal(calls[0].body.from, 0);
    assert.deepEqual(calls[0].body.sort, ['_score', '_doc']);

    assert.deepEqual(result.body, {
        source: 'archives-of-nethys',
        total: 1,
        totalIsLowerBound: false,
        offset: 0,
        limit: 20,
        results: [{
            id: 'spell-1530',
            name: 'Fireball',
            type: 'Spell',
            category: 'spell',
            level: 3,
            rarity: 'common',
            traits: ['Concentrate', 'Fire', 'Manipulate'],
            summary: 'An explosion of fire in an area burns creatures.',
            sources: ['Player Core pg. 331'],
            releaseDate: '2023-11-15',
            url: 'https://2e.aonprd.com/Spells.aspx?ID=1530',
            legacyIds: ['spell-119'],
            remasterIds: [],
        }],
    });
    assert.match(result.headers['Cache-Control'], /^public, /);
});

test('search splits several words the way the site does', () => {
    const body = buildSearchBody(parseSearchParams(new URLSearchParams('q=goblin  warrior')));
    const { should } = body.query.function_score.query.bool;
    assert.equal(should[0].match_phrase_prefix['name.sayt'].query, 'goblin warrior');
    assert.deepEqual(should[7].bool.must.map((clause) => clause.multi_match.query), ['goblin', 'warrior']);
});

test('search turns filters into index filters without a text query', async () => {
    const { calls, ask } = makeService();
    const result = await ask('op=search&category=spell&tradition=arcane,primal&trait=fire&trait=concentrate'
        + '&levelMin=1&levelMax=3&edition=all&sort=level&order=desc&limit=5&offset=10');

    assert.equal(result.status, 200);
    const { query, sort, from, size } = calls[0].body;
    assert.equal(query.function_score, undefined);
    assert.equal(query.bool.should, undefined);
    assert.deepEqual(query.bool.filter, [
        { terms: { category: ['spell'] } },
        { terms: { tradition: ['arcane', 'primal'] } },
        { term: { trait: 'fire' } },
        { term: { trait: 'concentrate' } },
        { range: { level: { gte: 1, lte: 3 } } },
    ]);
    assert.ok(!query.bool.must_not.some((clause) => clause.exists?.field === 'remaster_id'));
    assert.ok(!query.bool.must_not.some((clause) => clause.exists?.field === 'legacy_id'));
    assert.deepEqual(sort, [
        { level: { order: 'desc', missing: '_last' } },
        { 'name.keyword': { order: 'asc' } },
        '_doc',
    ]);
    assert.equal(from, 10);
    assert.equal(size, 5);
    assert.equal(result.body.offset, 10);
    assert.equal(result.body.limit, 5);
});

test('edition picks which half of a legacy and remaster pair is hidden', () => {
    const hidden = (query) => buildSearchBody(parseSearchParams(new URLSearchParams(query)))
        .query.function_score.query.bool.must_not
        .filter((clause) => clause.exists)
        .map((clause) => clause.exists.field);

    assert.deepEqual(hidden('q=fireball'), ['item_child_id', 'remaster_id']);
    assert.deepEqual(hidden('q=fireball&edition=legacy'), ['item_child_id', 'legacy_id']);
    assert.deepEqual(hidden('q=fireball&edition=all'), ['item_child_id']);
});

test('a single level is a one-level range and filter-only searches sort by name', () => {
    const params = parseSearchParams(new URLSearchParams('type=Creature&level=4'));
    assert.equal(params.levelMin, 4);
    assert.equal(params.levelMax, 4);
    assert.equal(params.sort, 'name');
    assert.deepEqual(buildSearchBody(params).sort, [{ 'name.keyword': { order: 'asc' } }, '_doc']);
});

test('bad search input is refused before the site is called', async () => {
    const { calls, ask } = makeService();
    const badQueries = [
        'op=search',
        'op=search&edition=all',
        `op=search&q=${'a'.repeat(101)}`,
        'op=search&q=one two three four five six seven eight nine',
        'op=search&q=fireball&edition=newest',
        'op=search&q=fireball&sort=price',
        'op=search&q=fireball&limit=0',
        'op=search&q=fireball&limit=101',
        'op=search&q=fireball&limit=abc',
        'op=search&q=fireball&offset=1990&limit=20',
        'op=search&q=fireball&levelMin=5&levelMax=2',
        'op=search&q=fireball&level=31',
        'op=search&type=a,b,c,d,e,f',
        `op=search&trait=${'x'.repeat(61)}`,
        'op=entry',
        'op=entry&id=Spell 1530',
        'op=entry&id=../_search',
        'op=delete&id=spell-1530',
        '',
    ];
    for (const query of badQueries) {
        const result = await ask(query);
        assert.equal(result.status, 400, query);
        assert.equal(typeof result.body.error, 'string', query);
        assert.equal(result.headers['Cache-Control'], 'no-store', query);
    }
    assert.equal(calls.length, 0);
});

test('entry returns the full entry and keeps the raw fields apart', async () => {
    const doc = { ...FIREBALL, text: 'Spell 3 Fireball', markdown: '<title>Fireball</title>', search_markdown: '<traits />', range: 500 };
    const { calls, ask } = makeService({
        answer: () => jsonResponse({ docs: [{ _id: 'spell-1530', found: true, _source: doc }] }),
    });
    const result = await ask('op=entry&id=spell-1530');

    assert.equal(result.status, 200);
    assert.equal(calls[0].url, 'https://elasticsearch.aonprd.com/aon/_mget');
    assert.deepEqual(calls[0].body, { docs: [{ _id: 'spell-1530' }] });

    const { entry } = result.body;
    assert.equal(result.body.source, 'archives-of-nethys');
    assert.equal(entry.id, 'spell-1530');
    assert.equal(entry.name, 'Fireball');
    assert.equal(entry.url, 'https://2e.aonprd.com/Spells.aspx?ID=1530');
    assert.deepEqual(entry.legacyIds, ['spell-119']);
    assert.equal(entry.text, 'Spell 3 Fireball');
    assert.equal(entry.markdown, '<title>Fireball</title>');
    assert.equal(entry.data.range, 500);
    assert.deepEqual(entry.data.tradition, ['Arcane', 'Primal']);
    assert.equal('text' in entry.data, false);
    assert.equal('markdown' in entry.data, false);
    assert.equal('search_markdown' in entry.data, false);
});

test('entry answers 404 for an unknown id and remembers that', async () => {
    const { calls, ask } = makeService({
        answer: () => jsonResponse({ docs: [{ _id: 'spell-0', found: false }] }),
    });
    const first = await ask('op=entry&id=spell-0');
    const second = await ask('op=entry&id=spell-0');
    assert.equal(first.status, 404);
    assert.equal(second.status, 404);
    assert.equal(first.headers['Cache-Control'], 'no-store');
    assert.equal(calls.length, 1);
});

test('summaries cope with missing fields and link legacy entries to their remaster', () => {
    assert.deepEqual(toSummary('spell-119', { name: 'Fireball', remaster_id: ['spell-1530'], url: 'https://elsewhere.example/x' }), {
        id: 'spell-119',
        name: 'Fireball',
        type: null,
        category: null,
        level: null,
        rarity: null,
        traits: [],
        summary: null,
        sources: [],
        releaseDate: null,
        url: null,
        legacyIds: [],
        remasterIds: ['spell-1530'],
    });
    assert.deepEqual(toEntry('x-1', {}).data, {});
});

test('repeat questions are answered from memory until they expire', async () => {
    const { calls, clock, ask } = makeService();
    await ask('op=search&q=fireball&trait=Fire,Concentrate');
    await ask('op=search&q=fireball&trait=concentrate&trait=fire');
    assert.equal(calls.length, 1);

    clock.time += 11 * 60 * 1000;
    await ask('op=search&q=fireball&trait=Fire,Concentrate');
    assert.equal(calls.length, 2);
});

test('identical questions that arrive together share one call', async () => {
    const { calls, ask } = makeService();
    const results = await Promise.all([ask('op=search&q=fireball'), ask('op=search&q=fireball'), ask('op=search&q=fireball')]);
    assert.deepEqual(results.map((result) => result.status), [200, 200, 200]);
    assert.equal(calls.length, 1);
});

test('calls to the site are rationed and the ration refills over time', async () => {
    const { calls, clock, ask } = makeService();
    for (let i = 0; i < 30; i += 1) {
        assert.equal((await ask(`op=search&q=word${i}`)).status, 200);
    }
    const refused = await ask('op=search&q=one-too-many');
    assert.equal(refused.status, 429);
    assert.equal(refused.headers['Retry-After'], '5');
    assert.equal(calls.length, 30);

    // Cached answers do not use the ration.
    assert.equal((await ask('op=search&q=word0')).status, 200);

    clock.time += 2000;
    assert.equal((await ask('op=search&q=one-too-many')).status, 200);
    assert.equal(calls.length, 31);
});

test('when the site says it is busy the route pauses its own calls', async () => {
    const { calls, clock, ask } = makeService({
        answer: (count) => (count === 1
            ? new Response('slow down', { status: 429, headers: { 'retry-after': '120' } })
            : searchAnswer()),
    });
    const busy = await ask('op=search&q=fireball');
    assert.equal(busy.status, 503);
    assert.equal(busy.headers['Retry-After'], '120');

    const paused = await ask('op=search&q=heal');
    assert.equal(paused.status, 503);
    assert.equal(calls.length, 1);

    clock.time += 121 * 1000;
    assert.equal((await ask('op=search&q=heal')).status, 200);
    assert.equal(calls.length, 2);
});

test('when the site refuses this server the route stops asking for a while', async () => {
    const { calls, clock, ask } = makeService({
        answer: (count) => (count === 1 ? new Response('forbidden', { status: 403 }) : searchAnswer()),
    });
    assert.equal((await ask('op=search&q=fireball')).status, 502);
    assert.equal((await ask('op=search&q=heal')).status, 503);
    assert.equal(calls.length, 1);

    clock.time += 601 * 1000;
    assert.equal((await ask('op=search&q=heal')).status, 200);
    assert.equal(calls.length, 2);
});

test('site failures become clear gateway errors and are not remembered', async () => {
    const broken = makeService({ answer: () => new Response('nope', { status: 500 }) });
    assert.equal((await broken.ask('op=search&q=fireball')).status, 502);
    assert.equal((await broken.ask('op=search&q=fireball')).status, 502);
    assert.equal(broken.calls.length, 2);

    const unreadable = makeService({ answer: () => new Response('<html>', { status: 200 }) });
    assert.equal((await unreadable.ask('op=search&q=fireball')).status, 502);

    const wrongShape = makeService({ answer: () => jsonResponse({ took: 1 }) });
    assert.equal((await wrongShape.ask('op=search&q=fireball')).status, 502);

    const offline = createAonService({
        fetchImpl: async () => { throw new TypeError('fetch failed'); },
        env: {},
    });
    const unreachable = await offline.handle({ searchParams: new URLSearchParams('op=search&q=fireball') });
    assert.equal(unreachable.status, 502);

    const slow = createAonService({
        fetchImpl: async () => { throw new DOMException('The operation timed out', 'TimeoutError'); },
        env: {},
    });
    const timedOut = await slow.handle({ searchParams: new URLSearchParams('op=search&q=fireball') });
    assert.equal(timedOut.status, 504);
    assert.equal(timedOut.headers['Cache-Control'], 'no-store');
});

test('the route refuses other sites\' pages, other methods, and everything when switched off', async () => {
    const { calls, ask } = makeService();
    const crossSite = await ask('op=search&q=fireball', { headers: new Headers({ 'sec-fetch-site': 'cross-site' }) });
    assert.equal(crossSite.status, 403);
    const crossSiteExpress = await ask('op=search&q=fireball', { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSiteExpress.status, 403);
    const sameOrigin = await ask('op=search&q=fireball', { headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal(sameOrigin.status, 200);

    const post = await ask('op=search&q=fireball', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.Allow, 'GET');

    const off = makeService({ env: { AON_LIVE: 'off' } });
    const refused = await off.ask('op=search&q=fireball');
    assert.equal(refused.status, 503);
    assert.equal(off.calls.length, 0);
    assert.equal(calls.length, 1);
});

test('nothing about the caller is passed on to the site', async () => {
    const { calls, ask } = makeService({ env: { AON_USER_AGENT: 'example-app/1.0' } });
    await ask('op=search&q=fireball', {
        headers: { cookie: 'session=secret', authorization: 'Bearer secret', 'x-forwarded-for': '203.0.113.7' },
    });
    assert.deepEqual(calls[0].init.headers, {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'example-app/1.0',
    });

    const plain = makeService();
    await plain.ask('op=search&q=fireball');
    assert.equal('user-agent' in plain.calls[0].init.headers, false);
});

test('the hosted function answers with a web Response', async () => {
    const response = await GET(new Request('https://app.example/api/aon?op=search'));
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal(typeof (await response.json()).error, 'string');
});
