import { connectChrome } from './chrome-cdp.mjs';
import { checkCommand } from './task-window.mjs';

const maxEvents = 1024;
const maxBytes = 4 * 1024 * 1024;
let connection;
let opening;
let cursor = 0;
let droppedThrough = 0;
let bufferedBytes = 0;
const backlog = [];

function captureEvent(message) {
  const event = { cursor: ++cursor, ...message };
  const size = Buffer.byteLength(JSON.stringify(event));
  backlog.push({ event, size });
  bufferedBytes += size;
  while (backlog.length > maxEvents || bufferedBytes > maxBytes) {
    const removed = backlog.shift();
    droppedThrough = removed.event.cursor;
    bufferedBytes -= removed.size;
  }
}

export async function sendBrowserCommand({ method, params, sessionId, timeoutMs }, signal) {
  signal?.throwIfAborted();
  checkCommand(method);
  const previous = connection;
  if (previous?.connected) {
    const alive = await previous.responsive(signal);
    if (previous !== connection) throw Error('Chrome debug session expired. Reconnect to the target.');
    if (alive) return previous.send(method, params, sessionId, timeoutMs, signal);
    previous.socket.close();
    connection = undefined;
  }
  if (sessionId) throw new Error('Chrome debug session expired. Attach to the target again.');
  if (!opening) {
    const controller = new AbortController();
    const pending = { controller };
    pending.promise = connectChrome(captureEvent, controller.signal)
      .then((active) => {
        if (controller.signal.aborted) {
          active.socket.close();
          controller.signal.throwIfAborted();
        }
        connection = active;
        return active;
      })
      .finally(() => {
        if (opening === pending) opening = undefined;
      });
    opening = pending;
  }
  const active = await opening.promise;
  return active.send(method, params, undefined, timeoutMs, signal);
}

export function browserEvents({ after = 0, method, sessionId, limit = 25 }) {
  const events = [];
  let nextCursor = Math.min(Math.max(after, droppedThrough), cursor);
  for (const { event } of backlog) {
    if (event.cursor <= nextCursor) continue;
    nextCursor = event.cursor;
    if (sessionId && event.sessionId !== sessionId) continue;
    if (method && event.method !== method && !(method.endsWith('.') && event.method.startsWith(method))) {
      continue;
    }
    events.push(event);
    if (events.length === limit) break;
  }
  return {
    events,
    nextCursor,
    dropped: after < droppedThrough,
    connected: Boolean(connection?.connected),
  };
}

export function disconnectBrowserCdp() {
  opening?.controller.abort(new Error('Browser CDP connection closed.'));
  opening = undefined;
  connection?.socket.close();
  connection = undefined;
  backlog.length = 0;
  bufferedBytes = 0;
  droppedThrough = cursor;
  return { connected: false };
}
