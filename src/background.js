// Background: keeps a server-sent-events stream open, syncs the inbox, and handles what
// arrives. Links open in a tab, text goes to the clipboard, files go to the downloads folder.
// Runs as a service worker in Chrome and an event page in Firefox; an alarm restarts
// everything whenever the browser suspends it.
import { ApiError, call, client } from './lib/api.js';
import { b } from './lib/browser.js';
import { isWebUrl } from './lib/links.js';
import {
  addPending, dropPending, getConfig, getHandled, getHistory, getPending, markHandled, putHistory, signOut,
} from './lib/store.js';

const ALARM = 'via-sync';
const WATCHDOG_MS = 70_000; // the server pings every ~25 s
const MAX_DOWNLOAD_ATTEMPTS = 3;

// --- listeners (registered synchronously so a suspended worker is woken for them) -------

b.runtime.onInstalled.addListener(async ({ reason }) => {
  await ensureAlarm();
  const cfg = await getConfig();
  if (reason === 'install' && !cfg.token) b.runtime.openOptionsPage();
  start();
});
b.runtime.onStartup.addListener(start);
b.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) start();
});
b.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'background') return;
  if (msg.type === 'reconnect') reconnect();
  if (msg.type === 'sync') sync();
});
b.downloads.onChanged.addListener(onDownloadChanged);
b.notifications.onClicked.addListener(onNotificationClicked);

// --- connection -------------------------------------------------------------------------

let stream = null; // AbortController of the running SSE loop
let keepAlive = null;
let starting = null;

async function ensureAlarm() {
  if (!(await b.alarms.get(ALARM))) b.alarms.create(ALARM, { periodInMinutes: 1 });
}

/** Idempotent: make sure the stream is running (it syncs on connect), or sync if it is. */
function start() {
  starting ??= doStart().finally(() => { starting = null; });
  return starting;
}

async function doStart() {
  await ensureAlarm();
  const cfg = await getConfig();
  if (!cfg.token) return stop();
  if (stream) return sync();
  runStream();
}

function stop() {
  stream?.abort();
  stream = null;
  clearInterval(keepAlive);
  keepAlive = null;
}

function reconnect() {
  stop();
  start();
}

async function runStream() {
  const ctrl = new AbortController();
  stream = ctrl;
  // Calling an extension API every 20 s keeps Chrome's service worker alive while the
  // stream is open; without it the worker is suspended after 30 s of no events.
  keepAlive = setInterval(() => b.runtime.getPlatformInfo(), 20_000);
  let backoff = 1000;
  try {
    while (!ctrl.signal.aborted) {
      const cfg = await getConfig();
      if (!cfg.token) break;
      try {
        await readStream(cfg, ctrl.signal, () => { backoff = 1000; });
      } catch (e) {
        if (ctrl.signal.aborted) break;
        if (e instanceof ApiError && e.code === 'invalid_token') {
          await signedOutRemotely();
          break;
        }
        console.debug('Via: stream dropped', e);
      }
      await sleep(backoff + Math.random() * backoff * 0.3, ctrl.signal);
      backoff = Math.min(backoff * 2, 60_000);
    }
  } finally {
    if (stream === ctrl) stop();
  }
}

async function readStream(cfg, signal, onReady) {
  const conn = new AbortController();
  const abort = () => conn.abort();
  signal.addEventListener('abort', abort);
  let watchdog = setTimeout(abort, WATCHDOG_MS);
  try {
    const res = await fetch(`${cfg.server}/v1/inbox/events`, {
      headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'text/event-stream' },
      cache: 'no-store',
      signal: conn.signal,
    });
    if (res.status === 401) throw new ApiError(401, 'invalid_token', 'Device token rejected');
    if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(abort, WATCHDOG_MS);
      buf += value.replace(/\r\n?/g, '\n');
      let end;
      while ((end = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, end);
        buf = buf.slice(end + 2);
        const event = parseEvent(block);
        if (event) {
          if (event.type === 'ready') onReady();
          await onEvent(event);
        }
      }
    }
  } finally {
    clearTimeout(watchdog);
    signal.removeEventListener('abort', abort);
  }
}

function parseEvent(block) {
  let type = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
    if (field === 'event') type = value;
    else if (field === 'data') data.push(value);
  }
  if (!data.length && type === 'message') return null;
  let payload = {};
  try { payload = JSON.parse(data.join('\n') || '{}'); } catch { /* ignore */ }
  return { type, data: payload };
}

async function onEvent({ type, data }) {
  if (type === 'ready' || type === 'push') sync();
  else if (type === 'recalled') await dropRecalled(data.id);
  else if (type === 'revoked') await signedOutRemotely();
}

