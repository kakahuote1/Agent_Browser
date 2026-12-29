import { randomUUID } from 'node:crypto';

const controls = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'switch',
  'combobox',
  'listbox',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'slider',
  'spinbutton',
  'treeitem',
  'disclosuretriangle',
  'disclosuretrianglegrouped',
  'inputtime',
  'date',
  'datetime',
  'colorwell',
]);
const documentRoles = new Set(['rootwebarea', 'webarea', 'iframe', 'iframepresentational', 'document']);
const stateNames = ['busy', 'checked', 'disabled', 'expanded', 'pressed', 'required', 'selected'];

function interactiveNode(node) {
  const role = node.role?.value?.toLowerCase();
  return (
    controls.has(role) ||
    (!documentRoles.has(role) &&
      node.properties?.some(
        ({ name, value }) => (name === 'focusable' || name === 'editable') && Boolean(value.value),
      ))
  );
}

async function selectedTree(scope, selector, depth) {
  const { frameId, send } = scope;
  const { executionContextId } = await send('Page.createIsolatedWorld', {
    frameId,
    worldName: 'agent-browser-workflow',
  });
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    contextId: executionContextId,
    expression:
      '(() => { const nodes = document.querySelectorAll(' +
      JSON.stringify(selector) +
      '); return nodes.length === 1 ? nodes[0] : null; })()',
  });
  if (exceptionDetails) throw new Error('Invalid CSS selector for the snapshot region.');
  if (!result?.objectId) throw new Error('The snapshot selector must match exactly one element.');
  let backendNodeId;
  try {
    const { node } = await send('DOM.describeNode', { objectId: result.objectId });
    backendNodeId = node.backendNodeId;
  } finally {
    await send('Runtime.releaseObject', { objectId: result.objectId }).catch(() => {});
  }

  function subtree(nodes, partial) {
    const ids = new Map(nodes.map(node => [node.nodeId, node]));
    const root = nodes.find(node => node.backendDOMNodeId === backendNodeId);
    const filtered = [];
    const visited = new Set();
    function visit(node, remaining) {
      if (!node) return !partial;
      if (visited.has(node.nodeId)) return true;
      visited.add(node.nodeId);
      filtered.push(node);
      if (remaining === 0) return true;
      if (partial && !node.childIds) return false;
      return (node.childIds ?? []).every(id => visit(ids.get(id), remaining - 1));
    }
    return visit(root, depth) ? filtered : null;
  }

  // Use a partial tree only if it covers the requested depth. Keep the
  // background-safe full traversal for incomplete or unavailable responses.
  let partial;
  try {
    partial = await send('Accessibility.getPartialAXTree', {
      backendNodeId, fetchRelatives: depth !== 0,
    }, 400);
  } catch (error) {
    if (error.restriction || error.name === 'AbortError') throw error;
  }
  if (partial?.nodes) {
    const result = subtree(partial.nodes, true);
    if (result) return result;
  }
  const { nodes } = await send('Accessibility.getFullAXTree', { frameId });
  return subtree(nodes, false);
}

function snapshotNode(node) {
  const properties = new Map(node.properties?.map(({ name, value }) => [name, value.value]));
  const state = {};
  for (const name of stateNames) {
    const value = properties.get(name);
    if (value === true || value === 'true') state[name] = true;
    else if (value === false || value === 'false') state[name] = false;
    else if (value === 'mixed' && (name === 'checked' || name === 'pressed')) state[name] = value;
  }
  return {
    role: node.role?.value,
    name: node.name?.value?.slice(0, 240),
    backendNodeId: node.backendDOMNodeId,
    ...(Object.keys(state).length && { state }),
  };
}

export async function readSnapshot(scope, { selector, interactive = false, depth = 8, maxNodes = 100 }) {
  const nodes = selector
    ? await selectedTree(scope, selector, depth)
    : (await scope.send('Accessibility.getFullAXTree', { frameId: scope.frameId, depth })).nodes;
  const visible = nodes.filter((node) => !node.ignored && (!interactive || interactiveNode(node)));
  return {
    settings: JSON.stringify([selector ?? null, interactive, depth, maxNodes]),
    truncated: visible.length > maxNodes,
    nodes: visible.slice(0, maxNodes).map(snapshotNode),
  };
}

function sameNode(a, b) {
  return (
    a.role === b.role &&
    a.name === b.name &&
    a.backendNodeId === b.backendNodeId &&
    JSON.stringify(a.state) === JSON.stringify(b.state)
  );
}

function difference(previous, next) {
  let index = 0;
  const commonLength = Math.min(previous.length, next.length);
  while (index < commonLength && sameNode(previous[index], next[index])) index++;
  let tail = 0;
  while (
    tail < commonLength - index &&
    sameNode(previous[previous.length - tail - 1], next[next.length - tail - 1])
  )
    tail++;
  return { index, deleteCount: previous.length - index - tail, nodes: next.slice(index, next.length - tail) };
}

export function updateSnapshot(previous, frameId, { nodes, truncated, settings }, since) {
  const sameFrame = previous?.frameId === frameId;
  const namespace = sameFrame ? previous.namespace : randomUUID().slice(0, 12);
  const refs = new Map();
  for (const node of nodes) {
    if (!node.backendNodeId) continue;
    node.ref = namespace + ':' + node.backendNodeId;
    refs.set(node.ref, node.backendNodeId);
  }
  const comparable = sameFrame && previous.settings === settings;
  const change = comparable ? difference(previous.nodes, nodes) : undefined;
  const unchanged = change && !change.deleteCount && !change.nodes.length && truncated === previous.truncated;
  const revision = unchanged ? previous.revision : randomUUID();
  const state = { frameId, namespace, refs, nodes, truncated, settings, revision };
  let result = { nodes, truncated, revision };
  if (since !== undefined) {
    if (!comparable || since !== previous.revision) result.kind = 'full';
    else if (unchanged) result = { kind: 'unchanged', revision, truncated };
    else result = { kind: 'delta', baseRevision: since, revision, truncated, change };
  }
  return { state, result };
}
