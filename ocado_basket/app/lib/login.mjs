// Log in to ocado.com in a headless Chromium, the way a person would on the
// login page: email, password, then the emailed one-time code.
//
// Hard rule: if Ocado shows a captcha or a bot check, stop and report it. No
// solving, no stealth tricks, no disguising the browser.

import { chromium } from 'playwright';
import { log as defaultLog } from './log.mjs';

// Only overridden by the local test harness.
const BASE_URL = process.env.OCADO_LOGIN_TEST_URL || 'https://www.ocado.com';
// Ocado's login now lives on sso.ocado.com (inside shadow DOM, which
// Playwright's CSS selectors pierce). The older selectors are kept as fallbacks.
const EMAIL = 'input[name="usernamelogin"], input[type="email"], input[name="email"], #username';
const PASSWORD = 'input[name="passwordlogin"], input[type="password"], input[name="password"], #password';
const SUBMIT = 'button[id^="login-submit-button"], [data-synthetics="login-submit-button"]';
const OTP = [
  '[data-synthetics="username-input"]', 'input[name="otpVerify"]', 'input[autocomplete="one-time-code"]',
  'input[name*="otp" i]', 'input[name*="verif" i]', 'input[name*="code" i]', 'input[id*="otp" i]', 'input[id*="code" i]',
].join(', ');
// Upstream notes the old OTP submit button really is called password-reset-button.
const OTP_SUBMIT = [
  '[data-synthetics="password-reset-button"]', 'button[id*="verify" i]', 'button[id*="submit" i]',
  'button:has-text("Verify")', 'button:has-text("Continue")', 'button:has-text("Submit")', 'button:has-text("Log in")',
].join(', ');
// Only a challenge the user would have to solve counts. Ocado's login page
// always carries Google's invisible reCAPTCHA (a badge plus a hidden "anchor"
// frame); that alone is not a challenge. The image puzzle appears in a "bframe".
const CHALLENGE = [
  'iframe[src*="recaptcha/enterprise/bframe"]', 'iframe[src*="recaptcha/api2/bframe"]',
  'iframe[src*="hcaptcha" i]', 'awswaf-captcha', '#captcha-container', '#challenge-container',
  'iframe[src*="captcha-delivery" i]',
].join(', ');
const LOGIN_ERROR = /incorrect|not recognised|don't recognise|do not recognise|doesn't match|try again|invalid/i;

export class LoginError extends Error {
  /** kind: bot_check | bad_password | no_code | page_changed | failed */
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The first visible element matching any of the selectors. */
const shown = (page, selector) => page.locator(selector).filter({ visible: true }).first();

async function visible(page, selector) {
  return (await page.locator(selector).filter({ visible: true }).count().catch(() => 0)) > 0;
}

async function press(page, selector) {
  await shown(page, selector).click({ timeout: 5000 }).catch(() => page.keyboard.press('Enter'));
}

async function isChallenged(page, response) {
  const status = response?.status?.();
  if (status === 405 || status === 429) return `HTTP ${status}`;
  if (/captcha|challenge/i.test(new URL(page.url()).pathname)) return 'the page address';
  const title = await page.title().catch(() => '');
  if (/captcha|robot|human|access denied|request blocked/i.test(title)) return `the page title "${title}"`;
  const loc = page.locator(CHALLENGE);
  const n = Math.min(await loc.count().catch(() => 0), 10);
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i);
    if (await el.isVisible().catch(() => false)) {
      const box = await el.boundingBox().catch(() => null);
      if (box && box.width > 50 && box.height > 50) return 'a visible puzzle';
    }
  }
  return false;
}

/** Back on the shop (not the sso.ocado.com login pages). */
function loggedIn(page) {
  try {
    const u = new URL(page.url());
    return u.hostname === new URL(BASE_URL).hostname && !/login/i.test(u.pathname);
  } catch { return false; }
}

async function errorText(page) {
  const alerts = page.locator('[role="alert"], [data-synthetics*="error" i], .error, [class*="error" i]');
  const n = Math.min(await alerts.count().catch(() => 0), 10);
  for (let i = 0; i < n; i++) {
    const el = alerts.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const t = (await el.innerText().catch(() => '')).trim();
    if (t && LOGIN_ERROR.test(t)) return t;
  }
  return null;
}

/**
 * opts: {
 *   email, password,
 *   waitForCode(deadlineMs): Promise<string|null>   resolves with a code, or null at the deadline
 *   onWaitingForCode(): void                        called when Ocado asks for the code
 *   onCodeRejected(): void                          called when a code didn't work
 *   codeTimeoutMs (default 25 min; Ocado codes last 30), log
 * }
 * Returns the session cookies.
 */
