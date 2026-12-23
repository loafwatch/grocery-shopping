// Ocado Basket add-on server.
//
// Wraps open-supermarkets' Ocado provider with:
//   - automatic re-login (headless browser, emailed code via HA IMAP or a phone reply)
//   - a queue for basket changes made while logged out, replayed after login
//   - saving refreshed cookies, so use keeps the session alive
//   - a fix for product image links
//   - a status page (HA sidebar), a status sensor and notifications
//
// Traffic to Ocado is deliberately light: it only talks to Ocado when the API
// is used, before replaying queued changes, and on a few scheduled checks a week.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { ChangeQueue } from './lib/queue.mjs';
import { mergeSetCookies, cookieHeader, expiryRange } from './lib/cookies.mjs';
import { resolveImage } from './lib/image.mjs';
import { extractCode, looksLikeOcado, cleanTypedCode } from './lib/code.mjs';
import { loginToOcado, LoginError } from './lib/login.mjs';
import * as ha from './lib/ha.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

const OPTIONS_FILE = process.env.OPTIONS_FILE || '/data/options.json';
const DATA_DIR = process.env.DATA_DIR || '/data';
const UPSTREAM = process.env.UPSTREAM_DIST || '/app/dist';
const SESSION_FILE = path.join(DATA_DIR, '.ocado', 'session.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const QUEUE_FILE = path.join(DATA_DIR, 'queue.json');
const API_PORT = Number(process.env.API_PORT || 7876);
const UI_PORT = Number(process.env.UI_PORT || 8099);
const SCREENSHOT_FILE = path.join(DATA_DIR, 'last-login-failure.png');
const SENSOR = 'sensor.ocado_basket_login';
// A guest trolley works without a login, so a basket call can't tell that the
// session has gone. Before a basket call, confirm the login if it hasn't been
// confirmed for this long.
const CONFIRM_EVERY = 6 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;
// Ocado's code is valid for 30 minutes; stop waiting a little before that.
const CODE_WAIT_MS = 25 * 60 * 1000;

const log = (...a) => console.log('[ocado_basket]', ...a);

// ------------------------------------------------------------- options --

const options = JSON.parse(fs.readFileSync(OPTIONS_FILE, 'utf-8'));
const API_TOKEN = String(options.api_token || '');
const EMAIL = String(options.ocado_email || '').trim();
const PASSWORD = String(options.ocado_password || '');
const NOTIFY = String(options.notify_service || '').trim();
const CHECKS_PER_WEEK = Math.max(0, Math.min(14, Number(options.checks_per_week ?? 2)));
const hasCredentials = () => Boolean(EMAIL && PASSWORD);

// --------------------------------------------------------- saved state --

const saved = (() => {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); } catch { return {}; }
})();
function persist() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(saved, null, 2), { mode: 0o600 });
}

const queue = new ChangeQueue(QUEUE_FILE);
const names = new Map(Object.entries(saved.names || {}));

function remember(products) {
  for (const p of products || []) if (p?.product_uid && p?.name) names.set(p.product_uid, p.name);
  if (names.size > 2000) for (const k of [...names.keys()].slice(0, names.size - 2000)) names.delete(k);
  saved.names = Object.fromEntries(names);
}

// ------------------------------------------------- upstream + patches --

const { OcadoProvider } = require(path.join(UPSTREAM, 'providers', 'ocado.js'));

// Image links: Ocado now sends an object, upstream printed "[object Object]".
const upstreamMap = OcadoProvider.prototype.mapEntity;
OcadoProvider.prototype.mapEntity = function (e) {
  const p = upstreamMap.call(this, e);
  p.image_url = resolveImage(e?.image);
  return p;
};

// A logged-out trolley request can come back as a web page; treat that as a lost session.
const upstreamRawCart = OcadoProvider.prototype.rawCart;
OcadoProvider.prototype.rawCart = async function () {
  const data = await upstreamRawCart.call(this);
  if (!data || typeof data !== 'object') throw sessionError('Ocado returned a web page for the trolley (logged out)');
  return data;
};

