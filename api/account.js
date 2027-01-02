'use strict';
// Accounts and watched lists. Routes (under /api/account):
//   POST { action: "signup", username, password }             -> { username, token }
//   POST { action: "login", username, password }              -> { username, token }
//   POST { action: "logout" }      (Bearer token)             -> { ok }
//   GET                            (Bearer token)             -> { username }  or 401 when not signed in
//   GET  ?watched=1                (Bearer token)             -> { items: { [key]: { title, year, at } } }
//   POST { action: "watch", key, title, year, on }  (Bearer)  -> { ok }   on: true adds (and to every challenge you are in), false removes
// The token comes from login or signup and is sent as "Authorization: Bearer <token>".

const auth = require('../lib/auth');

const { redis, fail } = auth;
const KEY_RE = /^(tmdb:\d{1,12}|title:[^|]{1,200}\|\d{4})$/;

function json(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
}

async function readBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
}

function pairsToObject(flat) {
    const out = {};
    for (let i = 0; i + 1 < (flat || []).length; i += 2) out[flat[i]] = flat[i + 1];
    return out;
}

async function watchAdd(req, body) {
    const name = await auth.requireUser(req);
    const key = String(body.key || '');
    if (!KEY_RE.test(key)) throw fail(400, 'bad_key');
    const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const year = String(Math.floor(Number(body.year)) || '');
    if (!title || !/^\d{4}$/.test(year)) throw fail(400, 'bad_movie');
    const k = 'watch:' + auth.lower(name);
    if (body.on === false) {
        await redis(['HDEL', k, key]);
    } else {
        await redis(['HSET', k, key, JSON.stringify({ title, year, at: Date.now() })]);
        if (key.startsWith('tmdb:')) await addToChallenges(name, key, title, year);
    }
    return { ok: true };
}

// Marking a listed movie as watched also adds it to every challenge this account is a member of.
// Only movies with a movie-list id (tmdb:...) are copied; unmarking does not change challenges.
async function addToChallenges(name, key, title, year) {
    const me = auth.lower(name);
    const codes = (await redis(['SMEMBERS', 'club:mine:' + me])) || [];
    for (const code of codes) {
        if (!/^[A-Z2-9]{6}$/.test(code)) continue;
        const member = await redis(['HGET', 'club:members:' + code, me]);
        if (!member) continue;
        await redis(['HSETNX', 'club:seen:' + code + ':' + me, key, JSON.stringify({ title, year: Number(year) })]);
    }
}

async function watchedList(req) {
    const name = await auth.requireUser(req);
    await auth.copyWatchedToAllChallenges(name);
    const flat = pairsToObject(await redis(['HGETALL', 'watch:' + auth.lower(name)]));
    const items = {};
    Object.keys(flat).forEach((key) => { items[key] = JSON.parse(flat[key]); });
    return { items };
}

module.exports = async (req, res) => {
    try {
        const url = new URL(req.url, 'http://local');

        if (req.method === 'POST') {
            const body = await readBody(req);
            if (body.action === 'signup') return json(res, 200, await auth.signup(body));
            if (body.action === 'login') return json(res, 200, await auth.login(body));
            if (body.action === 'logout') return json(res, 200, await auth.logout(req));
            if (body.action === 'watch') return json(res, 200, await watchAdd(req, body));
            return json(res, 400, { error: 'bad_action' });
        }

        if (req.method === 'GET') {
            if (url.searchParams.get('watched')) return json(res, 200, await watchedList(req));
            const name = await auth.requireUser(req);
            return json(res, 200, { username: name });
        }

        res.setHeader('Allow', 'GET, POST');
        return json(res, 405, { error: 'method' });
    } catch (err) {
        if (err.clientError) return json(res, err.status || 400, { error: err.clientError });
        return json(res, err.status || 500, { error: 'server', message: err.message });
    }
};
