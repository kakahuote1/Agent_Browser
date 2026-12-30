import { randomUUID } from 'node:crypto';
import { Downloads } from './downloads.mjs';
import { BrowserRestriction } from './browser-restrictions.mjs';
import { connectChrome } from './chrome-cdp.mjs';
import { browserMode, managedBrowserAvailable, scratchRoot } from './chrome-runtime.mjs';
import { HiddenTabs, prepareHiddenTab, openMinimized, verifyMinimized, closeMinimized, checkCommand } from './task-window.mjs';
import { runTabWorkflow } from './tab-workflow.mjs';
import { NetworkLog } from './network-log.mjs';
import { normalizeLocatorFields } from './workflow.mjs';

import { readFile, writeFile } from 'node:fs/promises';
import manifest from './package.json' with { type: 'json' };
import { readRecipe, instantiate, recordedSteps, systemClipboard, validateFilePath } from './task-files.mjs';
import { withDevice } from './devices.mjs';
export function markDeveloperEmulation(tabId) {
  const tab = tabs.get(tabId);
  if (tab) tab.unknownEmulation = true;
}
const timeout = 8000;
const downloads = new Downloads(scratchRoot);
export { chromeTools } from './chrome-schema.mjs';

const tabs = new Map();
const sessions = new Map();
const hiddenTabs = browserMode().mode === 'attach' ? new HiddenTabs() : undefined;
let connection;

function invalidateSnapshot(tab) {
  tab.resume = undefined;
  tab.frameStates?.clear();
  tab.snapshotGeneration = (tab.snapshotGeneration ?? 0) + 1;
}

function onEvent({ method, params, sessionId }) {
  if (method === 'Browser.downloadWillBegin' || method === 'Browser.downloadProgress') {
    downloads.event(method, params);
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    const tab = sessions.get(params.sessionId);
    if (tab?.sessionId === params.sessionId && !tab.suspended) discardTab(tab);
    else if (tab) {
      sessions.delete(params.sessionId);
      for (const [frameId, child] of tab.frameSessions) {
        if (child === params.sessionId) {
          invalidateSnapshot(tab);
          tab.frameSessions.delete(frameId);
        }
      }
    }
    return;
  }
  const tab = sessions.get(sessionId);
  if (!tab) return;

  tab.responseWatch?.event(method, params, sessionId);
  if (method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'warn'].includes(params.type)) {
    tab.issues.push({ kind: 'console', type: params.type });
    if (tab.issues.length > 16) tab.issues.shift();
  }
  if (method === 'Runtime.exceptionThrown') {
    tab.issues.push({ kind: 'exception', line: params.exceptionDetails?.lineNumber });
    if (tab.issues.length > 16) tab.issues.shift();
  }
  if (method === 'Network.loadingFailed') {
    tab.issues.push({ kind: 'failed-request', type: params.type });
    if (tab.issues.length > 16) tab.issues.shift();
  }
  if (method === 'Page.frameNavigated' || method === 'Page.frameDetached') invalidateSnapshot(tab);
  if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') {
    tab.frameSessions.set(params.targetInfo.targetId, params.sessionId);
    sessions.set(params.sessionId, tab);
    void connection.send('Page.enable', {}, params.sessionId).catch(() => {});
    void attachFrames(params.sessionId).catch(() => {});
    if (tab.networkLog?.recording || tab.responseWatch)
      void connection.send('Network.enable', {}, params.sessionId).catch(() => {});
    if (tab.workflowActive) {
      void connection
        .send('Page.setInterceptFileChooserDialog', { enabled: true }, params.sessionId)
        .catch(() => {});
    }
  }
  if (sessionId === tab.sessionId) {
    if (method === 'Page.frameNavigated' && !params.frame.parentId)
      tab.onCommit?.(params.frame.loaderId);
    if (method === 'Page.lifecycleEvent' && params.name === 'load')
      tab.onLoad?.(params.loaderId);
  }
  if (method === 'Page.javascriptDialogOpening') {
    tab.dialog = true;
    tab.finishLoad?.(new BrowserRestriction('workflow.prompt'));
  }
  if (method === 'Page.javascriptDialogClosed') tab.dialog = false;
  if (method === 'Page.fileChooserOpened') tab.requestedFilePicker = true;
  if (tab.networkLog?.recording && method.startsWith('Network.'))
    tab.networkLog.observe(method, params, sessionId);
  if (method === 'Network.responseReceived') {
    if (tab.responses.length === 50) tab.responses.shift();
    tab.responses.push({
      status: params.response.status,
      mimeType: params.response.mimeType,
      resourceType: params.type,
    });
  }
}