function sessionError(message) {
  return Object.assign(new Error(message), { isSession: true });
}

function isAuthError(err) {
  if (err?.isSession) return true;
  const status = err?.response?.status;
  if (status === 401 || status === 403) return true;
  return /CSRF|AWS WAF|expired session|logged out|HTTP 40[13]/i.test(String(err?.message || ''));
}

function readSession() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8')); } catch { return null; }
}

let provider = null;
function loadProvider() {
  provider = new OcadoProvider();
  // Save the refreshed cookies Ocado sends back (upstream drops them).
  const keep = (res) => {
    const set = res?.headers?.['set-cookie'];
    if (!set) return;
    const session = readSession();
    if (!session?.cookies) return;
    const { cookies, changed } = mergeSetCookies(session.cookies, set);
    if (!changed) return;
    OcadoProvider.saveSession(cookies);
    provider.client.defaults.headers.common.Cookie = cookieHeader(cookies);
  };
  provider.client.interceptors.response.use(
    (res) => { keep(res); return res; },
    (err) => { keep(err?.response); return Promise.reject(err); },
  );
  return provider;
}

// ------------------------------------------------------- login state --

// logged_in | logged_out | logging_in | waiting_for_code | needs_you
let state = 'logged_out';
let message = '';
const LABELS = {
  logged_in: 'Logged in',
  logged_out: 'Logged out',
  logging_in: 'Logging in',
  waiting_for_code: 'Waiting for code',
  needs_you: 'Needs you',
};

// Progress for the sidebar page: the login steps and a short activity list.
const STEPS = [
  ['open', "Open Ocado's login page"],
  ['credentials', 'Enter email and password'],
  ['waiting_code', 'Wait for the emailed code'],
  ['checking_code', 'Check the code'],
  ['saving', 'Save the session'],
];
let progress = null; // { step, started, codeDeadline }
const activity = [];
let listening = false;

function note(text) {
  activity.unshift({ at: new Date().toISOString(), text });
  activity.length = Math.min(activity.length, 15);
}

function setLoginState(next, msg = '') {
  state = next;
  message = msg;
  log(`Login state: ${LABELS[next]}${msg ? ` (${msg})` : ''}`);
  note(`${LABELS[next]}${msg ? `: ${msg}` : ''}`);
  publishSensor();
}

function sessionInfo() {
  const s = readSession();
  const range = s?.cookies ? expiryRange(s.cookies) : null;
  return {
    started: s?.savedAt || null,
    cookies_expire_first: range?.earliest?.toISOString() || null,
    cookies_expire_last: range?.latest?.toISOString() || null,
  };
}

function status() {
  return {
    state,
    label: LABELS[state],
    message,
    credentials_set: hasCredentials(),
    notify_service: NOTIFY || null,
    queued_changes: queue.list(),
    last_login: saved.lastLoginAt || null,
    last_check: saved.lastCheckAt || null,
    last_session_hours: saved.lastSessionHours ?? null,
    auto_login_paused_until: saved.autoBlockedUntil && saved.autoBlockedUntil > Date.now()
      ? new Date(saved.autoBlockedUntil).toISOString() : null,
    checks_per_week: CHECKS_PER_WEEK,
    listening_for_codes: listening,
    progress: progress && {
      steps: STEPS.map(([id, label]) => ({ id, label })),
      step: progress.step,
      started: progress.started,
      code_deadline: progress.codeDeadline || null,
    },
    activity,
    last_failure: saved.lastFailure || null,
    failure_screenshot: fs.existsSync(SCREENSHOT_FILE),
    session: sessionInfo(),
  };
}

function publishSensor() {
  const s = status();
  ha.setState(SENSOR, s.label, {
    friendly_name: 'Ocado login',
    icon: state === 'logged_in' ? 'mdi:cart-check' : state === 'needs_you' ? 'mdi:cart-remove' : 'mdi:cart-outline',
    message: s.message || null,
    queued_changes: queue.length,
    last_login: s.last_login,
    last_check: s.last_check,
    last_session_hours: s.last_session_hours,
    cookies_expire_first: s.session.cookies_expire_first,
  });
}

