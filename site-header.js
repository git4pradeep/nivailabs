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
