'use strict';
// Game, quiz and personality test plays. Routes (under /api/plays):
//   POST { id, event: "start" }          -> one play of that item, and its last-played time
//   POST { id, event: "end", secs }      -> adds active seconds to that item (the browser sends this)
//   POST { id, event: "start", token }   -> the token (from sign-in, optional) names the player who started it
//   GET                                   -> { items: [{ id, name, plays, last, secs, lastBy }] } for every item
// Only numbered items in GAMES are accepted. No IP address, cookie or user detail is stored.
//
// Storage: the same Upstash Redis as the other APIs (see api/visits.js).

const GAMES = {
    '101': 'Trivia General',
    '102': 'Team Trivia · Telugu movies & songs',
    '103': 'Family Games · for kids and parents',
    '104': 'Countries Mix',
    '105': 'Spot the Flaw',
    '106': 'Trivia Challenge',
    '201': 'In-Between',
    '202': 'Least Count with friends',
    '203': 'Dots and Boxes',
    '204': 'Vaikuntapali',
    '205': 'Ashta Chamma',
    '206': 'Puli Meka',
    '207': 'Dadi',
    '208': 'Rangoli',
    '301': 'IQ Test',
    '302': 'Which Indian Political Leader Are You?',
    '303': 'Left or Right?',
    '304': '16 Personality Types',
    '305': 'Which Job Suits You?',
};
const auth = require('../lib/auth');
const MAX_SECS = 4 * 60 * 60; // one report covers at most four hours of active time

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
    for (let i = 0; i + 1 < (flat || []).length; i += 2) out[flat[i]] = flat[i + 1];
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
        if (req.method === 'POST') {
            const body = await readBody(req);
            const id = typeof body.id === 'string' ? body.id : '';
            if (!Object.prototype.hasOwnProperty.call(GAMES, id)) return json(res, 400, { error: 'bad_id' });
            const key = 'plays:' + id;
            if (body.event === 'start') {
                await redis(['HINCRBY', key, 'plays', '1']);
                await redis(['HSET', key, 'last', String(Date.now())]);
                // the signed-in player who started it, if any (an anonymous play clears the name)
                const who = body.token ? await auth.sessionUser({ headers: { authorization: 'Bearer ' + body.token } }) : null;
                await redis(['HSET', key, 'lastBy', who || '']);
                return json(res, 200, { ok: true });
            }
            if (body.event === 'end') {
                const secs = Math.floor(Number(body.secs));
                if (!Number.isFinite(secs) || secs <= 0) return json(res, 200, { ok: true });
                await redis(['HINCRBY', key, 'secs', String(Math.min(secs, MAX_SECS))]);
                return json(res, 200, { ok: true });
            }
            return json(res, 400, { error: 'bad_event' });
        }

        if (req.method === 'GET') {
            const ids = Object.keys(GAMES);
            const results = await Promise.all(ids.map((id) => redis(['HGETALL', 'plays:' + id])));
            const items = ids.map((id, i) => {
                const f = pairsToObject(results[i]);
                return { id, name: GAMES[id], plays: Number(f.plays || 0), last: Number(f.last || 0), secs: Number(f.secs || 0), lastBy: f.lastBy || '' };
            });
            return json(res, 200, { items });
        }

        res.setHeader('Allow', 'GET, POST');
        return json(res, 405, { error: 'method' });
    } catch (err) {
        return json(res, err.status || 500, { error: 'server', message: err.message });
    }
};