function attachFrames(sessionId) {
  return connection.send(
    'Target.setAutoAttach',
    {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe' }, { exclude: true }],
    },
    sessionId,
  );
}

async function startNetwork(tab) {
  if (tab.networkLog?.recording) return tab.networkLog.status();
  const log = new NetworkLog();
  const previous = tab.networkLog;
  tab.networkLog = log;
  try {
    if (!tab.manualNetwork) await connection.send('Network.enable', {}, tab.sessionId);
    await Promise.allSettled(
      [...tab.frameSessions.values()].map((session) => connection.send('Network.enable', {}, session)),
    );
    return log.status();
  } catch (error) {
    log.stop();
    tab.networkLog = previous;
    throw error;
  }
}

async function stopNetwork(tab, mainAlreadyDisabled = false) {
  const log = tab.networkLog;
  if (!log?.recording) return log?.status() ?? { recording: false, count: 0, pending: 0, dropped: 0 };
  const status = log.stop();
  const sessionsToDisable = [...tab.frameSessions.values()];
  if (!tab.manualNetwork && !mainAlreadyDisabled) sessionsToDisable.push(tab.sessionId);
  await Promise.allSettled(
    sessionsToDisable.map((session) => connection.send('Network.disable', {}, session)),
  );
  return status;
}

async function connect(signal) {
  if (await connection?.responsive(signal)) return;
  connection?.socket.close();
  const next = await connectChrome(onEvent, signal);
  connection = next;
  sessions.clear();
  for (const tab of [...tabs.values()]) {
    invalidateSnapshot(tab);
    tab.suspended = true;
    tab.frameSessions.clear();
    if (tab.browserIdentity !== next.identity || tab.contextId) {
      if (tab.downloadDirectory) await downloads.cleanup(tab.downloadDirectory);
      discardTab(tab);
    }
  }
}

async function cleanDisconnectedDownloads() {
  const directories = [...tabs.values()].map((tab) => tab.downloadDirectory).filter(Boolean);
  await Promise.allSettled(directories.map((directory) => downloads.cleanup(directory)));
}

function validatedUrl(value) {
  const parsed = new URL(value);
  if (!['http:', 'https:', 'data:'].includes(parsed.protocol) && parsed.href !== 'about:blank') {
    throw new Error('Use a supported page URL.');
  }
  if (parsed.username || parsed.password) throw new Error('Use a URL without embedded credentials.');
  return parsed.href;
}

function discardTab(tab) {
  tab.owner?.socket.close();
  tabs.delete(tab.id);
  sessions.delete(tab.sessionId);
  for (const child of tab.frameSessions.values()) sessions.delete(child);
  tab.finishLoad?.(new Error('The owned tab was closed or detached.'));
}

async function load(tab, method, params, deadline = Date.now() + timeout, signal) {
  const budget = Math.min(timeout, deadline - Date.now());
  const expired = () => Object.assign(new Error('The page did not finish loading.'), {
    details: { code: 'TIMEOUT' },
  });
  signal?.throwIfAborted();
  if (budget <= 0) throw expired();
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(expired()), budget);
  const aborted = () => reject(signal.reason);
  signal?.addEventListener('abort', aborted, { once: true });
  // A late load event from an earlier navigation must not satisfy a new wait.
  // Both the commit and the lifecycle event can precede the command reply.
  const loaded = new Set();
  let expected;
  const expect = id => {
    expected = id;
    if (loaded.has(id)) resolve();
  };
  tab.finishLoad = reject;
  if (method === 'Page.reload') tab.onCommit = expect;
  tab.onLoad = id => {
    if (id === expected) resolve();
    else if (id) loaded.add(id);
  };
  try {
    const change = connection.send(method, params, tab.sessionId, budget, signal).then(result => {
      if (result.errorText) throw new Error(result.errorText);
      if (result.isDownload) throw new Error('The URL started a download instead of opening a page.');
      if (method === 'Page.navigate') {
        if (result.loaderId) expect(result.loaderId);
        else resolve();
      }
    });
    await Promise.all([change, promise]);
    return { loaded: true };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', aborted);
    delete tab.finishLoad;
    delete tab.onCommit;
    delete tab.onLoad;
  }
}

