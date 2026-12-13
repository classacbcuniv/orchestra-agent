#!/usr/bin/env node
// 화면·동작 증거 수집 (LLM 토큰 0). 정적 폴더나 주소를 Chrome/Edge headless로 열어 측정하고 모음 보드(review-board.jpg)를 만든다.
// Windows에 깔린 Chrome/Edge를 스스로 찾는다. 게이트(gate.mjs)가 이 모듈의 함수를 가져다 쓰고, 혼자서도 돌릴 수 있다.
//
//   node src/web-probe.mjs (--root <폴더> | --url <주소>) --out <폴더>
//        [--paths /,/a.html] [--widths 1440,390] [--wait 1200] [--steps <probe-steps.json>] [--max-focus 80] [--chrome <경로>]
//   node src/web-probe.mjs --board-from <이미지 폴더> --out <폴더>
//
// 결과: <out>/probe.md, <out>/probe.json, <out>/review-board.jpg(최대 6컷), <out>/<이름>-<폭>.png
//       (긴 화면은 창 크기 그대로 스크롤 지점마다 <out>/<이름>-<폭>-pos-<n>.png)
// 재는 것: 콘솔 오류·실패 요청, 가로 넘침, 글자 깨짐(undefined/NaN/[object Object]/대체문자/미치환 템플릿)·잘림,
//          reduced-motion, 키보드 초점 표시·잘림, 시나리오 조작·기대 조건(probe-steps.json).
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser, launchBrowser, sleep } from './cdp.mjs';

const TYPES = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.map': 'application/json', '.wasm': 'application/wasm', '.csv': 'text/csv; charset=utf-8' };