export async function loginToOcado(opts) {
  const { email, password, waitForCode, onWaitingForCode = () => {}, onCodeRejected = () => {} } = opts;
  const log = opts.log || defaultLog;
  const step = opts.onStep || (() => {});
  const codeTimeoutMs = opts.codeTimeoutMs ?? 25 * 60 * 1000;

  const browser = await chromium.launch({ headless: true });
  let page = null;
  try {
    const context = await browser.newContext({ locale: 'en-GB' });
    page = await context.newPage();

    log('Opening the Ocado login page');
    step('open');
    const response = await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(2500);
    let why = await isChallenged(page, response);
    if (why) throw new LoginError('bot_check', `Ocado showed a bot check on the login page (${why}).`);

    // Cookie banner: decline the optional cookies if offered.
    for (const sel of ['#onetrust-reject-all-handler', '#onetrust-accept-btn-handler']) {
      if (await visible(page, sel)) { await page.click(sel).catch(() => {}); await sleep(1000); break; }
    }

    try {
      await page.waitForSelector(EMAIL, { timeout: 20000, state: 'visible' });
    } catch {
      why = await isChallenged(page);
      if (why) throw new LoginError('bot_check', `Ocado showed a bot check on the login page (${why}).`);
      throw new LoginError('page_changed', "Couldn't find the email box on Ocado's login page. The page may have changed.");
    }
    step('credentials');
    await shown(page, EMAIL).fill(email);
    if (!(await visible(page, PASSWORD))) {
      // Some versions ask for the email first, then the password.
      await press(page, SUBMIT);
      await page.waitForSelector(PASSWORD, { timeout: 15000, state: 'visible' }).catch(() => {});
    }
    if (!(await visible(page, PASSWORD))) {
      why = await isChallenged(page);
      if (why) throw new LoginError('bot_check', `Ocado showed a bot check after the email was entered (${why}).`);
      throw new LoginError('page_changed', "Couldn't find the password box on Ocado's login page.");
    }
    await shown(page, PASSWORD).fill(password);
    await press(page, SUBMIT);

    // Wait for the code box, a logged-in page, an error, or a bot check.
    let next = null;
    for (let i = 0; i < 40 && !next; i++) {
      await sleep(750);
      why = await isChallenged(page);
      if (why) next = 'bot_check';
      else if (await visible(page, OTP)) next = 'otp';
      else if (loggedIn(page)) next = 'done';
      else if (await errorText(page)) next = 'bad_password';
    }
    if (next === 'bot_check') throw new LoginError('bot_check', `Ocado showed a bot check after the password was entered (${why}).`);
    if (next === 'bad_password') throw new LoginError('bad_password', `Ocado didn't accept the email or password: ${await errorText(page)}`);
    if (!next) throw new LoginError('page_changed', 'Ocado neither asked for a code nor logged in. The page may have changed.');

    if (next === 'otp') {
      log('Ocado asked for the emailed code');
      onWaitingForCode();
      const deadline = Date.now() + codeTimeoutMs;
      let done = false;
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        const code = await waitForCode(deadline);
        if (!code) throw new LoginError('no_code', `No login code arrived within ${Math.round(codeTimeoutMs / 60000)} minutes.`);
        step('checking_code');
        await shown(page, OTP).fill(code);
        await sleep(400);
        await press(page, OTP_SUBMIT);
        for (let i = 0; i < 30; i++) {
          await sleep(750);
          why = await isChallenged(page);
          if (why) throw new LoginError('bot_check', `Ocado showed a bot check after the code was entered (${why}).`);
          if (loggedIn(page)) { done = true; break; }
          if (await errorText(page)) break;
        }
        if (!done) { log(`Code attempt ${attempt} didn't work`); onCodeRejected(); }
      }
      if (!done) throw new LoginError('failed', "Ocado didn't accept the login codes.");
    }

    step('saving');
    await sleep(3000);
    const host = new URL(BASE_URL).hostname;
    const cookies = (await context.cookies()).filter((c) => {
      const d = c.domain.replace(/^\./, '');
      return /(^|\.)ocado\.com$/i.test(d) || d === host;
    });
    if (cookies.length === 0) throw new LoginError('failed', 'Logged in, but Ocado set no cookies.');
    return cookies;
  } catch (err) {
    // Keep a picture of the page for the add-on's sidebar page, to see what Ocado showed.
    if (page && opts.screenshotPath) {
      await page.screenshot({ path: opts.screenshotPath, fullPage: false }).catch(() => {});
    }
    throw err;
  } finally {
    await browser.close().catch(() => {});
  }
}
