export function watchResponse(filter) {
  let resolve;
  const done = new Promise((r) => {
    resolve = r;
  });
  const requests = new Set();
  const matches = (url) => {
    try {
      const u = new URL(url);
      return u.pathname === filter.path && (!filter.origin || u.origin === filter.origin);
    } catch {
      return false;
    }
  };
  return {
    event(method, p, session) {
      const key = session + '/' + p.requestId;
      if (method === 'Network.requestWillBeSent') {
        requests.delete(key);
        if (
          matches(p.request.url) &&
          (!filter.method || p.request.method === filter.method) &&
          requests.size < 1024
        )
          requests.add(key);
      }
      if (
        method === 'Network.responseReceived' &&
        requests.has(key) &&
        matches(p.response.url) &&
        (!filter.status || p.response.status === filter.status)
      )
        resolve();
      if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') requests.delete(key);
    },
    async wait(deadline, signal) {
      let timer, onAbort;
      try {
        signal?.throwIfAborted();
        await Promise.race([
          done,
          new Promise((_, reject) => {
            onAbort = () => reject(Error('Response wait canceled.'));
            signal?.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(
              () => reject(Error('Expected HTTP response timed out. The action was not repeated.')),
              Math.max(0, deadline - Date.now()),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}
