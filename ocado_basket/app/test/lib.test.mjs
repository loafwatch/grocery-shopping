// Unit tests: node --test ocado_basket/app/test/
// All sample data is made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { extractCode, looksLikeOcado, cleanTypedCode } from '../lib/code.mjs';
import { parseSetCookie, mergeSetCookies, expiryRange } from '../lib/cookies.mjs';
import { resolveImage } from '../lib/image.mjs';
import { ChangeQueue } from '../lib/queue.mjs';

test('extractCode finds a code next to the word code', () => {
  assert.equal(extractCode({ subject: 'Your Ocado login', text: 'Hello, your one-time code is 482913. It expires in 10 minutes.' }), '482913');
  assert.equal(extractCode({ subject: 'Your verification code: 105233', text: '' }), '105233');
});

test('extractCode reads HTML and ignores colours and dates', () => {
  const html = '<style>.a{color:#123456}</style><p style="color:#654321">Use this code</p><h1>  730114 </h1><p>Sent 17/12/2026 21:00</p>';
  assert.equal(extractCode({ text: html }), '730114');
});

test('extractCode ignores a forwarded header and finds a lone code', () => {
  const text = 'From: Ocado <no-reply@example.invalid>\nSent: 17 December 2026 21:40\nSubject: Sign in\n\nEnter 999001 to continue.';
  assert.equal(extractCode({ subject: 'FW: Sign in', text }), '999001');
});

test('extractCode gives up when there are two candidates and no hint', () => {
  assert.equal(extractCode({ text: 'Order 123456 and 654321' }), null);
});

test('looksLikeOcado and cleanTypedCode', () => {
  assert.ok(looksLikeOcado({ sender: 'someone@example.invalid', subject: 'FW: Your Ocado code' }));
  assert.ok(!looksLikeOcado({ sender: 'a@example.invalid', subject: 'Hello', text: 'nothing' }));
  assert.equal(cleanTypedCode(' 482 913 '), '482913');
  assert.equal(cleanTypedCode('abc'), null);
});

test('parseSetCookie reads attributes and max-age', () => {
  const now = Date.UTC(2026, 11, 17);
  const c = parseSetCookie('sess=abc; Path=/; Domain=www.ocado.com; Max-Age=3600; HttpOnly; Secure; SameSite=none', now);
  assert.equal(c.name, 'sess');
  assert.equal(c.value, 'abc');
  assert.equal(c.domain, '.www.ocado.com');
  assert.equal(c.expires, now / 1000 + 3600);
  assert.equal(c.httpOnly, true);
  assert.equal(c.sameSite, 'None');
});

test('mergeSetCookies updates, adds and deletes', () => {
  const now = Date.UTC(2026, 11, 17);
  const start = [
    { name: 'a', value: '1', domain: '.ocado.com', path: '/', expires: -1 },
    { name: 'b', value: '2', domain: '.ocado.com', path: '/', expires: -1 },
  ];
  const { cookies, changed } = mergeSetCookies(start, [
    'a=9; Domain=ocado.com; Path=/',
    'b=; Domain=ocado.com; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'c=3; Path=/',
  ], now);
  assert.ok(changed);
  assert.deepEqual(cookies.map((c) => `${c.name}=${c.value}`), ['a=9', 'c=3']);
  assert.equal(mergeSetCookies(cookies, ['a=9; Domain=ocado.com; Path=/'], now).changed, false);
});

test('expiryRange skips session cookies', () => {
  assert.equal(expiryRange([{ expires: -1 }]), null);
  const r = expiryRange([{ expires: -1 }, { expires: 100 }, { expires: 300 }]);
  assert.equal(r.earliest.getTime(), 100000);
  assert.equal(r.latest.getTime(), 300000);
});

test('resolveImage handles strings, objects and absolute links', () => {
  assert.equal(resolveImage('/images/x.jpg'), 'https://www.ocado.com/images/x.jpg');
  assert.equal(resolveImage({ src: '/images-v3/abc/def/500x500.jpg', description: 'x' }), 'https://www.ocado.com/images-v3/abc/def/500x500.jpg');
  assert.equal(resolveImage({ images: [{ url: 'https://cdn.example.invalid/p.png' }] }), 'https://cdn.example.invalid/p.png');
  assert.equal(resolveImage({ alt: 'no link' }), undefined);
  assert.equal(resolveImage(undefined), undefined);
});

