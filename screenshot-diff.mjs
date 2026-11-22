import { createRequire } from 'node:module';
import { open, writeFile } from 'node:fs/promises';

const { PNG } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const maxPixels = 20_000_000;
const maxBytes = 80 * 1024 * 1024;

function decode(bytes) {
  if (
    bytes.length < 24 ||
    bytes.length > maxBytes ||
    !bytes.subarray(0, 8).equals(signature) ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    throw new Error('Provide a valid PNG under 80 MiB.');
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > maxPixels)
    throw new Error('PNG exceeds the 20-megapixel comparison limit.');
  return PNG.sync.read(bytes);
}

async function readBaseline(path) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error('Provide a regular PNG file under 80 MiB.');
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read({ buffer: bytes, position: 0 });
    return decode(bytes.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

export async function writeScreenshotDiff(
  { baselinePath, outputPath, tolerance = 8 },
  currentPng,
  { check } = {},
) {
  const before = await readBaseline(baselinePath);
  const after = decode(currentPng);
  const { width, height } = after;
  if (before.width !== width || before.height !== height) {
    throw new Error(
      'Image dimensions differ: baseline ' +
        before.width +
        '×' +
        before.height +
        ', current ' +
        width +
        '×' +
        height +
        '. Use the same viewport and display scale.',
    );
  }
  const diff = new PNG({ width, height });
  let changedPixels = 0;
  let left = width,
    top = height,
    right = -1,
    bottom = -1;
  for (let y = 0, offset = 0; y < height; y++) {
    for (let x = 0; x < width; x++, offset += 4) {
      const a = before.data,
        b = after.data;
      const changed =
        Math.abs(a[offset] - b[offset]) > tolerance ||
        Math.abs(a[offset + 1] - b[offset + 1]) > tolerance ||
        Math.abs(a[offset + 2] - b[offset + 2]) > tolerance ||
        Math.abs(a[offset + 3] - b[offset + 3]) > tolerance;
      if (changed) {
        changedPixels++;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
        diff.data[offset] = 255;
        diff.data[offset + 1] = 44;
        diff.data[offset + 2] = 68;
      } else {
        const gray = Math.round((b[offset] * 0.299 + b[offset + 1] * 0.587 + b[offset + 2] * 0.114) / 2 + 80);
        diff.data[offset] = diff.data[offset + 1] = diff.data[offset + 2] = gray;
      }
      diff.data[offset + 3] = 255;
    }
  }
  const output = PNG.sync.write(diff);
  check?.();
  await writeFile(outputPath, output, { flag: 'wx' });
  return {
    path: outputPath,
    width,
    height,
    tolerance,
    changedPixels,
    changedPercent: (changedPixels * 100) / (width * height),
    bounds: changedPixels ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null,
  };
}
