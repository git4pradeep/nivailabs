'use strict';
// Highest scores for games and quizzes. Only signed-in players are recorded.
// Routes (under /api/scores):
//   POST { id, value }                (Bearer token) -> { best, improved }   keeps each player's best result per game
//   GET  ?id=ID                                      -> { name, better, items: [{ name, value, at }] }   top 10 for one game
//   GET  ?all=1                                      -> { games: [{ id, name, better, top: { name, value } | null }] }
// "better" says whether a higher or a lower value wins for that game. "plays" means there is no score: each
// POST adds one play, and the board ranks players by how many times they have played.
//
// Storage: the same Upstash Redis as the accounts (see lib/auth.js). One hash per game: scores:<id>, field = lower-case name.

const auth = require('../lib/auth');

const { redis, fail } = auth;

// id -> name, which way wins, and what the value measures
const GAMES = {
    '101': { name: 'Trivia General', better: 'high', measure: 'points' },
    '102': { name: 'Team Trivia · Telugu movies & songs', better: 'high', measure: 'correct answers' },
    '104': { name: 'Countries Mix', better: 'high', measure: 'correct answers' },
    '105': { name: 'Spot the Flaw', better: 'high', measure: 'correct answers' },
    '106': { name: 'Trivia Challenge', better: 'high', measure: 'correct answers' },
    '103': { name: 'Family Games', better: 'plays', measure: 'number of games played' },
    '201': { name: 'In-Between', better: 'plays', measure: 'number of games played' },
    '202': { name: 'Least Count with friends', better: 'low', measure: 'points (lowest wins)' },
    '203': { name: 'Dots and Boxes', better: 'high', measure: 'boxes won' },
    '204': { name: 'Vaikuntapali', better: 'plays', measure: 'number of games played' },
    '205': { name: 'Ashta Chamma', better: 'plays', measure: 'number of games played' },
    '206': { name: 'Puli Meka', better: 'plays', measure: 'number of games played' },
    '207': { name: 'Dadi', better: 'plays', measure: 'number of games played' },
    '208': { name: 'Rangoli', better: 'plays', measure: 'number of times drawn' },
    '401': { name: 'Snake', better: 'high', measure: 'score' },
    '402': { name: 'Tic-tac-toe', better: 'low', measure: 'fewest moves to win' },
    '403': { name: 'Memory', better: 'low', measure: 'fewest moves' },
};
const MAX_VALUE = 1000000;
const TOP = 10;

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

function isBetter(value, previous, better) {
    return better === 'low' ? value < previous : value > previous;
}

async function submit(req, body) {
    const name = await auth.requireUser(req);
    const id = typeof body.id === 'string' ? body.id : '';
    const game = Object.prototype.hasOwnProperty.call(GAMES, id) ? GAMES[id] : null;
    if (!game) throw fail(400, 'bad_game');
    const me = auth.lower(name);
    const key = 'scores:' + id;
    const previous = await redis(['HGET', key, me]);
    const prev = previous ? JSON.parse(previous) : null;
    if (game.better === 'plays') {
        const plays = (prev ? prev.value : 0) + 1;
        await redis(['HSET', key, me, JSON.stringify({ name, value: plays, at: Date.now() })]);
        return { best: plays, improved: true };
    }
    const value = Number(body.value);
    if (!Number.isFinite(value) || value < 0 || value > MAX_VALUE) throw fail(400, 'bad_value');
    // first result, or a better one, replaces the saved best; otherwise the best is kept
    if (!prev || isBetter(value, prev.value, game.better)) {
        await redis(['HSET', key, me, JSON.stringify({ name, value, at: Date.now() })]);
        return { best: value, improved: true };
    }
    return { best: prev.value, improved: false };
}

async function board(id) {
    const game = GAMES[id];
    const flat = pairsToObject(await redis(['HGETALL', 'scores:' + id]));
    const rows = Object.keys(flat).map((k) => JSON.parse(flat[k]));
    rows.sort((a, b) => (game.better === 'low' ? a.value - b.value : b.value - a.value) || a.at - b.at);
    return rows.slice(0, TOP).map((r) => ({ name: r.name, value: r.value, at: r.at }));
}

module.exports = async (req, res) => {
    try {
        if (req.method === 'POST') {
            const body = await readBody(req);
            return json(res, 200, await submit(req, body));
        }
        if (req.method === 'GET') {
            const url = new URL(req.url, 'http://local');
            if (url.searchParams.get('all')) {
                const games = await Promise.all(Object.keys(GAMES).map(async (id) => {
                    const top = (await board(id))[0] || null;
                    return { id, name: GAMES[id].name, better: GAMES[id].better, measure: GAMES[id].measure, top: top ? { name: top.name, value: top.value } : null };
                }));
                return json(res, 200, { games });
            }
            const id = url.searchParams.get('id') || '';
            if (!Object.prototype.hasOwnProperty.call(GAMES, id)) return json(res, 400, { error: 'bad_game' });
            return json(res, 200, { id, name: GAMES[id].name, better: GAMES[id].better, measure: GAMES[id].measure, items: await board(id) });
        }
        res.setHeader('Allow', 'GET, POST');
        return json(res, 405, { error: 'method' });
    } catch (err) {
        if (err.clientError) return json(res, err.status || 400, { error: err.clientError });
        return json(res, err.status || 500, { error: 'server', message: err.message });
    }
};
