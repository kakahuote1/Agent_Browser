import { createRequire } from 'node:module';
import { readFile,writeFile } from 'node:fs/promises';
const { PNG } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
const digits = [
  '111101101101111',
  '010110010010111',
  '111001111100111',
  '111001111001111',
  '101101111001001',
  '111100111001111',
  '111100111101111',
  '111001001001001',
  '111101111101111',
  '111101111001111',
];
function paint(image, x, y, color) {
  if (x < 0 || x >= image.width || y < 0 || y >= image.height) return;
  const p = (y * image.width + x) * 4;
  for (let k = 0; k < 3; k++) image.data[p + k] = color[k];
  image.data[p + 3] = 255;
}
export function decorate(bytes, items, view) {
  const image = PNG.sync.read(bytes),
    legend = [];
  const sx = image.width / view.width,
    sy = image.height / view.height;
  for (const box of items) {
    const x = Math.max(0, Math.floor((box.x - view.x) * sx)),
      y = Math.max(0, Math.floor((box.y - view.y) * sy));
    const right = Math.min(image.width, Math.ceil((box.x + box.width - view.x) * sx)),
      bottom = Math.min(image.height, Math.ceil((box.y + box.height - view.y) * sy));
    if (x >= right || y >= bottom) continue;
    if (box.mask) {
      for (let line = y; line < bottom; line++)
        image.data.fill(0, (line * image.width + x) * 4, (line * image.width + right) * 4);
      for (let line = y; line < bottom; line++)
        for (let col = x; col < right; col++) image.data[(line * image.width + col) * 4 + 3] = 255;
    } else {
      const index = legend.length + 1,
        ink = [255, 94, 0];
      legend.push({ index, ref: box.ref });
      for (let col = x; col < right; col++) {
        paint(image, col, y, ink);
        paint(image, col, bottom - 1, ink);
      }
      for (let line = y; line < bottom; line++) {
        paint(image, x, line, ink);
        paint(image, right - 1, line, ink);
      }
      [...String(index)].forEach((d, i) =>
        [...digits[Number(d)]].forEach((bit, j) =>
          paint(
            image,
            x + 2 + i * 4 + (j % 3),
            y + 2 + Math.floor(j / 3),
            bit === '1' ? [0, 0, 0] : [255, 255, 255],
          ),
        ),
      );
    }
  }
  return { bytes: PNG.sync.write(image), legend };
}
export async function contactSheet(frames, path) {
  const w = 240,
    h = 160,
    cols = Math.min(4, frames.length);
  const sheet = new PNG({ width: w * cols, height: h * Math.ceil(frames.length / cols) });
  for (const [index, frame] of frames.entries()) {
    const image = PNG.sync.read(await readFile(frame));
    const scale = Math.min(w / image.width, h / image.height);
    for (let y = 0; y < image.height * scale; y++)
      for (let x = 0; x < image.width * scale; x++) {
        const src = (Math.floor(y / scale) * image.width + Math.floor(x / scale)) * 4;
        const dst = ((Math.floor(index / cols) * h + y) * sheet.width + (index % cols) * w + x) * 4;
        sheet.data.writeUInt32BE(image.data.readUInt32BE(src), dst);
      }
  }
  await writeFile(path, PNG.sync.write(sheet), { flag: 'wx' });
}
