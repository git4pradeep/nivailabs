// Shared sign-in for Movies and Movie Club. The session (username and token) is kept in this browser.
// Usage: NvAccount.user() -> username or ''; NvAccount.call(method, path, body) -> promise (sends the token);
// NvAccount.signup(name, password), NvAccount.login(name, password), NvAccount.logout(); NvAccount.onChange(fn).
(function () {
    var KEY = 'nvSession:v1';
    var listeners = [];

    function read() {
        try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
    }
    function write(session) {
        try {
            if (session) { localStorage.setItem(KEY, JSON.stringify(session)); }
            else { localStorage.removeItem(KEY); }
        } catch (e) { }
        listeners.forEach(function (fn) { fn(); });
    }
    function call(method, path, body) {
        var opts = { method: method, cache: 'no-cache', headers: {} };
        var s = read();
        if (s && s.token) { opts.headers.Authorization = 'Bearer ' + s.token; }
        if (body) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        return fetch(path, opts).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (d) {
                if (!r.ok) {
                    var err = new Error(d.error || ('HTTP ' + r.status));
                    err.code = d.error;
                    err.status = r.status;
                    throw err;
                }
                return d;
            });
        });
    }
    function authenticate(action, name, password) {
        return call('POST', '/api/account', { action: action, username: name, password: password }).then(function (d) {
            write({ username: d.username, token: d.token });
            return d;
        });
    }

    // Nav: the "Sign in" link reads "Log out" while a session is saved in this browser
    function paintNav() {
        var name = read() ? read().username : '';
        document.querySelectorAll('a[href="/signin.html"]').forEach(function (link) {
            if (name) {
                link.textContent = 'Log out';
                link.onclick = function (e) {
                    e.preventDefault();
                    window.NvAccount.logout().then(function () { location.href = '/'; });
                };
            } else {
                link.textContent = 'Sign in';
                link.onclick = null;
            }
        });
    }

    function NvAccount_user() { var s = read(); return s ? s.username : ''; }

    window.NvAccount = {
        user: function () { var s = read(); return s ? s.username : ''; },
        call: call,
        signup: function (name, password) { return authenticate('signup', name, password); },
        login: function (name, password) { return authenticate('login', name, password); },
        logout: function () {
            return call('POST', '/api/account', { action: 'logout' }).catch(function () { }).then(function () { write(null); });
        },
        // Checks the saved session with the server; a session that has expired is cleared
        check: function () {
            if (!read()) { return Promise.resolve(''); }
            return call('GET', '/api/account').then(function (d) { return d.username; }).catch(function (e) {
                if (e.status === 401) { write(null); }
                return '';
            });
        },
        // Saves a game result for the signed-in player (their best is kept). Signed-out players are not recorded.
        // Resolves with { saved, best, improved } or { saved: false, reason }; it never rejects.
        submitScore: function (gameId, value) {
            if (!NvAccount_user()) { return Promise.resolve({ saved: false, reason: 'signed_out' }); }
            return call('POST', '/api/scores', { id: gameId, value: value })
                .then(function (d) { return { saved: true, best: d.best, improved: d.improved }; })
                .catch(function (e) { return { saved: false, reason: e.code || 'error' }; });
        },
        onChange: function (fn) { listeners.push(fn); }
    };
    listeners.push(paintNav);
    document.addEventListener('DOMContentLoaded', function () {
        paintNav();
        // a saved session the server no longer accepts is cleared, and the link goes back to Sign in
        window.NvAccount.check().then(paintNav);
    });
})();
