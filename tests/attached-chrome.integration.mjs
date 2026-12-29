import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserTestEnv } from './browser-env.mjs';

async function start(endpoint = '') {
  const client = new Client({ name: 'attached-chrome-regression', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../main.mjs', import.meta.url))],
    env: { ...browserTestEnv(), AGENT_BROWSER_CDP_URL: endpoint, AGENT_BROWSER_HEADLESS: 'true' },
    stderr: 'pipe',
  }));
  async function call(operation, args = {}, tabId, variant) {
    const reply = await client.callTool({
      name: 'agent_browser_action', arguments: { operation, arguments: args, tabId, variant },
    });
    if (reply.isError) throw Object.assign(Error(reply.content[0].text), { code: reply.structuredContent?.code });
    if (operation === 'screenshot') return reply.content.some(item => item.type === 'image' && item.data.length > 100);
    return reply.structuredContent ?? JSON.parse(reply.content[0].text);
  }
  const send = (method, params = {}, sessionId) => call('cdp', { method, params, sessionId }, undefined, 'browser');
  const target = async tabId => (await call('cdp', { method: 'Target.getTargetInfo' }, tabId)).targetInfo;
  const open = async (url = 'about:blank') => {
    const { tabId, background } = await call('tabs', { action: 'open', url, background: false });
    assert.equal(background, true);
    return { tabId, ...await target(tabId) };
  };
  return { send, call, open, target, stop: () => client.close() };
}

// This relay connects only to the temporary MCP-managed loopback endpoint.
// Closing it interrupts DevTools without killing the browser or its pages.
async function relayTo(endpoint) {
  const sockets = new Set();
  let upstream = new URL(endpoint);
  const server = createServer(client => {
    const remote = connect(Number(upstream.port), '127.0.0.1');
    for (const socket of [client, remote]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        client.destroy();
        remote.destroy();
      });
    }
    client.pipe(remote).pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const drop = () => { for (const socket of sockets) socket.destroy(); };
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    drop,
    switchTo(other) { upstream = new URL(other); drop(); },
    stop() { drop(); server.close(); },
  };
}

async function eventually(check) {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await wait(40);
  }
  assert.fail('Timed out waiting for the expected targets');
}