function markSessionLost(reason) {
  if (state === 'logging_in' || state === 'waiting_for_code') return;
  if (state === 'logged_in') {
    const started = Date.parse(readSession()?.savedAt || saved.lastLoginAt || '');
    if (Number.isFinite(started)) {
      saved.lastSessionHours = Math.round((Date.now() - started) / 3600000);
      log(`The Ocado session ended after about ${saved.lastSessionHours} hours`);
    }
    persist();
  }
  setLoginState('logged_out', reason);
  maybeAutoLogin();
}

async function maybeAutoLogin() {
  if (!hasCredentials()) {
    setLoginState('needs_you', 'Add your Ocado email and password on the Configuration tab, or import cookies.');
    return;
  }
  if (saved.autoBlockedUntil && Date.now() < saved.autoBlockedUntil) {
    setLoginState('needs_you', 'The last automatic login failed. Press "Log in to Ocado now" to try again.');
    return;
  }
  startLogin('auto').catch(() => {});
}

// Codes that arrive (email, phone reply, add-on page) while a login waits.
let codeWaiters = [];
let codeBuffer = [];
let loginActive = false;
let loginStartedAt = 0;

function submitCode(code, source) {
  if (!loginActive) return false;
  log(`Login code received from ${source}`);
  note(`Code received from ${source}`);
  const waiter = codeWaiters.shift();
  if (waiter) waiter(code); else codeBuffer.push(code);
  return true;
}

function waitForCode(deadline) {
  if (codeBuffer.length) return Promise.resolve(codeBuffer.shift());
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      codeWaiters = codeWaiters.filter((w) => w !== done);
      resolve(null);
    }, Math.max(0, deadline - Date.now()));
    const done = (code) => { clearTimeout(timer); resolve(code); };
    codeWaiters.push(done);
  });
}

let loginPromise = null;
function startLogin(trigger) {
  if (loginPromise) return loginPromise;
  if (!hasCredentials()) {
    setLoginState('needs_you', 'Add your Ocado email and password on the Configuration tab first.');
    return Promise.resolve(false);
  }
  loginPromise = (async () => {
    loginActive = true;
    loginStartedAt = Date.now();
    codeBuffer = [];
    progress = { step: 'open', started: new Date().toISOString() };
    setLoginState('logging_in', trigger === 'manual' ? 'Started by hand' : readSession() ? 'Session expired' : 'No session yet');
    try {
      const cookies = await loginToOcado({
        email: EMAIL,
        password: PASSWORD,
        screenshotPath: SCREENSHOT_FILE,
        codeTimeoutMs: CODE_WAIT_MS,
        onStep: (s) => { if (progress) progress.step = s; },
        waitForCode,
        onWaitingForCode: () => {
          progress.step = 'waiting_code';
          progress.codeDeadline = new Date(Date.now() + CODE_WAIT_MS).toISOString();
          setLoginState('waiting_for_code', 'Ocado emailed a login code');
          ha.notify(NOTIFY, {
            title: 'Ocado login code needed',
            message: 'Ocado has emailed a login code. It will be picked up from the email automatically, or reply here with the code.',
            tag: 'ocado_login',
            askForCode: true,
          });
        },
        onCodeRejected: () => {
          progress.step = 'waiting_code';
          setLoginState('waiting_for_code', "That code didn't work. Send the newest code.");
          ha.notify(NOTIFY, {
            title: "Ocado didn't accept that code",
            message: 'Reply with the newest code from the Ocado email.',
            tag: 'ocado_login',
            askForCode: true,
          });
        },
      });
      OcadoProvider.saveSession(cookies);
      loadProvider();
      saved.lastLoginAt = new Date().toISOString();
      saved.lastOkAt = Date.now();
      saved.autoBlockedUntil = 0;
      saved.lastFailure = null;
      fs.rmSync(SCREENSHOT_FILE, { force: true });
      persist();
      setLoginState('logged_in', 'Logged in automatically');
      const range = expiryRange(cookies);
      if (range) log(`New session cookies expire between ${range.earliest.toISOString()} and ${range.latest.toISOString()}`);
      await ha.clearNotification(NOTIFY, 'ocado_login');
      replayQueue().catch((err) => log('Replay failed:', err.message));
      return true;
    } catch (err) {
      const kind = err instanceof LoginError ? err.kind : 'failed';
      const why = {
        bot_check: 'Ocado showed a bot check, so the add-on stopped. Please log in yourself.',
        bad_password: 'Ocado did not accept the email or password on the Configuration tab.',
        no_code: 'No login code arrived within 25 minutes.',
        page_changed: "Ocado's login page has changed and the add-on couldn't follow it.",
        failed: 'The automatic login did not work.',
      }[kind];
      log(`Login failed (${kind}): ${err.message}`);
      saved.autoBlockedUntil = Date.now() + DAY;
      saved.lastFailure = { at: new Date().toISOString(), kind, detail: err.message };
      persist();
      setLoginState('needs_you', why);
      await ha.clearNotification(NOTIFY, 'ocado_login');
      await ha.notify(NOTIFY, {
        title: 'Ocado needs you to log in',
        message: `${why} Open the Ocado page in the Home Assistant sidebar and press "Log in to Ocado now", or use the cookie import in the add-on's Documentation tab. Automatic logins are paused for 24 hours. ${queue.length ? `${queue.length} basket change(s) are waiting.` : ''}`.trim(),
        tag: 'ocado_needs_you',
      });
      return false;
    } finally {
      loginActive = false;
      progress = null;
      codeWaiters.forEach((w) => w(null));
      codeWaiters = [];
      loginPromise = null;
    }
  })();
  return loginPromise;
}

