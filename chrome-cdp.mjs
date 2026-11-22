import { chromeEndpoint } from './chrome-runtime.mjs';
const timeout = 8000;

export async function debuggerEndpoint(timeoutMs = timeout, signal) {
  signal?.throwIfAborted();
  const endpoint = await chromeEndpoint();
  let response;
  try {
    const deadline = AbortSignal.timeout(timeoutMs);
    response = await fetch(endpoint + '/json/version', {
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      redirect: 'error',
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(
      'Could not reach Chrome DevTools at ' + endpoint + '.',
      { cause: error },
    );
  }
  if (!response.ok) throw new Error('Could not reach dedicated Agent Chrome.');
  const address = new URL((await response.json()).webSocketDebuggerUrl);
  const expectedOrigin = 'ws:' + endpoint.slice('http:'.length);
  if (
    address.origin !== expectedOrigin ||
    address.username ||
    address.password ||
    !address.pathname.startsWith('/devtools/browser/')
  ) {
    throw new Error('Unexpected Agent Chrome debugger endpoint.');
  }
  return address.href;
}

export async function readProtocol(signal) {
  signal?.throwIfAborted();
  const endpoint = await chromeEndpoint();
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(endpoint + '/json/protocol', {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Agent Chrome could not provide its CDP protocol.');
  return response.json();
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
