// 웹 게이트를 실제 브라우저(보이지 않는 창)로 돌려 보는 시험. Chrome/Edge 가 없으면 건너뛴다.
// 보이는 창(라이브 게이트)을 실제로 띄우는 시험은 ORCHESTRA_TEST_LIVE=1 일 때만 돈다(시험 도중 화면에 창이 뜨기 때문).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { browserArgs, findBrowser, launchBrowser, raiseWindow } from '../src/cdp.mjs';
import { buildReport, findEntry, focusEntry, pageDeps, runGate } from '../src/gate.mjs';
import { runProbe } from '../src/web-probe.mjs';
import { tempDir } from './helpers.mjs';

const HAS_BROWSER = !!findBrowser();

/** 길게 스크롤되는 화면. bad 면 1,500px 넘게 내렸을 때만 예외가 난다(눌러 보기만 해서는 드러나지 않는다). */
function scrollPage(dir, { bad = false } = {}) {
  mkdirSync(dir, { recursive: true });
  const sections = Array.from({ length: 6 }, (_, i) => `<section style="min-height:900px;padding:80px"><h2 class="reveal">구간 ${i + 1}</h2></section>`).join('\n');
  writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>스크롤</title>
<style>body{margin:0}.bar{position:sticky;top:0;background:#fff;padding:12px}.reveal{opacity:0;transition:opacity .3s}.reveal.on{opacity:1}</style></head><body>
<div class="bar"><button id="plus">더하기</button> <span id="n">0</span></div>
${sections}
<script>
let n = 0;
document.getElementById('plus').addEventListener('click', () => { n += 1; document.getElementById('n').textContent = n; });
const io = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && e.target.classList.add('on')));
document.querySelectorAll('.reveal').forEach((el) => io.observe(el));
addEventListener('scroll', () => { ${bad ? 'if (scrollY > 1500) brokenOnScroll();' : ''} });
</script></body></html>`);
}

test('browserArgs: 라이브(보이는 창)는 headless 를 빼고 창 크기를 주며, 측정에 영향을 주는 인자는 두 쪽이 같다', () => {
  const hidden = browserArgs({ profileDir: 'P' }); const shown = browserArgs({ profileDir: 'P', headed: true });
  assert.ok(hidden.includes('--headless=new') && !shown.includes('--headless=new'));
  assert.ok(shown.some((a) => /^--window-size=\d+,\d+$/.test(a)) && !hidden.some((a) => a.startsWith('--window-size')));
  for (const flag of ['--hide-scrollbars', '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=P', '--no-first-run', '--disable-background-timer-throttling'])
    assert.ok(hidden.includes(flag) && shown.includes(flag), flag);
  assert.equal(hidden.at(-1), 'about:blank'); assert.equal(shown.at(-1), 'about:blank');
});

test('웹 게이트: 화면을 끝까지 스크롤해 보고, 스크롤해야만 나는 예외를 잡는다. 긴 화면은 중간 모습을 갈무리한다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const ok = tempDir(t, '스크롤 통과'); scrollPage(ok.dir);
  const logs = [];
  const pass = await runGate({ root: ok.dir, outDir: path.join(ok.base, 'out-ok'), onLog: (text) => logs.push(text) });
  assert.equal(pass.verdict, 'pass', pass.reportMd);
  assert.equal(pass.live, false);
  assert.match(pass.reportMd, /스크롤: 높이 [\d,]+px 화면을 \d+단계로 끝까지 내려 봄 · 예외 0건/);
  assert.ok(logs.some((text) => /스크롤 \d+단계\(예외 0건\)/.test(text)), logs.join('\n'));
  const saved = JSON.parse(readFileSync(path.join(ok.base, 'out-ok', 'gate.json'), 'utf8'));
  assert.ok(saved.views[0].scroll.steps >= 2 && saved.views[0].scroll.end > 3000, JSON.stringify(saved.views[0].scroll));
  assert.ok(existsSync(path.join(ok.base, 'out-ok', 'view-1-scroll-1.png')) && existsSync(path.join(ok.base, 'out-ok', 'view-1-scroll-2.png')), '중간 모습 두 장');
  assert.ok(existsSync(path.join(ok.base, 'out-ok', 'view-1.png')) && saved.views[0].shot === 'view-1.png' && !saved.views[0].shotMode, '창 높이로 늘어나지 않는 화면은 전처럼 통짜 한 장');
  assert.equal(saved.views[0].deep.tried, 1, '스크롤 순회 뒤에도 단추는 그대로 눌러 본다');

  const bad = tempDir(t, '스크롤 실패'); scrollPage(bad.dir, { bad: true });
  const fail = await runGate({ root: bad.dir, outDir: path.join(bad.base, 'out-bad') });
  assert.equal(fail.verdict, 'fail');
  assert.equal(fail.exceptions, 1);
  assert.match(fail.reportMd, /\[예외\] 스크롤 중 → 예외: ReferenceError: brokenOnScroll is not defined/);
});

test('웹 게이트: 스크롤할 것이 없는 짧은 화면은 스크롤 줄을 적지 않는다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, '짧은 화면');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>짧음</title></head><body><button onclick="this.textContent += \'!\'">누르기</button></body></html>');
  const r = await runGate({ root: dir, outDir: path.join(base, 'out') });
  assert.equal(r.verdict, 'pass', r.reportMd);
  assert.doesNotMatch(r.reportMd, /스크롤:/);
});

test('raiseWindow: 창이 없는 프로그램이나 Windows 가 아닌 곳에서는 던지지 않고 ok:false 를 돌려준다', async () => {
  assert.deepEqual(await raiseWindow({ pid: 0 }), { ok: false });
  if (process.platform === 'win32') assert.equal((await raiseWindow({ pid: process.pid, timeoutMs: 20000 })).ok, false, 'node 는 창이 없다');
});

test('라이브 게이트: 보이는 창은 지금 맨 앞 창보다 위로 올라온다', { skip: (!HAS_BROWSER || process.platform !== 'win32' || process.env.ORCHESTRA_TEST_LIVE !== '1') && 'ORCHESTRA_TEST_LIVE=1 일 때만(화면에 창이 뜬다)' }, async () => {
  const browser = await launchBrowser({ headed: true });
  try {
    const raised = await browser.front();
    assert.equal(raised.ok, true); assert.equal(raised.above, true, JSON.stringify(raised));
    const page = await browser.newPage({ isolated: true });
    const size = await page.evaluate('({ w: innerWidth, h: innerHeight, vis: document.visibilityState })');
    assert.deepEqual(size, { w: 1440, h: 900, vis: 'visible' });
    await page.close();
  } finally { await browser.close(); }
});

test('라이브 게이트: 보이는 창에서 돌려도 판정과 눌러 본 수가 숨은 창과 같다', { skip: (!HAS_BROWSER || process.env.ORCHESTRA_TEST_LIVE !== '1') && 'ORCHESTRA_TEST_LIVE=1 일 때만(화면에 창이 뜬다)' }, async (t) => {
  const { dir, base } = tempDir(t, '라이브'); scrollPage(dir, { bad: true });
  const logs = [];
  const hidden = await runGate({ root: dir, outDir: path.join(base, 'out-hidden') });
  const shown = await runGate({ root: dir, outDir: path.join(base, 'out-live'), live: true, onLog: (text) => logs.push(text) });
  assert.equal(shown.live, true);
  assert.ok(logs.some((text) => /^라이브 게이트: 보이는 창에서 점검합니다/.test(text)));
  assert.equal(shown.verdict, hidden.verdict); assert.equal(shown.exceptions, hidden.exceptions); assert.equal(shown.dead, hidden.dead);
  const a = JSON.parse(readFileSync(path.join(base, 'out-hidden', 'gate.json'), 'utf8')); const b = JSON.parse(readFileSync(path.join(base, 'out-live', 'gate.json'), 'utf8'));
  assert.deepEqual(b.views.map((v) => [v.deep.controls, v.deep.tried]), a.views.map((v) => [v.deep.controls, v.deep.tried]));
});

/** 기존 결과물(index.html) 옆에 이번 작업이 새 페이지(landing.html)를 만든 폴더. */
function sidePage(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>예전 결과물</title></head><body><h1>예전 결과물</h1><button id="a">하나</button><p id="o">0</p><script>let n=0;document.getElementById("a").addEventListener("click",()=>{n+=1;document.getElementById("o").textContent=n;});</script></body></html>');
  writeFileSync(path.join(dir, 'landing.html'), '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>새 페이지</title></head><body><h1>새 페이지</h1><button id="b">열기</button><p id="p">닫힘</p><script>document.getElementById("b").addEventListener("click",()=>{const p=document.getElementById("p");p.textContent=p.textContent==="닫힘"?"열림":"닫힘";});</script></body></html>');
}

test('웹 게이트: 기존 결과물 옆에 새 페이지를 만든 작업은 두 화면을 다 보고, 모음 보드에는 새 페이지를 앞에 싣는다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, '옆 페이지'); sidePage(dir);
  const logs = [];
  const result = await runGate({ root: dir, outDir: path.join(base, 'out'), pages: ['landing.html'], onLog: (text) => logs.push(text) });
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.views, ['첫 화면', 'landing.html'], '결과의 순서는 그대로다');
  assert.ok(logs.some((text) => /이번 작업이 손댄 페이지 landing\.html 포함/.test(text)) && !logs.some((text) => /보이는 창에는/.test(text)), '숨은 창 점검에서는 창을 나누지 않는다');
  assert.ok(existsSync(result.boardPath));
});

test('라이브 게이트: 새 페이지를 만든 작업은 보이는 창에 그 페이지만 띄우고, 기존 화면은 숨은 창에서 본다. 첫 화면을 고친 작업은 첫 화면을 보이는 창에 띄운다', { skip: (!HAS_BROWSER || process.env.ORCHESTRA_TEST_LIVE !== '1') && 'ORCHESTRA_TEST_LIVE=1 일 때만(화면에 창이 뜬다)' }, async (t) => {
  const { dir, base } = tempDir(t, '라이브 옆 페이지'); sidePage(dir);
  const logs = [];
  const side = await runGate({ root: dir, outDir: path.join(base, 'out-side'), pages: ['landing.html'], live: true, onLog: (text) => logs.push(text) });
  assert.equal(side.verdict, 'pass'); assert.deepEqual(side.views, ['첫 화면', 'landing.html']);
  assert.ok(logs.some((text) => /보이는 창에는 손댄 페이지만 띄우고 기존 화면은 숨은 창에서 봅니다/.test(text)));
  const a = JSON.parse(readFileSync(path.join(base, 'out-side', 'gate.json'), 'utf8'));
  assert.deepEqual(a.views.map((v) => [v.label, v.shown, v.deep.tried]), [['첫 화면', false, 1], ['landing.html', true, 1]]);
  const both = await runGate({ root: dir, outDir: path.join(base, 'out-both'), pages: ['index.html', 'landing.html'], live: true });
  const b = JSON.parse(readFileSync(path.join(base, 'out-both', 'gate.json'), 'utf8'));
  assert.equal(b.views.find((v) => v.label === '첫 화면').shown, true, '첫 화면도 손댔으면 전처럼 첫 화면부터 보여 준다');
});

test('pageDeps · focusEntry: 이번 작업의 페이지가 기존 첫 화면과 상관없으면 그 페이지를 첫 화면으로 삼고, 닿는 데가 있으면 기존 첫 화면부터 본다', (t) => {
  const { dir } = tempDir(t, '대상 화면'); sidePage(dir);
  mkdirSync(path.join(dir, 'js'), { recursive: true }); mkdirSync(path.join(dir, 'tests'), { recursive: true });
  writeFileSync(path.join(dir, 'old.html'), '<link rel="stylesheet" href="css/old.css?v=2"><script type="module" src="./js/old.js"></script><img src="https://example.com/a.png"><a href="#top">위로</a>');
  mkdirSync(path.join(dir, 'css'), { recursive: true });
  writeFileSync(path.join(dir, 'css', 'old.css'), '@import "base.css"; body{background:url("../img/bg.png")}');
  writeFileSync(path.join(dir, 'js', 'old.js'), 'import { a } from "./util.js"; const m = await import("./lazy.mjs");');
  writeFileSync(path.join(dir, 'js', 'util.js'), 'export const a = 1;');
  assert.deepEqual([...pageDeps(dir, 'old.html')].sort(), ['css/base.css', 'css/old.css', 'img/bg.png', 'js/lazy.mjs', 'js/old.js', 'js/util.js', 'old.html']);

  const entry = findEntry(dir);
  const focus = (pages, changed) => { const f = focusEntry(dir, entry, pages, changed); return [f.focused, f.entry.rel]; };
  assert.deepEqual(focus(['landing.html'], ['landing.html']), [true, 'landing.html'], '새 페이지만 만든 작업');
  assert.deepEqual(focus(['landing.html'], []), [true, 'landing.html'], '바꾼 것 없이 그 페이지를 읽기만 한 작업');
  assert.deepEqual(focus(['landing.html'], ['landing.html', 'tests/a.test.mjs', '.orchestra/x.json']), [true, 'landing.html'], '화면에 닿지 않는 파일은 따지지 않는다');
  assert.deepEqual(focus(['landing.html'], undefined), [false, 'index.html'], '바뀐 파일을 알려 주지 않으면 전처럼 본다');
  assert.deepEqual(focus([], ['app.js']), [false, 'index.html'], '화면 파일을 만들지 않은 작업');
  assert.deepEqual(focus(['index.html', 'landing.html'], ['index.html', 'landing.html']), [false, 'index.html'], '기존 첫 화면도 고친 작업');
  assert.deepEqual(focus(['landing.html'], ['landing.html', 'data.json']), [false, 'index.html'], '어느 화면 것인지 알 수 없는 변경이 있으면 기존 화면도 본다');
  // 기존 첫 화면이 쓰는 파일을 고친 작업
  writeFileSync(path.join(dir, 'index.html'), '<link rel="stylesheet" href="shared.css"><h1>예전</h1>');
  writeFileSync(path.join(dir, 'landing.html'), '<link rel="stylesheet" href="shared.css"><link rel="stylesheet" href="landing.css"><h1>새</h1>');
  assert.deepEqual(focus(['landing.html'], ['landing.html', 'shared.css']), [false, 'index.html']);
  assert.deepEqual(focus(['landing.html'], ['landing.html', 'landing.css']), [true, 'landing.html'], '새 페이지와 그 페이지만 쓰는 파일');
});

test('웹 게이트: 기존 결과물과 상관없는 새 페이지를 만든 작업은 그 페이지만 점검한다(예전 결과물은 열지 않는다)', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, '새 페이지만'); sidePage(dir);
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>예전</title></head><body><h1>예전 결과물</h1><script>brokenOldPage();</script></body></html>'); // 예전 결과물에는 오류가 있다
  const logs = [];
  const result = await runGate({ root: dir, outDir: path.join(base, 'out'), pages: ['landing.html'], changed: ['landing.html'], onLog: (text) => logs.push(text) });
  assert.equal(result.verdict, 'pass', '상관없는 예전 결과물의 오류는 이번 작업의 판정에 들어가지 않는다');
  assert.deepEqual(result.views, ['첫 화면']);
  assert.ok(logs.some((text) => /^점검할 화면: landing\.html \(이번 작업의 화면\)\. 기존 화면\(index\.html\)은/.test(text)));
  const saved = JSON.parse(readFileSync(path.join(base, 'out', 'gate.json'), 'utf8'));
  assert.equal(saved.entry, 'landing.html'); assert.equal(saved.views[0].deep.tried, 1);
  assert.match(result.reportMd, /landing\.html/);
});

/**
 * 스크롤 연출 화면: 구간 높이를 창 높이 단위(vh)로 잡고 장면을 position: sticky 로 붙인다. 위쪽에 같은 문서 안의 목차 링크가 있다.
 * vh 가 크면 문서가 FULL_SHOT_MAX 보다 길고, 작아도 창 높이를 늘리면 문서가 같이 늘어난다. 부드러운 스크롤(scroll-behavior: smooth)을 쓴다.
 */
function stickyPage(dir, { vh = 400, n = 6 } = {}) {
  mkdirSync(dir, { recursive: true });
  const names = ['소개', '기능', '흐름', '팀', '비교', '설치', '가격', '문의']; // 숫자만 다른 이름은 게이트가 한 요소로 본다
  const toc = Array.from({ length: n }, (_, i) => `<a href="#s${i + 1}">${names[i]}</a>`).join(' ');
  const sections = Array.from({ length: n }, (_, i) => `<section id="s${i + 1}" style="height:${vh}vh"><div class="stage" style="background:hsl(${i * 55},70%,82%)"><h2>장면 ${i + 1}</h2></div></section>`).join('\n');
  writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>스크롤 연출</title>
<style>html{scroll-behavior:smooth}body{margin:0;font-family:sans-serif}.stage{position:sticky;top:0;height:100vh;display:flex;align-items:center;justify-content:center}
.top{height:100vh;display:flex;flex-direction:column;justify-content:center;gap:16px;padding:0 60px}nav a{margin-right:12px}</style></head><body>
<header class="top"><h1>긴 홍보 페이지</h1><nav aria-label="목차">${toc}</nav><p><button id="plus">더하기</button> <span id="n">0</span></p></header>
${sections}
<script>let n = 0; document.getElementById('plus').addEventListener('click', () => { n += 1; document.getElementById('n').textContent = n; });
addEventListener('scroll', () => { document.querySelectorAll('.stage h2').forEach((h) => { h.style.transform = 'translateY(' + Math.round(scrollY % 300) + 'px)'; }); });</script></body></html>`);
}

