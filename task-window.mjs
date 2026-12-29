import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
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

const minimized = { newWindow: true, windowState: 'minimized', background: true, focus: false };
const windowOf = (cdp, targetId) => cdp.send('Browser.getWindowForTarget', { targetId });
const pages = async cdp => (await cdp.send('Target.getTargets', {
  filter: [{ type: 'page' }, { exclude: true }],
})).targetInfos.filter(t => t.type === 'page' && !t.subtype);

// One blank, minimized window per MCP connection. CDP createTarget cannot address
// an existing window. An accelerator-click from our own blank page can.
export class TaskWindow {
  #anchor;
  #closing = new Set();

  async #valid(cdp) {
    const anchor = this.#anchor;
    if (!anchor || anchor.identity !== cdp.identity) return false;
    try {
      const { targetInfo } = await cdp.send('Target.getTargetInfo', { targetId: anchor.targetId });
      if (targetInfo.url !== anchor.url || targetInfo.targetId !== anchor.targetId) return false;
      const win = await windowOf(cdp, anchor.targetId);
      return win.windowId === anchor.windowId && win.bounds.windowState === 'minimized';
    } catch (error) {
      if (/No target|No window|not found/i.test(error.message)) return false;
      throw error;
    }
  }

  async #create(cdp) {
    const url = 'about:blank#agent-browser-window-' + randomUUID();
    const { targetId } = await cdp.send('Target.createTarget', { url, ...minimized });
    const win = await windowOf(cdp, targetId);
    if (win.bounds.windowState !== 'minimized') {
      if (await this.#hasOtherWindow(cdp, targetId))
        await cdp.send('Target.closeTarget', { targetId });
      throw Error('Chrome did not provide a minimized task window. No task URL was opened.');
    }
    this.#anchor = { identity: cdp.identity, targetId, url, windowId: win.windowId };
  }

  async open(cdp) {
    if (!await this.#valid(cdp)) await this.#create(cdp);
    const anchor = this.#anchor;
    const url = 'about:blank#agent-browser-tab-' + randomUUID();
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: anchor.targetId, flatten: true,
    });
    try {
      // Keep the marker check and click in the same task. Never insert page
      // content, dispatch OS input, or navigate the window's existing tabs.
      const { result } = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          if (location.href !== ${JSON.stringify(anchor.url)}) return false;
          const link = document.createElement('a');
          link.href = ${JSON.stringify(url)};
          link.rel = 'noopener';
          link.dispatchEvent(new MouseEvent('click', {
            view: window, bubbles: true, cancelable: true, ${process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'}: true
          }));
          return true;
        })()`,
        userGesture: true, returnByValue: true,
      }, sessionId);
      if (result.value !== true) throw Error('The task window changed before opening the tab.');
    } finally {
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
    // Match the random blank marker before sending any requested URL. A
    // concurrent user-created target can never be selected by list position.
    for (const delay of [0, 25, 50, 100, 200, 400]) {
      if (delay) await wait(delay);
      const child = (await pages(cdp)).find(t => t.url === url && t.targetId !== anchor.targetId);
      if (!child) continue;
      const win = await windowOf(cdp, child.targetId);
      if (win.windowId === anchor.windowId && win.bounds.windowState === 'minimized')
        return { targetId: child.targetId, windowId: win.windowId };
      await this.close(cdp, child.targetId, win.windowId);
      break;
    }
    throw Error('Chrome could not open a background tab inside the minimized task window.');
  }

  async #hasOtherWindow(cdp, targetId) {
    const targets = await pages(cdp);
    const current = targets.find(t => t.targetId === targetId);
    if (!current) throw Error('The owned tab has already closed.');
    for (const id of this.#closing) {
      if (!targets.some(t => t.targetId === id)) this.#closing.delete(id);
    }
    for (const other of targets) {
      if (other.targetId === targetId || this.#closing.has(other.targetId) ||
          other.browserContextId !== current.browserContextId || other.url.startsWith('devtools:')) continue;
      // Hidden download targets and prerenders cannot keep a visible window alive.
      if (await windowOf(cdp, other.targetId).catch(() => null)) return true;
    }
    return false;
  }

  async close(cdp, targetId, windowId) {
    const win = await windowOf(cdp, targetId);
    if (win.windowId !== windowId || win.bounds.windowState !== 'minimized')
      throw Error('The owned tab moved or the task window was restored. It was left open.');
    if (!await this.#hasOtherWindow(cdp, targetId)) {
      // The user may have closed both their original window and our anchor.
      await this.#create(cdp);
    }
    const { success } = await cdp.send('Target.closeTarget', { targetId });
    if (!success) throw Error('Chrome could not close the owned tab.');
    this.#closing.add(targetId);
  }

  async cleanup(cdp) {
    if (!await this.#valid(cdp)) return;
    const { targetId } = this.#anchor;
    if (!await this.#hasOtherWindow(cdp, targetId)) return;
    if (!await this.#valid(cdp)) return;
    const { success } = await cdp.send('Target.closeTarget', { targetId });
    if (success) {
      this.#closing.add(targetId);
      this.#anchor = undefined;
    }
  }
}