async function openTab({ url: value, name, policy, disposable = false, renderMode }, signal) {
  if (renderMode && (!hiddenTabs || disposable))
    throw Error('renderMode is only available for regular tasks on attached Chrome.');
  const pageUrl = validatedUrl(value);
  await connect(signal);
  if (tabs.size >= 64) throw Error('Owned tab limit reached.');
  if (name && [...tabs.values()].some((t) => t.name === name))
    throw Error('This task already owns a tab with that name.');
  let targetId;
  let windowId;
  let owner;
  let contextId;
  let downloadDirectory;
  let tab;
  try {
    if (disposable) {
      ({ browserContextId: contextId } = await connection.send('Target.createBrowserContext', {
        disposeOnDetach: true,
      }));
      downloadDirectory = await downloads.configure(connection, contextId);
    }
    if (renderMode === 'minimized') {
      ({ targetId, windowId } = await openMinimized(connection));
    } else if (hiddenTabs && !contextId) {
      ({ targetId, owner } = await hiddenTabs.open(connection, signal));
    } else {
      ({ targetId } = await connection.send('Target.createTarget', {
        url: 'about:blank',
        background: true,
        focus: false,
        ...(contextId && { browserContextId: contextId, hidden: true }),
      }));
    }
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true });
    tab = {
      id: randomUUID(),
      name,
      policy,
      browserIdentity: connection.identity,
      frameStates: new Map(),
      issues: [],
      targetId,
      owner,
      windowId,
      sessionId,
      contextId,
      downloadDirectory,
      responses: [],
      dialog: false,
      frameSessions: new Map(),
    };
    if (owner) {
      if (!owner.connected) throw Error('The hidden tab expired before attachment.');
      owner.socket.addEventListener('close', () => {
        if (tabs.get(tab.id) === tab) discardTab(tab);
      }, { once: true });
    }
    tabs.set(tab.id, tab);
    sessions.set(sessionId, tab);
    await connection.send('Page.enable', {}, sessionId);
    await connection.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
    await attachFrames(sessionId);
    if (owner || contextId) await prepareHiddenTab(connection, sessionId);
    if (windowId !== undefined) await verifyMinimized(connection, targetId, windowId);
    signal?.throwIfAborted();
    if (pageUrl !== 'about:blank') await load(tab, 'Page.navigate', { url: pageUrl }, undefined, signal);
    return { tabId: tab.id, ...(name && { name }), ...(owner && { hidden: true }),
      ...(windowId !== undefined && { renderMode: 'minimized' }), disposable: Boolean(contextId), background: true };
  } catch (error) {
    if (!tab?.dialog || contextId || owner) {
      if (contextId)
        await connection
          .send('Target.disposeBrowserContext', { browserContextId: contextId })
          .catch(() => {});
      else if (owner) owner.socket.close();
      else if (windowId !== undefined) await closeMinimized(connection, targetId, windowId).catch(() => {});
      else if (targetId) await connection.send('Target.closeTarget', { targetId }).catch(() => {});
      if (downloadDirectory) await downloads.cleanup(downloadDirectory);
      if (tab) discardTab(tab);
      throw error;
    }
    throw new Error('A browser dialog requires user interaction on owned tab ' + tab.id + '.');
  }
}