async function signedOutRemotely() {
  stop();
  const cfg = await getConfig();
  if (!cfg.token) return;
  await signOut();
  b.action.setBadgeText({ text: '!' });
  b.action.setBadgeBackgroundColor({ color: '#b42318' });
  notify('via:signed-out', 'Via: signed out', 'This browser was removed from your Via account. Open the extension to sign in again.');
}

// --- sync ---------------------------------------------------------------------------------

let syncing = null;
let syncAgain = false;

/** One sync at a time; a request during a sync runs another pass right after it. */
function sync() {
  if (syncing) {
    syncAgain = true;
    return syncing;
  }
  syncing = (async () => {
    do {
      syncAgain = false;
      try {
        await syncOnce();
      } catch (e) {
        if (e instanceof ApiError && e.code === 'invalid_token') await signedOutRemotely();
        else console.debug('Via: sync failed', e);
        return;
      }
    } while (syncAgain);
  })().finally(() => { syncing = null; });
  return syncing;
}

async function syncOnce() {
  const cfg = await getConfig();
  if (!cfg.token) return;
  const api = client(cfg);
  await reconcilePending();
  let cursor = null;
  const seen = new Set();
  for (;;) {
    const q = new URLSearchParams({ limit: '50' });
    if (cursor) q.set('after', cursor);
    const page = await api(`/v1/inbox?${q}`);
    if (!page.items.length) return markMissing(seen);
    for (const item of page.items) seen.add(item.id);
    // Pending first: a finishing download is marked handled before it stops being pending.
    const inFlight = new Set([...asking, ...Object.values(await getPending()).map((p) => p.itemId)]);
    const handled = await getHandled();
    // Files that failed too often, or that a contact sent, wait for a click.
    for (const h of await getHistory()) if (h.status === 'failed' || isWaitingFile(h)) inFlight.add(h.id);
    const acks = [];
    for (const item of page.items) {
      if (handled.includes(item.id)) {
        acks.push(item.id); // an earlier ack got lost
        continue;
      }
      if (inFlight.has(item.id)) continue;
      try {
        if (await handle(cfg, item)) {
          await markHandled(item.id).catch(warnStorage);
          acks.push(item.id);
        }
      } catch (e) {
        if (e instanceof ApiError && e.code === 'invalid_token') throw e;
        console.warn('Via: could not handle item', item.id, e);
      }
    }
    if (acks.length) await api('/v1/inbox/ack', { method: 'POST', json: { ids: acks } });
    cursor = page.cursor;
  }
}

const isWaitingFile = (h) => h.kind === 'file' && h.status === 'received';

/** A file the user asked for can be gone by then: it expired or was recalled. */
async function markMissing(seen) {
  const inFlight = new Set(Object.values(await getPending()).map((p) => p.itemId));
  for (const h of await getHistory()) {
    if (h.kind === 'file' && h.status === 'downloading' && !seen.has(h.id) && !inFlight.has(h.id)) {
      await putHistory({ id: h.id, status: 'unavailable' });
    }
  }
}

// Storage can fail, e.g. when full. That must not make an item be handled again.
const warnStorage = (e) => console.warn('Via: could not save', e);
const saveHistory = (entry) => putHistory(entry).catch(warnStorage);

/** Handle one item. Returns true when it can be acked now (files ack when saved). */
async function handle(cfg, item) {
  const trusted = item.sender == null;
  const entry = {
    id: item.id,
    kind: item.kind,
    title: item.title,
    body: item.body,
    url: item.url,
    file: item.file ? { name: item.file.name, size: item.file.size, mime: item.file.mime } : null,
    sender: item.sender,
    from: item.sender ? `@${item.sender}` : await deviceName(cfg, item.source_device_id),
    createdAt: item.created_at,
    receivedAt: new Date().toISOString(),
  };

  if (item.kind === 'link') {
    const openable = isWebUrl(item.url);
    // Links from contacts and plain-http links wait for a click (docs/clients.md).
    const auto = openable && trusted && cfg.settings.autoOpenLinks && item.url.startsWith('https:');
    if (auto) await b.tabs.create({ url: item.url, active: !cfg.settings.openLinksInBackground });
    await saveHistory({ ...entry, status: auto ? 'opened' : 'received' });
    notify(`via:${item.id}`, item.title || hostOf(item.url), auto ? `Opened ${item.url}` : `${item.url}\nClick to open.`, entry.from);
    return true;
  }

  if (item.kind === 'note') {
    const text = item.body || item.title || '';
    const auto = trusted && cfg.settings.autoCopyText
      && await copyText(text).then(() => true, (e) => console.warn('Via: could not copy', e));
    await saveHistory({ ...entry, status: auto ? 'copied' : 'received' });
    notify(`via:${item.id}`, item.title || (auto ? 'Text copied to clipboard' : 'New text'), auto ? text : `${text}\nClick to copy.`, entry.from);
    return true;
  }

  if (item.kind === 'file') {
    if (!item.file?.available) {
      await saveHistory({ ...entry, status: 'unavailable' });
      notify(`via:${item.id}`, item.file?.name ?? 'File', 'This file is no longer available on the server.', entry.from);
      return true;
    }
    const known = (await getHistory()).find((h) => h.id === item.id);
    if (!trusted && known?.status !== 'downloading') {
      // Not acked, so the server keeps the file until it's saved or expires.
      await putHistory({ ...entry, status: 'received' });
      notify(`via:${item.id}`, item.file.name, 'Click to save this file.', entry.from);
      return false;
    }
    if (!cfg.settings.askWhereToSave) {
      await startDownload(cfg, item, entry);
      return false;
    }
    // Firefox waits for the save dialog's answer: ask one at a time, without holding up the sync.
    asking.add(item.id);
    lastDialog = lastDialog
      .then(() => startDownload(cfg, item, entry))
      .catch((e) => console.warn('Via: could not download', item.id, e))
      .finally(() => asking.delete(item.id));
    return false;
  }

  return true; // unknown kind from a newer server: nothing to do
}

