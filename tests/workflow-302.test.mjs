import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { runSteps } from '../workflow.mjs';
import { watchResponse } from '../response-watch.mjs';
import { readSnapshot } from '../snapshots.mjs';

const url = 'https://fixture.invalid/A';
const locator = { css: '#target' };
function fixture() {
  let scans = 0;
  const item = {
    matches: () => false, hasAttribute: () => false, closest: () => null,
    getBoundingClientRect: () => ({ width: 40, height: 20, x: 5, y: 5 }),
  };
  class Select {
    constructor() {
      Object.assign(this, item, { isConnected: true, multiple: false });
      this.options = ['a', 'b'].map(value => ({ value, selected: value === 'a', matches: () => false }));
    }
    dispatchEvent(event) { this.handler?.(event.type); }
  }
  const select = new Select();
  const document = {
    readyState: 'complete',
    querySelectorAll(q) {
      if (q === '*') { scans++; return [item]; }
      if (q === '#select') return [select];
      return q === '#target' ? [item] : [];
    },
  };
  const ctx = vm.createContext({ document, location: { href: url }, HTMLSelectElement: Select, Event, URL,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) });
  const scope = { frameId: 'x', send: async (method, p) => {
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    assert.equal(method, 'Runtime.evaluate');
    return { result: { value: await vm.runInContext(p.expression, ctx) } };
  } };
  const keys = [];
  const api = { frame: async () => scope, verifyInteraction() {}, validateUrl: x => x,
    send: async (_, p) => { if (p.type === 'keyDown' || p.type === 'rawKeyDown') keys.push(p.key); } };
  return { ctx, item, api, select, keys, scans: () => scans, run: steps => runSteps(steps, api) };
}

test('B01 - if requires URL, readiness and locator including nested branches', async () => {
  const f = fixture();
  const choice = { action: 'if', locator, urlIs: url, ready: 'complete', timeoutMs: 100,
    steps: [{ action: 'press', key: 'Enter' }], elseSteps: [{ action: 'press', key: 'Tab' }] };
  assert.equal((await f.run([{ ...choice, urlIs: url + 'B' }])).completed[0].result.matched, false);
  f.ctx.document.readyState = 'interactive';
  assert.equal((await f.run([choice])).completed[0].result.matched, false);
  f.ctx.document.readyState = 'complete';
  assert.equal((await f.run([{ ...choice, steps: [choice] }])).ok, true);
  assert.deepEqual(f.keys, ['Tab', 'Tab', 'Enter']);
});

test('B02 - a marker visible only after a route change cannot release the next input', async () => {
  for (const afterInput of [false, true]) {
    const f = fixture();
    const original = f.ctx.document.querySelectorAll;
    f.ctx.document.querySelectorAll = q => f.ctx.location.href === url ? [] : original(q);
    const send = (await f.api.frame()).send;
    f.api.frame = async () => ({ frameId: 'x', send: async (method, params) => {
      const res = await send(method, params);
      if (method === 'Runtime.evaluate') f.ctx.location.href = url + 'B';
      return res;
    } });
    const condition = { urlIs: url, locator };
    const first = afterInput ? { action: 'press', key: 'Tab', expect: condition } : { action: 'assert', ...condition };
    const result = await f.run([{ ...first, timeoutMs: 220 }, { action: 'press', key: 'Enter' }]);
    assert.equal(result.ok, false);
    assert.deepEqual(f.keys, afterInput ? ['Tab'] : []);
    assert.equal((await f.run([{ action: 'wait', ...condition, urlIs: url + 'B' }])).ok, true);
  }
});

test('B04 - select checks rollback, replacement and accepted selection without replay', async () => {
  for (const kind of ['reset', 'replace', 'ok']) {
    const { select, run } = fixture();
    let changes = 0;
    select.handler = event => {
      if (event !== 'change') return;
      changes++;
      if (kind === 'reset') select.options.forEach(o => { o.selected = o.value === 'a'; });
      if (kind === 'replace') select.isConnected = false;
    };
    const r = await run([{ action: 'select', locator: { css: '#select' }, values: ['b'] }]);
    assert.equal(r.ok, kind === 'ok');
    if (!r.ok) { assert.equal(r.code, 'VALUE_REJECTED'); assert.equal(r.phase, 'dispatched'); }
    assert.equal(changes, 1);
  }
});

