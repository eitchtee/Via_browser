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

export async function getConfig() {
  const { config = {} } = await b.storage.local.get('config');
  return { ...config, settings: { ...DEFAULT_SETTINGS, ...config.settings } };
}

export async function updateConfig(patch) {
  const next = { ...(await getConfig()), ...patch };
  await b.storage.local.set({ config: next });
  return next;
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
  const history = await getHistory();
  const i = history.findIndex((h) => h.id === entry.id);
  if (i >= 0) history[i] = { ...history[i], ...entry };
  else history.unshift(entry);
  await b.storage.local.set({ history: history.slice(0, HISTORY_LIMIT) });
}

export async function clearHistory() {
  await b.storage.local.set({ history: [] });
}

export async function getSent() {
  const { sent = [] } = await b.storage.local.get('sent');
  return sent;
}

export async function addSent(entry) {
  const sent = await getSent();
  await b.storage.local.set({ sent: [entry, ...sent].slice(0, SENT_LIMIT) });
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
  const sent = await getSent(); // re-read: a send may have landed while fetching
  await b.storage.local.set({ sent: sent.map((e) => (fresh[e.id] ? { ...e, ...fresh[e.id] } : e)) });
}

export async function clearSent() {
  await b.storage.local.set({ sent: [] });
}

export async function getPending() {
  const { pending = {} } = await b.storage.local.get('pending');
  return pending;
}

export async function setPending(pending) {
  await b.storage.local.set({ pending });
}
