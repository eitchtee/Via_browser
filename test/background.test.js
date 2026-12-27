// Runs the real background script against fake browser APIs and a fake Via server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const event = () => {
  const listeners = [];
  return { addListener: (f) => listeners.push(f), fire: (...args) => listeners.forEach((f) => f(...args)) };
};
const tick = () => sleep(1 + Math.random() * 4);

let store = { config: { server: 'https://via.test', token: 'T', settings: {} } };
let inbox = [];
let stream;
const seen = { tabs: [], copied: [], notified: [], downloads: [] };
const alarms = event();
const downloadsChanged = event();
const notificationClicked = event();
const downloads = {};

// What Chromium refuses as a download name.
const refused = (n) => /[\p{Cc}\p{Cf}]/u.test(n) || /^[\s.~]|[\s.~]$/.test(n) || /\.(lnk|url|local|scf)$/i.test(n);

globalThis.chrome = {
  runtime: {
    getURL: (p) => `chrome-extension://via/${p}`, getPlatformInfo() {}, getContexts: async () => [1],
    onInstalled: event(), onStartup: event(), onMessage: event(),
    sendMessage: async ({ text }) => { if (text) seen.copied.push(text); return text.length > 0; },
  },
  offscreen: {},
  alarms: { get: async () => ({}), onAlarm: alarms },
  notifications: { create: (id) => seen.notified.push(id), clear() {}, onClicked: notificationClicked },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
  tabs: { create: async ({ url }) => seen.tabs.push(url) },
  storage: { local: {
    get: async (key) => { await tick(); return key in store ? { [key]: structuredClone(store[key]) } : {}; },
    remove: async (keys) => { for (const key of keys) delete store[key]; },
    set: async (values) => {
      const next = { ...store, ...structuredClone(values) };
      await tick();
      if (JSON.stringify(next).length > 10_485_760) throw new Error('QUOTA_BYTES quota exceeded');
      store = { ...store, ...structuredClone(values) };
    },
  } },
  downloads: {
    onChanged: downloadsChanged,
    search: async ({ id }) => { await tick(); return downloads[id] ? [{ ...downloads[id] }] : []; },
    download: async ({ url, filename }) => {
      await tick();
      if (refused(filename)) throw new Error('Invalid filename');
      const id = seen.downloads.push(filename);
      downloads[id] = { id, filename, state: 'in_progress', fileSize: 9 };
      tick().then(() => {
        downloads[id].state = 'complete';
        downloadsChanged.fire({ id, state: { current: 'complete' } });
      });
      return id;
    },
  },
};
const encoder = new TextEncoder();
globalThis.fetch = async (input, { body } = {}) => {
  const url = new URL(input);
  await tick();
  const json = (data) => new Response(JSON.stringify(data));
  if (url.pathname === '/v1/inbox/events') {
    return new Response(new ReadableStream({ start(c) { stream = c; } }));
  }
  if (url.pathname === '/v1/devices') return json([{ id: 'phone', name: 'Phone' }]);
  if (url.pathname === '/v1/inbox') {
    const items = inbox.filter((i) => i.id > (url.searchParams.get('after') ?? ''));
    return json({ items, cursor: items.at(-1)?.id ?? null });
  }
  const ids = url.pathname === '/v1/inbox/ack' ? JSON.parse(body).ids : [url.pathname.split('/')[3]];
  inbox = inbox.filter((i) => !ids.includes(i.id));
  return json({});
};
console.warn = () => {};

const item = (id, fields) => ({ id, created_at: '2026-01-01', source_device_id: 'phone', sender: null, title: null, body: null, url: null, file: null, ...fields });
const file = (id, name) => item(id, { kind: 'file', file: { name, size: 9, mime: 'text/plain', available: true } });
function push(...items) {
  inbox.push(...items);
  stream.enqueue(encoder.encode('event: push\ndata: {}\n\n'));
}
/** Wait until everything is acked, then let two more syncs try to repeat something. */
async function settled() {
  for (let i = 0; inbox.length && i < 300; i++) await sleep(10);
  assert.deepEqual(inbox.map((i) => i.id), []);
  for (let i = 0; i < 2; i++) { alarms.fire({ name: 'via-sync' }); await sleep(60); }
}
const status = (id) => store.history.find((h) => h.id === id)?.status;