/** One light request that only works when logged in. */
async function checkSession() {
  if (!readSession()) return false;
  saved.lastCheckAt = new Date().toISOString();
  persist();
  try {
    // Logged out, Ocado redirects this page to its login page.
    await provider.getFavourites({ limit: 1 });
    saved.lastOkAt = Date.now();
    persist();
    return true;
  } catch (err) {
    if (isAuthError(err)) return false;
    throw err;
  }
}

// ---------------------------------------------------- queued changes --

const trolleyAdapter = {
  async readTrolley() {
    const cart = await provider.rawCart();
    const map = new Map();
    for (const i of OcadoProvider.cartItems(cart)) if (i?.productId) map.set(i.productId, i.quantity || 0);
    return map;
  },
  applyDelta: (id, delta) => provider.applyQuantity(id, delta),
  isAuthError,
};

let replaying = null;
function replayQueue() {
  if (replaying || queue.length === 0 || state !== 'logged_in') return replaying || Promise.resolve();
  replaying = (async () => {
    try {
      if (!(await checkSession())) { markSessionLost('Session expired'); return; }
      log(`Sending ${queue.length} queued basket change(s) to Ocado`);
      const { sent, problems } = await queue.replay(trolleyAdapter);
      log(`Sent ${sent.length}, problems ${problems.length}`);
      note(`Sent ${sent.length} queued basket change(s)${problems.length ? `, ${problems.length} didn't go through` : ''}`);
      if (problems.length) {
        const lines = problems.map(({ item, reason }) => `- ${item.name || item.productId}: ${reason}`);
        await ha.notify(NOTIFY, {
          title: `Ocado: ${problems.length} basket change(s) didn't go through`,
          message: lines.join('\n'),
          tag: 'ocado_queue_problems',
        });
      }
    } catch (err) {
      if (isAuthError(err)) markSessionLost('Session expired while sending queued changes');
      else log('Sending queued changes failed:', err.message);
    } finally {
      replaying = null;
      publishSensor();
    }
  })();
  return replaying;
}

// ---------------------------------------------------------------- API --

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.statusCode = status; this.extra = extra; }
}

function sendJson(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data, null, 2));
}

function positiveInt(v, name, dflt) {
  if (v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, `${name} must be a positive integer`);
  return n;
}

function needId(url) {
  const id = url.searchParams.get('id') || url.searchParams.get('q');
  if (!id) throw new HttpError(400, 'Missing query parameter: id');
  return id;
}

