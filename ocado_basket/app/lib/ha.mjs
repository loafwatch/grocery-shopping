// Talk to Home Assistant through the Supervisor: notifications, the status
// sensor, and listening for the IMAP and phone-reply events.

const TOKEN = process.env.SUPERVISOR_TOKEN;
const API = 'http://supervisor/core/api';
const WS = 'ws://supervisor/core/websocket';

const log = (...a) => console.log('[ocado_basket]', ...a);

export const haAvailable = () => Boolean(TOKEN);

async function api(path, body) {
  if (!TOKEN) return null;
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`Home Assistant ${path} answered HTTP ${res.status}`);
  return res.json().catch(() => null);
}

export async function callService(domain, service, data) {
  try {
    return await api(`/services/${domain}/${service}`, data);
  } catch (err) {
    log(`Couldn't call ${domain}.${service}: ${err.message}`);
    return null;
  }
}

/** Fetch a whole email through the IMAP integration's imap.fetch action. */
export async function fetchEmail(entryId, uid) {
  if (!entryId || !uid) return null;
  try {
    const r = await api('/services/imap/fetch?return_response', { entry: entryId, uid: String(uid) });
    return r?.service_response ?? r ?? null;
  } catch (err) {
    log(`Couldn't fetch the email from the IMAP integration: ${err.message}`);
    return null;
  }
}

export async function setState(entityId, state, attributes) {
  try {
    return await api(`/states/${entityId}`, { state, attributes });
  } catch (err) {
    log(`Couldn't update ${entityId}: ${err.message}`);
    return null;
  }
}

/**
 * Notify on the phone (if a notify service is set) and in HA's own
 * notifications list. `askForCode` adds a reply box to the phone notification.
 */
export async function notify(notifyService, { title, message, tag = 'ocado_basket', askForCode = false }) {
  await callService('persistent_notification', 'create', { title, message, notification_id: tag });
  const service = String(notifyService || '').trim().replace(/^notify\./, '');
  if (!service) return;
  const data = { tag };
  if (askForCode) {
    data.actions = [{ action: 'OCADO_LOGIN_CODE', title: 'Enter code', behavior: 'textInput', textInputButtonTitle: 'Send' }];
    data.ttl = 0;
    data.priority = 'high';
  }
  await callService('notify', service, { title, message, data });
}

export async function clearNotification(notifyService, tag = 'ocado_basket') {
  await callService('persistent_notification', 'dismiss', { notification_id: tag });
  const service = String(notifyService || '').trim().replace(/^notify\./, '');
  if (service) await callService('notify', service, { message: 'clear_notification', data: { tag } });
}

/** Subscribe to HA events over the websocket, reconnecting if it drops. */
export function subscribeEvents(eventTypes, onEvent, onConnected = () => {}) {
  if (!TOKEN || typeof WebSocket === 'undefined') {
    log('Home Assistant events unavailable; codes can still be typed on the add-on page.');
    onConnected(false);
    return;
  }
  let delay = 5000;
  const connect = () => {
    let id = 0;
    const ws = new WebSocket(WS);
    ws.addEventListener('message', (msg) => {
      let data;
      try { data = JSON.parse(String(msg.data)); } catch { return; }
      if (data.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: TOKEN }));
      else if (data.type === 'auth_ok') {
        delay = 5000;
        for (const event_type of eventTypes) ws.send(JSON.stringify({ id: ++id, type: 'subscribe_events', event_type }));
        log('Listening to Home Assistant for login code emails and phone replies');
        onConnected(true);
      } else if (data.type === 'auth_invalid') log('Home Assistant refused the add-on token.');
      else if (data.type === 'event' && data.event) {
        try { onEvent(data.event); } catch (err) { log('Event handler failed:', err.message); }
      }
    });
    ws.addEventListener('close', () => {
      onConnected(false);
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 300000);
    });
    ws.addEventListener('error', () => { /* close follows */ });
  };
  connect();
}
