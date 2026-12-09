import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserTestEnv } from './browser-env.mjs';
import { discover, selectBranch } from '../catalog.mjs';
import { runDoctor } from '../doctor.mjs';
import { watchResponse } from '../response-watch.mjs';

test('response timeout reports the last matching status without exposing request data', async () => {
  const watcher = watchResponse({ origin: 'https://example.test', path: '/submit', method: 'POST', status: 201 });
  const url = 'https://example.test/submit?private=fixture-value';
  watcher.event('Network.requestWillBeSent', { requestId: '1', request: { url, method: 'POST' } }, 'tab');
  watcher.event('Network.responseReceived', { requestId: '1', response: { url, status: 403 } }, 'tab');
  await assert.rejects(watcher.wait(Date.now()), (error) => {
    assert.equal(error.details.code, 'TIMEOUT');
    assert.deepEqual(error.details.observed, { requestSeen: true, responseStatus: 403, loadingFailed: false });
    assert.ok(!JSON.stringify(error.details).includes('fixture-value'));
    return true;
  });
});

test('doctor reports an offline Chrome separately from the running MCP and Playwright', async () => {
  const result = await runDoctor(async () => { throw new Error('test endpoint offline'); });
  assert.equal(result.healthy, false);
  assert.equal(result.service.name, 'agent_browser');
  assert.equal(result.chrome.available, false);
  assert.equal(result.chrome.reason, 'test endpoint offline');
  assert.equal(result.playwright.available, true);
});

test('every advertised action resolves to a handler with parameter definitions', async () => {
  const items = await discover({ includeSchemas: true, limit: 60 });
  assert.equal(items.operations.length, items.total);
  for (const item of items.operations.filter((item) => item.tool === 'agent_browser_action')) {
    for (const variant of item.variants) {
      for (const session of variant.sessions ?? [variant.session]) {
        const branch = selectBranch({ operation: item.operation, session, variant: variant.variant });
        assert.equal(branch.variant, variant.variant);
        assert.ok(variant.inputSchema.properties);
      }
    }
  }
});

test('a fresh MCP client can discover offline and rejects foreign session and tab references', async () => {
  const client = new Client({ name: 'contract-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../main.mjs', import.meta.url))],
    stderr: 'pipe',
    env: browserTestEnv(),
  });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, 'agent_browser');
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), [
      'agent_browser_action',
      'agent_browser_cross_browser',
      'agent_browser_find',
      'agent_browser_workflow',
    ]);
    const call = (name, args) => client.callTool({ name: 'agent_browser_' + name, arguments: args });
    const catalog = await call('find', { session: 'chrome', query: 'trace', includeSchemas: true });
    assert.equal(JSON.parse(catalog.content[0].text).operations[0].operation, 'trace');
    const report = await call('find', { includeRestrictions: true, format: 'structured' });
    assert.ok(report.structuredContent.restrictions.some(({ id }) => id === 'workflow.popup'));
    assert.equal(report.structuredContent.chromeMethods.variant, 'protocol');
    const check = await call('action', { operation: 'doctor' });
    assert.equal(check.isError, undefined);
    const doctor = JSON.parse(check.content[0].text);
    assert.equal(doctor.service.version, client.getServerVersion().version);
    assert.equal(typeof doctor.chrome.available, 'boolean');
    assert.deepEqual(doctor.playwright.browsers.map(({ browser }) => browser), [
      'edge', 'chrome', 'chromium', 'firefox', 'webkit',
    ]);
    for (const args of [
      { operation: 'navigate', tabId: 'foreign', arguments: { url: 'about:blank' } },
      { operation: 'evaluate', tabId: 'foreign', arguments: { function: '()=>1' } },
      { operation: 'snapshot', session: 'edge', tabId: 'foreign' },
      { operation: 'tabs', arguments: { action: 'open', url: 'about:blank', background: 'false' } },
      { operation: 'tabs', session: 'isolated', instance: '../escape' },
    ])
      assert.equal((await call('action', args)).isError, true);
    const tabs = JSON.parse((await call('action', { operation: 'tabs' })).content[0].text);
    assert.deepEqual(tabs, { tabs: [] });
  } finally {
    await client.close();
  }
});