test('웹 게이트: 문서가 아주 긴 스크롤 연출 화면도 측정 · 전수 클릭을 하고, 창 크기 그대로 스크롤 지점을 찍어 모음 보드를 만든다. 목차 링크는 화면이 아니다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, '긴 스크롤 연출'); stickyPage(dir, { vh: 400, n: 6 }); // 900px 창에서 약 22,500px
  const logs = [];
  const r = await runGate({ root: dir, outDir: path.join(base, 'out'), onLog: (text) => logs.push(text) });
  const saved = JSON.parse(readFileSync(path.join(base, 'out', 'gate.json'), 'utf8'));
  assert.equal(r.verdict, 'pass', r.reportMd);
  assert.equal(r.exceptions, 0); assert.equal(saved.exceptions, 0);
  assert.deepEqual(r.views, ['첫 화면'], '같은 문서 안의 목차 링크 6개는 화면으로 세지 않는다');
  assert.ok(logs.some((text) => /목차 링크 6개/.test(text)), logs.join('\n'));
  const v = saved.views[0];
  assert.ok(v.measure && v.measure.layout.clientWidth === 1440 && v.measure.focus.reached >= 7, '넘침 · 초점 측정이 채워진다');
  assert.ok(v.deep.tried >= 7, `목차 링크 6개와 단추를 전수 클릭에서 눌러 본다: ${v.deep.tried}`);
  assert.ok(v.scroll.steps >= 2 && v.scroll.end >= v.scroll.height - 904, `끝까지 스크롤: ${JSON.stringify(v.scroll)}`);
  assert.equal(v.shotMode, 'scroll'); assert.match(v.shotWhy, /통짜 갈무리 한도/);
  assert.ok(v.shots.length >= 3 && v.shots[0].at === 0 && v.shots.at(-1).at === 100, JSON.stringify(v.shots));
  for (const s of v.shots) assert.ok(existsSync(path.join(base, 'out', s.file)), s.file);
  assert.ok(!existsSync(path.join(base, 'out', 'view-1-scroll-1.png')), '스크롤 지점을 찍은 화면은 중간 모습을 따로 더 찍지 않는다');
  assert.ok(r.boardPath && existsSync(r.boardPath), '모음 보드');
  assert.match(r.reportMd, /갈무리: 창 크기 그대로 스크롤 지점 \d곳 맨 위 view-1-pos-1\.png/);
  assert.match(r.reportMd, /\*\*판정: 통과\*\* \(예외·콘솔 오류 0건\)/);
});

