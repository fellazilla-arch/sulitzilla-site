/* Staff installments page: who owes what, who is late, and what to do today. */
(function () {
  'use strict';

  var PW_KEY = 'sulitzilla_installments_pw';
  var NAME_KEY = 'sulitzilla_installments_name';
  var ALERTS_KEY = 'sulitzilla_installments_alerts';
  var ALERT_DAY_KEY = 'sulitzilla_installments_alert_day';
  var ALERT_LATE_KEY = 'sulitzilla_installments_alert_late';
  var REFRESH_MS = 15 * 60 * 1000;
  var NO_CONTACT_DAYS = 7;
  var Plan = window.InstallmentPlan;

  var $ = function (id) { return document.getElementById(id); };
  var gateView = $('gateView');
  var appView = $('appView');
  var lockBtn = $('lockBtn');
  var dialog = $('formDialog');

  var password = '';
  var staffName = '';
  var ledger = { customers: [] };
  var selectedId = (location.hash.match(/^#c=([0-9a-f]+)/) || [])[1] || '';
  var showDone = false;
  var refreshTimer = null;
  var dialogSubmit = null;

  // ---------- helpers ----------
  function peso(n) {
    var v = Number(n) || 0;
    return '₱' + v.toLocaleString('en-PH', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(Plan.parseDate(iso));
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }

  function shortDate(iso) {
    if (!iso) return '';
    return new Date(Plan.parseDate(iso)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  }

  function daysBetween(a, b) {
    return Math.round((Plan.parseDate(b) - Plan.parseDate(a)) / 86400000);
  }

  function plainItem(item) {
    return String(item || '').replace(/^[A-Z]\d{3,6}\s*-+\s*/, '').replace(/\s+/g, ' ').trim() || 'your item';
  }

  function firstName(name) {
    return String(name || '').split(/[\/,]/)[0].trim().split(/\s+/)[0] || '';
  }

  function dueDayText(c) {
    if (!c.months) return '';
    if (c.dueDay === 'end') return 'end of each month';
    var d = Number(c.dueDay);
    var suf = d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th';
    return 'every ' + d + suf;
  }

  function showError(el, msg) {
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  function today() {
    return Plan.phToday();
  }

  // ---------- API ----------
  async function api(path, opts) {
    opts = opts || {};
    var res = await fetch('/api/installments' + path, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-staff-password': password,
        'x-staff-name': staffName,
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store',
    });
    var data = null;
    try { data = await res.json(); } catch (_) {}
    if (res.status === 401) {
      lockApp('Wrong password. Please enter it again.');
      throw new Error('Wrong password.');
    }
    if (!res.ok) throw new Error((data && data.error) || 'Something went wrong. Please try again.');
    return data;
  }

  async function sendOp(op) {
    ledger = await api('/op', { method: 'POST', body: op });
    render();
  }

  async function loadLedger(silent) {
    try {
      ledger = await api('/ledger');
      showError($('listError'), '');
      render();
      maybeNotify();
    } catch (err) {
      if (!silent) showError($('listError'), err.message);
    }
  }

  // ---------- what each customer needs ----------
  function lastContact(c) {
    var dates = [];
    (c.payments || []).forEach(function (p) { dates.push(p.date); });
    (c.notes || []).forEach(function (n) { dates.push(n.date); });
    dates.sort();
    return dates.length ? dates[dates.length - 1] : (c.boughtOn || '');
  }

  /** Warnings shown on the card and the to-do list. sev: high (red), mid (amber), info (blue). */
  function warningsFor(c, s, t) {
    var w = [];
    if (s.status === 'paid' || c.archived) return w;
    var contact = lastContact(c);
    var quiet = contact ? daysBetween(contact, t) : null;
    if (s.status === 'late') {
      w.push({ sev: 'high', kind: 'late', text: '<b>' + peso(s.overdue) + ' overdue</b> — ' + s.missed + ' payment' + (s.missed === 1 ? '' : 's') + ' missed, ' + s.daysLate + ' days late (since ' + shortDate(s.lateSince) + ').' + (s.penalty ? ' Penalty so far: ' + peso(s.penalty) + '.' : '') });
      if (s.planEnd && s.planEnd < t) w.push({ sev: 'high', kind: 'ended', text: 'The plan ended on ' + shortDate(s.planEnd) + '. The whole balance of <b>' + peso(s.remaining) + '</b> is due now.' });
      if (!c.noPenalty && s.daysLate >= Plan.PENALTY_MAX_WEEKS * 7) w.push({ sev: 'high', kind: 'maxpen', text: 'Penalty has hit the ' + peso(Plan.PENALTY_MAX_WEEKS * Plan.PENALTY_PER_WEEK) + ' maximum. Tell Dru.' });
      else if (s.daysLate >= 60) w.push({ sev: 'high', kind: 'long', text: 'More than 2 months late. Tell Dru.' });
    } else if (s.status === 'soon') {
      var inDays = daysBetween(t, s.nextDue.date);
      w.push({ sev: 'mid', kind: 'soon', text: '<b>' + peso(s.nextDue.amount) + ' due ' + (inDays === 0 ? 'today' : inDays === 1 ? 'tomorrow' : 'on ' + shortDate(s.nextDue.date) + ' (in ' + inDays + ' days)') + '</b>. Send a reminder.' });
    } else if (s.status === 'noplan') {
      w.push({ sev: 'mid', kind: 'noplan', text: 'No payment plan yet. <b>' + peso(s.remaining) + '</b> still owed' + (s.lastPayment ? ', last paid ' + s.daysSinceLastPayment + ' days ago' : ', nothing paid yet') + '. Agree on dates with them and add the plan.' });
    }
    if ((s.status === 'late' || s.status === 'noplan') && quiet != null && quiet >= NO_CONTACT_DAYS) {
      w.push({ sev: s.status === 'late' ? 'high' : 'mid', kind: 'quiet', text: 'No payment or note in <b>' + quiet + ' days</b>. Message them today and log what they said.' });
    }
    if (c.months && !c.firstDue) w.push({ sev: 'info', kind: 'nodate', text: 'First due date is missing. Edit the customer to add it.' });
    if (c.reminder) w.push({ sev: s.status === 'late' ? 'high' : 'info', kind: 'custom', text: esc(c.reminder) });
    return w;
  }

  function reminderMessage(c, s) {
    var hi = 'Hi' + (firstName(c.name) ? ' ' + firstName(c.name) : '') + '! ';
    var item = plainItem(c.item);
    if (s.status === 'late') {
      return hi + 'This is a friendly reminder from SulitZilla. Your installment for the ' + item + ' has ' + peso(s.overdue) +
        ' past due since ' + fmtDate(s.lateSince) + '.' +
        (c.noPenalty ? '' : ' Please note there is a ₱150 penalty for every week a payment is late.') +
        ' Please send your payment today, or reply to let us know when you can pay. Thank you!';
    }
    if (s.status === 'soon' || s.status === 'ok') {
      if (!s.nextDue) return '';
      return hi + 'Just a reminder from SulitZilla: your installment of ' + peso(s.nextDue.amount) + ' for the ' + item +
        ' is due on ' + fmtDate(s.nextDue.date) + '. Your remaining balance is ' + peso(s.remaining) + '. Thank you!';
    }
    if (s.status === 'noplan') {
      return hi + 'This is a reminder from SulitZilla. You still have a balance of ' + peso(s.remaining) + ' for the ' + item +
        '. When can you send your next payment? Thank you!';
    }
    return '';
  }

  function enrich() {
    var t = today();
    return (ledger.customers || []).map(function (c) {
      var s = Plan.summarize(c, t);
      return { c: c, s: s, w: warningsFor(c, s, t) };
    });
  }

  var ORDER = { late: 0, soon: 1, noplan: 2, ok: 3, paid: 4 };

  function sortRows(rows) {
    return rows.sort(function (a, b) {
      if (!!a.c.archived !== !!b.c.archived) return a.c.archived ? 1 : -1;
      var o = ORDER[a.s.status] - ORDER[b.s.status];
      if (o) return o;
      if (a.s.status === 'late') return b.s.overdue - a.s.overdue;
      if (a.s.nextDue && b.s.nextDue) return a.s.nextDue.date.localeCompare(b.s.nextDue.date);
      return b.s.remaining - a.s.remaining;
    });
  }

  // ---------- render ----------
  function render() {
    var rows = sortRows(enrich());
    var active = rows.filter(function (r) { return !r.c.archived; });
    var late = active.filter(function (r) { return r.s.status === 'late'; });
    var soon = active.filter(function (r) { return r.s.status === 'soon'; });
    var noplan = active.filter(function (r) { return r.s.status === 'noplan'; });
    var paidOff = active.filter(function (r) { return r.s.status === 'paid'; });
    var owed = active.reduce(function (s, r) { return s + r.s.remaining; }, 0);
    var overdue = late.reduce(function (s, r) { return s + r.s.overdue; }, 0);
    var noPlanOwed = noplan.reduce(function (s, r) { return s + r.s.remaining; }, 0);

    document.title = (late.length ? '(' + late.length + ' late) ' : '') + 'SulitZilla · Installments';
    $('todayNote').textContent = 'Today is ' + fmtDate(today()) + (ledger.updatedAt ? ' · Last change ' + new Date(ledger.updatedAt).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

    $('summary').innerHTML =
      stat('Still owed', peso(owed), '') +
      stat('Overdue now', peso(overdue), overdue > 0 ? 'bad' : 'good') +
      stat('Late customers', String(late.length), late.length ? 'bad' : 'good') +
      stat('No plan (owed)', peso(noPlanOwed), '');

    renderTodo(late, soon, noplan, rows);

    var open = rows.filter(function (r) { return !r.c.archived && r.s.status !== 'paid'; });
    var done = rows.filter(function (r) { return r.c.archived || r.s.status === 'paid'; });
    var selected = rows.find(function (r) { return r.c.id === selectedId; }) || null;
    if (!selected) selectedId = '';
    var selectedDone = selected && done.indexOf(selected) !== -1;

    $('nameGrid').innerHTML = open.length ? open.map(nameBtn).join('') : '<p class="muted">Nobody is paying right now.</p>';
    $('doneNames').innerHTML = done.length
      ? '<button type="button" class="btn btn-ghost btn-sm done-toggle" data-act="toggle-done">' + (showDone || selectedDone ? 'Hide' : 'Show') + ' paid off and archived (' + done.length + ')</button>' +
        (showDone || selectedDone ? '<div class="name-grid done-grid">' + done.map(nameBtn).join('') + '</div>' : '')
      : '';

    $('overview').hidden = !!selected;
    $('detail').hidden = !selected;
    $('detail').innerHTML = selected
      ? '<button type="button" class="btn btn-ghost btn-sm detail-back" data-act="back">← Back to today’s list</button>' + card(selected, true)
      : '';
  }

  function nameBtn(r) {
    var s = r.s;
    var status = {
      late: peso(s.overdue) + ' late · ' + s.daysLate + ' days',
      soon: s.nextDue ? peso(s.nextDue.amount) + ' due ' + shortDate(s.nextDue.date) : 'Due soon',
      ok: s.nextDue ? 'Next: ' + shortDate(s.nextDue.date) : 'On track',
      noplan: peso(s.remaining) + ' owed · no plan',
      paid: 'Paid off',
    }[s.status];
    if (r.c.archived) status = 'Archived · ' + status;
    return '<button type="button" role="listitem" class="name-btn st-' + s.status + (r.c.archived ? ' archived' : '') + (r.c.id === selectedId ? ' selected' : '') +
      '" data-act="open" data-id="' + r.c.id + '"><span class="nb-name">' + esc(r.c.name) + '</span><span class="nb-status">' + status + '</span></button>';
  }

  function openCustomer(id) {
    selectedId = id || '';
    history.replaceState(null, '', selectedId ? '#c=' + selectedId : location.pathname);
    render();
    if (selectedId) $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function stat(label, value, cls) {
    return '<div class="stat ' + cls + '"><div class="stat-label">' + label + '</div><div class="stat-value">' + value + '</div></div>';
  }

  function renderTodo(late, soon, noplan, rows) {
    var el = $('todoCard');
    if (!el) {
      el = document.createElement('section');
      el.id = 'todoCard';
      el.className = 'card todo';
      $('summary').insertAdjacentElement('afterend', el);
    }
    var quietOnly = rows.filter(function (r) {
      return !r.c.archived && r.s.status !== 'late' && r.s.status !== 'noplan' && r.w.some(function (w) { return w.kind === 'quiet'; });
    });
    var total = late.length + soon.length + noplan.length + quietOnly.length;
    el.classList.toggle('calm', late.length === 0);
    var html = '<h2>' + (total ? 'To do today' : 'All caught up') + '</h2>' +
      '<p class="muted small">' + (total ? 'Work from the top down. Copy the reminder, send it to the customer, then log what they said.' : 'Nobody is late and nothing is due in the next 7 days.') + '</p>';
    if (late.length) {
      html += todoGroup('Collect now — late', late, 'sev-high', function (r) {
        var bits = [nameLink(r) + ' owes <b>' + peso(r.s.overdue) + '</b> now, ' + r.s.daysLate + ' days late'];
        if (r.s.penalty) bits.push('penalty ' + peso(r.s.penalty));
        var quiet = r.w.find(function (w) { return w.kind === 'quiet'; });
        if (quiet) bits.push('no contact in ' + daysBetween(lastContact(r.c), today()) + ' days');
        if (r.c.reminder) bits.push(esc(r.c.reminder));
        return bits.join(' · ');
      });
    }
    if (soon.length) {
      html += todoGroup('Due in the next 7 days — send a reminder', soon, 'sev-mid', function (r) {
        var d = daysBetween(today(), r.s.nextDue.date);
        return nameLink(r) + ': ' + peso(r.s.nextDue.amount) + ' due ' + (d === 0 ? '<b>today</b>' : d === 1 ? 'tomorrow' : shortDate(r.s.nextDue.date));
      });
    }
    if (noplan.length) {
      html += todoGroup('Owes money but has no plan — agree on dates', noplan, 'sev-low', function (r) {
        return nameLink(r) + ' owes ' + peso(r.s.remaining) + (r.s.lastPayment ? ' · last paid ' + shortDate(r.s.lastPayment.date) : ' · nothing paid yet');
      });
    }
    if (quietOnly.length) {
      html += todoGroup('Haven’t heard from them in a while', quietOnly, 'sev-low', function (r) {
        return nameLink(r) + ' · last payment or note ' + shortDate(lastContact(r.c));
      });
    }
    html += alertToggleHtml();
    el.innerHTML = html;
  }

  function nameLink(r) {
    return '<button type="button" class="todo-name" data-act="open" data-id="' + r.c.id + '">' + esc(r.c.name) + '</button>';
  }

  function todoGroup(title, list, cls, textFn) {
    return '<div class="todo-group"><h3>' + title + '</h3>' + list.map(function (r) {
      return '<div class="todo-item ' + cls + '"><div class="todo-text">' + textFn(r) + '</div>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-act="copy" data-id="' + r.c.id + '">Copy reminder</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-act="note" data-id="' + r.c.id + '">Log a note</button>' +
        '<button type="button" class="btn btn-primary btn-sm" data-act="pay" data-id="' + r.c.id + '">Record payment</button></div>';
    }).join('') + '</div>';
  }

  function alertToggleHtml() {
    if (!('Notification' in window)) return '';
    var on = localStorage.getItem(ALERTS_KEY) === '1' && Notification.permission === 'granted';
    return '<div class="alert-toggle">' + (on
      ? 'Desktop alerts are on for this computer while this page is open. <button type="button" class="btn btn-ghost btn-sm" data-act="alerts-off">Turn off</button>'
      : '<button type="button" class="btn btn-secondary btn-sm" data-act="alerts-on">Turn on desktop alerts</button> <span class="muted">Get a pop-up each morning, and when someone new becomes late, while this page is open.</span>') + '</div>';
  }

  function card(r, full) {
    var c = r.c, s = r.s;
    var pill = {
      late: '<span class="pill pill-late">Late</span>',
      soon: '<span class="pill pill-soon">Due soon</span>',
      ok: '<span class="pill pill-ok">On track</span>',
      paid: '<span class="pill pill-paidoff">Paid off</span>',
      noplan: '<span class="pill pill-noplan">No plan</span>',
    }[s.status];
    var figs = [
      ['Total price', peso(c.total)],
      ['Down payment', peso(c.down)],
      ['Paid so far', peso(s.paid)],
      ['Still owes', peso(s.remaining), s.remaining > 0 && s.status === 'late' ? 'bad' : ''],
    ];
    if (s.status === 'late') {
      figs.push(['Overdue now', peso(s.overdue), 'bad']);
      if (s.penalty) figs.push(['Penalty so far', peso(s.penalty), 'bad']);
    }
    if (c.months) figs.push(['Plan', c.months + ' months · ' + peso(c.monthly) + ' ' + dueDayText(c)]);
    if (s.nextDue && s.status !== 'paid') figs.push(['Next due', shortDate(s.nextDue.date) + ' · ' + peso(s.nextDue.amount)]);
    if (s.planEnd) figs.push(['Plan ends', shortDate(s.planEnd)]);
    if (c.boughtOn) figs.push(['Bought', shortDate(c.boughtOn)]);
    if (c.phone) figs.push(['Contact', esc(c.phone)]);

    var hist = [];
    (c.payments || []).forEach(function (p) {
      hist.push({ date: p.date, html: '<span class="h-amt">' + peso(p.amount) + ' paid</span>' + (p.note ? ' — ' + esc(p.note) : '') + (p.by ? ' <span class="muted">(' + esc(p.by) + ')</span>' : ''), del: 'data-act="del-pay" data-id="' + c.id + '" data-sub="' + p.id + '"' });
    });
    (c.notes || []).forEach(function (n) {
      hist.push({ date: n.date, html: esc(n.text) + (n.by ? ' <span class="muted">(' + esc(n.by) + ')</span>' : ''), del: 'data-act="del-note" data-id="' + c.id + '" data-sub="' + n.id + '"' });
    });
    hist.sort(function (a, b) { return b.date.localeCompare(a.date); });

    var schedHtml = '';
    if (s.schedule.length) {
      var cum = 0;
      var t = today();
      schedHtml = '<details><summary>Payment schedule (' + s.schedule.length + ')</summary><ul class="hist">' + s.schedule.map(function (d) {
        cum += d.amount;
        var cls = s.paid + 0.01 >= cum ? 'done' : d.date < t ? 'missed' : '';
        var tag = cls === 'done' ? 'Covered' : cls === 'missed' ? 'Missed' : 'Upcoming';
        return '<li class="sched-row ' + cls + '"><span class="h-date">' + shortDate(d.date) + '</span><span class="h-body">' + peso(d.amount) + ' — ' + tag + '</span></li>';
      }).join('') + '</ul></details>';
    }

    return '<article class="cust st-' + s.status + (c.archived ? ' archived' : '') + '">' +
      '<div class="cust-top"><div><h3 class="cust-name">' + esc(c.name) + '</h3><div class="cust-item">' + esc(c.item || '') + '</div></div>' + pill + (c.archived ? ' <span class="pill pill-archived">Archived</span>' : '') + '</div>' +
      '<div class="cust-figures">' + figs.map(function (f) {
        return '<div><div class="fig-label">' + f[0] + '</div><div class="fig-value ' + (f[2] || '') + '">' + f[1] + '</div></div>';
      }).join('') + '</div>' +
      r.w.map(function (w) { return '<div class="warn ' + (w.sev === 'high' ? '' : w.sev) + '">' + w.text + '</div>'; }).join('') +
      '<div class="cust-actions">' +
        (s.status !== 'paid' ? '<button type="button" class="btn btn-primary btn-sm" data-act="pay" data-id="' + c.id + '">Record payment</button>' : '') +
        '<button type="button" class="btn btn-secondary btn-sm" data-act="note" data-id="' + c.id + '">Log a note</button>' +
        (s.status !== 'paid' ? '<button type="button" class="btn btn-secondary btn-sm" data-act="copy" data-id="' + c.id + '">Copy reminder</button>' : '') +
        '<button type="button" class="btn btn-secondary btn-sm" data-act="edit" data-id="' + c.id + '">Edit</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="archive" data-id="' + c.id + '">' + (c.archived ? 'Unarchive' : 'Archive') + '</button>' +
      '</div>' +
      '<details' + (full || s.status === 'late' ? ' open' : '') + '><summary>Payments and notes (' + hist.length + ')</summary>' +
        (hist.length ? '<ul class="hist">' + hist.map(function (h) {
          return '<li><span class="h-date">' + shortDate(h.date) + '</span><span class="h-body">' + h.html + '</span><button type="button" class="x-btn" ' + h.del + ' title="Remove">Remove</button></li>';
        }).join('') + '</ul>' : '<p class="muted small">Nothing yet.</p>') +
      '</details>' + schedHtml +
    '</article>';
  }

  // ---------- dialogs ----------
  function field(f) {
    var id = 'f_' + f.name;
    var val = f.value == null ? '' : f.value;
    var input;
    if (f.type === 'select') {
      input = '<select id="' + id + '" name="' + f.name + '">' + f.options.map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(val) ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
    } else if (f.type === 'textarea') {
      input = '<textarea id="' + id + '" name="' + f.name + '" maxlength="' + (f.max || 1000) + '">' + esc(val) + '</textarea>';
    } else if (f.type === 'checkbox') {
      return '<label class="check-row"><input type="checkbox" id="' + id + '" name="' + f.name + '"' + (val ? ' checked' : '') + '><span>' + esc(f.label) + '</span></label>';
    } else {
      input = '<input type="' + (f.type || 'text') + '" id="' + id + '" name="' + f.name + '" value="' + esc(val) + '"' + (f.placeholder ? ' placeholder="' + esc(f.placeholder) + '"' : '') + (f.type === 'text' || !f.type ? ' maxlength="200"' : '') + (f.inputmode ? ' inputmode="' + f.inputmode + '"' : '') + ' autocomplete="off">';
    }
    return '<label class="field"><span>' + esc(f.label) + '</span>' + input + (f.hint ? '<small class="field-hint">' + esc(f.hint) + '</small>' : '') + '</label>';
  }

  function openDialog(title, fields, saveLabel, onSubmit) {
    $('dialogTitle').textContent = title;
    var html = '';
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (f.pair) {
        html += '<div class="field-row">' + field(f.pair[0]) + field(f.pair[1]) + '</div>';
      } else {
        html += field(f);
      }
    }
    $('dialogFields').innerHTML = html;
    $('dialogSave').textContent = saveLabel || 'Save';
    $('dialogSave').disabled = false;
    showError($('dialogError'), '');
    dialogSubmit = onSubmit;
    dialog.showModal();
    var first = dialog.querySelector('input:not([type=checkbox]), textarea, select');
    if (first) first.focus();
  }

  function formValues() {
    var out = {};
    $('dialogFields').querySelectorAll('input, select, textarea').forEach(function (el) {
      out[el.name] = el.type === 'checkbox' ? el.checked : el.value;
    });
    return out;
  }

  function findCustomer(id) {
    return (ledger.customers || []).find(function (c) { return c.id === id; });
  }

  function customerFields(c) {
    c = c || {};
    var days = [['', 'Pick a day']].concat(Array.from({ length: 31 }, function (_, i) { return [String(i + 1), String(i + 1)]; })).concat([['end', 'End of the month']]);
    return [
      { name: 'name', label: 'Customer name', value: c.name },
      { name: 'item', label: 'Item', value: c.item, placeholder: 'e.g. B2808 - Pixel 10 Pro 256GB Moonstone' },
      { name: 'phone', label: 'Phone / Messenger (optional)', value: c.phone },
      { pair: [
        { name: 'total', label: 'Total price (₱)', value: c.total, inputmode: 'decimal' },
        { name: 'down', label: 'Down payment (₱)', value: c.down, inputmode: 'decimal' },
      ] },
      { pair: [
        { name: 'boughtOn', label: 'Date bought', type: 'date', value: c.boughtOn || today() },
        { name: 'months', label: 'Months to pay', type: 'number', value: c.months || '', hint: 'Leave empty if there is no plan yet.' },
      ] },
      { pair: [
        { name: 'dueDay', label: 'Due every', type: 'select', value: c.dueDay == null ? '' : String(c.dueDay), options: days },
        { name: 'firstDue', label: 'First payment due', type: 'date', value: c.firstDue || '' },
      ] },
      { name: 'monthly', label: 'Monthly payment (₱)', value: c.monthly || '', inputmode: 'decimal', hint: 'Leave empty to split what is left evenly over the months.' },
      { name: 'reminder', label: 'Special instructions for staff (optional)', type: 'textarea', value: c.reminder, max: 500, placeholder: 'e.g. If late, get the unit back right away.' },
      { name: 'noPenalty', label: 'No late penalty for this customer', type: 'checkbox', value: c.noPenalty },
    ];
  }

  function openPayment(c) {
    var s = Plan.summarize(c, today());
    var suggest = s.status === 'late' ? s.overdue : s.nextDue ? s.nextDue.amount : s.remaining;
    openDialog('Record payment — ' + c.name, [
      { pair: [
        { name: 'date', label: 'Date paid', type: 'date', value: today() },
        { name: 'amount', label: 'Amount (₱)', value: suggest ? String(suggest) : '', inputmode: 'decimal' },
      ] },
      { name: 'note', label: 'Note (optional)', placeholder: 'e.g. GCash, includes ₱300 penalty' },
    ], 'Save payment', function (v) {
      return sendOp({ type: 'addPayment', customerId: c.id, date: v.date, amount: v.amount, note: v.note });
    });
  }

  function openNote(c) {
    openDialog('Log a note — ' + c.name, [
      { name: 'date', label: 'Date', type: 'date', value: today() },
      { name: 'text', label: 'What happened?', type: 'textarea', placeholder: 'e.g. Messaged them, said they will pay on Friday.' },
    ], 'Save note', function (v) {
      return sendOp({ type: 'addNote', customerId: c.id, date: v.date, text: v.text });
    });
  }

  async function copyReminder(c) {
    var msg = reminderMessage(c, Plan.summarize(c, today()));
    if (!msg) return;
    try {
      await navigator.clipboard.writeText(msg);
      toast('Reminder copied. Paste it in your chat with ' + (firstName(c.name) || 'the customer') + ', then log a note.');
    } catch (_) {
      window.prompt('Copy this message:', msg);
    }
  }

  function toast(text) {
    var el = document.createElement('div');
    el.textContent = text;
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#0f172a;color:#fff;padding:10px 16px;border-radius:10px;font-size:0.9rem;z-index:50;max-width:calc(100vw - 32px);box-shadow:0 8px 24px rgba(0,0,0,.25)';
    document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 3500);
  }

  // ---------- desktop alerts ----------
  function maybeNotify() {
    if (!('Notification' in window) || Notification.permission !== 'granted' || localStorage.getItem(ALERTS_KEY) !== '1') return;
    var rows = enrich().filter(function (r) { return !r.c.archived; });
    var late = rows.filter(function (r) { return r.s.status === 'late'; });
    var soon = rows.filter(function (r) { return r.s.status === 'soon'; });
    var lateIds = late.map(function (r) { return r.c.id; }).sort();
    var seenLate = (localStorage.getItem(ALERT_LATE_KEY) || '').split(',').filter(Boolean);
    var newLate = late.filter(function (r) { return seenLate.indexOf(r.c.id) === -1; });
    var t = today();
    var firstToday = localStorage.getItem(ALERT_DAY_KEY) !== t;
    localStorage.setItem(ALERT_LATE_KEY, lateIds.join(','));
    if (firstToday && (late.length || soon.length)) {
      localStorage.setItem(ALERT_DAY_KEY, t);
      var body = [];
      if (late.length) body.push(late.length + ' late: ' + late.map(function (r) { return firstName(r.c.name) + ' ' + peso(r.s.overdue); }).join(', '));
      if (soon.length) body.push(soon.length + ' due this week: ' + soon.map(function (r) { return firstName(r.c.name); }).join(', '));
      notify('Installments to collect today', body.join('\n'));
    } else if (newLate.length && seenLate.length) {
      notify('Now late: ' + newLate.map(function (r) { return r.c.name; }).join(', '), newLate.map(function (r) { return peso(r.s.overdue) + ' overdue'; }).join(', '));
    } else if (firstToday) {
      localStorage.setItem(ALERT_DAY_KEY, t);
    }
  }

  function notify(title, body) {
    try {
      var n = new Notification(title, { body: body, tag: 'sulitzilla-installments' });
      n.onclick = function () { window.focus(); n.close(); };
    } catch (_) {}
  }

  // ---------- events ----------
  document.addEventListener('click', async function (e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var act = btn.dataset.act;
    if (act === 'open') {
      openCustomer(btn.dataset.id === selectedId ? '' : btn.dataset.id);
      return;
    }
    if (act === 'back') {
      openCustomer('');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (act === 'toggle-done') {
      showDone = !showDone;
      render();
      return;
    }
    if (act === 'alerts-on') {
      var perm = await Notification.requestPermission();
      if (perm === 'granted') {
        localStorage.setItem(ALERTS_KEY, '1');
        localStorage.removeItem(ALERT_DAY_KEY);
        maybeNotify();
      } else {
        toast('Alerts are blocked in this browser’s settings for this site.');
      }
      render();
      return;
    }
    if (act === 'alerts-off') {
      localStorage.removeItem(ALERTS_KEY);
      render();
      return;
    }
    var c = findCustomer(btn.dataset.id);
    if (!c) return;
    try {
      if (act === 'pay') openPayment(c);
      else if (act === 'note') openNote(c);
      else if (act === 'copy') await copyReminder(c);
      else if (act === 'edit') {
        openDialog('Edit — ' + c.name, customerFields(c), 'Save changes', function (v) {
          return sendOp({ type: 'editCustomer', customerId: c.id, customer: v });
        });
      } else if (act === 'archive') {
        if (!c.archived && !confirm('Archive ' + c.name + '? They will be hidden from the lists (you can unarchive them later).')) return;
        await sendOp({ type: 'archive', customerId: c.id, archived: !c.archived });
      } else if (act === 'del-pay') {
        var p = (c.payments || []).find(function (x) { return x.id === btn.dataset.sub; });
        if (!p || !confirm('Remove the ' + peso(p.amount) + ' payment on ' + fmtDate(p.date) + ' from ' + c.name + '?')) return;
        await sendOp({ type: 'deletePayment', customerId: c.id, paymentId: p.id });
      } else if (act === 'del-note') {
        if (!confirm('Remove this note?')) return;
        await sendOp({ type: 'deleteNote', customerId: c.id, noteId: btn.dataset.sub });
      }
    } catch (err) {
      showError($('listError'), err.message);
    }
  });

  $('dialogForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    if (!dialogSubmit) return;
    $('dialogSave').disabled = true;
    try {
      await dialogSubmit(formValues());
      dialog.close();
    } catch (err) {
      showError($('dialogError'), err.message);
    } finally {
      $('dialogSave').disabled = false;
    }
  });

  $('dialogCancel').addEventListener('click', function () { dialog.close(); });

  $('addCustomerBtn').addEventListener('click', function () {
    openDialog('Add customer', customerFields(null), 'Add customer', function (v) {
      var before = (ledger.customers || []).map(function (c) { return c.id; });
      return sendOp({ type: 'addCustomer', customer: v }).then(function () {
        var added = (ledger.customers || []).find(function (c) { return before.indexOf(c.id) === -1; });
        if (added) openCustomer(added.id);
      });
    });
  });

  $('refreshBtn').addEventListener('click', function () { loadLedger(false); });

  // ---------- unlock ----------
  function savedPassword() {
    try { return sessionStorage.getItem(PW_KEY) || localStorage.getItem(PW_KEY) || ''; } catch (_) { return ''; }
  }

  function lockApp(msg) {
    password = '';
    try {
      sessionStorage.removeItem(PW_KEY);
      localStorage.removeItem(PW_KEY);
    } catch (_) {}
    clearInterval(refreshTimer);
    appView.hidden = true;
    lockBtn.hidden = true;
    gateView.hidden = false;
    showError($('gateError'), msg || '');
    $('passwordInput').value = '';
  }

  async function unlock(pw, remember) {
    password = pw;
    await api('/auth', { method: 'POST' });
    try {
      sessionStorage.setItem(PW_KEY, pw);
      if (remember) localStorage.setItem(PW_KEY, pw);
      else localStorage.removeItem(PW_KEY);
    } catch (_) {}
    gateView.hidden = true;
    appView.hidden = false;
    lockBtn.hidden = false;
    await loadLedger(false);
    clearInterval(refreshTimer);
    refreshTimer = setInterval(function () { loadLedger(true); }, REFRESH_MS);
  }

  $('gateForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var pw = $('passwordInput').value.trim();
    staffName = $('nameInput').value.trim();
    try { localStorage.setItem(NAME_KEY, staffName); } catch (_) {}
    $('unlockBtn').disabled = true;
    showError($('gateError'), '');
    try {
      await unlock(pw, $('rememberCheck').checked);
    } catch (err) {
      password = '';
      showError($('gateError'), err.message || 'Wrong password.');
    } finally {
      $('unlockBtn').disabled = false;
    }
  });

  lockBtn.addEventListener('click', function () { lockApp(''); });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && password) loadLedger(true);
  });

  try { staffName = localStorage.getItem(NAME_KEY) || ''; } catch (_) {}
  $('nameInput').value = staffName;
  var pw0 = savedPassword();
  if (pw0) unlock(pw0, !!localStorage.getItem(PW_KEY)).catch(function () { lockApp(''); });
})();
