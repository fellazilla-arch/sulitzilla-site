/**
 * Prices API for sulitzilla.com (DigitalOcean or local).
 * GET /api/prices → fetches Grist table, returns [{ code, price }, ...].
 * GET /api/inventory → available Pixel units [{ code, model, storage, color, condition, grade, availability, hasIssue, issueDescription, price (Issue units only), video? }, ...].
 * GET /api/issue-notes → confirmed Issue descriptions for in-stock units of any category [{ category, model, storage, color, description }, ...].
 * Grist data is cached server-side and refreshed daily at 6pm (Asia/Manila) on the server;
 * confirmed Issue descriptions (ISSUE_CONFIRMED) are re-read every 5 minutes.
 * Manual sync: POST /api/admin/sync?key=YOUR_GRIST_SYNC_SECRET (set in server/.env).
 *
 * Env vars: GRIST_API_KEY, GRIST_DOC_ID, GRIST_TABLE. Optional: GRIST_BASE (default grist.sulitzilla.com/api).
 * Local: copy server/.env.example to server/.env and run: cd server && npm install && npm start
 * Then open the site on http://localhost:5500; it will call http://localhost:5500/api/prices.
 */
const express = require('express');
const path = require('path');
const app = express();

// Load .env when present (e.g. local dev). override: true so values in server/.env
// win over empty or stale GRIST_* vars already set in the shell (dotenv default is false).
try {
  require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });
} catch (_) {}

const GRIST_BASE = (process.env.GRIST_BASE || 'https://grist.sulitzilla.com/api').trim();
const PORT = process.env.PORT || 5500;
const GRIST_SYNC_TIMEZONE = (process.env.GRIST_SYNC_TIMEZONE || 'Asia/Manila').trim();
const GRIST_SYNC_HOUR = Number(process.env.GRIST_SYNC_HOUR ?? 18);
const GRIST_SYNC_MINUTE = Number(process.env.GRIST_SYNC_MINUTE ?? 0);
const GRIST_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const gristCache = {
  records: null,
  fetchedAt: 0,
  refreshPromise: null,
};

function getZonedParts(date, timeZone) {
  const parts = {};
  new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .formatToParts(date)
    .forEach(function (part) {
      if (part.type !== 'literal') parts[part.type] = Number(part.value);
    });
  return parts;
}

function utcFromZonedParts(year, month, day, hour, minute, second, timeZone) {
  let utc = Date.UTC(year, month - 1, day, hour, minute, second || 0);
  for (let i = 0; i < 4; i++) {
    const zoned = getZonedParts(new Date(utc), timeZone);
    const asUtc = Date.UTC(
      zoned.year,
      zoned.month - 1,
      zoned.day,
      zoned.hour,
      zoned.minute,
      zoned.second
    );
    const wanted = Date.UTC(year, month - 1, day, hour, minute, second || 0);
    utc += wanted - asUtc;
  }
  return utc;
}

function msUntilNextScheduledSync() {
  const now = Date.now();
  const zoned = getZonedParts(new Date(now), GRIST_SYNC_TIMEZONE);
  let target = utcFromZonedParts(
    zoned.year,
    zoned.month,
    zoned.day,
    GRIST_SYNC_HOUR,
    GRIST_SYNC_MINUTE,
    0,
    GRIST_SYNC_TIMEZONE
  );
  if (target <= now) {
    const tomorrow = getZonedParts(new Date(now + 24 * 60 * 60 * 1000), GRIST_SYNC_TIMEZONE);
    target = utcFromZonedParts(
      tomorrow.year,
      tomorrow.month,
      tomorrow.day,
      GRIST_SYNC_HOUR,
      GRIST_SYNC_MINUTE,
      0,
      GRIST_SYNC_TIMEZONE
    );
  }
  return Math.max(0, target - now);
}

