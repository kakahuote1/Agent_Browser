import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserTestEnv } from './browser-env.mjs';
import { createServer as http } from 'node:http';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

async function start(endpoint = '', stage) {
  const client = new Client({ name: 'attached-chrome-regression', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../main.mjs', import.meta.url))],
    env: { ...browserTestEnv(), AGENT_BROWSER_CDP_URL: endpoint, AGENT_BROWSER_HEADLESS: 'true',
      ...(stage && { AGENT_BROWSER_STAGING: stage }) },
    stderr: 'pipe',
  }));
  async function call(operation, args = {}, tabId, variant) {
    const reply = await client.callTool({
      name: 'agent_browser_action', arguments: { operation, arguments: args, tabId, variant },
    });
    if (reply.isError) throw Object.assign(Error(reply.content[0].text), { code: reply.structuredContent?.code });
    if (operation === 'screenshot' && variant === 'advanced')
      return reply.content.some(item => item.type === 'image' && item.data.length > 100);
    if (reply.structuredContent) return reply.structuredContent;
    try { return JSON.parse(reply.content[0].text); } catch { return reply.content[0].text; }
  }
  const send = (method, params = {}, sessionId) => call('cdp', { method, params, sessionId }, undefined, 'browser');
  const target = async tabId => (await call('cdp', { method: 'Target.getTargetInfo' }, tabId)).targetInfo;
  const open = async (url = 'about:blank') => {
    const { tabId, background, hidden } = await call('tabs', { action: 'open', url, background: false });
    assert.equal(background, true);
    if (endpoint) assert.equal(hidden, true);
    return { tabId, ...await target(tabId) };
  };
  return { send, call, open, target, stop: () => client.close() };
}