test('웹 게이트: 문서가 한도보다 짧아도 창 높이를 늘리면 같이 늘어나는(vh 구간) 화면은 통짜 대신 스크롤 지점을 찍는다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, 'vh 화면'); stickyPage(dir, { vh: 200, n: 3 }); // 900px 창에서 약 6,300px
  const r = await runGate({ root: dir, outDir: path.join(base, 'out') });
  const v = JSON.parse(readFileSync(path.join(base, 'out', 'gate.json'), 'utf8')).views[0];
  assert.equal(r.verdict, 'pass', r.reportMd);
  assert.equal(v.shotMode, 'scroll'); assert.match(v.shotWhy, /같이 늘어남/);
  assert.ok(v.measure.pageHeight < 12000 && v.shots.length >= 3, JSON.stringify(v.shots));
});

test('buildReport: 갈무리를 못 한 화면은 예외로 세지 않고 "갈무리하지 못함"으로 적는다. 열지 못한 화면은 실패로 센다. 머리줄의 수가 곧 판정의 수다', () => {
  const measure = { layout: { scrollWidth: 1440, clientWidth: 1440, scrollHeight: 30000, overflow: [], overflowCount: 0, brokenText: [], clippedText: [], images: [], runningAnimations: 0 },
    focus: { reached: 3, capped: false, noIndicator: [], clipped: [], sample: [] }, errors: [], failedRequests: [], pageHeight: 30000 };
  const deep = { controls: 4, tried: 4, clickErrors: [], dead: [], dialogs: [], forms: [], notes: [] };
  const ok = buildReport({ views: [{ label: '첫 화면', measure, deep, shotError: 'Page.captureScreenshot: Page is too large.' }], browserName: 'B', entryRel: 'index.html' });
  assert.equal(ok.exceptions, 0);
  assert.match(ok.reportMd, /\*\*판정: 통과\*\* \(예외·콘솔 오류 0건\)/);
  assert.match(ok.reportMd, /- \*\*첫 화면\*\* \(갈무리하지 못함: Page\.captureScreenshot: Page is too large\.\)/);
  assert.match(ok.reportMd, /키보드 초점: Tab으로 3개/); assert.match(ok.reportMd, /조작 요소 4개 중 4개를 누름/);
  assert.doesNotMatch(ok.reportMd, /측정 실패/);
  const bad = buildReport({ views: [{ label: '첫 화면', measure, deep }, { label: '설정', measure: null, deep: null, error: '화면으로 들어가지 못했습니다' }], browserName: 'B', entryRel: 'index.html' });
  assert.equal(bad.exceptions, 1);
  assert.match(bad.reportMd, /\*\*판정: 실패\*\* \(예외·콘솔 오류 1건\)/);
  assert.match(bad.reportMd, /측정 실패: 화면으로 들어가지 못했습니다/);
});