// --- files ------------------------------------------------------------------------------

const asking = new Set(); // ids of files waiting for a save dialog
let lastDialog = Promise.resolve();

async function startDownload(cfg, item, entry) {
  const attempts = (await attemptsFor(item.id)) + 1;
  await putHistory({ ...entry, status: 'downloading', attempts });
  let downloadId;
  try {
    downloadId = await b.downloads.download({
      url: `${cfg.server}/v1/inbox/${item.id}/file`,
      headers: [{ name: 'Authorization', value: `Bearer ${cfg.token}` }],
      filename: sanitizeFilename(item.file.name),
      saveAs: cfg.settings.askWhereToSave,
      conflictAction: 'uniquify',
    });
  } catch (e) {
    // Firefox rejects when the user cancels the save dialog.
    if (/cancel/i.test(e?.message ?? '')) return finishFile(item.id, 'cancelled');
    return failDownload({ itemId: item.id, attempts }, e?.message);
  }
  await addPending(downloadId, { itemId: item.id, size: item.file.size, attempts });
  // A small file can finish before the entry above is stored; its onChanged was then dropped.
  await settleDownload(downloadId);
}

async function attemptsFor(itemId) {
  return (await getHistory()).find((h) => h.id === itemId)?.attempts ?? 0;
}

function onDownloadChanged(delta) {
  const state = delta.state?.current;
  if (state === 'complete' || state === 'interrupted') return settleDownload(delta.id);
}

/** Finish a download that ended. Several events can report the same one, so one at a time. */
function settleDownload(id) {
  return navigator.locks.request(`via-download-${id}`, async () => {
    const p = (await getPending())[id];
    if (!p) return;
    const [dl] = await b.downloads.search({ id });
    if (dl?.state === 'in_progress') return;
    // The browser writes straight to disk, so the size is what can be checked here.
    const size = dl?.fileSize > 0 ? dl.fileSize : dl?.bytesReceived;
    if (dl?.state === 'complete' && size === p.size) {
      await finishFile(p.itemId, 'downloaded', id, dl.filename);
      return dropPending(id);
    }
    if (dl?.error === 'USER_CANCELED') {
      await finishFile(p.itemId, 'cancelled');
      return dropPending(id);
    }
    await dropPending(id);
    if (!dl) return; // forgotten by the browser, e.g. after a restart: the next sync starts over
    if (dl.state === 'complete') {
      await b.downloads.removeFile(id).catch(() => {});
      return failDownload(p, `size mismatch (${size} of ${p.size} bytes)`);
    }
    return failDownload(p, dl.error);
  });
}

async function finishFile(itemId, status, downloadId = null, path = null) {
  const cfg = await getConfig();
  await saveHistory({ id: itemId, status, downloadId, path });
  await markHandled(itemId);
  if (cfg.token) await call(cfg.server, `/v1/inbox/${itemId}/ack`, { method: 'POST', token: cfg.token }).catch(() => {});
  if (status === 'downloaded') {
    const entry = (await getHistory()).find((h) => h.id === itemId);
    notify(`via:${itemId}`, entry?.file?.name ?? 'File received', 'Saved to your downloads. Click to show it.', entry?.from);
  }
}

