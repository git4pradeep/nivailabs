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
