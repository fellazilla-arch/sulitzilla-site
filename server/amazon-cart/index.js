/**
 * Staff Amazon cart list API (/api/amazon-cart/*), used by /amazon/.
 * The lab sends its Low Stock → Amazon list here; staff see how many of each to add to the Amazon cart and tick "Added to cart".
 * The lab reads those ticks back and shows "<name> added to the cart – waiting to order" on Low Stock.
 *
 *   POST /api/amazon-cart/auth → check the password
 *   GET  /api/amazon-cart/list → { updatedAt, rows } (each row carries its cart tick, if any)
 *   POST /api/amazon-cart/mark → { key, qty, by } ticks a row as added to the cart; { key, undo: true } takes the tick back
 *   POST /api/amazon-cart/push → the lab's new list { rows }; ticks for rows no longer low are dropped; returns { marks }
 *
 * Password: AMAZON_CART_PASSWORD, or the staff installments password (INSTALLMENTS_PASSWORD) while that is not set.
 * Data lives outside git (server/.data/amazon-cart) because the repo is public; deploys (git reset --hard) keep it.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.AMAZON_CART_DATA_DIR || path.join(__dirname, '..', '.data', 'amazon-cart');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILS = 10;
const MAX_ROWS = 500;
const MARK_MAX_AGE_MS = 14 * 86400000;
const SHIP_TO = ['Philippines', 'Kango', ''];

const authFailures = new Map();

function envTrim(name) {
  const v = process.env[name];
  return v == null ? '' : String(v).trim();
}

function expectedPassword() {
  return envTrim('AMAZON_CART_PASSWORD') || envTrim('INSTALLMENTS_PASSWORD');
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
  const expected = expectedPassword();
  if (!expected) return res.status(503).json({ error: 'The Amazon cart page is not set up yet.' });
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

function readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && Array.isArray(raw.rows)) {
      if (!raw.marks || typeof raw.marks !== 'object') raw.marks = {};
      return raw;
    }
  } catch (_) {}
  return { updatedAt: null, rows: [], marks: {} };
}

function writeState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, STATE_FILE);
}

function cleanText(val, maxLen) {
  return String(val == null ? '' : val).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanUrl(val) {
  const s = cleanText(val, 1000);
  try {
    const u = new URL(s);
    return /^https?:$/.test(u.protocol) ? u.toString() : '';
  } catch (_) {
    return '';
  }
}

function cleanInt(val, min, max) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function cleanRow(r) {
  const key = cleanText(r && r.key, 200);
  const name = cleanText(r && r.name, 200);
  if (!key || !name) return null;
  const pills = (Array.isArray(r.pills) ? r.pills : [])
    .map((p) => ({ text: cleanText(p && p.text, 60), bg: /^#[0-9a-f]{3,8}$/i.test(String(p && p.bg || '')) ? p.bg : '', fg: /^#[0-9a-f]{3,8}$/i.test(String(p && p.fg || '')) ? p.fg : '' }))
    .filter((p) => p.text)
    .slice(0, 6);
  const shipTo = SHIP_TO.includes(r.shipTo) ? r.shipTo : '';
  const avg = Number(r.avgUsd);
  return {
    key,
    name,
    pills,
    shipTo,
    url: cleanUrl(r.url),
    stock: cleanInt(r.stock, 0, 9999),
    target: cleanInt(r.target, 1, 9999),
    qty: cleanInt(r.qty, 1, 999),
    lowSince: cleanText(r.lowSince, 40),
    avgUsd: Number.isFinite(avg) && avg > 0 ? Math.round(avg * 100) / 100 : null,
  };
}

/** Ticks older than two weeks are dropped: by then the order should have reached Grist. */
function freshMarks(marks) {
  const out = {};
  const cutoff = Date.now() - MARK_MAX_AGE_MS;
  for (const [k, m] of Object.entries(marks || {})) {
    if (m && Date.parse(m.at) > cutoff) out[k] = m;
  }
  return out;
}

function listForPage(state) {
  const marks = freshMarks(state.marks);
  return {
    updatedAt: state.updatedAt,
    rows: state.rows.map((r) => Object.assign({}, r, { mark: marks[r.key] || null })),
  };
}

function createRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  router.post('/auth', requireStaff, (req, res) => res.json({ ok: true }));

  router.get('/list', requireStaff, (req, res) => res.json(listForPage(readState())));

  router.post('/mark', requireStaff, (req, res) => {
    const state = readState();
    const key = cleanText(req.body && req.body.key, 200);
    const row = state.rows.find((r) => r.key === key);
    if (!row) return res.status(404).json({ error: 'That product is no longer on the list. Refresh the page.' });
    state.marks = freshMarks(state.marks);
    if (req.body.undo) {
      delete state.marks[key];
    } else {
      const by = cleanText(req.body.by, 60);
      if (!by) return res.status(400).json({ error: 'Please enter your name first.' });
      state.marks[key] = { by, qty: cleanInt(req.body.qty, 1, 999), at: new Date().toISOString() };
    }
    writeState(state);
    res.json(listForPage(state));
  });

  router.post('/push', requireStaff, (req, res) => {
    const input = req.body && Array.isArray(req.body.rows) ? req.body.rows : null;
    if (!input) return res.status(400).json({ error: 'rows is required' });
    const rows = [];
    const seen = new Set();
    for (const r of input.slice(0, MAX_ROWS)) {
      const row = cleanRow(r);
      if (!row || seen.has(row.key)) continue;
      seen.add(row.key);
      rows.push(row);
    }
    const state = readState();
    const marks = {};
    for (const [k, m] of Object.entries(freshMarks(state.marks))) if (seen.has(k)) marks[k] = m;
    writeState({ updatedAt: new Date().toISOString(), rows, marks });
    res.json({ ok: true, rows: rows.length, marks });
  });

  return router;
}

module.exports = { createRouter };