async function failDownload(p, reason) {
  console.warn('Via: download failed', p.itemId, reason);
  if (p.attempts >= MAX_DOWNLOAD_ATTEMPTS) {
    // Not acked: the item stays on the server until it expires or another sync succeeds
    // after the user retries from the history.
    await putHistory({ id: p.itemId, status: 'failed' });
    notify(`via:${p.itemId}`, 'Download failed', 'A file could not be downloaded. Open Via to retry.');
    return;
  }
  sync();
}

/** Settle downloads that ended while the background was suspended. */
async function reconcilePending() {
  for (const id of Object.keys(await getPending())) await settleDownload(Number(id));
}

async function dropRecalled(itemId) {
  if ((await getHistory()).some((h) => h.id === itemId && isWaitingFile(h))) {
    await putHistory({ id: itemId, status: 'recalled' });
    b.notifications.clear(`via:${itemId}`);
  }
  const pending = await getPending();
  for (const [id, p] of Object.entries(pending)) {
    if (p.itemId !== itemId) continue;
    await dropPending(id);
    await b.downloads.cancel(Number(id)).catch(() => {});
    await b.downloads.erase({ id: Number(id) }).catch(() => {});
    await putHistory({ id: itemId, status: 'recalled' });
  }
}

/** A name that every OS and browser accepts; the browser adds " (1)" on conflicts. */
function sanitizeFilename(name) {
  const trim = (s) => s.replace(/^[\s.~]+|[\s.~]+$/g, '');
  let s = trim(String(name ?? '')
    .replace(/\p{Cf}/gu, '') // invisible, e.g. right-to-left marks
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_'));
  const ext = /\.[^.\s]{1,20}$/.exec(s)?.[0] ?? '';
  s = trim(s.slice(0, s.length - ext.length).slice(0, 170 - ext.length).replace(/[\ud800-\udbff]$/, ''));
  s = (s || 'via-file') + ext;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = `_${s}`;
  // Browsers refuse to download these.
  return /\.(lnk|url|scf|local|desktop)$/i.test(s) ? `${s}.download` : s;
}

// --- clipboard ----------------------------------------------------------------------------

async function copyText(text) {
  if (b.offscreen) {
    // Chrome: service workers have no DOM, so an offscreen document does the copy.
    const url = b.runtime.getURL('offscreen/offscreen.html');
    const existing = await b.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (!existing.length) {
      await b.offscreen.createDocument({ url, reasons: ['CLIPBOARD'], justification: 'Copy text received from your other devices' });
    }
    const ok = await b.runtime.sendMessage({ target: 'offscreen', type: 'copy', text });
    if (!ok) throw new Error('Clipboard write failed');
    return;
  }
  // Firefox: the event page has a DOM and clipboardWrite.
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

// --- notifications ------------------------------------------------------------------------

function notify(id, title, message, from) {
  b.notifications.create(id, {
    type: 'basic',
    iconUrl: b.runtime.getURL('icons/icon-128.png'),
    title: from ? `${title} · from ${from}` : title,
    message: String(message).slice(0, 300),
  });
}

async function onNotificationClicked(id) {
  b.notifications.clear(id);
  if (id === 'via:signed-out') return b.runtime.openOptionsPage();
  const itemId = id.replace(/^via:/, '');
  const entry = (await getHistory()).find((h) => h.id === itemId);
  if (!entry) return;
  if (entry.kind === 'link' && isWebUrl(entry.url)) {
    await b.tabs.create({ url: entry.url });
    if (entry.status === 'received') await putHistory({ id: itemId, status: 'opened' });
  } else if (entry.kind === 'note') {
    await copyText(entry.body || entry.title || '');
    if (entry.status === 'received') await putHistory({ id: itemId, status: 'copied' });
  } else if (isWaitingFile(entry)) {
    await putHistory({ id: itemId, status: 'downloading', attempts: 0 });
    await sync();
  } else if (entry.kind === 'file' && entry.downloadId != null) {
    b.downloads.show(entry.downloadId);
  }
}

// --- helpers ------------------------------------------------------------------------------

/** Name of one of our devices, from a cache refreshed at most every 10 minutes. */
async function deviceName(cfg, deviceId) {
  if (!deviceId) return null;
  const { deviceCache } = await b.storage.local.get('deviceCache');
  let cache = deviceCache;
  if (!cache || Date.now() - cache.at > 600_000 || !cache.names[deviceId]) {
    try {
      const devices = await client(cfg)('/v1/devices');
      cache = { at: Date.now(), names: Object.fromEntries(devices.map((d) => [d.id, d.name])) };
      await b.storage.local.set({ deviceCache: cache });
    } catch {
      return null;
    }
  }
  return cache.names[deviceId] ?? null;
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return 'Link'; }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

// Last, so every module-level binding above is initialized.
start();
