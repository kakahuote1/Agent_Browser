import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserTestEnv } from './browser-env.mjs';
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
async function harness(t) {
  const tmp = join(root, 'tmp');
  await mkdir(tmp, { recursive: true });
  const out = await mkdtemp(join(tmp, 'accept-'));
  const client = new Client({ name: 'product-acceptance', version: '1' });
  const env = browserTestEnv();
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(root, 'main.mjs')],
      stderr: 'pipe',
      env,
    }),
  );
  const close = [];
  const count = { save: 0, foreign: 0 };
  const body =
    '<main><h1>Orders</h1><label>Customer<input placeholder="Buyer" data-testid="customer" oninput="document.getElementById(&quot;echo&quot;).textContent=this.value"></label><output id="echo"></output><label><input id="agree" type="checkbox">Agree</label><button id="once" onclick="save()">Save</button><span id="status">Ready</span><p class="price"><b>Book</b><i>15</i></p><a id="link" target="_blank" href="/item">Details</a><input id="upload" type="file" multiple><span class="clock">12:30</span><div id="app"></div></main>';
  const scripts =
    '<script>window.addEventListener("DOMContentLoaded",()=>{if(localStorage.getItem("demo"))document.querySelector("#status").textContent=localStorage.getItem("demo")});async function save(){await fetch("/save",{method:"POST"});document.querySelector("#status").textContent="Saved"}</script>';
  const jqueryFreeApp =
    '<script src="/react.js"></script><script src="/dom.js"></script><script>function Counter(){const [n,set]=React.useState(0);return React.createElement("button",{id:"count",onClick:()=>set(n+1)},"Count "+n)}ReactDOM.createRoot(document.getElementById("app")).render(React.createElement(Counter))</script>';
  const server = createServer(async (req, res) => {
    const p = new URL(req.url, 'http://fixture').pathname;
    if (p === '/save') {
      count.save++;
      res.writeHead(201);
      return res.end('saved');
    }
    if (p === '/redirect') {
      res.writeHead(302, { Location: foreign + '/sensitive' });
      return res.end();
    }
    if (p === '/bundle.txt') {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Disposition': 'attachment; filename="bundle.txt"',
      });
      return res.end('bundle');
    }
    if (p === '/react.js' || p === '/dom.js') {
      const mod = p === '/react.js' ? 'react' : 'react-dom';
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end(
        await readFile(
          join(dirname(require.resolve(mod + '/package.json')), 'umd', mod + '.production.min.js'),
        ),
      );
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const html =
      p === '/child'
        ? '<button id="checkout" onclick="parent.document.querySelector(\'#status\').textContent=\'Frame saved\'">Checkout</button>'
        : p === '/item'
          ? '<h1>Item</h1><p class="price"><b>Pen</b><i>5</i></p>'
          : body +
            (p === '/orders' ? '<iframe id="pay" src="/child"></iframe>' : '') +
            scripts +
            (p.startsWith('/react') ? jqueryFreeApp : '') +
            (p === '/react-b'
              ? '<aside style="width:160px;height:100px;background:#080">Variant</aside>'
              : '') +
            (p === '/outside' ? '<img src="' + foreign + '/pixel"><img src="/redirect">' : '');
    res.end('<!doctype html><html lang="en"><title>Order desk</title>' + html + '</html>');
  });
  const other = createServer((_, res) => {
    count.foreign++;
    res.end('outside');
  });
  await Promise.all([server, other].map((s) => new Promise((resolve) => s.listen(0, '127.0.0.1', resolve))));
  const origin = 'http://127.0.0.1:' + server.address().port,
    foreign = 'http://127.0.0.1:' + other.address().port;
  const call = async (tool, args, allowError = false) => {
    const r = await client.callTool({ name: 'agent_browser_' + tool, arguments: args }, undefined, {
      timeout: 115000,
    });
    if (r.isError && !allowError) throw Error(r.content[0].text);
    try {
      return JSON.parse(r.content[0].text);
    } catch {
      return { ok: !r.isError, error: r.content[0].text };
    }
  };
  const act = (operation, tabId, args = {}, variant, allowError = false) =>
    call('action', { operation, tabId, arguments: args, variant }, allowError);
  const open = async (path, options = {}) => {
    const { tabId } = await act('tabs', undefined, { action: 'open', url: origin + path, ...options });
    close.push(tabId);
    return tabId;
  };
  t.after(async () => {
    for (const id of close) await act('tabs', id, { action: 'close' }, undefined, true);
    await client.close();
    for (const s of [server, other]) {
      s.closeAllConnections();
      s.close();
    }
    await rm(out, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  return { out, origin, foreign, count, call, act, open, close };
}
test('background order workflow: frames, one-shot HTTP/UI verification, files, continuation, receipts and tab boundaries', async (t) => {
  const { out, origin, count, call, act, open, close } = await harness(t);
  const id = await open('/orders', { name: 'orders' });
  const flow = (steps, options = {}) => call('workflow', { tabId: id, steps, ...options }, true);
  const action = (op, args = {}, variant) => act(op, id, args, variant);
  const { chrome } = await act('doctor');
  const expectedVisibility = chrome.headless ? ['hidden', 'visible'] : ['hidden'];
  assert.ok(expectedVisibility.includes((await action('environment')).visibility));
  assert.equal((await action('tabs', { action: 'recover' })).tabId, id);
  await action('tabs', { action: 'release' });
  assert.equal((await action('tabs', { action: 'recover' })).reconnected, true);
  const snap = (await action('snapshot', { allFrames: true, interactive: true })).completed[0].result;
  const checkout = snap.frames.flatMap((f) => f.nodes).find((n) => n.name === 'Checkout');
  assert.ok(checkout?.ref);
  await action('click', {
    locator: { ref: checkout.ref },
    expect: { locators: [{ css: '#status' }], contains: 'Frame saved' },
  });
  await action('clipboard', { value: 'Ada' }, 'write');
  await action('clipboard', { locators: [{ label: 'Customer', within: 'main' }] }, 'paste');
  await action('wait', { locator: { css: '#echo' }, contains: 'Ada' });
  const done = await flow([
    { action: 'check', locators: [{ css: '#agree' }], checked: true },
    { action: 'assert', locators: [{ css: '#agree' }], state: 'checked' },
    { action: 'scroll_to', locators: [{ testId: 'customer' }] },
    { action: 'press', locators: [{ placeholder: 'Buyer' }], key: 'Control+a' },
    {
      action: 'click',
      locators: [{ css: '#once' }],
      expect: {
        locators: [{ css: '#status' }],
        contains: 'Saved',
        response: { path: '/save', status: 201, method: 'POST' },
      },
    },
  ]);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(count.save, 1);
  const follow = (await action('tabs', { action: 'follow', locator: { css: '#link' }, tabName: 'detail' }))
    .completed[0].result;
  close.push(follow.tabId);
  const rows = await act(
    'extract',
    undefined,
    { tabIds: [id, follow.tabId], row: '.price', fields: { item: 'b', amount: 'i' } },
    'batch',
  );
  assert.deepEqual(
    rows.tabs.map((r) => r.completed[0].result.rows[0].item),
    ['Book', 'Pen'],
  );
  const path = join(out, 'recipe.json');
  await action('recipe', {}, 'record');
  await action('input', { locator: { testId: 'customer' }, value: 'private fixture' });
  await action('recipe', { outputPath: path }, 'finish');
  assert.doesNotMatch(await readFile(path, 'utf8'), /private fixture/);
  const recipe = await act('recipe', undefined, { path }, 'read');
  assert.equal(recipe.steps.length, 1);
  await action('recipe', { path, parameters: { input1: 'Bob' } }, 'run');
  await action('wait', { locator: { css: '#echo' }, contains: 'Bob' });
  const original = await action('environment');
  const presetFailed = await flow([{ action: 'wait', locators: [{ css: '#missing' }], timeoutMs: 200 }], {
    device: {
      width: 810,
      height: 630,
      timezone: 'Europe/Paris',
      locale: 'fr-FR',
      touch: true,
      colorScheme: 'dark',
    },
  });
  assert.equal(presetFailed.ok, false);
  assert.match(presetFailed.error, /locator/i);
  assert.deepEqual(await action('environment'), original);
  const failureScreenshot = join(out, 'failure.png');
  const failure = await flow(
    [
      {
        action: 'click',
        locators: [{ css: '#once' }],
        expect: { locators: [{ css: '#missing' }] },
        timeoutMs: 600,
      },
      { action: 'find', locators: [{ css: 'h1' }] },
    ],
    { failureScreenshot },
  );
  assert.equal(failure.ok, false);
  assert.equal(count.save, 2);
  assert.ok(failure.resumeToken);
  assert.ok((await stat(failureScreenshot)).size);
  const resumed = await action('continue', {
    token: failure.resumeToken,
    guard: { locators: [{ css: '#status' }], contains: 'Saved' },
  });
  assert.equal(resumed.recovered, true);
  assert.equal(resumed.completed[0].action, 'find');
  assert.equal(count.save, 2);
  const screenshot = await action('screenshot', {
    selector: 'main',
    annotate: true,
    mask: ['.clock'],
    outputPath: join(out, 'annotated.png'),
  });
  assert.ok(screenshot.completed[0].result.legend.length);
  const file = join(out, 'input.txt');
  await writeFile(file, 'sample');
  await action('upload', { locator: { css: '#upload' }, files: [path, file], fileCheck: { maxBytes: 2000 } });
  const direct = await action('download', {
    url: origin + '/bundle.txt',
    outputPath: join(out, 'signed.txt'),
    fileCheck: { sha256: createHash('sha256').update('bundle').digest('hex') },
  });
  assert.equal(direct.completed[0].result.bytes, 6);
  const bad = await act(
    'download',
    id,
    { url: origin + '/bundle.txt', outputPath: join(out, 'invalid.pdf'), fileCheck: { type: 'pdf' } },
    undefined,
    true,
  );
  assert.equal(bad.ok, false);
  assert.equal((await action('download', {}, 'progress')).state, 'failed');
  await assert.rejects(stat(join(out, 'invalid.pdf')), { code: 'ENOENT' });
  const downloadTab = await open('/item', { disposable: true });
  const downloaded = await act('download', downloadTab, {
    url: origin + '/bundle.txt',
    outputPath: join(out, 'test.txt'),
    fileCheck: { extension: '.txt', minBytes: 6 },
  });
  assert.equal(downloaded.completed[0].result.bytes, 6);
  assert.equal((await act('download', downloadTab, {}, 'progress')).state, 'completed');
  const restricted = await open('/item', { policy: { actions: ['snapshot'], outputBytes: 1024 } });
  const blocked = await act('click', restricted, { locator: { css: 'h1' } }, undefined, true);
  assert.match(blocked.error, /policy/);
  assert.equal(blocked.code, 'AUTHORIZATION_REQUIRED');
  assert.equal(blocked.restriction.id, 'tab.action_policy');
  assert.ok(expectedVisibility.includes((await action('environment')).visibility));
  const doctor = await act('doctor', undefined, { deep: true, browsers: ['chromium'] });
  assert.equal(doctor.render.ok, true);
  assert.equal(doctor.service.restartRequired, false);
});
test('isolated browser sessions can be reaped independently', async t => {
  const { call, act } = await harness(t);
  await call('action', {
    operation: 'tabs',
    session: 'isolated',
    instance: 'idle-check',
    arguments: { action: 'list' },
  });
  const reaped = await act('doctor', undefined, { idleMs: 0 }, 'reap');
  assert.ok(reaped.closed.includes('isolated/idle-check'));
});
test('real React pages in isolated engines: version and screenshot comparison, accessibility, performance and network policies', async (t) => {
  const { out, origin, count, call } = await harness(t);
  const health = await call('action', { operation: 'doctor' });
  const browserNames = health.playwright.browsers.filter(({ available }) => available).map(({ browser }) => browser);
  t.diagnostic('Scenario engines: ' + browserNames.join(', '));
  assert.ok(browserNames.includes('chromium'), 'Install Playwright Chromium before running integration tests.');
  const scenario = {
    urls: [origin + '/react-a', origin + '/react-b'],
    origins: [origin],
    device: {
      preset: 'mobile',
      colorScheme: 'dark',
      locale: 'en-US',
      timezone: 'Asia/Shanghai',
      reducedMotion: 'reduce',
    },
    scope: 'main',
    rules: [{ path: '/save', action: 'mock', status: 201, body: 'fake' }],
    steps: [
      { action: 'click', selector: '#count', condition: { selector: '#count', contains: 'Count 1' } },
      {
        action: 'click',
        selector: '#once',
        response: { path: '/save', status: 201 },
        condition: { selector: '#status', contains: 'Saved' },
      },
    ],
    checks: [{ selector: 'h1', contains: 'Orders' }],
    audit: ['react', 'accessibility', 'vitals'],
    outputDirectory: out,
    mask: ['.clock'],
    annotate: ['#count'],
    keyframes: true,
    waitMs: 150,
  };
  const result = await call('cross_browser', { browsers: browserNames, scenario, timeoutMs: 90000 }, true);
  assert.equal(
    result.ok,
    true,
    JSON.stringify(
      result.results
        ?.filter((r) => !r.ok)
        .map((r) => ({
          browser: r.browser,
          error: r.error,
          pages: r.value?.pages
            .filter((p) => !p.ok)
            .map((p) => ({
              variant: p.variant,
              failedStep: p.failedStep,
              error: p.error,
              checks: p.checks,
              failures: p.failures,
            })),
        })) ?? result,
    ),
  );
  assert.ok(
    result.results.some((run) => Object.keys(run.value.pages[0].audit.vitals.metrics).length > 0),
    'At least one engine must report measured metrics.',
  );
  assert.equal(result.comparisons?.length ?? 0, browserNames.length - 1);
  assert.equal(count.save, 0);
  for (const run of result.results) {
    assert.ok(run.version);
    assert.ok(run.value.comparison.visual.changedPixels > 0, JSON.stringify(run.value.comparison));
    for (const page of run.value.pages) {
      assert.equal(page.environment.dark, true);
      assert.ok(page.audit.accessibility.engine);
      assert.ok(
        page.audit.react.tree.some((node) => node.name === 'Counter'),
        JSON.stringify(page.audit.react),
      );
      assert.ok(page.audit.react.commits >= 2);
      assert.ok(page.audit.react.renders.some(([name, commits]) => name === 'Counter' && commits >= 2));
      assert.ok(page.audit.vitals.metrics);
      assert.equal(page.checks[0].passed, true);
      assert.ok((await stat(page.sheet)).size);
    }
  }
  const boundary = await call('cross_browser', {
    browsers: ['chromium'],
    scenario: { urls: [origin + '/outside'], origins: [origin], waitMs: 300, checks: [{ selector: 'main' }] },
  });
  assert.equal(count.foreign, 0);
  const reasons = boundary.results[0].value.pages[0].failures.map((f) => f.reason);
  assert.ok(reasons.includes('origin-blocked'));
  assert.ok(reasons.includes('redirect-blocked'));
  const fault = await call('cross_browser', {
    browsers: ['chromium'],
    scenario: {
      urls: [origin + '/orders'],
      origins: [origin],
      fixture: { origin, localStorage: { demo: 'Seeded' } },
      actions: ['wait', 'rightclick', 'doubleclick', 'click', 'offline', 'online'],
      rules: [{ path: '/save', action: 'timeout' }],
      steps: [
        { action: 'wait', selector: '#status', condition: { selector: '#status', contains: 'Seeded' } },
        { action: 'rightclick', selector: 'h1' },
        { action: 'doubleclick', selector: 'h1' },
        { action: 'offline' },
        { action: 'click', selector: '#once' },
        { action: 'online' },
        { action: 'click', selector: '#once' },
      ],
      checks: [{ selector: '#status', contains: 'Seeded' }],
      waitMs: 200,
    },
  });
  const networkEvents = fault.results[0].value.pages[0].failures;
  assert.ok(networkEvents.some((f) => f.reason === 'timeout'));
  assert.ok(networkEvents.some((f) => f.reason === 'requestfailed'));
  assert.equal(count.save, 0);
  const popup = await call(
    'cross_browser',
    {
      browsers: ['chromium'],
      scenario: {
        urls: [origin + '/item', origin + '/orders'],
        steps: [{ action: 'popup', selector: '#link' }],
        checks: [{ selector: 'h1', contains: 'Item' }],
      },
    },
    true,
  );
  assert.equal(popup.ok, false);
  assert.equal(popup.results[0].value.pages[1].ok, true);
});
