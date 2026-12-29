import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';
const { wsServer: WebSocketServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');

test('attached DevTools transport', { timeout: 25000 }, async t => {
  const previous = process.env.AGENT_BROWSER_CDP_URL;
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const endpoint = 'http://127.0.0.1:' + http.address().port;
  process.env.AGENT_BROWSER_CDP_URL = endpoint;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_BROWSER_CDP_URL;
    else process.env.AGENT_BROWSER_CDP_URL = previous;
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    http.closeAllConnections();
    http.close();
  });
  const { connectChrome, debuggerEndpoint, readProtocol } = await import('../chrome-cdp.mjs');
  const { sendBrowserCommand, disconnectBrowserCdp } = await import('../browser-cdp.mjs');
  const { runChrome } = await import('../chrome.mjs');
  const { checkCommand } = await import('../task-window.mjs');
  const version = { webSocketDebuggerUrl: endpoint.replace('http:', 'ws:') + '/devtools/browser/fixture' };
  let reply;
  let requests = 0;
  let handshakes = 0;
  let actions = 0;
  http.on('request', (req, res) => reply(req, res, ++requests));
  sockets.on('connection', ws => {
    if (++handshakes === 1) return ws.terminate();
    ws.on('message', data => {
      const { id, method } = JSON.parse(data);
      if (method === 'Runtime.evaluate') {
        actions++;
        return ws.terminate(); // A committed action with its reply lost.
      }
      ws.send(JSON.stringify({ id, result: { product: 'Fixture' } }));
    });
  });

  await t.test('transient HTTP failure and dropped handshake rediscover the same origin', async () => {
    reply = (_, res, n) => n === 1 ? res.writeHead(503).end() : res.end(JSON.stringify(version));
    const live = await connectChrome(() => {});
    try {
      assert.equal(live.identity, version.webSocketDebuggerUrl);
      assert.equal(requests, 3);
      assert.equal(handshakes, 2);
    } finally {
      live.socket.close();
    }
  });

  await t.test('protocol body failure is retried, redirects and foreign debugger origins are rejected', async () => {
    requests = 0;
    reply = (req, res, n) => res.end(n === 1 ? '{' : JSON.stringify({ path: req.url }));
    assert.deepEqual(await readProtocol(), { path: '/json/protocol' });
    assert.equal(requests, 2);
    requests = 0;
    reply = (_, res) => res.writeHead(302, { location: endpoint + '/unexpected' }).end();
    await assert.rejects(debuggerEndpoint(), /HTTP 302/);
    reply = (_, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/other' }));
    await assert.rejects(debuggerEndpoint(), /Unexpected/);
    assert.equal(requests, 2);
  });

  await t.test('timeout covers a stalled response body and cancellation stops retries', async () => {
    requests = 0;
    reply = (_, res) => res.write('{');
    const start = Date.now();
    await assert.rejects(debuggerEndpoint(600), { code: 'CHROME_UNREACHABLE' });
    assert.ok(Date.now() - start < 2500);
    const controller = new AbortController();
    reply = () => controller.abort(Error('cancelled'));
    await assert.rejects(debuggerEndpoint(8000, controller.signal), /cancelled/);
  });

  await t.test('doctor distinguishes unreachable DevTools from a stopped browser', async () => {
    reply = (_, res) => res.writeHead(503).end();
    const { chrome } = await runChrome('doctor', {});
    assert.equal(chrome.available, false);
    assert.equal(chrome.running, null);
    assert.equal(chrome.code, 'CHROME_UNREACHABLE');
  });

  await t.test('no replay after dispatch, no stale session reuse, next browser command reconnects', async () => {
    reply = (_, res) => res.end(JSON.stringify(version));
    try {
      await assert.rejects(sendBrowserCommand({ method: 'Runtime.evaluate' }), /disconnected/);
      await assert.rejects(sendBrowserCommand({ method: 'Page.enable', sessionId: 'expired' }), /expired/);
      assert.equal((await sendBrowserCommand({ method: 'Browser.getVersion' })).product, 'Fixture');
      assert.equal(actions, 1);
    } finally {
      disconnectBrowserCdp();
    }
  });

  await t.test('lifecycle protections include nested CDP messages while ordinary debugging stays available', () => {
    for (const method of ['Browser.close', 'Browser.crash', 'Page.crash', 'Page.close',
      'Target.closeTarget', 'Target.createTarget', 'Target.disposeBrowserContext', 'Target.sendMessageToTarget']) {
      assert.throws(() => checkCommand(method), { code: 'CHROME_LIFECYCLE_PROTECTED' });
    }
    for (const method of ['Browser.getVersion', 'Target.attachToTarget', 'Runtime.evaluate']) checkCommand(method);
  });

  await t.test('closing leaves moved tabs and restored windows untouched', async () => {
    const { TaskWindow } = await import('../task-window.mjs');
    for (const [windowId, windowState] of [[8, 'minimized'], [7, 'normal']]) {
      const cdp = { async send(method, { targetId }) {
        assert.equal(method, 'Browser.getWindowForTarget');
        assert.equal(targetId, 'ours');
        return { windowId, bounds: { windowState } };
      } };
      await assert.rejects(new TaskWindow().close(cdp, 'ours', 7), /left open/);
    }
  });

  await t.test('unsupported minimized windows fail before opening a task URL', async () => {
    const { TaskWindow } = await import('../task-window.mjs');
    const cdp = { async send(method, params) {
      switch (method) {
        case 'Target.createTarget':
          assert.match(params.url, /^about:blank#/);
          assert.equal(params.newWindow, true);
          assert.equal(params.windowState, 'minimized');
          assert.equal(params.background, true);
          assert.equal(params.focus, false);
          return { targetId: 'blank' };
        case 'Browser.getWindowForTarget': return { windowId: 1, bounds: { windowState: 'normal' } };
        case 'Target.getTargets': return { targetInfos: [{ type: 'page', targetId: 'blank' }] };
        default: assert.fail('Unexpected command: ' + method);
      }
    } };
    await assert.rejects(new TaskWindow().open(cdp), /minimized task window/);
  });
});
