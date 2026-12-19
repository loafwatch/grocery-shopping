// Pull the one-time login code out of an Ocado email.
//
// The email may reach the mailbox directly or as a forward, and HA's IMAP
// integration may hand us plain text or HTML. We only ever look at emails that
// arrive while a login is waiting for a code.

const CODE_NEAR_WORD = /(?:code|passcode|verification|verify|one[- ]time)[^0-9]{0,60}(?<![#\w])(\d{6})(?!\w)/i;
const ANY_CODE = /(?<![#\w.,:\/-])(\d{6})(?![\w.,:\/-])/g;

export function htmlToText(s) {
  return String(s ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ');
}

/** True when the email looks like it came from Ocado (directly or forwarded). */
export function looksLikeOcado({ sender = '', subject = '', text = '' } = {}) {
  return /ocado/i.test(`${sender} ${subject} ${text}`);
}

/** Returns the 6-digit code, or null when there isn't exactly one clear candidate. */
export function extractCode({ subject = '', text = '' } = {}) {
  const parts = [String(subject ?? ''), htmlToText(text)];
  for (const part of parts) {
    const m = CODE_NEAR_WORD.exec(part);
    if (m) return m[1];
  }
  // Some emails show the code as spaced digits ("4 8 2 9 1 3"), one per box.
  for (const part of parts) {
    const m = /(?:code|passcode|verification|verify|one[- ]time)[^0-9]{0,60}((?:\d[ \t]+){5}\d)(?![\d])/i.exec(part);
    if (m) return m[1].replace(/\s+/g, '');
  }
  const found = new Set();
  for (const part of parts) {
    for (const m of part.matchAll(ANY_CODE)) found.add(m[1]);
  }
  return found.size === 1 ? [...found][0] : null;
}

/** Tidy a code someone typed: keep digits only. */
export function cleanTypedCode(s) {
  const digits = String(s ?? '').replace(/\D/g, '');
  return digits.length >= 4 && digits.length <= 8 ? digits : null;
}
