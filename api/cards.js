'use strict';
// Least Count sessions. Routes (all under /api/cards):
//   POST ?a=create  { name }                  -> create a table, you are the host
//   POST ?a=join    { id, name, pid? }        -> join a table (lobby only), or rejoin with pid
//   POST ?a=start   { id, pid, v }            -> host starts the game (2 to 10 players)
//   POST ?a=act     { id, pid, v, type, ... } -> draw / discard / show / next
//   GET  ?a=state&id=...&pid=...              -> what this player can see
//
// Storage: Upstash Redis over its REST API. Needs a REST URL and token in the
// Vercel project settings (UPSTASH_REDIS_REST_URL / _TOKEN, or the KV_REST_API_* names).

const crypto = require('crypto');
const engine = require('../lib/cards-engine');

const TTL_SECONDS = 60 * 60 * 24 * 3; // a table is removed 3 days after its last change
const ID_RE = /^[a-f0-9]{32}$/;
const PID_RE = /^[a-f0-9]{24}$/;

function json(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
}

function fail(res, status, code, message) {
    json(res, status, { error: code, message });
}

// Vercel's Upstash integration names these variables differently depending on
// the store name, so accept any of the usual names.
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

async function loadSession(id) {
    const raw = await redis(['GET', 'lc:' + id]);
    return raw ? JSON.parse(raw) : null;
}

// Writes a new version of the session. Callers check s.v first, so two players
// cannot silently overwrite each other's move.
async function saveSession(s) {
    s.v += 1;
    await redis(['SET', 'lc:' + s.id, JSON.stringify(s), 'EX', String(TTL_SECONDS)]);
}

function cleanName(raw) {
    const name = String(raw || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 16);
    return name;
}

function parseBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string' && req.body.length) {
        try { return JSON.parse(req.body); } catch (e) { return null; }
    }
    return {};
}

function rng() { return crypto.randomInt(0, 2 ** 31) / 2 ** 31; }

