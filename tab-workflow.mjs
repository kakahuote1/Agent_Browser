import Ajv from 'ajv';
import { BrowserRestriction } from './browser-restrictions.mjs';
import { randomUUID } from 'node:crypto';
import { selectFrame } from './frames.mjs';
import { updateSnapshot } from './snapshots.mjs';
import { snapshotFrames, overlays } from './frame-index.mjs';
import { watchResponse } from './response-watch.mjs';
import { saveSessionResource } from './downloads.mjs';
import { runSteps, stepsSchema } from './workflow.mjs';
import { validateArguments } from './spec.mjs';
import { validateFilePath, systemClipboard } from './task-files.mjs';
let schemaCheck;
function validateTree(steps, depth = 0, path = '/steps') {
  if (depth > 3) throw Error('Workflow nesting limit exceeded.');
  schemaCheck ??= new Ajv({ strict: false }).compile(stepsSchema);
  validateArguments(schemaCheck, steps, path);
  for (const [index, step] of steps.entries()) {
    if (step.steps) validateTree(step.steps, depth + 1, `${path}/${index}/steps`);
    if (step.elseSteps?.length) validateTree(step.elseSteps, depth + 1, `${path}/${index}/elseSteps`);
  }
}
function remainder(steps, path) {
  const [index, branch, ...rest] = path;
  if (!branch) return steps.slice(index);
  const parent = steps[index - 1],
    sub = branch === 'else' ? parent.elseSteps : parent.steps;
  const tail = remainder(sub, rest);
  if (parent.action === 'repeat' && branch < parent.count)
    tail.push({ ...parent, count: parent.count - branch });
  return tail.concat(steps.slice(index));
}