/** Confirm the login before a basket call if it hasn't been confirmed lately. */
async function confirmLogin() {
  if (Date.now() - (saved.lastOkAt || 0) < CONFIRM_EVERY) return;
  if (!(await checkSession())) throw sessionError('Ocado session expired (login check failed)');
}

/** Run an Ocado read; on a lost session start a login and answer 503. */
async function liveRead(fn) {
  if (state !== 'logged_in' || !readSession()) {
    if (state === 'logged_out') maybeAutoLogin();
    throw new HttpError(503, 'Ocado login needed', { login: status().label });
  }
  try {
    return await fn();
  } catch (err) {
    if (isAuthError(err)) {
      markSessionLost('Session expired');
      throw new HttpError(503, 'Ocado login needed', { login: status().label });
    }
    throw err;
  }
}

function cachedBasket(extra = {}) {
  const base = saved.basket || { items: [], total_quantity: 0, total_cost: null, at: null };
  const trolley = new Map(base.items.map((i) => [i.product_uid, i.quantity]));
  const projected = ChangeQueue.project(trolley, queue.items);
  return {
    ...base,
    stale: true,
    as_of: base.at,
    queued_changes: queue.list(),
    expected_after_queue: Object.fromEntries(
      [...projected].filter(([, q]) => q > 0).map(([id, q]) => [id, { quantity: q, name: names.get(id) || null }]),
    ),
    ...extra,
  };
}

async function basketChange(op, productId, qty) {
  const name = names.get(productId);
  const enqueue = (why) => {
    queue.add({ op, productId, qty, name });
    publishSensor();
    return { status: 202, body: { ok: true, queued: true, reason: why, queued_changes: queue.length, product_id: productId } };
  };
  if (state !== 'logged_in' || !readSession()) {
    const r = enqueue('Ocado login needed; the change will be sent after the next login');
    if (state === 'logged_out') maybeAutoLogin();
    return r;
  }
  if (queue.length > 0) {
    const r = enqueue('Earlier changes are still waiting; this one will follow them');
    replayQueue();
    return r;
  }
  try {
    await confirmLogin();
    if (op === 'add') await provider.addToBasket(productId, qty);
    else if (op === 'update') await provider.updateBasketItem(productId, qty);
    else await provider.removeFromBasket(productId);
    return { status: 200, body: { ok: true, provider: 'ocado', product_id: productId, ...(op === 'remove' ? {} : { quantity: qty }) } };
  } catch (err) {
    if (!isAuthError(err)) throw err;
    const r = enqueue('Ocado session expired; the change will be sent after the next login');
    markSessionLost('Session expired');
    return r;
  }
}

