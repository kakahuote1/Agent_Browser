import { mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = fileURLToPath(new URL('../dist/', import.meta.url));
await mkdir(destination, { recursive: true });
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm run build.');
const build = spawnSync(process.execPath, [npm, 'pack', '--pack-destination', destination], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
});
if (build.error) throw build.error;
process.exitCode = build.status ?? 1;