test('B05 - redirects use preceding method and session even with reused ids', async () => {
  for (const [path, status, method, pass] of [['/A',302,'POST',true], ['/A',302,'GET',false],
    ['/B',307,'GET',true], ['/C',200,'GET',true]]) {
    const w = watchResponse({ path, status, method });
    const event = (name, p, sid = 's') => w.event('Network.' + name, { requestId: 'r', ...p }, sid);
    const b = url.slice(0, -1) + 'B', c = url.slice(0, -1) + 'C';
    event('requestWillBeSent', { request: { url, method: 'GET' } }, 'other');
    event('requestWillBeSent', { request: { url, method: 'POST' } });
    event('requestWillBeSent', { request: { url: b, method: 'GET' }, redirectResponse: { url, status: 302 } });
    event('requestWillBeSent', { request: { url: c, method: 'GET' }, redirectResponse: { url: b, status: 307 } });
    event('responseReceived', { response: { url: c, status: 200 } });
    const done = w.wait(Date.now() + 40);
    if (pass) await done;
    else await assert.rejects(done, /timed out/);
  }
});

test('B06 - late navigation and reload cannot start the next input', async () => {
  for (const action of ['navigate', 'reload']) {
    const f = fixture();
    let budget;
    f.api[action] = async (...args) => { budget = args.at(-1) - Date.now(); await delay(125); return { loaded: true }; };
    const r = await f.run([{ action, ...(action === 'navigate' && { url }), timeoutMs: 100 }, { action: 'press', key: 'Tab' }]);
    assert.equal(r.ok, false);
    assert.equal(r.phase, 'dispatched');
    assert.equal(r.code, 'TIMEOUT');
    assert.ok(budget > 0 && budget <= 100);
    assert.deepEqual(f.keys, []);
  }
});

test('B09 - successful and failed verification and observation count towards elapsedMs', async () => {
  for (const fail of [false, true]) {
    const f = fixture();
    f.api.armResponse = async () => () => {};
    f.api.beginDispatch = () => {};
    f.api.awaitResponse = async () => { await delay(45); if (fail) throw Error('late'); };
    f.api.frame = async () => ({ send: async () => { await delay(30); throw Error('snapshot failed'); } });
    const r = await f.run([{ action: 'press', key: 'Tab', expect: { response: { path: '/A' } }, observe: true }]);
    assert.equal(r.ok, !fail);
    const s = r.completed[0];
    assert.ok(s.verifyMs >= 35);
    if (!fail) { assert.ok(s.observeMs >= 20); assert.ok(s.observationError); }
    assert.ok(s.elapsedMs >= s.actionMs + s.verifyMs + (s.observeMs ?? 0));
  }
});

test('B10 - fallback locators share one shadow scan and see new roots next time', async () => {
  const f = fixture();
  const find = { action: 'find', locators: [1,2,3,4].map(i => ({ css: '#missing' + i })).concat(locator) };
  assert.equal((await f.run([find])).completed[0].result.locatorIndex, 4);
  assert.equal(f.scans(), 1);
  f.item.shadowRoot = { querySelectorAll: q => q === '#missing1' ? [f.item] : [] };
  assert.equal((await f.run([find])).completed[0].result.locatorIndex, 0);
  assert.equal(f.scans(), 2);
});

test('B11 - partial AX snapshot falls back for missing descendants or failed request', async () => {
  const root = { nodeId: '1', backendDOMNodeId: 9, role: { value: 'button' }, childIds: ['2'] };
  const child = { nodeId: '2', backendDOMNodeId: 10, role: { value: 'textbox' }, childIds: [] };
  for (const mode of ['root', 'complete', 'incomplete', 'timeout']) {
    let full = 0, partial = 0;
    const scope = { frameId: 'x', send: async (method, p, limit) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 3 };
      if (method === 'Runtime.evaluate') return { result: { objectId: 'a' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 9 } };
      if (method === 'Runtime.releaseObject') return {};
      if (method === 'Accessibility.getPartialAXTree') {
        partial++;
        assert.equal(p.backendNodeId, 9);
        assert.ok(limit > 0 && limit <= 500);
        if (mode === 'timeout') throw Error('timed out');
        return { nodes: mode === 'complete' ? [child, root] : [root] };
      }
      assert.equal(method, 'Accessibility.getFullAXTree');
      full++;
      return { nodes: [root, child] };
    } };
    const s = await readSnapshot(scope, { selector: '#x', depth: mode === 'root' ? 0 : 2, maxNodes: 1 });
    assert.equal(s.nodes[0].role, 'button');
    assert.equal(s.truncated, mode !== 'root');
    assert.equal(partial, 1);
    assert.equal(full, Number(['timeout', 'incomplete'].includes(mode)));
  }
});