async function handleApi(req, res) {
  if (req.headers.authorization !== `Bearer ${API_TOKEN}`) return sendJson(res, 401, { error: 'Unauthorized' });
  const url = new URL(req.url || '/', 'http://localhost');
  const p = url.pathname;

  if (p === '/' || p === '/health') {
    return sendJson(res, 200, {
      ok: true,
      provider: 'ocado',
      login: LABELS[state],
      queued_changes: queue.length,
      endpoints: ['/search?q=', '/add?id=&qty=', '/remove?id=', '/update?id=&qty=', '/basket', '/favourites', '/fav-search?q=', '/status', '/login', '/code?code='],
    });
  }
  if (p === '/status') return sendJson(res, 200, status());
  if (p === '/login') {
    if (req.method !== 'POST' && req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
    saved.autoBlockedUntil = 0;
    persist();
    startLogin('manual').catch(() => {});
    return sendJson(res, 202, { ok: true, login: LABELS[state] });
  }
  if (p === '/code') {
    const code = cleanTypedCode(url.searchParams.get('code'));
    if (!code) throw new HttpError(400, 'Missing or invalid code');
    return sendJson(res, 200, { ok: submitCode(code, 'API') });
  }
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });

  if (p === '/search') {
    const q = url.searchParams.get('q');
    if (!q) throw new HttpError(400, 'Missing query parameter: q');
    const limit = positiveInt(url.searchParams.get('limit'), 'limit', 24);
    const products = await liveRead(() => provider.search(q, { limit }));
    remember(products); persist();
    return sendJson(res, 200, { products });
  }
  if (p === '/favourites' || p === '/favorites') {
    const limit = positiveInt(url.searchParams.get('limit'), 'limit', 50);
    const products = await liveRead(() => provider.getFavourites({ limit }));
    remember(products); persist();
    return sendJson(res, 200, { products });
  }
  if (p === '/fav-search' || p === '/favorite-search') {
    const q = url.searchParams.get('q');
    if (!q) throw new HttpError(400, 'Missing query parameter: q');
    const limit = positiveInt(url.searchParams.get('limit'), 'limit', 24);
    const products = await liveRead(() => provider.searchFavourites(q, { limit }));
    remember(products); persist();
    return sendJson(res, 200, { products });
  }
  if (p === '/basket') {
    if (state !== 'logged_in' || queue.length > 0) {
      if (state === 'logged_out') maybeAutoLogin();
      else if (state === 'logged_in') replayQueue();
      return sendJson(res, 200, cachedBasket({ login: LABELS[state] }));
    }
    try {
      await confirmLogin();
      const basket = await provider.getBasket();
      for (const i of basket.items) if (i.name && i.name !== i.product_uid) names.set(i.product_uid, i.name);
      saved.basket = { ...basket, at: new Date().toISOString() };
      persist();
      return sendJson(res, 200, basket);
    } catch (err) {
      if (!isAuthError(err)) throw err;
      markSessionLost('Session expired');
      return sendJson(res, 200, cachedBasket({ login: LABELS[state] }));
    }
  }
  if (p === '/add' || p === '/update' || p === '/remove') {
    const id = needId(url);
    const qty = p === '/remove' ? 0 : positiveInt(url.searchParams.get('qty'), 'qty', 1);
    const r = await basketChange(p.slice(1), id, qty);
    return sendJson(res, r.status, r.body);
  }
  return sendJson(res, 404, { error: 'Not found' });
}

// ----------------------------------------------------- add-on page UI --

const PAGE = fs.readFileSync(path.join(here, 'ui.html'), 'utf-8');

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => resolve(body));
  });
}

async function handleUi(req, res) {
  const addr = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (addr !== '172.30.32.2' && addr !== '127.0.0.1') { res.writeHead(403); return res.end(); }
  const p = new URL(req.url || '/', 'http://localhost').pathname;
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(PAGE);
  }
  if (req.method === 'GET' && p === '/api/status') return sendJson(res, 200, status());
  if (req.method === 'GET' && p === '/api/screenshot') {
    if (!fs.existsSync(SCREENSHOT_FILE)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(SCREENSHOT_FILE));
  }
  if (req.method === 'POST' && p === '/api/login') {
    saved.autoBlockedUntil = 0;
    persist();
    startLogin('manual').catch(() => {});
    return sendJson(res, 202, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/code') {
    let code = null;
    try { code = cleanTypedCode(JSON.parse(await readBody(req)).code); } catch { /* bad body */ }
    if (!code) return sendJson(res, 400, { error: 'Type the code from the Ocado email.' });
    return sendJson(res, 200, { ok: submitCode(code, 'add-on page') });
  }
  if (req.method === 'POST' && p === '/api/check') {
    if (state === 'logging_in' || state === 'waiting_for_code') {
      return sendJson(res, 200, { ...status(), check_result: 'busy' });
    }
    const ok = await checkSession().catch(() => null);
    if (ok === false) { note('Checked the session: it had expired'); markSessionLost('Session expired'); }
    else if (ok === true) {
      note('Checked the session: still logged in');
      if (state !== 'logged_in') setLoginState('logged_in', 'Session checked');
    } else note("Checked the session: couldn't reach Ocado");
    const result = ok === true ? 'ok' : ok === false ? 'expired' : 'unreachable';
    return sendJson(res, 200, { ...status(), check_result: result });
  }
  res.writeHead(404); res.end();
}

// ------------------------------------------------------------- start --