/** 폴더를 127.0.0.1의 빈 포트로 내보내는 정적 서버. deny(rel) 가 참이면 404. */
export async function serveFolder(root, { port = 0, deny = null } = {}) {
  const rootAbs = path.resolve(root);
  const server = createServer((req, res) => {
    let rel;
    try { rel = decodeURIComponent((req.url || '/').split('?')[0].split('#')[0]); } catch { res.writeHead(400).end(); return; }
    let file = path.normalize(path.join(rootAbs, rel));
    if (file !== rootAbs && !file.startsWith(rootAbs + path.sep)) { res.writeHead(403).end(); return; }
    try {
      if (statSync(file).isDirectory()) file = path.join(file, 'index.html');
      if (deny && deny(path.relative(rootAbs, file).split(path.sep).join('/'))) throw new Error('denied');
      const body = readFileSync(file);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(body);
    } catch { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

// ---------------------------------------------------------------- 페이지 안에서 도는 측정 코드
const DESC = `const desc = (el) => { if (!el) return ''; let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id;
  const c = (typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2); if (c.length) s += '.' + c.join('.'); return s; };`;

export const LAYOUT = `(() => { ${DESC}
  const de = document.documentElement; const cw = de.clientWidth; const over = [];
  const brokenText = []; const clippedText = [];
  const badRe = /\\uFFFD|\\[object Object\\]|\\bundefined\\b|\\bNaN\\b|\\{\\{[^}]{1,40}\\}\\}/;
  const skipText = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CODE', 'PRE', 'SVG']);
  const skipClip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);
  for (const el of document.body ? document.body.querySelectorAll('*') : []) {
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
    if (r.right > cw + 1 || r.left < -1) {
      let clipped = false; for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p); if (o.overflowX !== 'visible') { clipped = true; break; } }
      if (!clipped) over.push({ el: desc(el), left: Math.round(r.left), right: Math.round(r.right) });
    }
    const directText = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue || '').join('').trim();
    if (!directText) continue;
    if (!skipText.has(el.tagName) && !el.closest('code, pre')) {
      const m = directText.match(badRe);
      if (m && brokenText.length < 6) brokenText.push({ el: desc(el), hit: m[0], text: directText.replace(/\\s+/g, ' ').slice(0, 48) });
    }
    const srOnly = r.width <= 2 || r.height <= 2 || (cs.clip && cs.clip !== 'auto') || (cs.clipPath && cs.clipPath.includes('inset(50%)'));
    if (!srOnly && !skipClip.has(el.tagName) && clippedText.length < 6) {
      const hClip = (cs.overflowX === 'hidden' || cs.overflowX === 'clip') && cs.textOverflow !== 'ellipsis' && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 3;
      const vClip = (cs.overflowY === 'hidden' || cs.overflowY === 'clip') && (!cs.webkitLineClamp || cs.webkitLineClamp === 'none') && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 4;
      if (hClip || vClip) {
        clippedText.push({ el: desc(el), text: directText.replace(/\\s+/g, ' ').slice(0, 36),
          why: hClip ? \`가로 \${el.scrollWidth}>\${el.clientWidth}px\` : \`세로 \${el.scrollHeight}>\${el.clientHeight}px\` });
      }
    }
  }
  over.sort((a, b) => (b.right - b.left) - (a.right - a.left));
  const anims = document.getAnimations ? document.getAnimations().filter((a) => a.playState === 'running' && typeof CSSAnimation !== 'undefined' && a instanceof CSSAnimation).length : null;
  return { title: document.title, lang: de.lang || null, scrollWidth: de.scrollWidth, clientWidth: cw, scrollHeight: de.scrollHeight,
    overflow: over.slice(0, 6), overflowCount: over.length, brokenText, clippedText, runningAnimations: anims,
    buttons: document.querySelectorAll('button, [role="button"]').length, links: document.querySelectorAll('a[href]').length,
    images: [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.currentSrc || i.src).slice(0, 5) }; })()`;

export const FOCUS = `(() => { ${DESC}
  const el = document.activeElement; if (!el || el === document.body || el === document.documentElement) return null;
  const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
  const ow = parseFloat(cs.outlineWidth) || 0; const oo = parseFloat(cs.outlineOffset) || 0;
  const hasOutline = cs.outlineStyle !== 'none' && ow > 0; const ring = hasOutline ? Math.max(0, ow + oo) : 0;
  let clippedBy = null;
  if (ring > 0) for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const pc = getComputedStyle(p); if (pc.overflowX === 'visible' && pc.overflowY === 'visible') continue;
    const pr = p.getBoundingClientRect(); const n = (v) => parseFloat(v) || 0;
    const cut = Math.max(pc.overflowX !== 'visible' ? (pr.left + n(pc.borderLeftWidth)) - (r.left - ring) : 0, pc.overflowX !== 'visible' ? (r.right + ring) - (pr.right - n(pc.borderRightWidth)) : 0,
      pc.overflowY !== 'visible' ? (pr.top + n(pc.borderTopWidth)) - (r.top - ring) : 0, pc.overflowY !== 'visible' ? (r.bottom + ring) - (pr.bottom - n(pc.borderBottomWidth)) : 0);
    if (cut > 0.5) { clippedBy = { el: desc(p), px: Math.round(cut * 10) / 10 }; break; } }
  if (!el.dataset.probeFocus) el.dataset.probeFocus = String((window.__probeSeq = (window.__probeSeq || 0) + 1));
  return { key: el.dataset.probeFocus, el: desc(el), text: (el.getAttribute('aria-label') || el.textContent || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 28),
    outline: hasOutline ? cs.outlineWidth + ' ' + cs.outlineStyle + ' (offset ' + cs.outlineOffset + ')' : 'none', shadow: cs.boxShadow !== 'none', clippedBy,
    inView: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth }; })()`;

const DOM_SIG = `(() => { const t = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
  return location.href + '|' + document.querySelectorAll('*').length + '|' + t.length + '|' + t.slice(0, 400) + '|' + t.slice(-400); })()`;

const RUNNING_ANIMS = `document.getAnimations ? document.getAnimations().filter((a) => a.playState === 'running' && typeof CSSAnimation !== 'undefined' && a instanceof CSSAnimation).length : null`;

/** 지금 화면을 잰다: 넘침·깨짐·잘림, reduced-motion, 키보드 초점. */
export async function measurePage(page, { maxFocus = 80, focus = true, reducedMotion = true } = {}) {
  const one = { layout: await page.evaluate(LAYOUT) };
  if (reducedMotion) {
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sleep(350);
    one.reducedMotionAnimations = await page.evaluate(RUNNING_ANIMS);
    await page.send('Emulation.setEmulatedMedia', { features: [] });
  }
  if (focus) one.focus = await focusWalk(page, maxFocus);
  return one;
}

/**
 * Tab 키로 초점을 돌며 표시가 없는 요소와 테두리가 잘리는 요소를 모은다.
 * start(페이지에서 돌릴 식, 참을 돌려줘야 함)를 주면 문서 처음 대신 그 식이 초점을 준 요소 다음부터 maxFocus 번만 돈다(scope 'region'). 식이 거짓이면 던진다.
 */
export async function focusWalk(page, maxFocus = 80, { start = '' } = {}) {
  const seen = new Map(); let guard = 0;
  await page.evaluate(`(document.activeElement && document.activeElement.blur && document.activeElement.blur(), window.scrollTo({ top: 0, left: 0, behavior: 'instant' }))`);
  if (start && !(await page.evaluate(start))) throw new Error('초점을 둘 자리를 찾지 못함');
  while (guard++ < maxFocus) {
    await page.press('Tab', 'Tab', 9);
    await sleep(50);
    const f = await page.evaluate(FOCUS);
    if (!f) { if (seen.size) break; continue; }
    if (seen.has(f.key)) break;
    seen.set(f.key, f);
  }
  const list = [...seen.values()];
  await page.evaluate(`(document.activeElement && document.activeElement.blur && document.activeElement.blur(), window.scrollTo({ top: 0, left: 0, behavior: 'instant' }))`);
  return { reached: list.length, capped: guard > maxFocus, ...(start ? { scope: 'region' } : {}),
    noIndicator: list.filter((f) => f.outline === 'none' && !f.shadow).map((f) => `${f.el} "${f.text}"`),
    clipped: list.filter((f) => f.clippedBy).map((f) => `${f.el} "${f.text}" → ${f.clippedBy.el}에 ${f.clippedBy.px}px 잘림`),
    sample: list.slice(0, 3).map((f) => `${f.el} "${f.text}": ${f.outline}`) };
}

/** 문서가 이보다 길면 통짜 갈무리를 하지 않고, 창 크기 그대로 스크롤 지점 몇 곳을 찍는다(captureView). */
export const FULL_SHOT_MAX = 12000;
/** 통짜 갈무리를 하려고 창 높이를 늘렸을 때 문서가 이 배수보다 더 늘어나면(구간 높이를 vh 로 잡은 화면) 통짜 그림이 실제 화면과 달라, 스크롤 지점을 찍는다. */
export const STRETCH_LIMIT = 2;

/**
 * 화면을 PNG로 갈무리한다. fullPage 면 문서 전체 높이로(창 높이를 늘려 찍고 900으로 되돌린다).
 * maxStretch 를 주면, 창 높이를 늘렸을 때 문서가 그 배수보다 더 늘어나면 찍지 않고 { pngPath: null, stretched } 를 돌려준다.
 * 실패해도(예: Page is too large) 창 크기와 애니메이션 멈춤을 되돌린 뒤 던진다.
 */
export async function captureShot(page, width, outDir, baseName, fullPage = true, { maxStretch = 0 } = {}) {
  await page.evaluate(`(() => { const s = document.createElement('style'); s.id = '__probe_freeze'; s.textContent = '*,*::before,*::after{animation-play-state:paused!important;transition:none!important}'; document.head.appendChild(s); })()`);
  let resized = false;
  try {
    const { contentSize } = await page.send('Page.getLayoutMetrics');
    const pageHeight = Math.ceil(contentSize.height);
    const height = fullPage ? Math.min(Math.max(400, pageHeight), FULL_SHOT_MAX) : 900;
    if (fullPage) { resized = true; await page.setViewport(width, height); }
    await sleep(200);
    if (fullPage && maxStretch > 0 && pageHeight > 900) {
      const stretched = Math.ceil((await page.send('Page.getLayoutMetrics')).contentSize.height);
      if (stretched > pageHeight * maxStretch) return { pngPath: null, pageHeight, stretched };
    }
    const png = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: fullPage });
    const pngPath = path.join(outDir, `${baseName}.png`);
    writeFileSync(pngPath, Buffer.from(png.data, 'base64'));
    return { pngPath, pageHeight };
  } finally {
    await page.evaluate(`document.getElementById('__probe_freeze')?.remove()`).catch(() => {});
    if (resized) await page.setViewport(width, 900).catch(() => {});
  }
}

/**
 * 창 크기를 바꾸지 않고 스크롤 지점 points 곳(맨 위 · 중간 · 맨 끝)을 한 장씩 찍는다. 스크롤 연출 화면은 통짜 그림보다 이쪽이 실제 화면에 가깝다.
 * 스크롤할 것이 없으면 한 장만 찍는다. 끝나면 원래 스크롤 자리로 돌려 둔다.
 * @returns {Promise<{ pageHeight: number, shots: { at: number, y: number, pngPath: string }[] }>} at 은 맨 위 0 ~ 맨 끝 100
 */
export async function captureScrollShots(page, width, outDir, baseName, { points = 4, ys: wanted = null, settleMs = 350 } = {}) {
  const m = await page.evaluate('({ h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0), vh: window.innerHeight, y: Math.round(window.scrollY) })');
  const span = Math.max(0, m.h - m.vh);
  const n = span < 80 ? 1 : Math.max(2, Math.round(points));
  // wanted: 찍을 스크롤 자리를 직접 준 경우(예: 탭을 누른 자리). 문서 안으로 맞춘다
  const ys = Array.isArray(wanted) && wanted.length ? [...new Set(wanted.map((y) => Math.round(Math.min(span, Math.max(0, Number(y) || 0)))))]
    : [...new Set(Array.from({ length: n }, (_, k) => (n === 1 ? 0 : Math.round((k / (n - 1)) * span))))];
  const shots = [];
  try {
    for (const [k, y] of ys.entries()) {
      await page.evaluate(`window.scrollTo({ top: ${y}, left: 0, behavior: 'instant' })`);
      await sleep(settleMs); // 스크롤에 붙은 연출(나타나는 구간 · 붙어 있는 장면)이 자리 잡을 시간
      const cap = await captureShot(page, width, outDir, `${baseName}-pos-${k + 1}`, false);
      shots.push({ at: span ? Math.round((y / span) * 100) : 0, y, pngPath: cap.pngPath });
    }
  } finally { await page.evaluate(`window.scrollTo({ top: ${m.y}, left: 0, behavior: 'instant' })`).catch(() => {}); }
  return { pageHeight: m.h, shots };
}

/** 스크롤 지점 갈무리 한 장의 이름(맨 위 · 스크롤 n% · 맨 끝). */
export const shotPlace = (at) => (at == null ? '' : at <= 0 ? '맨 위' : at >= 100 ? '맨 끝' : `스크롤 ${at}%`);

/**
 * 한 화면을 갈무리한다. 짧은 화면은 전처럼 문서 전체 한 장(mode 'full', <baseName>.png).
 * 문서가 FULL_SHOT_MAX 보다 길거나, 창 높이를 늘리면 문서도 STRETCH_LIMIT 배 넘게 같이 늘어나거나(vh 구간), 통짜 갈무리가 실패하면
 * 창 크기 그대로 스크롤 지점 points 곳을 찍는다(mode 'scroll', <baseName>-pos-<n>.png). why 에 그 까닭을 적는다.
 * errorsFrom 은 스크롤 지점을 찍기 시작할 때의 page.errors 길이다(그 스크롤에서 난 예외를 스크롤 점검에 넣으려는 것).
 * 스크롤 지점 갈무리마저 실패하면 던진다(갈무리하지 못함. 측정과는 상관없다).
 */
export async function captureView(page, width, outDir, baseName, { points = 4, ys = null } = {}) {
  const pageHeight = Math.ceil((await page.send('Page.getLayoutMetrics')).contentSize.height);
  let why = '';
  if (pageHeight > FULL_SHOT_MAX) why = `문서 높이 ${pageHeight.toLocaleString('en-US')}px가 통짜 갈무리 한도 ${FULL_SHOT_MAX.toLocaleString('en-US')}px보다 김`;
  else {
    try {
      const cap = await captureShot(page, width, outDir, baseName, true, { maxStretch: STRETCH_LIMIT });
      if (cap.pngPath) return { mode: 'full', pageHeight: cap.pageHeight, why: '', errorsFrom: null, shots: [{ at: null, y: 0, pngPath: cap.pngPath }] };
      why = `창 높이를 늘리면 문서도 ${cap.pageHeight.toLocaleString('en-US')}px → ${cap.stretched.toLocaleString('en-US')}px로 같이 늘어남(창 높이 단위로 잡은 구간)`;
    } catch (error) { why = `통짜 갈무리 실패: ${String(error?.message || error).slice(0, 120)}`; }
  }
  const errorsFrom = Array.isArray(page.errors) ? page.errors.length : null;
  const s = await captureScrollShots(page, width, outDir, baseName, { points, ys });
  return { mode: 'scroll', pageHeight: s.pageHeight || pageHeight, why, errorsFrom, shots: s.shots };
}

const escHtml = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** 갈무리 여러 장(최대 6)을 리뷰용 한 장(review-board.jpg)으로 모은다. 모델을 쓰지 않는다. */
export async function buildReviewBoard(browser, tiles, destPath) {
  const picked = tiles.filter((t) => t.imgPath && existsSync(t.imgPath)).slice(0, 6);
  if (!picked.length) return null;
  const cols = picked.length === 1 ? 1 : 2;
  const boardW = cols === 1 ? 960 : 1440;
  const failCount = picked.filter((t) => t.status === 'fail').length;
  const summary = failCount ? `자동 점검에 걸린 화면 ${failCount}컷 · 전체 ${picked.length}컷` : `화면 ${picked.length}컷`;
  const cards = picked.map((t, idx) => {
    const mime = path.extname(t.imgPath).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg';
    const b64 = readFileSync(t.imgPath).toString('base64');
    const badge = t.status === 'fail' ? '<span class="b fail">점검 걸림</span>' : t.status === 'pass' ? '<span class="b pass">통과</span>' : '<span class="b info">화면</span>';
    const note = t.note ? `<div class="note">${escHtml(t.note)}</div>` : '';
    return `<figure class="card ${t.status || 'info'}"><figcaption><span class="n">${idx + 1}</span><span class="lbl">${escHtml(t.label)}</span>${badge}</figcaption>${note}<div class="frame"><img src="data:${mime};base64,${b64}"></div></figure>`;
  }).join('');
  const html = `<!doctype html><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#111317;color:#eef1f6;font-family:"Malgun Gothic","맑은 고딕","Segoe UI",sans-serif;padding:18px}
    header{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid #282d37}
    h1{font-size:16px;font-weight:700}
    .sum{font-size:13px;color:#b8c0cc}
    .grid{display:grid;grid-template-columns:repeat(${cols},minmax(0,1fr));gap:14px;align-items:start}
    .card{background:#1b1f27;border:2px solid #2d3340;border-radius:10px;overflow:hidden}
    .card.fail{border-color:#ef4444}
    .card.pass{border-color:#22c55e}
    figcaption{display:flex;align-items:center;gap:8px;padding:9px 12px;background:#222732;font-size:13px;font-weight:600}
    .n{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:999px;background:#3b82f6;color:#fff;font-size:11px;flex:none}
    .lbl{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .b{font-size:11px;padding:2px 7px;border-radius:999px;font-weight:700;flex:none}
    .b.pass{background:#14532d;color:#86efac}
    .b.fail{background:#7f1d1d;color:#fca5a5}
    .b.info{background:#334155;color:#cbd5e1}
    .note{padding:6px 12px;font-size:12px;color:#fca5a5;background:#2a1b1f;border-top:1px solid #3f2228;word-break:break-word}
    .frame{background:#0b0d10;display:flex;justify-content:center;align-items:flex-start;max-height:620px;overflow:hidden}
    .frame img{display:block;max-width:100%;max-height:620px;width:auto;height:auto;object-fit:contain;object-position:top}
  </style><header><h1>Review Board (자동 갈무리)</h1><div class="sum">${escHtml(summary)}</div></header><div class="grid">${cards}</div>`;

  const page = await browser.newPage({ width: boardW, height: 900 });
  try {
    const frame = await page.send('Page.getFrameTree');
    await page.send('Page.setDocumentContent', { frameId: frame.frameTree.frame.id, html });
    await page.evaluate(`Promise.all([...document.images].map((img) => img.complete ? null : new Promise((ok) => { img.onload = img.onerror = ok; })))`);
    await sleep(120);
    const { contentSize } = await page.send('Page.getLayoutMetrics');
    const h = Math.min(Math.max(240, Math.ceil(contentSize.height)), 4800);
    await page.setViewport(boardW, h);
    await sleep(100);
    const shot = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 78, captureBeyondViewport: true });
    writeFileSync(destPath, Buffer.from(shot.data, 'base64'));
  } finally { await page.close(); }
  return destPath;
}

