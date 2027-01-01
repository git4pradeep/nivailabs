'use strict';
// Site visit counts. Routes (under /api/visits):
//   POST { page }        -> adds one visit for that page today. Page is a path such as "/movies.html".
//   GET  ?days=30        -> { days: { "YYYY-MM-DD": { "/movies.html": n, ... } }, total: { "/movies.html": n } }
// Only page paths are stored: no IP address, no cookie, no user details.
//
// Storage: the same Upstash Redis as the other APIs (see api/cards.js).

const PATH_RE = /^\/[A-Za-z0-9_\-\/.]{0,100}$/;
const MAX_DAYS = 90;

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

function dayString(offset) {
    const d = new Date(Date.now() - offset * 86400000);
    return d.toISOString().slice(0, 10);
}

async function readBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
}

module.exports = async (req, res) => {
    try {
        if (req.method === 'POST') {
            const body = await readBody(req);
            const page = typeof body.page === 'string' ? body.page : '';
            if (!PATH_RE.test(page)) return json(res, 400, { error: 'bad_page' });
            await redis(['HINCRBY', 'visits:' + dayString(0), page, '1']);
            return json(res, 200, { ok: true });
        }

        if (req.method === 'GET') {
            const url = new URL(req.url, 'http://x');
            const days = Math.min(MAX_DAYS, Math.max(1, parseInt(url.searchParams.get('days') || '30', 10) || 30));
            const keys = [];
            for (let i = 0; i < days; i++) keys.push(dayString(i));
            const results = await Promise.all(keys.map((d) => redis(['HGETALL', 'visits:' + d])));
            const out = {}, total = {};
            keys.forEach((d, i) => {
                const counts = pairsToObject(results[i]);
                if (Object.keys(counts).length) out[d] = counts;
                Object.keys(counts).forEach((p) => { total[p] = (total[p] || 0) + counts[p]; });
            });
            return json(res, 200, { days: out, total });
        }

        res.setHeader('Allow', 'GET, POST');
        return json(res, 405, { error: 'method' });
    } catch (err) {
        return json(res, err.status || 500, { error: 'server', message: err.message });
    }
};
