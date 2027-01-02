'use strict';
// Movie Club: challenges that people join with a link and a name, and the movies each member has seen.
// Routes (under /api/club):
//   POST { action: "create", name }                               -> { code, name }  (a new challenge and its code)
//   POST { action: "join", code, name }                           -> { memberId, name }  (the name must be new in that challenge)
//   GET  ?code=CODE[&member=ID]                                   -> { room, rankings, seen }  (seen only for a valid member)
//   POST { action: "add", code, member, key, title, year }        -> adds a listed or unlisted movie to the member's seen list
//   POST { action: "remove", code, member, key }                  -> removes a movie from the member's seen list
//   POST { action: "addUnlisted", code, member, title, year }     -> adds a movie that is not in the movie list
//   GET  ?notlisted=1                                             -> { items: [{ key, title, year, count }] }
//   GET  ?list=1                                                  -> { items: [{ name, created, members }] }  (names only, no codes)
// Storage: the same Upstash Redis as the other APIs (see api/visits.js). No IP address, cookie or account is stored.
// Names and titles are stored as typed and are only ever shown as text.

const crypto = require('crypto');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letters and digits, no I, O, 0 or 1
const CODE_RE = /^[A-Z2-9]{6}$/;
const MEMBER_RE = /^[a-f0-9]{16}$/;
const KEY_RE = /^(tmdb:\d{1,12}|nl:[^|]{1,130}\|\d{4})$/;
const MAX_ROOM_NAME = 60;
const MAX_PERSON_NAME = 30;
const MAX_TITLE = 120;

function json(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
}

function fail(status, error) {
    return Object.assign(new Error(error), { status, clientError: error });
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

function cleanMember(value) {
    const id = String(value || '').toLowerCase();
    if (!MEMBER_RE.test(id)) throw fail(400, 'bad_member');
    return id;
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

async function getMembers(code) {
    const flat = pairsToObject(await redis(['HGETALL', 'club:members:' + code]));
    const out = {};
    Object.keys(flat).forEach((id) => { out[id] = JSON.parse(flat[id]); });
    return out;
}

async function getSeen(code, memberId) {
    const flat = pairsToObject(await redis(['HGETALL', 'club:seen:' + code + ':' + memberId]));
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

async function create(body) {
    const name = clean(body.name, MAX_ROOM_NAME, 'name');
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomCode();
        const room = { code, name, created: Date.now() };
        // SET ... NX only writes when the code is free
        const ok = await redis(['SET', 'club:room:' + code, JSON.stringify(room), 'NX']);
        if (ok === 'OK') return { code, name };
    }
    throw new Error('Could not create a code, try again.');
}

async function join(body) {
    const code = cleanCode(body.code);
    const name = clean(body.name, MAX_PERSON_NAME, 'name');
    await getRoom(code);
    const members = await getMembers(code);
    const wanted = name.toLowerCase();
    if (Object.values(members).some((m) => m.name.toLowerCase() === wanted)) throw fail(409, 'name_taken');
    const memberId = crypto.randomBytes(8).toString('hex');
    await redis(['HSET', 'club:members:' + code, memberId, JSON.stringify({ name, joined: Date.now() })]);
    return { memberId, name };
}

async function requireMember(code, memberId) {
    const members = await getMembers(code);
    if (!members[memberId]) throw fail(403, 'not_a_member');
    return members;
}

async function addMovie(body) {
    const code = cleanCode(body.code);
    const memberId = cleanMember(body.member);
    const title = clean(body.title, MAX_TITLE, 'title');
    const year = cleanYear(body.year);
    const key = String(body.key || '');
    if (!KEY_RE.test(key)) throw fail(400, 'bad_key');
    if (key.startsWith('nl:') && key !== 'nl:' + normTitle(title) + '|' + year) throw fail(400, 'bad_key');
    await getRoom(code);
    await requireMember(code, memberId);
    const added = await redis(['HSETNX', 'club:seen:' + code + ':' + memberId, key, JSON.stringify({ title, year })]);
    if (added === 1 && key.startsWith('nl:')) {
        await redis(['HSETNX', 'club:unlisted', key, JSON.stringify({ title, year, added: Date.now() })]);
        await redis(['HINCRBY', 'club:unlisted:count', key, '1']);
    }
    return { ok: true, added: added === 1 };
}

async function addUnlisted(body) {
    const title = clean(body.title, MAX_TITLE, 'title');
    const year = cleanYear(body.year);
    return addMovie({ code: body.code, member: body.member, title, year, key: 'nl:' + normTitle(title) + '|' + year });
}

async function removeMovie(body) {
    const code = cleanCode(body.code);
    const memberId = cleanMember(body.member);
    const key = String(body.key || '');
    if (!KEY_RE.test(key)) throw fail(400, 'bad_key');
    await getRoom(code);
    await requireMember(code, memberId);
    const removed = await redis(['HDEL', 'club:seen:' + code + ':' + memberId, key]);
    if (removed === 1 && key.startsWith('nl:')) {
        await redis(['HINCRBY', 'club:unlisted:count', key, '-1']);
    }
    return { ok: true };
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

module.exports = async (req, res) => {
    try {
        if (req.method === 'POST') {
            const body = await readBody(req);
            if (body.action === 'create') return json(res, 200, await create(body));
            if (body.action === 'join') return json(res, 200, await join(body));
            if (body.action === 'add') return json(res, 200, await addMovie(body));
            if (body.action === 'addUnlisted') return json(res, 200, await addUnlisted(body));
            if (body.action === 'remove') return json(res, 200, await removeMovie(body));
            return json(res, 400, { error: 'bad_action' });
        }

        if (req.method === 'GET') {
            const url = new URL(req.url, 'http://local');
            if (url.searchParams.get('notlisted')) return json(res, 200, await notListed());
            if (url.searchParams.get('list')) return json(res, 200, await listChallenges());
            const code = cleanCode(url.searchParams.get('code'));
            const room = await getRoom(code);
            const members = await getMembers(code);
            const out = { room: { code, name: room.name }, rankings: await rankings(code, members), seen: [] };
            const memberParam = url.searchParams.get('member');
            if (memberParam) {
                const memberId = cleanMember(memberParam);
                if (members[memberId]) out.seen = seenList(await getSeen(code, memberId));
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
