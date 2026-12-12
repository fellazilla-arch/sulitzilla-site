/**
 * Staff installment tracker API (/api/installments/*), used by /installments/.
 * Staff and Dru unlock it with one shared password (INSTALLMENTS_PASSWORD).
 *
 *   POST /api/installments/auth   → check the password
 *   GET  /api/installments/ledger → every customer, plan, payment and note
 *   POST /api/installments/op     → one change: { type, ... } (see applyOp), returns the new ledger
 *   GET  /api/installments/events?after=<seq> → payments / notes / penalties added or removed since then (the lab's must-acknowledge popup)
 *
 * Changes are sent one at a time and applied to the latest saved copy, so two people saving at once never overwrite each other.
 * Env: INSTALLMENTS_PASSWORD. Optional INSTALLMENTS_DATA_DIR.
 * Data lives outside git (server/.data/installments) because the repo is public; deploys (git reset --hard) keep it.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.INSTALLMENTS_DATA_DIR || path.join(__dirname, '..', '.data', 'installments');
const LEDGER_FILE = path.join(DATA_DIR, 'ledger.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_COUNT = 50;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILS = 10;
const MAX_AMOUNT = 10000000;
const MAX_EVENTS = 500;
const Plan = require('../../installments/plan.js');

const authFailures = new Map();

function envTrim(name) {
  const v = process.env[name];
  return v == null ? '' : String(v).trim();
}

function safeEqual(given, expected) {
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(String(expected || '')).digest();
  return String(expected || '').length > 0 && crypto.timingSafeEqual(a, b);
}

function clientIp(req) {
  return String(req.get('x-forwarded-for') || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const rec = authFailures.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.firstAt > AUTH_WINDOW_MS) {
    authFailures.delete(ip);
    return false;
  }
  return rec.count >= AUTH_MAX_FAILS;
}

function recordAuthFailure(ip) {
  const now = Date.now();
  const rec = authFailures.get(ip);
  if (!rec || now - rec.firstAt > AUTH_WINDOW_MS) authFailures.set(ip, { count: 1, firstAt: now });
  else rec.count += 1;
}

function requireStaff(req, res, next) {
  const expected = envTrim('INSTALLMENTS_PASSWORD');
  if (!expected) return res.status(503).json({ error: 'The installments page is not set up yet.' });
  const ip = clientIp(req);
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many wrong passwords. Please wait 15 minutes and try again.' });
  }
  if (!safeEqual(String(req.get('x-staff-password') || '').trim(), expected)) {
    recordAuthFailure(ip);
    return res.status(401).json({ error: 'Wrong password.' });
  }
  authFailures.delete(ip);
  next();
}

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function readLedger() {
  try {
    const raw = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    if (raw && Array.isArray(raw.customers)) return raw;
  } catch (_) {}
  return { rev: 0, updatedAt: null, customers: [] };
}

function writeLedger(ledger) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  if (fs.existsSync(LEDGER_FILE)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(LEDGER_FILE, path.join(BACKUP_DIR, 'ledger-' + stamp + '.json'));
    const old = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.json')).sort();
    old.slice(0, Math.max(0, old.length - BACKUP_COUNT)).forEach((f) => {
      try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch (_) {}
    });
  }
  const tmp = LEDGER_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
  fs.renameSync(tmp, LEDGER_FILE);
}

/** The page doesn't need the event list. */
function publicLedger(ledger) {
  const out = Object.assign({}, ledger);
  delete out.events;
  return out;
}

function cleanText(val, maxLen) {
  return String(val == null ? '' : val).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanLongText(val, maxLen) {
  return String(val == null ? '' : val).replace(/\r/g, '').trim().slice(0, maxLen);
}

function cleanDate(val, required) {
  const s = String(val || '').trim();
  if (!s && !required) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + 'T00:00:00Z'))) {
    throw new Error('Please pick a valid date.');
  }
  return s;
}

