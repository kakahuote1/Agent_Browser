import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { argumentSchema, selectBranch, publicTools } from '../catalog.mjs';
import { recordedSteps, instantiate } from '../task-files.mjs';
import { runSteps } from '../workflow.mjs';
import { watchResponse } from '../response-watch.mjs';

const action = { action: 'click', locator: { css: '#submit' } };

test('04 - reject incomplete element assertions before any input', async () => {
  for (const condition of [
    { contains: 'absent', ready: 'complete' },
    { state: 'disabled', urlIs: 'https://example.test/' },
    { contains: 'absent', response: { path: '/save' } },
  ]) {
    for (const step of [{ ...action, expect: condition }, ...['assert', 'wait'].map(action => ({ action, ...condition }))]) {
      const r = await runSteps([action, step], {});
      assert.equal(r.code, 'INVALID_ARGUMENT', JSON.stringify(r));
      assert.equal(r.failedStep, 2);
      assert.deepEqual(r.completed, []);
      assert.match(r.details.field, /^\/steps\/1\/(expect\/)?(state|contains)$/);
    }
  }
});

test('09 - row and fields are validated together even in nested unselected branches', async () => {
  for (const invalid of [{ row: 'tr' }, { fields: { text: ':scope' } }]) {
    const extract = { action: 'extract', ...invalid };
    for (const step of [extract, { action: 'if', locator: { css: 'p' }, steps: [action], elseSteps: [extract] }]) {
      const r = await runSteps([action, step], {});
      assert.equal(r.code, 'INVALID_ARGUMENT', JSON.stringify(r));
      assert.equal(r.failedStep, 2);
      assert.deepEqual(r.completed, []);
      assert.match(r.details.field, /^\/steps\/1\/(elseSteps\/0\/)?(fields|row)$/);
    }
  }
});

test('03 - responses must belong to a request starting at or after the dispatch attempt', async () => {
  for (const timing of ['early', 'straddling', 'sync', 'none']) {
    let attempts = 0, watch;
    const url = 'https://example.test/save';
    const start = () => watch.event('Network.requestWillBeSent',
      { requestId: '1', request: { url, method: 'POST' } }, 'tab');
    const finish = () => watch.event('Network.responseReceived',
      { requestId: '1', response: { url, status: 201 } }, 'tab');
    const api = {
      async armResponse(filter) { watch = watchResponse(filter); return () => {}; },
      beginDispatch() { watch.reset(); },
      awaitResponse: (_, deadline) => watch.wait(deadline),
      verifyInteraction() {},
      frame: async () => ({ frameId: 'frame', send: async method => {
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        assert.equal(method, 'Runtime.evaluate');
        if (++attempts === 1) {
          if (timing === 'early' || timing === 'straddling') start();
          if (timing === 'early') finish();
          return { result: { value: { issue: 'not ready' } } };
        }
        if (timing === 'sync') start();
        if (timing === 'straddling' || timing === 'sync') finish();
        return { result: { value: { input: 'dom', locatorIndex: 0 } } };
      } }),
    };
    const r = await runSteps([{ ...action, timeoutMs: 500,
      expect: { response: { path: '/save', method: 'POST', status: 201 } } }], api);
    assert.equal(attempts, 2);
    assert.equal(r.ok, timing === 'sync', timing);
    if (!r.ok) assert.equal(r.code, 'VERIFICATION_FAILED');
  }
});

test('13 - every placeholder in a 41 or 60 parameter recording can be supplied on replay', async () => {
  const ajv = new Ajv({ strict: false });
  const flow = ajv.compile(publicTools.find(t => t.name === 'agent_browser_workflow').inputSchema);
  const replay = ajv.compile(await argumentSchema(selectBranch({ operation: 'recipe', variant: 'run' })));
  for (const n of [40, 41, 60]) {
    const steps = Array.from({ length: Math.ceil(n / 2) }, (_, i) =>
      2 * i + 1 === n ? { action: 'fill', locator: { css: 'input' }, value: 'sample' } :
        { action: 'screenshot_diff', baselinePath: '/base' + i, outputPath: '/out' + i });
    assert.ok(flow({ tabId: 'fixture', steps }));
    const recording = recordedSteps(steps);
    const values = steps.flatMap(s => s.value ? [s.value] : [s.baselinePath, s.outputPath]);
    const parameters = Object.fromEntries(values.map((v, i) => ['input' + (i + 1), v]));
    assert.ok(replay({ path: '/example.json', parameters }), JSON.stringify(replay.errors));
    assert.deepEqual(instantiate(recording, parameters), steps);
  }
});

test('13 - recording and replay enforce the same upper bound', async () => {
  const items = n => Array.from({ length: n }, () => ({ action: 'fill', locator: { css: '#field' }, value: 'v' }));
  const nested = n => Array.from({ length: 20 }, (_, i) => ({
    action: 'if', locator: { css: '#field' }, steps: items(i ? 20 : n),
  }));
  const replay = new Ajv({ strict: false }).compile(await argumentSchema(selectBranch({ operation: 'recipe', variant: 'run' })));
  const parameters = Object.fromEntries(Array.from({ length: 400 }, (_, i) => ['input' + (i + 1), 'v']));
  assert.ok(replay({ path: '/example.json', parameters }));
  assert.deepEqual(instantiate(recordedSteps(nested(20)), parameters), nested(20));
  assert.equal(replay({ path: '/example.json', parameters: { ...parameters, input401: 'v' } }), false);
  assert.throws(() => recordedSteps(nested(21)), /replay parameter limit/);
});
