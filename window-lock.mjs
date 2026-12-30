import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

// Serialize explicit minimized-window closes across MCP processes so two
// connections cannot count each other's closing windows as the survivor.
export async function withWindowLock(cdp, fn) {
  const key = URL.parse(cdp.identity)?.pathname ?? cdp.identity;
  const name = 'agent-browser-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + name :
    process.platform === 'linux' ? '\0' + name : join(tmpdir(), name + '.sock');
  const deadline = Date.now() + 5000;
  for (;;) {
    const gate = createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        gate.once('error', reject);
        gate.listen({ path, exclusive: true }, resolve);
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || Date.now() >= deadline)
        throw Error('Cannot acquire the Chrome task window lock.', { cause: error });
      await wait(40);
      continue;
    }
    try {
      return await fn();
    } finally {
      await new Promise(resolve => gate.close(resolve));
    }
  }
}