test('웹 게이트: 해시 라우터 경로 · 숨은 구간을 드러내는 해시 링크 · 탭 단추는 지금처럼 화면으로 센다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, '해시 화면');
  const page = (name, body) => { mkdirSync(path.join(dir, name), { recursive: true }); writeFileSync(path.join(dir, name, 'index.html'), `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${name}</title></head><body>${body}</body></html>`); };
  page('router', `<nav><a href="#/events">행사</a><a href="#/people">사람</a></nav><main id="view"></main>
<script>const show = () => { const h = location.hash || '#/home'; document.getElementById('view').innerHTML = '<h1>' + h.slice(2) + ' 화면</h1><button>' + h.slice(2) + ' 새로고침</button>'; }; addEventListener('hashchange', show); show();</script>`);
  page('hidden', `<nav><a href="#home">홈</a><a href="#list">목록</a></nav><section id="home"><h1>홈</h1></section><section id="list" hidden><h1>목록 화면</h1></section>
<script>addEventListener('hashchange', () => { for (const s of document.querySelectorAll('section')) s.hidden = '#' + s.id !== location.hash; });</script>`);
  page('tabs', `<div role="tablist"><button role="tab" aria-selected="true">하나</button><button role="tab">둘</button></div><div id="p">하나 내용</div>
<script>document.querySelectorAll('[role=tab]').forEach((b) => b.addEventListener('click', () => { document.getElementById('p').textContent = b.textContent + ' 내용'; }));</script>`);
  const router = await runGate({ root: path.join(dir, 'router'), outDir: path.join(base, 'out-router') });
  assert.deepEqual(router.views, ['첫 화면', '행사', '사람'], '가리키는 요소가 없는 #/경로는 화면');
  const hidden = await runGate({ root: path.join(dir, 'hidden'), outDir: path.join(base, 'out-hidden') });
  assert.deepEqual(hidden.views, ['첫 화면', '목록'], '이미 보이는 구간(#home)은 목차 링크, 숨어 있다 드러나는 구간(#list)은 화면');
  const tabs = await runGate({ root: path.join(dir, 'tabs'), outDir: path.join(base, 'out-tabs') });
  assert.deepEqual(tabs.views, ['첫 화면', '둘']);
  for (const r of [router, hidden, tabs]) assert.equal(r.verdict, 'pass', r.reportMd);
  assert.ok(!JSON.parse(readFileSync(path.join(base, 'out-tabs', 'gate.json'), 'utf8')).views.some((v) => v.shotMode), '짧은 화면은 통짜 한 장');
});