async function closeTab(tab) {
  if (tab.browserIdentity !== connection.identity) throw Error('The original browser expired.');
  if (tab.contextId) {
    await connection.send('Target.disposeBrowserContext', { browserContextId: tab.contextId });
  } else if (tab.windowId !== undefined) {
    await closeMinimized(connection, tab.targetId, tab.windowId);
  } else if (!tab.owner) {
    const result = await connection.send('Target.closeTarget', { targetId: tab.targetId });
    if (!result.success) throw new Error('Chrome could not close the owned tab.');
  }
  discardTab(tab);
  if (tab.downloadDirectory) await downloads.cleanup(tab.downloadDirectory);
  return { closed: true };
}

// A background Chrome tab may not submit compositor frames until it has a capture consumer.
// Attach that consumer to this CDP session without activating the tab or changing its viewport.
export async function withCaptureSurface(tabId, capture) {
  ownedTarget(tabId);
  if (tabs.get(tabId).owner)
    throw Error('Hidden tabs have no screenshot surface. For screenshots, start a separate task with tabs/open renderMode="minimized". The original tab was not changed.');
  const { sessionId } = tabs.get(tabId);
  await connection.send(
    'Page.startScreencast',
    { format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32 },
    sessionId,
  );
  try {
    return await capture();
  } finally {
    await connection.send('Page.stopScreencast', {}, sessionId).catch(() => {});
  }
}

async function recover(tab, signal) {
  await connect(signal);
  if (!tabs.has(tab.id) || tab.browserIdentity !== connection.identity)
    throw Error('The original browser or target expired.');
  if (sessions.has(tab.sessionId)) return { tabId: tab.id, reconnected: false };
  const { targetInfo } = await connection.send('Target.getTargetInfo', { targetId: tab.targetId })
    .catch(error => {
      if (!/No target|not found/i.test(error.message)) throw error;
      discardTab(tab);
      throw Error('The original owned tab expired.');
    });
  const expected = targetInfo.type === 'page' || (tab.owner?.connected && targetInfo.type === 'other');
  if (!expected || targetInfo.targetId !== tab.targetId || tab.contextId || (tab.owner && !tab.owner.connected))
    throw Error('The owned target cannot be recovered.');
  const { sessionId } = await connection.send('Target.attachToTarget', {
    targetId: tab.targetId,
    flatten: true,
  });
  tab.sessionId = sessionId;
  sessions.set(sessionId, tab);
  invalidateSnapshot(tab);
  tab.manualNetwork = false;
  tab.networkLog?.stop();
  tab.responseWatch = undefined;
  tab.overrides?.clear();
  try {
    await connection.send('Page.enable', {}, sessionId);
    await connection.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
    await attachFrames(sessionId);
    if (tab.owner) await prepareHiddenTab(connection, sessionId);
    tab.suspended = false;
    tab.released = false;
  } catch (error) {
    sessions.delete(sessionId);
    for (const id of tab.frameSessions.values()) sessions.delete(id);
    tab.frameSessions.clear();
    await connection.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    throw error;
  }
  return { tabId: tab.id, reconnected: true, refreshSnapshot: true };
}

async function ensureTab(tabId, signal, allowReleased = false) {
  const tab = tabs.get(tabId);
  if (!tab) throw Error('Use the tabId returned by the tabs/open operation in this session.');
  if (tab.released && !allowReleased) throw Error('Use tabs/recover with this released tabId first.');
  await recover(tab, signal);
  return tab;
}
export function enforce(tabId, action) {
  const tab = tabs.get(tabId);
  if (
    tab?.policy?.actions &&
    !['close_tab', 'list_tabs', 'recover_tab', 'tabs.close'].includes(action) &&
    !tab.policy.actions.includes(action)
  )
    throw new BrowserRestriction('tab.action_policy', { action });
}
export function boundResult(tabId, value) {
  const max = tabs.get(tabId)?.policy?.outputBytes ?? 262144;
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes <= max) return value;
  return {
    ok: value.ok !== false && value.isError !== true,
    truncated: true,
    bytes,
    limit: max,
    ...(value.tabId && { tabId: value.tabId, background: value.background, disposable: value.disposable }),
    completedCount: value.completed?.length,
    ...(value.restriction && { restriction: value.restriction }),
    ...(value.failedStep && {
      failedStep: value.failedStep,
      phase: value.phase,
      code: value.code,
      error: value.error,
      resumeToken: value.resumeToken,
    }),
    hint: 'Narrow the selector, fields or limit.',
  };
}
function runWorkflow(tab, steps, signal, failureScreenshot, diagnostics, context) {
  return runTabWorkflow(
    { connection, withCaptureSurface, load, openTab, validatedUrl, downloads, enforce },
    tab,
    steps,
    signal,
    failureScreenshot,
    diagnostics,
    context,
  );
}

