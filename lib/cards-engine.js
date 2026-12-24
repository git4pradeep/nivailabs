'use strict';
// Least Count game rules for multiplayer sessions. The server is the only place
// that deals, scores and checks moves; browsers only send actions and render views.

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['♠', '♥', '♦', '♣'];
const TARGET = 101;
const HAND_SIZE = 7;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 10;
const DROP_POINTS = 30;
const TURN_LIMIT_MS = 2 * 60 * 1000;   // a player who takes longer than this on their turn is dropped for the round   // a player who drops mid-round scores this, whatever is in their hand

function shuffle(a, rng) {
    const b = a.slice();
    for (let i = b.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const t = b[i]; b[i] = b[j]; b[j] = t;
    }
    return b;
}

// More than 4 players use two 52-card decks (104 cards), so there are enough cards.
function makeDeck(players, rng) {
    const copies = players > 4 ? 2 : 1;
    const d = [];
    for (let c = 0; c < copies; c++) {
        for (let s = 0; s < 4; s++) for (let r = 0; r < 13; r++) d.push({ r, s });
    }
    return shuffle(d, rng);
}

function value(c) { return Math.min(c.r + 1, 10); }
function total(h) { return h.reduce((t, c) => t + value(c), 0); }
function maxValue(h) { return h.reduce((m, c) => Math.max(m, value(c)), 0); }
function label(c) { return RANKS[c.r] + SUITS[c.s]; }

class MoveError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

function createSession(id, hostPid, hostName, now) {
    return {
        id,
        v: 1,
        status: 'lobby',          // lobby -> playing -> over
        hostPid,
        players: [{ pid: hostPid, name: hostName, hand: [], score: 0 }],
        round: 0,
        turn: 0,
        phase: 'draw',            // draw -> discard -> roundover
        stock: [],
        discard: [],
        result: null,
        history: [],              // one entry per finished round: points per player index
        last: '',
        createdAt: now,
    };
}

function addPlayer(s, pid, name) {
    s.players.push({ pid, name, hand: [], score: 0 });
}

// A player who joins while a game is running starts from the next round.
// Every round already played counts as DROP_POINTS for them. If the round in progress is
// unfinished, they are out of it (and get its 30 when it ends), so their total is 30 per round played.
function addLatePlayer(s, pid, name) {
    if (s.status !== 'playing') throw new MoveError('bad_state', 'The game is not running.');
    const finished = s.phase === 'roundover' ? s.round : s.round - 1;
    const p = { pid, name, hand: [], score: DROP_POINTS * finished, dropped: true, quit: false };
    s.players.push(p);
    // give the newcomer 30 for each finished round in the history, so the columns line up
    s.history.forEach(h => h.points.push(DROP_POINTS));
    s.last = name + ' joined the game and starts from round ' + (s.round + 1) + '.';
}

function startGame(s, rng) {
    s.status = 'playing';
    startRound(s, rng);
}

function startRound(s, rng) {
    const n = s.players.length;
    s.round += 1;
    const deck = makeDeck(n, rng);
    s.players.forEach(p => {
        p.hand = p.quit ? [] : deck.splice(0, HAND_SIZE);
        p.dropped = !!p.quit;   // a player who left the game scores 30 in every round
    });
    s.discard = [deck.pop()];
    s.stock = deck;
    s.turn = (s.round - 1) % n;   // the starting seat rotates each round
    let guard = 0;
    while (s.players[s.turn].dropped && guard < n) { s.turn = (s.turn + 1) % n; guard += 1; }
    s.phase = 'draw';
    s.result = null;
    s.turnStartedAt = Date.now();
    s.last = s.round === 1 ? 'Game started.' : 'Round ' + s.round + ' dealt.';
}

function ensureStock(s, rng) {
    if (s.stock.length === 0 && s.discard.length > 1) {
        const top = s.discard.pop();
        s.stock = shuffle(s.discard, rng);
        s.discard = [top];
    }
}

function showRound(s, caller) {
    const P = s.players;
    if (P[caller].dropped) throw new MoveError('bad_state', 'A dropped player cannot show.');
    // Only players still in the round take part in the Show comparison.
    const totals = P.map(p => (p.dropped ? null : total(p.hand)));
    const min = Math.min.apply(null, P.filter(p => !p.dropped).map((p, k, a) => total(p.hand)));
    const win = totals[caller] === min;
    const points = P.map((p, i) => {
        if (p.dropped) return DROP_POINTS;
        if (i === caller) return win ? 0 : 50;
        if (!win && totals[i] === min) return 0;
        return totals[i];
    });
    P.forEach((p, i) => { p.score += points[i]; });
    const over = P.some(p => p.score >= TARGET);
    s.result = { caller, totals, points, win, min, dropped: P.map(p => !!p.dropped), hands: P.map(p => p.hand) };
    s.history.push({ round: s.round, points: points.slice(), caller });
    s.phase = 'roundover';
    if (over) s.status = 'over';
    if (win) {
        s.last = P[caller].name + ' showed with ' + totals[caller] + ' and won the round.';
    } else {
        const low = P.find((p, i) => !p.dropped && i !== caller && totals[i] === min);
        s.last = P[caller].name + ' showed with ' + totals[caller] + ', but ' + low.name +
            ' had ' + min + '. ' + P[caller].name + ' takes a 50 penalty.';
    }
}

