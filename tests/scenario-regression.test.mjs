import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import Ajv from 'ajv';
import { runScenario } from '../scenario.mjs';
import { ArgumentError, scenarioSchema, validateArguments } from '../spec.mjs';

const origin = 'https://example.test';
const urls = [origin + '/a'];
const click = { action: 'click', selector: '#submit' };
const response = { origin, path: '/save', status: 201, method: 'POST' };

function browser(createPage) {
  return {
    async newContext() {
      return {
        on() {},
        setDefaultTimeout() {},
        newPage: createPage,
        async close() {},
      };
    },
  };
}

// Run the real page-side marker against an in-memory element. Deliver responses
// while the locator is still pending, just as a synchronous submit can do.
async function dispatch(timing, action = 'click') {
  const page = new EventEmitter();
  const view = new EventEmitter();
  view.addEventListener = view.on;
  view.removeEventListener = view.off;
  const element = { ownerDocument: { defaultView: view } };
  const inputs = [];
  const request = (startTime, parent = null) => ({
    method: () => 'POST',
    timing: () => ({ startTime }),
    redirectedFrom: () => parent,
  });
  const old = request(Date.now() - 100);
  let receive;
  const locator = {
    evaluate: (fn, data) => fn(element, data),
    click() { trigger('pointerdown'); },
    fill() { trigger('input'); },
    press() { trigger('keydown'); },
    check() { trigger('pointerdown'); },
  };
  function trigger(type) {
    if (inputs.length) {
      inputs.push('next');
      return;
    }
    view.emit(type, { composedPath: () => [{}] });
    if (['early', 'straddling', 'redirect'].includes(timing)) page.emit('request', old);
    if (timing === 'early') receive(old);
    inputs.push(type);
    view.emit(type, { composedPath: () => [element] });
    if (timing === 'in-flight' || timing === 'straddling') receive(old);
    if (timing === 'queued') {
      page.emit('request', old);
      receive(old);
    }
    if (['sync', 'redirect', 'delayed-binding'].includes(timing)) {
      const current = request(Date.now() + 1, timing === 'redirect' ? old : null);
      page.emit('request', current);
      receive(current);
    }
  }
  Object.assign(page, {
    async goto() {},
    async evaluate() { return {}; },
    locator: () => locator,
    async exposeBinding(name, callback) {
      view[name] = async (...args) => {
        if (timing === 'delayed-binding') await Promise.resolve();
        callback({ page }, ...args);
      };
    },
    waitForResponse(predicate) {
      return new Promise((resolve, reject) => {
        receive = (req) => {
          const res = { request: () => req, url: () => origin + '/save', status: () => 201 };
          Promise.resolve(predicate(res)).then((matched) => { if (matched) resolve(res); }, reject);
        };
        setImmediate(() => reject(Error('No matching response')));
      });
    },
  });
  const step = { ...click, action, response };
  if (action === 'press') step.key = 'Enter';
  if (action === 'fill') step.value = 'abc';
  const result = await runScenario(browser(() => page), 'stub', { urls, steps: [step, click] });
  assert.equal(page.listenerCount('request'), 0);
  assert.equal(view.eventNames().length, 0);
  return { result, inputs };
}

test('B03 - in-flight, pre-input, delayed, redirected and absent responses cannot release the next input', async () => {
  for (const when of ['in-flight', 'early', 'straddling', 'queued', 'redirect', 'none']) {
    const { result, inputs } = await dispatch(when);
    assert.equal(result.ok, false, when);
    assert.equal(result.pages[0].error, 'No matching response', when);
    assert.deepEqual(inputs, ['pointerdown'], when);
  }
});

test('B03 - immediate responses and delayed input notifications preserve a fresh matching request', async () => {
  for (const when of ['sync', 'delayed-binding']) {
    for (const action of ['click', 'doubleclick', 'rightclick', 'press', 'fill', 'check']) {
      const { result, inputs } = await dispatch(when, action);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(inputs[1], 'next');
    }
  }
});

test('B07 - reject hidden text checks before opening a context, including nested conditions', async () => {
  const check = new Ajv({ strict: false }).compile(scenarioSchema);
  const bad = { selector: '#missing', state: 'hidden', contains: 'unreachable' };
  const valid = { selector: '#ok', contains: 'ready' };
  let opened = 0;
  const empty = { newContext() { opened++; } };
  for (const [plan, field] of [
    [{ urls, checks: [valid, bad] }, '/scenario/checks/1/contains'],
    [{ urls, steps: [click, { ...click, condition: bad }] }, '/scenario/steps/1/condition/contains'],
  ]) {
    const invalid = (e) => e instanceof ArgumentError && e.details.field === field;
    assert.throws(() => validateArguments(check, plan, '/scenario'), invalid);
    await assert.rejects(runScenario(empty, 'stub', plan), invalid);
    assert.equal(opened, 0);
  }
  const plan = { urls, checks: [{ selector: '#missing', state: 'hidden' }, valid] };
  assert.ok(check(plan));
  const states = [];
  const result = await runScenario(browser(() => ({
    async goto() {},
    async evaluate() { return {}; },
    locator: () => ({
      async waitFor({ state }) { states.push(state); },
      async innerText() { return 'ready'; },
    }),
  })), 'stub', plan);
  assert.ok(result.ok);
  assert.deepEqual(states, ['hidden', 'visible']);
});

test('B08 - comparisons align all planned checks, even if either page never reached them', async () => {
  const a = urls[0], b = origin + '/b';
  const fake = browser(() => ({
    async goto(url) { if (url === a) throw Error('Navigation failed'); },
    async evaluate() { return {}; },
    locator: (selector) => ({
      async waitFor() { if (selector === '#fail') throw Error('Not visible'); },
    }),
  }));
  const checks = [{ selector: '#ok' }, { selector: '#fail' }];
  for (const pair of [[a, b], [b, a], [a, a], [b, b]]) {
    const { pages, comparison } = await runScenario(fake, 'stub', { urls: pair, checks });
    assert.deepEqual(comparison.checksChanged, pair[0] === pair[1] ? [] : [1, 2]);
    for (const [i, page] of pages.entries()) {
      assert.deepEqual(page.checks.map((c) => c.passed), pair[i] === a ? [null, null] : [true, false]);
      assert.equal(page.checks.every((c) => c.notRun === true), pair[i] === a);
    }
  }
});