module.exports = async (req, res) => {
    try {
        const url = new URL(req.url, 'https://nivailabs.online');
        const action = url.searchParams.get('a') || '';

        if (req.method === 'GET' && action === 'state') {
            const id = url.searchParams.get('id') || '';
            const pid = url.searchParams.get('pid') || '';
            if (!ID_RE.test(id)) return fail(res, 404, 'not_found', 'This table link is not valid.');
            const s = await loadSession(id);
            if (!s) return fail(res, 404, 'not_found', 'This table does not exist or has expired.');
            if (engine.enforceTimer(s, Date.now())) await saveSession(s);
            return json(res, 200, engine.viewFor(s, PID_RE.test(pid) ? pid : null));
        }

        if (req.method !== 'POST') return fail(res, 405, 'method', 'Use POST.');
        const body = parseBody(req);
        if (body === null) return fail(res, 400, 'bad_json', 'Request body is not valid JSON.');

        // Short join code: a friend types it on the one shared page instead of getting a long link.
        const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
        const newCode = () => Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');

        if (action === 'find') {
            const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const id = code ? await redis(['GET', 'lc:code:' + code]) : null;
            if (!id) return fail(res, 404, 'not_found', 'No table has that code. Check it with the host.');
            return json(res, 200, { id });
        }

        if (action === 'create') {
            const name = cleanName(body.name);
            if (!name) return fail(res, 400, 'name', 'Enter your name.');
            const id = crypto.randomBytes(16).toString('hex');
            const pid = crypto.randomBytes(12).toString('hex');
            const s = engine.createSession(id, pid, name, Date.now());
            s.v = 0;
            for (let i = 0; i < 5 && !s.code; i++) {
                const c = newCode();
                if (!(await redis(['GET', 'lc:code:' + c]))) {
                    await redis(['SET', 'lc:code:' + c, id, 'EX', String(TTL_SECONDS)]);
                    s.code = c;
                }
            }
            if (!s.code) return fail(res, 503, 'busy', 'Could not make a table code. Try again.');
            await saveSession(s);
            return json(res, 200, { id, pid, view: engine.viewFor(s, pid) });
        }

        const id = String(body.id || '');
        if (!ID_RE.test(id)) return fail(res, 404, 'not_found', 'This table link is not valid.');
        const s = await loadSession(id);
        if (!s) return fail(res, 404, 'not_found', 'This table does not exist or has expired.');

        // a player who ran out of time is dropped before anything else is processed
        if (engine.enforceTimer(s, Date.now())) await saveSession(s);

        if (action === 'join') {
            const existing = body.pid && PID_RE.test(body.pid) ? s.players.find(p => p.pid === body.pid) : null;
            if (existing) return json(res, 200, { pid: existing.pid, view: engine.viewFor(s, existing.pid) });
            if (s.status !== 'lobby') {
                // Game in progress: a player who lost their browser gets their seat back by typing the same name.
                const back = cleanName(body.name);
                const seat = s.players.find(p => p.name.toLowerCase() === back.toLowerCase());
                if (seat && seat.quit) return fail(res, 409, 'left', 'You left this game, so you cannot rejoin it.');
                if (seat) {
                    s.last = seat.name + ' is back at the table.';
                    await saveSession(s);
                    return json(res, 200, { pid: seat.pid, view: engine.viewFor(s, seat.pid) });
                }
                if (s.status === 'over') return fail(res, 409, 'over', 'This game is over.');
                // otherwise a new player joins late, below
            }
            if (s.players.length >= engine.MAX_PLAYERS) return fail(res, 409, 'full', 'This table is full (10 players).');
            const name = cleanName(body.name);
            if (!name) return fail(res, 400, 'name', 'Enter your name.');
            if (s.players.some(p => p.name.toLowerCase() === name.toLowerCase())) {
                return fail(res, 409, 'name_taken', 'Someone at this table already uses that name. Pick another.');
            }
            const pid = crypto.randomBytes(12).toString('hex');
            if (s.status === 'playing') engine.addLatePlayer(s, pid, name);
            else { engine.addPlayer(s, pid, name); s.last = name + ' joined the table.'; }
            await saveSession(s);
            return json(res, 200, { pid, view: engine.viewFor(s, pid) });
        }

        // Everything below needs a member and a current version.
        const pid = String(body.pid || '');
        if (!PID_RE.test(pid) || !s.players.some(p => p.pid === pid)) {
            return fail(res, 403, 'not_member', 'Join this table first.');
        }
        if (Number(body.v) !== s.v) {
            return json(res, 409, { error: 'stale', message: 'The table changed. Refreshing.', view: engine.viewFor(s, pid) });
        }

        if (action === 'start') {
            if (s.hostPid !== pid) return fail(res, 403, 'not_host', 'Only the host can start the game.');
            if (s.status !== 'lobby') return fail(res, 409, 'started', 'The game has already started.');
            if (s.players.length < engine.MIN_PLAYERS) return fail(res, 409, 'few', 'Need at least ' + engine.MIN_PLAYERS + ' players to start.');
            engine.startGame(s, rng);
            await saveSession(s);
            return json(res, 200, { view: engine.viewFor(s, pid) });
        }

        if (action === 'act') {
            const type = String(body.type || '');
            try {
                engine.applyAction(s, pid, { type, from: body.from, idx: body.idx, target: body.target, scope: body.scope }, rng);
            } catch (e) {
                if (e instanceof engine.MoveError) return fail(res, 409, e.code, e.message);
                throw e;
            }
            await saveSession(s);
            return json(res, 200, { view: engine.viewFor(s, pid) });
        }

        return fail(res, 404, 'unknown', 'Unknown action.');
    } catch (err) {
        const status = err.status || 500;
        console.error('cards api error:', err.message);
        return fail(res, status, 'server', status === 503 ? err.message : 'Something went wrong. Try again.');
    }
};
