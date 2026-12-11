/* =====================================================================
   SAI ASSOCIATES — RECEIPTS & PAYMENTS (rnp.html)
   Day-to-day receipts and payments: quick keyboard entry, overview, reports.
   Talks to its own Google script (separate from SA Vault, its own sign-in). Entries are kept in the
   Google Sheet "SA Receipts & Payments"; nothing is ever removed from it.
   ===================================================================== */
(function () {
    'use strict';

    var CFG = window.RNP_CONFIG || {};
    var KEY = 'saRnp.session';                    // this page's own sign-in (not shared with SA Vault)
    var QKEY = 'saRnp.queue';                     // changes not yet saved (kept if the page closes or the internet drops)
    var PKEY = 'saRnp.last';                      // last mode / account used, for the next entry
    var COLS = ['id', 'type', 'date', 'party', 'amount', 'mode', 'account', 'service', 'remark', 'ref', 'addedBy', 'addedAt', 'updatedBy', 'updatedAt', 'deleted', 'against'];
    var CASH = 'Cash';

    var S = {
        token: '', user: '', view: 'entry', loaded: false,
        entries: {},                  // id -> entry
        lists: { party: [], service: [], mode: [], account: [] },
        settings: { openings: {} },
        since: '', sheetUrl: '',
        usage: { party: {}, service: {} }, dues: {},
        form: { type: 'R', mode: '', account: '', editing: null, touched: {} },
        dayTab: 'day',
        ovPeriod: 'month',
        rep: { sort: null }
    };
    var queue = [];                    // [{ op, id, entry }]
    var flushing = false, retryAt = 0, retryWait = 0, lastError = '', flushStart = 0, slowTimer = 0;

    /* ---------------------------------------------------------------
       Small helpers
       --------------------------------------------------------------- */
    function $(id) { return document.getElementById(id); }
    function esc(s) { return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function el(html) { var d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }
    function lower(s) { return String(s || '').trim().toLowerCase(); }
    function money(n, plain) {
        n = Math.round((Number(n) || 0) * 100) / 100;
        var s = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
        return (n < 0 ? '−' : '') + (plain ? '' : '₹') + s;
    }
    function short(n) {                                   // ₹1.2L, ₹45K — chart axes only
        var a = Math.abs(n);
        if (a >= 1e7) return '₹' + +(n / 1e7).toFixed(1) + 'Cr';
        if (a >= 1e5) return '₹' + +(n / 1e5).toFixed(1) + 'L';
        if (a >= 1e3) return '₹' + +(n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'K';
        return '₹' + Math.round(n);
    }
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    function iso(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
    function today() { return iso(new Date()); }
    function addDays(s, n) { var d = new Date(s + 'T00:00:00'); d.setDate(d.getDate() + n); return iso(d); }
    function nice(s) {
        if (!s) return '';
        var d = new Date(s + 'T00:00:00');
        return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    }
    function niceShort(s) { var d = new Date(s + 'T00:00:00'); return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }); }
    function fyStart(s) { var d = new Date(s + 'T00:00:00'); var y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return y + '-04-01'; }
    function fyLabel(start) { var y = Number(start.slice(0, 4)); return 'FY ' + y + '-' + String(y + 1).slice(2); }
    function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
    function isCash(mode) { return lower(mode) === 'cash'; }
    function nowIso() { return new Date().toISOString(); }
    function store(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
    function load(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }

    /* ---------------------------------------------------------------
       Talking to the Receipts & Payments script
       --------------------------------------------------------------- */
    function configured() { return CFG.api && /^https?:\/\//.test(CFG.api) && CFG.api.indexOf('PASTE_') < 0; }
    function api(action, params) {
        var body = Object.assign({ action: action, token: S.token }, params || {});
        var call = window.RNP_MOCK ? Promise.resolve().then(function () { return window.RNP_MOCK(body); }) :
            !configured() ? Promise.reject(new Error('This page is not connected yet. Paste the web app link of the Receipts & Payments script into rnp.html (RNP_CONFIG.api).')) :
                timed(action);
        function timed(action) {
            // A request that stalls is given up after a short wait and tried again, instead of the browser
            // waiting for minutes. Trying a save again is safe: an entry already saved is not saved twice.
            var limit = window.RNP_TIMEOUT || (action === 'login' ? 40000 : 25000);
            var ctl = window.AbortController ? new AbortController() : null, timer = 0, late = false;
            var req = fetch(CFG.api, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow', signal: ctl ? ctl.signal : undefined })
                .then(function (r) { clearTimeout(timer); if (!r.ok) throw new Error('Google answered with an error (' + r.status + '). Please try again.'); return r.json(); },
                    function () {
                        clearTimeout(timer);
                        var e = new Error(late ? 'Google took too long to answer.' : 'Could not reach Google. Check the internet connection.');
                        e.network = true; e.slow = late; throw e;
                    });
            var stop = new Promise(function (resolve, reject) {
                timer = setTimeout(function () {
                    late = true;
                    if (ctl) ctl.abort();
                    var e = new Error('Google took too long to answer.'); e.network = true; e.slow = true; reject(e);
                }, limit);
            });
            return Promise.race([req, stop]);
        }
        return call.then(function (res) {
            if (res && res.ok && res.renew && S.token) keepSession(res.renew, S.user, S.stay);   // the pass is renewed while the page is in use
            if (res && res.ok) return res;
            var e = new Error((res && res.error) || 'Something went wrong.');
            e.code = res && res.code;
            if (e.code === 'AUTH') endSession(e.message);
            throw e;
        });
    }

    /* ---------------------------------------------------------------
       Dialog and messages
       --------------------------------------------------------------- */
    var modalDone = null;
    function modal(o) {
        $('vModalTitle').textContent = o.title || '';
        var body = $('vModalBody');
        body.innerHTML = '';
        if (typeof o.body === 'string') body.innerHTML = o.body; else if (o.body) body.appendChild(o.body);
        $('vModal').querySelector('.v-modal-card').classList.toggle('wide', !!o.wide);
        var acts = $('vModalActions');
        acts.innerHTML = '';
        return new Promise(function (resolve) {
            modalDone = resolve;
            (o.actions || [{ label: 'OK', value: true }]).forEach(function (a) {
                var b = el('<button type="button" class="v-btn ' + (a.cls || '') + '">' + a.label + '</button>');
                if (a.id) b.id = a.id;
                b.onclick = function () {
                    if (a.onClick && a.onClick(b) === false) return;
                    closeModal(typeof a.value === 'function' ? a.value() : a.value);
                };
                acts.appendChild(b);
            });
            $('vModal').hidden = false;
            setTimeout(function () { var f = body.querySelector('input,select,textarea') || acts.lastChild; if (f) f.focus(); }, 30);
        });
    }
    function closeModal(v) { $('vModal').hidden = true; var d = modalDone; modalDone = null; if (d) d(v); }
    $('vModal').addEventListener('mousedown', function (e) { if (e.target === this) closeModal(null); });
    var toastTimer = 0;
    function toast(msg, isErr, action) {
        var t = $('vToast');
        t.innerHTML = esc(msg) + (action ? ' <button type="button" class="r-toast-btn">' + esc(action.label) + '</button>' : '');
        t.className = 'v-toast show' + (isErr ? ' err' : '');
        if (action) t.querySelector('button').onclick = function () { t.className = 'v-toast'; action.run(); };
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.className = 'v-toast'; }, action ? 7000 : 3500);
    }
    function spin(b, on, text) {
        if (on) { b.dataset.html = b.innerHTML; b.disabled = true; b.innerHTML = '<i class="fas fa-spinner fa-spin"></i> ' + (text || ''); }
        else { b.disabled = false; if (b.dataset.html) b.innerHTML = b.dataset.html; }
    }

    /* ---------------------------------------------------------------
       Sign in: username and password (this page has its own sign-in, separate from SA Vault)
       --------------------------------------------------------------- */
    function loginAlert(msg, kind) { var a = $('vLoginAlert'); a.textContent = msg || ''; a.className = 'v-alert' + (msg ? ' show ' + (kind || 'err') : ''); }
    function readSession() {
        var s = null;
        try { s = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) {}
        if (!s) { try { s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {} }
        return s;
    }
    function keepSession(token, user, stay) {
        S.token = token; S.user = user; S.stay = !!stay;
        var v = JSON.stringify({ t: token, u: user, s: stay ? 1 : 0 });
        try { (stay ? localStorage : sessionStorage).setItem(KEY, v); } catch (e) {}
    }
    function showLogin(msg) {
        $('vApp').hidden = true; $('vLogin').hidden = false;
        $('vPass').value = '';
        loginAlert(msg || '', 'info');
        if (!configured() && !window.RNP_MOCK) loginAlert('This page is not connected yet. Paste the web app link of the Receipts & Payments script into rnp.html (RNP_CONFIG.api).', 'err');
        setTimeout(function () { ($('vUser').value ? $('vPass') : $('vUser')).focus(); }, 50);
    }
    function endSession(msg) {
        try { localStorage.removeItem(KEY); } catch (e) {}
        try { sessionStorage.removeItem(KEY); } catch (e) {}
        S.token = ''; S.loaded = false;
        closeModal(null);
        showLogin(msg || 'You have been signed out.');
    }
    $('vLoginForm').addEventListener('submit', function (e) {
        e.preventDefault();
        var u = $('vUser').value.trim(), p = $('vPass').value, stay = $('vStay').checked;
        if (!u || !p) { loginAlert('Enter your username and password.'); return; }
        var btn = $('vLoginBtn'); if (btn.disabled) return;
        spin(btn, true, 'Signing in…'); loginAlert('');
        api('login', { username: u, password: p, stay: stay ? 1 : 0 }).then(function (r) {
            keepSession(r.token, r.user, stay);
            $('vPass').value = '';
            boot();
        }).catch(function (err) { loginAlert(err.message); $('vPass').select(); }).then(function () { spin(btn, false); });
    });
    $('vSignOut').addEventListener('click', function () {
        if (queue.length && !window.confirm(queue.length + ' change(s) are not saved yet. Sign out anyway? They stay on this computer and are saved next time you sign in here.')) return;
        api('logout').catch(function () {});
        endSession('You have signed out.');
    });
    document.addEventListener('click', function (e) {
        var b = e.target.closest('[data-eye]');
        if (!b) return;
        var input = $(b.getAttribute('data-eye')), show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        b.innerHTML = '<i class="far ' + (show ? 'fa-eye-slash' : 'fa-eye') + '"></i>';
        input.focus();
    });

    /* ---------------------------------------------------------------
       Data: load, keep in step, save in batches
       --------------------------------------------------------------- */
    function unpack(a) { var o = {}; COLS.forEach(function (c, i) { o[c] = a[i] === undefined || a[i] === null ? '' : a[i]; }); o.amount = Number(o.amount) || 0; o.id = String(o.id); return o; }
    function live() { return Object.keys(S.entries).map(function (k) { return S.entries[k]; }).filter(function (e) { return !e.deleted; }); }
    function visible(kind) { return S.lists[kind].filter(function (x) { return !x.h; }).map(function (x) { return x.n; }); }
    function computeUsage() {
        var u = { party: {}, service: {} }, last = { party: {} };
        live().forEach(function (e) {
            ['party', 'service'].forEach(function (k) { if (e[k]) { var key = lower(e[k]); u[k][key] = (u[k][key] || 0) + 1; } });
            var pk = lower(e.party);
            if (!last.party[pk] || (e.date + e.addedAt) > (last.party[pk].date + last.party[pk].addedAt)) last.party[pk] = e;
        });
        S.usage = u; S.lastByParty = last.party;
        S.dues = duesAsOn('');
    }
    function tw(t) { return t === 'P' ? 'payment' : t === 'D' ? 'due' : 'receipt'; }
    function noDues(list) { return list.filter(function (e) { return e.type !== 'D'; }); }
    function isAgainst(e) { return e.type === 'R' && e.against === 'due'; }
    /* Dues: for each party, what was marked due and what was received against it.
       Receipts settle the oldest dues first, so we know since when money is pending and for what. */
    function duesAsOn(upto, skipId) {
        var m = {};
        live().forEach(function (e) {
            if ((upto && e.date > upto) || e.id === skipId || !(e.type === 'D' || isAgainst(e))) return;
            var k = lower(e.party);
            var x = m[k] = m[k] || { name: e.party, due: 0, got: 0, dues: [], n: 0 };
            if (e.type === 'D') { x.due += e.amount; x.dues.push(e); } else x.got += e.amount;
            x.n++;
        });
        Object.keys(m).forEach(function (k) {
            var x = m[k], left = x.got, open = [];
            x.dues.sort(function (a, b) { return a.date.localeCompare(b.date) || String(a.addedAt).localeCompare(String(b.addedAt)); });
            x.dues.forEach(function (d) { var take = Math.min(left, d.amount); left -= take; if (d.amount - take > 0.004) open.push({ e: d, left: Math.round((d.amount - take) * 100) / 100 }); });
            x.out = Math.round((x.due - x.got) * 100) / 100;
            x.open = open;
            x.since = open.length ? open[0].e.date : '';
            x.services = open.map(function (o) { return o.e.service; }).filter(function (v, i, a) { return v && a.indexOf(v) === i; });
        });
        return m;
    }
    function dueOf(party, skipId) { return (skipId ? duesAsOn('', skipId) : S.dues || {})[lower(party)] || null; }
    function daysSince(d) { return Math.max(0, Math.round((new Date(today() + 'T00:00:00') - new Date(d + 'T00:00:00')) / 864e5)); }
    function toCollect() { var t = 0, n = 0; Object.keys(S.dues || {}).forEach(function (k) { if (S.dues[k].out > 0.004) { t += S.dues[k].out; n++; } }); return { total: Math.round(t * 100) / 100, n: n }; }
    function lastFor(party, type) {
        var best = null, pk = lower(party);
        live().forEach(function (e) {
            if (lower(e.party) !== pk || (type && e.type !== type)) return;
            if (!best || (e.date + e.addedAt) > (best.date + best.addedAt)) best = e;
        });
        return best;
    }
    /* names added on this computer that are not in the sheet yet stay in the lists until they are */
    function keepLocal(lists) {
        Object.keys(S.lists).forEach(function (k) {
            (S.lists[k] || []).forEach(function (x) {
                if (x.local && lists[k] && !lists[k].some(function (y) { return lower(y.n) === lower(x.n); })) lists[k].push(x);
            });
        });
        return lists;
    }
    function ensureListed(kind, name, local) {
        if (!name || (kind === 'account' && name === CASH)) return;
        if (!S.lists[kind].some(function (x) { return lower(x.n) === lower(name); })) S.lists[kind].push({ n: name, h: 0, local: local ? 1 : 0 });
    }

    function loadAll() {
        return api('rnpLoad').then(function (r) {
            S.entries = {};
            r.entries.forEach(function (a) { var e = unpack(a); S.entries[e.id] = e; });
            S.lists = r.lists; S.settings = r.settings || { openings: {} }; S.since = r.now; S.sheetUrl = r.sheetUrl || '';
            replayQueue();
            computeUsage();
            S.loaded = true;
        });
    }
    function pull() {
        if (!S.loaded || flushing || document.hidden) return Promise.resolve();
        return api('rnpLoad', { since: S.since }).then(function (r) {
            var busy = {};
            queue.forEach(function (q) { busy[q.id] = 1; });
            var changed = false;
            r.entries.forEach(function (a) { var e = unpack(a); if (!busy[e.id]) { S.entries[e.id] = e; changed = true; } });
            S.lists = keepLocal(r.lists); S.settings = r.settings || S.settings; S.since = r.now;
            if (changed) { computeUsage(); renderCurrent(true); }
        }).catch(function () {});
    }
    function replayQueue() {
        queue = load(QKEY) || [];
        queue.forEach(function (q) { applyLocal(q); });
    }
    function applyLocal(q) {
        if (q.op === 'add' || q.op === 'edit') {
            var prev = S.entries[q.id] || {};
            S.entries[q.id] = Object.assign({}, prev, q.entry, { id: q.id, pending: true, addedBy: prev.addedBy || S.user, addedAt: prev.addedAt || q.at, updatedAt: q.at, deleted: prev.deleted || '' });
            ['party', 'service', 'mode', 'account'].forEach(function (k) { ensureListed(k, q.entry[k]); });
        } else if (q.op === 'delete' && S.entries[q.id]) { S.entries[q.id].deleted = q.at; S.entries[q.id].pending = true; }
        else if (q.op === 'restore' && S.entries[q.id]) { S.entries[q.id].deleted = ''; S.entries[q.id].pending = true; }
    }
    function change(op, id, entry) {
        var q = { op: op, id: id, entry: entry || null, at: nowIso() };
        // an add that has not gone out yet simply takes the new values (or disappears when deleted)
        var waiting = queue.filter(function (x) { return x.id === id && x.op === 'add' && !x.sending; })[0];
        if (waiting && op === 'edit') { waiting.entry = entry; applyLocal(Object.assign({}, waiting, { at: q.at })); }
        else if (waiting && op === 'delete') { queue.splice(queue.indexOf(waiting), 1); delete S.entries[id]; }
        else { queue.push(q); applyLocal(q); }
        store(QKEY, queue.map(function (x) { return { op: x.op, id: x.id, entry: x.entry, at: x.at }; }));
        computeUsage();
        renderSync();
        setTimeout(flush, 250);
    }
    function flush() {
        if (flushing || !queue.length || !S.token) return;
        if (Date.now() < retryAt) { setTimeout(flush, retryAt - Date.now() + 50); return; }
        flushing = true; flushStart = Date.now();
        clearTimeout(slowTimer); slowTimer = setTimeout(renderSync, 8100);
        var batch = queue.slice(0, 100);
        batch.forEach(function (q) { q.sending = true; });
        renderSync();
        api('rnpSave', { ops: batch.map(function (q) { return { op: q.op, id: q.id, entry: q.entry }; }) }).then(function (r) {
            var bad = {};
            (r.errors || []).forEach(function (x) { bad[x.id] = x.error; });
            batch.forEach(function (q) {
                var i = queue.indexOf(q);
                if (i >= 0) queue.splice(i, 1);
                var e = S.entries[q.id];
                var still = queue.some(function (x) { return x.id === q.id; });
                if (e && !still) { e.pending = false; e.updatedAt = r.now; }
                if (bad[q.id] && e) { e.error = bad[q.id]; toast('Could not save one entry: ' + bad[q.id] + '. Open it to fix it.', true); }
                else if (e) delete e.error;
            });
            if (r.lists) S.lists = keepLocal(r.lists);
            retryWait = 0; lastError = '';
            store(QKEY, queue.map(function (x) { return { op: x.op, id: x.id, entry: x.entry, at: x.at }; }));
        }, function (err) {
            batch.forEach(function (q) { q.sending = false; });
            lastError = err.message;
            if (err.code === 'AUTH') return;
            retryWait = err.slow ? 1000 : Math.min(15000, retryWait ? retryWait * 2 : 3000);   // 3 s, 6 s, 12 s, then every 15 s
            retryAt = Date.now() + retryWait;
        }).then(function () {
            flushing = false;
            renderSync();
            renderCurrent(true);
            if (queue.length) setTimeout(flush, Math.max(200, retryAt - Date.now()));
        });
    }
    function renderSync() {
        var box = $('rSync');
        if (!box) return;
        if (!queue.length) { box.className = 'r-sync ok'; box.innerHTML = '<i class="fas fa-check"></i> All saved'; return; }
        if (lastError && !flushing) {
            box.className = 'r-sync warn';
            box.innerHTML = '<i class="fas fa-triangle-exclamation"></i> ' + queue.length + ' not saved yet · ' + esc(/too long/.test(lastError) ? 'Google was slow' : /reach Google/.test(lastError) ? 'no internet' : 'trying again') + ' <button type="button" class="v-link" id="rSyncNow">Try now</button>';
            box.title = lastError;
            $('rSyncNow').onclick = function () { retryAt = 0; flush(); };
            return;
        }
        box.className = 'r-sync busy';
        var slow = flushing && flushStart && Date.now() - flushStart > 8000;
        box.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> Saving ' + queue.length + '…' + (slow ? ' Google is slow, still trying' : '');
        box.title = '';
    }
    window.addEventListener('beforeunload', function (e) { if (queue.length) { e.preventDefault(); e.returnValue = ''; } });
    window.addEventListener('online', function () { retryAt = 0; flush(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { pull(); flush(); } });
    setInterval(function () { if (S.loaded) pull(); }, 60000);

    /* ---------------------------------------------------------------
       Type-ahead lists (Party, Service): shows matches as you type; Enter picks or adds
       --------------------------------------------------------------- */
    var sug = $('rSuggest'), active = null;
    function rank(kind, q) {
        var names = visible(kind), u = S.usage[kind] || {}, ql = lower(q);
        var scored = [];
        names.forEach(function (n) {
            var nl = n.toLowerCase(), score;
            if (!ql) score = 0;
            else if (nl === ql) score = -1;
            else if (nl.indexOf(ql) === 0) score = 0;
            else if ((' ' + nl).indexOf(' ' + ql) >= 0) score = 1;
            else if (nl.indexOf(ql) >= 0) score = 2;
            else if (ql.length >= 3 && loose(nl, ql)) score = 3;
            else return;
            scored.push({ n: n, s: score, u: u[nl] || 0 });
        });
        scored.sort(function (a, b) { return a.s - b.s || b.u - a.u || a.n.localeCompare(b.n); });
        return scored.slice(0, 8).map(function (x) { return x.n; });
    }
    function loose(nl, ql) {                       // letters in order: "gpst" finds "Gupta Steel"
        var i = 0;
        for (var j = 0; j < nl.length && i < ql.length; j++) if (nl[j] === ql[i]) i++;
        return i === ql.length;
    }
    function hl(name, q) {
        var i = q ? name.toLowerCase().indexOf(q.toLowerCase()) : -1;
        if (i < 0) return esc(name);
        return esc(name.slice(0, i)) + '<mark>' + esc(name.slice(i, i + q.length)) + '</mark>' + esc(name.slice(i + q.length));
    }
    function openSuggest(input) {
        var kind = input.closest('.r-combo').dataset.kind, filter = input.closest('.r-combo').dataset.filter;
        var q = input.value.trim(), list = rank(kind, q);
        var exact = q && visible(kind).some(function (n) { return lower(n) === lower(q); });
        var items = list.map(function (n) { return { name: n }; });
        if (q && !exact && !filter) items.push({ add: q });
        if (!items.length) { closeSuggest(); return; }
        active = { input: input, kind: kind, items: items, i: q ? 0 : -1, filter: !!filter };
        sug.innerHTML = items.map(function (it, i) {
            return it.add ? '<li role="option" data-i="' + i + '" class="add"><i class="fas fa-plus"></i> Add “' + esc(it.add) + '” as a new ' + (kind === 'party' ? 'party' : 'service') + '</li>' :
                '<li role="option" data-i="' + i + '">' + hl(it.name, q) + '</li>';
        }).join('');
        var r = input.getBoundingClientRect();
        sug.style.left = r.left + 'px'; sug.style.top = (r.bottom + 4) + 'px'; sug.style.width = Math.max(r.width, 240) + 'px';
        sug.hidden = false;
        input.setAttribute('aria-expanded', 'true');
        paintActive();
    }
    function paintActive() {
        if (!active) return;
        Array.prototype.forEach.call(sug.children, function (li, i) { li.classList.toggle('on', i === active.i); });
        var on = sug.children[active.i];
        if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
    }
    function closeSuggest() { if (active) active.input.setAttribute('aria-expanded', 'false'); active = null; sug.hidden = true; }
    function pick(i) {
        if (!active) return false;
        var it = active.items[i], input = active.input, kind = active.kind;
        if (!it) return false;
        var name = it.add || it.name;
        input.value = name;
        closeSuggest();
        if (it.add) ensureListed(kind, name, true);
        input.dispatchEvent(new CustomEvent('picked', { detail: { name: name, isNew: !!it.add } }));
        return true;
    }
    sug.addEventListener('mousedown', function (e) {
        e.preventDefault();
        var li = e.target.closest('li');
        if (li && active) { var inp = active.input; pick(Number(li.dataset.i)); advance(inp); }
    });
    document.addEventListener('input', function (e) { if (e.target.closest && e.target.closest('.r-combo')) openSuggest(e.target); });
    document.addEventListener('focusin', function (e) { if (e.target.closest && e.target.closest('.r-combo') && !e.target.value) openSuggest(e.target); });
    document.addEventListener('focusout', function (e) { if (active && e.target === active.input) setTimeout(function () { if (active && document.activeElement !== active.input) closeSuggest(); }, 120); });
    window.addEventListener('resize', closeSuggest);
    document.addEventListener('scroll', function () { if (active) openSuggest(active.input); }, true);
    /* keys inside a type-ahead box; returns true when it used the key */
    function comboKey(e) {
        if (!active || e.target !== active.input) {
            if (e.key === 'ArrowDown' && e.target.closest && e.target.closest('.r-combo')) { openSuggest(e.target); e.preventDefault(); return true; }
            return false;
        }
        if (e.key === 'ArrowDown') { active.i = Math.min(active.items.length - 1, active.i + 1); paintActive(); e.preventDefault(); return true; }
        if (e.key === 'ArrowUp') { active.i = Math.max(0, active.i - 1); paintActive(); e.preventDefault(); return true; }
        if (e.key === 'Escape') { closeSuggest(); e.preventDefault(); e.stopPropagation(); return true; }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {           // Ctrl+Enter: take the highlighted name, then save
            if (active.i >= 0 && e.target.value.trim()) pick(active.i);
            return false;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && active.i >= 0 && e.target.value.trim()) {
            var inp = active.input;
            pick(active.i);
            if (e.key === 'Enter') { e.preventDefault(); advance(inp); }
            return true;
        }
        return false;
    }
    /* typed text that matches a list name in another case takes the list's spelling */
    function canonical(kind, text) {
        var t = String(text || '').trim();
        var m = S.lists[kind].filter(function (x) { return lower(x.n) === lower(t); })[0];
        return m ? m.n : t;
    }

    /* ---------------------------------------------------------------
       New entry
       --------------------------------------------------------------- */
    function setType(t) {
        S.form.type = t;
        document.querySelectorAll('.r-type-btn').forEach(function (b) { var on = b.dataset.type === t; b.classList.toggle('on', on); b.setAttribute('aria-checked', on ? 'true' : 'false'); });
        $('rForm').classList.toggle('is-pay', t === 'P');
        $('rForm').classList.toggle('is-due', t === 'D');
        $('rServiceLabel').textContent = t === 'P' ? 'Service / head (optional)' : 'Service';
        $('rSave').innerHTML = '<i class="fas fa-check"></i> ' + (S.form.editing ? 'Save changes' : 'Save ' + tw(t));
        if ($('rMode').innerHTML) paintModeAccount();
        updateAgainst();
    }
    function seg(boxId, names, current, onPick, addKind) {
        var box = $(boxId);
        box.innerHTML = names.map(function (n, i) {
            var on = lower(n) === lower(current);
            return '<button type="button" class="r-seg-btn' + (on ? ' on' : '') + '" role="radio" aria-checked="' + on + '" data-v="' + esc(n) + '" tabindex="' + (on || (!current && i === 0) ? 0 : -1) + '">' +
                (names.length < 10 ? '<span class="r-num">' + (i + 1) + '</span>' : '') + esc(n) + '</button>';
        }).join('') + (addKind ? '<button type="button" class="r-seg-add" title="' + (addKind === 'mode' ? 'Add a new mode' : 'Add a new bank account') + '"><i class="fas fa-plus"></i> ' + (addKind === 'mode' ? 'Add mode' : 'Add bank') + '</button>' : '');
        box.onclick = function (e) {
            if (e.target.closest('.r-seg-add')) { addInline(box, addKind, onPick); return; }
            var b = e.target.closest('.r-seg-btn'); if (b) { onPick(b.dataset.v, true); b.focus(); }
        };
        box.onkeydown = function (e) {
            var btns = Array.prototype.slice.call(box.querySelectorAll('.r-seg-btn'));
            var i = btns.indexOf(document.activeElement);
            var go = function (j) { j = (j + btns.length) % btns.length; onPick(btns[j].dataset.v, true); box.querySelectorAll('.r-seg-btn')[j].focus(); e.preventDefault(); };
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') go(i + 1);
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') go(i - 1);
            else if (/^[1-9]$/.test(e.key) && Number(e.key) <= btns.length) go(Number(e.key) - 1);
            else if (e.key === ' ') { if (i >= 0) go(i); }
        };
    }
    /* "+ Add mode" / "+ Add bank": type the name right there, Enter adds it and selects it */
    function addInline(box, kind, onPick) {
        var btn = box.querySelector('.r-seg-add');
        var wrap = el('<span class="r-seg-new"><input class="v-input" maxlength="60" spellcheck="false" aria-label="' + (kind === 'mode' ? 'New mode' : 'New bank account') + '" placeholder="' +
            (kind === 'mode' ? 'e.g. NEFT, Card' : 'e.g. HDFC CA') + '"><button type="button" class="v-btn v-btn--sm">Add</button><button type="button" class="r-ico" title="Cancel"><i class="fas fa-xmark"></i></button></span>');
        btn.replaceWith(wrap);
        var input = wrap.querySelector('input');
        var done = false;
        var cancel = function () { if (done) return; done = true; paintModeAccount(); };
        var go = function () {
            var name = input.value.replace(/\s+/g, ' ').trim();
            if (!name) { cancel(); return; }
            if (kind === 'account' && lower(name) === 'cash') { toast('Cash is already there: choose the mode Cash for cash in hand.', true); input.select(); return; }
            done = true;
            var have = S.lists[kind].filter(function (x) { return lower(x.n) === lower(name); })[0];
            if (have && have.h) {                                            // it was hidden: show it again
                have.h = 0;
                api('rnpList', { kind: kind, op: 'show', name: have.n }).then(function (r) { S.lists = keepLocal(r.lists); }).catch(function () {});
                toast('“' + have.n + '” was hidden; it is back in the list.');
            } else if (!have) {
                ensureListed(kind, name, true);
                api('rnpList', { kind: kind, op: 'add', name: name }).then(function (r) { S.lists = keepLocal(r.lists); if (S.view === 'lists') renderLists(); })
                    .catch(function () { /* saved with the first entry that uses it */ });
                toast('Added ' + (kind === 'mode' ? 'mode' : 'bank account') + ' “' + name + '”.');
            }
            onPick(have ? have.n : name, true);
            var b = box.querySelector('.r-seg-btn[data-v="' + (have ? have.n : name).replace(/"/g, '\\"') + '"]');
            if (b) b.focus();
        };
        input.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); go(); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); var f = box.querySelector('.r-seg-btn.on') || box.querySelector('.r-seg-add'); if (f) f.focus(); }
            else e.stopPropagation();                                     // typing here must not pick a mode by number
        });
        wrap.querySelector('.v-btn').onclick = function (e) { e.stopPropagation(); go(); };
        wrap.querySelector('.r-ico').onclick = function (e) { e.stopPropagation(); cancel(); };
        input.addEventListener('blur', function () { setTimeout(function () { if (!done && !wrap.contains(document.activeElement)) { if (input.value.trim()) go(); else cancel(); } }, 150); });
        input.focus();
    }
    function paintModeAccount() {
        var off = S.form.type === 'D';
        $('rModeWrap').classList.toggle('is-off', off);
        $('rAccountWrap').classList.toggle('is-off', off);
        $('rModeWrap').setAttribute('aria-disabled', off ? 'true' : 'false');
        var modes = visible('mode');
        seg('rMode', modes, S.form.mode, function (v, byUser) { S.form.mode = v; if (byUser) S.form.touched.mode = 1; if (isCash(v)) S.form.account = CASH; else if (S.form.account === CASH) S.form.account = lastPrefs().account || ''; paintModeAccount(); }, 'mode');
        var cash = isCash(S.form.mode);
        $('rAccountWrap').classList.toggle('is-cash', cash);
        if (cash) {
            $('rAccount').innerHTML = '<span class="r-cash-note"><i class="fas fa-wallet"></i> Cash in hand</span>';
            $('rAccount').onkeydown = null; $('rAccount').onclick = null;
        } else seg('rAccount', visible('account'), S.form.account, function (v, byUser) { S.form.account = v; if (byUser) S.form.touched.account = 1; paintModeAccount(); }, 'account');
        if (off) document.querySelectorAll('#rMode button, #rAccount button').forEach(function (b) { b.disabled = true; b.tabIndex = -1; });
        var m = lower(S.form.mode);
        $('rRefWrap').hidden = !S.form.mode || cash || off;
        $('rRefLabel').textContent = /cheque|chq/.test(m) ? 'Cheque no. (optional)' : /upi/.test(m) ? 'UPI ref / UTR (optional)' : 'Reference no. (optional)';
    }
    function lastPrefs() { return load(PKEY) || {}; }
    function resetForm(keep) {
        var p = lastPrefs();
        S.form.editing = null; S.form.touched = {};
        $('rEditing').hidden = true;
        $('rForm').classList.remove('editing');
        if (!keep) { setType('R'); $('rDate').value = today(); S.form.mode = p.mode || ''; S.form.account = p.account || ''; }
        if (!S.form.mode || !visible('mode').some(function (n) { return lower(n) === lower(S.form.mode); })) S.form.mode = visible('mode')[0] || '';
        if (isCash(S.form.mode)) S.form.account = CASH;
        else if (!S.form.account || S.form.account === CASH) S.form.account = p.account && p.account !== CASH ? p.account : '';
        ['rParty', 'rAmount', 'rService', 'rRef', 'rRemark'].forEach(function (id) { $(id).value = ''; $(id).classList.remove('bad'); });
        $('rPartyHint').innerHTML = ''; $('rAmountHint').textContent = '';
        S.form.against = null;
        setType(S.form.type);
        paintModeAccount();
        renderDay();
    }
    /* "Against due" on a receipt from a party that has money to collect (ticked by itself) */
    function updateAgainst() {
        var wrap = $('rAgainstWrap');
        if (!wrap) return;
        var party = canonical('party', $('rParty').value);
        var editing = S.form.editing && S.entries[S.form.editing];
        var x = party && S.form.type === 'R' ? dueOf(party, editing ? editing.id : '') : null;
        var out = x ? x.out : 0;
        if (!x || (out <= 0.004 && !(editing && isAgainst(editing)))) { wrap.hidden = true; return; }
        wrap.hidden = false;
        if (S.form.against === null || S.form.against === undefined) S.form.against = editing ? isAgainst(editing) : true;
        $('rAgainst').checked = !!S.form.against;
        $('rAgainstText').innerHTML = 'Against due · ' + (out > 0.004 ? money(out) + ' to collect' + (x.since ? ' since ' + esc(niceShort(x.since)) : '') + (x.services.length ? ' (' + esc(x.services.join(', ')) + ')' : '') : 'nothing left to collect');
        var fill = $('rAgainstFill');
        fill.hidden = !(out > 0.004);
        fill.textContent = 'Fill ' + money(out);
        fill.onclick = function () { $('rAmount').value = money(out, true); $('rAmountHint').textContent = ''; S.form.against = true; $('rAgainst').checked = true; $('rAmount').focus(); };
    }
    $('rAgainst').addEventListener('change', function () { S.form.against = this.checked; });
    function fillFromParty(name, isNew) {
        var hint = $('rPartyHint');
        var item = S.lists.party.filter(function (x) { return lower(x.n) === lower(name); })[0];
        if (item && item.local && !lastFor(name)) isNew = true;
        S.form.against = null;
        updateAgainst();
        if (isNew) { hint.innerHTML = '<span class="r-new"><i class="fas fa-plus"></i> New party: it is added to the list when you save.</span>'; return; }
        var last = lastFor(name, S.form.type) || lastFor(name);
        if (!last) { hint.innerHTML = ''; return; }
        var filled = [];
        var sameKind = last.type === S.form.type || (S.form.type === 'D' && last.type === 'R') || (S.form.type === 'R' && last.type === 'D');
        if (!$('rService').value && last.service && sameKind) { $('rService').value = last.service; filled.push(last.service); }
        if (S.form.type === 'D') {
            var xd = dueOf(name);
            hint.innerHTML = (xd && xd.out > 0.004 ? '<span class="r-due-note">Already ' + money(xd.out) + ' to collect from this party.</span> ' : '') +
                'Last ' + tw(last.type) + ': ' + money(last.amount) + ' on ' + niceShort(last.date) + (last.service ? ' · ' + esc(last.service) : '') +
                (filled.length ? ' <span class="r-filled">· filled in: ' + esc(filled.join(', ')) + '</span>' : '');
            return;
        }
        var lastMoney = last.type === 'D' ? lastFor(name, S.form.type === 'P' ? 'P' : 'R') : last;
        if (lastMoney && !S.form.touched.mode && lastMoney.mode && visible('mode').some(function (n) { return lower(n) === lower(lastMoney.mode); })) last = lastMoney;
        if (!S.form.touched.mode && last.mode && visible('mode').some(function (n) { return lower(n) === lower(last.mode); })) {
            S.form.mode = last.mode; S.form.account = last.account || (isCash(last.mode) ? CASH : S.form.account); filled.push(last.mode + (isCash(last.mode) ? '' : ' · ' + last.account));
            paintModeAccount();
        }
        hint.innerHTML = 'Last ' + tw(last.type) + ': ' + money(last.amount) + ' on ' + niceShort(last.date) + (last.service ? ' · ' + esc(last.service) : '') +
            (filled.length ? ' <span class="r-filled">· filled in: ' + esc(filled.join(', ')) + '</span>' : '');
    }
    function partyTyped() {
        var v = $('rParty').value.trim(), hint = $('rPartyHint');
        S.form.against = null;
        updateAgainst();
        if (!v) { hint.innerHTML = ''; return; }
        var exists = S.lists.party.some(function (x) { return lower(x.n) === lower(v); });
        if (exists) return;
        var near = rank('party', v).filter(function (n) { return similar(n, v); })[0];
        hint.innerHTML = '<span class="r-new"><i class="fas fa-plus"></i> New party' + (near ? ' — did you mean <button type="button" class="v-link" id="rNear">' + esc(near) + '</button>?' : ': added to the list when you save.') + '</span>';
        if (near) $('rNear').onclick = function () { $('rParty').value = near; fillFromParty(near, false); $('rAmount').focus(); };
    }
    function similar(a, b) {                          // a few letters apart, for "did you mean"
        a = lower(a); b = lower(b);
        if (Math.abs(a.length - b.length) > 3) return a.indexOf(b) === 0;
        var d = [], i, j;
        for (i = 0; i <= a.length; i++) { d[i] = [i]; }
        for (j = 1; j <= b.length; j++) d[0][j] = j;
        for (i = 1; i <= a.length; i++) for (j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        return d[a.length][b.length] <= Math.max(1, Math.floor(b.length / 5));
    }
    function parseAmount(s) {
        s = String(s || '').replace(/[₹,\s]/g, '');
        if (!s) return NaN;
        if (!/^[\d.+\-]+$/.test(s) || /[+\-]{2}/.test(s)) return NaN;
        var total = 0, ok = true;
        s.replace(/[+\-]?[^+\-]+/g, function (part) { var n = Number(part); if (isNaN(n)) ok = false; total += n; return ''; });
        return ok ? Math.round(total * 100) / 100 : NaN;
    }
    $('rAmount').addEventListener('input', function () {
        var v = this.value, n = parseAmount(v);
        $('rAmountHint').textContent = /[+\-]/.test(v.replace(/^-/, '')) && !isNaN(n) ? '= ' + money(n) : (!isNaN(n) && n >= 1000 ? money(n) : '');
        this.classList.remove('bad');
    });
    $('rAmount').addEventListener('blur', function () { var n = parseAmount(this.value); if (!isNaN(n) && n > 0) { this.value = money(n, true); $('rAmountHint').textContent = ''; } });
    $('rParty').addEventListener('picked', function (e) { this.classList.remove('bad'); fillFromParty(e.detail.name, e.detail.isNew); });
    $('rParty').addEventListener('input', function () { this.classList.remove('bad'); partyTyped(); });
    $('rParty').addEventListener('change', function () { var c = canonical('party', this.value); if (c !== this.value.trim()) this.value = c; if (S.lists.party.some(function (x) { return lower(x.n) === lower(c); })) fillFromParty(c, false); });
    $('rService').addEventListener('input', function () { this.classList.remove('bad'); });
    $('rDate').addEventListener('change', function () { renderDay(); });
    $('rDate').addEventListener('keydown', function (e) {
        if (e.key === 't' || e.key === 'T') { this.value = today(); e.preventDefault(); renderDay(); }
        if (e.key === 'y' || e.key === 'Y') { this.value = addDays(today(), -1); e.preventDefault(); renderDay(); }
    });
    document.querySelectorAll('.r-chip[data-day]').forEach(function (b) { b.onclick = function () { $('rDate').value = addDays(today(), Number(b.dataset.day)); renderDay(); $('rParty').focus(); }; });
    document.querySelectorAll('.r-type-btn').forEach(function (b) { b.onclick = function () { setType(b.dataset.type); if (!S.form.editing) renderDay(); $('rParty').focus(); }; });
    $('rCancelEdit').onclick = function () { resetForm(true); $('rParty').focus(); };

    var ORDER = ['rDate', 'rParty', 'rAmount', 'rMode', 'rAccount', 'rService', 'rRef', 'rRemark'];
    function advance(from) {
        var id = from.closest && from.closest('.r-seg') ? from.closest('.r-seg').id : from.id;
        var i = ORDER.indexOf(id);
        for (var j = i + 1; j < ORDER.length; j++) {
            var t = $(ORDER[j]);
            if (!t || t.closest('[hidden]') || t.closest('.is-off') || (ORDER[j] === 'rAccount' && isCash(S.form.mode))) continue;
            if (t.classList.contains('r-seg')) { var b = t.querySelector('.r-seg-btn.on') || t.querySelector('.r-seg-btn'); if (b) { b.focus(); return; } continue; }
            t.focus(); if (t.select) t.select();
            return;
        }
        save();
    }
    $('rForm').addEventListener('keydown', function (e) {
        if (comboKey(e)) return;
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); return; }
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
            var t = e.target;
            if (t.id === 'rSave' || t.classList.contains('r-type-btn') || t.classList.contains('r-chip') || t.classList.contains('v-link') || t.classList.contains('r-seg-add') || t.closest('.r-seg-new')) return;
            e.preventDefault();
            advance(t);
        }
        if (e.key === 'Escape') { e.preventDefault(); if (S.form.editing) resetForm(true); else { ['rParty', 'rAmount', 'rService', 'rRef', 'rRemark'].forEach(function (id) { $(id).value = ''; }); $('rPartyHint').innerHTML = ''; } $('rParty').focus(); }
    });
    document.addEventListener('keydown', function (e) {
        if (!S.loaded || $('vApp').hidden || !$('vModal').hidden) return;
        var k = e.code === 'KeyR' || lower(e.key) === 'r' ? 'R' : e.code === 'KeyP' || lower(e.key) === 'p' ? 'P' : e.code === 'KeyU' || lower(e.key) === 'u' ? 'D' : '';
        if (e.altKey && !e.ctrlKey && k) {
            e.preventDefault();
            if (S.view !== 'entry') show('entry');
            setType(k);
            if (!S.form.editing) renderDay();
            $('rParty').focus();
        }
    });
    $('rForm').addEventListener('submit', function (e) { e.preventDefault(); save(); });

    function fieldError(id, msg) {
        var f = $(id);
        if (f.classList.contains('r-seg')) { var b = f.querySelector('.r-seg-btn'); if (b) b.focus(); } else { f.classList.add('bad'); f.focus(); }
        toast(msg, true);
        return false;
    }
    function save() {
        closeSuggest();
        var due = S.form.type === 'D';
        var e = {
            type: S.form.type, date: $('rDate').value,
            party: canonical('party', $('rParty').value), amount: parseAmount($('rAmount').value),
            mode: due ? '' : S.form.mode, account: due ? '' : isCash(S.form.mode) ? CASH : S.form.account,
            service: canonical('service', $('rService').value), ref: due || $('rRef').closest('[hidden]') ? '' : $('rRef').value.trim(), remark: $('rRemark').value.trim(),
            against: S.form.type === 'R' && !$('rAgainstWrap').hidden && $('rAgainst').checked ? 'due' : ''
        };
        if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) return fieldError('rDate', 'Choose the date.');
        if (!e.party) return fieldError('rParty', 'Enter the party.');
        if (!(e.amount > 0)) return fieldError('rAmount', 'Enter an amount above zero.');
        if (!due && !e.mode) return fieldError('rMode', 'Choose the mode.');
        if (!due && !e.account) return fieldError('rAccount', 'Choose the account the money ' + (e.type === 'P' ? 'went out of.' : 'came into.'));
        if (e.type !== 'P' && !e.service) return fieldError('rService', 'Choose the service for this ' + tw(e.type) + '.');
        if (e.date > addDays(today(), 7) && !window.confirm('The date ' + nice(e.date) + ' is in the future. Save anyway?')) { $('rDate').focus(); return false; }
        if (!due) {
            store(PKEY, { mode: e.mode, account: e.account === CASH ? (lastPrefs().account || '') : e.account });
            if (isCash(e.mode)) store(PKEY, { mode: e.mode, account: lastPrefs().account || '' });
        }
        var editing = S.form.editing, id = editing || uid();
        change(editing ? 'edit' : 'add', id, e);
        var what = (e.type === 'P' ? 'Payment ' : e.type === 'D' ? 'Due ' : e.against ? 'Receipt against due ' : 'Receipt ') + money(e.amount) + ' · ' + e.party;
        if (editing) toast('Saved changes: ' + what);
        else toast('Saved ' + what.charAt(0).toLowerCase() + what.slice(1), false, { label: 'Undo', run: function () { change('delete', id); renderCurrent(); toast('Entry removed.'); } });
        resetForm(true);
        $('rParty').focus();
        renderSide();
        return true;
    }
    function editEntry(id) {
        var e = S.entries[id];
        if (!e) return;
        show('entry');
        S.form.editing = id; S.form.touched = { mode: 1, account: 1 };
        setType(e.type);
        $('rDate').value = e.date; $('rParty').value = e.party; $('rAmount').value = money(e.amount, true);
        if (e.type !== 'D') { S.form.mode = e.mode; S.form.account = e.account; }
        $('rService').value = e.service; $('rRef').value = e.ref; $('rRemark').value = e.remark;
        $('rPartyHint').innerHTML = ''; $('rAmountHint').textContent = '';
        S.form.against = isAgainst(e);
        paintModeAccount();
        updateAgainst();
        $('rEditing').hidden = false;
        $('rEditingText').textContent = 'Editing the ' + tw(e.type) + ' of ' + nice(e.date) + (e.addedBy ? ' (entered by ' + e.addedBy + ')' : '');
        $('rForm').classList.add('editing');
        setType(e.type);
        renderDay();
        $('rAmount').focus(); $('rAmount').select();
    }
    function copyEntry(id) {
        var e = S.entries[id];
        if (!e) return;
        show('entry');
        resetForm(true);
        setType(e.type);
        $('rParty').value = e.party; if (e.type !== 'D') { S.form.mode = e.mode; S.form.account = e.account; S.form.touched = { mode: 1, account: 1 }; }
        $('rService').value = e.service; $('rRemark').value = e.remark;
        S.form.against = null;
        paintModeAccount();
        updateAgainst();
        $('rAmount').focus();
    }
    function removeEntry(id) {
        var e = S.entries[id];
        if (!e) return;
        change('delete', id);
        if (S.form.editing === id) resetForm(true);
        renderCurrent();
        toast('Deleted ' + tw(e.type) + ' ' + money(e.amount) + ' · ' + e.party + '. It can be restored from Reports.', false,
            { label: 'Undo', run: function () { if (S.entries[id]) change('restore', id); else change('add', id, pickFields(e)); renderCurrent(); } });
    }
    function pickFields(e) { var o = {}; ['type', 'date', 'party', 'amount', 'mode', 'account', 'service', 'remark', 'ref', 'against'].forEach(function (k) { o[k] = e[k]; }); return o; }

    /* the list under the form */
    function rowsTable(list, opts) {
        if (!list.length) return '<div class="v-empty r-empty"><i class="fas fa-receipt"></i><strong>' + (opts.empty || 'No entries yet') + '</strong>' + (opts.emptySub || '') + '</div>';
        return '<div class="r-table-wrap"><table class="v-list r-list"><thead><tr>' + (opts.date ? '<th>Date</th>' : '') +
            '<th>Party</th><th class="hide-xs">Service</th><th class="hide-sm">Mode · account</th><th class="num">Amount</th><th class="hide-sm">Remark</th><th class="r-act"><span class="sr">Actions</span></th></tr></thead><tbody>' +
            list.map(function (e) {
                var st = e.error ? '<i class="fas fa-triangle-exclamation r-st bad" title="' + esc(e.error) + '"></i>' : e.pending ? '<i class="fas fa-circle-notch fa-spin r-st" title="Saving"></i>' : '';
                var cls = e.type === 'P' ? 'out' : e.type === 'D' ? 'due' : 'in';
                return '<tr data-id="' + esc(e.id) + '" class="' + (e.type === 'P' ? 'pay' : e.type === 'D' ? 'due' : 'rec') + (S.form.editing === e.id ? ' editing' : '') + '">' +
                    (opts.date ? '<td class="nowrap">' + esc(niceShort(e.date)) + '</td>' : '') +
                    '<td><span class="r-dir ' + cls + '" title="' + tw(e.type).replace(/^./, function (c) { return c.toUpperCase(); }) + '">' + (e.type === 'P' ? 'P' : e.type === 'D' ? 'D' : 'R') + '</span> ' + esc(e.party) + ' ' + st + '</td>' +
                    '<td class="hide-xs">' + esc(e.service) + '</td>' +
                    '<td class="hide-sm">' + (e.type === 'D' ? '<span class="v-muted">to collect</span>' : esc(e.mode) + (isCash(e.mode) ? '' : ' · ' + esc(e.account)) + (e.ref ? ' <span class="v-muted">#' + esc(e.ref) + '</span>' : '') + (isAgainst(e) ? ' <span class="r-tag due">against due</span>' : '')) + '</td>' +
                    '<td class="num r-amt ' + cls + '">' + (e.type === 'P' ? '−' : e.type === 'D' ? '' : '+') + money(e.amount) + '</td>' +
                    '<td class="hide-sm v-muted">' + esc(e.remark) + '</td>' +
                    '<td class="r-act"><button type="button" class="r-ico" data-act="edit" title="Edit"><i class="fas fa-pen"></i></button>' +
                    '<button type="button" class="r-ico" data-act="copy" title="New entry like this"><i class="far fa-copy"></i></button>' +
                    '<button type="button" class="r-ico" data-act="del" title="Delete"><i class="far fa-trash-can"></i></button></td></tr>';
            }).join('') + '</tbody></table></div>';
    }
    function bindRows(box) {
        box.onclick = function (ev) {
            var tr = ev.target.closest('tr[data-id]');
            if (!tr) return;
            var b = ev.target.closest('[data-act]'), id = tr.dataset.id;
            if (!b || b.dataset.act === 'edit') editEntry(id);
            else if (b.dataset.act === 'copy') copyEntry(id);
            else if (b.dataset.act === 'del') removeEntry(id);
        };
    }
    function renderDay() {
        var d = $('rDate').value || today();
        $('rDayLabel').textContent = d === today() ? 'today' : nice(d);
        var list;
        if (S.dayTab === 'day') list = live().filter(function (e) { return e.date === d; }).sort(function (a, b) { return String(b.addedAt).localeCompare(String(a.addedAt)); });
        else list = live().sort(function (a, b) { return String(b.addedAt).localeCompare(String(a.addedAt)); }).slice(0, 50);
        var rin = sum(list, 'R'), rout = sum(list, 'P'), rdue = sum(list, 'D');
        $('rDayTotals').innerHTML = S.dayTab === 'day' ? '<span class="in">Received ' + money(rin) + '</span><span class="out">Paid ' + money(rout) + '</span>' + (rdue ? '<span class="due">Due ' + money(rdue) + '</span>' : '') + '<span>Net ' + money(rin - rout) + '</span>' : '';
        var box = $('rDayList');
        box.innerHTML = rowsTable(list, { date: S.dayTab !== 'day', empty: S.dayTab === 'day' ? 'Nothing entered for this date yet' : 'No entries yet', emptySub: S.dayTab === 'day' ? 'Entries you save appear here straight away.' : '' });
        bindRows(box);
    }
    document.querySelectorAll('.r-tab').forEach(function (b) {
        b.onclick = function () { S.dayTab = b.dataset.list; document.querySelectorAll('.r-tab').forEach(function (x) { x.classList.toggle('active', x === b); }); renderDay(); };
    });
    function renderSide() {
        var t = today(), rin = 0, rout = 0, n = 0;
        live().forEach(function (e) { if (e.date !== t) return; n++; if (e.type === 'P') rout += e.amount; else if (e.type === 'R') rin += e.amount; });
        $('rSideIn').textContent = money(rin); $('rSideOut').textContent = money(rout);
        var tc = toCollect();
        $('rSideDue').textContent = money(tc.total);
        $('rSideCount').textContent = n + ' entr' + (n === 1 ? 'y' : 'ies');
    }

    /* ---------------------------------------------------------------
       Periods (used by Overview and Reports)
       --------------------------------------------------------------- */
    function period(key) {
        var t = today(), d = new Date(t + 'T00:00:00'), y = d.getFullYear(), m = d.getMonth();
        var monthStart = function (yy, mm) { return iso(new Date(yy, mm, 1)); }, monthEnd = function (yy, mm) { return iso(new Date(yy, mm + 1, 0)); };
        var fy = fyStart(t), fyY = Number(fy.slice(0, 4));
        var wk = (d.getDay() + 6) % 7;                                     // week starts Monday
        switch (key) {
            case 'today': return { from: t, to: t, label: 'Today' };
            case 'yesterday': var yd = addDays(t, -1); return { from: yd, to: yd, label: 'Yesterday' };
            case 'week': return { from: addDays(t, -wk), to: t, label: 'This week' };
            case 'lastweek': return { from: addDays(t, -wk - 7), to: addDays(t, -wk - 1), label: 'Last week' };
            case 'month': return { from: monthStart(y, m), to: monthEnd(y, m), label: 'This month' };
            case 'lastmonth': return { from: monthStart(y, m - 1), to: monthEnd(y, m - 1), label: 'Last month' };
            case 'quarter': var qs = Math.floor(((m + 9) % 12) / 3) * 3, qm = (qs + 3) % 12, qy = m < 3 ? y - (qm >= 3 ? 1 : 0) : y;
                return { from: monthStart(qy, qm), to: monthEnd(qy, qm + 2), label: 'This quarter' };
            case 'fy': return { from: fy, to: (fyY + 1) + '-03-31', label: fyLabel(fy) };
            case 'lastfy': return { from: (fyY - 1) + '-04-01', to: fyY + '-03-31', label: fyLabel((fyY - 1) + '-04-01') };
            case 'all': return { from: '0000-01-01', to: '9999-12-31', label: 'All dates' };
        }
        return null;
    }
    var PERIODS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['lastweek', 'Last week'], ['month', 'This month'], ['lastmonth', 'Last month'],
        ['quarter', 'This quarter'], ['fy', 'This financial year'], ['lastfy', 'Last financial year'], ['all', 'All dates'], ['custom', 'Choose dates…']];
    function inRange(e, p) { return e.date >= p.from && e.date <= p.to; }
    function sum(list, type) { return list.reduce(function (a, e) { return a + (!type || e.type === type ? e.amount : 0); }, 0); }

    /* ---------------------------------------------------------------
       Overview
       --------------------------------------------------------------- */
    function renderOverview() {
        var chips = [['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['lastmonth', 'Last month'], ['fy', 'This FY'], ['lastfy', 'Last FY']];
        $('rOvPeriod').innerHTML = chips.map(function (c) { return '<button type="button" class="r-chip' + (S.ovPeriod === c[0] ? ' on' : '') + '" data-p="' + c[0] + '">' + c[1] + '</button>'; }).join('');
        $('rOvPeriod').onclick = function (e) { var b = e.target.closest('[data-p]'); if (b) { S.ovPeriod = b.dataset.p; renderOverview(); } };
        var p = period(S.ovPeriod), all = live(), list = all.filter(function (e) { return inRange(e, p); });
        $('rOvRange').textContent = p.from === p.to ? nice(p.from) : nice(p.from) + ' – ' + nice(p.to);
        paintEye();
        var rin = sum(list, 'R'), rout = sum(list, 'P'), rdue = sum(list, 'D');
        var nr = list.filter(function (e) { return e.type === 'R'; }).length, np = list.filter(function (e) { return e.type === 'P'; }).length;
        var tc = toCollect();
        $('rOvTiles').innerHTML =
            tile('Received', money(rin), nr + ' receipt' + (nr === 1 ? '' : 's'), 'in') +
            tile('Paid', money(rout), np + ' payment' + (np === 1 ? '' : 's'), 'out') +
            tile('Net', money(rin - rout), rin - rout >= 0 ? 'more received than paid' : 'more paid than received', '') +
            tile('To collect', money(tc.total), tc.n + ' part' + (tc.n === 1 ? 'y' : 'ies') + ' · as on today' + (rdue ? ' · ' + money(rdue) + ' marked due this period' : ''), 'due');
        renderCollect();
        // balances
        var accs = [CASH].concat(visible('account'));
        all.forEach(function (e) { if (e.account && accs.indexOf(e.account) < 0) accs.push(e.account); });
        $('rOvBal').innerHTML = accs.map(function (a) {
            var b = balance(a, today());
            return '<div class="r-bal-card"><span class="r-bal-name">' + (a === CASH ? '<i class="fas fa-wallet"></i> Cash in hand' : '<i class="fas fa-building-columns"></i> ' + esc(a)) + '</span>' +
                '<span class="r-bal-num' + (b.bal < 0 ? ' neg' : '') + '">' + money(b.bal) + '</span><span class="v-muted v-small">' + (b.open ? 'opening ' + money(b.open.amount) + (b.open.date ? ' on ' + nice(b.open.date) : '') : 'no opening balance set') + '</span></div>';
        }).join('');
        // charts
        var fy = (S.ovPeriod === 'lastfy' ? period('lastfy') : { from: fyStart(p.to > today() ? today() : p.to) });
        monthChart($('rChMonths'), all, fy.from);
        barList($('rChService'), group(list.filter(function (e) { return e.type === 'R'; }), 'service'), 'in', 'No receipts in this period');
        barList($('rChParty'), group(list.filter(function (e) { return e.type === 'R'; }), 'party').slice(0, 10), 'in', 'No receipts in this period');
        barList($('rChMode'), group(noDues(list), 'mode', true), 'both', 'No entries in this period');
        barList($('rChPay'), group(list.filter(function (e) { return e.type === 'P'; }), 'service'), 'out', 'No payments in this period');
    }
    /* The four boxes keep their amounts hidden (xxxxx) until the eye button is pressed. */
    var MASK = '₹ xxxxx';
    function tile(label, num, sub, cls) {
        if (!S.ovShow) { num = MASK; sub = String(sub).replace(/−?₹[\d,.]+/g, MASK); }
        return '<div class="v-panel v-stat r-stat ' + cls + (S.ovShow ? '' : ' masked') + '"' + (cls === 'due' ? ' data-go="dues" role="button" tabindex="0" title="See all dues"' : '') + '><span class="v-stat-label">' + esc(label) + '</span><span class="v-stat-num">' + esc(num) + '</span><span class="v-stat-sub">' + esc(sub) + '</span></div>';
    }
    function paintEye() {
        var b = $('rOvEye');
        b.setAttribute('aria-pressed', S.ovShow ? 'true' : 'false');
        b.title = S.ovShow ? 'Hide the amounts' : 'Show the amounts';
        b.innerHTML = '<i class="far ' + (S.ovShow ? 'fa-eye-slash' : 'fa-eye') + '"></i> <span>' + (S.ovShow ? 'Hide amounts' : 'Show amounts') + '</span>';
    }
    $('rOvEye').addEventListener('click', function () { S.ovShow = !S.ovShow; renderOverview(); });
    function balance(account, upto) {
        var open = (S.settings.openings || {})[account] || null;
        var from = open && open.date ? open.date : '0000-01-01';
        var bal = open ? Number(open.amount) || 0 : 0;
        live().forEach(function (e) {
            if (e.type === 'D' || e.account !== account || e.date < from || e.date > upto) return;
            bal += e.type === 'P' ? -e.amount : e.amount;
        });
        return { bal: Math.round(bal * 100) / 100, open: open && (open.amount || open.date) ? open : null };
    }
    function group(list, key, split) {
        var m = {};
        list.forEach(function (e) {
            var k = e[key] || (key === 'service' ? (e.type === 'P' ? '(no head)' : '(no service)') : '(none)');
            var g = m[lower(k)] = m[lower(k)] || { name: k, r: 0, p: 0, d: 0, n: 0 };
            g.n++; if (e.type === 'P') g.p += e.amount; else if (e.type === 'D') g.d += e.amount; else g.r += e.amount;
        });
        return Object.keys(m).map(function (k) { return m[k]; }).sort(function (a, b) { return (b.r + b.p + b.d) - (a.r + a.p + a.d); });
    }
    /* "To collect": who owes money now, biggest first */
    function renderCollect() {
        var box = $('rChDue');
        var rows = Object.keys(S.dues || {}).map(function (k) { return S.dues[k]; }).filter(function (x) { return x.out > 0.004; })
            .sort(function (a, b) { return b.out - a.out; });
        if (!rows.length) { box.innerHTML = '<div class="r-chart-empty">Nothing to collect. Mark an amount as due with the Due button on New entry.</div>'; return; }
        var max = rows[0].out, shown = rows.slice(0, 12);
        box.innerHTML = '<ul class="r-bars r-collect">' + shown.map(function (x) {
            var d = daysSince(x.since);
            return '<li data-party="' + esc(x.name) + '" data-tip="' + esc(x.name + ' · ' + money(x.out) + ' to collect · pending since ' + nice(x.since) + (x.services.length ? ' · ' + x.services.join(', ') : '')) + '" role="button" tabindex="0">' +
                '<span class="r-bar-name" title="' + esc(x.name) + '">' + esc(x.name) + '<span class="r-collect-sub">' + (d === 0 ? 'today' : d + ' day' + (d === 1 ? '' : 's')) + (x.services.length ? ' · ' + esc(x.services.join(', ')) : '') + '</span></span>' +
                '<span class="r-bar-cells"><span class="r-bar-track"><span class="r-bar due" style="width:' + Math.max(1.5, x.out / max * 100) + '%"></span><span class="r-bar-val">' + money(x.out) + '</span></span></span></li>';
        }).join('') + '</ul>' + (rows.length > shown.length ? '<button type="button" class="v-link r-collect-more" data-go="dues">See all ' + rows.length + ' parties</button>' : '');
    }
    document.addEventListener('click', function (e) {
        var li = e.target.closest && e.target.closest('#rChDue li[data-party]');
        if (li) { openStatement(li.dataset.party); return; }
        var go = e.target.closest && e.target.closest('#view-overview [data-go="dues"]');
        if (go) { show('reports'); $('rpType').value = 'dues'; S.rep.sort = null; renderReport(); }
    });
    function openStatement(party) {
        show('reports'); $('rpType').value = 'statement'; $('rpParty').value = party; $('rpPeriod').value = 'all'; setPeriodDates(); S.rep.sort = null; renderReport();
    }
    /* Horizontal bars with the value at the tip; one series (or receipts + payments side by side for "both") */
    function barList(box, rows, which, empty) {
        if (!rows.length) { box.innerHTML = '<div class="r-chart-empty">' + esc(empty) + '</div>'; return; }
        var max = Math.max.apply(null, rows.map(function (g) { return which === 'both' ? Math.max(g.r, g.p) : which === 'out' ? g.p : g.r; })) || 1;
        box.innerHTML = (which === 'both' ? '<div class="r-legend r-legend-sm"><span><i class="r-key in"></i> Receipts</span><span><i class="r-key out"></i> Payments</span></div>' : '') +
            '<ul class="r-bars">' + rows.map(function (g, i) {
                var bar = function (v, cls) { return '<span class="r-bar-track"><span class="r-bar ' + cls + '" style="width:' + Math.max(v ? 1.5 : 0, v / max * 100) + '%"></span><span class="r-bar-val">' + (v ? short(v) : '') + '</span></span>'; };
                var tip = esc(g.name) + ' · ' + (which !== 'out' ? 'received ' + money(g.r) : '') + (which === 'both' ? ' · ' : '') + (which !== 'in' ? 'paid ' + money(g.p) : '') + ' · ' + g.n + ' entr' + (g.n === 1 ? 'y' : 'ies');
                return '<li data-tip="' + tip + '"><span class="r-bar-name" title="' + esc(g.name) + '">' + esc(g.name) + '</span><span class="r-bar-cells">' +
                    (which === 'both' ? bar(g.r, 'in') + bar(g.p, 'out') : bar(which === 'out' ? g.p : g.r, which)) + '</span></li>';
            }).join('') + '</ul>';
    }
    /* Month-by-month columns for one financial year (receipts and payments side by side) */
    function monthChart(box, all, fyFrom) {
        var y = Number(fyFrom.slice(0, 4)), months = [];
        for (var i = 0; i < 12; i++) {
            var dt = new Date(y, 3 + i, 1), key = dt.getFullYear() + '-' + pad(dt.getMonth() + 1);
            months.push({ key: key, label: dt.toLocaleDateString('en-IN', { month: 'short' }), long: dt.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }), r: 0, p: 0 });
        }
        all.forEach(function (e) { if (e.type === 'D') return; var m = months.filter(function (x) { return x.key === e.date.slice(0, 7); })[0]; if (m) { if (e.type === 'P') m.p += e.amount; else m.r += e.amount; } });
        var max = Math.max.apply(null, months.map(function (m) { return Math.max(m.r, m.p); }));
        if (!max) { box.innerHTML = '<div class="r-chart-empty">No entries in ' + fyLabel(fyFrom) + ' yet</div>'; return; }
        var step = niceStep(max / 4), top = Math.ceil(max / step) * step;
        var W = 720, H = 240, L = 54, B = 26, T = 10, slot = (W - L - 8) / 12, bw = Math.min(16, (slot - 10) / 2);
        var yv = function (v) { return T + (H - T - B) * (1 - v / top); };
        var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="r-svg" role="img" aria-label="Receipts and payments by month, ' + fyLabel(fyFrom) + '">';
        for (var t = 0; t <= top + 1e-9; t += step) svg += '<line x1="' + L + '" x2="' + (W - 4) + '" y1="' + yv(t) + '" y2="' + yv(t) + '" class="r-grid-line"/><text x="' + (L - 8) + '" y="' + (yv(t) + 4) + '" class="r-axis" text-anchor="end">' + short(t) + '</text>';
        months.forEach(function (m, i) {
            var cx = L + slot * i + slot / 2;
            var col = function (v, x, cls) {
                if (!v) return '';
                var h = Math.max(2, (H - T - B) * v / top), y0 = H - B, r = Math.min(4, h / 2, bw / 2);
                return '<path class="r-col ' + cls + '" d="M' + x + ' ' + y0 + 'V' + (y0 - h + r) + 'Q' + x + ' ' + (y0 - h) + ' ' + (x + r) + ' ' + (y0 - h) + 'H' + (x + bw - r) + 'Q' + (x + bw) + ' ' + (y0 - h) + ' ' + (x + bw) + ' ' + (y0 - h + r) + 'V' + y0 + 'Z"/>';
            };
            svg += '<g class="r-month" data-tip="' + esc(m.long + ' · received ' + money(m.r) + ' · paid ' + money(m.p) + ' · net ' + money(m.r - m.p)) + '">' +
                '<rect x="' + (cx - slot / 2) + '" y="' + T + '" width="' + slot + '" height="' + (H - T) + '" class="r-hit"/>' +
                col(m.r, cx - bw - 1, 'in') + col(m.p, cx + 1, 'out') +
                '<text x="' + cx + '" y="' + (H - 8) + '" class="r-axis" text-anchor="middle">' + m.label + '</text></g>';
        });
        svg += '<line x1="' + L + '" x2="' + (W - 4) + '" y1="' + (H - B) + '" y2="' + (H - B) + '" class="r-base"/></svg>';
        box.innerHTML = svg + '<div class="v-muted v-small r-chart-note">' + fyLabel(fyFrom) + ' · point at a month for its numbers</div>';
    }
    function niceStep(x) { var p = Math.pow(10, Math.floor(Math.log10(x || 1))), f = x / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; }
    /* hover tooltip for chart marks */
    var tipEl = $('rTip');
    document.addEventListener('mousemove', function (e) {
        var t = e.target.closest && e.target.closest('#view-overview [data-tip]');
        if (!t) { tipEl.hidden = true; return; }
        tipEl.textContent = t.getAttribute('data-tip');
        tipEl.hidden = false;
        var x = Math.min(window.innerWidth - tipEl.offsetWidth - 12, e.clientX + 14), y = e.clientY + 16;
        if (y + tipEl.offsetHeight > window.innerHeight - 8) y = e.clientY - tipEl.offsetHeight - 12;
        tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
    });

    /* ---------------------------------------------------------------
       Reports
       --------------------------------------------------------------- */
    var REPORTS = {
        day: 'Day book', dues: 'Dues to collect', party: 'Party-wise summary', statement: 'Party statement', service: 'Service-wise summary',
        account: 'Account and mode summary', book: 'Cash / bank book', month: 'Month-wise summary'
    };
    function initReports() {
        $('rpPeriod').innerHTML = PERIODS.map(function (p) { return '<option value="' + p[0] + '">' + p[1] + '</option>'; }).join('');
        $('rpPeriod').value = 'month';
        setPeriodDates();
        ['rpType', 'rpKind', 'rpMode', 'rpAccount', 'rpDeleted'].forEach(function (id) { $(id).addEventListener('change', function () { S.rep.sort = null; renderReport(); }); });
        $('rpPeriod').addEventListener('change', function () { setPeriodDates(); renderReport(); });
        ['rpFrom', 'rpTo'].forEach(function (id) { $(id).addEventListener('change', function () { $('rpPeriod').value = 'custom'; renderReport(); }); });
        var deb = 0;
        ['rpSearch', 'rpParty', 'rpService'].forEach(function (id) {
            $(id).addEventListener('input', function () { clearTimeout(deb); deb = setTimeout(renderReport, 200); });
            $(id).addEventListener('picked', renderReport);
            $(id).addEventListener('keydown', function (e) { if (comboKey(e)) return; if (e.key === 'Enter') { e.preventDefault(); closeSuggest(); renderReport(); } });
        });
        $('rpReset').onclick = function () {
            $('rpKind').value = ''; $('rpParty').value = ''; $('rpService').value = ''; $('rpMode').value = ''; $('rpAccount').value = ''; $('rpSearch').value = ''; $('rpDeleted').checked = false;
            $('rpPeriod').value = 'month'; setPeriodDates(); renderReport();
        };
        $('rpCsv').onclick = exportCsv;
        $('rpPrint').onclick = printReport;
    }
    function fillReportSelects() {
        var keep = { m: $('rpMode').value, a: $('rpAccount').value };
        $('rpMode').innerHTML = '<option value="">All modes</option>' + visible('mode').map(function (n) { return '<option>' + esc(n) + '</option>'; }).join('');
        $('rpAccount').innerHTML = '<option value="">All accounts</option><option value="' + CASH + '">Cash in hand</option>' + visible('account').map(function (n) { return '<option>' + esc(n) + '</option>'; }).join('');
        $('rpMode').value = keep.m; $('rpAccount').value = keep.a;
    }
    function setPeriodDates() {
        var p = period($('rpPeriod').value);
        if (p) { $('rpFrom').value = p.from === '0000-01-01' ? '' : p.from; $('rpTo').value = p.to === '9999-12-31' ? '' : p.to; }
    }
    function repFilters() {
        return {
            type: $('rpType').value, kind: $('rpKind').value,
            from: $('rpFrom').value || '0000-01-01', to: $('rpTo').value || '9999-12-31',
            party: $('rpParty').value.trim(), service: $('rpService').value.trim(), mode: $('rpMode').value, account: $('rpAccount').value,
            q: lower($('rpSearch').value), deleted: $('rpDeleted').checked
        };
    }
    function matches(e, f, ignoreDates) {
        if (!ignoreDates && (e.date < f.from || e.date > f.to)) return false;
        if (f.kind && (f.kind === 'A' ? !isAgainst(e) : e.type !== f.kind)) return false;
        if (f.party && lower(e.party) !== lower(f.party)) return false;
        if (f.service && lower(e.service) !== lower(f.service)) return false;
        if (f.mode && lower(e.mode) !== lower(f.mode)) return false;
        if (f.account && e.account !== f.account) return false;
        if (f.q) {
            var hay = lower([e.party, e.service, e.remark, e.ref, e.mode, e.account, e.amount, money(e.amount, true), e.type === 'D' ? 'due' : '', isAgainst(e) ? 'against due' : ''].join(' '));
            if (hay.indexOf(f.q) < 0) return false;
        }
        return true;
    }
    function periodText(f) {
        if (f.from === '0000-01-01' && f.to === '9999-12-31') return 'All dates';
        if (f.from === '0000-01-01') return 'Up to ' + nice(f.to);
        if (f.to === '9999-12-31') return 'From ' + nice(f.from);
        return f.from === f.to ? nice(f.from) : nice(f.from) + ' to ' + nice(f.to);
    }
    function filterText(f) {
        var parts = [];
        if (f.kind) parts.push(f.kind === 'R' ? 'Receipts only' : f.kind === 'D' ? 'Dues only' : f.kind === 'A' ? 'Receipts against due' : 'Payments only');
        if (f.party) parts.push('Party: ' + f.party);
        if (f.service) parts.push('Service: ' + f.service);
        if (f.mode) parts.push('Mode: ' + f.mode);
        if (f.account) parts.push('Account: ' + (f.account === CASH ? 'Cash in hand' : f.account));
        if (f.q) parts.push('Search: “' + $('rpSearch').value.trim() + '”');
        return parts.join(' · ');
    }
    /* Builds the current report as { title, head:[{t, num}], rows:[[cells]], foot:[cells], note, ids:[] } */
    function buildReport() {
        var f = repFilters(), all = Object.keys(S.entries).map(function (k) { return S.entries[k]; });
        var pool = all.filter(function (e) { return (f.deleted && f.type === 'day') || !e.deleted; });
        var list = pool.filter(function (e) { return matches(e, f); });
        var R = { title: REPORTS[f.type], period: periodText(f), filters: filterText(f), head: [], rows: [], foot: null, note: '', ids: [], cls: [] };
        var bySort = function (a, b) { return a.date.localeCompare(b.date) || String(a.addedAt).localeCompare(String(b.addedAt)); };
        var mm = function (n) { return n ? money(n, true) : ''; };
        var tot = function (l) { var r = sum(l, 'R'), p = sum(l, 'P'); return { r: r, p: p, n: r - p, d: sum(l, 'D') }; };
        var asOn = f.to >= today() ? '' : f.to;                                 // dues: never "as on" a future date
        if (f.type === 'day') {
            list.sort(bySort);
            R.head = [{ t: 'Date' }, { t: 'Party' }, { t: 'Service' }, { t: 'Mode' }, { t: 'Account' }, { t: 'Ref' }, { t: 'Remark' }, { t: 'Due', num: 1 }, { t: 'Receipt', num: 1 }, { t: 'Payment', num: 1 }];
            list.forEach(function (e) {
                R.rows.push([nice(e.date), e.party, e.service, e.type === 'D' ? '' : e.mode, e.type === 'D' ? '' : e.account === CASH ? 'Cash' : e.account, e.ref,
                    [isAgainst(e) ? 'Against due' : '', e.remark, e.deleted ? '(deleted)' : ''].filter(Boolean).join(' · '),
                    e.type === 'D' ? mm(e.amount) : '', e.type === 'R' ? mm(e.amount) : '', e.type === 'P' ? mm(e.amount) : '']);
                R.ids.push(e.id); R.cls.push((e.deleted ? 'deleted' : '') + (e.type === 'D' ? ' due' : ''));
            });
            var t = tot(list.filter(function (e) { return !e.deleted; }));
            R.foot = ['Total (' + list.filter(function (e) { return !e.deleted; }).length + ' entries)', '', '', '', '', '', 'Net ' + money(t.n, true), money(t.d, true), money(t.r, true), money(t.p, true)];
        } else if (f.type === 'dues') {
            // who owes what, as on the end of the period
            var dm = duesAsOn(asOn);
            var drows = Object.keys(dm).map(function (k) { return dm[k]; }).filter(function (x) {
                if (Math.abs(x.out) < 0.005) return false;
                if (f.party && lower(x.name) !== lower(f.party)) return false;
                if (f.service && !x.services.some(function (v) { return lower(v) === lower(f.service); })) return false;
                if (f.q && lower(x.name + ' ' + x.services.join(' ')).indexOf(f.q) < 0) return false;
                return true;
            }).sort(function (a, b) { return b.out - a.out; });
            R.title = 'Dues to collect';
            R.period = 'As on ' + (asOn ? nice(asOn) : 'today');
            R.filters = [f.party ? 'Party: ' + f.party : '', f.service ? 'Service: ' + f.service : '', f.q ? 'Search: “' + $('rpSearch').value.trim() + '”' : ''].filter(Boolean).join(' · ');
            R.head = [{ t: 'Party' }, { t: 'For' }, { t: 'Pending since' }, { t: 'Days', num: 1 }, { t: 'Marked due', num: 1 }, { t: 'Received against', num: 1 }, { t: 'To collect', num: 1 }];
            var dt = { d: 0, g: 0, o: 0 };
            drows.forEach(function (x) {
                R.rows.push([x.name, x.services.join(', '), x.since ? nice(x.since) : '', x.since ? String(daysSince(x.since)) : '', mm(x.due), mm(x.got), x.out < 0 ? money(-x.out, true) + ' advance' : money(x.out, true)]);
                R.ids.push(''); R.cls.push(x.out < 0 ? 'advance' : ''); (R.parties = R.parties || []).push(x.name);
                dt.d += x.due; dt.g += x.got; dt.o += x.out;
            });
            R.foot = ['Total (' + drows.length + ' part' + (drows.length === 1 ? 'y' : 'ies') + ')', '', '', '', money(dt.d, true), money(dt.g, true), money(dt.o, true)];
            R.note = 'A receipt lowers a due only when “Against due” was ticked on it. Click a party for its statement.';
        } else if (f.type === 'party' || f.type === 'service') {
            var g = group(list, f.type);
            var dp = f.type === 'party' ? duesAsOn(asOn) : null;
            R.head = [{ t: f.type === 'party' ? 'Party' : 'Service' }, { t: 'Receipts', num: 1 }, { t: 'Payments', num: 1 }, { t: 'Net', num: 1 }, { t: 'Marked due', num: 1 }].concat(dp ? [{ t: 'To collect', num: 1 }] : []).concat([{ t: 'Entries', num: 1 }, { t: 'Last date' }]);
            var collect = 0;
            g.forEach(function (x) {
                var last = list.filter(function (e) { return lower(e[f.type] || (f.type === 'service' ? (e.type === 'P' ? '(no head)' : '(no service)') : '(none)')) === lower(x.name); }).map(function (e) { return e.date; }).sort().pop();
                var o = dp && dp[lower(x.name)] ? dp[lower(x.name)].out : 0;
                collect += o;
                R.rows.push([x.name, mm(x.r), mm(x.p), money(x.r - x.p, true), mm(x.d)].concat(dp ? [o ? money(o, true) : ''] : []).concat([String(x.n), nice(last)]));
                if (f.type === 'party') (R.parties = R.parties || []).push(x.name);
            });
            var t2 = tot(list);
            R.foot = ['Total (' + g.length + ')', money(t2.r, true), money(t2.p, true), money(t2.n, true), money(t2.d, true)].concat(dp ? [money(collect, true)] : []).concat([String(list.length), '']);
            if (dp) R.note = '“To collect” is as on ' + (asOn ? nice(asOn) : 'today') + '. Click a party for its statement.';
        } else if (f.type === 'statement') {
            if (!f.party) { R.note = 'Choose a party above to see its statement.'; return R; }
            var beforeF = Object.assign({}, f, { to: addDays(f.from === '0000-01-01' ? '0001-01-02' : f.from, -1), from: '0000-01-01' });
            var before = pool.filter(function (e) { return matches(e, beforeF); });
            var hasDue = pool.some(function (e) { return lower(e.party) === lower(f.party) && (e.type === 'D' || isAgainst(e)); });
            list.sort(bySort);
            R.title = 'Party statement: ' + f.party;
            if (hasDue) {
                // running "to collect": a due adds, a receipt against due takes off
                var dueStep = function (e) { return e.type === 'D' ? e.amount : isAgainst(e) ? -e.amount : 0; };
                var ob = before.reduce(function (a, e) { return a + dueStep(e); }, 0), run = ob;
                R.head = [{ t: 'Date' }, { t: 'Particulars' }, { t: 'Mode' }, { t: 'Due', num: 1 }, { t: 'Receipt', num: 1 }, { t: 'Payment', num: 1 }, { t: 'To collect', num: 1 }];
                if (f.from !== '0000-01-01') R.rows.push([nice(f.from), 'Opening (to collect before this date)', '', '', '', '', money(ob, true)]), R.ids.push(''), R.cls.push('open');
                list.forEach(function (e) {
                    run += dueStep(e);
                    R.rows.push([nice(e.date), [e.type === 'D' ? 'Due' : isAgainst(e) ? 'Against due' : '', e.service, e.remark, e.ref ? '#' + e.ref : ''].filter(Boolean).join(' · '),
                        e.type === 'D' ? '' : e.mode + (isCash(e.mode) ? '' : ' · ' + e.account), e.type === 'D' ? mm(e.amount) : '', e.type === 'R' ? mm(e.amount) : '', e.type === 'P' ? mm(e.amount) : '', money(run, true)]);
                    R.ids.push(e.id); R.cls.push(e.type === 'D' ? 'due' : '');
                });
                var t3d = tot(list);
                R.foot = ['Total', '', '', money(t3d.d, true), money(t3d.r, true), money(t3d.p, true), money(run, true)];
                R.note = '“To collect” goes up with each due and down with each receipt marked “Against due”.';
            } else {
                var open = tot(before).n, bal = open;
                R.head = [{ t: 'Date' }, { t: 'Particulars' }, { t: 'Mode' }, { t: 'Receipt', num: 1 }, { t: 'Payment', num: 1 }, { t: 'Balance', num: 1 }];
                if (f.from !== '0000-01-01') R.rows.push([nice(f.from), 'Opening (received less paid before this date)', '', '', '', money(open, true)]), R.ids.push(''), R.cls.push('open');
                list.forEach(function (e) {
                    bal += e.type === 'R' ? e.amount : -e.amount;
                    R.rows.push([nice(e.date), [e.service, e.remark, e.ref ? '#' + e.ref : ''].filter(Boolean).join(' · '), e.mode + (isCash(e.mode) ? '' : ' · ' + e.account), e.type === 'R' ? mm(e.amount) : '', e.type === 'P' ? mm(e.amount) : '', money(bal, true)]);
                    R.ids.push(e.id); R.cls.push('');
                });
                var t3 = tot(list);
                R.foot = ['Total', '', '', money(t3.r, true), money(t3.p, true), money(bal, true)];
            }
        } else if (f.type === 'account') {
            var m = {};
            noDues(list).forEach(function (e) {
                var k = (e.account === CASH ? 'Cash in hand' : e.account) + '\u0000' + e.mode;
                var x = m[k] = m[k] || { a: e.account === CASH ? 'Cash in hand' : e.account, mo: e.mode, r: 0, p: 0, n: 0 };
                x.n++; if (e.type === 'P') x.p += e.amount; else x.r += e.amount;
            });
            R.head = [{ t: 'Account' }, { t: 'Mode' }, { t: 'Receipts', num: 1 }, { t: 'Payments', num: 1 }, { t: 'Net', num: 1 }, { t: 'Entries', num: 1 }];
            Object.keys(m).sort().forEach(function (k) { var x = m[k]; R.rows.push([x.a, x.mo, mm(x.r), mm(x.p), money(x.r - x.p, true), String(x.n)]); });
            var t4 = tot(list);
            R.foot = ['Total', '', money(t4.r, true), money(t4.p, true), money(t4.n, true), String(list.length)];
        } else if (f.type === 'book') {
            var acc = f.account || CASH;
            R.title = (acc === CASH ? 'Cash book' : 'Bank book: ' + acc);
            var ff = Object.assign({}, f, { account: acc });
            var rows = noDues(pool).filter(function (e) { return matches(e, ff); }).sort(bySort);
            var ob = balance(acc, f.from === '0000-01-01' ? '0000-01-01' : addDays(f.from, -1)).bal;
            var openSet = (S.settings.openings || {})[acc];
            if (f.from === '0000-01-01') ob = openSet ? Number(openSet.amount) || 0 : 0;
            var run = ob;
            R.head = [{ t: 'Date' }, { t: 'Party' }, { t: 'Particulars' }, { t: 'Receipt', num: 1 }, { t: 'Payment', num: 1 }, { t: 'Balance', num: 1 }];
            R.rows.push([f.from === '0000-01-01' ? '' : nice(f.from), 'Opening balance', '', '', '', money(ob, true)]); R.ids.push(''); R.cls.push('open');
            rows.forEach(function (e) {
                run += e.type === 'R' ? e.amount : -e.amount;
                R.rows.push([nice(e.date), e.party, [e.mode, e.service, e.remark, e.ref ? '#' + e.ref : ''].filter(Boolean).join(' · '), e.type === 'R' ? mm(e.amount) : '', e.type === 'P' ? mm(e.amount) : '', money(run, true)]);
                R.ids.push(e.id); R.cls.push('');
            });
            var t5 = tot(rows);
            R.foot = ['Closing balance', '', rows.length + ' entries', money(t5.r, true), money(t5.p, true), money(run, true)];
            if (!f.account) R.note = 'Showing the cash book. Choose an account above for a bank book.';
        } else if (f.type === 'month') {
            var mo = {};
            list.forEach(function (e) { var k = e.date.slice(0, 7); var x = mo[k] = mo[k] || { r: 0, p: 0, d: 0, n: 0 }; x.n++; if (e.type === 'P') x.p += e.amount; else if (e.type === 'D') x.d += e.amount; else x.r += e.amount; });
            R.head = [{ t: 'Month' }, { t: 'Receipts', num: 1 }, { t: 'Payments', num: 1 }, { t: 'Net', num: 1 }, { t: 'Marked due', num: 1 }, { t: 'Entries', num: 1 }];
            Object.keys(mo).sort().forEach(function (k) { var x = mo[k]; R.rows.push([new Date(k + '-01T00:00:00').toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }), mm(x.r), mm(x.p), money(x.r - x.p, true), mm(x.d), String(x.n)]); });
            var t6 = tot(list);
            R.foot = ['Total', money(t6.r, true), money(t6.p, true), money(t6.n, true), money(t6.d, true), String(list.length)];
        }
        // sorting by a column (summaries and day book)
        if (S.rep.sort && f.type !== 'statement' && f.type !== 'book') {
            var c = S.rep.sort.col, dir = S.rep.sort.dir, num = R.head[c] && R.head[c].num;
            var idx = R.rows.map(function (r, i) { return i; });
            var val = function (r) { var v = r[c]; return num ? Number(String(v).replace(/[^\d.\-]/g, '')) || 0 : (f.type === 'day' && c === 0 ? '' : String(v).toLowerCase()); };
            idx.sort(function (a, b) {
                var x = val(R.rows[a]), y = val(R.rows[b]);
                if (f.type === 'day' && c === 0) return dir * (S.entries[R.ids[a]].date.localeCompare(S.entries[R.ids[b]].date));
                return dir * (x < y ? -1 : x > y ? 1 : 0);
            });
            var P0 = R.parties;
            R.rows = idx.map(function (i) { return R.rows[i]; }); R.ids = idx.map(function (i) { return R.ids[i]; }); R.cls = idx.map(function (i) { return R.cls[i]; });
            if (P0) R.parties = idx.map(function (i) { return P0[i]; });
        }
        return R;
    }
    function renderReport() {
        if (!S.loaded) return;
        $('rpDates').classList.toggle('custom', $('rpPeriod').value === 'custom');
        var R = buildReport(), box = $('rpOut');
        var head = '<div class="r-rep-head"><div><h2 class="v-h2">' + esc(R.title) + '</h2><div class="v-muted v-small">' + esc(R.period) + (R.filters ? ' · ' + esc(R.filters) : '') + '</div></div>' +
            '<div class="v-muted v-small">' + R.rows.filter(function (r, i) { return R.cls[i] !== 'open'; }).length + ' row(s)</div></div>';
        if (R.note && !R.rows.length) { box.innerHTML = head + '<div class="v-empty"><i class="fas fa-user"></i><strong>' + esc(R.note) + '</strong></div>'; return; }
        if (!R.rows.length) { box.innerHTML = head + '<div class="v-empty"><i class="fas fa-magnifying-glass"></i><strong>Nothing matches</strong>Change the period or clear some filters.</div>'; return; }
        var sortable = $('rpType').value !== 'statement' && $('rpType').value !== 'book';
        $('rpOut').classList.toggle('r-is-dues', $('rpType').value === 'dues');
        box.innerHTML = head + (R.note ? '<p class="v-muted v-small r-pad-x">' + esc(R.note) + '</p>' : '') +
            '<div class="r-table-wrap"><table class="v-list r-report"><thead><tr>' + R.head.map(function (h, i) {
                var s = S.rep.sort && S.rep.sort.col === i ? (S.rep.sort.dir > 0 ? ' ↑' : ' ↓') : '';
                return '<th class="' + (h.num ? 'num' : '') + (sortable ? ' sortable' : '') + '" data-col="' + i + '">' + esc(h.t) + s + '</th>';
            }).join('') + (R.ids.some(Boolean) ? '<th class="r-act"><span class="sr">Actions</span></th>' : '') + '</tr></thead><tbody>' +
            R.rows.map(function (r, i) {
                var id = R.ids[i], e = id && S.entries[id], pt = R.parties && R.parties[i];
                return '<tr class="' + (R.cls[i] || '') + (id || pt ? ' click' : '') + '"' + (id ? ' data-id="' + esc(id) + '"' : '') + (pt ? ' data-party="' + esc(pt) + '"' : '') + '>' + r.map(function (c, j) { return '<td class="' + (R.head[j].num ? 'num' : '') + '">' + esc(c) + '</td>'; }).join('') +
                    (R.ids.some(Boolean) ? '<td class="r-act">' + (e ? (e.deleted ? '<button type="button" class="v-btn v-btn--ghost v-btn--sm" data-act="restore">Restore</button>' : '<button type="button" class="r-ico" data-act="edit" title="Edit"><i class="fas fa-pen"></i></button>') : '') + '</td>' : '') + '</tr>';
            }).join('') + '</tbody>' + (R.foot ? '<tfoot><tr>' + R.foot.map(function (c, j) { return '<td class="' + (R.head[j] && R.head[j].num ? 'num' : '') + '">' + esc(c) + '</td>'; }).join('') + (R.ids.some(Boolean) ? '<td></td>' : '') + '</tr></tfoot>' : '') + '</table></div>';
        box.onclick = function (ev) {
            var th = ev.target.closest('th.sortable');
            if (th) { var col = Number(th.dataset.col); S.rep.sort = S.rep.sort && S.rep.sort.col === col ? { col: col, dir: -S.rep.sort.dir } : { col: col, dir: R.head[col].num ? -1 : 1 }; renderReport(); return; }
            var trp = ev.target.closest('tr[data-party]');
            if (trp) { openStatement(trp.dataset.party); return; }
            var tr = ev.target.closest('tr[data-id]');
            if (!tr) return;
            var act = ev.target.closest('[data-act]');
            if (act && act.dataset.act === 'restore') { change('restore', tr.dataset.id); toast('Entry restored.'); renderReport(); return; }
            if (S.entries[tr.dataset.id] && !S.entries[tr.dataset.id].deleted) editEntry(tr.dataset.id);
        };
    }
    function exportCsv() {
        var R = buildReport();
        var q = function (v) { v = String(v === undefined || v === null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
        var lines = [['Sai Associates — ' + R.title], [R.period + (R.filters ? ' · ' + R.filters : '')], []];
        lines.push(R.head.map(function (h) { return h.t; }));
        R.rows.forEach(function (r) { lines.push(r.map(function (c, j) { return R.head[j].num ? String(c).replace(/,/g, '') : c; })); });
        if (R.foot) lines.push(R.foot.map(function (c, j) { return R.head[j] && R.head[j].num ? String(c).replace(/,/g, '') : c; }));
        var csv = '﻿' + lines.map(function (l) { return l.map(q).join(','); }).join('\r\n');
        var f = repFilters();
        var name = 'R&P ' + R.title.replace(/[\\/:*?"<>|]/g, '-') + ' ' + (f.from === '0000-01-01' ? 'start' : f.from) + ' to ' + (f.to === '9999-12-31' ? today() : f.to) + '.csv';
        var a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        a.download = name;
        document.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        toast('Saved “' + name + '”. It opens in Excel.');
    }
    function printReport() {
        var R = buildReport();
        $('rPrint').innerHTML = '<h1>Sai Associates</h1><h2>' + esc(R.title) + '</h2><p>' + esc(R.period) + (R.filters ? ' · ' + esc(R.filters) : '') + '</p>' +
            '<table><thead><tr>' + R.head.map(function (h) { return '<th class="' + (h.num ? 'num' : '') + '">' + esc(h.t) + '</th>'; }).join('') + '</tr></thead><tbody>' +
            R.rows.map(function (r) { return '<tr>' + r.map(function (c, j) { return '<td class="' + (R.head[j].num ? 'num' : '') + '">' + esc(c) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody>' +
            (R.foot ? '<tfoot><tr>' + R.foot.map(function (c, j) { return '<td class="' + (R.head[j] && R.head[j].num ? 'num' : '') + '">' + esc(c) + '</td>'; }).join('') + '</tr></tfoot>' : '') + '</table>' +
            '<p class="r-print-foot">Printed on ' + esc(new Date().toLocaleString('en-IN')) + ' by ' + esc(S.user) + '</p>';
        window.print();
    }

    /* ---------------------------------------------------------------
       Parties & lists
       --------------------------------------------------------------- */
    var LIST_TITLES = { party: ['Parties', 'fa-users'], service: ['Services', 'fa-briefcase'], mode: ['Modes', 'fa-money-bill-transfer'], account: ['Accounts', 'fa-building-columns'] };
    function renderLists() {
        var stats = {};
        ['party', 'service', 'mode', 'account'].forEach(function (k) { stats[k] = {}; });
        live().forEach(function (e) {
            ['party', 'service', 'mode', 'account'].forEach(function (k) {
                var key = lower(e[k]); if (!key) return;
                var x = stats[k][key] = stats[k][key] || { n: 0, r: 0, last: '' };
                x.n++; if (e.type === 'R') x.r += e.amount; if (e.date > x.last) x.last = e.date;
            });
        });
        var box = $('rLists');
        box.innerHTML = ['party', 'service', 'mode', 'account'].map(function (k) {
            var items = S.lists[k].slice().sort(function (a, b) { return a.h - b.h || a.n.localeCompare(b.n); });
            return '<div class="v-panel r-list-card" data-kind="' + k + '"><div class="r-list-head"><h2 class="v-h2"><i class="fas ' + LIST_TITLES[k][1] + '"></i> ' + LIST_TITLES[k][0] + '</h2><span class="v-muted v-small">' + items.filter(function (x) { return !x.h; }).length + '</span></div>' +
                '<form class="r-list-add"><input class="v-input" placeholder="' + (k === 'party' ? 'Search or add a party' : 'Add ' + (k === 'mode' ? 'a mode' : k === 'account' ? 'an account' : 'a service')) + '" aria-label="Add or search ' + LIST_TITLES[k][0] + '"><button class="v-btn v-btn--sm" type="submit"><i class="fas fa-plus"></i> Add</button></form>' +
                '<ul class="r-names">' + items.map(function (x) {
                    var s = stats[k][lower(x.n)];
                    return '<li class="' + (x.h ? 'hidden-item' : '') + '" data-name="' + esc(x.n) + '"><span class="r-names-n">' + esc(x.n) + (x.h ? ' <span class="v-badge idle">hidden</span>' : '') + '</span>' +
                        '<span class="v-muted v-small r-names-s">' + (s ? s.n + ' entr' + (s.n === 1 ? 'y' : 'ies') + (k === 'party' && s.r ? ' · ' + money(s.r) + ' received' : '') + (k === 'party' && S.dues[lower(x.n)] && S.dues[lower(x.n)].out > 0.004 ? ' · <span class="r-due-ink">' + money(S.dues[lower(x.n)].out) + ' to collect</span>' : '') + (s.last ? ' · last ' + niceShort(s.last) : '') : 'not used yet') + '</span>' +
                        '<span class="r-names-a"><button type="button" class="r-ico" data-act="rename" title="Rename"><i class="fas fa-pen"></i></button>' +
                        '<button type="button" class="r-ico" data-act="' + (x.h ? 'show' : 'hide') + '" title="' + (x.h ? 'Show in the entry form again' : 'Hide from the entry form (entries stay)') + '"><i class="far ' + (x.h ? 'fa-eye' : 'fa-eye-slash') + '"></i></button>' +
                        (k === 'party' ? '<button type="button" class="r-ico" data-act="statement" title="Statement"><i class="fas fa-file-lines"></i></button>' : '') + '</span></li>';
                }).join('') + '</ul></div>';
        }).join('');
        box.querySelectorAll('.r-list-card').forEach(function (card) {
            var kind = card.dataset.kind, input = card.querySelector('input');
            input.addEventListener('input', function () {
                var q = lower(input.value);
                card.querySelectorAll('.r-names li').forEach(function (li) { li.hidden = q && lower(li.dataset.name).indexOf(q) < 0; });
            });
            card.querySelector('form').onsubmit = function (e) {
                e.preventDefault();
                var n = input.value.trim();
                if (!n) return;
                if (S.lists[kind].some(function (x) { return lower(x.n) === lower(n); })) { toast('“' + n + '” is already in the list.', true); return; }
                listOp(kind, 'add', n).then(function () { toast('Added “' + n + '”.'); });
            };
            card.querySelector('.r-names').onclick = function (e) {
                var b = e.target.closest('[data-act]'); if (!b) return;
                var name = b.closest('li').dataset.name, act = b.dataset.act;
                if (act === 'statement') { openStatement(name); return; }
                if (act === 'rename') renameItem(kind, name);
                else listOp(kind, act, name);
            };
        });
    }
    function listOp(kind, op, name, to) {
        if (queue.length && op === 'rename') { toast('Wait a moment: some entries are still being saved.', true); return Promise.resolve(); }
        return api('rnpList', { kind: kind, op: op, name: name, to: to }).then(function (r) {
            S.lists = r.lists;
            if (op === 'rename' && r.changed) return loadAll().then(function () { renderCurrent(); return r; });
            renderCurrent();
            return r;
        }).catch(function (err) { toast(err.message, true); });
    }
    function renameItem(kind, name) {
        var body = el('<div><p>The new name is used in every entry that has “' + esc(name) + '”. If you type a name that is already in the list, the two are joined into one.</p>' +
            '<label class="v-label" for="rRenameTo">New name</label><input class="v-input" id="rRenameTo" value="' + esc(name) + '"></div>');
        modal({ title: 'Rename', body: body, actions: [{ label: 'Cancel', cls: 'v-btn--ghost', value: null }, { label: 'Rename', id: 'rRenameGo', value: function () { return body.querySelector('input').value.trim(); } }] })
            .then(function (to) {
                if (!to || to === name) return;
                listOp(kind, 'rename', name, to).then(function (r) { if (r) toast('Renamed. ' + r.changed + ' entr' + (r.changed === 1 ? 'y' : 'ies') + ' updated.'); });
            });
        setTimeout(function () { var i = $('rRenameTo'); if (i) { i.select(); i.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); $('rRenameGo').click(); } }; } }, 40);
    }

    /* ---------------------------------------------------------------
       Settings
       --------------------------------------------------------------- */
    function renderSettings() {
        var accs = [CASH].concat(visible('account')), o = S.settings.openings || {};
        $('rOpenings').innerHTML = '<div class="r-table-wrap"><table class="v-list r-open"><thead><tr><th>Account</th><th class="num">Opening balance (₹)</th><th>As on date</th></tr></thead><tbody>' +
            accs.map(function (a) {
                var v = o[a] || {};
                return '<tr data-acc="' + esc(a) + '"><td>' + (a === CASH ? 'Cash in hand' : esc(a)) + '</td><td class="num"><input class="v-input r-open-amt" inputmode="decimal" value="' + (v.amount ? esc(money(v.amount, true)) : '') + '" placeholder="0"></td>' +
                    '<td><input class="v-input" type="date" value="' + esc(v.date || '') + '"></td></tr>';
            }).join('') + '</tbody></table></div>';
        $('rSheetLink').href = S.sheetUrl || '#';
    }
    $('rSaveOpenings').onclick = function () {
        var b = this, o = {};
        $('rOpenings').querySelectorAll('tr[data-acc]').forEach(function (tr) {
            var amt = parseAmount(tr.querySelector('.r-open-amt').value), d = tr.querySelector('input[type=date]').value;
            if ((!isNaN(amt) && amt) || d) o[tr.dataset.acc] = { amount: isNaN(amt) ? 0 : amt, date: d };
        });
        spin(b, true, 'Saving…');
        api('rnpSettings', { settings: { openings: o } }).then(function (r) { S.settings = r.settings; toast('Opening balances saved.'); })
            .catch(function (err) { toast(err.message, true); }).then(function () { spin(b, false); });
    };

    /* ---------------------------------------------------------------
       Shell
       --------------------------------------------------------------- */
    var TITLES = { entry: 'New entry', overview: 'Overview', reports: 'Reports', lists: 'Parties & lists', settings: 'Settings' };
    function show(view) {
        if (view === 'overview' && S.view !== 'overview') S.ovShow = false;   // amounts hidden each time Overview is opened
        S.view = view;
        closeSuggest();
        document.querySelectorAll('.v-view').forEach(function (v) { v.hidden = v.id !== 'view-' + view; });
        document.querySelectorAll('.v-nav-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.view === view); });
        $('vTopTitle').textContent = TITLES[view];
        $('vApp').classList.remove('nav-open');
        try { history.replaceState(null, '', '#' + view); } catch (e) {}
        renderCurrent();
    }
    function renderCurrent(quiet) {
        if (!S.loaded) return;
        renderSide();
        if (S.view === 'entry') { renderDay(); if (!quiet) paintModeAccount(); }
        else if (S.view === 'overview') renderOverview();
        else if (S.view === 'reports') { fillReportSelects(); renderReport(); }
        else if (S.view === 'lists') { if (!quiet || !document.activeElement || !document.activeElement.closest('#rLists')) renderLists(); }
        else if (S.view === 'settings') { if (!quiet) renderSettings(); }
    }
    document.querySelectorAll('.v-nav-btn').forEach(function (b) { b.onclick = function () { show(b.dataset.view); if (b.dataset.view === 'entry') $('rParty').focus(); }; });
    $('vMenu').onclick = function () { $('vApp').classList.toggle('nav-open'); };
    $('vScrim').onclick = function () { $('vApp').classList.remove('nav-open'); };

    function boot() {
        $('vLogin').hidden = true; $('vApp').hidden = false;
        $('vUserName').textContent = S.user;
        $('rDayList').innerHTML = '<div class="v-loading"><i class="fas fa-spinner fa-spin"></i> Loading entries…</div>';
        document.querySelectorAll('.v-view').forEach(function (v) { v.hidden = v.id !== 'view-entry'; });
        return loadAll().then(function () {
            initReports();
            resetForm(false);
            renderSync();
            var want = (location.hash || '').slice(1);
            show(TITLES[want] ? want : 'entry');
            if (S.view === 'entry') $('rParty').focus();
            if (queue.length) flush();
        }).catch(function (err) {
            if (err.code === 'AUTH') return;
            $('rDayList').innerHTML = '<div class="v-empty"><i class="fas fa-triangle-exclamation"></i><strong>Could not load the entries</strong>' + esc(err.message) +
                '<div class="v-row" style="justify-content:center"><button class="v-btn" id="rRetry" type="button">Try again</button></div></div>';
            $('rRetry').onclick = boot;
        });
    }

    var saved = readSession();
    setTimeout(function () {
        if (saved && saved.t) { S.token = saved.t; S.user = saved.u; S.stay = !!saved.s; boot(); }
        else showLogin('');
    }, 0);

    window.RNP = { build: 6, S: S, api: api, flush: flush, queue: function () { return queue; } };   // build: update number, must match rnp.html and rnp.css
})();
