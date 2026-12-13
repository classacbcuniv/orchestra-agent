// 같은 문서에서 탭 · 단추로 일부만 바뀐 화면은 바뀐 자리만 재고, 새로 나타난 조작 요소만 눌러 보는지 확인한다.
// 해시 라우터 · 앱형 탭 화면(화면 대부분이 바뀜)은 지금처럼 전부 점검하는지도 본다. Chrome/Edge 가 없으면 브라우저 시험은 건너뛴다.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { findBrowser } from '../src/cdp.mjs';
import { PARTIAL_MIN_KEEP, PARTIAL_MIN_TEXT, buildReport, controlKey, partialChange, runGate } from '../src/gate.mjs';
import { tempDir } from './helpers.mjs';

const HAS_BROWSER = !!findBrowser();
const NO_BROWSER = !HAS_BROWSER && 'Chrome/Edge 가 없음';

/**
 * 긴 소개 페이지 한가운데에 탭 위젯이 있다. 두 번째 탭을 누르면 그 패널만 바뀌고, 그 패널에만 "자세히" 단추가 있다(첫 화면에서는 숨어 있어 누를 수 없다).
 * bad 면 "자세히"를 누를 때 예외가 난다. scrollBad 면 두 번째 탭이 열린 상태에서 그 패널 근처로 스크롤할 때만 예외가 난다.
 * sameName 이면 첫 패널에도 이름이 같은 "자세히" 단추(잘 됨)가 있고, 머리에 단추가 세 개 더 있다(누르기 전에 보이던 조작 요소의 80% 이상이 남게).
 */
function tabPage(dir, { bad = false, scrollBad = false, sameName = false } = {}) {
  mkdirSync(dir, { recursive: true });
  const words = ['처음', '둘째', '셋째', '넷째', '다섯째', '여섯째', '일곱째', '여덟째'];
  const section = (w) => `<section style="min-height:700px;padding:40px 60px"><h2>${w} 이야기</h2><p>${w} 구간은 이 제품이 하는 일을 길게 풀어 쓴 설명입니다. 화면 위에서 아래로 내려가며 차례로 읽도록 만든 문단이고, 탭과 상관없이 늘 그대로 보입니다.</p></section>`;
  writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>긴 소개</title>
<style>body{margin:0;font-family:sans-serif}button:focus-visible{outline:2px solid #2350e6;outline-offset:2px}</style></head><body>
<header style="padding:40px 60px"><h1>긴 소개 페이지</h1><button id="plus">더하기</button> <span id="n">0</span>${sameName ? ' <button class="minus">빼기</button> <button class="minus">두 배</button> <button class="minus">처음으로</button>' : ''}</header>
${words.slice(0, 4).map(section).join('\n')}
<section id="modes" style="padding:40px 60px"><div role="tablist" aria-label="방식"><button role="tab" aria-selected="true" aria-controls="pa">빠르게</button><button role="tab" aria-selected="false" aria-controls="pb">꼼꼼하게</button></div>
<div id="pa" role="tabpanel"><p>빠르게 방식은 한 번 만들고 자동 점검만 거칩니다.</p>${sameName ? '<button id="more-a">자세히</button><p id="out-a"></p>' : ''}</div>
<div id="pb" role="tabpanel" hidden><p>꼼꼼하게 방식은 검토를 한 번 더 받습니다.</p><button id="more">자세히</button><p id="out"></p></div></section>
${words.slice(4).map(section).join('\n')}
<script>
let n = 0; document.getElementById('plus').addEventListener('click', () => { n += 1; document.getElementById('n').textContent = n; });
const tabs = [...document.querySelectorAll('[role=tab]')];
tabs.forEach((b) => b.addEventListener('click', () => { tabs.forEach((t) => { const on = t === b; t.setAttribute('aria-selected', String(on)); document.getElementById(t.getAttribute('aria-controls')).hidden = !on; }); }));
document.getElementById('more').addEventListener('click', () => { ${bad ? 'brokenMore();' : "document.getElementById('out').textContent = '펼쳤습니다';"} });
${sameName ? "document.getElementById('more-a').addEventListener('click', () => { document.getElementById('out-a').textContent = '펼쳤습니다'; }); document.querySelectorAll('.minus').forEach((b) => b.addEventListener('click', () => { n -= 1; document.getElementById('n').textContent = n; }));" : ''}
${scrollBad ? "addEventListener('scroll', () => { if (!document.getElementById('pb').hidden && document.getElementById('pb').getBoundingClientRect().top < innerHeight) brokenPanelScroll(); });" : ''}
</script></body></html>`);
}

/** tabPage 와 같은 긴 페이지인데, 탭을 누르면 패널 하나의 내용을 새로 그려 넣는다. 두 상태 모두 같은 자리에 "자세히" 단추가 있고, 두 번째 상태의 단추만 예외를 낸다. */
function rerenderPage(dir) {
  mkdirSync(dir, { recursive: true });
  const words = ['처음', '둘째', '셋째', '넷째', '다섯째', '여섯째'];
  const section = (w) => `<section style="min-height:700px;padding:40px 60px"><h2>${w} 이야기</h2><p>${w} 구간은 이 제품이 하는 일을 길게 풀어 쓴 설명입니다. 화면 위에서 아래로 내려가며 차례로 읽도록 만든 문단이고, 탭과 상관없이 늘 그대로 보입니다.</p></section>`;
  writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>다시 그림</title></head><body>
<header style="padding:40px 60px"><h1>다시 그리는 패널</h1><button id="plus">더하기</button> <span id="n">0</span></header>
${words.slice(0, 3).map(section).join('\n')}
<section style="padding:40px 60px"><div role="tablist" aria-label="방식"><button role="tab" aria-selected="true" data-m="a">빠르게</button><button role="tab" aria-selected="false" data-m="b">꼼꼼하게</button></div><div id="pv" role="tabpanel"></div></section>
${words.slice(3).map(section).join('\n')}
<script>
let n = 0; document.getElementById('plus').addEventListener('click', () => { n += 1; document.getElementById('n').textContent = n; });
const render = (m) => { const pv = document.getElementById('pv'); pv.innerHTML = '<p>' + (m === 'a' ? '빠르게 방식은 한 번 만들고 자동 점검만 거칩니다.' : '꼼꼼하게 방식은 검토를 한 번 더 받습니다.') + '</p><button>자세히</button><p class="out"></p>';
  pv.querySelector('button').addEventListener('click', () => { if (m === 'b') brokenRerendered(); pv.querySelector('.out').textContent = '펼쳤습니다'; }); };
document.querySelectorAll('[role=tab]').forEach((b) => b.addEventListener('click', () => { document.querySelectorAll('[role=tab]').forEach((t) => t.setAttribute('aria-selected', String(t === b))); render(b.dataset.m); }));
render('a');
</script></body></html>`);
}

