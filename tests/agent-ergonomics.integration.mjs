import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { browserTestEnv } from './browser-env.mjs';

test('hidden Chrome tab can locate, submit once, recover and inspect requests', { timeout: 60000 }, async t => {
  const env = browserTestEnv();
  if (env.AGENT_BROWSER_CDP_URL !== 'http://127.0.0.1:9223') {
    const host = new Client({ name: 'ergonomics-controller', version: '1' });
    t.after(() => host.close());
    await host.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../main.mjs', import.meta.url))],
      env: { ...env, AGENT_BROWSER_CDP_URL: '', AGENT_BROWSER_HEADLESS: 'true' }, stderr: 'pipe' }));
    const check = async args => {
      const reply = await host.callTool({ name: 'agent_browser_action', arguments: args });
      assert.ok(!reply.isError, reply.content[0].text);
      return reply.structuredContent ?? JSON.parse(reply.content[0].text);
    };
    const version = await check({ operation: 'cdp', variant: 'browser', arguments: { method: 'Browser.getVersion' } });
    assert.match(version.userAgent, /HeadlessChrome/);
    const { chrome } = await check({ operation: 'doctor' });
    assert.equal(chrome.mode, 'managed');
    assert.equal(chrome.headless, true);
    env.AGENT_BROWSER_CDP_URL = chrome.endpoint;
  }
  let submissions = 0;
  const server = createServer((req, res) => {
    if (req.url === '/submit' && req.method === 'POST') {
      submissions++;
      return res.writeHead(201).end('Saved');
    }
    if (req.url === '/broken') return res.writeHead(418).end('Fixture failure');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
      <button class="choice">Alpha</button><button class="choice">Beta</button>
      <output id="choice"></output><input aria-label="Name">
      <button id="submit">Submit</button><output id="saved"></output>
      <button id="broken">Check request</button>
      <script>
        for (const el of document.querySelectorAll('.choice')) el.onclick = () => {
          document.querySelector('#choice').textContent = el.textContent;
          if (!document.querySelector('#next')) document.body.insertAdjacentHTML('beforeend','<button id="next">Next action</button>');
        };
        document.querySelector('#submit').onclick = async () => {
          const response = await fetch('/submit', { method:'POST' });
          document.querySelector('#saved').textContent = await response.text();
        };
        document.querySelector('#broken').onclick = () => fetch('/broken');
      </script>`);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const client = new Client({ name: 'agent-ergonomics-test', version: '1' });
  let tabId;
  const call = async (name, args) => {
    const answer = await client.callTool({ name: `agent_browser_${name}`, arguments: args }, undefined, { timeout: 10000 });
    return answer.structuredContent ?? JSON.parse(answer.content[0].text);
  };
  const action = (operation, args = {}, variant) => call('action', {
    operation, ...(variant && { variant }), ...(tabId && { tabId }), arguments: args,
  });
  const workflow = (steps) => call('workflow', { tabId, steps });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../main.mjs', import.meta.url))], env, stderr: 'inherit' }),
    { timeout: 10000 });
    const opened = await action('tabs', { action: 'open', url: `${origin}/form/`, background: false, observe: true });
    tabId = opened.tabId;
    assert.equal(opened.background, true);
    assert.equal(opened.hidden, true);
    assert.equal((await action('environment')).visibility, 'hidden');
    assert.ok(opened.observation.nodes.some(({ name }) => name === 'Beta'));

    const ambiguous = await action('click', { locator: { css: '.choice' }, timeoutMs: 100 });
    assert.equal(ambiguous.phase, 'pending');
    assert.equal(ambiguous.code, 'LOCATOR_AMBIGUOUS');
    assert.equal(ambiguous.details.count, 2);
    assert.ok(ambiguous.details.candidates.every(({ ref }) => ref));
    assert.equal(ambiguous.resumeToken, undefined);
    const chosen = await action('click', {
      locator: { css: '.choice', text: 'Beta' }, expect: { locator: { css: '#choice' }, contains: 'Beta' },
      observe: { since: opened.observation.revision },
    });
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
    assert.equal(chosen.completed[0].observation.kind, 'delta');
    assert.ok(chosen.completed[0].observation.change.nodes.some(({ name }) => name === 'Next action'));
    const candidate = ambiguous.details.candidates.find(({ name }) => name === 'Alpha');
    // A later snapshot refreshes refs; obtain candidate hints again to exercise their own refs.
    const renewed = await action('click', { locator: { css: '.choice' }, timeoutMs: 100 });
    assert.equal((await action('click', {
      locator: { ref: renewed.details.candidates.find(({ name }) => name === candidate.name).ref },
      expect: { locator: { css: '#choice' }, contains: 'Alpha' },
    })).ok, true);

    const strict = await workflow([{ action: 'assert', urlIs: `${origin}/form`, timeoutMs: 100 }]);
    assert.equal(strict.code, 'TIMEOUT');
    assert.equal(strict.details.observed.urlMatches, false);
    assert.equal((await workflow([{ action: 'assert', urlIs: `${origin}/form`, urlMatch: 'ignore_trailing_slash' }])).ok, true);
    assert.equal((await workflow([{ action: 'press', locator: { label: 'Name' }, key: 'pageDown' }])).completed[0].result.key, 'PageDown');
    const conflict = await workflow([{ action: 'click', locator: { css: '#submit' }, locators: [{ css: '#submit' }] }]);
    assert.equal(conflict.details.field, '/steps/0/locator');
    const invalidLocator = await workflow([{ action: 'click', locator: { css: '#submit', label: 'Submit' } }]);
    assert.equal(invalidLocator.details.field, '/steps/0/locator');
    assert.equal(submissions, 0);

    await action('network', {}, 'start');
    const interrupted = await workflow([
      { action: 'click', locator: { css: '#submit' }, timeoutMs: 500, expect: { urlIs: `${origin}/other` } },
      { action: 'assert', locator: { css: '#saved' }, contains: 'Saved' },
    ]);
    assert.equal(interrupted.code, 'VERIFICATION_FAILED');
    assert.equal(interrupted.phase, 'dispatched');
    assert.ok(interrupted.resumeToken);
    const resumed = await action('continue', { token: interrupted.resumeToken,
      guard: { locator: { css: '#saved' }, contains: 'Saved' } });
    assert.equal(resumed.recovered, true, JSON.stringify(resumed));
    assert.equal(submissions, 1);

    const request = await workflow([{ action: 'click', locator: { css: '#broken' }, expect: {
      response: { origin, path: '/broken', status: 418 },
    } }]);
    assert.equal(request.ok, true, JSON.stringify(request));
    let log;
    for (let i = 0; i < 6; i++) {
      log = await action('network', { hostname: origin, status: 418 }, 'log');
      if (log.matches) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(log.hostname, '127.0.0.1');
    assert.equal(log.matches, 1);
    assert.equal(log.entries[0].url, `${origin}/`);
    const invalid = await action('network', { hostname: 'not a hostname' }, 'log');
    assert.equal(invalid.code, 'INVALID_ARGUMENT');
  } finally {
    try {
      if (tabId) await action('tabs', {}, 'close').catch(() => {});
      await client.close();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
