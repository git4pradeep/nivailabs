'use strict';
// Movie Club: challenges that people join with a code or link, and the movies each member has seen.
// People must be signed in (see api/account.js) to create, join or add movies. Their account name is their name in the challenge.
// Routes (under /api/club):
//   POST { action: "create", name }                               -> { code, name }         (signed in)
//   POST { action: "join", code }                                 -> { name }               (signed in)
//   GET  ?code=CODE                                               -> { room, rankings, you, seen }  (seen only for a member who is signed in)
//   POST { action: "add", code, key, title, year }                -> adds a listed or unlisted movie (members only)
//   POST { action: "remove", code, key }                          -> removes a movie (members only)
//   POST { action: "addUnlisted", code, title, year }             -> adds a movie that is not in the movie list (members only)
//   GET  ?notlisted=1                                             -> { items: [{ key, title, year, count }] }
//   GET  ?code=CODE&player=NAME                                   -> { name, seen }  (signed in and a member; another member's list)
//   GET  ?mine=1                                                 -> { items: [{ code, name, created }] }  (signed in; the challenges this account started or joined)
//   GET  ?list=1                                                  -> { items: [{ name, created, members }] }  (names only, no codes)
// Storage: the same Upstash Redis as the other APIs. Names and titles are stored as typed and are only ever shown as text.

const crypto = require('crypto');
const auth = require('../lib/auth');

const { redis, fail } = auth;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letters and digits, no I, O, 0 or 1
const CODE_RE = /^[A-Z2-9]{6}$/;
const KEY_RE = /^(tmdb:\d{1,12}|nl:[^|]{1,130}\|\d{4})$/;
const MAX_ROOM_NAME = 60;
const MAX_TITLE = 120;

