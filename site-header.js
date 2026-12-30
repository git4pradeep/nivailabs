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

// Counts one visit to this page: only the page path is sent (see api/visits.js). Failures are ignored.
(function () {
    try {
        var body = JSON.stringify({ page: location.pathname });
        if (navigator.sendBeacon) {
            navigator.sendBeacon('/api/visits', new Blob([body], { type: 'application/json' }));
        } else {
            fetch('/api/visits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true });
        }
    } catch (e) { }
})();
