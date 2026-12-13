// 아이콘을 다시 만든다: assets/logo-hands.png(두 손과 지휘봉 그림, 투명 바탕) →
//   windows/OrchestraAgent/app.ico (16·24·32·48·64·256)  ·  public/favicon.png (탭 아이콘, 64px)
// 그림이나 타일 모양을 바꿨을 때만 돌린다:  node scripts/make-icon.mjs
// 그리기는 이 PC 의 Chrome/Edge 로 한다(0토큰 게이트가 쓰는 것과 같은 브라우저 연결).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from '../src/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ART = path.join(ROOT, 'assets', 'logo-hands.png');
const ICO = path.join(ROOT, 'windows', 'OrchestraAgent', 'app.ico');
const FAVICON = path.join(ROOT, 'public', 'favicon.png');
const SIZES = [16, 24, 32, 48, 64, 256];
// 그림(844×900)에서 타일에 담을 정사각형 [왼쪽, 위, 한 변]. 지휘봉이 오른쪽 위 모서리로 빠져나가게 잡았다.
// 작은 크기는 손이 뭉개지지 않게 더 당겨 담는다.
const CROP_LARGE = [0, 36, 800];
const CROP_SMALL = [70, 76, 680];
const cropFor = (size) => (size <= 32 ? CROP_SMALL : CROP_LARGE);

const browser = await launchBrowser();
const page = await browser.newPage({ width: 300, height: 300 });
const draw = (size, crop) => page.evaluate(`(async () => {
  const img = new Image(); img.src = window.ART; await img.decode();
  const size = ${size}, crop = ${JSON.stringify(crop)};
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = size;
  const g = canvas.getContext('2d'); g.imageSmoothingQuality = 'high';
  const r = size * 0.22;
  g.beginPath(); g.roundRect(0, 0, size, size, r); g.fillStyle = '#FFFFFF'; g.fill();
  g.save(); g.clip();
  const s = size / crop[2]; g.drawImage(img, -crop[0] * s, -crop[1] * s, img.width * s, img.height * s);
  g.restore();
  const w = Math.max(1, size / 64); // 밝은 바탕 위에서도 타일 가장자리가 보이게 하는 옅은 테두리
  g.lineWidth = w; g.strokeStyle = '#CDD3DC'; g.beginPath(); g.roundRect(w / 2, w / 2, size - w, size - w, r); g.stroke();
  return { png: canvas.toDataURL('image/png').split(',')[1], rgba: size >= 256 ? null : Array.from(g.getImageData(0, 0, size, size).data) };
})()`);

const images = [];
try {
  await page.navigate('about:blank', { waitMs: 100 });
  await page.evaluate(`window.ART = ${JSON.stringify('data:image/png;base64,' + readFileSync(ART).toString('base64'))}; 1`);
  for (const size of SIZES) {
    const got = await draw(size, cropFor(size));
    if (size >= 256) { images.push(Buffer.from(got.png, 'base64')); continue; } // 256px 은 PNG 그대로
    // 작은 크기는 예전 방식(32비트 DIB, 아래에서 위로, 빈 AND 마스크): 어떤 Windows 아이콘 읽기에서도 열린다
    const rgba = got.rgba;
    const head = Buffer.alloc(40);
    head.writeUInt32LE(40, 0); head.writeInt32LE(size, 4); head.writeInt32LE(size * 2, 8); head.writeUInt16LE(1, 12); head.writeUInt16LE(32, 14);
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) {
      const from = ((size - 1 - y) * size + x) * 4; const to = (y * size + x) * 4;
      pixels[to] = rgba[from + 2]; pixels[to + 1] = rgba[from + 1]; pixels[to + 2] = rgba[from]; pixels[to + 3] = rgba[from + 3];
    }
    const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
    images.push(Buffer.concat([head, pixels, mask]));
  }
  writeFileSync(FAVICON, Buffer.from((await draw(64, CROP_SMALL)).png, 'base64')); // 탭에서는 작게 보이므로 당겨 담은 쪽
} finally { await browser.close(); }

const dir = Buffer.alloc(6 + 16 * SIZES.length);
dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(SIZES.length, 4);
let offset = dir.length;
SIZES.forEach((size, i) => {
  const at = 6 + 16 * i;
  dir[at] = size >= 256 ? 0 : size; dir[at + 1] = size >= 256 ? 0 : size;
  dir.writeUInt16LE(1, at + 4); dir.writeUInt16LE(32, at + 6);
  dir.writeUInt32LE(images[i].length, at + 8); dir.writeUInt32LE(offset, at + 12);
  offset += images[i].length;
});
writeFileSync(ICO, Buffer.concat([dir, ...images]));
console.log(`✔ ${ICO} (${SIZES.join(' · ')}px, ${(offset / 1024).toFixed(1)} KB)`);
console.log(`✔ ${FAVICON}`);
process.exit(0);
