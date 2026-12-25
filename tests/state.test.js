import test from 'node:test';
import assert from 'node:assert/strict';
import { appendSnapshot, loadSnapshots, pruneOldSnapshots, saveConfig } from '../js/state.js';

// Minimal localStorage with a size limit, like a real browser's.
function fakeStorage(limit) {
  const m = new Map();
  const size = () => [...m].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    removeItem: (k) => m.delete(k),
    setItem(k, v) {
      const had = m.get(k);
      m.set(k, v);
      if (size() > limit) {
        if (had === undefined) m.delete(k); else m.set(k, had);
        throw new Error('QuotaExceededError');
      }
    },
  };
}

test('recordings from finished weeks are pruned, recent ones and settings kept', () => {
  const s = globalThis.localStorage = fakeStorage(1e6);
  const now = Date.now();
  s.setItem('sss:snap:L:3', JSON.stringify([{ t: now - 7 * 86_400_000 }]));
  s.setItem('sss:snap:L:4', JSON.stringify([{ t: now - 60_000 }]));
  s.setItem('sss:config', '{}');
  pruneOldSnapshots(now);
  assert.equal(s.getItem('sss:snap:L:3'), null);
  assert.ok(s.getItem('sss:snap:L:4'));
  assert.ok(s.getItem('sss:config'));
});

test('a full store sheds the oldest samples and keeps recording', () => {
  globalThis.localStorage = fakeStorage(2000);
  const base = Date.now() - 3_600_000;
  for (let i = 0; i < 50; i++) appendSnapshot('L', 1, { t: base + i, pad: 'x'.repeat(100) });
  const snaps = loadSnapshots('L', 1);
  assert.equal(snaps.at(-1).t, base + 49);
  assert.ok(snaps.length > 1);
});

test('settings are saved even when recordings have filled the store', () => {
  const s = globalThis.localStorage = fakeStorage(1000);
  s.setItem('sss:snap:L:1', JSON.stringify([{ t: Date.now(), pad: 'x'.repeat(900) }]));
  saveConfig({ watched: { '2027:1': { 'A@B': true } } });
  assert.match(s.getItem('sss:config'), /A@B/);
});
