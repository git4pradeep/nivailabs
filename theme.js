// Site theme: "dark" (default) or "cream". The choice is remembered on this device.
// Loaded in <head> so the saved theme is applied before the page paints.
(function () {
    var KEY = 'nivai-theme';
    var saved = null;
    try { saved = localStorage.getItem(KEY); } catch (e) { saved = null; }
    var current = saved === 'cream' ? 'cream' : 'dark';
    document.documentElement.setAttribute('data-theme', current === 'cream' ? 'cream' : 'dark');

    function label(theme) { return theme === 'cream' ? '🌙 Dark theme' : '☀️ Cream theme'; }

    function setTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        try { localStorage.setItem(KEY, theme); } catch (e) { /* private mode: applies for this page only */ }
        var btns = document.querySelectorAll('.theme-toggle');
        for (var i = 0; i < btns.length; i++) { btns[i].textContent = label(theme); }
    }

    function addToggle() {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'theme-toggle';
        btn.setAttribute('aria-label', 'Change colour theme');
        btn.textContent = label(current);
        btn.addEventListener('click', function () {
            var now = document.documentElement.getAttribute('data-theme') === 'cream' ? 'dark' : 'cream';
            setTheme(now);
        });
        var banner = document.querySelector('header.site-header .banner');
        if (banner) {
            banner.appendChild(btn);
        } else {
            // Pages without the shared header get a small floating button.
            btn.classList.add('theme-toggle-float');
            document.body.appendChild(btn);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', addToggle);
    } else {
        addToggle();
    }
})();