function serve(port, handler) {
  http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (code === 500) log('Request failed:', err?.message);
      sendJson(res, code, { error: err?.message || 'Internal server error', ...(err?.extra || {}) });
    });
  }).listen(port, '0.0.0.0', () => log(`Listening on port ${port}`));
}

function scheduleChecks() {
  if (CHECKS_PER_WEEK === 0) { log('Scheduled session checks are off'); return; }
  const every = (7 * DAY) / CHECKS_PER_WEEK;
  log(`Checking the Ocado session ${CHECKS_PER_WEEK} time(s) a week`);
  setInterval(async () => {
    if (queue.length && state === 'logged_in') replayQueue(); // retry after a network hiccup
    const last = Date.parse(saved.lastCheckAt || saved.lastLoginAt || 0) || 0;
    if (state !== 'logged_in' || Date.now() - last < every) return;
    try {
      if (await checkSession()) { log('Scheduled check: still logged in'); publishSensor(); }
      else markSessionLost('Session expired (scheduled check)');
    } catch (err) {
      log('Scheduled check could not reach Ocado:', err.message);
    }
  }, 3600 * 1000);
}

/** A shape-only preview for the log: letters kept, digits masked, so no code is written down. */
function preview(text) {
  return String(text || '').replace(/\s+/g, ' ').slice(0, 400).replace(/\d/g, '#');
}

async function handleOcadoEmail(d) {
  let code = extractCode(d);
  if (code) return submitCode(code, 'email');
  const len = String(d.text || '').length;
  log(`Ocado email: no code in the event text (${len} characters). Preview: ${preview(d.text)}`);
  // The event carries a cut-down copy; fetch the whole email through Home Assistant.
  note('An Ocado email arrived; fetching the full email to find the code');
  const full = await ha.fetchEmail(d.entry_id, d.uid);
  if (full) {
    code = extractCode({ subject: full.subject ?? d.subject, text: full.text ?? '' });
    if (code) return submitCode(code, 'email');
    log(`Ocado email: no code in the full email either (${String(full.text || '').length} characters). Preview: ${preview(full.text)}`);
  }
  if (!loginActive) return;
  note("An Ocado email arrived, but the code couldn't be read from it. Type it in instead. (The add-on log has a preview with digits hidden.)");
}

function onHaEvent(event) {
  if (event.event_type === 'imap_content') {
    if (!loginActive) return;
    const d = event.data || {};
    const sent = Date.parse(d.date || '');
    if (Number.isFinite(sent) && sent < loginStartedAt - 2 * 60 * 1000) { note('An older email arrived; ignored'); return; }
    if (!looksLikeOcado(d)) { note('An email arrived, but not from Ocado'); return; }
    handleOcadoEmail(d).catch((err) => log('Reading the code email failed:', err.message));
  } else if (event.event_type === 'mobile_app_notification_action') {
    const d = event.data || {};
    if (d.action !== 'OCADO_LOGIN_CODE') return;
    const code = cleanTypedCode(d.reply_text);
    if (code) submitCode(code, 'phone');
  }
}

loadProvider();
const session = readSession();
if (session?.cookies?.length) {
  if (session.savedAt && session.savedAt !== saved.sessionSeenAt) {
    // A new session (fresh cookie import): forget any earlier login failure.
    saved.sessionSeenAt = session.savedAt;
    saved.lastLoginAt = session.savedAt;
    saved.autoBlockedUntil = 0;
    saved.lastOkAt = 0;
    persist();
  }
  const range = expiryRange(session.cookies);
  if (range) log(`Saved session cookies expire between ${range.earliest.toISOString()} and ${range.latest.toISOString()}`);
  setLoginState('logged_in', 'Using the saved session');
  if (queue.length) replayQueue();
} else {
  log('No Ocado session saved yet');
  maybeAutoLogin();
}

serve(API_PORT, handleApi);
serve(UI_PORT, handleUi);
ha.subscribeEvents(['imap_content', 'mobile_app_notification_action'], onHaEvent, (ok) => { listening = ok; });
scheduleChecks();
setInterval(publishSensor, 10 * 60 * 1000);
publishSensor();
