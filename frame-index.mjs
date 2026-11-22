import { readSnapshot } from './snapshots.mjs';
export async function documentCall(scope, fn, arg) {
  const { executionContextId } = await scope.send('Page.createIsolatedWorld', {
    frameId: scope.frameId,
    worldName: 'agent-browser-workflow',
  });
  const { result, exceptionDetails } = await scope.send('Runtime.evaluate', {
    contextId: executionContextId,
    expression: '(' + fn.toString() + ')(' + JSON.stringify(arg ?? null) + ')',
    returnByValue: true,
  });
  if (exceptionDetails) throw Error('Page inspection failed. Check the selector and document.');
  return result.value;
}
function frameSelectors() {
  return Array.from(document.querySelectorAll('iframe,frame'))
    .slice(0, 32)
    .map((el) => {
      if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1)
        return '#' + CSS.escape(el.id);
      const parts = [];
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const index = Array.prototype.indexOf.call(n.parentNode.children, n) + 1;
        parts.unshift(n.localName + ':nth-child(' + index + ')');
      }
      return parts.join('>');
    });
}
export async function snapshotFrames(frame, step) {
  const frames = [],
    queue = [[]];
  let budget = step.maxNodes ?? 100;
  while (queue.length && frames.length < 32 && budget > 0) {
    const path = queue.shift(),
      scope = await frame(path, undefined, false);
    const result = scope.updateSnapshot(await readSnapshot(scope, { ...step, maxNodes: budget }));
    const children = path.length < 5 ? await documentCall(scope, frameSelectors) : [];
    frames.push({ framePath: path, ...result });
    budget -= result.nodes.length;
    for (const selector of children) queue.push([...path, selector]);
  }
  return { frames, truncated: queue.length > 0 || frames.some((f) => f.truncated) };
}
export async function overlays(scope, step) {
  const output = [];
  if (step.annotate) {
    const snap = scope.updateSnapshot(await readSnapshot(scope, { interactive: true, maxNodes: 60 }));
    for (const n of snap.nodes.filter((n) => n.ref)) {
      const box = await scope.send('DOM.getBoxModel', { backendNodeId: n.backendNodeId }).catch(() => null);
      if (!box) continue;
      const [x, y, r, , , b] = box.model.border;
      output.push({ x: x + scope.x, y: y + scope.y, width: r - x, height: b - y, ref: n.ref });
    }
  }
  if (step.mask?.length) {
    const boxes = await documentCall(
      scope,
      (selectors) =>
        selectors.flatMap((selector) =>
          Array.from(document.querySelectorAll(selector), (e) => {
            const { x, y, width, height } = e.getBoundingClientRect();
            return { x, y, width, height };
          }),
        ),
      step.mask,
    );
    output.push(...boxes.map((b) => ({ ...b, x: b.x + scope.x, y: b.y + scope.y, mask: true })));
  }
  return output;
}