// Called on every request: if the player whose turn it is has run out of time, drop them for this round.
function enforceTimer(s, now) {
    if (s.status !== 'playing' || s.phase === 'roundover') return false;
    if (typeof s.turnStartedAt !== 'number') { s.turnStartedAt = now; return true; }
    if (now - s.turnStartedAt <= TURN_LIMIT_MS) return false;
    const p = s.players[s.turn];
    if (s.players.filter(x => !x.dropped && !x.quit).length <= 2) {
        // do not remove a player from a two-person round; give them more time
        s.turnStartedAt = now;
        return true;
    }
    p.dropped = true;
    p.hand.forEach(c => s.discard.push(c));
    p.hand = [];
    s.last = p.name + ' ran out of time and is out of this round. Scores ' + DROP_POINTS + '.';
    endTurn(s);
    return true;
}

function endTurn(s) {
    // skip players who dropped out of this round
    let guard = 0;
    do {
        s.turn = (s.turn + 1) % s.players.length;
        guard += 1;
    } while (s.players[s.turn].dropped && guard <= s.players.length);
    s.phase = 'draw';
    s.turnStartedAt = Date.now();
}

// action: { type: 'draw', from: 'stock'|'discard' } | { type: 'discard', idx: [..] } | { type: 'show' } | { type: 'next' }
function applyAction(s, pid, action, rng) {
    const idx = s.players.findIndex(p => p.pid === pid);
    if (idx < 0) throw new MoveError('not_member', 'You are not in this game.');
    const me = s.players[idx];

    if (action.type === 'next') {
        if (s.status !== 'playing' || s.phase !== 'roundover') throw new MoveError('bad_state', 'Nothing to continue yet.');
        startRound(s, rng);
        return;
    }
    if (s.status !== 'playing') throw new MoveError('bad_state', 'The game is not running.');
    if (action.type === 'admin_drop') {
        // Host only, at any time during play: remove another player for this round or for the whole game.
        if (pid !== s.hostPid) throw new MoveError('not_host', 'Only the host can remove a player.');
        const t = Number(action.target);
        if (!Number.isInteger(t) || t < 0 || t >= s.players.length || t === idx) throw new MoveError('bad_move', 'Choose another player.');
        const target = s.players[t];
        if (action.scope !== 'round' && action.scope !== 'game') throw new MoveError('bad_move', 'Choose round or game.');
        if (s.players.filter(p => !p.quit).length <= 2 && !target.quit) throw new MoveError('bad_state', 'Too few players left to remove one.');
        if (action.scope === 'game') {
            if (target.quit) throw new MoveError('bad_state', target.name + ' has already left the game.');
            target.quit = true;
        } else {
            if (target.quit) throw new MoveError('bad_state', target.name + ' has already left the game.');
            if (s.phase === 'roundover') throw new MoveError('bad_state', 'The round is over. Remove them for the game instead.');
            if (target.dropped) throw new MoveError('bad_state', target.name + ' is already out of this round.');
        }
        if (action.scope === 'round' || s.phase !== 'roundover') {
            if (!target.dropped) {
                target.dropped = true;
                target.hand.forEach(c => s.discard.push(c));
                target.hand = [];
            }
            if (s.phase !== 'roundover' && s.turn === t) endTurn(s);
        }
        target.dropped = true;
        s.last = 'The host removed ' + target.name + (action.scope === 'game'
            ? ' from the game. They score ' + DROP_POINTS + ' in this and every later round.'
            : ' from this round. They score ' + DROP_POINTS + '.');
        return;
    }
    if (idx !== s.turn) throw new MoveError('not_your_turn', 'Wait for your turn.');

    if (action.type === 'draw') {
        if (s.phase !== 'draw') throw new MoveError('bad_state', 'You already drew this turn.');
        if (action.from === 'discard') {
            if (s.discard.length === 0) throw new MoveError('bad_state', 'Discard pile is empty.');
            me.hand.push(s.discard.pop());
            s.last = me.name + ' took the top discard.';
        } else {
            ensureStock(s, rng);
            if (s.stock.length === 0) throw new MoveError('bad_state', 'No cards left.');
            me.hand.push(s.stock.pop());
            s.last = me.name + ' drew from the stock.';
        }
        s.phase = 'discard';
        return;
    }

    if (action.type === 'discard') {
        if (s.phase === 'roundover') throw new MoveError('bad_state', 'The round is over.');
        const picks = Array.isArray(action.idx) ? action.idx.map(Number) : [];
        if (picks.length === 0) throw new MoveError('bad_move', 'Select a card to discard.');
        const uniq = [...new Set(picks)];
        if (uniq.length !== picks.length || uniq.some(i => !Number.isInteger(i) || i < 0 || i >= me.hand.length)) {
            throw new MoveError('bad_move', 'Invalid card selection.');
        }
        const rank = me.hand[uniq[0]].r;
        if (uniq.some(i => me.hand[i].r !== rank)) throw new MoveError('bad_move', 'Discard cards of one rank only.');
        // Matching discard: before drawing, a player may discard card(s) with the same
        // rank as the top discard (the card the previous player dropped). No draw happens.
        const top = s.discard[s.discard.length - 1];
        const matching = s.phase === 'draw';
        if (matching && (!top || top.r !== rank)) {
            throw new MoveError('bad_state', 'Draw a card first, or discard a card that matches the top discard.');
        }
        const sorted = uniq.slice().sort((a, b) => b - a);
        const removed = [];
        sorted.forEach(i => { removed.unshift(me.hand.splice(i, 1)[0]); });
        removed.forEach(c => s.discard.push(c));
        s.last = matching
            ? me.name + ' discarded ' + removed.map(label).join(', ') + ' (matching, no draw).'
            : me.name + ' discarded ' + removed.map(label).join(', ') + '.';
        endTurn(s);
        return;
    }

    if (action.type === 'drop') {
        if (s.phase !== 'draw') throw new MoveError('bad_state', 'You can drop only before you draw.');
        if (s.players.filter(p => !p.dropped).length <= 2) throw new MoveError('bad_state', 'Too few players left to drop.');
        me.dropped = true;
        me.hand.forEach(c => s.discard.push(c));
        me.hand = [];
        s.last = me.name + ' dropped and scores ' + DROP_POINTS + '.';
        endTurn(s);
        return;
    }

    if (action.type === 'quit') {
        if (s.phase !== 'draw') throw new MoveError('bad_state', 'You can leave the game only before you draw.');
        if (s.players.filter(p => !p.quit).length <= 2) throw new MoveError('bad_state', 'Too few players left to leave.');
        me.quit = true;
        me.dropped = true;
        me.hand.forEach(c => s.discard.push(c));
        me.hand = [];
        s.last = me.name + ' left the game. Scores ' + DROP_POINTS + ' each round from now on.';
        endTurn(s);
        return;
    }

    if (action.type === 'show') {
        if (s.phase !== 'draw') throw new MoveError('bad_state', 'Show is only allowed before you draw.');
        showRound(s, idx);
        return;
    }

    throw new MoveError('bad_move', 'Unknown action.');
}

