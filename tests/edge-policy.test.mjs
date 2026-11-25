import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('an installation can block fresh Edge workers without depending on the caller profile', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-browser-edge-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['edge-launch-policy.mjs', 'playwright-worker.mjs']) {
    await copyFile(new URL('../' + name, import.meta.url), join(dir, name));
  }
  const policy = await import(pathToFileURL(join(dir, 'edge-launch-policy.mjs')));
  assert.equal(policy.edgeLaunchBlocked('edge'), false);
  await writeFile(join(dir, '.disable-edge-automation'), '', { flag: 'wx' });
  assert.equal(policy.edgeLaunchBlocked('edge'), true);
  assert.equal(policy.edgeLaunchBlocked('chrome'), false);
  // The fixture has no Playwright installation. Even a broken guard cannot start a browser.
  const worker = spawnSync(process.execPath, [join(dir, 'playwright-worker.mjs'), '--stdio'], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { ...process.env, LOCALAPPDATA: join(dir, 'virtual-user') },
    input: JSON.stringify({type: 'run', browserName: 'edge', runtime: dir, stage: dir, script: {}}) + '\n',
  });
  assert.equal(worker.status, 1);
  const result = JSON.parse(worker.stdout.trim().replace(/^playwright-result:/, ''));
  assert.equal(result.result.error, policy.edgeLaunchMessage);
});
