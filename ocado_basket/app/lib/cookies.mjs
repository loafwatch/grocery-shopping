// Keep the saved Ocado session up to date with the cookies Ocado sends back.
//
// Upstream sends the saved cookies on every request but never stores the
// refreshed ones from Set-Cookie, so a session can't be extended by use.

/** Parse one Set-Cookie header into a Playwright-style cookie object. */
export function parseSetCookie(header, now = Date.now()) {
  const [pair, ...attrs] = String(header).split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const cookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: '.ocado.com',
    path: '/',
    expires: -1,
    httpOnly: false,
    secure: false,
    sameSite: 'Lax',
  };
  let maxAge = null;
  for (const raw of attrs) {
    const i = raw.indexOf('=');
    const key = (i < 0 ? raw : raw.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? '' : raw.slice(i + 1).trim();
    if (key === 'domain' && val) cookie.domain = val.startsWith('.') ? val : `.${val}`;
    else if (key === 'path' && val) cookie.path = val;
    else if (key === 'expires') {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) cookie.expires = Math.floor(t / 1000);
    } else if (key === 'max-age') maxAge = Number(val);
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'samesite' && val) cookie.sameSite = val[0].toUpperCase() + val.slice(1).toLowerCase();
  }
  if (maxAge !== null && Number.isFinite(maxAge)) cookie.expires = Math.floor(now / 1000) + maxAge;
  return cookie;
}

const sameCookie = (a, b) =>
  a.name === b.name && (a.path || '/') === (b.path || '/') &&
  String(a.domain || '').replace(/^\./, '') === String(b.domain || '').replace(/^\./, '');

/** Merge Set-Cookie headers into a cookie list. Returns { cookies, changed }. */
export function mergeSetCookies(cookies, setCookieHeaders, now = Date.now()) {
  const out = cookies.map((c) => ({ ...c }));
  let changed = false;
  const nowSec = Math.floor(now / 1000);
  for (const h of [].concat(setCookieHeaders || [])) {
    const c = parseSetCookie(h, now);
    if (!c) continue;
    const i = out.findIndex((o) => sameCookie(o, c));
    const deleted = c.expires !== -1 && c.expires <= nowSec;
    if (deleted) {
      if (i >= 0) { out.splice(i, 1); changed = true; }
    } else if (i >= 0) {
      if (out[i].value !== c.value || out[i].expires !== c.expires) { out[i] = { ...out[i], ...c }; changed = true; }
    } else {
      out.push(c);
      changed = true;
    }
  }
  return { cookies: out, changed };
}

export function cookieHeader(cookies) {
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

/** Earliest and latest expiry of the cookies that have one (session cookies are skipped). */
export function expiryRange(cookies) {
  const times = cookies.map((c) => Number(c.expires)).filter((t) => Number.isFinite(t) && t > 0);
  if (times.length === 0) return null;
  return { earliest: new Date(Math.min(...times) * 1000), latest: new Date(Math.max(...times) * 1000) };
}