function json(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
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

// Trims, removes control characters, collapses spaces and limits the length. Empty input is an error.
function clean(value, max, what) {
    const s = String(value == null ? '' : value)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
    if (!s) throw fail(400, 'missing_' + what);
    return s;
}

function cleanYear(value) {
    const y = Math.floor(Number(value));
    if (!Number.isFinite(y) || y < 1900 || y > 2100) throw fail(400, 'bad_year');
    return y;
}

function cleanCode(value) {
    const code = String(value || '').toUpperCase().replace(/\s+/g, '');
    if (!CODE_RE.test(code)) throw fail(400, 'bad_code');
    return code;
}

// Letters and digits only, lower case: "Baahubali 2!" and "baahubali 2" are the same movie
function normTitle(title) {
    return title.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function randomCode() {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    return code;
}

async function getRoom(code) {
    const raw = await redis(['GET', 'club:room:' + code]);
    if (!raw) throw fail(404, 'no_such_challenge');
    return JSON.parse(raw);
}

// Members are keyed by lower-case account name, so one account can only be one member
async function getMembers(code) {
    const flat = pairsToObject(await redis(['HGETALL', 'club:members:' + code]));
    const out = {};
    Object.keys(flat).forEach((id) => { out[id] = JSON.parse(flat[id]); });
    return out;
}

async function getSeen(code, memberKey) {
    const flat = pairsToObject(await redis(['HGETALL', 'club:seen:' + code + ':' + memberKey]));
    const out = {};
    Object.keys(flat).forEach((key) => { out[key] = JSON.parse(flat[key]); });
    return out;
}

// Ranks by total movies seen. Equal totals share a rank (1, 2, 2, 4).
async function rankings(code, members) {
    const ids = Object.keys(members);
    const seenLists = await Promise.all(ids.map((id) => getSeen(code, id)));
    const rows = ids.map((id, i) => {
        const byYear = {};
        let total = 0;
        Object.values(seenLists[i]).forEach((m) => {
            const y = String(m.year);
            byYear[y] = (byYear[y] || 0) + 1;
            total += 1;
        });
        return { name: members[id].name, total, byYear };
    });
    rows.sort((a, b) => (b.total - a.total) || a.name.localeCompare(b.name));
    rows.forEach((row) => {
        row.rank = 1 + rows.filter((other) => other.total > row.total).length;
    });
    return rows;
}

function seenList(seen) {
    return Object.keys(seen)
        .map((key) => Object.assign({ key }, seen[key]))
        .sort((a, b) => (b.year - a.year) || a.title.localeCompare(b.title));
}

async function create(req, body) {
    await auth.requireUser(req);
    const name = clean(body.name, MAX_ROOM_NAME, 'name');
    const user = await auth.sessionUser(req);
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomCode();
        const room = { code, name, created: Date.now() };
        // SET ... NX only writes when the code is free
        const ok = await redis(['SET', 'club:room:' + code, JSON.stringify(room), 'NX']);
        if (ok === 'OK') {
            await redis(['SADD', 'club:mine:' + auth.lower(user), code]);
            return { code, name };
        }
    }
    throw new Error('Could not create a code, try again.');
}

async function join(req, body) {
    const user = await auth.requireUser(req);
    const code = cleanCode(body.code);
    await getRoom(code);
    // HSETNX: joining twice is harmless and keeps the first join time
    await redis(['HSETNX', 'club:members:' + code, auth.lower(user), JSON.stringify({ name: user, joined: Date.now() })]);
    await redis(['SADD', 'club:mine:' + auth.lower(user), code]);
    await auth.copyWatchedInto(user, code);
    return { name: user };
}

// The signed-in account must already be a member of the challenge
async function requireMember(req, code) {
    const user = await auth.requireUser(req);
    const members = await getMembers(code);
    const key = auth.lower(user);
    if (!members[key]) throw fail(403, 'not_a_member');
    return key;
}

async function addMovie(req, body) {
    const code = cleanCode(body.code);
    const title = clean(body.title, MAX_TITLE, 'title');
    const year = cleanYear(body.year);
    const key = String(body.key || '');
    if (!KEY_RE.test(key)) throw fail(400, 'bad_key');
    if (key.startsWith('nl:') && key !== 'nl:' + normTitle(title) + '|' + year) throw fail(400, 'bad_key');
    await getRoom(code);
    const memberKey = await requireMember(req, code);
    const added = await redis(['HSETNX', 'club:seen:' + code + ':' + memberKey, key, JSON.stringify({ title, year })]);
    if (added === 1 && key.startsWith('nl:')) {
        await redis(['HSETNX', 'club:unlisted', key, JSON.stringify({ title, year, added: Date.now() })]);
        await redis(['HINCRBY', 'club:unlisted:count', key, '1']);
    }
    return { ok: true, added: added === 1 };
}

async function addUnlisted(req, body) {
    const title = clean(body.title, MAX_TITLE, 'title');
    const year = cleanYear(body.year);
    return addMovie(req, { code: body.code, title, year, key: 'nl:' + normTitle(title) + '|' + year });
}

async function removeMovie(req, body) {
    const code = cleanCode(body.code);
    const key = String(body.key || '');
    if (!KEY_RE.test(key)) throw fail(400, 'bad_key');
    await getRoom(code);
    const memberKey = await requireMember(req, code);
    const removed = await redis(['HDEL', 'club:seen:' + code + ':' + memberKey, key]);
    if (removed === 1 && key.startsWith('nl:')) {
        await redis(['HINCRBY', 'club:unlisted:count', key, '-1']);
    }
    return { ok: true };
}

// The challenges this account started or joined, with codes. Only the signed-in account sees them.
async function myChallenges(req) {
    const user = await auth.requireUser(req);
    const me = auth.lower(user);
    const codes = new Set((await redis(['SMEMBERS', 'club:mine:' + me])) || []);
    // Challenges started before this list existed: look for this account among their members, then remember them
    let cursor = '0';
    for (let i = 0; i < 50; i++) {
        const reply = await redis(['SCAN', cursor, 'MATCH', 'club:room:*', 'COUNT', '200']);
        cursor = String(reply[0]);
        for (const key of reply[1] || []) {
            const code = key.slice('club:room:'.length);
            if (!CODE_RE.test(code) || codes.has(code)) continue;
            const member = await redis(['HGET', 'club:members:' + code, me]);
            if (member) {
                codes.add(code);
                await redis(['SADD', 'club:mine:' + me, code]);
            }
        }
        if (cursor === '0') break;
    }
    const items = [];
    for (const code of codes) {
        if (!CODE_RE.test(code)) continue;
        const raw = await redis(['GET', 'club:room:' + code]);
        if (!raw) continue;
        const room = JSON.parse(raw);
        items.push({ code, name: room.name, created: room.created });
    }
    items.sort((a, b) => (b.created || 0) - (a.created || 0));
    return { items };
}

async function notListed() {
    const titles = pairsToObject(await redis(['HGETALL', 'club:unlisted']));
    const counts = pairsToObject(await redis(['HGETALL', 'club:unlisted:count']));
    const items = Object.keys(titles).map((key) => {
        const m = JSON.parse(titles[key]);
        return { key, title: m.title, year: m.year, count: Math.max(0, Number(counts[key] || 0)) };
    });
    items.sort((a, b) => (b.year - a.year) || a.title.localeCompare(b.title));
    return { items };
}

// Challenge names only, for the list on the set-up screen. Codes and links are never included,
// so a name in this list does not let anyone in: joining still needs the code or the link.
async function listChallenges() {
    const items = [];
    let cursor = '0';
    for (let i = 0; i < 50; i++) {
        const reply = await redis(['SCAN', cursor, 'MATCH', 'club:room:*', 'COUNT', '200']);
        cursor = String(reply[0]);
        for (const key of reply[1] || []) {
            const code = key.slice('club:room:'.length);
            if (!CODE_RE.test(code)) continue;
            const raw = await redis(['GET', key]);
            if (!raw) continue;
            const room = JSON.parse(raw);
            const members = Number(await redis(['HLEN', 'club:members:' + code]) || 0);
            items.push({ name: room.name, created: room.created, members });
        }
        if (cursor === '0') break;
    }
    items.sort((a, b) => (b.created || 0) - (a.created || 0));
    return { items: items.slice(0, 100) };
}

module.exports = async (req, res) => {
    try {
        if (req.method === 'POST') {
            const body = await readBody(req);
            if (body.action === 'create') return json(res, 200, await create(req, body));
            if (body.action === 'join') return json(res, 200, await join(req, body));
            if (body.action === 'add') return json(res, 200, await addMovie(req, body));
            if (body.action === 'addUnlisted') return json(res, 200, await addUnlisted(req, body));
            if (body.action === 'remove') return json(res, 200, await removeMovie(req, body));
            return json(res, 400, { error: 'bad_action' });
        }

        if (req.method === 'GET') {
            const url = new URL(req.url, 'http://local');
            if (url.searchParams.get('mine')) return json(res, 200, await myChallenges(req));
            if (url.searchParams.get('notlisted')) return json(res, 200, await notListed());
            if (url.searchParams.get('list')) return json(res, 200, await listChallenges());
            const code = cleanCode(url.searchParams.get('code'));
            // A member's list, for other members of the same challenge only
            if (url.searchParams.get('player')) {
                const viewer = await auth.requireUser(req);
                const membersNow = await getMembers(code);
                if (!membersNow[auth.lower(viewer)]) throw fail(403, 'not_a_member');
                const who = auth.lower(String(url.searchParams.get('player') || '').slice(0, 30));
                if (!membersNow[who]) throw fail(404, 'no_such_member');
                return json(res, 200, { name: membersNow[who].name, seen: seenList(await getSeen(code, who)) });
            }
            const room = await getRoom(code);
            const members = await getMembers(code);
            const out = { room: { code, name: room.name }, rankings: await rankings(code, members), you: false, seen: [] };
            const user = await auth.sessionUser(req);
            if (user && members[auth.lower(user)]) {
                out.you = true;
                out.seen = seenList(await getSeen(code, auth.lower(user)));
            }
            return json(res, 200, out);
        }

        res.setHeader('Allow', 'GET, POST');
        return json(res, 405, { error: 'method' });
    } catch (err) {
        if (err.clientError) return json(res, err.status || 400, { error: err.clientError });
        return json(res, err.status || 500, { error: 'server', message: err.message });
    }
};
