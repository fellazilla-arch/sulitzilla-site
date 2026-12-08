/**
 * Staff PayMongo Payment Link creator API (/api/pay-link/*).
 * Staff authenticate with a shared passcode (PAY_LINK_PASSCODE) — they never log into PayMongo
 * and never see wallet balance, payouts, or revenue totals.
 *
 *   POST /api/pay-link/auth                 → verify passcode, return config (max cap, staff list)
 *   GET  /api/pay-link/links                → all PayMongo payment links with live Successful / Failed / Unpaid status + fee
 *   POST /api/pay-link/links                → create a PayMongo Payment Link (₱1 – ₱100,000)
 *   POST /api/pay-link/links/:id/archive    → cancel/archive an unpaid link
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
  const tmp = LINKS_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n');
  fs.renameSync(tmp, LINKS_FILE);
}

function parseIsoOrEpochMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v < 1e12 ? v * 1000 : v;
  }
  const ms = Date.parse(String(v || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function formatPaymentMethod(source) {
  if (!source || typeof source !== 'object') return '';
  const type = String(source.type || '').toLowerCase();
  const brand = String(source.brand || '').toLowerCase();
  if (type === 'card') {
    const label = brand === 'mastercard' ? 'Mastercard' : brand === 'visa' ? 'Visa' : 'Card';
    return source.last4 ? `${label} ••${source.last4}` : label;
  }
  const map = {
    gcash: 'GCash',
    paymaya: 'Maya',
    maya: 'Maya',
    grab_pay: 'GrabPay',
    grabpay: 'GrabPay',
    qrph: 'QRPh',
    shopee_pay: 'ShopeePay',
    shopeepay: 'ShopeePay',
    billease: 'BillEase',
    dob: 'Online Banking',
    dob_ubp: 'UnionBank',
    brankas_bdo: 'BDO',
    brankas_landbank: 'Landbank',
    brankas_metrobank: 'Metrobank',
  };
  return map[type] || (type ? type.replace(/_/g, ' ') : '');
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

function parseRemarksMeta(remarks) {
  const s = String(remarks || '');
  const staffMatch = s.match(/Staff:\s*([^|]+)/i);
  const custMatch = s.match(/Customer:\s*([^|]+)/i);
  return {
    staff: staffMatch ? staffMatch[1].trim() : '',
    customer: custMatch ? custMatch[1].trim() : '',
  };
}

function publicLinkView(item) {
  let paymentStatus = 'unpaid';
  if (item.status === 'paid') paymentStatus = 'paid';
  else if (item.archived) paymentStatus = 'archived';
  else if (item.status === 'failed') paymentStatus = 'failed';

  return {
    id: item.id,
    referenceNumber: item.referenceNumber || '',
    checkoutUrl: item.checkoutUrl || '',
    amountPhp: Math.round(Number(item.amountCents) || 0) / 100,
    feePhp: item.feeCents != null ? Math.round(Number(item.feeCents)) / 100 : null,
    netPhp: item.netCents != null ? Math.round(Number(item.netCents)) / 100 : null,
    paymentMethod: item.paymentMethod || '',
    failedMessage: item.failedMessage || '',
    item: item.item || '',
    customer: item.customer || '',
    staff: item.staff || '',
    status: paymentStatus,
    paidAt: item.paidAt || null,
    createdAt: item.createdAt || 0,
  };
}

/** Pull payment status + exact fee from PayMongo for a single link. */
async function syncLinkDetail(entry) {
  const res = await paymongoCall(`/v1/links/${encodeURIComponent(entry.id)}`);
  const attrs = res?.data?.attributes;
  if (!attrs) return false;

  let changed = false;
  const setField = (k, v) => {
    if (entry[k] !== v) {
      entry[k] = v;
      changed = true;
    }
  };

  if (attrs.reference_number && !entry.referenceNumber) setField('referenceNumber', attrs.reference_number);
  if (attrs.checkout_url && !entry.checkoutUrl) setField('checkoutUrl', attrs.checkout_url);
  if (attrs.amount && !entry.amountCents) setField('amountCents', Number(attrs.amount));
  if (attrs.description && !entry.item) setField('item', cleanText(attrs.description, 255));
  if (attrs.created_at && !entry.createdAt) setField('createdAt', parseIsoOrEpochMs(attrs.created_at));
  setField('archived', Boolean(attrs.archived));

  const payments = Array.isArray(attrs.payments) ? attrs.payments : [];
  const rawPayments = payments.map((p) => (p && p.data ? p.data : p)).filter((p) => p && p.id);

  // Find paid payment first, otherwise newest failed payment
  const paidStub = rawPayments.find((p) => p.attributes?.status === 'paid');
  const failedStubs = rawPayments.filter((p) => p.attributes?.status === 'failed');
  const latestFailed = failedStubs.length
    ? failedStubs.sort((a, b) => (b.attributes?.created_at || 0) - (a.attributes?.created_at || 0))[0]
    : null;

  if (attrs.status === 'paid' || paidStub) {
    setField('status', 'paid');
    setField('failedMessage', '');
    const payId = paidStub?.id || rawPayments[0]?.id;
    if (payId && (entry.feeCents == null || entry.paymentId !== payId)) {
      try {
        const payRes = await paymongoCall(`/v1/payments/${encodeURIComponent(payId)}`);
        const pa = payRes?.data?.attributes;
        if (pa) {
          const amt = Number(pa.amount) || Number(entry.amountCents) || 0;
          const feeCents = pa.net_amount != null
            ? Math.max(0, amt - Number(pa.net_amount))
            : Math.max(0, Number(pa.fee) || 0);
          const netCents = pa.net_amount != null ? Number(pa.net_amount) : Math.max(0, amt - feeCents);
          setField('paymentId', payId);
          setField('feeCents', feeCents);
          setField('netCents', netCents);
          setField('paymentMethod', formatPaymentMethod(pa.source));
          setField('paidAt', parseIsoOrEpochMs(pa.paid_at || pa.created_at));
        }
      } catch (err) {
        console.warn('[pay-link] payment detail lookup failed for', payId, err.message);
      }
    }
  } else if (latestFailed) {
    setField('status', 'failed');
    setField('feeCents', null);
    setField('netCents', null);
    if (entry.lastCheckedPaymentId !== latestFailed.id) {
      try {
        const payRes = await paymongoCall(`/v1/payments/${encodeURIComponent(latestFailed.id)}`);
        const pa = payRes?.data?.attributes;
        if (pa) {
          setField('lastCheckedPaymentId', latestFailed.id);
          setField('failedMessage', cleanText(pa.failed_message || pa.failed_code || 'Payment failed', 200));
          setField('paymentMethod', formatPaymentMethod(pa.source));
        }
      } catch (err) {
        setField('failedMessage', 'Payment failed');
      }
    }
  } else {
    setField('status', 'unpaid');
    setField('failedMessage', '');
  }

  return changed;
}