async function withObservation(tab, result, observe, signal) {
  if (!observe || signal?.aborted) return result;
  const options = observe === true ? {} : observe;
  try {
    const outcome = await runWorkflow(tab, [
      { action: 'snapshot', interactive: true, maxNodes: 25, ...options },
    ], signal);
    return { ...result, ...(outcome.ok
      ? { observation: outcome.completed[0].result }
      : { observationError: outcome.error }) };
  } catch (error) {
    if (error instanceof BrowserRestriction) return { ...result, observationRestriction: error.restriction };
    return { ...result, observationError: 'Could not read the page snapshot. Use snapshot to try the observation again.' };
  }
}
export async function runChrome(name, args, signal) {
  signal?.throwIfAborted();
  if (name === 'doctor') {
    const { runDoctor } = await import('./doctor.mjs');
    const status = await runDoctor(async () => {
      const config = browserMode();
      if (config.mode === 'attach' || config.endpoint || args.deep) {
        if (!await connection?.responsive(signal)) {
          const probe = await connectChrome(() => {}, signal, 3500);
          probe.socket.close();
        }
        return { ...browserMode(), available: true, running: true };
      }
      const available = await managedBrowserAvailable();
      return {
        ...config, available, running: false,
        ...(!available && { reason: 'Managed browser executable missing. Run agent-browser-mcp install chromium.' }),
      };
    }, browserMode());
    const disk = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version;
    Object.assign(status.service, {
      installedVersion: disk,
      restartRequired: disk !== manifest.version,
      ownedTabs: tabs.size,
    });
    if (args.deep) {
      const { runPlaywright } = await import('./playwright-tools.mjs');
      status.render = await runPlaywright(
        {
          browsers: args.browsers ?? ['chromium'],
          timeoutMs: 60000,
          code: "async page=>{await page.setContent('<h1>agent-browser</h1>');const image=await page.screenshot();if(await page.locator('h1').innerText()!=='agent-browser'||image.length<100)throw Error('Render failed');return {rendered:true,pngBytes:image.length};}",
        },
        signal,
      );
      status.healthy &&= status.render.ok;
    }
    return status;
  }
  if (name === 'reap_sessions') return (await import('./isolated.mjs')).reapIdle(args.idleMs);
  if (name === 'recipe_read') return { steps: await readRecipe(args.path) };
  if (name === 'read_rows') {
    const unique = [...new Set(args.tabIds)];
    for (const id of unique) {
      await ensureTab(id, signal);
      ownedTarget(id);
      enforce(id, 'extract');
    }
    const rows = await Promise.all(
      unique.map(async (id) => {
        const { tabIds, ...options } = args;
        delete options.tabId;
        const data = await runWorkflow(tabs.get(id), [{ action: 'extract', ...options }], signal);
        return { tabId: id, ...boundResult(id, data) };
      }),
    );
    return { ok: rows.every((r) => r.ok), source: 'webpage', tabs: rows };
  }
  if (name === 'open_tab') {
    const opened = await openTab(args, signal);
    const tab = tabs.get(opened.tabId);
    const result = await withObservation(tab, opened, args.observe, signal);
    if (signal?.aborted) {
      if (tab && (!tab.dialog || tab.contextId || tab.owner)) await closeTab(tab);
      signal.throwIfAborted();
    }
    return boundResult(opened.tabId, result);
  }
  if (name === 'list_tabs') {
    return {
      tabs: [...tabs.values()].map((tab) => ({
        tabId: tab.id,
        ...(tab.name && { name: tab.name }),
        ...(tab.owner && { hidden: true }),
        ...(tab.windowId !== undefined && { renderMode: 'minimized' }),
        disposable: Boolean(tab.contextId),
        ...(!connection?.connected || tab.suspended ? { connected: false } : {}),
      })),
    };
  }
  // Progress is deliberately readable while a download is running outside
  // the queue. It must never replace that workflow's connection.
  if (name === 'download_progress') {
    const tab = tabs.get(args.tabId);
    if (!tab || tab.released) throw Error('Use an open tabId from this agent_browser connection.');
    return tab.downloadProgress ?? { state: 'idle' };
  }
  if (name === 'recover_tab' && tabs.has(args.tabId)) return recover(tabs.get(args.tabId), signal);
  const tab = await ensureTab(args.tabId, signal, name === 'close_tab');
  if (tab.dialog && name !== 'cdp_command' && !(name === 'close_tab' && (tab.contextId || tab.owner)))
    throw new BrowserRestriction('workflow.prompt');

  switch (name) {
    case 'release_tab': {
      if (
        tab.contextId ||
        tab.manualNetwork ||
        tab.networkLog?.recording ||
        tab.overrides?.size ||
        tab.unknownEmulation
      )
        throw Error('Release requires a regular tab without active debug settings.');
      tab.suspended = true;
      try {
        await connection.send('Target.detachFromTarget', { sessionId: tab.sessionId });
      } catch (error) {
        tab.suspended = false;
        throw error;
      }
      sessions.delete(tab.sessionId);
      for (const id of tab.frameSessions.values()) sessions.delete(id);
      tab.frameSessions.clear();
      invalidateSnapshot(tab);
      tab.released = true;
      return { tabId: tab.id, connected: false };
    }
    case 'clipboard_write':
      if (args.scope === 'system') await systemClipboard('write', args.value);
      else tab.clipboard = args.value;
      return { scope: args.scope ?? 'task', characters: args.value.length };
    case 'recipe_record':
      tab.record = [];
      tab.recordOverflow = false;
      return { recording: true };
    case 'recipe_finish':
    case 'recipe_save': {
      validateFilePath(args.outputPath);
      if (name === 'recipe_finish' && (!tab.record?.length || tab.recordOverflow))
        throw Error('Recording empty or exceeded 30 steps.');
      const steps = name === 'recipe_save' ? args.steps : recordedSteps(tab.record);
      const json = JSON.stringify({ format: 'agent-browser/1', steps }, null, 2);
      if (Buffer.byteLength(json) > 131072) throw Error('Recipe exceeds 128 KiB.');
      await writeFile(args.outputPath, json, { flag: 'wx' });
      if (name === 'recipe_finish') tab.record = undefined;
      return { path: args.outputPath, count: steps.length };
    }
    case 'recipe_run':
      return runWorkflow(tab, instantiate(await readRecipe(args.path), args.parameters ?? {}), signal);
    case 'continue_steps': {
      const pending = tab.resume;
      if (!pending || pending.token !== args.token)
        throw Error('Continuation expired or belongs to another tab.');
      const guard = normalizeLocatorFields(args.guard, '/arguments/guard');
      if (!guard.locators && !guard.ready && !guard.urlIs && !guard.response)
        throw Error('Supply a verifiable postcondition.');
      const { device, cursor, diagnostics } = pending;
      const send = (method, params) => connection.send(method, params, tab.sessionId);
      return withDevice(tab, device, send, async () => {
        const verified = await runWorkflow(tab, [
          { action: 'assert', ...guard, framePath: cursor.frame.path },
        ], signal, undefined, false, { guardFrame: cursor.frame });
        if (tab.resume !== pending) throw Error('Continuation expired during verification.');
        if (!verified.ok) return { ...verified, resumeToken: args.token };
        const next = await runWorkflow(tab, pending.steps, signal, undefined, diagnostics, { device, resume: pending });
        return { ...next, recovered: true };
      });
    }
    case 'navigate_tab':
      return withObservation(tab, await load(tab, 'Page.navigate', { url: validatedUrl(args.url) }), args.observe, signal);
    case 'reload_tab':
      return withObservation(tab, await load(tab, 'Page.reload', {}), args.observe, signal);
    case 'cdp_command': {
      checkCommand(args.method);
      const params = args.params ?? {};
      if (tab.owner && args.method === 'Emulation.clearDeviceMetricsOverride') {
        await prepareHiddenTab(connection, tab.sessionId);
        tab.overrides?.delete('Emulation.setDeviceMetricsOverride');
        return {};
      }
      // Keep the underlying view size intact so clearing the override also
      // restores an inactive tab without showing it.
      if (args.method === 'Emulation.setDeviceMetricsOverride') {
        const options = { ...params, dontSetVisibleSize: true };
        const result = await connection.send(args.method, options, tab.sessionId);
        (tab.overrides ??= new Map()).set(args.method, options);
        return result;
      }
      const result = await connection.send(args.method, params, tab.sessionId);
      if (args.method.startsWith('Emulation.set')) (tab.overrides ??= new Map()).set(args.method, params);
      if (args.method === 'Emulation.clearDeviceMetricsOverride')
        tab.overrides?.delete('Emulation.setDeviceMetricsOverride');
      if (args.method === 'Network.enable') tab.manualNetwork = true;
      if (args.method === 'Network.disable') {
        tab.manualNetwork = false;
        await stopNetwork(tab, true);
      }
      return result;
    }
    case 'page_environment': {
      const { result, exceptionDetails } = await connection.send(
        'Runtime.evaluate',
        {
          expression:
            '({width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale, visibility: document.visibilityState})',
          returnByValue: true,
        },
        tab.sessionId,
      );
      if (exceptionDetails) throw new Error('The page environment could not be read.');
      return result.value;
    }
    case 'network_responses':
      return { responses: tab.responses };
    case 'network_start':
      return startNetwork(tab);
    case 'network_stop':
      return stopNetwork(tab);
    case 'network_log':
      if (!tab.networkLog) throw new Error('Start network recording on this tab first.');
      return tab.networkLog.list(args);
    case 'network_export':
      if (!tab.networkLog) throw new Error('Start network recording on this tab first.');
      validateFilePath(args.outputPath);
      return tab.networkLog.export(args);
    case 'run_steps':
      if (args.device) enforce(tab.id, 'emulate');
      return withDevice(
        tab,
        args.device,
        (method, params) => connection.send(method, params, tab.sessionId),
        () => runWorkflow(tab, args.steps, signal, args.failureScreenshot, args.diagnostics, { device: args.device }),
      );
    case 'close_tab':
      return closeTab(tab);
    default:
      throw new Error('Unknown tool.');
  }
}

export async function diagnosticTarget(tabId, signal, closing = false) {
  await ensureTab(tabId, signal, closing);
  return ownedTarget(tabId, closing);
}

export function ownedTarget(tabId, allowDialog = false) {
  const tab = tabs.get(tabId);
  if (!tab || !connection?.connected || tab.suspended)
    throw new Error('Use an open tabId from this agent_browser connection.');
  if (tab.dialog && !allowDialog) throw new Error('A browser dialog requires user interaction.');
  return tab.targetId;
}

export async function closeChrome() {
  // Released hidden targets also expire with their creating MCP session.
  // This works even when the shared operations socket has already dropped.
  for (const tab of [...tabs.values()]) {
    if (tab.owner) discardTab(tab);
  }
  if (hiddenTabs && tabs.size && !connection?.connected) await connect().catch(() => {});
  if (connection?.connected) {
    const owned = [...tabs.values()].filter(tab => (!tab.dialog || tab.contextId) && !(hiddenTabs && tab.released));
    await Promise.allSettled(owned.map(closeTab));
    connection.socket.close();
  } else {
    await cleanDisconnectedDownloads();
  }
}