/** 앱형 탭 화면: 왼쪽 메뉴의 탭을 누르면 본문 전체가 다른 화면으로 바뀐다(화면마다 단추가 다르다). */
function appPage(dir) {
  mkdirSync(dir, { recursive: true });
  const tabs = [['대시보드', ['새로고침', '내보내기']], ['예약', ['예약 추가', '예약 취소', '달력 보기']], ['설정', ['저장', '초기화']]];
  const body = (name, btns) => `<h1>${name} 화면</h1>${Array.from({ length: 6 }, (_, i) => `<p>${name} 화면의 ${['첫', '두', '세', '네', '다섯', '여섯'][i]}째 설명 문단입니다. 이 화면에서만 보이는 내용을 길게 적어 둡니다. 메뉴를 누르면 본문 전체가 이 화면의 내용으로 바뀌고, 왼쪽 메뉴만 그대로 남습니다.</p>`).join('')}<div>${btns.map((b) => `<button class="act">${b}</button>`).join(' ')}</div><p class="log"></p>`;
  writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>앱</title>
<style>body{margin:0;display:flex;font-family:sans-serif}aside{width:200px;padding:20px}main{flex:1;padding:20px}</style></head><body>
<aside role="tablist" aria-label="메뉴">${tabs.map(([name], i) => `<button role="tab" aria-selected="${i === 0}" data-v="${i}">${name}</button>`).join('')}</aside>
<main>${tabs.map(([name, btns], i) => `<section data-v="${i}" ${i ? 'hidden' : ''}>${body(name, btns)}</section>`).join('')}</main>
<script>
document.querySelectorAll('[role=tab]').forEach((b) => b.addEventListener('click', () => { document.querySelectorAll('main section').forEach((s) => { s.hidden = s.dataset.v !== b.dataset.v; }); }));
document.querySelectorAll('.act').forEach((b) => b.addEventListener('click', () => { b.closest('section').querySelector('.log').textContent = b.textContent + ' 누름'; }));
</script></body></html>`);
}

const state = (blocks, controls, extra = {}) => ({ path: '/index.html', search: '', hash: '', blocks, controls, ...extra });
const blk = (k, n, y = 0) => ({ k, n, y0: y, y1: y + 20 });

test('partialChange: 주소가 그대로이고 보이는 글 · 조작 요소가 대부분 그대로면 일부만 바뀐 상태다. 해시 · 경로가 바뀌거나 대부분이 바뀌거나 작은 화면이면 전부 점검한다', () => {
  assert.equal(PARTIAL_MIN_KEEP, 0.8); assert.equal(PARTIAL_MIN_TEXT, 400);
  const page = Array.from({ length: 20 }, (_, i) => blk(`P|문단 ${String.fromCharCode(65 + i)} 설명`, 100, i * 100));
  const before = state([...page, blk('P|빠르게 설명', 50, 900)], ['button|더하기', 'button|빠르게', 'button|꼼꼼하게']);
  const after = state([...page, blk('P|꼼꼼하게 설명', 60, 900), blk('BUTTON|자세히', 3, 940)], ['button|더하기', 'button|빠르게', 'button|꼼꼼하게', 'button|자세히']);
  const p = partialChange(before, after);
  assert.equal(p.partial, true, p.why);
  assert.ok(p.text >= 0.9, String(p.text)); assert.equal(p.controls, 1, '누르기 전에 보이던 조작 요소가 모두 남았다(새로 나타난 것은 비율에 넣지 않는다)');
  assert.equal(p.fresh, 1); assert.deepEqual(p.range, [900, 960]);
  assert.match(p.why, /^주소 그대로 · 보이는 글 9\d% · 조작 요소 100% 그대로\(기준 80% 이상\)$/);
  // 숫자만 바뀐 글(카운터 등)은 같은 덩어리로 본다
  assert.equal(partialChange(state([...page, blk('SPAN|남은 3개', 5)], ['a|x']), state([...page, blk('SPAN|남은 4개', 5)], ['a|x'])).text, 1);
  // 해시 라우터 · 다른 경로
  const hash = partialChange(before, { ...after, hash: '#/list' });
  assert.equal(hash.partial, false); assert.match(hash.why, /해시/);
  assert.equal(partialChange(before, { ...after, path: '/b.html' }).partial, false);
  // 화면 대부분이 바뀐 앱형 탭
  const app = partialChange(state(page.slice(0, 5).concat(Array.from({ length: 10 }, (_, i) => blk(`P|대시보드 ${'가나다라마바사아자차'[i]}`, 80))), ['button|대시보드', 'button|예약', 'button|새로고침']),
    state(page.slice(0, 5).concat(Array.from({ length: 10 }, (_, i) => blk(`P|예약 ${'가나다라마바사아자차'[i]}`, 80))), ['button|대시보드', 'button|예약', 'button|예약 추가', 'button|예약 취소']));
  assert.equal(app.partial, false); assert.match(app.why, /화면 대부분이 바뀜/);
  // 글은 그대로여도 조작 요소가 많이 바뀌면 전부 점검
  const swapped = partialChange(state(page, ['button|가', 'button|나', 'button|다', 'button|라', 'button|마']), state(page, ['button|가', 'button|바', 'button|사', 'button|아', 'button|자']));
  assert.equal(swapped.partial, false); assert.equal(swapped.controls, 0.2);
  // 문서 안 자리를 알면 이름이 같아도 다른 패널의 단추는 다른 요소다(새로 나타난 것으로 센다)
  const at = (p, k) => ({ p, k });
  const keep = [at('header:1>button:1', 'button|더하기'), at('header:1>button:2', 'button|빼기'), at('div:1>button:1', 'button|빠르게'), at('div:1>button:2', 'button|꼼꼼하게'), at('header:1>button:3', 'button|맨 위로')];
  const moved = partialChange(state(page, [...keep, at('div:2>button:1', 'button|자세히')]), state(page, [...keep, at('div:3>button:1', 'button|자세히')]));
  assert.equal(moved.partial, true, moved.why); assert.equal(moved.fresh, 1); assert.equal(moved.controls, 0.833);
  assert.equal(controlKey(at('div:3>button:1', 'button|남은 3개')), 'div:3>button:1 button|남은 #개', '자리의 차례 번호는 그대로, 이름의 숫자만 무시');
  // 작은 화면은 비율이 높아도 전부 점검
  const small = partialChange(state([blk('P|짧은 글', 30)], ['button|하나']), state([blk('P|짧은 글', 30)], ['button|하나']));
  assert.equal(small.partial, false); assert.match(small.why, /적음/);
});

test('buildReport: 일부만 바뀐 화면은 "첫 화면에서 이미 점검해 되풀이하지 않음"으로 적고(0개로 적지 않는다), 판정의 수는 그대로 센다', () => {
  const layout = { scrollWidth: 1440, clientWidth: 1440, scrollHeight: 9000, overflow: [], overflowCount: 0, brokenText: [], clippedText: [], images: [], runningAnimations: 0 };
  const first = { label: '첫 화면', measure: { layout, focus: { reached: 5, capped: false, noIndicator: [], clipped: [], sample: [] }, errors: [], failedRequests: [], pageHeight: 9000 },
    deep: { controls: 4, tried: 3, clickErrors: [], dead: [], dialogs: [], forms: [], notes: [] }, scroll: { height: 9000, steps: 12, end: 8100, errors: [] } };
  const tab = { label: '꼼꼼하게', partial: { partial: true, why: '주소 그대로 · 보이는 글 97% · 조작 요소 75% 그대로(기준 80% 이상)', text: 0.97, controls: 0.75, range: [3000, 3100], fresh: 1 },
    measure: { layout, errors: [], failedRequests: [], pageHeight: 9000 },
    deep: { controls: 5, tried: 1, partial: true, skipped: 4, fresh: 1, clickErrors: [{ label: '자세히', errors: ['예외: ReferenceError: brokenMore is not defined'] }], dead: [], dialogs: [], forms: [], notes: [] },
    scroll: { height: 9000, steps: 2, end: 2600, errors: ['예외: x'], region: [3000, 3100] } };
  const r = buildReport({ views: [first, tab], browserName: 'B', entryRel: 'index.html' });
  assert.equal(r.exceptions, 2, '새로 나타난 요소의 예외와 바뀐 자리 스크롤의 예외를 센다');
  assert.match(r.reportMd, /- \*\*꼼꼼하게\*\*: 조작 요소 5개 중 첫 화면에도 있던 4개는 첫 화면에서 이미 점검해 되풀이하지 않음 · 새로 나타난 1개 중 1개를 누름 · 예외 1개/);
  assert.match(r.reportMd, /일부만 바뀐 상태\(주소 그대로 · 보이는 글 97%.*문서 전체 스크롤 · Tab 초점 순회 · 전수 클릭은 첫 화면에서 이미 점검해 되풀이하지 않음/);
  assert.match(r.reportMd, /스크롤: 바뀐 자리\(문서 3,000~3,100px\)를 2단계로 내려 봄 · 예외 1건/);
  assert.match(r.reportMd, /키보드 초점: 새로 나타난 조작 요소가 없어 첫 화면의 Tab 순회로 갈음함/);
  assert.match(r.reportMd, /- \*\*첫 화면\*\*: 조작 요소 4개 중 3개를 누름/, '첫 화면 줄은 그대로');
});

test('웹 게이트: 긴 문서의 탭 패널만 바뀐 화면은 바뀐 자리만 재고 새로 나타난 단추만 누른다. 첫 화면 점검은 그대로다', { skip: NO_BROWSER }, async (t) => {
  const { dir, base } = tempDir(t, '탭 패널'); tabPage(dir);
  const logs = [];
  const r = await runGate({ root: dir, outDir: path.join(base, 'out'), onLog: (text) => logs.push(text) });
  assert.equal(r.verdict, 'pass', r.reportMd);
  assert.deepEqual(r.views, ['첫 화면', '꼼꼼하게']);
  const [a, b] = JSON.parse(readFileSync(path.join(base, 'out', 'gate.json'), 'utf8')).views;
  // 첫 화면: 지금처럼 전부
  assert.ok(!a.partial && !a.deep.partial && a.deep.tried === 1 && a.measure.focus.reached >= 3 && !a.measure.focus.scope, JSON.stringify(a.deep));
  assert.ok(a.scroll.steps >= 2 && !a.scroll.region && a.scroll.end >= a.scroll.height - 904, JSON.stringify(a.scroll));
  // 탭을 누른 화면: 바뀐 자리만
  assert.equal(b.partial.partial, true, b.partial.why);
  assert.ok(b.partial.text >= 0.8 && b.partial.controls >= 0.8 && b.partial.fresh === 1, JSON.stringify(b.partial));
  assert.deepEqual([b.deep.partial, b.deep.controls, b.deep.skipped, b.deep.fresh, b.deep.tried], [true, 4, 3, 1, 1]);
  assert.equal(b.measure.focus.scope, 'region'); assert.ok(b.measure.focus.reached >= 1 && b.measure.focus.noIndicator.length === 0, JSON.stringify(b.measure.focus));
  assert.ok(b.measure.layout && b.measure.layout.clientWidth === 1440, '넘침 · 잘림은 잰다');
  assert.ok(b.scroll.region && b.scroll.steps >= 1 && b.scroll.steps <= 6, JSON.stringify(b.scroll));
  assert.ok(b.shot, '갈무리는 한다');
  assert.ok(logs.some((text) => /일부만 바뀐 화면 1개\(꼼꼼하게: 주소 그대로/.test(text)), logs.join('\n'));
  assert.match(r.reportMd, /- \*\*꼼꼼하게\*\*: 조작 요소 4개 중 첫 화면에도 있던 3개는 첫 화면에서 이미 점검해 되풀이하지 않음 · 새로 나타난 1개 중 1개를 누름/);
});

test('웹 게이트: 일부만 바뀐 화면이어도 새로 나타난 단추의 예외와 그 자리를 스크롤할 때 나는 예외는 잡는다', { skip: NO_BROWSER }, async (t) => {
  const click = tempDir(t, '새 단추 예외'); tabPage(click.dir, { bad: true });
  const r1 = await runGate({ root: click.dir, outDir: path.join(click.base, 'out') });
  assert.equal(r1.verdict, 'fail'); assert.equal(r1.exceptions, 1, r1.reportMd);
  assert.match(r1.reportMd, /\[예외\] "자세히" 누름 → 예외: ReferenceError: brokenMore is not defined/);
  const scroll = tempDir(t, '바뀐 자리 스크롤 예외'); tabPage(scroll.dir, { scrollBad: true });
  const r2 = await runGate({ root: scroll.dir, outDir: path.join(scroll.base, 'out') });
  assert.equal(r2.verdict, 'fail', r2.reportMd);
  assert.match(r2.reportMd, /바뀐 자리\(문서 [\d,]+~[\d,]+px\)를 \d단계로 내려 봄 · 예외 1건/);
  assert.match(r2.reportMd, /brokenPanelScroll is not defined/);
  // 첫 패널에도 같은 이름의 단추가 있어도, 다른 패널의 단추는 새로 나타난 요소로 보고 눌러 본다
  const same = tempDir(t, '같은 이름 단추'); tabPage(same.dir, { bad: true, sameName: true });
  const r3 = await runGate({ root: same.dir, outDir: path.join(same.base, 'out') });
  const v3 = JSON.parse(readFileSync(path.join(same.base, 'out', 'gate.json'), 'utf8')).views;
  assert.equal(v3[1].partial.partial, true, v3[1].partial.why);
  assert.deepEqual([v3[1].deep.fresh, v3[1].deep.tried], [1, 1]);
  assert.equal(r3.exceptions, 1, r3.reportMd);
  assert.match(r3.reportMd, /- \*\*꼼꼼하게\*\*: .*새로 나타난 1개 중 1개를 누름 · 예외 1개/);
  // 패널 내용을 새로 그려 넣어 같은 자리 · 같은 이름의 단추가 다시 생겨도, 누르기 전의 그 요소가 아니므로 눌러 본다
  const redraw = tempDir(t, '다시 그린 패널'); rerenderPage(redraw.dir);
  const r4 = await runGate({ root: redraw.dir, outDir: path.join(redraw.base, 'out') });
  const v4 = JSON.parse(readFileSync(path.join(redraw.base, 'out', 'gate.json'), 'utf8')).views;
  assert.deepEqual(r4.views, ['첫 화면', '꼼꼼하게']);
  assert.equal(v4[1].partial.partial, true, v4[1].partial.why);
  assert.deepEqual([v4[1].deep.fresh, v4[1].deep.tried], [1, 1]);
  assert.equal(r4.exceptions, 1, r4.reportMd);
  assert.match(r4.reportMd, /\[예외\] "자세히" 누름 → 예외: ReferenceError: brokenRerendered is not defined/);
});

test('웹 게이트: 화면 대부분이 바뀌는 앱형 탭 화면은 지금처럼 화면마다 전부 점검한다', { skip: NO_BROWSER }, async (t) => {
  const { dir, base } = tempDir(t, '앱형 탭'); appPage(dir);
  const r = await runGate({ root: dir, outDir: path.join(base, 'out') });
  assert.equal(r.verdict, 'pass', r.reportMd);
  assert.deepEqual(r.views, ['첫 화면', '예약', '설정']);
  const views = JSON.parse(readFileSync(path.join(base, 'out', 'gate.json'), 'utf8')).views;
  for (const v of views.slice(1)) {
    assert.equal(v.partial.partial, false); assert.match(v.partial.why, /화면 대부분이 바뀜/);
    assert.ok(!v.deep.partial && v.deep.skipped === undefined && !v.measure.focus.scope && v.measure.focus.reached >= 3, JSON.stringify(v));
  }
  assert.deepEqual(views.map((v) => v.deep.tried), [2, 3, 2], '화면마다 제 단추를 전부 눌러 본다');
  assert.match(r.reportMd, /첫 화면과 다른 화면으로 보고 전부 점검함\(화면 대부분이 바뀜/);
  assert.doesNotMatch(r.reportMd, /되풀이하지 않음/);
});

test('웹 게이트: 해시 라우터 화면은 지금처럼 전부 점검한다(해시가 바뀌면 일부만 바뀐 상태로 보지 않는다)', { skip: NO_BROWSER }, async (t) => {
  const { dir, base } = tempDir(t, '해시 라우터');
  mkdirSync(dir, { recursive: true });
  const filler = Array.from({ length: 8 }, (_, i) => `<p>머리말 ${'가나다라마바사아'[i]} 문단은 화면이 바뀌어도 그대로 남는 긴 설명입니다. 해시 라우터 화면이 대부분 그대로여도 주소가 바뀌면 전부 점검해야 합니다.</p>`).join('');
  writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>라우터</title></head><body><nav><a href="#/events">행사</a><a href="#/people">사람</a></nav>${filler}<main id="view"></main>
<script>const show = () => { const h = location.hash || '#/home'; document.getElementById('view').innerHTML = '<h1>' + h.slice(2) + ' 화면</h1><button>' + h.slice(2) + ' 새로고침</button>'; }; addEventListener('hashchange', show); show();</script></body></html>`);
  const r = await runGate({ root: dir, outDir: path.join(base, 'out') });
  assert.equal(r.verdict, 'pass', r.reportMd);
  assert.deepEqual(r.views, ['첫 화면', '행사', '사람']);
  const views = JSON.parse(readFileSync(path.join(base, 'out', 'gate.json'), 'utf8')).views;
  for (const v of views.slice(1)) {
    assert.equal(v.partial.partial, false); assert.match(v.partial.why, /해시/);
    assert.ok(!v.deep.partial && v.deep.tried >= 1 && !v.measure.focus.scope, JSON.stringify(v.deep));
  }
});

