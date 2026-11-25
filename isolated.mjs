import { guardBrowserLaunch } from './edge-launch-policy.mjs';
import './protect-snapshot.mjs';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const { tools } = createRequire(import.meta.url)('playwright-core/lib/coreBundle');
const capabilities = ['pdf', 'vision', 'devtools'];
const definitions = tools.filteredTools({ capabilities });
const schemas = new Map(definitions.map((tool) => [tool.schema.name, tool.schema.inputSchema]));
const sessions = new Map();
const outputRoot = process.env.AGENT_BROWSER_OUTPUT ?? join(tmpdir(), 'agent-browser-output');
let outputDirectory;

export function schema(name) {
  return schemas.get(name).toJSONSchema({ io: 'input' });
}

async function sessionDirectory(key) {
  await mkdir(outputRoot, { recursive: true });
  outputDirectory ??= mkdtemp(join(outputRoot, 'run-')).catch((error) => {
    outputDirectory = undefined;
    throw error;
  });
  return join(await outputDirectory, key);
}

async function launch(key, session, roots) {
  // Both session types try Edge first. Reject before creating a profile or entering fallback.
  guardBrowserLaunch('edge');
  const outputDir = await sessionDirectory(key);
  const config = await tools.resolveCLIConfigForMCP(
    {
      browser: 'msedge',
      isolated: true,
      headless: true,
      outputDir,
      caps: capabilities,
    },
    {},
  );
  const options = { ...config.browser.launchOptions, host: '127.0.0.1', timeout: 15000 };
  let server;
  let engine = 'edge';
  try {
    server = await chromium.launchServer(options);
  } catch (error) {
    if (session !== 'isolated') throw error;
    delete options.channel;
    server = await chromium.launchServer(options);
    engine = 'chromium';
  }
  try {
    const root = (await roots()).find((item) => item.uri.startsWith('file:'));
    const worker = new Worker(new URL('./isolated-worker.mjs', import.meta.url), {
      workerData: {
        endpoint: server.wsEndpoint(),
        config,
        cwd: root ? fileURLToPath(root.uri) : process.cwd(),
      },
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    // Keep unexpected worker failures local. The supervisor owns the actual browser even if a script hangs.
    const live = { worker, server, engine, busy: false, lastUsed: Date.now() };
    worker.on('error', (error) => {
      live.error = error;
    });
    worker.on('exit', () => {
      live.exited = true;
      void server.close().catch(() => {});
    });
    return live;
  } catch (error) {
    await server.close();
    throw error;
  }
}

async function close(key) {
  const entry = sessions.get(key);
  sessions.delete(key);
  if (!entry) return;
  const live = await entry;
  await Promise.allSettled([live.server.close(), live.worker.terminate()]);
}

// The caller serializes each named session. Other sessions and discovery stay responsive.
function request(live, name, args, signal, timeout) {
  signal.throwIfAborted();
  if (live.error || live.exited) throw live.error ?? new Error('The isolated browser stopped.');
  return new Promise((resolve, reject) => {
    const { worker } = live;
    const finish = (fn, value) => {
      clearTimeout(timer);
      worker.off('message', message);
      worker.off('error', fail);
      worker.off('exit', exited);
      signal.removeEventListener('abort', abort);
      fn(value);
    };
    const fail = (error) => finish(reject, error);
    const exited = () => fail(new Error('The isolated browser worker stopped.'));
    const abort = () => fail(new Error('Action canceled. The affected isolated session was closed.'));
    const message = (reply) => (reply.error ? fail(new Error(reply.error)) : finish(resolve, reply.value));
    const timer = setTimeout(
      () => fail(new Error('Action timed out. The affected isolated session was closed.')),
      timeout,
    );
    worker.once('message', message);
    worker.once('error', fail);
    worker.once('exit', exited);
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker.postMessage({ name, args });
    } catch (error) {
      fail(error);
    }
  });
}

export async function run(name, args, session, instance, signal, roots) {
  const key = session + '/' + instance;
  if (name === 'browser_close') {
    await close(key);
    return { content: [{ type: 'text', text: '{"closed":true}' }] };
  }
  if (!sessions.has(key)) {
    if (sessions.size >= 8)
      throw new Error('Close an idle isolated browser before opening another (limit 8).');
    sessions.set(key, launch(key, session, roots));
  }
  let live;
  try {
    live = await sessions.get(key);
  } catch (error) {
    sessions.delete(key);
    throw error;
  }
  live.busy = true;
  const timeout = args.timeoutMs ?? 90000;
  delete args.timeoutMs;
  try {
    const response = await request(live, name, args, signal, timeout);
    return { ...response, _meta: { ...response._meta, engine: live.engine, instance } };
  } catch (error) {
    await close(key);
    throw error;
  } finally {
    live.lastUsed = Date.now();
    live.busy = false;
  }
}

export async function reapIdle(idleMs) {
  const closed = [];
  for (const [key, entry] of [...sessions]) {
    const session = await entry.catch(() => null);
    if (session && !session.busy && sessions.get(key) === entry && Date.now() - session.lastUsed >= idleMs) {
      closed.push(key);
      await close(key);
    }
  }
  return { closed, remaining: sessions.size };
}

export async function shutdown() {
  await Promise.allSettled([...sessions.keys()].map(close));
}
