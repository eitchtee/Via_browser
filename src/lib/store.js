// Everything the extension keeps lives in storage.local:
//   config   server, device token and id, username, device name, cached limits, settings
//   history  received items, newest first
//   sent     pushes sent from this browser, newest first, with the error if one failed
//   pending  downloads in flight: { [downloadId]: { itemId, size, attempts } }
import { b } from './browser.js';

export const DEFAULT_SETTINGS = {
  askWhereToSave: false,
  autoOpenLinks: true,
  openLinksInBackground: false,
  autoCopyText: true,
};

const HISTORY_LIMIT = 200;
const SENT_LIMIT = 500; // keep only the newest 500 sent pushes
// Chrome gives storage.local 10 MB, and every write fails once it is full.
const HISTORY_BYTES = 4_000_000;
const SENT_BYTES = 3_000_000;

const HANDLED_LIMIT = 500;

/** Change a stored value. The background and the popup overlap, so each change takes a lock. */
function update(key, fallback, change) {
  return navigator.locks.request(`via-${key}`, async () => {
    const { [key]: value = fallback } = await b.storage.local.get(key);
    const next = change(value);
    await b.storage.local.set({ [key]: next });
    return next;
  });
}

/** The newest entries that fit both limits, and always at least one. */
function newest(entries, limit, maxBytes) {
  const encoder = new TextEncoder();
  let bytes = 0;
  const end = entries.slice(0, limit).findIndex((e, i) => {
    bytes += encoder.encode(JSON.stringify(e)).length;
    return i > 0 && bytes > maxBytes;
  });
  return entries.slice(0, end < 0 ? limit : end);
}

export async function getConfig() {
  const { config = {} } = await b.storage.local.get('config');
  return { ...config, settings: { ...DEFAULT_SETTINGS, ...config.settings } };
}

export async function updateConfig(patch) {
  await update('config', {}, (config) => ({ ...config, ...patch }));
  return getConfig();
}

/** Forget the account. The next person to use this browser must not see what was sent. */
export async function signOut() {
  await b.storage.local.remove(['handled', 'pending', 'deviceCache', 'history', 'sent']);
  return updateConfig({ token: null, deviceId: null });
}

export async function updateSettings(patch) {
  const cfg = await getConfig();
  return updateConfig({ settings: { ...cfg.settings, ...patch } });
}

export async function getHistory() {
  const { history = [] } = await b.storage.local.get('history');
  return history;
}

/** Insert or update an entry by item id. */
export async function putHistory(entry) {
  await update('history', [], (history) => {
    const i = history.findIndex((h) => h.id === entry.id);
    if (i >= 0) history[i] = { ...history[i], ...entry };
    else history.unshift(entry);
    return newest(history, HISTORY_LIMIT, HISTORY_BYTES);
  });
}

export async function clearHistory() {
  await update('history', [], () => []);
}

export async function getSent() {
  const { sent = [] } = await b.storage.local.get('sent');
  return sent;
}

export async function addSent(entry) {
  await update('sent', [], (sent) => newest([entry, ...sent], SENT_LIMIT, SENT_BYTES));
}

/** The server's PushStatus as kept in a sent entry, each delivery named as at send time. */
export function sentStatus(entry, status) {
  const names = Object.fromEntries(entry.to.map((id, i) => [id, entry.toLabels[i]]));
  return {
    pushId: status.id,
    expiresAt: status.expires_at,
    deliveries: status.deliveries.map((d) => ({ ...d, label: d.recipient ? `@${d.recipient}` : names[d.device_id] ?? d.device_id })),
  };
}

/** Re-fetch the status of unexpired pushes that still have an unacked delivery. */
export async function refreshSent(api) {
  const now = Date.now();
  const open = (await getSent()).filter((e) => e.pushId && Date.parse(e.expiresAt) > now
    && e.deliveries?.some((d) => d.state === 'pending' || d.state === 'delivered'));
  const fresh = {};
  await Promise.all(open.map(async (e) => {
    try { fresh[e.id] = sentStatus(e, await api(`/v1/pushes/${e.pushId}`)); } catch { /* 404 or offline: keep the last known state */ }
  }));
  if (!Object.keys(fresh).length) return;
  await update('sent', [], (sent) => sent.map((e) => (fresh[e.id] ? { ...e, ...fresh[e.id] } : e)));
}

export async function clearSent() {
  await update('sent', [], () => []);
}

export async function getPending() {
  const { pending = {} } = await b.storage.local.get('pending');
  return pending;
}

export async function addPending(downloadId, entry) {
  await update('pending', {}, (pending) => ({ ...pending, [downloadId]: entry }));
}

export async function dropPending(downloadId) {
  await update('pending', {}, ({ [downloadId]: _, ...rest }) => rest);
}

export async function getHandled() {
  const { handled = [] } = await b.storage.local.get('handled');
  return handled;
}

export async function markHandled(id) {
  await update('handled', [], (handled) => (handled.includes(id) ? handled : [...handled, id].slice(-HANDLED_LIMIT)));
}
