// Log in to ocado.com in a headless Chromium, the way a person would on the
// login page: email, password, then the emailed one-time code.
//
// Hard rule: if Ocado shows a captcha or a bot check, stop and report it. No
// solving, no stealth tricks, no disguising the browser.

import { chromium } from 'playwright';

// Only overridden by the local test harness.
const BASE_URL = process.env.OCADO_LOGIN_TEST_URL || 'https://www.ocado.com';
const EMAIL = 'input[type="email"], input[name="email"], #username';
const PASSWORD = 'input[type="password"], input[name="password"], #password';
const SUBMIT = '[data-synthetics="login-submit-button"]';
const OTP = '[data-synthetics="username-input"], input[name="otpVerify"]';
// Upstream notes the OTP submit button really is called password-reset-button.
const OTP_SUBMIT = '[data-synthetics="password-reset-button"]';
const CHALLENGE = [
  'iframe[src*="captcha" i]', '[id*="captcha" i]', '[class*="captcha" i]', 'awswaf-captcha',
  '#challenge-container', 'iframe[src*="recaptcha" i]', 'iframe[src*="hcaptcha" i]',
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

async function visible(page, selector) {
  return page.locator(selector).first().isVisible().catch(() => false);
}

async function isChallenged(page, response) {
  const status = response?.status?.();
  if (status === 405 || status === 429) return true;
  if (/captcha|challenge/i.test(page.url())) return true;
  const title = await page.title().catch(() => '');
  if (/captcha|robot|human|access denied|request blocked/i.test(title)) return true;
  return visible(page, CHALLENGE);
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
 *   codeTimeoutMs (default 10 min), log
 * }
 * Returns the session cookies.
 */
export async function loginToOcado(opts) {
  const { email, password, waitForCode, onWaitingForCode = () => {}, onCodeRejected = () => {} } = opts;
  const log = opts.log || ((...a) => console.log('[ocado_basket]', ...a));
  const codeTimeoutMs = opts.codeTimeoutMs ?? 10 * 60 * 1000;

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ locale: 'en-GB' });
    const page = await context.newPage();

    log('Opening the Ocado login page');
    const response = await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(2500);
    if (await isChallenged(page, response)) throw new LoginError('bot_check', 'Ocado showed a bot check on the login page.');

    // Cookie banner: decline the optional cookies if offered.
    for (const sel of ['#onetrust-reject-all-handler', '#onetrust-accept-btn-handler']) {
      if (await visible(page, sel)) { await page.click(sel).catch(() => {}); await sleep(1000); break; }
    }

    try {
      await page.waitForSelector(EMAIL, { timeout: 20000, state: 'visible' });
    } catch {
      if (await isChallenged(page)) throw new LoginError('bot_check', 'Ocado showed a bot check on the login page.');
      throw new LoginError('page_changed', "Couldn't find the email box on Ocado's login page. The page may have changed.");
    }
    await page.fill(EMAIL, email);
    if (!(await visible(page, PASSWORD))) {
      // Some versions ask for the email first, then the password.
      await page.click(SUBMIT).catch(() => page.keyboard.press('Enter'));
      await page.waitForSelector(PASSWORD, { timeout: 15000, state: 'visible' }).catch(() => {});
    }
    if (!(await visible(page, PASSWORD))) {
      if (await isChallenged(page)) throw new LoginError('bot_check', 'Ocado showed a bot check after the email was entered.');
      throw new LoginError('page_changed', "Couldn't find the password box on Ocado's login page.");
    }
    await page.fill(PASSWORD, password);
    await page.click(SUBMIT).catch(() => page.keyboard.press('Enter'));

    // Wait for the code box, a logged-in page, an error, or a bot check.
    let next = null;
    for (let i = 0; i < 40 && !next; i++) {
      await sleep(750);
      if (await isChallenged(page)) next = 'bot_check';
      else if (await visible(page, OTP)) next = 'otp';
      else if (!page.url().includes('/login')) next = 'done';
      else if (await errorText(page)) next = 'bad_password';
    }
    if (next === 'bot_check') throw new LoginError('bot_check', 'Ocado showed a bot check after the password was entered.');
    if (next === 'bad_password') throw new LoginError('bad_password', `Ocado didn't accept the email or password: ${await errorText(page)}`);
    if (!next) throw new LoginError('page_changed', 'Ocado neither asked for a code nor logged in. The page may have changed.');

    if (next === 'otp') {
      log('Ocado asked for the emailed code');
      onWaitingForCode();
      const deadline = Date.now() + codeTimeoutMs;
      let loggedIn = false;
      for (let attempt = 1; attempt <= 3 && !loggedIn; attempt++) {
        const code = await waitForCode(deadline);
        if (!code) throw new LoginError('no_code', 'No login code arrived within 10 minutes.');
        await page.fill(OTP, code);
        await sleep(400);
        await page.click(OTP_SUBMIT).catch(() => page.keyboard.press('Enter'));
        for (let i = 0; i < 30; i++) {
          await sleep(750);
          if (await isChallenged(page)) throw new LoginError('bot_check', 'Ocado showed a bot check after the code was entered.');
          if (!page.url().includes('/login')) { loggedIn = true; break; }
          if (await errorText(page)) break;
        }
        if (!loggedIn) { log(`Code attempt ${attempt} didn't work`); onCodeRejected(); }
      }
      if (!loggedIn) throw new LoginError('failed', "Ocado didn't accept the login codes.");
    }

    await sleep(3000);
    const host = new URL(BASE_URL).hostname;
    const cookies = (await context.cookies()).filter((c) => {
      const d = c.domain.replace(/^\./, '');
      return /(^|\.)ocado\.com$/i.test(d) || d === host;
    });
    if (cookies.length === 0) throw new LoginError('failed', 'Logged in, but Ocado set no cookies.');
    return cookies;
  } finally {
    await browser.close().catch(() => {});
  }
}
