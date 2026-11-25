import { guardBrowserLaunch } from './edge-launch-policy.mjs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

let browser;
let launching;
let stopping = false;
const targets = {
  edge: { engine: 'chromium', channel: 'msedge' },
  chrome: { engine: 'chromium', channel: 'chrome' },
  chromium: { engine: 'chromium' },
  firefox: { engine: 'firefox' },
  webkit: { engine: 'webkit' },
};

async function scriptFunction(script, runtimeRequire) {
  const filename = script.filename ?? resolve('agent-browser-playwright.js');
  const source = (script.code ?? (await readFile(filename, 'utf8'))).replace(/^\uFEFF/, '');
  let compile;
  try {
    compile = new Function(
      'require',
      '__filename',
      '__dirname',
      'module',
      'exports',
      'return (' + source.trim().replace(/;\s*$/, '') + '\n);',
    );
  } catch (error) {
    if (!script.filename) throw error;
    return (await import(pathToFileURL(filename).href)).default;
  }
  const scriptRequire = createRequire(filename);
  const require = (name) => (name === 'playwright' ? runtimeRequire(name) : scriptRequire(name));
  const module = { exports: {} };
  return compile(require, filename, dirname(filename), module, module.exports);
}

function output(value) {
  if (value === undefined) return null;
  try {
    const serialized = JSON.stringify(value, (_key, item) =>
      typeof item === 'bigint' ? item.toString() : item,
    );
    if (serialized !== undefined && Buffer.byteLength(serialized) <= 196608) return JSON.parse(serialized);
  } catch {}
  return {
    summary: inspect(value, { depth: 4, maxArrayLength: 80, maxStringLength: 10000 }).slice(0, 48000),
  };
}

async function cleanup() {
  if (launching) await launching.catch(() => {});
  if (browser) {
    const active = browser;
    browser = undefined;
    await active.close().catch(() => {});
  }
}

async function run({ browserName, runtime, stage, script }) {
  guardBrowserLaunch(browserName);
  const target = targets[browserName];
  if (!target) throw new Error('Unsupported browser.');
  const runtimeRequire = createRequire(join(runtime, 'package.json'));
  const playwright = runtimeRequire('playwright');
  const launch = target.channel ? { channel: target.channel } : {};
  launching = playwright[target.engine]
    .launch({ ...launch, headless: true, downloadsPath: stage })
    .then((active) => {
      browser = active;
      return active;
    });
  await launching;
  launching = undefined;
  if (stopping) throw new Error('The Playwright worker was canceled.');
  if (script.scenario) {
    const { runScenario } = await import('./scenario.mjs');
    const value = await runScenario(browser, browserName, script.scenario);
    return { ok: value.ok, engine: target.engine, version: browser.version(), value };
  }
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const task = await scriptFunction(script, runtimeRequire);
  if (typeof task !== 'function')
    throw new Error('The Playwright script must be a function or default-export a function.');
  const version = browser.version();
  return {
    ok: true,
    engine: target.engine,
    version,
    value: output(await task(page, { browser, context, playwright, browserName })),
  };
}

let started = false;
async function cancel() {
  if (stopping) return;
  stopping = true;
  await cleanup();
  process.exit(1);
}
async function receive(message, reply) {
  if (message.type === 'cancel') {
    await cancel();
    return;
  }
  if (message.type !== 'run' || started) return;
  started = true;
  let result;
  try {
    result = await run(message);
  } catch (error) {
    result = { ok: false, error: error?.message ?? String(error) };
  } finally {
    if (!stopping) await cleanup();
  }
  if (!stopping) {
    reply({ type: 'result', result }, () => process.exit(result.ok ? 0 : 1));
  }
}

if (process.argv.includes('--stdio')) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) =>
    receive(JSON.parse(line), (reply, done) => {
      process.stdout.write('playwright-result:' + JSON.stringify(reply) + '\n', done);
    }),
  );
  lines.on('close', cancel);
} else {
  process.on('disconnect', cancel);
  process.on('message', (message) =>
    receive(message, (reply, done) => {
      if (process.connected) process.send(reply, done);
    }),
  );
}