function fakeOcado(initial, { unavailable = [], failAuthAfter = Infinity } = {}) {
  const trolley = new Map(Object.entries(initial));
  let writes = 0;
  return {
    trolley,
    get writes() { return writes; },
    async readTrolley() { return new Map(trolley); },
    async applyDelta(id, delta) {
      if (writes >= failAuthAfter) throw Object.assign(new Error('Ocado basket write failed (HTTP 403)'), { auth: true });
      writes++;
      if (unavailable.includes(id)) return; // Ocado silently ignores these
      const q = (trolley.get(id) || 0) + delta;
      if (q <= 0) trolley.delete(id); else trolley.set(id, q);
    },
    isAuthError: (e) => Boolean(e.auth),
  };
}

const tmpQueue = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'q-')), 'queue.json');

test('queue replays in order and reports unavailable items', async () => {
  const q = new ChangeQueue(tmpQueue());
  q.add({ op: 'add', productId: 'milk', qty: 2, name: 'Milk' });
  q.add({ op: 'add', productId: 'milk', qty: 1 });
  q.add({ op: 'remove', productId: 'bread' });
  q.add({ op: 'update', productId: 'eggs', qty: 3 });
  q.add({ op: 'add', productId: 'gone', qty: 1, name: 'Withdrawn thing' });
  const ocado = fakeOcado({ milk: 1, bread: 2 }, { unavailable: ['gone'] });
  const { sent, problems } = await q.replay(ocado);
  assert.equal(sent.length, 5);
  assert.deepEqual(Object.fromEntries(ocado.trolley), { milk: 4, eggs: 3 });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].item.name, 'Withdrawn thing');
  assert.equal(q.length, 0);
});

test('queue survives an auth error and does not add twice when resumed', async () => {
  const file = tmpQueue();
  const q = new ChangeQueue(file);
  q.add({ op: 'add', productId: 'milk', qty: 2 });
  q.add({ op: 'add', productId: 'tea', qty: 1 });
  const ocado = fakeOcado({}, { failAuthAfter: 1 });
  await assert.rejects(() => q.replay(ocado), /HTTP 403/);
  assert.equal(q.length, 1);
  assert.deepEqual(Object.fromEntries(ocado.trolley), { milk: 2 });

  // Simulate a crash after a write went through but before the queue was saved.
  const reloaded = new ChangeQueue(file);
  reloaded.items[0].target = 1;
  ocado.trolley.set('tea', 1);
  const again = fakeOcado(Object.fromEntries(ocado.trolley));
  const { problems } = await reloaded.replay(again);
  assert.equal(problems.length, 0);
  assert.equal(again.writes, 0);
  assert.deepEqual(Object.fromEntries(again.trolley), { milk: 2, tea: 1 });
});

test('project shows the basket as it will be after the queue', () => {
  const items = [{ op: 'add', productId: 'a', qty: 2 }, { op: 'update', productId: 'b', qty: 5 }, { op: 'remove', productId: 'c', qty: 0 }];
  const out = ChangeQueue.project(new Map([['a', 1], ['c', 4]]), items);
  assert.deepEqual(Object.fromEntries(out), { a: 3, c: 0, b: 5 });
});

test('extractCode reads spaced digits', () => {
  assert.equal(extractCode({ text: '<p>Your code</p><td>4</td><td>8</td><td>2</td><td>9</td><td>1</td><td>3</td>' }), '482913');
});

// Wording of Ocado's code email (Dec 2026), anonymised.
const OCADO_CODE_EMAIL = `Ocado
Hello Sam,

Here’s your one-time code to log in to your Ocado account.

123456
This code is valid for 30 minutes.

Why we’ve sent it

This code allows you to securely confirm your identity but won’t replace your Ocado password.

Ocado Customer Service team.
@2025 Ocado Retail Limited. Registered in England – company number: 03875000.`;

test('extractCode reads Ocado code email, plain and as forwarded HTML', () => {
  assert.equal(extractCode({ subject: 'Your one-time Ocado code', text: OCADO_CODE_EMAIL }), '123456');
  const html = `<html><head><style>${'p{margin:0;color:#333333}'.repeat(80)}</style></head><body><p>From: Ocado<br>Sent: 19 December 2026 22:00</p><p>${OCADO_CODE_EMAIL.replace(/\n/g, '<br>')}</p></body></html>`;
  assert.equal(extractCode({ subject: 'FW: Your one-time Ocado code', text: html }), '123456');
});
