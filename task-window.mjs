import { connectCdp, readProtocol } from './chrome-cdp.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { withWindowLock } from './window-lock.mjs';
import { browserMode } from './chrome-runtime.mjs';

const lifecycle = new Set([
  'Browser.close', 'Browser.crash', 'Browser.crashGpuProcess', 'Page.close', 'Page.crash',
  'Target.closeTarget', 'Target.disposeBrowserContext', 'Target.createTarget',
  // Legacy nested messages could bypass the same checks. Use flattened sessions instead.
  'Target.sendMessageToTarget',
]);

export function protectedCommand(method) {
  return browserMode().mode === 'attach' && lifecycle.has(method);
}

export function checkCommand(method) {
  if (!protectedCommand(method)) return;
  const hint = method === 'Target.sendMessageToTarget'
    ? 'Use Target.attachToTarget with flatten:true and pass sessionId directly.'
    : 'Use tabs/open or tabs/close with your own tabId, or cdp/disconnect to detach.';
  throw Object.assign(Error(method + ' is disabled on attached Chrome. ' + hint), {
    code: 'CHROME_LIFECYCLE_PROTECTED',
  });
}

// Hidden targets share the attached profile but belong to their creating
// browser socket. Keep that socket independent of both page operations and
// browser-wide diagnostics. A lost create response can then be cleaned up by
// closing only this socket, without guessing which page was just created.
export class HiddenTabs {
  #supportedIdentity;
  #protocol;
  #dial;

  constructor(protocol = readProtocol, dial = connectCdp) {
    this.#protocol = protocol;
    this.#dial = dial;
  }

  async open(connection, signal, { disposable = false } = {}) {
    signal?.throwIfAborted();
    if (this.#supportedIdentity !== connection.identity) {
      // Older Chrome versions may silently ignore unrecognized parameters.
      // Never try creating a visible tab to test whether hidden is supported.
      const { domains } = await this.#protocol(signal);
      const create = domains.find(d => d.domain === 'Target')?.commands?.find(c => c.name === 'createTarget');
      if (!create?.parameters?.some(p => p.name === 'hidden' && p.type === 'boolean')) {
        throw Error('This Chrome does not support hidden targets. No visible tab was opened.');
      }
      this.#supportedIdentity = connection.identity;
    }
    const owner = await this.#dial(connection.identity, () => {}, signal);
    try {
      // Chromium's TargetHandler clears its hidden targets before disposing
      // contexts on detach. Explicitly disposing a context while its hidden
      // WebContents is still alive can crash the entire attached browser.
      // Keep both resources on this one socket even when a reply is lost.
      let contextId;
      if (disposable) {
        ({ browserContextId: contextId } = await owner.send(
          'Target.createBrowserContext', { disposeOnDetach: true }, undefined, 8000, signal,
        ));
        if (typeof contextId !== 'string' || !contextId)
          throw Error('Chrome did not return a disposable browser context ID.');
      }
      const { targetId } = await owner.send('Target.createTarget', {
        url: 'about:blank', hidden: true, background: true, focus: false,
        ...(disposable && { browserContextId: contextId }),
      }, undefined, 8000, signal);
      if (!targetId) throw Error('Chrome did not return a hidden target ID.');
      const { targetInfo } = await connection.send('Target.getTargetInfo', { targetId }, undefined, 8000, signal);
      if (!owner.connected || targetInfo.targetId !== targetId ||
          (disposable && targetInfo.browserContextId !== contextId) ||
          !['other', 'page'].includes(targetInfo.type) || targetInfo.url !== 'about:blank') {
        throw Error('The hidden task target could not be verified. No task URL was opened.');
      }
      // Verify separation before sending any task URL. A protocol error or
      // timeout is not in itself evidence that the target has no window.
      const window = await connection.send('Browser.getWindowForTarget', { targetId }, undefined, 8000, signal)
        .catch(error => {
          if (/^(?:Browser window not found|No browser window found)\.?$/i.test(error.message)) return null;
          throw error;
        });
      if (window !== null) throw Error('Chrome returned a visible target. No task URL was opened.');
      signal?.throwIfAborted();
      return { owner, targetId, contextId };
    } catch (error) {
      owner.socket.close();
      throw error;
    }
  }
}

export async function prepareHiddenTab(connection, sessionId) {
  // Protocol-only targets have no native window to size their render surface.
  await connection.send('Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
  }, sessionId);
}

// A composited surface is opt-in. The created tab itself holds the task:
// there is no helper, marker, click, activate, restore or second window.
export async function openMinimized(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', {
    url: 'about:blank', newWindow: true, windowState: 'minimized', background: true, focus: false,
  });
  const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget', { targetId });
  if (!Number.isSafeInteger(windowId) || bounds.windowState !== 'minimized')
    throw Error('Chrome did not provide a minimized window. No task URL was opened.');
  return { targetId, windowId };
}

export async function verifyMinimized(cdp, targetId, windowId) {
  const win = await cdp.send('Browser.getWindowForTarget', { targetId });
  if (win.windowId !== windowId || win.bounds.windowState !== 'minimized')
    throw Error('The owned tab moved or the window was restored. It was left open.');
}

export async function closeMinimized(cdp, targetId, windowId) {
  return withWindowLock(cdp, async () => {
    await verifyMinimized(cdp, targetId, windowId);
    const { targetInfos } = await cdp.send('Target.getTargets', {
      filter: [{ type: 'page' }, { exclude: true }],
    });
    const tab = targetInfos.find(t => t.targetId === targetId);
    if (!tab) throw Error('The original owned tab expired.');
    let survivor = false;
    for (const t of targetInfos) {
      if (t.type !== 'page' || t.subtype || t.targetId === targetId ||
          t.browserContextId !== tab.browserContextId || t.url.startsWith('devtools:')) continue;
      const win = await cdp.send('Browser.getWindowForTarget', { targetId: t.targetId }).catch(() => null);
      if (win) { survivor = true; break; }
    }
    if (!survivor) throw Error('This is the last Chrome tab. It was left open.');
    await verifyMinimized(cdp, targetId, windowId);
    const { success } = await cdp.send('Target.closeTarget', { targetId });
    if (!success) throw Error('Chrome could not close the owned tab.');
    // Chrome can acknowledge a close before removing the target.
    for (const ms of [0, 15, 30, 60, 120, 240, 480]) {
      if (ms) await wait(ms);
      const current = await cdp.send('Target.getTargetInfo', { targetId }).catch(error => {
        if (!/No target|not found/i.test(error.message)) throw error;
      });
      if (!current) return;
    }
    throw Error('Chrome has not confirmed that the owned tab closed.');
  });
}
