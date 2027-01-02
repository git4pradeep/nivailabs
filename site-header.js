// Mobile menu for the shared header. Replacing the button drops any older click handler on the page.
(function () {
    var old = document.getElementById('hamburger');
    var list = document.getElementById('navLinks');
    if (!old || !list) return;
    var btn = old.cloneNode(true);
    old.parentNode.replaceChild(btn, old);
    btn.addEventListener('click', function () {
        var open = list.classList.toggle('active');
        btn.setAttribute('aria-expanded', String(open));
    });
})();

// Counts one visit per browser tab. Moving between pages in the same tab is the same visit;
// a new visit starts after 30 minutes without a page load, or in a new tab. Only the page path is sent (see api/visits.js). Failures are ignored.
(function () {
    try {
        var KEY = 'nvLastPageView', IDLE_MS = 30 * 60 * 1000, now = Date.now(), last = 0;
        try { last = Number(sessionStorage.getItem(KEY) || 0); } catch (e) { last = 0; }
        try { sessionStorage.setItem(KEY, String(now)); } catch (e) { /* no storage: count every page */ }
        if (last && now - last < IDLE_MS) { return; }
        var body = JSON.stringify({ page: location.pathname });
        if (navigator.sendBeacon) {
            navigator.sendBeacon('/api/visits', new Blob([body], { type: 'application/json' }));
        } else {
            fetch('/api/visits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true });
        }
    } catch (e) { }
})();

// Counts plays of the numbered games, quizzes and personality tests (see api/plays.js).
// A play starts at the first click or key press in an item; switching to another item starts a new play.
// Active time counts while the tab is visible, and stops after 2 minutes without input. Failures are ignored.
(function () {
    try {
        var IDLE_MS = 2 * 60 * 1000;
        var PAGE_IDS = { '/family-games.html': '103', '/in-between.html': '201', '/cards-room.html': '202', '/dots-and-boxes.html': '203', '/vaikuntapali.html': '204', '/ashta-chamma.html': '205', '/puli-meka.html': '206', '/dadi.html': '207', '/rangoli.html': '208' };
        var QUIZ_IDS = { mix: '104', flaws: '105', trivia: '106' };
        var TEST_IDS = { iq: '301', leader: '302', lr: '303', type: '304', job: '305' };
        var TRIVIA_IDS = { general: '101', telugu: '102' };
        var current = null, active = 0, lastTick = Date.now();

        function send(body) {
            if (body.event === 'start') {
                try { var saved = JSON.parse(localStorage.getItem('nvSession:v1') || 'null'); if (saved && saved.token) body.token = saved.token; } catch (e) { }
            }
            var data = JSON.stringify(body);
            if (navigator.sendBeacon) {
                navigator.sendBeacon('/api/plays', new Blob([data], { type: 'application/json' }));
            } else {
                fetch('/api/plays', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data, keepalive: true });
            }
        }
        function tick() {
            var now = Date.now(), delta = now - lastTick;
            if (document.visibilityState === 'visible' && delta <= IDLE_MS) { active += delta; }
            lastTick = now;
        }
        function flush() {
            tick();
            if (current && active >= 1000) { send({ id: current, event: 'end', secs: Math.round(active / 1000) }); }
            active = 0;
        }
        function idFromEvent(e) {
            var t = e.target;
            var card = t && t.closest ? t.closest('[data-quiz],[data-test]') : null;
            if (card) {
                var q = card.getAttribute('data-quiz');
                return q ? (QUIZ_IDS[q] || null) : (TEST_IDS[card.getAttribute('data-test')] || null);
            }
            var p = location.pathname;
            if (p === '/trivia.html') {
                var b = document.querySelector('.count-btn[data-set][aria-pressed="true"]');
                return b ? (TRIVIA_IDS[b.getAttribute('data-set')] || null) : null;
            }
            return PAGE_IDS[p] || null;
        }
        function onInteract(e) {
            var id = idFromEvent(e);
            if (id && id !== current) {
                flush();
                current = id;
                send({ id: id, event: 'start' });
            } else {
                tick();
            }
        }

        document.addEventListener('click', onInteract);
        document.addEventListener('keydown', onInteract);
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'hidden') { flush(); } else { lastTick = Date.now(); }
        });
        window.addEventListener('pagehide', flush);
    } catch (e) { }
})();
