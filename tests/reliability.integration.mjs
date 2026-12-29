import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserTestEnv } from './browser-env.mjs';

const css = css => ({ css });
const read = row => ({ action: 'extract', row, fields: { text: ':scope' } });
const click = { action: 'click', locator: css('#once') };
const guard = { locator: css('#count'), contains: '1' };
const broken = { ...click, timeoutMs: 500, expect: { locator: css('#missing') } };
const html = `<!doctype html><meta charset=utf-8>
<button id="once" onclick="count.textContent=++window.clicks; recordTheme()">Apply</button>
<p id="count">0</p><p id="theme"></p><p id="status">Done</p>
<section id="area"><b>Inside</b><a href="https://example.test/a">A</a><a href="https://example.test/b">B</a></section>
<div id="data"><script type="application/ld+json">{"ok":true}</script></div>
<script type="application/ld+json">{"ok":false}</script>
<a href="https://example.test/c">Outside</a>
<input id="a" onfocus="document.getElementById('b').focus()"><input id="b">
<input id="num" type="number" value="8"><output id="values"></output>
<input id="coerce" oninput="this.value='changed'">
<select id="rollback" onchange="this.value='a'"><option>a</option><option>b</option></select>
<select id="multi" multiple><option disabled>a</option><option>a</option><option>b</option></select>
<input id="deferred" onfocus="queueMicrotask(()=>document.getElementById('b').focus())">
<input id="replace" onfocus="this.replaceWith(this.cloneNode());document.getElementById('b').focus()">
<div id="host"></div><p id="keys">none</p>
<iframe id="inner" srcdoc="<button id='start' onclick='this.textContent=&quot;Started&quot;'>Start</button><p id='status'>Pending</p>"></iframe>
<iframe id="other" srcdoc="<input id='inside' onfocus='parent.document.getElementById(&quot;b&quot;).focus()'><button id='swap' onclick='parent.swap()'>Swap</button>"></iframe>
<button id="arm" onclick="arm()">Arm</button><button id="later" hidden onclick="count.textContent=++window.clicks">Later</button>
<button id="sync" onclick="fetch('data:text/plain,fixture')">Sync</button>
<script>
window.clicks=0;
function swap() {
  const target = document.querySelector('#other');
  const replacement = target.cloneNode();
  replacement.srcdoc = '<p id="status">Done</p>';
  target.replaceWith(replacement);
}
const count=document.querySelector('#count');
function recordTheme() { document.querySelector('#theme').textContent+=matchMedia('(prefers-color-scheme:dark)').matches?'D':'L'; }
recordTheme();
function values() { document.querySelector('#values').textContent=['a','b','num'].map(id=>id+'='+document.getElementById(id).value).join(','); }
values(); document.addEventListener('input',values);
const outer=document.getElementById('host').attachShadow({mode:'open'});
outer.innerHTML='<div id="child"></div>';
const inner=outer.querySelector('#child').attachShadow({mode:'open'}); inner.innerHTML='<input id="deep">';
inner.querySelector('#deep').onkeydown=e=>document.querySelector('#keys').textContent=e.key;
function arm(){setTimeout(async()=>{await (await fetch('data:text/plain,fixture')).text();document.querySelector('#later').hidden=false},450)}
</script>`;