test('라이브 게이트(숨은 창으로 같은 경로): 일부만 바뀐 화면을 숨은 창 점검과 같은 규칙으로 보고, 첫 화면은 끝까지 스크롤한다', { skip: NO_BROWSER }, async (t) => {
  const { dir, base } = tempDir(t, '라이브 탭 패널'); tabPage(dir, { bad: true });
  const hidden = await runGate({ root: dir, outDir: path.join(base, 'out-hidden') });
  const shown = await runGate({ root: dir, outDir: path.join(base, 'out-live'), live: true, liveHidden: true });
  assert.equal(shown.live, true);
  assert.deepEqual([shown.verdict, shown.exceptions, shown.dead, shown.views], [hidden.verdict, hidden.exceptions, hidden.dead, hidden.views]);
  const a = JSON.parse(readFileSync(path.join(base, 'out-hidden', 'gate.json'), 'utf8')).views; const b = JSON.parse(readFileSync(path.join(base, 'out-live', 'gate.json'), 'utf8')).views;
  assert.deepEqual(b.map((v) => [v.deep.controls, v.deep.tried, v.deep.skipped, !!v.partial?.partial]), a.map((v) => [v.deep.controls, v.deep.tried, v.deep.skipped, !!v.partial?.partial]));
  assert.equal(b[0].shown, true, '첫 화면은 보이는 창(의 경로)에서 본다');
  assert.ok(!b[0].scroll.region && b[0].scroll.end >= b[0].scroll.height - 904, `첫 화면은 끝까지 스크롤: ${JSON.stringify(b[0].scroll)}`);
  assert.ok(b[1].scroll.region, '탭 화면은 바뀐 자리만');
});