function cleanMoney(val, { required, allowZero } = {}) {
  const s = String(val == null ? '' : val).replace(/[₱,\s]/g, '');
  if (!s) {
    if (required) throw new Error('Please enter an amount.');
    return null;
  }
  const n = Math.round(Number(s) * 100) / 100;
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0) || n > MAX_AMOUNT) {
    throw new Error('Please enter a valid amount.');
  }
  return n;
}

function cleanCustomerFields(input) {
  const name = cleanText(input.name, 100);
  if (!name) throw new Error('Please enter the customer name.');
  const total = cleanMoney(input.total, { required: true });
  const down = cleanMoney(input.down, { allowZero: true }) || 0;
  if (down > total) throw new Error('The down payment is more than the total price.');
  const monthsRaw = String(input.months == null ? '' : input.months).trim();
  const months = monthsRaw ? Math.floor(Number(monthsRaw)) : 0;
  if (monthsRaw && (!Number.isFinite(months) || months < 1 || months > 60)) {
    throw new Error('Months must be between 1 and 60, or left empty when there is no plan.');
  }
  const dueRaw = String(input.dueDay == null ? '' : input.dueDay).trim().toLowerCase();
  let dueDay = '';
  if (months) {
    if (dueRaw === 'end') dueDay = 'end';
    else {
      const d = Math.floor(Number(dueRaw));
      if (!Number.isFinite(d) || d < 1 || d > 31) throw new Error('Pick the day of the month payments are due.');
      dueDay = d;
    }
  }
  const firstDue = months ? cleanDate(input.firstDue, true) : '';
  let monthly = cleanMoney(input.monthly, { allowZero: true });
  if (months && !monthly) monthly = Math.round(((total - down) / months) * 100) / 100;
  return {
    name,
    item: cleanText(input.item, 200),
    phone: cleanText(input.phone, 60),
    boughtOn: cleanDate(input.boughtOn, false),
    total,
    down,
    months,
    monthly: months ? monthly : 0,
    dueDay,
    firstDue,
    noPenalty: !!input.noPenalty,
    reminder: cleanLongText(input.reminder, 500),
  };
}

function findCustomer(ledger, id) {
  const c = ledger.customers.find((x) => x.id === id);
  if (!c) throw new Error('That customer was not found. Refresh the page and try again.');
  return c;
}

function applyOp(ledger, op, by) {
  const now = new Date().toISOString();
  const type = String(op && op.type || '');
  if (type === 'addCustomer') {
    const c = Object.assign({ id: newId(), createdAt: now, archived: false, payments: [], notes: [], penalties: [] }, cleanCustomerFields(op.customer || {}));
    ledger.customers.push(c);
    return;
  }
  const c = findCustomer(ledger, String(op.customerId || ''));
  if (!Array.isArray(c.penalties)) c.penalties = [];
  if (type === 'editCustomer') {
    Object.assign(c, cleanCustomerFields(op.customer || {}));
  } else if (type === 'addPayment') {
    const p = {
      id: newId(),
      date: cleanDate(op.date, true),
      amount: cleanMoney(op.amount, { required: true }),
      note: cleanText(op.note, 300),
      by,
      at: now,
    };
    c.payments.push(p);
    c.payments.sort((a, b) => a.date.localeCompare(b.date));
    return { type: 'payment', customer: c, date: p.date, amount: p.amount, text: p.note };
  } else if (type === 'deletePayment') {
    const gone = c.payments.find((p) => p.id === op.paymentId);
    if (!gone) throw new Error('That payment was already removed.');
    c.payments = c.payments.filter((p) => p.id !== op.paymentId);
    return { type: 'paymentRemoved', customer: c, date: gone.date, amount: gone.amount, text: gone.note };
  } else if (type === 'addNote') {
    const text = cleanLongText(op.text, 1000);
    if (!text) throw new Error('Please write the note.');
    const n = { id: newId(), date: cleanDate(op.date, true), text, by, at: now };
    c.notes.push(n);
    c.notes.sort((a, b) => a.date.localeCompare(b.date));
    return { type: 'note', customer: c, date: n.date, text };
  } else if (type === 'addPenalty') {
    const p = {
      id: newId(),
      date: cleanDate(op.date, true),
      amount: cleanMoney(op.amount, { required: true }),
      note: cleanText(op.note, 300),
      by,
      at: now,
    };
    c.penalties.push(p);
    c.penalties.sort((a, b) => a.date.localeCompare(b.date));
    return { type: 'penalty', customer: c, date: p.date, amount: p.amount, text: p.note };
  } else if (type === 'deletePenalty') {
    const gone = c.penalties.find((p) => p.id === op.penaltyId);
    if (!gone) throw new Error('That penalty was already removed.');
    c.penalties = c.penalties.filter((p) => p.id !== op.penaltyId);
    return { type: 'penaltyRemoved', customer: c, date: gone.date, amount: gone.amount, text: gone.note };
  } else if (type === 'deleteNote') {
    c.notes = c.notes.filter((n) => n.id !== op.noteId);
  } else if (type === 'archive') {
    c.archived = !!op.archived;
  } else {
    throw new Error('Unknown change.');
  }
}