const KEY_MAP = { Enter: ['Enter', 'Enter', 13], Escape: ['Escape', 'Escape', 27], Tab: ['Tab', 'Tab', 9], Space: [' ', 'Space', 32], ArrowDown: ['ArrowDown', 'ArrowDown', 40], ArrowUp: ['ArrowUp', 'ArrowUp', 38] };
const VISIBLE = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; })()`;

/** probe-steps.json 시나리오를 한 탭에서 차례로 돌린다(클릭·입력·제출·키·기대 조건). */
export async function runSteps(browser, { base, steps, outDir, width = 1440, waitMs = 1200, firstPath = '/' }) {
  const list = Array.isArray(steps) ? steps : Array.isArray(steps?.steps) ? steps.steps : [];
  const results = []; const tiles = [];
  if (!list.length) return { results, tiles };
  const page = await browser.newPage({ width: Number((!Array.isArray(steps) && steps.width) || width) });
  let curWidth = Number((!Array.isArray(steps) && steps.width) || width);
  const go = (dest, wait) => page.navigate(dest.startsWith('http') ? dest : base + dest, { waitMs: wait });
  try {
    const initPath = !Array.isArray(steps) && steps.path ? steps.path : (!list[0].path && !list[0].goto ? firstPath : '');
    if (initPath) await go(initPath, waitMs);
    for (const [idx, step] of list.entries()) {
      const n = idx + 1; const label = step.label || step.name || `단계 ${n}`;
      const errBefore = page.errors.length; const failBefore = page.failed.length; const issues = [];
      let beforeSig = '';
      try {
        if (step.expectChanged) beforeSig = await page.evaluate(DOM_SIG);
        if (step.width) { curWidth = Number(step.width); await page.setViewport(curWidth); }
        const dest = step.path || step.goto;
        if (dest) await go(dest, Number(step.wait ?? waitMs));
        if (step.fill) {
          const r = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(step.fill)}); if (!el) return '입력 요소 없음: ' + ${JSON.stringify(step.fill)};
            el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.focus(); el.value = ${JSON.stringify(String(step.value ?? ''))};
            el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return ''; })()`);
          if (r) issues.push(r);
        }
        if (step.click) {
          const r = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(step.click)}); if (!el) return '클릭 요소 없음: ' + ${JSON.stringify(step.click)};
            const cs = getComputedStyle(el); const rect = el.getBoundingClientRect();
            if (cs.display === 'none' || cs.visibility === 'hidden' || (rect.width === 0 && rect.height === 0)) return '클릭 요소가 보이지 않음: ' + ${JSON.stringify(step.click)};
            if (el.disabled) return '클릭 요소가 비활성: ' + ${JSON.stringify(step.click)};
            el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.click(); return ''; })()`);
          if (r) issues.push(r);
        }
        if (step.submit) {
          const r = await page.evaluate(`(() => { const f = document.querySelector(${JSON.stringify(step.submit)}); if (!f) return '폼 요소 없음: ' + ${JSON.stringify(step.submit)}; if (f.requestSubmit) f.requestSubmit(); else f.submit(); return ''; })()`);
          if (r) issues.push(r);
        }
        if (step.press) { const k = KEY_MAP[step.press] || [step.press, step.press, 0]; await page.press(...k); }
        if (!dest) await sleep(Number(step.wait ?? 350));
        if (step.expect && !(await page.evaluate(VISIBLE(step.expect)))) issues.push(`기대 요소가 보이지 않음: ${step.expect}`);
        if (step.expectHidden && (await page.evaluate(VISIBLE(step.expectHidden)))) issues.push(`숨겨져야 할 요소가 보임: ${step.expectHidden}`);
        if (step.expectText && !(await page.evaluate(`(document.body?.innerText || '').includes(${JSON.stringify(step.expectText)})`))) issues.push(`기대 문구 없음: "${step.expectText}"`);
        if (step.forbidText && (await page.evaluate(`(document.body?.innerText || '').includes(${JSON.stringify(step.forbidText)})`))) issues.push(`금지 문구 노출: "${step.forbidText}"`);
        if (step.expectChanged && (await page.evaluate(DOM_SIG)) === beforeSig) issues.push('조작 뒤 화면 변화 없음(동작 안 함 의심)');
      } catch (e) { issues.push(`실행 예외: ${String(e?.message || e).slice(0, 160)}`); }
      const stepErrors = [...new Set(page.errors.slice(errBefore))].slice(0, 6);
      const stepFailed = [...new Set(page.failed.slice(failBefore))].slice(0, 6);
      const layout = await page.evaluate(LAYOUT).catch(() => ({ scrollWidth: 0, clientWidth: 0, brokenText: [], clippedText: [] }));
      if (stepErrors.length) issues.push(`콘솔 오류 ${stepErrors.length}건 (${stepErrors[0]})`);
      if (stepFailed.length) issues.push(`실패한 요청 ${stepFailed.length}건 (${stepFailed[0]})`);
      if (layout.scrollWidth > layout.clientWidth + 1) issues.push(`가로 넘침 (${layout.scrollWidth}>${layout.clientWidth}px)`);
      if (layout.brokenText.length) issues.push(`깨진 글자 노출 (${layout.brokenText[0].hit}: ${layout.brokenText[0].el})`);
      const status = issues.length ? 'fail' : 'pass';
      let shot = '';
      if (step.snap || status === 'fail') {
        const cap = await captureShot(page, curWidth, outDir, `step-${String(n).padStart(2, '0')}`, false);
        shot = path.basename(cap.pngPath);
        tiles.push({ label: `${label} (${curWidth}px)`, status, note: issues[0] || '', imgPath: cap.pngPath });
      }
      results.push({ n, label, width: curWidth, status, issues, errors: stepErrors, failedRequests: stepFailed, shot });
    }
  } finally { await page.close(); }
  return { results, tiles };
}

/** 측정값 한 화면을 리포트 줄과 문제 목록으로 바꾼다. */
export function describeMeasure(tag, one) {
  const L = one.layout; const lines = []; const problems = [];
  lines.push(`- 불러오기: 콘솔 오류 ${one.errors.length}건, 실패한 요청 ${one.failedRequests.length}건`);
  for (const e of one.errors) lines.push(`  - 오류: ${e}`);
  for (const e of one.failedRequests) lines.push(`  - 요청: ${e}`);
  if (one.errors.length) problems.push(`${tag}: 콘솔 오류 ${one.errors.length}건 (${one.errors[0]})`);
  if (one.failedRequests.length) problems.push(`${tag}: 실패한 요청 ${one.failedRequests.length}건 (${one.failedRequests[0]})`);
  if (L.images.length) { lines.push(`- 깨진 이미지: ${L.images.join(', ')}`); problems.push(`${tag}: 깨진 이미지 ${L.images.length}개`); }
  if (L.brokenText.length) {
    lines.push(`- 글자 깨짐·미치환: ${L.brokenText.map((x) => `${x.el}("${x.text}")`).join(', ')}`);
    problems.push(`${tag}: 글자 깨짐·미치환 ${L.brokenText.length}건 (${L.brokenText[0].hit} @ ${L.brokenText[0].el})`);
  }
  if (L.clippedText.length) {
    lines.push(`- 글자 잘림: ${L.clippedText.map((x) => `${x.el}("${x.text}", ${x.why})`).join(', ')}`);
    problems.push(`${tag}: 글자 잘림 ${L.clippedText.length}건 (${L.clippedText[0].el} ${L.clippedText[0].why})`);
  }
  const hscroll = L.scrollWidth > L.clientWidth + 1;
  lines.push(`- 가로 넘침: ${hscroll ? '있음' : '없음'} (문서 폭 ${L.scrollWidth} / 화면 ${L.clientWidth}, 높이 ${one.pageHeight ?? L.scrollHeight})`
    + (L.overflowCount ? ` · 화면 밖으로 나간 요소 ${L.overflowCount}개: ${L.overflow.map((o) => `${o.el}(${o.left}~${o.right})`).join(', ')}` : ''));
  if (hscroll) problems.push(`${tag}: 가로 스크롤이 생긴다 (문서 폭 ${L.scrollWidth} > 화면 ${L.clientWidth}${L.overflow[0] ? ', ' + L.overflow[0].el : ''})`);
  if (one.reducedMotionAnimations !== undefined && one.reducedMotionAnimations !== null) {
    lines.push(`- 움직임: 실행 중 키프레임 애니메이션 ${L.runningAnimations}개 → reduced-motion에서 ${one.reducedMotionAnimations}개`);
    if (one.reducedMotionAnimations > 0) problems.push(`${tag}: prefers-reduced-motion에서도 애니메이션 ${one.reducedMotionAnimations}개가 돈다`);
  }
  if (one.focus) {
    const f = one.focus;
    lines.push(`- 키보드 초점: ${f.scope === 'region' ? '누른 탭 · 단추에서부터 ' : ''}Tab으로 ${f.reached}개${f.capped ? '(상한까지만)' : ''}${f.scope === 'region' ? ' (새로 나타난 자리만. 문서 전체 Tab 순회는 첫 화면에서 함)' : ''} · 표시 없음 ${f.noIndicator.length}개 · 잘림 ${f.clipped.length}개`);
    for (const x of f.noIndicator.slice(0, 6)) lines.push(`  - 표시 없음: ${x}`);
    for (const x of f.clipped.slice(0, 6)) lines.push(`  - 잘림: ${x}`);
    if (f.noIndicator.length) problems.push(`${tag}: 초점 표시가 없는 요소 ${f.noIndicator.length}개 (${f.noIndicator[0]})`);
    if (f.clipped.length) problems.push(`${tag}: 초점 테두리가 잘리는 요소 ${f.clipped.length}개 (${f.clipped[0]})`);
  }
  return { lines, problems };
}

/** 경로·폭마다 열어 재고, 시나리오를 돌리고, 모음 보드를 만든다. */
export async function runProbe({ root, url, outDir, paths = ['/'], widths = [1440, 390], waitMs = 1200, maxFocus = 80, steps = null, chrome } = {}) {
  mkdirSync(outDir, { recursive: true });
  const site = root ? await serveFolder(root) : null;
  const base = site ? site.base : String(url).replace(/\/$/, '');
  const browser = await launchBrowser({ bin: findBrowser({ explicit: chrome }) });
  const results = []; const pageTiles = []; let stepRun = { results: [], tiles: [] }; let board = null;
  try {
    for (const p of paths) {
      const name = p.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9_-]+/g, '-') || 'index';
      for (const [wi, width] of widths.entries()) {
        const page = await browser.newPage({ width });
        try {
          await page.navigate(base + p, { waitMs });
          const one = { path: p, width, name: `${name}-${width}`, ...(await measurePage(page, { maxFocus, focus: wi === 0, reducedMotion: wi === 0 })) };
          one.errors = [...new Set(page.errors)].slice(0, 8); one.failedRequests = [...new Set(page.failed)].slice(0, 8);
          one.pageHeight = one.layout.scrollHeight;
          // 갈무리는 측정과 따로 한다: 갈무리를 못 해도 잰 값은 남긴다
          let cap = null;
          try { cap = await captureView(page, width, outDir, one.name); } catch (error) { one.shotError = String(error?.message || error).slice(0, 160); }
          const bad = one.errors.length || one.failedRequests.length || one.layout.scrollWidth > one.layout.clientWidth + 1 || one.layout.brokenText.length || one.layout.clippedText.length;
          if (cap) {
            one.pageHeight = cap.pageHeight; one.shot = path.basename(cap.shots[0].pngPath);
            if (cap.mode === 'scroll') { one.shotMode = 'scroll'; one.shotWhy = cap.why; one.shots = cap.shots.map((s) => ({ at: s.at, file: path.basename(s.pngPath) })); }
            cap.shots.forEach((s, k) => pageTiles.push({ label: `${p} (${width}px)${cap.mode === 'scroll' ? ' · ' + shotPlace(s.at) : ''}`, status: k === 0 && bad ? 'fail' : 'info',
              note: k === 0 ? one.errors[0] || one.layout.brokenText[0]?.hit || one.layout.clippedText[0]?.why || '' : '', imgPath: s.pngPath, extra: k > 0 }));
          }
          results.push(one);
        } finally { await page.close(); }
      }
    }
    if (steps) stepRun = await runSteps(browser, { base, steps, outDir, width: widths[0], waitMs, firstPath: paths[0] });
    const tiles = [...stepRun.tiles, ...pageTiles.filter((t) => !t.extra), ...pageTiles.filter((t) => t.extra)].slice(0, 6); // 화면마다 한 장씩 먼저, 남는 자리에 스크롤 지점
    if (tiles.length) board = await buildReviewBoard(browser, tiles, path.join(outDir, 'review-board.jpg'));
  } finally {
    await browser.close();
    await site?.close();
  }
  const problems = [];
  const lines = ['# 화면 증거 (web-probe, 자동 수집)', '', `- 대상: ${root ? '폴더 ' + path.resolve(root) : base} · 경로 ${paths.join(', ')} · 폭 ${widths.join('·')}px · ${browser.version}`];
  if (board) lines.push(`- 리뷰 모음 보드(1장): ${board}`);
  for (const r of results) {
    const tag = `${r.path} @${r.width}px`;
    const d = describeMeasure(tag, r);
    lines.push('', `## ${tag}`, ...d.lines, r.shotError ? `- 갈무리하지 못함: ${r.shotError}` : r.shotMode === 'scroll'
      ? `- 갈무리: 창 크기 그대로 스크롤 지점 ${r.shots.length}곳 (${r.shots.map((s) => `${shotPlace(s.at)} ${s.file}`).join(', ')}) — ${r.shotWhy}` : `- 갈무리: ${r.shot}`);
    problems.push(...d.problems);
  }
  if (stepRun.results.length) {
    const ok = stepRun.results.filter((s) => s.status === 'pass').length;
    lines.push('', `## 기능 시나리오 (${ok}/${stepRun.results.length} 통과)`);
    for (const s of stepRun.results) {
      lines.push(`- ${s.n}. ${s.label} (@${s.width}px): ${s.status === 'pass' ? '통과' : '**실패**'}` + (s.issues.length ? ` — ${s.issues.join('; ')}` : ''));
      for (const iss of s.issues) problems.push(`시나리오 ${s.n}(${s.label}): ${iss}`);
    }
  }
  lines.push('', '## 자동으로 잡힌 문제', ...(problems.length ? problems.map((p) => `- ${p}`) : ['- 없음']), '');
  const md = lines.join('\n');
  writeFileSync(path.join(outDir, 'probe.json'), JSON.stringify({ base, paths, widths, browser: browser.version, board, results, steps: stepRun.results, problems }, null, 1));
  writeFileSync(path.join(outDir, 'probe.md'), md);
  return { results, steps: stepRun.results, problems, board, md };
}