// Seat numbers only: a player's pid is their credential and is never sent to other players.
function publicPlayers(s, reveal) {
    return s.players.map((p, i) => {
        const row = { index: i, name: p.name, score: p.score, handCount: p.hand.length, host: p.pid === s.hostPid, dropped: !!p.dropped, quit: !!p.quit };
        if (reveal && s.result) row.hand = p.hand;
        return row;
    });
}

// What one player is allowed to see. Other players' hands stay hidden until a round is revealed.
function viewFor(s, pid) {
    const idx = pid ? s.players.findIndex(p => p.pid === pid) : -1;
    const reveal = s.phase === 'roundover';
    const me = idx >= 0 ? s.players[idx] : null;
    const view = {
        id: s.id,
        v: s.v,
        status: s.status,
        round: s.round,
        phase: s.phase,
        turnIndex: s.turn,
        turnName: s.players[s.turn] ? s.players[s.turn].name : '',
        target: TARGET,
        minPlayers: MIN_PLAYERS,
        maxPlayers: MAX_PLAYERS,
        players: publicPlayers(s, reveal),
        stockCount: s.stock.length,
        discardCount: s.discard.length,
        discardTop: s.discard.length ? s.discard[s.discard.length - 1] : null,
        history: s.history,
        result: reveal ? s.result : null,
        last: s.last,
        turnLeftMs: s.status === 'playing' && s.phase !== 'roundover' ? Math.max(0, TURN_LIMIT_MS - (Date.now() - s.turnStartedAt)) : null,
        you: me ? { index: idx, name: me.name, isHost: me.pid === s.hostPid, hand: me.hand, total: total(me.hand), dropped: !!me.dropped, quit: !!me.quit } : null,
        isHost: !!me && me.pid === s.hostPid,
    code: !!me && me.pid === s.hostPid ? (s.code || null) : undefined,
        canStart: s.status === 'lobby' && !!me && me.pid === s.hostPid && s.players.length >= MIN_PLAYERS && s.players.length <= MAX_PLAYERS,
    };
    if (me && s.status === 'playing') {
        view.yourTurn = idx === s.turn;
    }
    return view;
}

module.exports = {
    TARGET, HAND_SIZE, MIN_PLAYERS, MAX_PLAYERS, DROP_POINTS, TURN_LIMIT_MS, enforceTimer, addLatePlayer,
    MoveError, createSession, addPlayer, startGame, applyAction, viewFor, total, makeDeck,
};
