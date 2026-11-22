import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import manifest from '../package.json' with { type: 'json' };
import { browserTestEnv } from '../tests/browser-env.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const tarball = join(repo, 'dist', manifest.name + '-' + manifest.version + '.tgz');
const tmp = join(repo, 'tmp');
await mkdir(tmp, { recursive: true });
const parent = await realpath(tmp);
const stage = await mkdtemp(join(parent, 'package-'));
const client = new Client({ name: 'standalone-package-check', version: '1' });

try {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run npm run test:package.');
  const installed = spawnSync(process.execPath, [
    npm, 'install', '--no-audit', '--no-fund', '--omit=dev', '--prefix', stage, tarball,
  ], { cwd: stage, stdio: 'inherit', windowsHide: true });
  if (installed.error) throw installed.error;
  assert.equal(installed.status, 0, 'The tarball must install into an empty prefix.');

  const entry = join(stage, 'node_modules', manifest.name, manifest.bin['agent-browser-mcp']);
  const scratch = join(stage, 'browser');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: stage,
    stderr: 'pipe',
    env: {
      ...browserTestEnv(),
      AGENT_BROWSER_CDP_URL: '',
      AGENT_BROWSER_EXECUTABLE: '',
      AGENT_BROWSER_HEADLESS: 'true',
      AGENT_BROWSER_STAGING: scratch,
    },
  });
  const call = async (operation, args = {}) => {
    const reply = await client.callTool({
      name: 'agent_browser_action', arguments: { operation, ...args },
    });
    assert.equal(reply.isError, undefined, reply.content[0]?.text);
    return JSON.parse(reply.content[0].text);
  };
  await client.connect(transport);
  assert.equal(client.getServerVersion().version, manifest.version);
  assert.match(client.getInstructions(), /task-owned tabs/);
  assert.equal((await client.listTools()).tools.length, 4);
  const before = await call('doctor');
  assert.equal(before.chrome.mode, 'managed');
  assert.equal(before.chrome.running, false);
  assert.equal(before.healthy, true);
  const { tabId } = await call('tabs', {
    arguments: {
      action: 'open',
      url: 'data:text/html,' + encodeURIComponent('<!doctype html><title>Package smoke</title><h1>Portable</h1>'),
    },
  });
  const update = await call('cdp', {
    tabId,
    arguments: { method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } },
  });
  assert.equal(update.result.value, 'Package smoke');
  const browser = await call('cdp', { variant: 'browser', arguments: { method: 'Browser.getVersion' } });
  assert.match(browser.userAgent, /HeadlessChrome/);
  await call('tabs', { tabId, arguments: { action: 'close' } });
  await client.close();
  assert.deepEqual(await readdir(scratch), [], 'The managed browser profile must be removed on shutdown.');
  console.log('Portable tarball installed and passed the stdio browser smoke test.');
} finally {
  await client.close().catch(() => {});
  const actual = await realpath(stage);
  if (actual !== stage || dirname(actual) !== parent || !basename(actual).startsWith('package-')) {
    throw new Error('Unexpected package-test staging directory.');
  }
  await rm(actual, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