await import('../src/background.js');
alarms.fire({ name: 'via-sync' });
while (!stream) await sleep(5);

test('files that arrive together are each saved and announced once', async () => {
  for (let round = 0; round < 10; round++) {
    seen.downloads.length = seen.notified.length = 0;
    for (const k of Object.keys(downloads)) delete downloads[k];
    const ids = Array.from({ length: 5 }, (_, i) => `A${round}${i}`);
    for (const id of ids) { push(file(id, `${id}.txt`)); await tick(); }
    await settled();
    assert.deepEqual([...seen.downloads].sort(), ids.map((id) => `${id}.txt`));
    assert.deepEqual([...seen.notified].sort(), ids.map((id) => `via:${id}`));
    assert.deepEqual(ids.map(status), ids.map(() => 'downloaded'));
    assert.deepEqual(store.pending, {});
  }
});

test('names the browser refuses are changed', async () => {
  seen.downloads.length = 0;
  push(file('B1', 'invoice.url'), file('B2', '~$report.docx'), file('B3', 'a\u202efdp.exe'), file('B4', `${'x'.repeat(250)}.pdf`), file('B5', '...'));
  await settled();
  assert.deepEqual(seen.downloads.slice(0, 3), ['invoice.url.download', '$report.docx', 'afdp.exe']);
  assert.match(seen.downloads[3], /^x{160,180}\.pdf$/);
  assert.equal(seen.downloads[4], 'via-file');
});

test('a note with only a title is copied', async () => {
  push(item('C1', { kind: 'note', title: 'Milk', body: '' }));
  await settled();
  assert.equal(seen.copied.at(-1), 'Milk');
  assert.equal(status('C1'), 'copied');
});

test('a file from a contact waits for a click', async () => {
  seen.downloads.length = seen.notified.length = 0;
  push({ ...file('C2', 'photo.jpg'), sender: 'bob' }, { ...file('C3', 'late.jpg'), sender: 'bob' });
  for (let i = 0; i < 3; i++) { await sleep(80); alarms.fire({ name: 'via-sync' }); }
  await sleep(80);
  assert.deepEqual(seen.downloads, []);
  assert.deepEqual(seen.notified, ['via:C2', 'via:C3']);
  assert.deepEqual(inbox.map((i) => i.id), ['C2', 'C3']);

  notificationClicked.fire('via:C2');
  inbox = inbox.filter((i) => i.id !== 'C3'); // expired
  notificationClicked.fire('via:C3');
  await settled();
  for (let i = 0; status('C3') === 'downloading' && i < 100; i++) await sleep(10);
  assert.deepEqual(seen.downloads, ['photo.jpg']);
  assert.equal(status('C2'), 'downloaded');
  assert.equal(status('C3'), 'unavailable');
});

test('a full storage does not make an item repeat', async () => {
  store.history = Array.from({ length: 40 }, (_, i) => ({ id: `old${i}`, kind: 'note', status: 'received', body: 'x'.repeat(262_000) }));
  push(item('D1', { kind: 'link', url: 'https://example.com/' }));
  await settled();
  assert.deepEqual(seen.tabs, ['https://example.com/']);
  assert.equal(status('D1'), 'opened');

  chrome.storage.local.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  push(item('E1', { kind: 'link', url: 'https://example.org/' }));
  await settled();
  assert.deepEqual(seen.tabs, ['https://example.com/', 'https://example.org/']);
});

test('being removed from the account deletes the history', async () => {
  chrome.storage.local.set = async (values) => { Object.assign(store, structuredClone(values)); };
  stream.enqueue(encoder.encode('event: revoked\ndata: {}\n\n'));
  await sleep(150);
  assert.equal(store.config.token, null);
  assert.equal(store.history, undefined);
});

test.after(() => setImmediate(() => process.exit()));
