import { test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { publicTools, discover } from '../catalog.mjs';
test('task and laboratory capabilities share four discoverable MCP entry points', async () => {
  const catalog = await discover({ includeSchemas: true, limit: 60 });
  assert.equal(publicTools.length, 4);
  for (const name of [
    'tabs',
    'extract',
    'clipboard',
    'snapshot',
    'wait',
    'recipe',
    'doctor',
    'workflow',
    'cross_browser',
  ]) {
    assert.ok(
      catalog.operations.find((row) => row.operation === name),
      name,
    );
  }
  for (const term of ['React', 'WCAG', 'mock', 'Web Vitals'])
    assert.ok((await discover({ query: term })).operations.some((v) => v.operation === 'cross_browser'));
  const one = await discover({ operation: 'tabs', variant: 'follow', examples: true });
  assert.equal(one.operations[0].examples[0].arguments.action, 'follow');
  const cross = publicTools.find((tool) => tool.name.endsWith('cross_browser'));
  const validate = new Ajv({ strict: false }).compile(cross.inputSchema);
  assert.ok(validate({ scenario: { urls: ['https://example.org/'], checks: [{ selector: 'h1' }] } }));
  assert.equal(validate({ scenario: { urls: [], checks: [] } }), false);
});
