'use strict';
// Movie votes. Routes (under /api/votes):
//   GET  -> { votes: { "<key>": { up: n, down: n } } }
//   POST { key, from, to }  from / to are null, "up" or "down".
//        Moves one vote: takes one off "from" (if set) and adds one to "to" (if set).
//        The browser sends the change it made; each browser keeps its own vote in localStorage.
//
// Storage: the same Upstash Redis as the Least Count game (see api/cards.js).

const KEY_RE = /^(tmdb:\d{1,12}|title:.{1,200})$/;
const DIRS = [null, 'up', 'down'];

function json(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
}

function envFirst(names) {
    for (const n of names) if (process.env[n]) return process.env[n];
    return '';
}

async function redis(command) {
    const url = envFirst(['UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL', 'PRADEEP_KOTHAKOTA_VERCEL_UPSTASH_REDIS_KV_REST_API_URL']);
    const token = envFirst(['UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_TOKEN', 'PRADEEP_KOTHAKOTA_VERCEL_UPSTASH_REDIS_KV_REST_API_TOKEN']);
    if (!url || !token) throw Object.assign(new Error('Storage is not configured.'), { status: 503 });
    const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.error) throw new Error('Storage error: ' + (body.error || r.status));
    return body.result;
}

function pairsToObject(flat) {
    const out = {};
    for (let i = 0; i + 1 < (flat || []).length; i += 2) out[flat[i]] = Number(flat[i + 1]);
    return out;
}

async function readBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
}

module.exports = async (req, res) => {
    try {
        if (req.method === 'GET') {
            const [up, down] = await Promise.all([redis(['HGETALL', 'mv:up']), redis(['HGETALL', 'mv:down'])]);
            const u = pairsToObject(up), d = pairsToObject(down);
            const votes = {};
            Object.keys(u).concat(Object.keys(d)).forEach((k) => {
                votes[k] = { up: Math.max(0, u[k] || 0), down: Math.max(0, d[k] || 0) };
            });
            return json(res, 200, { votes });
        }

        if (req.method === 'POST') {
            const body = await readBody(req);
            const key = body.key, from = body.from ?? null, to = body.to ?? null;
            if (typeof key !== 'string' || !KEY_RE.test(key)) return json(res, 400, { error: 'bad_key' });
            if (!DIRS.includes(from) || !DIRS.includes(to)) return json(res, 400, { error: 'bad_dir' });
            if (from) await redis(['HINCRBY', 'mv:' + from, key, '-1']);
            if (to) await redis(['HINCRBY', 'mv:' + to, key, '1']);
            return json(res, 200, { ok: true });
        }

        res.setHeader('Allow', 'GET, POST');
        return json(res, 405, { error: 'method' });
    } catch (err) {
        return json(res, err.status || 500, { error: 'server', message: err.message });
    }
};
