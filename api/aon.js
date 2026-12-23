// Hosted entry point for live Archives of Nethys lookups.
//
// The hosting platform turns each file in this root api/ folder into a
// server function, so this answers GET /api/aon in the deployed app. The local
// dev server answers the same address from server/index.js. Both call the
// shared logic in server/aon.js. See that file for the parameters.

import { handleAonRequest } from '../server/aon.js';

export async function GET(request) {
    const { searchParams } = new URL(request.url);
    const result = await handleAonRequest({
        method: 'GET',
        searchParams,
        headers: request.headers,
    });
    return Response.json(result.body, { status: result.status, headers: result.headers });
}
