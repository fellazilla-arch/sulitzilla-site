/* Staff Amazon cart page: what the lab says is low on stock, how many to add, and which address to ship to. */
(function () {
  'use strict';

  var PW_KEY = 'sulitzilla_amazon_pw';
  var NAME_KEY = 'sulitzilla_amazon_name';
  var REFRESH_MS = 5 * 60 * 1000;

  var GROUPS = [
    {
      ship: 'Philippines',
      title: '🇵🇭 Ships to the Philippines',
      how: 'Set Amazon\'s <b>Deliver to</b> to <b>Philippines</b> before adding these.',
    },
    {
      ship: 'Kango',
      title: '🇺🇸 Ships to Kango (USA)',
      how: 'Set Amazon\'s <b>Deliver to</b> to our <b>Kango</b> US address (saved in the account) before adding these.',
    },
    {
      ship: '',
      title: 'Not bought on Amazon before',
      how: 'Try <b>Philippines</b> first. If Amazon says it can\'t ship there, switch to the <b>Kango</b> address. If neither works, tell Dru.',
    },
  ];

  var $ = function (id) { return document.getElementById(id); };
  var password = '';
  var staffName = '';
  var rows = [];
  var updatedAt = null;
  var refreshTimer = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function shortWhen(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function showError(el, msg) {
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  async function api(path, opts) {
    opts = opts || {};
    var res = await fetch('/api/amazon-cart' + path, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-staff-password': password,
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    var data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      var err = new Error(data.error || 'Something went wrong. Please try again.');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- gate ----------
  function lock() {
    password = '';
    localStorage.removeItem(PW_KEY);
    sessionStorage.removeItem(PW_KEY);
    clearInterval(refreshTimer);
    $('appView').hidden = true;
    $('lockBtn').hidden = true;
    $('gateView').hidden = false;
  }

  function unlocked() {
    $('gateView').hidden = true;
    $('appView').hidden = false;
    $('lockBtn').hidden = false;
    load();
    clearInterval(refreshTimer);
    refreshTimer = setInterval(load, REFRESH_MS);
  }

  $('gateForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var name = $('nameInput').value.trim();
    var pw = $('passwordInput').value.trim();
    if (!name || !pw) return;
    $('unlockBtn').disabled = true;
    showError($('gateError'), '');
    password = pw;
    staffName = name;
    try {
      await api('/auth', { method: 'POST' });
      var store = $('rememberCheck').checked ? localStorage : sessionStorage;
      store.setItem(PW_KEY, pw);
      localStorage.setItem(NAME_KEY, name);
      unlocked();
    } catch (err) {
      password = '';
      showError($('gateError'), err.message);
    } finally {
      $('unlockBtn').disabled = false;
    }
  });

  $('lockBtn').addEventListener('click', lock);
  $('refreshBtn').addEventListener('click', function () { load(); });

  // ---------- list ----------
  async function load() {
    try {
      var data = await api('/list');
      rows = data.rows || [];
      updatedAt = data.updatedAt;
      showError($('listError'), '');
      render();
    } catch (err) {
      if (err.status === 401) return lock();
      showError($('listError'), err.message);
    }
  }

  function pillHtml(p) {
    var style = p.bg ? ' style="background:' + esc(p.bg) + ';color:' + esc(p.fg || '#0f172a') + '"' : '';
    return '<span class="amz-pill"' + style + '>' + esc(p.text) + '</span>';
  }

  function rowHtml(r) {
    var m = r.mark;
    var more = m ? Math.max(0, r.qty - m.qty) : 0;
    var status = '';
    if (m) {
      status = '<div class="amz-done">✓ ' + esc(m.by) + ' added ' + m.qty + ' to the cart · ' + esc(shortWhen(m.at)) +
        (more ? ' — <b>add ' + more + ' more</b>' : ' — waiting for Dru to order') + '</div>';
    }
    // Undo shows on every ticked row, even when more still need adding, so a mistaken tick can be taken back.
    var addBtn = (!m || more
      ? '<button type="button" class="btn btn-primary btn-sm" data-mark="' + esc(r.key) + '">Added to cart</button>'
      : '') +
      (m ? '<button type="button" class="btn btn-sm amz-undo" data-undo="' + esc(r.key) + '">Undo</button>' : '');
    var open = r.url
      ? '<a class="btn btn-secondary btn-sm" href="' + esc(r.url) + '" target="_blank" rel="noopener noreferrer">Open on Amazon</a>'
      : '<span class="muted small">No Amazon link yet — ask Dru</span>';
    var left = m ? more : r.qty;
    return '<div class="amz-row' + (m && !more ? ' amz-row-done' : '') + '">' +
      '<div class="amz-qty amz-qty-' + Math.min(left || 0, 4) + '"><span>Add</span><b>' + (left || r.qty) + '</b></div>' +
      '<div class="amz-info">' +
        '<div class="amz-name">' + esc(r.name) + '</div>' +
        (r.pills && r.pills.length ? '<div class="amz-pills">' + r.pills.map(pillHtml).join('') + '</div>' : '') +
        status +
      '</div>' +
      '<div class="amz-actions">' + open + addBtn + '</div>' +
    '</div>';
  }

  /** Still to add: what the lab asks for, minus what staff already put in the cart. */
  function toAdd(r) {
    return r.mark ? Math.max(0, r.qty - r.mark.qty) : r.qty;
  }

  function groupHtml(g) {
    var list = rows.filter(function (r) { return (r.shipTo || '') === g.ship; })
      .sort(function (a, b) { return toAdd(b) - toAdd(a); });
    if (!list.length) return '';
    var todo = list.filter(function (r) { return toAdd(r) > 0; }).length;
    return '<section class="card amz-group">' +
      '<div class="amz-group-head"><h2>' + g.title + '</h2><span class="amz-count">' + todo + ' to add</span></div>' +
      '<p class="amz-ship-note">' + g.how + '</p>' +
      list.map(rowHtml).join('') +
    '</section>';
  }

  function render() {
    $('updatedNote').textContent = updatedAt ? 'List from the lab, updated ' + shortWhen(updatedAt) : 'The lab hasn\'t sent a list yet.';
    // Left column: Philippines address (plus never-bought items, which try the Philippines first). Right column: Kango (USA).
    var left = groupHtml(GROUPS[0]) + groupHtml(GROUPS[2]);
    var right = groupHtml(GROUPS[1]);
    var html = left || right ? '<div class="amz-col">' + left + '</div><div class="amz-col">' + right + '</div>' : '';
    $('groups').innerHTML = html || '<section class="card amz-empty"><p class="muted">Nothing to add right now. 🎉</p></section>';
  }

  $('groups').addEventListener('click', async function (e) {
    var btn = e.target.closest('[data-mark],[data-undo]');
    if (!btn) return;
    var key = btn.getAttribute('data-mark') || btn.getAttribute('data-undo');
    var row = rows.find(function (r) { return r.key === key; });
    if (!row) return;
    btn.disabled = true;
    try {
      var body = btn.hasAttribute('data-undo') ? { key: key, undo: true } : { key: key, qty: row.qty, by: staffName };
      var data = await api('/mark', { method: 'POST', body: body });
      rows = data.rows || rows;
      updatedAt = data.updatedAt || updatedAt;
      render();
    } catch (err) {
      if (err.status === 401) return lock();
      btn.disabled = false;
      alert(err.message);
    }
  });

  // ---------- start ----------
  staffName = localStorage.getItem(NAME_KEY) || '';
  $('nameInput').value = staffName;
  password = localStorage.getItem(PW_KEY) || sessionStorage.getItem(PW_KEY) || '';
  if (password && staffName) unlocked();
})();