test('attached Chrome isolates task windows, protects other tabs and survives cleanup', { timeout: 90000 }, async t => {
  // The controller creates a new headless profile even if a real endpoint is configured.
  const owner = await start();
  t.after(() => owner.stop());
  assert.match((await owner.send('Browser.getVersion')).userAgent, /HeadlessChrome/);
  const { chrome } = await owner.call('doctor');
  assert.equal(chrome.mode, 'managed');
  assert.equal(chrome.headless, true);
  assert.match(chrome.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pages = async () => (await owner.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
  const windowOf = targetId => owner.send('Browser.getWindowForTarget', { targetId });
  const fixture = await owner.open('data:text/html,<title>keep</title>');
  const original = await windowOf(fixture.targetId);
  const initial = (await pages()).map(p => p.targetId).sort();
  const relay = await relayTo(chrome.endpoint);
  t.after(() => relay.stop());
  const agent = await start(relay.url);
  try {
    const first = await agent.open();
    const second = await agent.open('data:text/html,' + encodeURIComponent('<title>task</title><a href="data:text/html,fixture">fixture</a>'));
    const isolated = await windowOf(first.targetId);
    assert.notEqual(isolated.windowId, original.windowId);
    assert.equal(isolated.bounds.windowState, 'minimized');
    assert.deepEqual(await windowOf(second.targetId), isolated);
    assert.deepEqual(await windowOf(fixture.targetId), original);
    assert.equal(first.browserContextId, fixture.browserContextId);
    assert.equal(first.url, 'about:blank');
    const followed = (await agent.call('tabs', { action: 'follow', locator: { css: 'a' } }, second.tabId)).completed[0].result;
    assert.deepEqual(await windowOf((await agent.target(followed.tabId)).targetId), isolated);
    await agent.call('tabs', { action: 'close' }, followed.tabId);
    relay.drop();
    await eventually(async () => (await agent.call('tabs', { action: 'list' })).tabs.every(t => t.connected === false));
    assert.equal((await agent.target(first.tabId)).targetId, first.targetId);
    assert.equal((await agent.target(second.tabId)).targetId, second.targetId);
    assert.equal((await agent.call('doctor')).chrome.running, true);
    relay.drop();
    await eventually(async () => (await agent.call('tabs', { action: 'list' })).tabs.every(t => t.connected === false));
    assert.equal(await agent.call('screenshot', {}, second.tabId, 'advanced'), true);
    assert.deepEqual(await windowOf(second.targetId), isolated);
    const { commands } = await agent.call('cdp', { blockedOnly: true }, undefined, 'protocol');
    assert.ok(commands.some(c => c.method === 'Browser.close'));
    const protectedCall = { code: 'CHROME_LIFECYCLE_PROTECTED' };
    await assert.rejects(agent.send('Target.closeTarget', { targetId: fixture.targetId }), protectedCall);
    await assert.rejects(agent.call('cdp', { method: 'Page.close' }, first.tabId), protectedCall);
    await assert.rejects(agent.send('Target.createTarget', { url: 'about:blank' }), protectedCall);
    await assert.rejects(agent.send('Browser.close'), protectedCall);
    assert.equal((await agent.call('cdp', {}, undefined, 'disconnect')).connected, false);
    assert.ok((await agent.send('Browser.getVersion')).product);
    await agent.call('tabs', { action: 'close' }, first.tabId);
    assert.equal((await agent.target(second.tabId)).targetId, second.targetId);
    await agent.call('tabs', { action: 'release' }, second.tabId);
    relay.drop();
    await assert.rejects(agent.target(second.tabId), { code: 'HANDLE_INVALID' });
    assert.equal((await agent.call('tabs', { action: 'recover' }, second.tabId)).reconnected, true);
    assert.equal((await agent.target(second.tabId)).targetId, second.targetId);
    const snapshot = await agent.call('snapshot', { interactive: true }, second.tabId);
    assert.equal(snapshot.ok, true);
    relay.drop();
    await eventually(async () => (await agent.call('tabs', { action: 'list' })).tabs[0].connected === false);
    await agent.call('tabs', { action: 'close' }, second.tabId);
    const forShutdown = await agent.open();
    assert.notEqual((await windowOf(forShutdown.targetId)).windowId, original.windowId);
  } finally {
    await agent.stop();
  }
  await eventually(async () => JSON.stringify((await pages()).map(p => p.targetId).sort()) === JSON.stringify(initial));
  assert.equal((await owner.target(fixture.tabId)).title, 'keep');
  assert.deepEqual(await windowOf(fixture.targetId), original);

  const takeover = await start(chrome.endpoint);
  let released, anchor;
  try {
    released = await takeover.open('data:text/html,<title>released</title>');
    anchor = (await pages()).find(t => t.url.startsWith('about:blank#agent-browser-window-'));
    const { sessionId } = await owner.send('Target.attachToTarget', { targetId: anchor.targetId, flatten: true });
    await owner.send('Page.navigate', { url: 'data:text/html,<title>user</title>' }, sessionId);
    await eventually(async () => (await pages()).some(t => t.targetId === anchor.targetId && t.title === 'user'));
    await takeover.call('tabs', { action: 'release' }, released.tabId);
    const other = await takeover.open();
    assert.notEqual((await windowOf(other.targetId)).windowId, (await windowOf(anchor.targetId)).windowId);
  } finally {
    await takeover.stop();
  }
  const remaining = await pages();
  assert.ok(remaining.some(t => t.targetId === anchor.targetId && t.title === 'user'));
  assert.ok(remaining.some(t => t.targetId === released.targetId && t.title === 'released'));
  for (const { targetId } of [anchor, released]) await owner.send('Target.closeTarget', { targetId });
  await eventually(async () => (await pages()).length === initial.length);

  const last = await start(chrome.endpoint);
  try {
    const only = await last.open();
    // Drop the simulated user's pages via the controller, leaving just the task window.
    for (const targetId of initial) await owner.send('Target.closeTarget', { targetId });
    await eventually(async () => (await pages()).every(p => !initial.includes(p.targetId)));
    await last.call('tabs', { action: 'close' }, only.tabId);
    await eventually(async () => (await pages()).every(p => p.targetId !== only.targetId));
  } finally {
    await last.stop();
  }
  const survivor = await pages();
  assert.equal(survivor.length, 1);
  assert.equal((await windowOf(survivor[0].targetId)).bounds.windowState, 'minimized');
  assert.equal((await owner.call('doctor')).chrome.endpoint, chrome.endpoint);

  // Same debugging port, new browser identity. Never bind the old handle to the replacement.
  const replacement = await start();
  t.after(() => replacement.stop());
  assert.match((await replacement.send('Browser.getVersion')).userAgent, /HeadlessChrome/);
  const next = (await replacement.call('doctor')).chrome;
  assert.equal(next.mode, 'managed');
  const switching = await start(relay.url);
  try {
    const old = await switching.open();
    relay.switchTo(next.endpoint);
    await eventually(async () => (await switching.call('tabs', { action: 'list' })).tabs[0].connected === false);
    await assert.rejects(switching.target(old.tabId), { code: 'HANDLE_INVALID' });
    assert.deepEqual((await switching.call('tabs', { action: 'list' })).tabs, []);
    assert.notEqual((await switching.open()).targetId, old.targetId);
    assert.ok((await pages()).some(t => t.targetId === old.targetId));
  } finally {
    await switching.stop();
  }
});
