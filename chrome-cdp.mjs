import { get } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { chromeEndpoint } from './chrome-runtime.mjs';
const timeout = 8000;

// Discovery is local-only. A fresh loopback connection avoids stale keepalive
// sockets and system HTTP proxies. Bound both response headers and body.
function readJson(endpoint, path, signal) {
  return new Promise((resolve, reject) => {
    const request = get(endpoint + path, { agent: false, signal }, async response => {
      try {
        if (response.statusCode !== 200) {
          response.destroy();
          throw Object.assign(Error('DevTools HTTP ' + response.statusCode), {
            permanent: response.statusCode >= 300 && response.statusCode < 400,
          });
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 16 * 1024 * 1024) throw Error('DevTools response too large.');
          chunks.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

async function discover(endpoint, signal) {
  const { webSocketDebuggerUrl } = await readJson(endpoint, '/json/version', signal);
  if (!webSocketDebuggerUrl) throw Error('Chrome has not published its browser socket.');
  const address = URL.parse(webSocketDebuggerUrl);
  if (!address || address.origin !== 'ws:' + endpoint.slice('http:'.length) ||
      address.username || address.password || !address.pathname.startsWith('/devtools/browser/')) {
    throw Object.assign(Error('Unexpected Agent Chrome debugger endpoint.'), { permanent: true });
  }
  return address.href;
}

// Only retry discovery, handshakes and the read-only version probe. A command
// may already have run when its reply is lost, so never resubmit it here.
async function retryConnection(open, timeoutMs, signal) {
  signal?.throwIfAborted();
  const endpoint = await chromeEndpoint();
  const until = Date.now() + timeoutMs;
  let cause;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await wait(Math.min(attempt * 120, Math.max(0, until - Date.now())), undefined, { signal });
    signal?.throwIfAborted();
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    const deadline = AbortSignal.timeout(Math.ceil(remaining / (3 - attempt)));
    const attemptSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      return await open(endpoint, attemptSignal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error.permanent) throw error;
      cause = error;
    }
  }
  throw Object.assign(Error('Chrome DevTools is not responding at ' + endpoint +
    '. Check the dedicated Chrome debugging port and retry. The browser may still be open.', { cause }), {
    code: 'CHROME_UNREACHABLE',
  });
}

export function debuggerEndpoint(timeoutMs = timeout, signal) {
  return retryConnection(discover, timeoutMs, signal);
}

export function readProtocol(signal) {
  return retryConnection((endpoint, attempt) => readJson(endpoint, '/json/protocol', attempt), timeout, signal);
}

export function connectChrome(onEvent, signal, timeoutMs = timeout) {
  return retryConnection(async (endpoint, attempt) => {
    const identity = await discover(endpoint, attempt);
    const active = await connectCdp(identity, onEvent, attempt);
    try {
      await active.send('Browser.getVersion', {}, undefined, timeoutMs, attempt);
      return active;
    } catch (error) {
      active.socket.close();
      throw error;
    }
  }, timeoutMs, signal);
}

export async function connectCdp(identity, onEvent, signal) {
  signal?.throwIfAborted();
  const socket = new WebSocket(identity);
  await new Promise((resolve, reject) => {
    function finish(error) {
      clearTimeout(timer);
      socket.removeEventListener('open', opened);
      socket.removeEventListener('error', failed);
      socket.removeEventListener('close', failed);
      signal?.removeEventListener('abort', aborted);
      if (error) {
        socket.close();
        reject(error);
      } else {
        resolve();
      }
    }
    const opened = () => finish();
    const failed = () => finish(new Error('Could not connect to Agent Chrome.'));
    const aborted = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error('Agent Chrome connection timed out.')), timeout);
    socket.addEventListener('open', opened);
    socket.addEventListener('error', failed);
    socket.addEventListener('close', failed);
    signal?.addEventListener('abort', aborted, { once: true });
  });
  return new CdpConnection(socket, onEvent, identity);
}

class CdpConnection {
  #nextId = 0;
  #pending = new Map();

  constructor(socket, onEvent, identity) {
    this.socket = socket;
    this.identity = identity;
    socket.addEventListener('message', ({ data }) => {
      if (!this.connected) return;
      const message = JSON.parse(data);
      if (message.id === undefined) {
        onEvent(message);
        return;
      }
      const finish = this.#pending.get(message.id);
      if (message.error) {
        finish?.(new Error(message.error.message));
      } else {
        finish?.(null, message.result);
      }
    });
    socket.addEventListener('close', () => {
      for (const finish of this.#pending.values()) finish(new Error('Agent Chrome disconnected.'));
    });
  }

  get connected() {
    return this.socket.readyState === WebSocket.OPEN;
  }

  async responsive(signal) {
    if (!this.connected) return false;
    try {
      await this.send('Browser.getVersion', {}, undefined, 1500, signal);
      return true;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  async send(method, params = {}, sessionId, requestTimeout = timeout, signal) {
    signal?.throwIfAborted();
    if (!this.connected) throw new Error('Agent Chrome disconnected.');
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        this.#pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        if (error) reject(error);
        else resolve(result);
      };
      const aborted = () => finish(signal.reason);
      const timer = setTimeout(() => finish(new Error(method + ' timed out.')), requestTimeout);
      this.#pending.set(id, finish);
      signal?.addEventListener('abort', aborted, { once: true });
      try {
        this.socket.send(JSON.stringify({ id, method, params, sessionId }));
      } catch (error) {
        finish(error);
      }
    });
  }
}
