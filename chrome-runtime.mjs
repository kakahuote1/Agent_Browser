import { guardBrowserLaunch } from './edge-launch-policy.mjs';
import './protect-snapshot.mjs';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, basename, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const scratchRoot = resolve(process.env.AGENT_BROWSER_STAGING || join(tmpdir(), 'agent-browser-mcp'));

function configuredEndpoint(input) {
  if (!input) return undefined;
  const url = new URL(input);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('AGENT_BROWSER_CDP_URL must be an HTTP loopback origin, without credentials or a path.');
  }
  return url.origin;
}

const attachedEndpoint = configuredEndpoint(process.env.AGENT_BROWSER_CDP_URL);
const executable = process.env.AGENT_BROWSER_EXECUTABLE || undefined;
const headless = process.env.AGENT_BROWSER_HEADLESS !== 'false';
let managed;
let launching;
let closing = false;

if (executable && !isAbsolute(executable)) {
  throw new Error('AGENT_BROWSER_EXECUTABLE must be an absolute path.');
}

async function removeProfile(parent, path) {
  const actual = await realpath(path).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!actual) return;
  if (actual !== path || dirname(actual) !== parent || !basename(actual).startsWith('profile-')) {
    throw new Error('Managed browser profile resolved outside its temporary directory.');
  }
  await rm(actual, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}

async function profileEndpoint(profile) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      if (/^\d+$/.test(port.trim()) && Number(port) > 0 && Number(port) < 65536) {
        return 'http://127.0.0.1:' + Number(port);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(50);
  }
  throw new Error('The managed browser did not publish a DevTools endpoint.');
}

async function startManagedBrowser() {
  const { chromium } = await import('playwright');
  const path = executable ?? chromium.executablePath();
  if (basename(path).toLowerCase() === 'msedge.exe') guardBrowserLaunch('edge');
  try {
    await access(path, constants.X_OK);
  } catch (error) {
    throw new Error(
      executable ? 'AGENT_BROWSER_EXECUTABLE could not be opened.' : 'Install Chromium with agent-browser-mcp install chromium.',
      { cause: error },
    );
  }
  await mkdir(scratchRoot, { recursive: true });
  const parent = await realpath(scratchRoot);
  const profile = await mkdtemp(join(parent, 'profile-'));
  let context;
  let cleaning;
  const clean = () => (cleaning ??= removeProfile(parent, profile));
  try {
    context = await chromium.launchPersistentContext(profile, {
      ...(executable ? { executablePath: executable } : { channel: 'chromium' }),
      headless,
      viewport: null,
      timeout: 20000,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      args: [
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        ...(headless ? ['--window-size=1280,800'] : []),
      ],
    });
    const runtime = { context, endpoint: await profileEndpoint(profile), clean };
    context.once('close', () => {
      if (managed === runtime) managed = undefined;
      // On normal shutdown the event can precede Chromium's last profile writes.
      // stopManagedBrowser waits for context.close() before removing those files.
      if (!closing) void clean().catch(error => process.stderr.write('Agent Browser profile cleanup: ' + error.message + '\n'));
    });
    managed = runtime;
    return runtime;
  } catch (error) {
    await context?.close().catch(() => {});
    await clean();
    throw error;
  }
}

export function browserMode() {
  return {
    mode: attachedEndpoint ? 'attach' : 'managed',
    endpoint: attachedEndpoint ?? managed?.endpoint ?? null,
    ...(!attachedEndpoint && { headless }),
  };
}

export async function managedBrowserAvailable() {
  const { chromium } = await import('playwright');
  try {
    await access(executable ?? chromium.executablePath(), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function chromeEndpoint() {
  if (attachedEndpoint) return attachedEndpoint;
  if (closing) throw new Error('Agent Browser is shutting down.');
  if (managed) return managed.endpoint;
  launching ??= startManagedBrowser().finally(() => { launching = undefined; });
  return (await launching).endpoint;
}

export async function stopManagedBrowser() {
  closing = true;
  await launching?.catch(() => {});
  const runtime = managed;
  if (!runtime) return;
  try {
    await runtime.context.close();
  } finally {
    await runtime.clean();
  }
}