// ---------------------------------------------------------------- 혼자 돌릴 때
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  if ((!args.root && !args.url && !args['board-from']) || !args.out) {
    console.error('사용: node src/web-probe.mjs (--root <폴더> | --url <주소> | --board-from <폴더>) --out <폴더> [--paths /] [--widths 1440,390] [--steps <json>]');
    process.exit(2);
  }
  const outDir = path.resolve(args.out);
  try {
    if (args['board-from']) {
      mkdirSync(outDir, { recursive: true });
      const src = path.resolve(args['board-from']);
      const files = existsSync(src) ? readdirSync(src).filter((f) => /\.(png|jpe?g)$/i.test(f) && f !== 'review-board.jpg').sort() : [];
      const browser = await launchBrowser({ bin: findBrowser({ explicit: args.chrome }) });
      let made = null;
      try { made = await buildReviewBoard(browser, files.slice(0, 6).map((f) => ({ label: f.replace(/\.[^.]+$/, ''), status: 'info', imgPath: path.join(src, f) })), path.join(outDir, 'review-board.jpg')); }
      finally { await browser.close(); }
      if (!made) { console.error(`합칠 이미지가 없습니다: ${src}`); process.exit(2); }
      console.log(`review-board.jpg: ${made}`);
    } else {
      const stepsFile = args.steps && existsSync(path.resolve(args.steps)) ? path.resolve(args.steps) : '';
      const out = await runProbe({ root: args.root, url: args.url, outDir, chrome: args.chrome,
        paths: (args.paths || '/').split(',').map((s) => s.trim()).filter(Boolean),
        widths: (args.widths || '1440,390').split(',').map(Number).filter((n) => n > 0),
        waitMs: Number(args.wait || 1200), maxFocus: Number(args['max-focus'] || 80),
        steps: stepsFile ? JSON.parse(readFileSync(stepsFile, 'utf8')) : null });
      console.log(out.md);
    }
    process.exit(0);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exit(2);
  }
}
