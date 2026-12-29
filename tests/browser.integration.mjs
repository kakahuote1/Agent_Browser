import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserTestEnv } from './browser-env.mjs';

const { PNG } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
const entry = fileURLToPath(new URL('../main.mjs', import.meta.url));
const staging = fileURLToPath(new URL('../tmp/', import.meta.url));
async function connectClient(t, decide) {
  const client = new Client(
    { name: 'agent-browser-regression', version: '1' },
    { capabilities: decide ? { elicitation: { form: {} } } : {} },
  );
  if (decide) client.setRequestHandler(ElicitRequestSchema, decide);
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry], stderr: 'pipe', env: browserTestEnv() }),
  );
  t.after(() => client.close());
  return client;
}

async function connect(t, decide) {
  const client = await connectClient(t, decide);
  return async (operation, options = {}) => {
    const result = await client.callTool({
      name: 'agent_browser_action',
      arguments: { operation, ...options },
    });
    if (result.isError) throw new Error(result.content[0].text);
    return result.content[0].text;
  };
}

test('full browser CDP attaches to an independently opened background target and reads its events', async (t) => {
  const action = await connect(t);
  const send = async (method, params = {}, sessionId) => JSON.parse(await action('cdp', {
    variant: 'browser',
    arguments: { method, params, ...(sessionId && { sessionId }) },
  }));

  assert.match((await send('Browser.getVersion')).product, /Chrome/);
  // On a shared endpoint keep the independent fixture owned by a second MCP client.
  const peer = process.env.AGENT_BROWSER_CDP_URL ? await connect(t) : undefined;
  const fixture = peer && JSON.parse(await peer('tabs', { arguments: { action: 'open', url: 'about:blank' } }));
  const { targetId } = peer
    ? JSON.parse(await peer('cdp', { tabId: fixture.tabId, arguments: { method: 'Target.getTargetInfo' } })).targetInfo
    : await send('Target.createTarget', { url: 'about:blank', background: true, focus: false });
  try {
    const managedTabs = JSON.parse(await action('tabs', { arguments: { action: 'list' } }));
    assert.deepEqual(managedTabs.tabs, []);
    assert.equal((await send('Target.getTargetInfo', { targetId })).targetInfo.targetId, targetId);
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    const read = async (after) => JSON.parse(await action('cdp', {
      variant: 'events',
      arguments: { method: 'Runtime.consoleAPICalled', sessionId, after },
    }));
    const before = await read(0);
    const evaluated = await send('Runtime.evaluate', {
      expression: 'console.log("agent-browser-raw-fixture"); document.visibilityState',
      returnByValue: true,
    }, sessionId);
    const { chrome } = JSON.parse(await action('doctor'));
    if (chrome.headless) {
      assert.match((await send('Browser.getVersion')).userAgent, /HeadlessChrome/);
    } else {
      assert.equal(evaluated.result.value, 'hidden');
    }
    const recorded = await read(before.nextCursor);
    assert.equal(recorded.connected, true);
    assert.ok(recorded.events.some(({ params }) => params.args[0].value === 'agent-browser-raw-fixture'));
    assert.equal((await read(recorded.nextCursor)).events.length, 0);

    const waiting = send('Runtime.evaluate', {
      expression: 'new Promise(resolve => { globalThis.finishFixture = resolve; console.log("fixture-ready"); })',
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    try {
      let ready = false;
      for (let i = 0; i < 20 && !ready; i++) {
        const result = await read(recorded.nextCursor);
        ready = result.events.some(({ params }) => params.args[0].value === 'fixture-ready');
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(ready);
      await send('Runtime.evaluate', { expression: 'globalThis.finishFixture(42)' }, sessionId);
      assert.equal((await waiting).result.value, 42);
    } finally {
      await waiting.catch(() => {});
    }

    const disconnected = JSON.parse(await action('cdp', { variant: 'disconnect' }));
    assert.equal(disconnected.connected, false);
    await assert.rejects(send('Runtime.enable', {}, sessionId), /session expired/);
    assert.equal((await send('Target.getTargetInfo', { targetId })).targetInfo.targetId, targetId);
  } finally {
    if (peer) await peer('tabs', { tabId: fixture.tabId, arguments: { action: 'close' } });
    else await send('Target.closeTarget', { targetId });
  }
});

test('task tab CDP discovers and runs formerly restricted methods without approval', async (t) => {
  const prompts = [];
  const action = await connect(t, (request) => {
    prompts.push(request.params.message);
    return { action: 'decline' };
  });
  const { tabId } = JSON.parse(await action('tabs', {
    arguments: {
      action: 'open',
      url: 'about:blank',
      policy: { actions: ['snapshot'] },
    },
  }));
  const evaluate = () => action('cdp', {
    tabId,
    arguments: {
      method: 'Runtime.evaluate',
      params: {
        expression: 'globalThis.executionCount = (globalThis.executionCount ?? 0) + 1',
        returnByValue: true,
      },
    },
  });
  try {
    const catalog = JSON.parse(await action('cdp', {
      variant: 'protocol',
      arguments: { query: 'Runtime.evaluate', includeSchemas: true },
    }));
    assert.equal(catalog.authorizationRequired, false);
    assert.equal(catalog.commands[0].method, 'Runtime.evaluate');
    assert.ok(catalog.commands[0].parameters.some(({ name }) => name === 'expression'));

    const blocked = JSON.parse(await action('cdp', {
      variant: 'protocol',
      arguments: { blockedOnly: true },
    }));
    if (process.env.AGENT_BROWSER_CDP_URL)
      assert.ok(blocked.commands.some(c => c.method === 'Browser.close' && c.blocked));
    else assert.equal(blocked.total, 0);
    assert.equal(JSON.parse(await evaluate()).result.value, 1);
    assert.equal(JSON.parse(await evaluate()).result.value, 2);
    await assert.rejects(
      action('cdp', { tabId, arguments: { method: 'Bogus.command' } }),
      /Bogus\.command.*wasn't found/i,
    );
    assert.deepEqual(prompts, []);
  } finally {
    await action('tabs', { tabId, arguments: { action: 'close' } });
  }
});

test('a blocked workflow action returns its restriction without launching a confirmation form', async (t) => {
  const prompts = [];
  const action = await connect(t, (request) => {
    prompts.push(request.params.message);
    return { action: 'accept' };
  });
  const href = 'https://example.invalid/';
  const html = '<a href="' + href + '" target="_blank">fixture popup</a>';
  const { tabId } = JSON.parse(await action('tabs', {
    arguments: { action: 'open', url: 'data:text/html,' + encodeURIComponent(html) },
  }));
  try {
    await assert.rejects(action('click', { tabId, arguments: { locator: { css: 'a' } } }), (error) => {
      const data = JSON.parse(error.message);
      assert.equal(data.code, 'AUTHORIZATION_REQUIRED');
      assert.equal(data.restriction.id, 'workflow.popup');
      assert.equal(data.authorization.status, 'chat_required');
      assert.equal(data.phase, 'pending');
      return true;
    });
    const direct = JSON.parse(await action('cdp', {
      tabId,
      arguments: { method: 'Runtime.evaluate', params: { expression: '1 + 1', returnByValue: true } },
    }));
    assert.equal(direct.result.value, 2);
    const { tabs } = JSON.parse(await action('tabs', { arguments: { action: 'list' } }));
    assert.equal(tabs.length, 1);
    assert.deepEqual(prompts, []);
  } finally {
    await action('tabs', { tabId, arguments: { action: 'close' } });
  }
});

test('a service worker scenario waits for chat approval without requesting a confirmation form', async (t) => {
  let visits = 0;
  const site = createServer((request, response) => {
    visits += 1;
    if (request.url === '/sw.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      return response.end('self.addEventListener("install", () => self.skipWaiting());');
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    return response.end('<body>starting<script>navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => document.body.textContent = "worker ready");</script></body>');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => { site.closeAllConnections(); site.close(); });

  const prompts = [];
  const client = await connectClient(t, (request) => {
    prompts.push(request.params.message);
    return { action: 'accept' };
  });
  const run = (approved = false) => client.callTool({
    name: 'agent_browser_cross_browser',
    arguments: {
      browsers: ['chromium'],
      scenario: {
        urls: ['http://127.0.0.1:' + site.address().port],
        serviceWorkers: 'allow',
        ...(approved && { serviceWorkersApproved: true }),
        checks: [{ selector: 'body', contains: 'worker ready' }],
      },
    },
  });
  const blocked = await run();
  assert.equal(blocked.structuredContent.code, 'AUTHORIZATION_REQUIRED');
  assert.equal(blocked.structuredContent.authorization.status, 'chat_required');
  assert.equal(blocked.structuredContent.restriction.id, 'scenario.service_workers');
  assert.equal(visits, 0);
  const allowed = await run(true);
  assert.equal(allowed.isError, undefined, allowed.content[0].text);
  assert.ok(JSON.parse(allowed.content[0].text).ok);
  assert.ok(visits > 0);
  const visitsAfterApproval = visits;
  assert.equal((await run()).structuredContent.code, 'AUTHORIZATION_REQUIRED');
  assert.equal(visits, visitsAfterApproval);
  assert.deepEqual(prompts, []);
});

test('background screenshot is the owned page, with diagnostic and action calls using the same ID', async (t) => {
  const action = await connect(t);
  await mkdir(staging, { recursive: true });
  const stage = await mkdtemp(join(staging, 'capture-'));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const fixture = '<style>html{background:linear-gradient(to right,white 25%,rgb(217,23,193) 25% 75%,black 75%)}</style><title>agent-browser-paint</title>';
  const { tabId } = JSON.parse(
    await action('tabs', {
      arguments: { action: 'open', url: 'data:text/html,' + encodeURIComponent(fixture) },
    }),
  );
  try {
    const { chrome } = JSON.parse(await action('doctor'));
    const { visibility } = JSON.parse(await action('environment', { tabId }));
    assert.ok((chrome.headless ? ['hidden', 'visible'] : ['hidden']).includes(visibility));
    assert.match(
      await action('evaluate', { tabId, arguments: { function: '()=>document.title' } }),
      /agent-browser-paint/,
    );
    const outputPath = join(stage, 'capture.png');
    await action('screenshot', { tabId, arguments: { outputPath } });
    const png = PNG.sync.read(await readFile(outputPath));
    // Chrome can apply the monitor's color profile. Verify the unique spatial pattern and all three channels.
    for (const [fraction, expected] of [[0.125,[255,255,255]],[0.5,[217,23,193]],[0.875,[0,0,0]]]) {
      const i = 4 * (Math.floor(png.height / 2) * png.width + Math.floor(png.width * fraction));
      const actual = [...png.data.subarray(i, i + 3)];
      assert.ok(actual.every((value,channel)=>Math.abs(value-expected[channel])<=18), 'Unexpected color band '+actual);
    }
    await action('evaluate', {
      tabId, arguments: { function: "()=>{document.documentElement.style.background='white'}" },
    });
    const diffPath = join(stage, 'diff.png');
    const { completed } = JSON.parse(await action('screenshot', {
      tabId, variant: 'diff', arguments: { baselinePath: outputPath, outputPath: diffPath },
    }));
    assert.ok(completed[0].result.changedPercent > 65 && completed[0].result.changedPercent < 85);
    const diff = PNG.sync.read(await readFile(diffPath));
    assert.equal(diff.width, png.width);
    assert.deepEqual([...diff.data.subarray(4 * Math.floor(diff.width / 2), 4 * Math.floor(diff.width / 2) + 4)], [255, 44, 68, 255]);
  } finally {
    await action('tabs', { tabId, arguments: { action: 'close' } });
  }
});

test('filtered and incremental snapshots preserve owned references until navigation', async (t) => {
  const action = await connect(t);
  const fixture = '<main><p>description</p><button onclick="this.textContent=\'Saved\'">Save</button>' +
    '<input type="checkbox" aria-label="Sync"></main><button>Outside</button>';
  const url = 'data:text/html,' + encodeURIComponent(fixture);
  const { tabId } = JSON.parse(await action('tabs', { arguments: { action: 'open', url } }));
  const snap = async (since) => JSON.parse(await action('snapshot', {
    tabId, arguments: { selector: 'main', interactive: true, ...(since && { since }) },
  })).completed[0].result;
  try {
    const before = await snap();
    assert.deepEqual(before.nodes.map(node => node.name), ['Save', 'Sync']);
    const { ref } = before.nodes[0];
    const unchanged = await snap(before.revision);
    assert.equal(unchanged.kind, 'unchanged');
    await action('click', { tabId, arguments: { locator: { ref } } });
    const change = await snap(before.revision);
    assert.equal(change.kind, 'delta');
    assert.deepEqual(change.change.nodes.map(({ name, ref }) => ({ name, ref })), [{ name: 'Saved', ref }]);
    await action('click', { tabId, arguments: { locator: { ref: before.nodes[1].ref } } });
    const checked = await snap(change.revision);
    assert.equal(checked.kind, 'delta');
    assert.equal(checked.change.nodes[0].state.checked, true);
    await action('navigate', { tabId, arguments: { url: url + encodeURIComponent('<button>new</button>') } });
    assert.equal((await snap(checked.revision)).kind, 'full');
    await assert.rejects(action('click', { tabId, arguments: { locator: { ref } } }), /expired snapshot/);
  } finally {
    await action('tabs', { tabId, arguments: { action: 'close' } });
  }
});

test('network captures task traffic, filters by status, and writes a metadata-only redacted HAR', async (t) => {
  const action = await connect(t);
  const server = createServer((request, response) => {
    if (request.url.startsWith('/entry')) {
      response.writeHead(302, { Location: '/private-demo-secret?secret=demo-query' });
      return response.end();
    }
    response.writeHead(418, { 'Content-Type': 'text/html', 'Set-Cookie': 'test=demo-cookie' });
    response.end('<p>demo-body</p>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await mkdir(staging, { recursive: true });
  const stage = await mkdtemp(join(staging, 'har-'));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const { tabId } = JSON.parse(await action('tabs', { arguments: { action: 'open', url: 'about:blank', disposable: true } }));
  const network = async (variant, args) => JSON.parse(await action('network', { tabId, variant, arguments: args }));
  try {
    await network('start');
    const origin = 'http://127.0.0.1:' + server.address().port;
    await action('navigate', { tabId, arguments: { url: origin + '/entry?secret=demo-original' } });
    const recorded = await network('stop');
    assert.equal(recorded.recording, false);
    const results = await network('log', { hostname: '127.0.0.1', status: 418, resourceType: 'document' });
    assert.equal(results.entries.length, 1);
    assert.equal(results.entries[0].url, origin + '/');
    assert.equal(results.entries[0].status, 418);
    await network('export', { outputPath: join(stage, 'network.har'), resourceType: 'Document' });
    const harText = await readFile(join(stage, 'network.har'), 'utf8');
    assert.doesNotMatch(harText, /demo-(secret|query|cookie|body|original)/);
    const { log } = JSON.parse(harText);
    assert.equal(log.version, '1.2');
    assert.deepEqual(log.entries.map(({ response }) => response.status), [302, 418]);
    assert.ok(log.entries.every(({ request, response }) =>
      !request.headers.length && !response.headers.length && !response.cookies.length));
  } finally {
    await action('tabs', { tabId, arguments: { action: 'close' } });
  }
});

test('a timed-out retained script releases only its own browser', async (t) => {
  const action = await connect(t);
  const run = (instance, code, timeoutMs) =>
    action('script', { session: 'isolated', instance, arguments: { code, ...(timeoutMs ? { timeoutMs } : {}) } });
  try {
    await run('kept', "async page=>{await page.setContent('<title>retained</title>')}");
    await run('expired', 'async page=>page.title()');
    await assert.rejects(run('expired', 'async ()=>new Promise(()=>{})', 1000), /timed out/);
    assert.match(await run('kept', 'async page=>page.title()'), /retained/);
    assert.doesNotMatch(await run('expired', 'async page=>page.title()'), /retained/);
  } finally {
    for (const instance of ['kept', 'expired']) await action('close_session', { session: 'isolated', instance });
  }
});

test('the isolated Playwright snapshot hides secrets without rewriting its installed dependency', async (t) => {
  const action = await connect(t);
  const before = await readFile(createRequire(import.meta.url).resolve('playwright-core/lib/coreBundle'), 'utf8');
  const input = {
    session: 'isolated',
    instance: 'snapshot-guard',
    arguments: {
      code: `async (page) => await page.setContent('<input type="password" aria-label="Password" value="private-test-pass"><input autocomplete="one-time-code" aria-label="OTP" value="private-test-otp">')`,
    },
  };
  try {
    await action('script', input);
    const snapshot = await action('snapshot', { session: input.session, instance: input.instance });
    assert.match(snapshot, /Password/);
    assert.match(snapshot, /OTP/);
    assert.doesNotMatch(snapshot, /private-test-(pass|otp)/);
    const after = await readFile(createRequire(import.meta.url).resolve('playwright-core/lib/coreBundle'), 'utf8');
    assert.equal(after, before);
  } finally {
    await action('close_session', { session: input.session, instance: input.instance });
  }
});