export async function runTabWorkflow(
  { connection, withCaptureSurface, load, openTab, validatedUrl, downloads, enforce },
  tab,
  steps,
  signal,
  failureScreenshot,
  diagnostics = false,
) {
  validateTree(steps);
  const checkSteps = (items) => {
    for (const step of items) {
      enforce(tab.id, step.action);
      if (step.observe) enforce(tab.id, 'snapshot');
      if (step.steps) checkSteps(step.steps);
      if (step.elseSteps) checkSteps(step.elseSteps);
    }
  };
  checkSteps(steps);
  if (failureScreenshot) {
    validateFilePath(failureScreenshot);
    enforce(tab.id, 'screenshot');
  }
  if (steps.some((step) => !['snapshot', 'find', 'extract', 'wait', 'assert'].includes(step.action)))
    tab.resume = undefined;

  const sendTo = (sessionId) => (method, params, requestTimeout) => {
    signal?.throwIfAborted();
    if (tab.dialog) throw new BrowserRestriction('workflow.prompt');
    if (tab.requestedFilePicker) throw new BrowserRestriction('workflow.file_picker');
    return connection.send(method, params, sessionId, requestTimeout);
  };
  const send = sendTo(tab.sessionId);
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  const debug = diagnostics || Boolean(failureScreenshot);
  const networkForEvidence = debug && !tab.manualNetwork && !tab.networkLog?.recording;
  const debugSessions = [tab.sessionId, ...tab.frameSessions.values()];
  try {
    if (debug) {
      tab.issues.length = 0;
      await Promise.all(debugSessions.map((id) => sendTo(id)('Runtime.enable', {})));
    }
    if (networkForEvidence) await Promise.all(debugSessions.map((id) => sendTo(id)('Network.enable', {})));
    tab.workflowActive = true;
    await Promise.all(
      [...tab.frameSessions.values()].map((id) =>
        sendTo(id)('Page.setInterceptFileChooserDialog', { enabled: true }),
      ),
    );
    const frame = async (path, ref, scroll = true) => {
      if (!path && ref) path = [...tab.frameStates.values()]
        .find(({ state }) => state.refs.has(ref) || state.candidateRefs?.has(ref))?.path;
      const generation = tab.snapshotGeneration;
      const scope = await selectFrame(
        send,
        path,
        (id) => (tab.frameSessions.has(id) ? sendTo(tab.frameSessions.get(id)) : undefined),
        scroll,
      );
      scope.updateSnapshot = (data, since) => {
        if (generation !== tab.snapshotGeneration) throw Error('Document changed during snapshot.');
        const { state, result } = updateSnapshot(
          tab.frameStates.get(scope.frameId)?.state,
          scope.frameId,
          data,
          since,
        );
        if (tab.frameStates.size >= 64 && !tab.frameStates.has(scope.frameId))
          tab.frameStates.delete(tab.frameStates.keys().next().value);
        tab.frameStates.set(scope.frameId, { path: path ?? [], state });
        return result;
      };
      scope.nodeForRef = (ref) => {
        const state = tab.frameStates.get(scope.frameId)?.state;
        return state?.refs.get(ref) ?? state?.candidateRefs?.get(ref);
      };
      scope.candidateRef = (backendNodeId) => {
        if (!backendNodeId || generation !== tab.snapshotGeneration) return;
        if (!tab.frameStates.has(scope.frameId))
          scope.updateSnapshot({ nodes: [], truncated: false, settings: '' });
        const { state } = tab.frameStates.get(scope.frameId);
        const ref = `${state.namespace}:${backendNodeId}`;
        if (state.refs.has(ref)) return ref;
        state.candidateRefs ??= new Map();
        if (state.candidateRefs.size >= 12 && !state.candidateRefs.has(ref))
          state.candidateRefs.delete(state.candidateRefs.keys().next().value);
        state.candidateRefs.set(ref, backendNodeId);
        return ref;
      };
      return scope;
    };
    const api = {
      frame,
      frameSnapshot: (step) => snapshotFrames(frame, step),
      overlays,
      clipboard: (scope) => (scope === 'system' ? systemClipboard('read') : (tab.clipboard ?? '')),
      openLink: (url, name) => openTab({ url, name, policy: tab.policy, disposable: Boolean(tab.contextId) }),
      async armResponse(filter) {
        const watch = watchResponse(filter);
        tab.responseWatch = watch;
        const ownNetwork = !networkForEvidence && !tab.manualNetwork && !tab.networkLog?.recording;
        const ids = [tab.sessionId, ...tab.frameSessions.values()];
        const release = async () => {
          tab.responseWatch = undefined;
          if (ownNetwork)
            await Promise.allSettled(
              [tab.sessionId, ...tab.frameSessions.values()].map((id) =>
                connection.send('Network.disable', {}, id),
              ),
            );
        };
        try {
          if (ownNetwork) await Promise.all(ids.map((id) => sendTo(id)('Network.enable', {})));
        } catch (error) {
          await release();
          throw error;
        }
        return release;
      },
      awaitResponse: (_filter, deadline) => tab.responseWatch.wait(deadline, signal),
      validateUrl: validatedUrl,
      send: (method, params, limit) =>
        method === 'Page.captureScreenshot'
          ? withCaptureSurface(tab.id, () => send(method, params, limit))
          : send(method, params, limit),
      verifyInteraction() {
        signal?.throwIfAborted();
        if (tab.dialog) throw new BrowserRestriction('workflow.prompt');
        if (tab.requestedFilePicker) throw new BrowserRestriction('workflow.file_picker');
      },
      navigate: (address) => load(tab, 'Page.navigate', { url: validatedUrl(address) }),
      reload: () => load(tab, 'Page.reload', {}),
      canDownload: Boolean(tab.contextId),
      async trackDownload(run) {
        tab.downloadProgress = { state: 'running', receivedBytes: 0 };
        try {
          const result = await run();
          tab.downloadProgress = { state: 'completed', receivedBytes: result.bytes, verified: true };
          return result;
        } catch (error) {
          tab.downloadProgress = { ...tab.downloadProgress, state: 'failed', verified: false };
          throw error;
        }
      },
      download: (destination, deadline, trigger) =>
        downloads.capture(connection, tab, destination, deadline, trigger),
      sessionDownload: (scope, url, destination, deadline) =>
        saveSessionResource(scope, url, destination, deadline, (bytes) => {
          tab.downloadProgress.receivedBytes = bytes;
        }),
    };
    const outcome = await runSteps(steps, api);
    if (outcome.ok && tab.record) {
      if (tab.record.length + steps.length <= 30) tab.record.push(...structuredClone(steps));
      else tab.recordOverflow = true;
    }
    if (!outcome.ok) {
      outcome.evidence = { issues: tab.issues.slice(-5), responses: tab.responses.slice(-4) };
      if (failureScreenshot && !tab.contextId) {
        const snap = await runSteps([{ action: 'screenshot', outputPath: failureScreenshot }], api);
        if (snap.ok) outcome.evidence.screenshot = failureScreenshot;
        else outcome.evidence.captureError = snap.error;
      }
      if (outcome.phase === 'dispatched' || outcome.phase === 'dispatch-attempted') {
        const token = randomUUID();
        tab.resume = { token, steps: remainder(steps, outcome.location ?? [outcome.failedStep]) };
        outcome.resumeToken = token;
      }
    }
    return outcome;
  } finally {
    if (networkForEvidence)
      await Promise.allSettled(debugSessions.map((id) => connection.send('Network.disable', {}, id)));
    if (debug)
      await Promise.allSettled(debugSessions.map((id) => connection.send('Runtime.disable', {}, id)));
    tab.workflowActive = false;
    tab.requestedFilePicker = false;
    await Promise.allSettled(
      [tab.sessionId, ...tab.frameSessions.values()].map((id) =>
        connection.send('Page.setInterceptFileChooserDialog', { enabled: false }, id),
      ),
    );
  }
}