/** One line in the event list: what happened plus where the customer stands right after it. */
function recordEvent(ledger, ev, by) {
  const c = ev.customer;
  const s = Plan.summarize(c, Plan.phToday());
  ledger.eventSeq = (ledger.eventSeq || 0) + 1;
  ledger.events = Array.isArray(ledger.events) ? ledger.events : [];
  ledger.events.push({
    seq: ledger.eventSeq,
    at: new Date().toISOString(),
    type: ev.type,
    by,
    customerId: c.id,
    name: c.name,
    item: c.item || '',
    date: ev.date || '',
    amount: ev.amount == null ? null : ev.amount,
    text: ev.text || '',
    total: c.total,
    paid: s.paid,
    penaltiesAdded: s.penaltiesAdded,
    remaining: s.remaining,
    overdue: s.overdue,
    penalty: s.penalty,
    status: s.status,
    daysLate: s.daysLate,
    lateSince: s.lateSince,
    nextDue: s.nextDue,
    planEnd: s.planEnd,
  });
  if (ledger.events.length > MAX_EVENTS) ledger.events = ledger.events.slice(-MAX_EVENTS);
}

function createRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '64kb' }));
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.post('/auth', requireStaff, (req, res) => res.json({ ok: true }));

  router.get('/ledger', requireStaff, (req, res) => res.json(publicLedger(readLedger())));

  router.post('/op', requireStaff, (req, res) => {
    const ledger = readLedger();
    const by = cleanText(req.get('x-staff-name'), 60);
    try {
      const ev = applyOp(ledger, req.body || {}, by);
      if (ev) recordEvent(ledger, ev, by);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not save that change.' });
    }
    ledger.rev = (ledger.rev || 0) + 1;
    ledger.updatedAt = new Date().toISOString();
    try {
      writeLedger(ledger);
    } catch (err) {
      console.error('[installments] save failed', err.message);
      return res.status(500).json({ error: 'Could not save. Please try again.' });
    }
    res.json(publicLedger(ledger));
  });

  /** Upcoming due dates of every open plan (not archived, not paid off), for the lab's Trello reminder cards. */
  router.get('/due-dates', requireStaff, (req, res) => {
    const today = Plan.phToday();
    const customers = [];
    for (const c of readLedger().customers || []) {
      if (c.archived) continue;
      const s = Plan.summarize(c, today);
      if (!(s.remaining > 0)) continue;
      const sched = Plan.schedule(c);
      const upcoming = sched
        .map((d, i) => ({ date: d.date, amount: d.amount, number: i + 1 }))
        .filter((d) => d.date >= today);
      if (!upcoming.length) continue;
      customers.push({ id: c.id, name: c.name, item: c.item || '', reminder: c.reminder || '', count: sched.length, upcoming });
    }
    res.json({ today, customers });
  });

  router.get('/events', requireStaff, (req, res) => {
    const ledger = readLedger();
    const after = Math.max(0, Math.floor(Number(req.query.after) || 0));
    const events = (ledger.events || []).filter((e) => e.seq > after);
    res.json({ latest: ledger.eventSeq || 0, events });
  });

  return router;
}

module.exports = { createRouter, applyOp, readLedger, LEDGER_FILE };
