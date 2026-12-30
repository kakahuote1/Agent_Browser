import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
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

  const installedRoot = join(stage, 'node_modules', manifest.name);
  const modules = (await readdir(repo)).filter(name => name.endsWith('.mjs'));
  for (const name of [...modules, manifest.bin['agent-browser-mcp'], 'README.md', 'playwright-desktop.py']) {
    const expected = await readFile(join(repo, name));
    assert.ok(expected.equals(await readFile(join(installedRoot, name))), 'Stale package file: ' + name);
  }
  const entry = join(installedRoot, manifest.bin['agent-browser-mcp']);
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
      url: 'data:text/html,' + encodeURIComponent('<!doctype html><title>Package smoke</title><h1>Portable</h1><p>Outside</p>'),
    },
  });
  const update = await call('cdp', {
    tabId,
    arguments: { method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } },
  });
  assert.equal(update.result.value, 'Package smoke');
  const scoped = await call('extract', { tabId, arguments: { selector: 'h1', mode: 'text' } });
  assert.equal(scoped.completed[0].result.text, 'Portable');
  const browser = await call('cdp', { variant: 'browser', arguments: { method: 'Browser.getVersion' } });
  assert.match(browser.userAgent, /HeadlessChrome/);
  // Attach only to the temporary headless browser started by the installed package.
  const { chrome } = await call('doctor');
  assert.equal(chrome.mode, 'managed');
  assert.equal(chrome.headless, true);
  assert.match(chrome.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const peer = new Client({ name: 'installed-attach-check', version: '1' });
  try {
    await peer.connect(new StdioClientTransport({
      command: process.execPath, args: [entry], cwd: stage, stderr: 'pipe',
      env: { ...browserTestEnv(), AGENT_BROWSER_CDP_URL: chrome.endpoint, AGENT_BROWSER_STAGING: scratch },
    }));
    const attached = (operation, args, tabId, variant) => peer.callTool({
      name: 'agent_browser_action', arguments: { operation, tabId, variant, arguments: args },
    });
    const opened = await attached('tabs', { action: 'open', url: 'about:blank' });
    assert.equal(opened.isError, undefined, opened.content[0].text);
    const { tabId: owned, hidden } = JSON.parse(opened.content[0].text);
    assert.equal(hidden, true);
    const info = await attached('cdp', { method: 'Target.getTargetInfo' }, owned);
    const { targetId, url, title } = JSON.parse(info.content[0].text).targetInfo;
    assert.equal(url, 'about:blank');
    assert.doesNotMatch(title, /about:blank#/);
    const history = await attached('cdp', { method: 'Page.getNavigationHistory' }, owned);
    for (const entry of JSON.parse(history.content[0].text).entries)
      assert.doesNotMatch(entry.url + entry.title, /about:blank#/);
    const win = await attached('cdp', { method: 'Browser.getWindowForTarget', params: { targetId } }, undefined, 'browser');
    assert.equal(win.isError, true);
    assert.match(win.content[0].text, /window not found|no browser window/i);
    const env = await attached('environment', {}, owned);
    assert.equal(JSON.parse(env.content[0].text).visibility, 'hidden');
    const blocked = await attached('cdp', { method: 'Browser.close' }, undefined, 'browser');
    assert.equal(blocked.structuredContent?.code, 'CHROME_LIFECYCLE_PROTECTED');
    assert.equal((await attached('tabs', { action: 'close' }, owned)).isError, undefined);
    const temporary = await attached('tabs', { action: 'open', url: 'about:blank', disposable: true });
    assert.equal(temporary.isError, undefined, temporary.content[0].text);
    const task = JSON.parse(temporary.content[0].text);
    assert.equal(task.hidden, true);
    assert.equal(task.disposable, true);
    const infoReply = await attached('cdp', { method: 'Target.getTargetInfo' }, task.tabId);
    const target = JSON.parse(infoReply.content[0].text).targetInfo;
    assert.equal((await attached('tabs', { action: 'close' }, task.tabId)).isError, undefined);
    const inspect = method => call('cdp', { variant: 'browser', arguments: { method } });
    for (let i = 0; i < 50; i++) {
      const { browserContextIds } = await inspect('Target.getBrowserContexts');
      if (!browserContextIds.includes(target.browserContextId)) break;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.ok(!(await inspect('Target.getBrowserContexts')).browserContextIds.includes(target.browserContextId));
    assert.ok(!(await inspect('Target.getTargets')).targetInfos.some(item => item.targetId === target.targetId));
    const shot = await attached('tabs', { action: 'open', renderMode: 'minimized',
      url: 'data:text/html,<title>Screenshot check</title><h1>Capture</h1>' });
    assert.equal(shot.isError, undefined, shot.content[0].text);
    const rendered = JSON.parse(shot.content[0].text).tabId;
    const screenshot = await attached('screenshot', {}, rendered, 'advanced');
    assert.ok(screenshot.content.some(item => item.type === 'image' && item.data.length > 100));
    assert.equal((await attached('tabs', { action: 'close' }, rendered)).isError, undefined);
  } finally {
    await peer.close();
  }
  assert.equal((await call('cdp', {
    tabId, arguments: { method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } },
  })).result.value, 'Package smoke');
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
