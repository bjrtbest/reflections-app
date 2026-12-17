(function () {
  'use strict';

  // Must match VERSION in src/index.js.
  var VERSION = '2026-12-17.14';

  var KINDS = {
    plan: { label: 'Going to do', short: 'Plans', color: 'var(--plan)' },
    done: { label: 'Done', short: 'Done', color: 'var(--done)' },
    feeling: { label: 'Thoughts and feelings', short: 'Feelings', color: 'var(--feeling)' },
    context: { label: 'Context', short: 'Context', color: 'var(--context)' },
  };
  var CAL_ICON = '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
  var PART_NAMES = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' };
  var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DRAFT_KEY = 'reflections-draft';

  var state = {
    devAuth: false,
    day: todayKey(),
    filter: 'all',
    data: null,
    seen: {},
    pollTimer: null,
    pollCount: 0,
    openSheet: null,
  };

  function $(id) { return document.getElementById(id); }

  function calIcon() {
    var t = document.createElement('template');
    t.innerHTML = CAL_ICON;
    return t.content.firstChild;
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'text') node.textContent = attrs[k];
        else if (k === 'class') node.className = attrs[k];
        else if (k === 'style') node.setAttribute('style', attrs[k]);
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  // ---------- Dates ----------

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function keyOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function todayKey() { return keyOf(new Date()); }
  function dateOf(key) { var p = key.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); }
  function shiftDay(key, n) { var d = dateOf(key); d.setDate(d.getDate() + n); return keyOf(d); }
  function minutes(hhmm) { var p = String(hhmm).split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); }
  function nowTime() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function dayName(key) {
    var t = todayKey();
    if (key === t) return 'Today';
    if (key === shiftDay(t, -1)) return 'Yesterday';
    if (key === shiftDay(t, 1)) return 'Tomorrow';
    return DAY_NAMES[dateOf(key).getDay()];
  }
  function longDate(key) {
    var d = dateOf(key);
    return DAY_NAMES[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()];
  }

  // ---------- Talking to the server ----------

  async function authHeaders() {
    if (state.devAuth) return {};
    var token = window.Clerk && window.Clerk.session ? await window.Clerk.session.getToken() : null;
    return token ? { authorization: 'Bearer ' + token } : {};
  }

  async function api(path, options) {
    options = options || {};
    var headers = await authHeaders();
    if (options.body) headers['content-type'] = 'application/json';
    var res = await fetch(path, { method: options.method || 'GET', headers: headers, body: options.body ? JSON.stringify(options.body) : undefined });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var err = new Error(data.message || ('Error ' + res.status));
      err.code = data.error;
      throw err;
    }
    return data;
  }

  // ---------- Start up and sign in ----------

  async function start() {
    var config;
    try {
      config = await (await fetch('/api/config')).json();
    } catch (e) {
      showSignin('Could not reach the app. Check your connection and try again.');
      return;
    }
    state.devAuth = !!config.devAuth;
    if (state.devAuth) return showApp();

    var host = clerkHost(config.publishableKey || '');
    if (!host) return showSignin('Sign-in is not set up yet.');
    try {
      await loadScript('https://' + host + '/npm/@clerk/ui@1/dist/ui.browser.js');
      await loadScript('https://' + host + '/npm/@clerk/clerk-js@6/dist/clerk.browser.js', { 'data-clerk-publishable-key': config.publishableKey });
      await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
    } catch (e) {
      return showSignin('Sign-in could not load. Try again in a moment.');
    }
    if (!window.Clerk.user) {
      showSignin('');
      window.Clerk.mountSignIn($('signin'));
      window.Clerk.addListener(function (r) { if (r.user) location.reload(); });
      return;
    }
    showApp();
  }

  function clerkHost(key) {
    try { return atob(key.split('_').slice(2).join('_')).replace(/\$$/, ''); } catch (e) { return ''; }
  }

  function loadScript(src, attrs) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.crossOrigin = 'anonymous';
      Object.keys(attrs || {}).forEach(function (k) { s.setAttribute(k, attrs[k]); });
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function showSignin(msg) {
    $('loading').hidden = true;
    $('app').hidden = true;
    $('signin-screen').hidden = false;
    $('signin-msg').textContent = msg || '';
  }

  function showApp() {
    $('loading').hidden = true;
    $('signin-screen').hidden = true;
    $('app').hidden = false;
    $('version').textContent = 'Version ' + VERSION;
    renderChips();
    loadDay();
  }

  // ---------- Day screen ----------

  async function loadDay() {
    clearTimeout(state.pollTimer);
    var day = state.day;
    $('day-name').textContent = dayName(day);
    $('day-date').textContent = longDate(day);
    try {
      var data = await api('/api/day?day=' + day);
      if (day !== state.day) return;
      state.data = data;
      hideBanner('setup');
      renderList();
      var sorting = data.spills.some(function (s) { return s.status === 'sorting'; });
      if (sorting && state.pollCount < 45) {
        state.pollCount++;
        state.pollTimer = setTimeout(loadDay, 2000);
      } else {
        state.pollCount = 0;
      }
    } catch (e) {
      if (e.code === 'setup') showBanner('setup', 'The database is not set up yet. Run the two setup lines, then refresh.');
      else if (e.code === 'auth') showSignin('Please sign in again.');
      else showBanner('error', 'Could not load this day. Pull down or tap a day to try again.');
    }
  }

  function renderChips() {
    var box = $('chips');
    box.textContent = '';
    [['all', 'All']].concat(Object.keys(KINDS).map(function (k) { return [k, KINDS[k].short]; })).forEach(function (c) {
      box.appendChild(el('button', {
        class: 'chip' + (state.filter === c[0] ? ' on' : ''),
        'aria-pressed': state.filter === c[0] ? 'true' : 'false',
        text: c[1],
        onclick: function () { state.filter = c[0]; renderChips(); renderList(); },
      }));
    });
  }

  function whenLabel(item) {
    if (item.time) return item.time;
    if (PART_NAMES[item.part]) return PART_NAMES[item.part];
    return item.kind === 'plan' ? 'Later' : 'Today';
  }

  function renderList() {
    var list = $('list');
    var data = state.data;
    list.textContent = '';
    if (!data) return;

    var rows = [];
    data.spills.forEach(function (s) {
      if (s.status === 'sorted') return;
      if (state.filter !== 'all') return;
      rows.push({ pending: s, sort: minutes(s.saidAt) });
    });
    data.items.forEach(function (it) {
      if (state.filter === 'all' || state.filter === it.kind) rows.push({ item: it, sort: it.sort || 0 });
    });
    if (state.filter === 'all' || state.filter === 'context') {
      ((data.calendar && data.calendar.events) || []).forEach(function (ev) {
        rows.push({ event: ev, sort: ev.allDay ? -1 : ev.sort });
      });
    }
    // Spills still being sorted sit at the time they were said.
    rows = rows.map(function (r, i) { r.i = i; return r; }).sort(function (a, b) { return a.sort - b.sort || a.i - b.i; });

    rows.forEach(function (r) {
      if (r.event) {
        var ev = r.event;
        list.appendChild(el('div', { class: 'row cal' }, [
          el('span', { class: 'when', text: ev.allDay ? 'All day' : ev.time }),
          el('span', { class: 'bar', 'aria-hidden': 'true' }),
          el('span', { class: 'what' }, [
            el('span', { class: 'text', text: ev.title }),
            ev.location ? el('span', { class: 'loc', text: ev.location }) : null,
            el('span', { class: 'kind' }, [calIcon(), document.createTextNode('From your calendar')]),
          ]),
        ]));
        return;
      }
      if (r.pending) {
        var s = r.pending;
        var failed = s.status === 'failed';
        list.appendChild(el('button', {
          class: 'row pending',
          onclick: failed ? function () { retry(s.id); } : function () { openPendingSheet(s); },
        }, [
          el('span', { class: 'when', text: s.saidAt }),
          el('span', { class: 'bar', 'aria-hidden': 'true', style: failed ? 'background: var(--danger); animation: none' : '' }),
          el('span', { class: 'what' }, [
            el('span', { class: 'text', text: s.text.length > 90 ? s.text.slice(0, 90) + '...' : s.text }),
            el('span', { class: 'kind', style: 'color: ' + (failed ? 'var(--danger)' : 'var(--accent)'), text: failed ? "Couldn't sort this. Tap to try again" : 'Sorting...' }),
          ]),
        ]));
        return;
      }
      var it = r.item;
      var kind = KINDS[it.kind] || KINDS.context;
      var isNew = !state.seen[it.id];
      state.seen[it.id] = true;
      list.appendChild(el('button', {
        class: 'row' + (isNew ? ' appear' : ''),
        onclick: function () { openItemSheet(it); },
      }, [
        el('span', { class: 'when', text: whenLabel(it) }),
        el('span', { class: 'bar', 'aria-hidden': 'true', style: 'background: ' + kind.color }),
        el('span', { class: 'what' }, [
          el('span', { class: 'text', text: it.text }),
          el('span', { class: 'kind', style: 'color: ' + kind.color, text: kind.label }),
        ]),
      ]));
    });

    $('empty').hidden = rows.length > 0;
    $('empty').querySelector('p').textContent = state.filter === 'all' ? 'Nothing here yet.' : 'Nothing in this group.';
  }

  async function retry(id) {
    try {
      await api('/api/spill/' + id + '/retry', { method: 'POST' });
    } catch (e) {}
    loadDay();
  }

  // ---------- Spill ----------

  function openSpillSheet() {
    $('spill-day').textContent = dayName(state.day);
    var box = $('spill-text');
    box.value = localStorage.getItem(DRAFT_KEY) || '';
    $('spill-save').disabled = false;
    $('spill-interim').textContent = '';
    openSheet('sheet-spill');
    if (Speech) {
      $('mic-row').hidden = false;
      startListening();
    } else {
      $('mic-row').hidden = true;
      $('spill-hint').textContent = 'Tap the microphone on your keyboard and say anything. Plans, what you did, how you feel. It gets sorted for you.';
      box.focus();
    }
  }

  // ---------- In-app dictation (Chrome's built-in speech recognition) ----------

  var Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  var rec = null;
  var wantListening = false;
  var quietCount = 0;

  function setMic(on, status) {
    $('mic-btn').classList.toggle('on', on);
    $('mic-btn').setAttribute('aria-label', on ? 'Stop listening' : 'Start listening');
    $('mic-status').textContent = status;
  }

  function appendText(t) {
    var box = $('spill-text');
    t = t.trim();
    if (!t) return;
    t = t.charAt(0).toUpperCase() + t.slice(1);
    var before = box.value.replace(/\s+$/, '');
    if (before && !/[.!?,]$/.test(before)) before += '.';
    box.value = before ? before + ' ' + t : t;
    localStorage.setItem(DRAFT_KEY, box.value);
  }

  // One phrase at a time, restarted after each pause, so nothing is repeated.
  function startListening(restart) {
    if (!Speech) return;
    if (!restart) quietCount = 0;
    wantListening = true;
    if (rec) return;
    rec = new Speech();
    rec.lang = navigator.language || 'en-GB';
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = function (e) {
      var interim = '';
      for (var i = e.resultIndex; i < e.results.length; i++) {
        quietCount = 0;
        if (e.results[i].isFinal) appendText(e.results[i][0].transcript);
        else interim += e.results[i][0].transcript;
      }
      $('spill-interim').textContent = interim;
    };
    rec.onerror = function (e) {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        wantListening = false;
        setMic(false, 'Microphone blocked. Allow it in your browser settings, or type instead.');
      } else if (e.error === 'no-speech') {
        quietCount++;
        if (quietCount >= 3) { wantListening = false; }
      } else if (e.error === 'network') {
        wantListening = false;
        setMic(false, 'No connection for listening. Tap to try again.');
      }
    };
    rec.onend = function () {
      rec = null;
      $('spill-interim').textContent = '';
      if (wantListening && state.openSheet === 'sheet-spill') startListening(true);
      else setMic(false, 'Tap to talk');
    };
    try {
      rec.start();
      setMic(true, 'Listening. Tap to stop');
    } catch (e) {
      rec = null;
      setMic(false, 'Tap to talk');
    }
  }

  function stopListening() {
    wantListening = false;
    if (rec) { try { rec.stop(); } catch (e) {} }
    setMic(false, 'Tap to talk');
  }

  async function saveSpill() {
    stopListening();
    var text = $('spill-text').value.trim();
    if (!text) { closeSheet(); return; }
    $('spill-save').disabled = true;
    var day = state.day;
    var saidAt = nowTime();
    try {
      var res = await api('/api/spill', { method: 'POST', body: { text: text, day: day, saidAt: saidAt } });
      localStorage.removeItem(DRAFT_KEY);
      $('spill-text').value = '';
      closeSheet();
      if (state.data && state.data.day === day) {
        state.data.spills.push({ id: res.id, saidAt: saidAt, text: text, status: 'sorting' });
        renderList();
      }
      state.pollCount = 0;
      state.pollTimer = setTimeout(loadDay, 1500);
    } catch (e) {
      $('spill-save').disabled = false;
      showBanner('error', e.code === 'setup' ? 'The database is not set up yet, so this was not saved. Your words are kept.' : 'Could not save. Your words are kept, try again.');
    }
  }

  // ---------- Item view ----------

  function openItemSheet(item) {
    var kind = KINDS[item.kind] || KINDS.context;
    var spill = (state.data.spills || []).filter(function (s) { return s.id === item.spillId; })[0];
    $('item-kind').textContent = kind.label + ' · ' + whenLabel(item);
    $('item-kind').style.color = kind.color;
    $('item-text').textContent = item.text;

    var themes = $('item-themes');
    themes.textContent = '';
    (item.themes || []).forEach(function (t) { themes.appendChild(el('span', { text: t.charAt(0).toUpperCase() + t.slice(1) })); });
    $('item-themes-wrap').hidden = !(item.themes || []).length;

    $('item-said-at').textContent = 'What you said' + (spill ? ', ' + spill.saidAt : '');
    $('item-said').textContent = spill ? spill.text : '';

    var others = state.data.items.filter(function (o) { return o.spillId === item.spillId && o.id !== item.id; });
    var box = $('item-others');
    box.textContent = '';
    others.forEach(function (o) {
      var k = KINDS[o.kind] || KINDS.context;
      box.appendChild(el('div', {}, [el('span', { class: 'dot', 'aria-hidden': 'true', style: 'background: ' + k.color }), el('span', { text: o.text })]));
    });
    $('item-others-wrap').hidden = !others.length;

    setupDelete(item.spillId);
    setupResort(item.spillId, true);
    openSheet('sheet-item');
  }

  function openPendingSheet(spill) {
    $('item-kind').textContent = 'Sorting...';
    $('item-kind').style.color = 'var(--accent)';
    $('item-text').textContent = 'This is being sorted';
    $('item-themes-wrap').hidden = true;
    $('item-said-at').textContent = 'What you said, ' + spill.saidAt;
    $('item-said').textContent = spill.text;
    $('item-others-wrap').hidden = true;
    setupDelete(spill.id);
    setupResort(spill.id, false);
    openSheet('sheet-item');
  }

  function setupResort(spillId, show) {
    var btn = $('item-resort');
    btn.hidden = !show;
    btn.disabled = false;
    btn.onclick = async function () {
      btn.disabled = true;
      try {
        await api('/api/spill/' + spillId + '/retry', { method: 'POST' });
        closeSheet();
        loadDay();
      } catch (e) {
        showBanner('error', 'Could not sort again. Try again.');
        btn.disabled = false;
      }
    };
  }

  function setupDelete(spillId) {
    var btn = $('item-delete');
    btn.classList.remove('confirm');
    btn.textContent = 'Delete this spill';
    btn.onclick = async function () {
      if (!btn.classList.contains('confirm')) {
        btn.classList.add('confirm');
        btn.textContent = 'Tap again to delete it and everything sorted from it';
        return;
      }
      btn.disabled = true;
      try {
        await api('/api/spill/' + spillId, { method: 'DELETE' });
        closeSheet();
        loadDay();
      } catch (e) {
        showBanner('error', 'Could not delete. Try again.');
      }
      btn.disabled = false;
    };
  }

  // ---------- Sheets: slide up, drag down or go back to close ----------

  function openSheet(id) {
    if (state.openSheet) closeSheet(true);
    state.openSheet = id;
    $('scrim').hidden = false;
    var sheet = $(id);
    sheet.classList.remove('closing');
    sheet.style.transform = '';
    sheet.hidden = false;
    history.pushState({ sheet: id }, '');
  }

  function closeSheet(fromHistory) {
    var id = state.openSheet;
    if (!id) return;
    state.openSheet = null;
    if (id === 'sheet-spill') stopListening();
    var sheet = $(id);
    sheet.classList.add('closing');
    sheet.style.transform = '';
    $('scrim').hidden = true;
    setTimeout(function () { sheet.hidden = true; sheet.classList.remove('closing'); }, 200);
    if (document.activeElement) document.activeElement.blur();
    if (fromHistory !== true && history.state && history.state.sheet) history.back();
  }

  window.addEventListener('popstate', function () { if (state.openSheet) closeSheet(true); });

  function enableDrag(sheet) {
    var grab = sheet.querySelector('.grab');
    var startY = null, dy = 0;
    grab.addEventListener('pointerdown', function (e) { startY = e.clientY; dy = 0; grab.setPointerCapture(e.pointerId); sheet.style.transition = 'none'; });
    grab.addEventListener('pointermove', function (e) {
      if (startY === null) return;
      dy = Math.max(0, e.clientY - startY);
      sheet.style.transform = 'translateY(' + dy + 'px)';
    });
    function end() {
      if (startY === null) return;
      startY = null;
      sheet.style.transition = '';
      if (dy > 90) closeSheet();
      else sheet.style.transform = '';
    }
    grab.addEventListener('pointerup', end);
    grab.addEventListener('pointercancel', end);
  }

  // ---------- Banner and new versions ----------

  function showBanner(kind, text, action) {
    var b = $('banner');
    b.dataset.kind = kind;
    b.textContent = text + ' ';
    if (action) b.appendChild(el('button', { text: action.label, onclick: action.run }));
    b.hidden = false;
    if (kind === 'error') setTimeout(function () { if (b.dataset.kind === 'error') b.hidden = true; }, 5000);
  }

  function hideBanner(kind) {
    var b = $('banner');
    if (b.dataset.kind === kind) b.hidden = true;
  }

  async function checkVersion() {
    try {
      var v = (await (await fetch('/api/version', { cache: 'no-store' })).json()).version;
      if (v && v !== VERSION) showBanner('update', 'A new version is ready.', { label: 'Refresh', run: function () { location.reload(); } });
    } catch (e) {}
  }

  // ---------- Wiring ----------

  function switchView(name) {
    ['day', 'look', 'settings'].forEach(function (v) { $('view-' + v).hidden = v !== name; });
    document.querySelectorAll('.tab').forEach(function (t) { t.classList.toggle('on', t.dataset.view === name); });
    $('spill-wrap').hidden = name !== 'day';
    if (name === 'day' && state.day !== todayKey()) { state.day = todayKey(); loadDay(); }
    if (name === 'settings') { loadCalendarStatus(); showInstall(); }
  }

  // ---------- Install as an app ----------

  var installPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    installPrompt = e;
    showInstall();
  });
  window.addEventListener('appinstalled', function () {
    installPrompt = null;
    showInstall();
  });
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }

  function isInstalled() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function showInstall() {
    var btn = $('install-btn');
    var note = $('install-note');
    if (!btn || !note) return;
    if (isInstalled()) {
      btn.hidden = true;
      note.textContent = 'Installed. Open it from your home screen.';
      return;
    }
    if (installPrompt) {
      btn.hidden = false;
      note.textContent = 'One tap and it opens like any other app.';
      btn.onclick = async function () {
        var p = installPrompt;
        installPrompt = null;
        p.prompt();
        try { await p.userChoice; } catch (e) {}
        showInstall();
      };
      return;
    }
    btn.hidden = true;
    note.textContent = "In Chrome, tap the menu (\u22EE), then \"Add to home screen\" or \"Install app\".";
  }

  async function loadCalendarStatus() {
    var box = $('cal-status');
    box.textContent = 'Calendar: checking...';
    try {
      var r = await api('/api/calendar-status');
      box.textContent = {
        ok: 'Calendar: connected',
        nolink: 'Calendar: not set up yet',
        error: "Calendar: couldn't read it. " + (r.reason || 'Check the private link.'),
        notyou: 'Calendar: link added. To switch it on, send Claude this code: ' + r.userId,
      }[r.status] || 'Calendar: not set up yet';
    } catch (e) {
      box.textContent = "Calendar: couldn't check";
    }
  }

  $('prev-day').onclick = function () { state.day = shiftDay(state.day, -1); state.data = null; renderList(); loadDay(); };
  $('next-day').onclick = function () { state.day = shiftDay(state.day, 1); state.data = null; renderList(); loadDay(); };
  $('spill-btn').onclick = openSpillSheet;
  $('spill-cancel').onclick = function () { closeSheet(); };
  $('spill-save').onclick = saveSpill;
  $('mic-btn').onclick = function () { if (wantListening) stopListening(); else startListening(false); };
  $('spill-text').addEventListener('focus', function () { if (wantListening) stopListening(); });
  $('spill-text').addEventListener('input', function () { localStorage.setItem(DRAFT_KEY, this.value); });
  $('scrim').onclick = function () { closeSheet(); };
  $('sign-out').onclick = function () {
    if (window.Clerk) window.Clerk.signOut().then(function () { location.reload(); });
  };
  document.querySelectorAll('.tab').forEach(function (t) { t.onclick = function () { switchView(t.dataset.view); }; });
  enableDrag($('sheet-spill'));
  enableDrag($('sheet-item'));
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || $('app').hidden) return;
    checkVersion();
    if (state.day !== todayKey() && !state.openSheet && state.data && state.data.day === shiftDay(todayKey(), -1)) state.day = todayKey();
    loadDay();
  });

  start();
})();