test('Chrome workflow reliability over MCP stdio', { timeout: 90000 }, async t => {
  const client = new Client({ name: 'workflow-regression', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../main.mjs', import.meta.url))],
    env: browserTestEnv(), stderr: 'pipe',
  }));
  t.after(() => client.close());
  const call = async (name, args) => {
    const r = await client.callTool({ name: 'agent_browser_' + name, arguments: args });
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  async function check(name, run, fixture = html) {
    await t.test(name, async sub => {
      const page = await call('action', { operation: 'tabs', arguments: {
        action: 'open', url: 'data:text/html;charset=utf-8,' + encodeURIComponent(fixture),
      } });
      const { tabId } = page;
      assert.ok(tabId && page.background, JSON.stringify(page));
      const act = (operation, args, variant) => call('action', { tabId, operation, arguments: args, variant });
      sub.after(async () => assert.equal((await act('tabs', { action: 'close' })).closed, true));
      const flow = (steps, options) => call('workflow', { tabId, steps, ...options });
      const text = async row => (await flow([read(row)])).completed[0].result.rows[0].text;
      const resume = (r, condition = guard) => {
        assert.ok(r.resumeToken, JSON.stringify(r));
        return act('continue', { token: r.resumeToken, guard: condition });
      };
      await run({ act, flow, text, resume });
    });
  }
  const routes = `<!doctype html><p id="status">Ready</p><button id="once" onclick="this.textContent='1'">0</button>
    <button id="route" onclick="setTimeout(()=>{history.replaceState(null,'','#done');document.querySelector('#marker').hidden=false},350)">Change</button>
    <p id="marker" hidden>Visible on done</p>`;
  await check('B01/B02 - branch and expectation use a single document state', async ({ flow, text }) => {
    const initial = 'data:text/html;charset=utf-8,' + encodeURIComponent(routes);
    const r = await flow([{ action: 'if', urlIs: 'https://other.invalid/', locator: css('#status'),
      timeoutMs: 150, steps: [click] }]);
    assert.equal(r.completed[0].result.matched, false);
    const condition = { urlIs: initial, ready: 'complete', locator: css('#marker') };
    const moved = await flow([{ action: 'click', locator: css('#route'), timeoutMs: 1600, expect: condition }, click]);
    assert.equal(moved.code, 'VERIFICATION_FAILED', JSON.stringify(moved));
    assert.ok(moved.completed[0].verifyMs > 0);
    assert.equal(await text('#once'), '0');
    const good = await flow([{ action: 'assert', ...condition, urlIs: initial + '#done' }]);
    assert.ok(good.ok, JSON.stringify(good));
  }, routes);
  await check('B04 - controlled select rollback and enabled multi-select', async ({ flow, text }) => {
    const failed = await flow([{ action: 'select', locator: css('#rollback'), values: ['b'] }, click]);
    assert.equal(failed.code, 'VALUE_REJECTED');
    assert.equal(failed.phase, 'dispatched');
    assert.equal(await text('#count'), '0');
    const accepted = await flow([{ action: 'select', locator: css('#multi'), values: ['a','b'] },
      { action: 'assert', locator: css('#multi option:disabled:checked'), state: 'hidden' }]);
    assert.ok(accepted.ok, JSON.stringify(accepted));
  });
  await check('01 - continuation verifies the original iframe, never its parent', async ({ flow, resume, text }) => {
    const condition = { locator: css('#status'), contains: 'Done' };
    const r = await flow([{ action: 'click', framePath: ['#inner'], locator: css('#start'),
      expect: condition, timeoutMs: 400 }, click]);
    assert.equal(r.code, 'VERIFICATION_FAILED');
    const wrong = await resume(r, condition);
    assert.equal(wrong.ok, false);
    assert.equal(await text('#count'), '0');
    const good = await resume(r, { locator: css('#start'), contains: 'Started' });
    assert.equal(good.recovered, true);
    assert.equal(await text('#count'), '1');
  });
  await check('01 - a replacement frame with the same selector cannot release the guard', async ({ flow, resume, text }) => {
    const r = await flow([{ ...broken, framePath: ['#other'], locator: css('#swap') }, click]);
    const status = { locator: css('#status'), contains: 'Done' };
    assert.ok((await flow([{ action: 'assert', framePath: ['#other'], ...status }])).ok);
    const next = await resume(r, status);
    assert.ok(next.ok === false || next.code === 'HANDLE_INVALID', JSON.stringify(next));
    assert.equal(await text('#count'), '0');
  });
  await check('02 - type and paste do not write after focus redirection', async ({ act, flow, text }) => {
    await act('clipboard', { scope: 'task', value: 'clip' }, 'write');
    for (const step of [{ action: 'type', value: 'input' }, { action: 'paste' }]) {
      const r = await flow([{ ...step, locator: css('#a') }, click]);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'FOCUS_CHANGED');
      assert.equal(await text('#values'), 'a=,b=,num=8');
      assert.equal(await text('#count'), '0');
    }
    for (const target of [
      { locator: css('#deferred') }, { locator: css('#replace') },
      { locator: css('#inside'), framePath: ['#other'] },
    ]) {
      const redirected = await flow([{ action: 'type', ...target, value: 'ignored' }]);
      assert.equal(redirected.code, 'FOCUS_CHANGED', JSON.stringify(redirected));
      assert.equal(await text('#values'), 'a=,b=,num=8');
    }
    assert.ok((await flow([{ action: 'type', locator: css('#b'), value: 'ok' }])).ok);
    assert.equal(await text('#values'), 'a=,b=ok,num=8');
  });
  await check('03 - pre-click response does not verify the button it reveals', async ({ flow, text }) => {
    const expect = { response: { path: 'text/plain,fixture', status: 200 } };
    const early = await flow([{ ...click, locator: css('#arm') },
      { ...click, locator: css('#later'), expect, timeoutMs: 2500 }, click]);
    assert.equal(early.code, 'VERIFICATION_FAILED', JSON.stringify(early));
    assert.equal(await text('#count'), '1');
    const sync = await flow([{ ...click, locator: css('#sync'), expect }]);
    assert.equal(sync.completed[0].verified, true);
  });
  await check('04 - invalid guard does not consume a valid continuation', async ({ flow, resume, text }) => {
    const r = await flow([broken, click]);
    const invalid = await resume(r, { ready: 'complete', contains: 'missing' });
    assert.equal(invalid.code, 'INVALID_ARGUMENT');
    assert.equal(await text('#count'), '1');
    assert.equal((await resume(r)).recovered, true);
    assert.equal(await text('#count'), '2');
  });
  await check('05 - invalid CSS stops the branch, absence still takes else', async ({ flow, text }) => {
    const branch = selector => ({ action: 'if', locator: css(selector), steps: [read('#count')], elseSteps: [click] });
    for (const locator of [css('['), { css: '#missing', within: '[' }]) {
      const r = await flow([{ ...branch('#once'), locator }]);
      assert.equal(r.code, 'INVALID_ARGUMENT');
      assert.equal(await text('#count'), '0');
    }
    assert.ok((await flow([branch('#absent')])).ok);
    assert.equal(await text('#count'), '1');
  });
  await check('06 - continue restores the workflow theme, then restores the tab', async ({ flow, text, resume }) => {
    const original = await text('#theme');
    const alternate = original === 'D' ? 'L' : 'D';
    const r = await flow([broken, click], { device: { colorScheme: alternate === 'D' ? 'dark' : 'light' } });
    assert.equal((await resume(r)).recovered, true);
    await flow([click]);
    assert.equal(await text('#theme'), original + alternate + alternate + original);
  });
  await check('07 - taking a screenshot preserves the continuation', async ({ flow, act, resume, text }) => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-workflow-'));
    try {
      const r = await flow([broken, click]);
      const outputPath = join(dir, 'state.png');
      assert.ok((await act('screenshot', { selector: '#count', outputPath })).ok);
      assert.ok((await stat(outputPath)).size);
      const diff = await flow([{ action: 'screenshot_diff', selector: '#count',
        baselinePath: outputPath, outputPath: join(dir, 'diff.png') }]);
      assert.ok(diff.ok, JSON.stringify(diff));
      assert.equal((await resume(r)).recovered, true);
      assert.equal(await text('#count'), '2');
      assert.equal((await resume(r)).code, 'HANDLE_INVALID');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await check('08 - resume a long nested tail without flattening, re-entering if or replaying input',
    async ({ flow, resume, text }) => {
      const asserts = n => Array.from({ length: n }, () => ({ action: 'assert', ...guard }));
      const r = await flow([{ action: 'if', locator: css('#count'), contains: '0',
        steps: [broken, ...asserts(16)], elseSteps: [click] }, ...asserts(15), click]);
      const next = await resume(r);
      assert.ok(next.ok, JSON.stringify(next));
      assert.equal(next.completed.filter(s => s.action === 'assert').length, 31);
      assert.equal(await text('#count'), '2');
    });
  await check('08 - nested repeats retain their iteration and branch on a second interruption', async ({ flow, resume, text }) => {
    const r = await flow([{ action: 'repeat', count: 2, steps: [broken, click] }]);
    const next = await resume(r);
    assert.equal(next.code, 'VERIFICATION_FAILED');
    assert.equal(await text('#count'), '3');
    assert.ok((await resume(next, { locator: css('#count'), contains: '3' })).ok);
    assert.equal(await text('#count'), '4');
  });
  await check('09 - incomplete structured extraction does not dispatch earlier steps', async ({ flow, text }) => {
    const r = await flow([click, { action: 'extract', row: 'p' }]);
    assert.equal(r.code, 'INVALID_ARGUMENT');
    assert.equal(await text('#count'), '0');
  });
  await check('10 - extract respects the requested scope and limit', async ({ act }) => {
    const extract = async args => (await act('extract', { selector: '#area', ...args })).completed[0].result;
    assert.equal((await extract({ mode: 'text', limit: 6 })).text, 'Inside');
    assert.doesNotMatch((await extract({ mode: 'html' })).html, /Outside/);
    assert.deepEqual((await extract({ mode: 'links', limit: 1 })).links.map(l => l.text), ['A']);
    assert.equal((await extract({ mode: 'links' })).links.length, 2);
    assert.deepEqual((await extract({ mode: 'jsonld', selector: '#data' })).items, [{ ok: true }]);
    assert.equal((await act('extract', { selector: 'a' })).ok, false);
    assert.equal((await act('extract', { selector: '#absent' })).ok, false);
  });
  await check('11 - invalid numeric fill leaves the original value intact', async ({ flow, text }) => {
    const fill = value => ({ action: 'fill', locator: css('#num'), value });
    const r = await flow([fill('abc'), click]);
    assert.equal(r.code, 'VALUE_REJECTED');
    assert.equal(await text('#values'), 'a=,b=,num=8');
    assert.equal(await text('#count'), '0');
    assert.ok((await flow([fill('23')])).ok);
    assert.equal(await text('#values'), 'a=,b=,num=23');
    const changed = await flow([{ ...fill('requested'), locator: css('#coerce') }, click]);
    assert.equal(changed.code, 'VALUE_REJECTED');
    assert.equal(changed.phase, 'dispatched');
    assert.equal(await text('#count'), '0');
  });
  await check('12 - keys reach a nested shadow input', async ({ flow, text }) => {
    const locator = css('#deep');
    const r = await flow([{ action: 'find', locator }, { action: 'press', key: 'Enter', locator, timeoutMs: 500 }]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await text('#keys'), 'Enter');
    const press = locator => flow([{ action: 'press', key: 'x', locator }]);
    assert.equal((await press(css('#a'))).code, 'FOCUS_CHANGED');
    assert.equal(await text('#values'), 'a=,b=,num=8');
    assert.ok((await press(css('#b'))).ok);
    assert.equal(await text('#values'), 'a=,b=x,num=8');
  });
  await check('13 - record, save and replay all 41 inputs over MCP', async ({ act, flow, text }) => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-recipe-'));
    try {
      const path = join(dir, 'recording.json');
      const fills = n => Array.from({ length: n }, () => ({ action: 'fill', locator: css('#b'), value: 'old' }));
      assert.ok((await act('recipe', {}, 'record')).recording);
      const r = await flow([{ action: 'if', locator: css('#once'), steps: fills(21) }, ...fills(20)]);
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal((await act('recipe', { outputPath: path }, 'finish')).count, 21);
      const parameters = Object.fromEntries(Array.from({ length: 41 }, (_, i) => ['input' + (i + 1), 'new' + (i + 1)]));
      const replay = await act('recipe', { path, parameters }, 'run');
      assert.ok(replay.ok, JSON.stringify(replay));
      assert.equal(await text('#values'), 'a=,b=new41,num=8');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
