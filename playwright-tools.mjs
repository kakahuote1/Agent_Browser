import { guardBrowserLaunch } from './edge-launch-policy.mjs';
import { BrowserRestriction } from './browser-restrictions.mjs';
import { execFile, fork, spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';

import { scenarioSchema } from './spec.mjs';
import { scratchRoot } from './chrome-runtime.mjs';
const browserNames = ['edge', 'chrome', 'chromium', 'firefox', 'webkit'];
const worker = fileURLToPath(new URL('./playwright-worker.mjs', import.meta.url));
const desktopLauncher = fileURLToPath(new URL('./playwright-desktop.py', import.meta.url));
const tempRoot = scratchRoot;
const runtime = fileURLToPath(new URL('./', import.meta.url));

export const playwrightTool = {
  name: 'agent_browser_cross_browser',
  description:
    'Run a declarative scenario or a trusted Playwright function in fresh headless browsers. A scenario can compare two URLs, mock requests, apply device presets and audit React, WCAG and Web Vitals. Pass multiple browsers to run the same test across engines. The function receives (page, { browser, context, playwright, browserName }). This executes local JavaScript with the current user permissions.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      browsers: {
        type: 'array',
        minItems: 1,
        maxItems: browserNames.length,
        uniqueItems: true,
        items: { type: 'string', enum: browserNames },
        description: 'Browser names to test. Defaults to Chromium.',
      },
      scenario: scenarioSchema,
      code: { type: 'string', description: 'A trusted function expression such as async (page) => { ... }.' },
      filename: {
        type: 'string',
        description: 'A local file with a function expression or a default-exported function.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1000,
        maximum: 90000,
        description: 'Overall time budget for all selected browsers.',
      },
    },
  },
};

function alive(child) {
  return child.exitCode === null && child.signalCode === null;
}

async function stop(child, send) {
  if (!alive(child)) return;
  send({ type: 'cancel' }, () => {});
  await Promise.race([new Promise((done) => child.once('exit', done)), pause(1800)]);
  if (!alive(child) || !child.pid) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise((done) => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, () =>
        done(),
      );
    });
  }
  if (alive(child)) child.kill();
}

async function runBrowser(browserName, script, deadline, signal) {
  signal?.throwIfAborted();
  if (deadline <= Date.now())
    return { browser: browserName, ok: false, error: 'The test time budget expired.' };
  await mkdir(tempRoot, { recursive: true });
  const parent = await realpath(tempRoot);
  const stage = await mkdtemp(join(parent, 'agent-browser-playwright-'));
  try {
    return await runWorker(browserName, script, deadline, stage, signal);
  } finally {
    const actual = await realpath(stage).catch(() => null);
    if (actual === stage && dirname(actual) === parent) {
      await rm(actual, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  }
}

async function runWorker(browserName, script, deadline, stage, signal) {
  signal?.throwIfAborted();
  // Native Windows WebKit can activate a window even when launched headless.
  const separateDesktop = process.platform === 'win32' && browserName === 'webkit';
  const options = {
    windowsHide: true,
    env: { ...process.env, TEMP: stage, TMP: stage, TMPDIR: stage },
  };
  const child = separateDesktop
    ? spawn(
        process.env.AGENT_BROWSER_PYTHON ?? 'python',
        ['-I', '-X', 'utf8', desktopLauncher, process.execPath, worker, '--stdio'],
        { ...options, stdio: ['pipe', 'pipe', 'ignore'] },
      )
    : fork(worker, [], { ...options, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const send = separateDesktop
    ? (message, done) => child.stdin.write(JSON.stringify(message) + '\n', done)
    : (message, done) => child.send(message, done);
  const lines = separateDesktop ? createInterface({ input: child.stdout }) : undefined;
  child.stdin?.on('error', () => {});
  let timer;
  let cancel;
  try {
    const result = await new Promise((resolve, reject) => {
      cancel = () => reject(new Error('The Playwright test was canceled.'));
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => reject(new Error('The Playwright script timed out.')), deadline - Date.now());
      child.once('error', reject);
      child.once(separateDesktop ? 'close' : 'exit', (code) => {
        reject(new Error('The Playwright worker exited before returning a result (code ' + code + ').'));
      });
      const receive = (message) => {
        if (message?.type === 'result') resolve(message.result);
      };
      if (lines)
        lines.on('line', (line) => {
          if (line.startsWith('playwright-result:')) {
            try {
              receive(JSON.parse(line.slice('playwright-result:'.length)));
            } catch (error) {
              reject(error);
            }
          }
        });
      else child.on('message', receive);
      send({ type: 'run', browserName, runtime, stage, script }, (error) => {
        if (error) reject(error);
      });
    });
    return { browser: browserName, ...result };
  } catch (error) {
    await stop(child, send);
    return { browser: browserName, ok: false, error: error.message };
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
    lines?.close();
  }
}

export async function runPlaywright(args, signal) {
  const browsers = args.browsers ?? ['chromium'];
  if (
    !Array.isArray(browsers) ||
    !browsers.length ||
    browsers.length > browserNames.length ||
    browsers.some((name) => !browserNames.includes(name)) ||
    new Set(browsers).size !== browsers.length
  ) {
    throw new Error('Choose distinct browsers from edge, chrome, chromium, firefox, and webkit.');
  }
  for (const browser of browsers) guardBrowserLaunch(browser);
  const code = typeof args.code === 'string' && args.code.trim() ? args.code : undefined;
  const filename = typeof args.filename === 'string' && args.filename.trim() ? args.filename : undefined;
  if ([code, filename, args.scenario].filter(Boolean).length !== 1)
    throw Error('Provide exactly one of code, filename and scenario.');
  if (args.scenario) {
    (await import('./scenario.mjs')).validateScenario(args.scenario);
    if (args.scenario.serviceWorkers === 'allow' && args.scenario.serviceWorkersApproved !== true) {
      throw new BrowserRestriction('scenario.service_workers');
    }
  }
  const timeoutMs = args.timeoutMs ?? 30000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 90000) {
    throw new Error('timeoutMs must be between 1000 and 90000.');
  }
  const script = args.scenario
    ? { scenario: args.scenario }
    : code
      ? { code }
      : { filename: isAbsolute(filename) ? filename : resolve(filename) };
  const deadline = Date.now() + timeoutMs;
  const results = [];
  for (let index = 0; index < browsers.length; index += 2) {
    results.push(
      ...(await Promise.all(
        browsers.slice(index, index + 2).map((name) => runBrowser(name, script, deadline, signal)),
      )),
    );
  }
  const comparisons = [];
  if (args.scenario && results.length > 1) {
    const { compareImages } = await import('./scenario.mjs');
    const reference = results[0];
    for (const run of results.slice(1)) {
      const checks = [];
      for (const [index, page] of (run.value?.pages ?? []).entries()) {
        const base = reference.value?.pages[index];
        if (!base) continue;
        const mismatch = page.checks
          .filter((c, i) => c.passed !== base.checks[i]?.passed)
          .map((c) => c.index);
        const visual =
          base.final && page.final
            ? await compareImages(
                base.final,
                page.final,
                join(dirname(page.final), 'engines-' + page.variant + '.png'),
              )
            : undefined;
        checks.push({ variant: page.variant, mismatch, visual });
      }
      comparisons.push({ baseline: reference.browser, browser: run.browser, checks });
    }
  }
  return { ok: results.every((r) => r.ok), results, ...(comparisons.length && { comparisons }) };
}