// This relay connects only to the temporary MCP-managed loopback endpoint.
// Closing it interrupts DevTools without killing the browser or its pages.
async function relayTo(endpoint) {
  const sockets = new Set();
  const channels = new Set();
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
    client.once('data', packet => {
      if (packet.toString().startsWith('GET /devtools/browser/')) channels.add(client);
    });
    client.on('close', () => channels.delete(client));
    client.pipe(remote).pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const drop = () => { for (const socket of sockets) socket.destroy(); };
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    drop,
    channels,
    dropOne(client) { assert.ok(channels.has(client)); client.destroy(); },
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

async function setup(t) {
  const host = await start();
  t.after(() => host.stop());
  assert.match((await host.send('Browser.getVersion')).userAgent, /HeadlessChrome/);
  const { chrome } = await host.call('doctor');
  assert.equal(chrome.mode, 'managed');
  assert.equal(chrome.headless, true);
  assert.match(chrome.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pages = async () => (await host.send('Target.getTargets')).targetInfos
    .filter(t => t.type === 'page' && !t.subtype).map(t => t.targetId).sort();
  const windowOf = targetId => host.send('Browser.getWindowForTarget', { targetId });
  const exists = async targetId => {
    try { return (await host.send('Target.getTargetInfo', { targetId })).targetInfo.targetId === targetId; }
    catch (error) { if (/No target|not found/i.test(error.message)) return false; throw error; }
  };
  const fixture = await host.open('data:text/html,<title>keep</title>');
  const initial = await pages();
  const original = await windowOf(fixture.targetId);
  const intact = async () => {
    assert.deepEqual(await pages(), initial);
    assert.deepEqual(await windowOf(fixture.targetId), original);
    assert.equal((await host.target(fixture.tabId)).title, 'keep');
  };
  return { host, endpoint: chrome.endpoint, pages, windowOf, exists, fixture, intact, initial };
}

test('closing a disposable task preserves the original browser, user windows and other clients',
  { timeout: 55000 }, async t => {
    const { host, endpoint, fixture, intact, exists } = await setup(t);
    assert.notEqual(new URL(endpoint).port, '9223');
    const peer = await start(endpoint);
    t.after(() => peer.stop());
    const other = await start(endpoint);
    t.after(() => other.stop());
    const live = await other.open('data:text/html,<title>other client</title>');
    const before = (await host.send('Target.getBrowserContexts')).browserContextIds;
    const { tabId } = await peer.call('tabs', {
      action: 'open', url: 'data:text/html,<title>private</title>', disposable: true,
    });
    const owned = await peer.target(tabId);
    assert.notEqual(owned.browserContextId, fixture.browserContextId);
    assert.equal(owned.title, 'private');
    await peer.call('tabs', { action: 'close' }, tabId);
    await eventually(async () => !(await host.send('Target.getBrowserContexts')).browserContextIds.includes(owned.browserContextId));
    assert.equal(await exists(owned.targetId), false, 'hidden target outlived its context');
    assert.deepEqual((await host.send('Target.getBrowserContexts')).browserContextIds, before);
    assert.equal((await other.target(live.tabId)).title, 'other client');
    await intact();
  });

test('disposable downloads end with their creator, actions channel or MCP, without losing user pages',
  { timeout: 90000 }, async t => {
    const { host, endpoint, exists, intact, windowOf } = await setup(t);
    assert.notEqual(new URL(endpoint).port, '9223');
    const dir = await mkdtemp(join(browserTestEnv().AGENT_BROWSER_STAGING, 'disposable-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const server = http((req, res) => {
      if (req.url === '/file') {
        res.writeHead(200, { 'Content-Disposition': 'attachment; filename="test.txt"' });
        return res.end('downloaded');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>local</title><a href="/child">follow</a>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = 'http://127.0.0.1:' + server.address().port;
    const contexts = async () => (await host.send('Target.getBrowserContexts')).browserContextIds.sort();
    const original = await contexts();
    for (const mode of ['owner', 'actions', 'exit', 'all']) {
      const stage = await mkdtemp(join(dir, mode + '-'));
      const relay = await relayTo(endpoint);
      const peer = await start(relay.url, stage);
      try {
        const first = await peer.call('tabs', { action: 'open', url, disposable: true });
        assert.equal(first.hidden, true);
        const a = await peer.target(first.tabId);
        await assert.rejects(windowOf(a.targetId), /window not found|no browser window/i);
        const download = await peer.call('download', {
          url: url + '/file', outputPath: join(dir, mode + '.txt'), fileCheck: { minBytes: 10 },
        }, first.tabId);
        assert.equal(download.completed[0].result.bytes, 10);
        const second = (await peer.call('tabs', { action: 'follow', locator: { css: 'a' } }, first.tabId)).completed[0].result;
        const b = await peer.target(second.tabId);
        assert.notEqual(a.browserContextId, b.browserContextId);
        assert.deepEqual(await contexts(), [...original, a.browserContextId, b.browserContextId].sort());
        assert.equal(relay.channels.size, 3);
        const [actions, creator] = relay.channels;
        if (mode === 'owner') {
          relay.dropOne(creator);
          await eventually(async () => !(await contexts()).includes(a.browserContextId));
          assert.equal(await exists(a.targetId), false);
          assert.equal((await peer.target(second.tabId)).title, 'local');
          await peer.call('tabs', { action: 'close' }, second.tabId);
        } else if (mode === 'actions') relay.dropOne(actions);
        else if (mode === 'exit') await peer.stop();
        else relay.drop();
        await eventually(async () => (await contexts()).length === original.length);
        assert.deepEqual(await contexts(), original);
        assert.equal(await exists(a.targetId), false);
        assert.equal(await exists(b.targetId), false);
        await eventually(async () => !(await readdir(stage)).length);
        await intact();
      } finally {
        await peer.stop();
        relay.stop();
      }
    }
  });

test('three simultaneous clients never create UI targets or markers and cannot close each other',
  { timeout: 90000 }, async t => {
    const { host, endpoint, windowOf, exists, fixture, intact } = await setup(t);
    // Watch all creation events to catch even short-lived helper windows.
    await host.send('Target.setDiscoverTargets', { discover: true });
    const cursor = (await host.call('cdp', {}, undefined, 'events')).nextCursor;
    const [a, b, c] = await Promise.all([start(endpoint), start(endpoint), start(endpoint)]);
    try {
      const [one, two, three] = await Promise.all([
        a.open(), b.open('data:text/html,<title>peer</title><a href="data:text/html,child">follow</a>'), c.open(),
      ]);
      assert.equal(one.url, 'about:blank');
      assert.equal(two.title, 'peer');
      assert.equal(two.browserContextId, fixture.browserContextId);
      const child = (await b.call('tabs', { action: 'follow', locator: { css: 'a' } }, two.tabId)).completed[0].result;
      const followed = await b.target(child.tabId);
      for (const [client, tab] of [[a, one], [b, two], [c, three], [b, { ...followed, tabId: child.tabId }]]) {
        await assert.rejects(windowOf(tab.targetId), /window not found/i);
        const env = await client.call('environment', {}, tab.tabId);
        assert.deepEqual([env.width, env.height, env.visibility], [1280, 800, 'hidden']);
        const history = await client.call('cdp', { method: 'Page.getNavigationHistory' }, tab.tabId);
        for (const entry of history.entries) assert.doesNotMatch(entry.url + entry.title, /about:blank#/);
      }
      const events = (await host.call('cdp', { after: cursor, limit: 100 }, undefined, 'events')).events;
      const created = events.filter(e => e.method === 'Target.targetCreated').map(e => e.params.targetInfo);
      assert.ok(created.some(e => e.targetId === one.targetId));
      assert.ok(!created.some(e => e.type === 'page' || e.type === 'tab'));
      assert.ok(events.every(e => !/about:blank#|Agent Chrome ·/.test(JSON.stringify(e))));
      await intact();
      await assert.rejects(b.call('tabs', { action: 'close' }, one.tabId), { code: 'HANDLE_INVALID' });
      const protectedCall = { code: 'CHROME_LIFECYCLE_PROTECTED' };
      await assert.rejects(a.send('Target.closeTarget', { targetId: fixture.targetId }), protectedCall);
      await assert.rejects(a.call('cdp', { method: 'Page.close' }, one.tabId), protectedCall);
      await assert.rejects(a.send('Target.createTarget', { url: 'about:blank' }), protectedCall);
      await assert.rejects(a.send('Browser.close'), protectedCall);
      await a.stop();
      await eventually(async () => !await exists(one.targetId));
      assert.equal((await b.target(two.tabId)).title, 'peer');
      await b.call('tabs', { action: 'close' }, child.tabId);
      await eventually(async () => !await exists(followed.targetId));
      await c.call('tabs', { action: 'release' }, three.tabId);
      await Promise.all([b.stop(), c.stop()]);
      for (const tab of [two, three]) await eventually(async () => !await exists(tab.targetId));
      await intact();
    } finally {
      await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
    }
  });

test('a dropped actions channel retains form state, while creator loss expires the handle without replay',
  { timeout: 90000 }, async t => {
    const { host, endpoint, exists, intact } = await setup(t);
    let requests = 0;
    const server = http((req, res) => {
      if (req.url === '/form') requests++;
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      res.end('<title>Local</title><input aria-label="Name"><button>Save</button>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const seed = await host.open(origin + '/seed');
    await host.call('cdp', { method: 'Runtime.evaluate', params: { expression: 'localStorage.setItem("fixture","yes")' } }, seed.tabId);
    const relay = await relayTo(endpoint);
    t.after(() => relay.stop());
    const peer = await start(relay.url);
    t.after(() => peer.stop());
    const { tabId, targetId } = await peer.open(origin + '/form');
    const evaluate = async expression => (await peer.call('cdp', { method: 'Runtime.evaluate',
      params: { expression, returnByValue: true } }, tabId)).result.value;
    assert.equal(await evaluate('localStorage.getItem("fixture")'), 'yes');
    await peer.call('cdp', { method: 'Emulation.setDeviceMetricsOverride',
      params: { width: 640, height: 400, deviceScaleFactor: 1, mobile: false } }, tabId);
    assert.equal(await evaluate('innerWidth'), 640);
    await peer.call('cdp', { method: 'Emulation.clearDeviceMetricsOverride' }, tabId);
    assert.equal(await evaluate('innerWidth'), 1280);
    assert.equal(await evaluate('document.querySelector("input").value="draft"'), 'draft');
    const [actions, creator] = relay.channels;
    assert.equal(relay.channels.size, 2);
    relay.dropOne(actions);
    await eventually(async () => (await peer.call('tabs', { action: 'list' })).tabs[0]?.connected === false);
    assert.equal((await peer.target(tabId)).targetId, targetId);
    assert.equal(await evaluate('document.querySelector("input").value'), 'draft');
    assert.deepEqual(await evaluate('[innerWidth,innerHeight]'), [1280,800]);
    await peer.call('tabs', { action: 'release' }, tabId);
    await assert.rejects(peer.target(tabId), { code: 'HANDLE_INVALID' });
    assert.equal((await peer.call('tabs', { action: 'recover' }, tabId)).reconnected, true);
    assert.equal(await evaluate('document.querySelector("input").value'), 'draft');
    assert.equal((await peer.call('snapshot', { interactive: true }, tabId)).ok, true);
    assert.match(await peer.call('snapshot', {}, tabId, 'developer'), /Save/);
    await assert.rejects(peer.call('screenshot', {}, tabId, 'advanced'), /renderMode/);
    assert.equal(requests, 1);
    relay.dropOne(creator);
    await eventually(async () => !await exists(targetId));
    await eventually(async () => !(await peer.call('tabs', { action: 'list' })).tabs.length);
    await assert.rejects(peer.target(tabId), { code: 'HANDLE_INVALID' });
    assert.equal(requests, 1);
    await host.call('tabs', { action: 'close' }, seed.tabId);
    await intact();
  });

test('explicit screenshot tasks use a single minimized target and keep the last browser window alive',
  { timeout: 90000 }, async t => {
    const { host, endpoint, windowOf, pages, initial, intact, exists } = await setup(t);
    const relay = await relayTo(endpoint);
    t.after(() => relay.stop());
    const peer = await start(relay.url);
    t.after(() => peer.stop());
    async function open() {
      const { tabId, renderMode } = await peer.call('tabs', { action: 'open', renderMode: 'minimized',
        url: 'data:text/html,<title>Capture</title><h1>Only one</h1>' });
      assert.equal(renderMode, 'minimized');
      return { tabId, ...await peer.target(tabId) };
    }
    const first = await open();
    const win = await windowOf(first.targetId);
    assert.equal(win.bounds.windowState, 'minimized');
    assert.equal((await pages()).length, initial.length + 1);
    assert.equal(first.title, 'Capture');
    assert.equal(await peer.call('screenshot', {}, first.tabId, 'advanced'), true);
    const folder = await mkdtemp(join(browserTestEnv().AGENT_BROWSER_STAGING, 'check-capture-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const outputPath = join(folder, 'task.png');
    assert.equal((await peer.call('screenshot', { outputPath }, first.tabId)).ok, true);
    assert.ok((await stat(outputPath)).size > 100);
    assert.deepEqual(await windowOf(first.targetId), win);
    const retained = await open();
    await peer.call('tabs', { action: 'release' }, retained.tabId);
    relay.drop();
    await eventually(async () => (await peer.call('tabs', { action: 'list' })).tabs[0]?.connected === false);
    assert.equal((await peer.target(first.tabId)).targetId, first.targetId);
    await peer.call('tabs', { action: 'close' }, first.tabId);
    await eventually(async () => !await exists(first.targetId));
    assert.equal(await exists(retained.targetId), true);
    await host.send('Target.closeTarget', { targetId: retained.targetId });
    await eventually(async () => !await exists(retained.targetId));
    await intact();
    const last = await open();
    for (const targetId of initial) await host.send('Target.closeTarget', { targetId });
    await eventually(async () => (await pages()).length === 1);
    await assert.rejects(peer.call('tabs', { action: 'close' }, last.tabId), /last Chrome tab/);
    await peer.stop();
    assert.deepEqual(await pages(), [last.targetId]);
  });

test('a replacement browser at the same endpoint cannot adopt the previous hidden tab',
  { timeout: 90000 }, async t => {
    const original = await setup(t);
    const replacement = await setup(t);
    const relay = await relayTo(original.endpoint);
    t.after(() => relay.stop());
    const peer = await start(relay.url);
    t.after(() => peer.stop());
    const old = await peer.open();
    relay.switchTo(replacement.endpoint);
    await eventually(async () => !(await peer.call('tabs', { action: 'list' })).tabs.length);
    await assert.rejects(peer.target(old.tabId), { code: 'HANDLE_INVALID' });
    assert.notEqual((await peer.open()).targetId, old.targetId);
    await original.intact();
    await replacement.intact();
  });