test('웹 게이트(web-probe 단독): 긴 스크롤 연출 화면도 측정값을 남기고 스크롤 지점으로 모음 보드를 만든다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, '프로브 긴 화면'); stickyPage(dir, { vh: 400, n: 6 });
  const out = await runProbe({ root: dir, outDir: path.join(base, 'probe'), widths: [1440] });
  const one = out.results[0];
  assert.equal(one.shotMode, 'scroll'); assert.ok(one.shots.length >= 3 && one.focus.reached >= 7);
  assert.ok(out.board && existsSync(out.board));
  assert.match(out.md, /갈무리: 창 크기 그대로 스크롤 지점/);
});

test('라이브 게이트(숨은 창으로 같은 경로): 긴 스크롤 연출 화면을 끝까지 내려 보고, 시간 상한 안에 숨은 창과 같은 수를 눌러 본다', { skip: !HAS_BROWSER && 'Chrome/Edge 가 없음' }, async (t) => {
  const { dir, base } = tempDir(t, '라이브 긴 화면'); stickyPage(dir, { vh: 400, n: 6 });
  const hidden = await runGate({ root: dir, outDir: path.join(base, 'out-hidden') });
  const t0 = Date.now();
  const shown = await runGate({ root: dir, outDir: path.join(base, 'out-live'), live: true, liveHidden: true }); // 시간 상한은 기본값(GATE_VIEW_LIMIT_SEC 120초)
  const secs = (Date.now() - t0) / 1000;
  assert.equal(shown.live, true); assert.equal(shown.verdict, 'pass', shown.reportMd);
  const a = JSON.parse(readFileSync(path.join(base, 'out-hidden', 'gate.json'), 'utf8')).views[0]; const b = JSON.parse(readFileSync(path.join(base, 'out-live', 'gate.json'), 'utf8')).views[0];
  assert.equal(b.shown, true);
  assert.ok(b.scroll.steps <= 36 && b.scroll.end >= b.scroll.height - 904 && b.scroll.forced === undefined, `휠로 끝까지: ${JSON.stringify(b.scroll)}`);
  assert.deepEqual([b.deep.controls, b.deep.tried, b.deep.dead.length], [a.deep.controls, a.deep.tried, a.deep.dead.length]);
  assert.ok(!b.deep.notes.some((x) => /시간 상한/.test(x)) && secs < 120, `시간 상한 안: ${secs}s`);
});
