'use strict';
// Accounts and sessions, shared by the API routes. Storage is the same Upstash Redis as the other APIs.
//   user:<lower name>     -> JSON { name, hash, created }   (usernames are unique, ignoring capitals)
//   session:<token>       -> username, expires after 365 days
//   loginfail:<lower name> -> count of recent failed or repeated login tries (expires after 15 minutes)
// Passwords are stored only as salted scrypt hashes. Nothing else about a person is stored.

const crypto = require('crypto');

const USER_RE = /^[A-Za-z0-9_. -]{3,20}$/;
const SESSION_SECONDS = 365 * 24 * 60 * 60;
const MAX_TRIES = 10;
const TRY_WINDOW_SECONDS = 15 * 60;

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

function cleanUsername(value) {
    const u = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (!USER_RE.test(u)) throw fail(400, 'bad_username');
    return u;
}

function cleanPassword(value) {
    const p = String(value == null ? '' : value);
    if (p.length < 8 || p.length > 200) throw fail(400, 'bad_password');
    return p;
}

function lower(name) {
    return name.toLowerCase();
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64);
    return 'scrypt$' + salt.toString('base64') + '$' + hash.toString('base64');
}

function verifyPassword(password, stored) {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'base64');
    const expected = Buffer.from(parts[2], 'base64');
    const actual = crypto.scryptSync(password, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Used when the username does not exist, so a wrong name takes as long to check as a wrong password
const DUMMY_HASH = hashPassword('not-a-real-password');

async function newSession(name) {
    const token = crypto.randomBytes(32).toString('hex');
    await redis(['SET', 'session:' + token, name, 'EX', String(SESSION_SECONDS)]);
    return token;
}

function bearer(req) {
    const h = (req.headers && req.headers.authorization) || '';
    const m = h.match(/^Bearer ([a-f0-9]{64})$/);
    return m ? m[1] : '';
}

// The signed-in username for this request, or null
async function sessionUser(req) {
    const token = bearer(req);
    if (!token) return null;
    return (await redis(['GET', 'session:' + token])) || null;
}

async function requireUser(req) {
    const name = await sessionUser(req);
    if (!name) throw fail(401, 'not_signed_in');
    return name;
}

async function signup(body) {
    const username = cleanUsername(body.username);
    const password = cleanPassword(body.password);
    const record = { name: username, hash: hashPassword(password), created: Date.now() };
    const ok = await redis(['SET', 'user:' + lower(username), JSON.stringify(record), 'NX']);
    if (ok !== 'OK') throw fail(409, 'name_taken');
    return { username, token: await newSession(username) };
}

async function login(body) {
    const username = cleanUsername(body.username);
    const password = cleanPassword(body.password);
    const k = lower(username);
    const tries = await redis(['INCR', 'loginfail:' + k]);
    if (tries === 1) await redis(['EXPIRE', 'loginfail:' + k, String(TRY_WINDOW_SECONDS)]);
    if (tries > MAX_TRIES) throw fail(429, 'too_many_tries');
    const raw = await redis(['GET', 'user:' + k]);
    const record = raw ? JSON.parse(raw) : null;
    const ok = verifyPassword(password, record ? record.hash : DUMMY_HASH) && !!record;
    if (!ok) throw fail(401, 'wrong_login');
    await redis(['DEL', 'loginfail:' + k]);
    return { username: record.name, token: await newSession(record.name) };
}

async function logout(req) {
    const token = bearer(req);
    if (token) await redis(['DEL', 'session:' + token]);
    return { ok: true };
}

function pairsToObject(flat) {
    const out = {};
    for (let i = 0; i + 1 < (flat || []).length; i += 2) out[flat[i]] = flat[i + 1];
    return out;
}

// Copy an account's watched movies (tmdb ids only) into one challenge. Existing entries are left alone.
async function copyWatchedInto(name, code) {
    const me = lower(name);
    const flat = pairsToObject(await redis(['HGETALL', 'watch:' + me]));
    for (const key of Object.keys(flat)) {
        if (!key.startsWith('tmdb:')) continue;
        const item = JSON.parse(flat[key]);
        await redis(['HSETNX', 'club:seen:' + code + ':' + me, key, JSON.stringify({ title: item.title, year: Number(item.year) })]);
    }
}

// Copy an account's watched movies into every challenge it belongs to.
async function copyWatchedToAllChallenges(name) {
    const me = lower(name);
    const codes = (await redis(['SMEMBERS', 'club:mine:' + me])) || [];
    for (const code of codes) {
        if (!/^[A-Z2-9]{6}$/.test(code)) continue;
        const member = await redis(['HGET', 'club:members:' + code, me]);
        if (member) await copyWatchedInto(name, code);
    }
}

module.exports = {
    redis,
    fail,
    cleanUsername,
    cleanPassword,
    lower,
    signup,
    login,
    logout,
    sessionUser,
    requireUser,
    copyWatchedInto,
    copyWatchedToAllChallenges,
};