function formatNextSyncInTimeZone(timestamp) {
  return new Date(timestamp).toLocaleString('en-PH', {
    timeZone: GRIST_SYNC_TIMEZONE,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function isGristCacheFresh() {
  return (
    Array.isArray(gristCache.records) &&
    gristCache.fetchedAt > 0 &&
    Date.now() - gristCache.fetchedAt < GRIST_CACHE_MAX_AGE_MS
  );
}

function isAuthorizedSync(req) {
  const secret = envTrim('GRIST_SYNC_SECRET');
  if (!secret) {
    return req.query.refresh === '1';
  }
  const key = String(req.query.key || req.get('x-sync-key') || '').trim();
  return key === secret;
}

function isAuthorizedAdminSync(req) {
  const secret = envTrim('GRIST_SYNC_SECRET');
  const key = String(req.query.key || req.get('x-sync-key') || '').trim();
  if (secret) {
    return key === secret;
  }
  return req.query.refresh === '1';
}

function wantsForceSync(req) {
  return req.query.refresh === '1' && isAuthorizedSync(req);
}

async function refreshGristCache(force) {
  if (!force && isGristCacheFresh()) {
    return gristCache.records;
  }
  if (gristCache.refreshPromise) {
    return gristCache.refreshPromise;
  }

  gristCache.refreshPromise = fetchGristRecords()
    .then(function (records) {
      gristCache.records = records;
      gristCache.fetchedAt = Date.now();
      console.log('[Grist] prices and stock synced at', new Date(gristCache.fetchedAt).toISOString());
      return records;
    })
    .catch(function (err) {
      if (gristCache.records) {
        console.warn('[Grist] sync failed; serving previous cache', err.message);
        return gristCache.records;
      }
      throw err;
    })
    .finally(function () {
      gristCache.refreshPromise = null;
    });

  return gristCache.refreshPromise;
}

async function getGristRecords(force) {
  if (!force && isGristCacheFresh()) {
    return gristCache.records;
  }
  return refreshGristCache(force);
}

function scheduleDailyGristSync() {
  function queueNext() {
    const delay = msUntilNextScheduledSync();
    const nextAt = Date.now() + delay;
    console.log(
      '[Grist] next scheduled sync at',
      formatNextSyncInTimeZone(nextAt),
      '(' + GRIST_SYNC_TIMEZONE + ')'
    );
    setTimeout(function () {
      refreshGristCache(true).catch(function (err) {
        console.error('[Grist] scheduled sync failed', err.message);
      });
      queueNext();
    }, delay);
  }
  queueNext();
}

function envTrim(name) {
  const v = process.env[name];
  return v == null || v === '' ? '' : String(v).trim();
}

function mapRecord(fields) {
  const rawCode = fields.CODE ?? fields.Code ?? fields.code ?? '';
  const code = rawCode == null || rawCode === '' ? '' : String(rawCode).trim();
  let price = fields.PRICES ?? fields.Price ?? fields.price ?? null;
  if (price !== null && price !== undefined && price !== '') {
    const n = Number(price);
    if (!Number.isNaN(n) && n > 0) price = n;
    else price = null;
  }
  return { code, price };
}

const INVENTORY_ALLOWED_STATUSES = new Set([
  'LIVE',
  'ARRIVED',
  'AIR KANGO',
  'OTW KANGO',
  'AWAITING TRACKING',
]);

const INVENTORY_STATUS_LABELS = {
  LIVE: 'In Stock',
  ARRIVED: 'In Stock',
  'AIR KANGO': 'Arriving in 1–2 weeks',
  'OTW KANGO': 'Arriving in 2–3 weeks',
  'AWAITING TRACKING': 'Arriving in 3–4 weeks',
};

function cleanModelName(name) {
  let raw = name;
  if (Array.isArray(name)) {
    raw =
      name.find((x) => String(x).trim().length > 1 && !/^[A-Za-z]$/.test(String(x).trim())) ||
      name[name.length - 1] ||
      name[0];
  }
  const s = String(raw || '').trim();
  return s.replace(/^[A-Za-z],\s*/, '').replace(/^[A-Za-z],/, '');
}

const ISSUE_NOTES_MAX_AGE_MS = 5 * 60 * 1000;
const issueNotesCache = { byId: new Map(), fetchedAt: 0, inflight: null };

/** Confirmed customer-facing defect descriptions (Grist ISSUE_DESCRIPTION), refreshed every few minutes. */
async function getConfirmedIssueNotes() {
  if (Date.now() - issueNotesCache.fetchedAt < ISSUE_NOTES_MAX_AGE_MS) return issueNotesCache.byId;
  if (!issueNotesCache.inflight) {
    issueNotesCache.inflight = fetchGristRecords({ ISSUE_CONFIRMED: [true] })
      .then(function (records) {
        const byId = new Map();
        records.forEach(function (rec) {
          const description = String(rec.fields?.ISSUE_DESCRIPTION ?? '').trim();
          if (description) byId.set(rec.id, { fields: rec.fields, description });
        });
        issueNotesCache.byId = byId;
        issueNotesCache.fetchedAt = Date.now();
        return byId;
      })
      .finally(function () {
        issueNotesCache.inflight = null;
      });
  }
  try {
    return await issueNotesCache.inflight;
  } catch (err) {
    console.error('[Grist] issue notes fetch failed', err.message);
    return issueNotesCache.byId;
  }
}

function positivePrice(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function mapInventoryRecord(fields, id, issueNotes) {
  const category = String(fields.CATEGORY ?? '').trim().toUpperCase();
  if (category !== 'PHONES') return null;
  if (fields.DO_NOT_COUNT) return null;

  const notes = String(fields.NOTES ?? '').trim();
  // Hide active reservations. Matches "reserve" and "reserved"; not "REESERVED" (Grist typo when a hold is canceled).
  if (/reserve/i.test(notes)) return null;

  const statusRaw = String(fields.STATUS ?? '').trim().toUpperCase();
  if (!INVENTORY_ALLOWED_STATUSES.has(statusRaw)) return null;

  const model = cleanModelName(fields.MODEL_PRODUCT ?? fields.MODEL ?? '');
  if (!model || !/^Pixel/i.test(model)) return null;

  const grade = String(fields.GRADE ?? '').trim();
  const hasIssue = /issue/i.test(grade);

  const videoRaw = String(fields.VIDEO ?? '').trim();
  const video = /^https?:\/\//i.test(videoRaw) ? videoRaw : null;
  const issueNote = hasIssue && issueNotes && issueNotes.get(id);
  // Issue units carry their own price on the row; confirmed ones are re-read every few minutes.
  const issuePrice = hasIssue ? positivePrice(issueNote ? issueNote.fields.PRICES : fields.PRICES) : null;

  return {
    code: String(fields.CODE ?? '').trim(),
    model,
    storage: String(fields.STORAGE ?? '').trim(),
    color: String(fields.COLOR_FLAVOR ?? '').trim(),
    condition: String(fields.CONDITION ?? '').trim(),
    grade: grade || null,
    availability: INVENTORY_STATUS_LABELS[statusRaw],
    hasIssue,
    issueDescription: issueNote ? issueNote.description : null,
    price: issuePrice,
    video,
  };
}

/** Confirmed Issue descriptions for every in-stock unit (any category), for listings not fed by /api/inventory. */
function mapIssueNote(note) {
  const f = note.fields || {};
  if (!/issue/i.test(String(f.GRADE ?? ''))) return null;
  const statusRaw = String(f.STATUS ?? '').trim().toUpperCase();
  if (statusRaw !== 'LIVE' && statusRaw !== 'ARRIVED') return null;
  if (/reserve/i.test(String(f.NOTES ?? ''))) return null;
  return {
    category: String(f.CATEGORY ?? '').trim(),
    model: cleanModelName(f.MODEL_PRODUCT ?? f.MODEL ?? ''),
    storage: String(f.STORAGE ?? '').trim(),
    color: String(f.COLOR_FLAVOR ?? '').trim(),
    description: note.description,
  };
}

async function fetchGristRecords(filter) {
  const apiKey = envTrim('GRIST_API_KEY');
  const docId = envTrim('GRIST_DOC_ID');
  const tableId = envTrim('GRIST_TABLE') || envTrim('GRIST_TABLE_ID');

  if (!apiKey || !docId || !tableId) {
    const err = new Error('Missing Grist config');
    err.config = { need: ['GRIST_API_KEY', 'GRIST_DOC_ID', 'GRIST_TABLE'] };
    throw err;
  }

  let url = `${GRIST_BASE}/docs/${docId}/tables/${encodeURIComponent(tableId)}/records`;
  if (filter) url += '?filter=' + encodeURIComponent(JSON.stringify(filter));
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });

  if (!r.ok) {
    const text = await r.text();
    const err = new Error('Grist request failed');
    err.status = r.status;
    err.body = text.slice(0, 200);
    throw err;
  }

  const data = await r.json();
  return Array.isArray(data?.records) ? data.records : [];
}

function sendGristError(res, err, label) {
  console.error(`[Grist ${label}]`, err.message, err.cause || '');
  if (err.config) {
    return res.status(500).json({ error: err.message, ...err.config });
  }
  if (err.status) {
    return res.status(err.status).json({ error: err.message, body: err.body });
  }
  return res.status(500).json({
    error: err.message,
    cause: err.cause ? String(err.cause) : undefined,
  });
}

app.get('/api/sync-status', async (req, res) => {
  try {
    if (!isGristCacheFresh() && !gristCache.records) {
      await refreshGristCache(false);
    }
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    res.json({
      syncedAt: gristCache.fetchedAt || null,
      syncedAtLocal: gristCache.fetchedAt
        ? formatNextSyncInTimeZone(gristCache.fetchedAt)
        : null,
    });
  } catch (err) {
    sendGristError(res, err, '/api/sync-status');
  }
});

app.get('/api/prices', async (req, res) => {
  try {
    const force = wantsForceSync(req);
    const records = await getGristRecords(force);
    const list = records.map((rec) => mapRecord(rec.fields || {}));
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    res.json(list);
  } catch (err) {
    sendGristError(res, err, '/api/prices');
  }
});

app.get('/api/inventory', async (req, res) => {
  try {
    const force = wantsForceSync(req);
    const [records, issueNotes] = await Promise.all([getGristRecords(force), getConfirmedIssueNotes()]);
    const list = records
      .map((rec) => mapInventoryRecord(rec.fields || {}, rec.id, issueNotes))
      .filter(Boolean);
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    res.json(list);
  } catch (err) {
    sendGristError(res, err, '/api/inventory');
  }
});

app.get('/api/issue-notes', async (req, res) => {
  const issueNotes = await getConfirmedIssueNotes();
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store');
  res.json(Array.from(issueNotes.values()).map(mapIssueNote).filter(Boolean));
});

async function handleAdminSync(req, res) {
  if (!isAuthorizedAdminSync(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const records = await refreshGristCache(true);
    res.json({
      ok: true,
      syncedAt: gristCache.fetchedAt,
      syncedAtLocal: formatNextSyncInTimeZone(gristCache.fetchedAt),
      recordCount: records.length,
      nextScheduledSyncAt: Date.now() + msUntilNextScheduledSync(),
      nextScheduledSyncAtLocal: formatNextSyncInTimeZone(Date.now() + msUntilNextScheduledSync()),
    });
  } catch (err) {
    sendGristError(res, err, '/api/admin/sync');
  }
}

app.get('/api/admin/sync', handleAdminSync);
app.post('/api/admin/sync', handleAdminSync);

// Product thumbnails are small and rarely change — cache aggressively in the browser.
app.use(
  '/images',
  express.static(path.join(__dirname, '..', 'images'), {
    maxAge: '30d',
    etag: true
  })
);

// Label print widget (Grist custom widget + NIIMBOT Web Bluetooth / Serial).
function sendLabelStatic(req, res, next) {
  res.setHeader('Permissions-Policy', 'bluetooth=(self), serial=(self)');
  res.setHeader('Feature-Policy', 'bluetooth *; serial *');
  next();
}
const labelsStatic = express.static(path.join(__dirname, '..', 'labels'), {
  maxAge: '1h',
  etag: true,
  setHeaders: function (res) {
    res.setHeader('Permissions-Policy', 'bluetooth=(self), serial=(self)');
  },
});

app.use('/labels', sendLabelStatic, labelsStatic);

// Same app at /print (e.g. https://grist.sulitzilla.com/print/ via nginx).
// Do not use app.get('/print') — Express treats /print and /print/ as the same
// and would redirect /print/ → /print/ forever. Trailing-slash redirect is in nginx.
app.use('/print', sendLabelStatic, labelsStatic);

// Private Fazzio financing calculator (/fazzio/), shared by link only, plus the seller's payment tracker API.
app.use('/api/fazzio', require('./fazzio').createRouter());
app.use('/fazzio', function (req, res, next) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// Staff PayMongo payment link creator (/pay-link/), locked behind PAY_LINK_PASSCODE.
app.use('/api/pay-link', require('./pay-link').createRouter());
app.use('/pay-link', function (req, res, next) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// Staff installment tracker (/installments/), locked behind INSTALLMENTS_PASSWORD.
app.use('/api/installments', require('./installments').createRouter());
app.use('/installments', function (req, res, next) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// Staff Amazon cart list (/amazon/): the lab's low-stock Amazon products and how many to add to the cart.
app.use('/api/amazon-cart', require('./amazon-cart').createRouter());
app.use('/amazon', function (req, res, next) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// Installment prices now live on the main price list; old shared links still point here.
app.use('/installment', function (req, res) {
  res.redirect(301, '/');
});

// The static handler below serves the repo root; never expose server code or data.
app.use('/server', function (req, res) {
  res.status(404).end();
});

// Serve the static site (index.html, script.js, etc.) from the project root.
app.use(express.static(path.join(__dirname, '..'), { dotfiles: 'ignore' }));

app.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}`);
  console.log(`  Price list (live at sulitzilla.com): http://localhost:${PORT}/`);
  console.log(`  New site (WIP, local dev):          http://localhost:${PORT}/site/`);
  console.log(`  Label print:                        http://localhost:${PORT}/print/`);
  console.log(`  Label print (alias):                http://localhost:${PORT}/labels/`);
  console.log(`  Fazzio financing (private):         http://localhost:${PORT}/fazzio/`);
  console.log(`  Fazzio payment tracker (admin):     http://localhost:${PORT}/fazzio/admin/`);
  console.log(`  Grist auto-sync:                    daily at ${GRIST_SYNC_HOUR}:${String(GRIST_SYNC_MINUTE).padStart(2, '0')} ${GRIST_SYNC_TIMEZONE}`);
  if (envTrim('GRIST_SYNC_SECRET')) {
    console.log('  Manual sync:                        GET/POST /api/admin/sync?key=…');
  } else {
    console.warn('  GRIST_SYNC_SECRET not set — manual sync via ?refresh=1 is open (set secret before deploy)');
  }

  refreshGristCache(true).catch(function (err) {
    console.error('[Grist] initial sync failed', err.message);
  });
  scheduleDailyGristSync();
});
