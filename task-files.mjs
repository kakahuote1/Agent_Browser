import { open, lstat, link, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join, basename, isAbsolute } from 'node:path';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { maxRecipeParameters } from './spec.mjs';
export function validateFilePath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || !basename(path) || basename(path).includes(':')) {
    throw new Error('Provide an absolute file path.');
  }
}

export async function checkFile(file, check = {}, displayName = file) {
  const info = await lstat(file);
  if (!info.isFile()) throw Error('A regular file is required.');
  if (info.size < (check.minBytes ?? 0) || info.size > (check.maxBytes ?? Infinity))
    throw Error('File size outside requested bounds.');
  const extension = extname(displayName).toLowerCase();
  if (check.extension && extension !== check.extension.toLowerCase())
    throw Error('Unexpected filename extension.');
  if (check.type) {
    const fileHandle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(16384, info.size));
      const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, 0);
      const data = buffer.subarray(0, bytesRead);
      const signatures = {
        png: ['89504e470d0a1a0a'],
        jpeg: ['ffd8ff'],
        gif: ['474946383761', '474946383961'],
        pdf: ['255044462d'],
        zip: ['504b0304', '504b0506', '504b0708'],
      };
      if (check.type === 'utf8') {
        if (data.includes(0)) throw Error('Unexpected binary file.');
        new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: info.size > data.length });
      } else if (!signatures[check.type].some((s) => data.subarray(0, s.length / 2).toString('hex') === s))
        throw Error('File signature mismatch.');
    } finally {
      await fileHandle.close();
    }
  }
  let sha256;
  if (check.sha256) {
    const hash = createHash('sha256');
    for await (const block of createReadStream(file)) hash.update(block);
    sha256 = hash.digest('hex');
    if (sha256 !== check.sha256.toLowerCase()) throw Error('File checksum mismatch.');
  }
  return { bytes: info.size, extension, ...(sha256 && { sha256 }) };
}

export async function verifiedDownload(path, check, save) {
  if (!check) return save(path);
  const existing = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw Error('The destination already exists.');
  const stage = join(dirname(path), '.agent-download-' + randomUUID() + '.part');
  try {
    const result = await save(stage);
    const verification = await checkFile(stage, check, result.suggestedFilename ?? path);
    await link(stage, path);
    return { ...result, path, verification };
  } finally {
    await unlink(stage).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
  }
}

export async function readRecipe(path) {
  validateFilePath(path);
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 131072)
      throw Error('Recipe must be a regular JSON file under 128 KiB.');
    const data = JSON.parse(await file.readFile('utf8'));
    if (data.format !== 'agent-browser/1' || !Array.isArray(data.steps))
      throw Error('Invalid recipe format.');
    return data.steps;
  } finally {
    await file.close();
  }
}

export function instantiate(steps, params) {
  return JSON.parse(JSON.stringify(steps), (_, value) => {
    const match = typeof value === 'string' && /^\{\{([\w-]+)\}\}$/.exec(value);
    if (!match) return value;
    if (!Object.hasOwn(params, match[1])) throw Error('Missing recipe parameter ' + match[1]);
    return params[match[1]];
  });
}

export function recordedSteps(steps) {
  let number = 0;
  const sensitive = new Set(['value', 'values', 'files', 'url', 'outputPath', 'baselinePath']);
  const result = JSON.stringify(steps, (key, value) => (sensitive.has(key) ? '{{input' + ++number + '}}' : value));
  if (number > maxRecipeParameters)
    throw Error('Recording exceeds the replay parameter limit. Split the workflow.');
  return JSON.parse(result);
}

export function systemClipboard(action, value) {
  if (process.platform !== 'win32') throw Error('Explicit system clipboard is supported on Windows.');
  const script =
    action === 'write'
      ? '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd()) -ErrorAction Stop'
      : '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write((Get-Clipboard -Raw -ErrorAction Stop))';
  return new Promise((resolve, reject) => {
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 3500,
    });
    const chunks = [];
    let bytes = 0;
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 65536) child.kill();
      else chunks.push(chunk);
    });
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 && bytes <= 65536
        ? resolve(Buffer.concat(chunks).toString('utf8'))
        : reject(Error('System clipboard unavailable or too large.')),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(value ?? '');
  });
}
