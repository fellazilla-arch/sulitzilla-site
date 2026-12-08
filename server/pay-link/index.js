/**
 * Staff PayMongo Payment Link creator API (/api/pay-link/*).
 * Staff authenticate with a shared passcode (PAY_LINK_PASSCODE) — they never log into PayMongo
 * and never see wallet balance, payouts, or other customers' payments.
 *
 *   POST /api/pay-link/auth                 → verify passcode, return config (max cap, staff list)
 *   GET  /api/pay-link/links                → today's links created via this tool (live Paid/Unpaid check)
 *   POST /api/pay-link/links                → create a PayMongo Payment Link (₱1 – ₱100,000)
 *   POST /api/pay-link/links/:id/archive    → cancel/archive an unpaid link created via this tool
 *
 * Env: PAYMONGO_SECRET_KEY, PAY_LINK_PASSCODE. Optional: PAY_LINK_DATA_DIR, PAY_LINK_MAX_PHP.
 * Data lives outside git (server/.data/pay-link/links.json) so deploys (git reset --hard) keep it.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PAYMONGO_API = 'https://api.paymongo.com';
const DATA_DIR = process.env.PAY_LINK_DATA_DIR || path.join(__dirname, '..', '.data', 'pay-link');
const LINKS_FILE = path.join(DATA_DIR, 'links.json');
const STAFF_CHOICES = ['Dhez', 'Fretz', 'Alyssa', 'Dru'];
const KEEP_DAYS = 60;
const MIN_AMOUNT_PHP = 1;
const DEFAULT_MAX_AMOUNT_PHP = 100000;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILS = 10;

const authFailures = new Map();

function maxAmountPhp() {
  const n = Number(process.env.PAY_LINK_MAX_PHP);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_AMOUNT_PHP;
}

function envTrim(name) {
  const v = process.env[name];
  return v == null ? '' : String(v).trim();
}

function safeEqual(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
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
  if (!rec || now - rec.firstAt > AUTH_WINDOW_MS) {
    authFailures.set(ip, { count: 1, firstAt: now });
  } else {
    rec.count += 1;
  }
}

function clearAuthFailure(ip) {
  authFailures.delete(ip);
}

function requireStaff(req, res, next) {
  const expected = envTrim('PAY_LINK_PASSCODE');
  if (!expected) {
    return res.status(503).json({ error: 'Pay link tool is not configured yet.' });
  }
  const ip = clientIp(req);
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many wrong passcodes. Please wait 15 minutes and try again.' });
  }
  const given = String(req.get('x-staff-passcode') || '').trim();
  if (!safeEqual(given, expected)) {
    recordAuthFailure(ip);
    return res.status(401).json({ error: 'Wrong passcode.' });
  }
  clearAuthFailure(ip);
  next();
}

function manilaDate(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

function cleanText(val, maxLen) {
  return String(val == null ? '' : val).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function readLinks() {
  try {
    const raw = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch (_) {
    return [];
  }
}

function writeLinks(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const trimmed = list.filter((it) => (it.createdAt || 0) >= cutoff);
  const tmp = LINKS_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + '\n');
  fs.renameSync(tmp, LINKS_FILE);
}

async function paymongoCall(pathAndQuery, { method = 'GET', body } = {}) {
  const key = envTrim('PAYMONGO_SECRET_KEY');
  if (!key) {
    const err = new Error('PayMongo key is not configured on the server.');
    err.status = 503;
    throw err;
  }
  const res = await fetch(`${PAYMONGO_API}${pathAndQuery}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = data?.errors?.[0]?.detail || data?.errors?.[0]?.code || res.statusText;
    const err = new Error(`PayMongo error: ${detail}`);
    err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
    throw err;
  }
  return data;
}

function publicLinkView(item) {
  return {
    id: item.id,
    referenceNumber: item.referenceNumber,
    checkoutUrl: item.checkoutUrl,
    amountPhp: Math.round(item.amountCents) / 100,
    item: item.item,
    customer: item.customer || '',
    staff: item.staff,
    status: item.archived ? 'archived' : item.status || 'unpaid',
    paidAt: item.paidAt || null,
    createdAt: item.createdAt,
  };
}

async function refreshLiveStatuses(allLinks, todayLinks) {
  const pending = todayLinks.filter((it) => !it.archived && it.status !== 'paid').slice(0, 20);
  if (!pending.length) return false;
  let changed = false;
  await Promise.all(
    pending.map(async (entry) => {
      try {
        const res = await paymongoCall(`/v1/links/${encodeURIComponent(entry.id)}`);
        const attrs = res?.data?.attributes;
        if (!attrs) return;
        const nextStatus = attrs.status === 'paid' ? 'paid' : 'unpaid';
        const nextArchived = Boolean(attrs.archived);
        const paidAtSec = attrs.payments?.[0]?.data?.attributes?.paid_at || attrs.updated_at || null;
        if (entry.status !== nextStatus || Boolean(entry.archived) !== nextArchived) {
          entry.status = nextStatus;
          entry.archived = nextArchived;
          if (nextStatus === 'paid' && !entry.paidAt && paidAtSec) {
            entry.paidAt = paidAtSec * 1000;
          }
          changed = true;
        }
      } catch (err) {
        console.warn('[pay-link] status check failed for', entry.id, err.message);
      }
    })
  );
  if (changed) writeLinks(allLinks);
  return changed;
}

function createRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '64kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  router.post('/auth', requireStaff, (req, res) => {
    res.json({
      ok: true,
      minAmountPhp: MIN_AMOUNT_PHP,
      maxAmountPhp: maxAmountPhp(),
      staffChoices: STAFF_CHOICES,
    });
  });

  router.get('/links', requireStaff, async (req, res) => {
    try {
      const all = readLinks();
      const today = manilaDate(Date.now());
      const todayLinks = all.filter((it) => manilaDate(it.createdAt) === today);
      if (req.query.refresh !== '0') {
        await refreshLiveStatuses(all, todayLinks);
      }
      todayLinks.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      res.json({
        date: today,
        links: todayLinks.map(publicLinkView),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Could not load links.' });
    }
  });

  router.post('/links', requireStaff, async (req, res) => {
    try {
      const cap = maxAmountPhp();
      const rawAmount = Number(String(req.body?.amount ?? '').replace(/[,₱\s]/g, ''));
      if (!Number.isFinite(rawAmount) || rawAmount < MIN_AMOUNT_PHP) {
        return res.status(400).json({ error: `Enter an amount of at least ₱${MIN_AMOUNT_PHP}.` });
      }
      if (rawAmount > cap) {
        return res.status(400).json({
          error: `Maximum amount per link is ₱${cap.toLocaleString('en-US')}.`,
        });
      }
      const amountCents = Math.round(rawAmount * 100);
      if (amountCents < 100 || amountCents > cap * 100) {
        return res.status(400).json({
          error: `Amount must be between ₱${MIN_AMOUNT_PHP} and ₱${cap.toLocaleString('en-US')}.`,
        });
      }

      const item = cleanText(req.body?.item, 180);
      if (!item) {
        return res.status(400).json({ error: 'Enter the item or payment description.' });
      }

      const customer = cleanText(req.body?.customer, 100);
      const staff = cleanText(req.body?.staff, 60);
      if (!staff) {
        return res.status(400).json({ error: 'Select or enter your staff name.' });
      }

      const description = customer ? `${item} — ${customer}` : item;
      const remarksParts = [`Staff: ${staff}`];
      if (customer) remarksParts.push(`Customer: ${customer}`);
      const remarks = remarksParts.join(' | ');

      const created = await paymongoCall('/v1/links', {
        method: 'POST',
        body: {
          data: {
            attributes: {
              amount: amountCents,
              description: description.slice(0, 255),
              remarks: remarks.slice(0, 255),
            },
          },
        },
      });

      const d = created?.data;
      const attrs = d?.attributes || {};
      if (!d?.id || !attrs.checkout_url) {
        return res.status(502).json({ error: 'PayMongo did not return a payment link.' });
      }

      const record = {
        id: d.id,
        referenceNumber: attrs.reference_number || '',
        checkoutUrl: attrs.checkout_url,
        amountCents,
        item,
        customer,
        staff,
        status: attrs.status === 'paid' ? 'paid' : 'unpaid',
        archived: Boolean(attrs.archived),
        paidAt: null,
        createdAt: Date.now(),
      };

      const all = readLinks();
      all.unshift(record);
      writeLinks(all);

      res.status(201).json({ link: publicLinkView(record) });
    } catch (err) {
      console.error('[pay-link] create failed:', err.message);
      res.status(err.status || 500).json({ error: err.message || 'Could not create payment link.' });
    }
  });

  router.post('/links/:id/archive', requireStaff, async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const all = readLinks();
      const entry = all.find((it) => it.id === id);
      if (!entry) {
        return res.status(404).json({ error: 'Link not found.' });
      }
      if (entry.status === 'paid') {
        return res.status(400).json({ error: 'Cannot cancel a link that has already been paid.' });
      }
      if (!entry.archived) {
        await paymongoCall(`/v1/links/${encodeURIComponent(id)}/archive`, { method: 'POST' });
        entry.archived = true;
        writeLinks(all);
      }
      res.json({ link: publicLinkView(entry) });
    } catch (err) {
      console.error('[pay-link] archive failed:', err.message);
      res.status(err.status || 500).json({ error: err.message || 'Could not cancel link.' });
    }
  });

  return router;
}

module.exports = { createRouter };
