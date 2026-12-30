import assert from 'node:assert/strict';
import test from 'node:test';
import { HiddenTabs, closeMinimized, openMinimized } from '../task-window.mjs';

function fixture({ hidden = true, failCreate, failWindow, target = 'ours', visible = false } = {}) {
  const events = [];
  let closed = 0;
  const owner = {
    connected: true,
    socket: { close() { closed++; owner.connected = false; } },
    async send(method, params) {
      events.push(method);
      assert.equal(method, 'Target.createTarget');
      assert.deepEqual(params, { url: 'about:blank', hidden: true, background: true, focus: false });
      if (failCreate) throw failCreate;
      return { targetId: 'ours' };
    },
  };
  const cdp = {
    identity: 'ws://127.0.0.1:3210/devtools/browser/fixture',
    async send(method, { targetId }) {
      events.push(method);
      assert.equal(targetId, 'ours');
      if (method === 'Target.getTargetInfo')
        return { targetInfo: { targetId: target, type: 'other', url: 'about:blank' } };
      assert.equal(method, 'Browser.getWindowForTarget');
      if (visible) return { windowId: 7, bounds: { windowState: 'minimized' } };
      throw failWindow || Error('Browser window not found');
    },
  };
  const tabs = new HiddenTabs(async () => {
    events.push('protocol');
    const parameters = hidden ? [{ name: 'hidden', type: 'boolean' }] : [];
    return { domains: [{ domain: 'Target', commands: [{ name: 'createTarget', parameters }] }] };
  }, async identity => {
    assert.equal(identity, cdp.identity);
    return owner;
  });
  return { tabs, cdp, events, closed: () => closed };
}

test('opening an attached task never creates a native window, sends a click or changes focus', async () => {
  const { tabs, cdp, events, closed } = fixture();
  const { owner, targetId } = await tabs.open(cdp);
  assert.equal(targetId, 'ours');
  assert.equal(closed(), 0);
  assert.deepEqual(events, ['protocol', 'Target.createTarget', 'Target.getTargetInfo', 'Browser.getWindowForTarget']);
  owner.socket.close();
  assert.equal(closed(), 1);
});

test('a disposable hidden target and context share one owner, including lost replies and mismatched identity', async () => {
  for (const failure of ['', 'context', 'create', 'verify', 'window', 'mismatch']) {
    const calls = [];
    let closes = 0;
    const owner = {
      connected: true,
      socket: { close() { ++closes; owner.connected = false; } },
      async send(method, args) {
        calls.push(method);
        if (method === 'Target.createBrowserContext') {
          assert.deepEqual(args, { disposeOnDetach: true });
          if (failure === 'context') throw Error('context reply lost');
          return { browserContextId: 'temporary' };
        }
        assert.equal(method, 'Target.createTarget');
        assert.deepEqual(args, { url: 'about:blank', hidden: true, background: true,
          focus: false, browserContextId: 'temporary' });
        if (failure === 'create') throw Error('target reply lost');
        return { targetId: 'task' };
      },
    };
    const cdp = {
      identity: 'ws://127.0.0.1:9010/devtools/browser/isolated',
      async send(method, params) {
        assert.equal(params.targetId, 'task');
        if (method === 'Browser.getWindowForTarget') {
          if (failure === 'window') throw Error('window reply lost');
          throw Error('Browser window not found');
        }
        assert.equal(method, 'Target.getTargetInfo');
        if (failure === 'verify') throw Error('verification reply lost');
        return { targetInfo: { type: 'other', targetId: 'task', url: 'about:blank',
          browserContextId: failure === 'mismatch' ? 'default' : 'temporary' } };
      },
    };
    const tabs = new HiddenTabs(async () => ({ domains: [{ domain: 'Target', commands: [
      { name: 'createTarget', parameters: [{ name: 'hidden', type: 'boolean' }] },
    ] }] }), async () => owner);
    const result = tabs.open(cdp, undefined, { disposable: true });
    if (failure) await assert.rejects(result, /reply lost|could not be verified/);
    else {
      const opened = await result;
      assert.equal(opened.owner, owner);
      assert.equal(opened.contextId, 'temporary');
      assert.equal(closes, 0);
      opened.owner.socket.close();
    }
    assert.equal(closes, 1);
    assert.deepEqual(calls, failure === 'context' ? ['Target.createBrowserContext']
      : ['Target.createBrowserContext', 'Target.createTarget']);
  }
});

test('unsupported protocol and cancellation stop before any target creation', async () => {
  const { tabs, cdp, events } = fixture({ hidden: false });
  await assert.rejects(tabs.open(cdp, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(events, []);
  await assert.rejects(tabs.open(cdp), /does not support hidden/);
  assert.deepEqual(events, ['protocol']);
});

test('ambiguous creation or verification disposes only the creator socket, without retry or visible fallback', async () => {
  for (const opts of [
    { failCreate: Error('reply lost') }, { visible: true }, { target: 'unrelated' },
    { failWindow: Error('timeout') }, { failWindow: Error('No target with given id found') },
  ]) {
    const { tabs, cdp, events, closed } = fixture(opts);
    await assert.rejects(tabs.open(cdp), /reply lost|visible target|could not be verified|timeout|No target/);
    assert.equal(closed(), 1);
    assert.equal(events.filter(m => m === 'Target.createTarget').length, 1);
    assert.ok(!events.includes('Target.closeTarget'));
  }
});

test('a failed minimized open never clicks or navigates and a user-restored window is left alone', async () => {
  const cdp = { identity: 'ws://127.0.0.1:3210/devtools/browser/explicit', async send(method, params) {
    if (method === 'Target.createTarget') {
      assert.deepEqual(params, { url: 'about:blank', newWindow: true, windowState: 'minimized',
        background: true, focus: false });
      return { targetId: 'ours' };
    }
    assert.equal(method, 'Browser.getWindowForTarget');
    return { windowId: 7, bounds: { windowState: 'normal' } };
  } };
  await assert.rejects(openMinimized(cdp), /No task URL was opened/);
  await assert.rejects(closeMinimized(cdp, 'ours', 7), /left open/);
  const moved = { identity: cdp.identity, async send(method) {
    assert.equal(method, 'Browser.getWindowForTarget');
    return { windowId: 8, bounds: { windowState: 'minimized' } };
  } };
  await assert.rejects(closeMinimized(moved, 'ours', 7), /left open/);
});
