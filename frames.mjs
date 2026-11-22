export async function selectFrame(topSend, selectors, childSession, scroll = true) {
  const initial = await topSend('Page.getFrameTree');
  let scope = { send: topSend, frameId: initial.frameTree.frame.id, x: 0, y: 0 };
  for (const selector of selectors ?? []) {
    const { executionContextId } = await scope.send('Page.createIsolatedWorld', {
      frameId: scope.frameId,
      worldName: 'agent-chrome-workflow',
    });
    const { result } = await scope.send('Runtime.evaluate', {
      contextId: executionContextId,
      expression:
        '(() => { const matches = document.querySelectorAll(' +
        JSON.stringify(selector) +
        '); return matches.length === 1 ? matches[0] : null; })()',
    });
    if (!result?.objectId) throw new Error('Could not find the requested iframe.');
    let frameId;
    let position;
    try {
      const info = await scope.send('DOM.describeNode', { objectId: result.objectId });
      frameId = info.node.frameId;
      if (!frameId || !['IFRAME', 'FRAME'].includes(info.node.nodeName))
        throw new Error('The locator is not an available iframe.');
      const box = await scope.send('Runtime.callFunctionOn', {
        objectId: result.objectId,
        returnByValue: true,
        arguments: [{ value: scroll }],
        functionDeclaration:
          'function (scroll) { if(scroll)this.scrollIntoView({block:"center",inline:"center",behavior:"instant"}); const r=this.getBoundingClientRect(); return {x:r.left+this.clientLeft,y:r.top+this.clientTop}; }',
      });
      position = box.result.value;
    } finally {
      await scope.send('Runtime.releaseObject', { objectId: result.objectId }).catch(() => {});
    }
    scope = {
      send: childSession(frameId) ?? scope.send,
      frameId,
      x: scope.x + position.x,
      y: scope.y + position.y,
    };
  }
  return scope;
}