/** Merge active links from PayMongo (/v1/payment_links) into our local store, then refresh live statuses + fees. */
async function syncAllLinks(refreshLive) {
  const all = readLinks();
  const byId = new Map(all.map((it) => [it.id, it]));
  let changed = false;

  if (refreshLive) {
    try {
      const remote = await paymongoCall('/v1/payment_links?limit=100');
      const remoteList = Array.isArray(remote?.data) ? remote.data : [];
      for (const rl of remoteList) {
        if (!rl || !rl.id) continue;
        if (!byId.has(rl.id)) {
          const fromRemarks = parseRemarksMeta(rl.remarks);
          const entry = {
            id: rl.id,
            referenceNumber: rl.reference_number || '',
            checkoutUrl: rl.url || '',
            amountCents: Number(rl.amount) || 0,
            item: cleanText(rl.description || '', 255),
            customer: fromRemarks.customer,
            staff: fromRemarks.staff,
            status: 'unpaid',
            archived: rl.status === 'archived',
            feeCents: null,
            netCents: null,
            paymentMethod: '',
            failedMessage: '',
            paidAt: null,
            createdAt: parseIsoOrEpochMs(rl.created_at),
            fromDashboard: true,
          };
          all.push(entry);
          byId.set(entry.id, entry);
          changed = true;
        }
      }
    } catch (err) {
      console.warn('[pay-link] list payment_links failed:', err.message);
    }

    // Refresh any link that isn't archived and either isn't paid yet or hasn't cached its fee yet
    const toCheck = all.filter((it) => {
      if (it.archived) return false;
      if (it.status === 'paid' && it.feeCents != null) return false;
      return true;
    });

    // Run in small batches of 6 so we stay fast and polite to PayMongo
    for (let i = 0; i < toCheck.length; i += 6) {
      const batch = toCheck.slice(i, i + 6);
      const results = await Promise.all(
        batch.map((entry) =>
          syncLinkDetail(entry).catch((err) => {
            console.warn('[pay-link] status check failed for', entry.id, err.message);
            return false;
          })
        )
      );
      if (results.some(Boolean)) changed = true;
    }

    if (changed) writeLinks(all);
  }

  all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return all;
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
      const all = await syncAllLinks(req.query.refresh !== '0');
      res.json({
        links: all.map(publicLinkView),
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
        feeCents: null,
        netCents: null,
        paymentMethod: '',
        failedMessage: '',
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
