// Basket changes made while the Ocado session is down.
//
// Each change is stored on disk and replayed in order after the next login.
// Before a change is sent, it's turned into an absolute target quantity and
// that target is saved. Re-running a change then sets the same quantity again
// instead of adding it a second time.

import fs from 'node:fs';
import crypto from 'node:crypto';

export class ChangeQueue {
  constructor(file) {
    this.file = file;
    this.items = [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (Array.isArray(raw)) this.items = raw;
    } catch { /* no queue yet */ }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get length() { return this.items.length; }

  list() { return this.items.map((i) => ({ ...i })); }

  add({ op, productId, qty, name }) {
    if (!['add', 'update', 'remove'].includes(op)) throw new Error(`Unknown change: ${op}`);
    const item = { key: crypto.randomUUID(), op, productId, qty: op === 'remove' ? 0 : qty, name, at: new Date().toISOString() };
    this.items.push(item);
    this.save();
    return item;
  }

  /** Apply queued changes to a basket of { productId: qty } without contacting Ocado. */
  static project(trolley, items) {
    const out = new Map(trolley);
    for (const i of items) {
      if (i.target !== undefined) out.set(i.productId, i.target);
      else if (i.op === 'add') out.set(i.productId, (out.get(i.productId) || 0) + i.qty);
      else if (i.op === 'update') out.set(i.productId, i.qty);
      else out.set(i.productId, 0);
    }
    return out;
  }

  /**
   * Send every queued change to Ocado.
   * ocado = { readTrolley(): Promise<Map<id, qty>>, applyDelta(id, delta): Promise<void>, isAuthError(err): bool }
   * Returns { sent, problems }. An auth error stops the replay and is rethrown;
   * the changes not yet sent stay queued.
   */
  async replay(ocado) {
    const sent = [];
    const problems = [];
    if (this.items.length === 0) return { sent, problems };

    let trolley = await ocado.readTrolley();
    const expected = new Map();

    while (this.items.length > 0) {
      const item = this.items[0];
      const current = trolley.get(item.productId) || 0;
      if (item.target === undefined) {
        item.target = item.op === 'add' ? current + item.qty : item.op === 'update' ? item.qty : 0;
        this.save();
      }
      try {
        const delta = item.target - current;
        if (delta !== 0) await ocado.applyDelta(item.productId, delta);
        trolley.set(item.productId, item.target);
        expected.set(item.productId, { target: item.target, item });
        sent.push(item);
      } catch (err) {
        if (ocado.isAuthError(err)) throw err;
        problems.push({ item, reason: err?.message || String(err) });
      }
      this.items.shift();
      this.save();
    }

    // Ocado silently ignores changes to products it can't sell, so check the result.
    if (expected.size > 0) {
      trolley = await ocado.readTrolley();
      for (const [productId, { target, item }] of expected) {
        const got = trolley.get(productId) || 0;
        if (got !== target) {
          problems.push({ item, reason: `trolley has ${got}, wanted ${target} (it may be unavailable)` });
        }
      }
    }
    return { sent, problems };
  }
}
