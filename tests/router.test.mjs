// 0토큰 경로 라우터: 모델을 부르지 않고 작업 폴더의 사실만으로 초안 모델과 모드를 권한다
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { DEFAULT_EFFORTS, DEFAULT_MODELS, DESIGN_MIN, JOB_CAP_FLOOR, changedLines, isScreenFile, estimateCredits, estimateRest, imageSize, jobCapFor, recommendRoute, routeRequest, scanWorkspace, sizeOf, sizeUp, DRAFT_SIZE, measureDraftSize, routeByDraftSize, snapshotCodeLines } from '../src/router.mjs';
import { loadPricing } from '../src/usage.mjs';
import { tempDir } from './helpers.mjs';

const pricing = loadPricing(new URL('../pricing.json', import.meta.url));
const facts = (over = {}) => ({ codeFiles: 0, codeBytes: 0, totalFiles: 0, designImages: [], testFiles: 0, hasIndexHtml: false, truncated: false, ...over });
const words = (n) => '가'.repeat(n);
// 머리만 맞는 PNG(가로 · 세로만 읽힌다)
const png = (width, height) => { const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20); return Buffer.concat([b, deflateSync(Buffer.alloc(8))]); };

function fill(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

test('기본값이 최종 구조다: 초안 Sonnet 5.5 medium · 시안 초안 hydrogen high · 검토 Opus 5.5 high · 수정 Sonnet 5.5 medium', () => {
  assert.deepEqual(DEFAULT_MODELS, { draft: 'claude-sonnet-5-5', designDraft: 'gemini-4-hydrogen', review: 'claude-opus-5-5', fix: 'claude-sonnet-5-5' });
  assert.deepEqual(DEFAULT_EFFORTS, { draft: 'medium', designDraft: 'high', review: 'high', fix: 'medium' });
});

test('기존 코드 없음 + 시안 이미지 있음 → 시안 초안 모델, 모드는 자동(초안 뒤에 정함)', () => {
  const r = recommendRoute('학교 공용장비 예약 웹앱 하나 만들어줘. 첨부한 사진이 첫 화면이야.', facts({ designImages: ['design/시안.png'] }));
  assert.equal(r.draft, 'design');
  assert.equal(r.mode, 'auto');
  assert.ok(r.reasons.some((x) => x.includes('design/시안.png')));
  assert.ok(r.reasons.some((x) => x.includes('1,500줄') && x.includes('8개')), '모드를 정하는 기준을 알려 준다');
  assert.equal(r.signals.designImage, true);
});

test('시안이 없으면 빈 폴더여도 기본 초안 모델', () => {
  const r = recommendRoute('할 일 관리 대시보드 만들어줘', facts());
  assert.equal(r.draft, 'standard');
  assert.equal(r.mode, 'auto');
});

test('시안이 있어도 기존 코드가 있으면 기본 초안 모델', () => {
  const r = recommendRoute('시안대로 화면을 다듬어줘', facts({ codeFiles: 6, designImages: ['design/시안.png'] }));
  assert.equal(r.draft, 'standard');
  assert.ok(r.reasons.some((x) => x.includes('기존 코드 파일이 6개')));
});

test('요청문의 낱말(DB·보안·금지·오타)은 추천을 바꾸지 않는다', () => {
  const base = recommendRoute('알림 기능 추가해줘', facts({ codeFiles: 80 }));
  for (const text of ['주문 테이블 스키마를 바꾸고 마이그레이션을 추가해줘. 기존 데이터는 절대 지우면 안 되고 반드시 트랜잭션으로 묶어야 해.', '로그인 인증을 붙이고 사용자 테이블에 권한 컬럼을 추가해줘', '헤더 문구 오타 고쳐줘']) {
    const r = recommendRoute(text, facts({ codeFiles: 80 }));
    assert.equal(r.mode, base.mode);
    assert.equal(r.draft, base.draft);
  }
  assert.equal(base.mode, 'auto');
  assert.equal(base.draft, 'standard');
});

test('sizeUp: 일의 종류는 폴더 사실로, 크기 단계는 요청 길이로만 정한다(요청문의 낱말은 보지 않는다)', () => {
  assert.equal(sizeUp('문구 고쳐줘', facts({ codeFiles: 6, codeBytes: 30_000 })).kind, 'edit');
  assert.equal(sizeUp('화면 만들어줘', facts()).kind, 'new');
  assert.equal(sizeUp('화면 만들어줘', facts({ designImages: ['design/a.png'] })).kind, 'design');
  assert.equal(sizeUp('시안대로 고쳐줘', facts({ codeFiles: 1, codeBytes: 100, designImages: ['design/a.png'] })).kind, 'edit', '코드가 있으면 시안이 있어도 고치기');
  assert.deepEqual([words(299), words(300), words(2499), words(2500)].map((r) => sizeUp(r, facts()).tier), [0, 1, 1, 2]);
  assert.deepEqual(sizeUp('쇼핑몰 웹앱 DB 보안 금지 전부', facts()), sizeUp('가나다 마바 사아 자차 카타 파하', facts()), '같은 길이면 낱말이 달라도 같다');
  // 읽을 코드가 많을수록 [적게, 보통, 많이]의 읽는 양이 늘고, 상한에서 멈춘다
  const small = sizeUp('고쳐줘', facts({ codeFiles: 2, codeBytes: 8_000 })); const big = sizeUp('고쳐줘', facts({ codeFiles: 300, codeBytes: 4_000_000 }));
  assert.deepEqual(small.read, [3600, 3600, 3600]);
  assert.deepEqual(big.read, [4_000, 60_000, 120_000], '아주 큰 저장소는 상한에서 멈춘다');
  assert.deepEqual(sizeUp('고쳐줘', facts({ codeFiles: 9, codeBytes: 130_000 })).read, [4_000, 11_850, 44_250], '큰 코드는 일부만 읽는다(실측: 5.9만 토큰 가운데 약 1.2만)');
  assert.equal(sizeUp('고쳐줘', facts({ codeFiles: 2, codeBytes: undefined })).codeTokens > 0, true, '바이트를 모르면 파일 수로 어림한다');
});

// 팩트챗에서 실제로 돌린 작업(2026-12-10). 예상 범위가 이 값들을 품어야 하고, '보통'은 실제의 절반~2배 안이어야 한다.
// 아래쪽 끝은 조금 느슨하게 본다: 앞 작업이 캐시에 남긴 지침 · 도구 정의를 읽으면 더 싸게 끝난다(할 일 페이지 17).
const MEASURED = [
  { name: '할 일 페이지: 새로 만들기 · 요청 55자', request: words(55), facts: facts(), draft: 17.0, loose: true },
  { name: '단어 세기: 새로 만들기 · 요청 130자', request: words(130), facts: facts(), draft: 31.3 },
  { name: '독서 모임 웹앱: 새로 만들기 · 화면 4개 · 요청 78자', request: words(78), facts: facts(), draft: 86.7 },
  { name: '독서 모임 웹앱(검토 포함): 초안 84 · 검토 64 · 수정 33', request: words(78), facts: facts(), draft: 83.6, review: 64.0, total: 180.5 },
  { name: '회비 정리: 새로 만들기 · 요청 317자', request: words(317), facts: facts(), draft: 78.7 },
  { name: '출석 정리: 새로 만들기 · 요청 404자', request: words(404), facts: facts(), draft: 106.5 },
  { name: '출석 정리 기능 추가: 코드 8KB 고치기', request: words(110), facts: facts({ codeFiles: 2, codeBytes: 8034 }), draft: 55.2 },
  { name: '주차장 화면 추가: 코드 130KB 고치기', request: words(77), facts: facts({ codeFiles: 9, codeBytes: 133_242, hasIndexHtml: true, designImages: ['design/a.png'] }), draft: 73.4 },
  { name: '실시간 현황: 시안 한 장 · 화면 1개', request: words(170), facts: facts({ designImages: ['design/a.png'] }), draft: 472.9, review: 305.9 },
  { name: '주차장 관제: 시안 한 장 · 화면 4개', request: words(200), facts: facts({ designImages: ['design/a.png'] }), draft: 598.2, review: 285.9, total: 884.1 },
];
test('예상 크레딧: 실제로 돌린 작업의 초안 · 검토 값이 예상 범위 안에 들고, 보통 값은 실제의 절반~2배 안이다', () => {
  for (const m of MEASURED) {
    const route = recommendRoute(m.request, m.facts);
    const e = estimateCredits({ work: route.work, pricing });
    const [low, typical, high] = e.parts[route.draft];
    assert.ok(low <= m.draft * 1.25 && m.draft <= high, `${m.name}: 초안 ${m.draft} 이 ${low}~${high} 안`);
    if (!m.loose) assert.ok(typical >= m.draft / 2 && typical <= m.draft * 2, `${m.name}: 보통 ${typical} 이 실제 ${m.draft} 의 절반~2배`);
    assert.ok(e.auto.high[route.draft] <= Math.max(800, m.draft * 6), `${m.name}: 범위의 위쪽 ${e.auto.high[route.draft]} 이 실제의 6배(작은 작업은 800: 화면 작업이라 검토 · 수정이 붙는 경우까지)를 넘지 않는다`);
    if (m.review) assert.ok(e.parts.review[0] <= m.review && m.review <= e.parts.review[2], `${m.name}: 검토 ${m.review} 이 ${e.parts.review[0]}~${e.parts.review[2]} 안`);
    if (m.total) assert.ok(e.auto.low[route.draft] <= m.total && m.total <= e.auto.high[route.draft], `${m.name}: 합계 ${m.total} 이 자동 범위 안`);
  }
  // 작은 CLI 를 Draft 모드로 돌렸을 때(출석 정리): 초안 106.5 · 검토 62.5 · 수정 30.3
  const cli = estimateCredits({ work: sizeUp(words(200), facts()), pricing });
  assert.ok(cli.parts.standard[0] <= 106.5 && 106.5 <= cli.parts.standard[2]);
  assert.ok(cli.parts.review[0] <= 62.5 && 62.5 <= cli.parts.review[2]);
  assert.ok(cli.parts.fix[0] <= 30.3 && 30.3 <= cli.parts.fix[2]);
});

test('규모 S · M · L: 보통 예상 크레딧으로 이름을 붙인다(짧은 요청의 새 작업 S, 화면이 있는 코드 고치기 · 긴 요청 M, 시안 화면 L)', (t) => {
  assert.deepEqual([0, 99, 100, 399, 400, 5000].map(sizeOf), ['S', 'S', 'M', 'M', 'L', 'L']);
  const { dir } = tempDir(t);
  assert.equal(routeRequest({ request: '단어 세는 도구 만들어줘', root: dir, pricing }).size, 'S');
  fill(dir, { 'app.js': 'x'.repeat(130_000), 'index.html': '<html></html>' });
  const edit = routeRequest({ request: '통계 화면 추가해줘', root: dir, pricing });
  assert.deepEqual([edit.kind, edit.size, edit.facts.codeBytes], ['edit', 'M', 130_013], '화면이 있는 코드는 자동 모드도 검토까지 센다');
  assert.match(edit.reasons.at(-1), /규모는 M\(보통\)로 어림했습니다: 기존 코드 고치기 · 기존 코드 약 127KB · 요청 10자\./);
  const [auto, solo] = edit.routes;
  assert.ok(auto.estimatesTypical.standard > solo.estimatesTypical.standard + 100, '검토 값이 더해진다');
  const { dir: cli } = tempDir(t); fill(cli, { 'tool.mjs': 'x'.repeat(8000) });
  assert.equal(routeRequest({ request: '옵션 하나 추가해줘', root: cli, pricing }).size, 'S', '화면이 없는 작은 코드 고치기');
  assert.equal(routeRequest({ request: words(400), root: tempDir(t).dir, pricing }).size, 'M');
  const { dir: other } = tempDir(t);
  fill(other, { 'design/시안.png': 'png' });
  const design = routeRequest({ request: '시안대로 만들어줘', root: other, pricing });
  assert.deepEqual([design.kind, design.size], ['design', 'L']);
});

test('scanWorkspace: 코드·시안·시험을 세고, 잠긴·숨은 폴더는 코드로 치지 않는다 (한글·공백 경로)', (t) => {
  const { dir } = tempDir(t, '내 프로젝트 폴더');
  fill(dir, { 'index.html': '<html></html>', 'js/app.js': 'x', 'design/실시간 현황 시안.png': 'png', 'tests/a.test.mjs': 'x', 'node_modules/pkg/index.js': 'x', '.orchestra/runs/x.json': '{}', 'README.md': '#' });
  const found = scanWorkspace(dir);
  assert.equal(found.codeFiles, 2);
  assert.equal(found.testFiles, 1);
  assert.equal(found.hasIndexHtml, true);
  assert.deepEqual(found.designImages, ['design/실시간 현황 시안.png']);
});

test('routeRequest: 두 모드와 두 초안 모델, 조합별 예상 크레딧을 돌려주고 추천은 하나씩만 표시한다', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'design/시안.png': 'png' });
  const out = routeRequest({ request: '시안대로 관제 웹앱 만들어줘', root: dir, pricing });
  assert.equal(out.recommended, 'auto', '모드는 초안 뒤에 스크립트가 정한다');
  assert.equal(out.draft, 'design');
  assert.deepEqual(out.routes.map((r) => r.id), ['auto', 'solo', 'review']);
  assert.deepEqual(out.routes.filter((r) => r.recommended).map((r) => r.id), ['auto']);
  assert.deepEqual(out.drafts.map((d) => [d.id, d.model, d.effort, d.recommended]), [['standard', 'claude-sonnet-5-5', 'medium', false], ['design', 'gemini-4-hydrogen', 'high', true]]);
  for (const route of out.routes) {
    for (const d of ['standard', 'design']) assert.ok(route.estimates[d] > 0 && route.estimates[d] <= route.estimatesTypical[d] && route.estimatesTypical[d] <= route.estimatesMax[d], `${route.id} ${d}: 적게 ≤ 보통 ≤ 많이`);
    assert.equal(route.estimate, route.estimatesTypical.design, '추천된 초안 모델 기준의 보통 값');
    assert.ok(route.note);
  }
  const [auto, solo, review] = out.routes;
  assert.ok(solo.estimates.design < review.estimates.design && solo.estimatesTypical.standard < review.estimatesTypical.standard, 'Fast 모드가 Draft 모드보다 싸다');
  assert.deepEqual(auto.estimatesTypical, review.estimatesTypical, '시안 화면은 초안이 기준(1,500줄)을 넘을 것으로 보아 자동도 검토까지 센다');
  // 작은 새 작업은 자동이 Fast 로 끝날 것으로 본다
  const { dir: empty } = tempDir(t);
  const small = routeRequest({ request: '단어 세는 도구 만들어줘', root: empty, pricing }).routes;
  assert.deepEqual(small[0].estimatesTypical, small[1].estimatesTypical);
  assert.ok(small[0].estimatesTypical.standard < small[2].estimatesTypical.standard);
});

test('routeRequest: 코드가 있는 폴더는 시안이 있어도 기본 초안 모델을 권한다', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'design/시안.png': 'png', 'index.html': '<html></html>', 'js/app.js': 'x' });
  const out = routeRequest({ request: '예약 취소 단추를 추가해줘', root: dir, pricing });
  assert.equal(out.draft, 'standard');
  assert.equal(out.recommended, 'auto');
});

test('estimateCredits: 모델 단가가 바뀌면 예상도 바뀌고, 읽을 코드가 많으면 고치기 예상이 커진다', () => {
  const work = sizeUp(words(500), facts());
  const normal = estimateCredits({ work, pricing });
  const cheap = estimateCredits({ work, models: { draft: 'claude-haiku-5-5', designDraft: 'claude-haiku-5-5', review: 'claude-haiku-5-5', fix: 'claude-haiku-5-5' }, pricing });
  assert.ok(cheap.review.typical.standard < normal.review.typical.standard / 5);
  assert.ok(Math.abs(normal.review.high.standard - (normal.parts.standard[2] + normal.parts.review[2] + normal.parts.fix[2])) <= 20, 'Draft 모드의 위쪽 = 초안 + 검토 + 수정');
  assert.ok(Math.abs(normal.review.typical.standard - (normal.parts.standard[1] + normal.parts.review[1])) <= 20, 'Draft 모드의 보통 = 초안 + 검토(승인)');
  const small = estimateCredits({ work: sizeUp('고쳐줘', facts({ codeFiles: 2, codeBytes: 8_000 })), pricing });
  const big = estimateCredits({ work: sizeUp('고쳐줘', facts({ codeFiles: 9, codeBytes: 133_000 })), pricing });
  assert.ok(big.solo.typical.standard > small.solo.typical.standard * 1.2 && big.solo.high.standard > small.solo.high.standard * 1.5, `큰 코드 ${big.solo.typical.standard} · 작은 코드 ${small.solo.typical.standard}`);
});

test('estimateRest: 초안이 실제로 쓴 코드로 남은 검토 · 수정 비용을 다시 잰다(실측: 시안 화면 3,462줄 검토 306 · 웹앱 216줄 검토 64 수정 33 · 작은 CLI 검토 63 수정 30)', () => {
  const webapp = estimateRest({ lines: 216, files: 4, bytes: 11_700 }, { pricing });
  assert.ok(webapp.review[0] <= 64 * 1.1 && 64 <= webapp.review[2] && webapp.review[1] <= 64 * 2, JSON.stringify(webapp.review));
  assert.ok(webapp.fix[0] <= 32.8 && 32.8 <= webapp.fix[2], JSON.stringify(webapp.fix));
  const screen = estimateRest({ lines: 3462, files: 4, bytes: 106_384 }, { pricing, designs: true });
  assert.ok(screen.review[0] <= 305.9 && 305.9 <= screen.review[2] && Math.abs(screen.review[1] - 305.9) < 40, JSON.stringify(screen.review));
  const cli = estimateRest({ lines: 250, files: 3, bytes: 11_000 }, { pricing });
  assert.ok(cli.review[0] <= 62.5 * 1.15 && 62.5 <= cli.review[2] && cli.fix[0] <= 30.3 && 30.3 <= cli.fix[2], JSON.stringify(cli));
  assert.ok(estimateRest({ lines: 40_000, files: 60, bytes: 2_000_000 }, { pricing, designs: true }).review[1] < 400, '검토에 붙이는 소스에는 상한이 있다');
});

test('작업별 상한: 예상 범위의 위쪽 × 배수이고, 어림이 빗나가도 끊기지 않게 바닥값을 둔다', () => {
  assert.equal(jobCapFor(260, 2), JOB_CAP_FLOOR);
  assert.equal(jobCapFor(1730, 2), 3460);
  assert.equal(jobCapFor(1730, 0), 0, '배수 0 은 상한 없음');
  assert.equal(jobCapFor(0, 2), 0);
});

test('시안 이미지 판별: 폴더 맨 위의 작은 이미지(아이콘 · 로고)는 시안으로 치지 않는다', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'logo.png': png(64, 64), 'banner.png': png(1200, 200), 'README.md': '#' });
  assert.deepEqual(imageSize(path.join(dir, 'logo.png')), { width: 64, height: 64 });
  assert.deepEqual(scanWorkspace(dir).designImages, [], '아이콘과 납작한 띠 이미지뿐이면 시안이 없는 폴더');
  assert.equal(routeRequest({ request: '로고 넣은 명함 페이지 만들어줘', root: dir, pricing }).draft, 'standard');
  fill(dir, { 'screen.png': png(1440, 900) });
  assert.deepEqual(scanWorkspace(dir).designImages, ['screen.png'], '화면 크기의 이미지는 시안이다');
  fill(dir, { 'design/아이콘 시안.png': png(64, 64), 'mock-small.png': png(100, 100), 'broken.png': 'png' });
  assert.deepEqual(scanWorkspace(dir).designImages, ['design/아이콘 시안.png', 'broken.png', 'mock-small.png', 'screen.png'], 'design/ 안이거나 이름에 표시가 있으면 크기를 따지지 않고, 크기를 못 읽는 이미지는 전처럼 시안으로 본다');
  assert.ok(DESIGN_MIN.width >= 320 && DESIGN_MIN.height >= 200);
  // JPEG · WebP 머리도 읽는다
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x84, 0x05, 0xa0, 0x03, 0x01, 0x22, 0x00]);
  const webp = Buffer.alloc(30); webp.write('RIFF', 0, 'latin1'); webp.write('WEBP', 8, 'latin1'); webp.write('VP8X', 12, 'latin1'); webp.writeUIntLE(1439, 24, 3); webp.writeUIntLE(899, 27, 3);
  fill(dir, { 'a.jpg': jpg, 'b.webp': webp });
  assert.deepEqual([imageSize(path.join(dir, 'a.jpg')), imageSize(path.join(dir, 'b.webp'))], [{ width: 1440, height: 900 }, { width: 1440, height: 900 }]);
});

test('설정·데이터 파일만 있는 폴더는 코드가 없는 폴더다: package.json · 샘플 JSON · YAML 이 있어도 시안이 있으면 시안 초안 모델', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'design/시안.png': 'png', 'package.json': '{}', 'data/sample.json': '[]', '.github/workflows/ci.yml': 'on: push', 'README.md': '#' });
  assert.equal(scanWorkspace(dir).codeFiles, 0);
  assert.equal(routeRequest({ request: '시안대로 만들어줘', root: dir, pricing }).draft, 'design');
});

// ---------------------------------------------------------------- 초안 뒤 모드 결정(0토큰)
test('measureDraftSize: 초안이 새로 쓰거나 고친 코드 줄과 손댄 파일만 센다(시험 · 시안 · 글 파일 · 옮긴 줄은 세지 않는다)', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'js/app.js': 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'css/site.css': 'body{margin:0}\n', 'README.md': '# 글\n' });
  const before = snapshotCodeLines(dir);
  const sized = (root, snap) => (({ files, lines, bytes, screenFiles }) => ({ files, lines, bytes, screenFiles }))(measureDraftSize(root, snap));
  assert.deepEqual(measureDraftSize(dir, before), { files: 0, lines: 0, bytes: 0, screenFiles: 0, touched: [] }, '아무것도 안 바꾸면 0');
  fill(dir, {
    'js/app.js': 'const c = 3;\nconst a = 1;\nconst b = 20;\nconst d = 4;\n', // 줄 순서만 바꾼 것은 0, 고친 줄 1 + 새 줄 1
    'js/new.js': 'export const x = 1;\nexport const y = 2;\n',                  // 새 파일 2줄
    'tests/new.test.mjs': 'test();\n'.repeat(50), 'design/mock.html': '<p>\n'.repeat(50), 'README.md': '# 글\n더 긴 글\n',
  });
  assert.deepEqual(sized(dir, before), { files: 2, lines: 4, bytes: 53 + 40, screenFiles: 0 }, 'bytes 는 손댄 파일 전체의 크기');
  assert.deepEqual(measureDraftSize(dir, before).touched, [{ rel: 'js/app.js', added: 2, fresh: false }, { rel: 'js/new.js', added: 2, fresh: true }]);
  assert.deepEqual(sized(dir), { files: 3, lines: 7, bytes: 53 + 40 + 15, screenFiles: 1 }, '빈 폴더에서 시작했다면 코드 전체가 초안의 작업량(화면 파일은 css 하나)');
});

test('routeByDraftSize: 줄 수나 파일 수가 기준 이상이면 Draft 모드, 아니면 Fast 모드', () => {
  assert.deepEqual(DRAFT_SIZE, { lines: 1500, files: 8, screenLines: 50, smallProjectBytes: 8000 });
  assert.equal(routeByDraftSize({ lines: 930, files: 4 }).mode, 'solo', '작은 과제(출석 정리 초안의 최대치)');
  assert.equal(routeByDraftSize({ lines: 2028, files: 10 }).mode, 'review', '큰 화면 과제(공용장비 초안의 최소치)');
  assert.equal(routeByDraftSize({ lines: 1499, files: 7 }).mode, 'solo');
  assert.equal(routeByDraftSize({ lines: 1500, files: 1 }).mode, 'review', '한 파일이어도 많이 쓰면 Draft');
  const wide = routeByDraftSize({ lines: 300, files: 8 });
  assert.equal(wide.mode, 'review', '줄 수는 적어도 여러 파일을 고치면 Draft');
  assert.match(wide.reason, /300줄 · 손댄 코드 파일 8개 \(기준 파일 8개 이상\) → Draft 모드/);
  assert.match(routeByDraftSize({ lines: 160, files: 2 }).reason, /160줄 · 손댄 코드 파일 2개 \(기준 1,500줄 · 파일 8개 미만 · 화면 없음\) → Fast 모드/);
});

test('routeByDraftSize: 화면이 있는 작업은 50줄 이상이면 초안 모델과 상관없이 Draft 모드(실측: Sonnet 은 화면 4개를 219줄로 쓴다)', () => {
  // 초안이 화면 파일을 손댔다
  const webapp = routeByDraftSize({ lines: 219, files: 4, screenFiles: 2 });
  assert.equal(webapp.mode, 'review');
  assert.match(webapp.reason, /219줄 · 손댄 코드 파일 4개 \(기준 화면이 있는 작업 · 50줄 이상\) → Draft 모드/);
  assert.equal(routeByDraftSize({ lines: 71, files: 1, screenFiles: 1 }).mode, 'review', '할 일 페이지(71줄)');
  // 화면 파일은 안 건드렸지만 폴더에 index.html 이 있다(js 만 고친 화면 작업)
  assert.equal(routeByDraftSize({ lines: 98, files: 1, screenFiles: 0 }, undefined, { hasScreen: true }).mode, 'review');
  // 문구 · 색 같은 작은 손질은 검토하지 않는다
  const tweak = routeByDraftSize({ lines: 49, files: 1, screenFiles: 1 });
  assert.equal(tweak.mode, 'solo');
  assert.match(tweak.reason, /기준 화면이 있는 작업이지만 50줄 미만\) → Fast 모드/);
  // 코드 전체가 아주 작은 앱은 화면 기준으로는 검토하지 않는다(실측: 할 일 페이지 54줄 · 3KB, 가계부 5KB 는 승인 / 독서 모임 11.7KB 는 반려 2건)
  const tiny = routeByDraftSize({ lines: 54, files: 2, screenFiles: 1 }, undefined, { projectBytes: 3_000 });
  assert.equal(tiny.mode, 'solo');
  assert.match(tiny.reason, /기준 화면이 있는 작업이지만 코드 전체가 8KB 미만인 작은 앱\) → Fast 모드/);
  assert.equal(routeByDraftSize({ lines: 216, files: 4, screenFiles: 2 }, undefined, { projectBytes: 11_700 }).mode, 'review', '독서 모임');
  assert.equal(routeByDraftSize({ lines: 98, files: 1, screenFiles: 0 }, undefined, { hasScreen: true, projectBytes: 130_000 }).mode, 'review', '큰 앱에 더한 98줄');
  assert.equal(routeByDraftSize({ lines: 1600, files: 1, screenFiles: 1 }, undefined, { projectBytes: 7_000 }).mode, 'review', '줄 수 기준은 작은 앱에도 그대로');
  assert.equal(routeByDraftSize({ lines: 60, files: 8, screenFiles: 1 }, undefined, { projectBytes: 7_000 }).mode, 'review', '파일 수 기준도 그대로');
  // 화면이 없는 작업은 전과 같다
  assert.equal(routeByDraftSize({ lines: 930, files: 4, screenFiles: 0 }).mode, 'solo', '작은 CLI');
  assert.equal(routeByDraftSize({ lines: 219, files: 4, screenFiles: 2 }, { ...DRAFT_SIZE, screenLines: 0 }).mode, 'solo', '기준을 0 으로 두면 끈다');
});

test('measureDraftSize: 들여쓰기 · 빈 줄 · 줄바꿈 방식만 바꾸거나 파일을 옮기기만 한 것은 작업량이 아니고, 한 줄에 몰아 쓴 코드는 길이만큼 센다', (t) => {
  const rows = (n) => Array.from({ length: n }, (_, i) => `<p>${i}</p>`).join('\n') + '\n';
  const { dir } = tempDir(t);
  fill(dir, { 'index.html': rows(200), 'a.mjs': 'export const a = 1;\nexport const b = 2;\n', 'b.mjs': 'export const c = 3;\n' });
  const before = snapshotCodeLines(dir);
  fill(dir, { 'index.html': rows(200).split('\n').map((l) => (l ? '    ' + l : l)).join('\r\n') + '\n\n\n\n' });
  assert.equal(measureDraftSize(dir, before).lines, 0, '들여쓰기 · CRLF · 빈 줄');
  // 파일 둘을 폴더만 옮기고 한 줄을 더했다: 더한 한 줄만 센다
  renameSync(path.join(dir, 'a.mjs'), path.join(dir, 'moved-a.mjs')); mkdirSync(path.join(dir, 'src')); renameSync(path.join(dir, 'b.mjs'), path.join(dir, 'src', 'b.mjs'));
  fill(dir, { 'moved-a.mjs': 'export const a = 1;\nexport const b = 2;\nexport const added = true;\n' });
  const moved = measureDraftSize(dir, before);
  assert.deepEqual([moved.files, moved.lines, moved.touched], [1, 1, [{ rel: 'moved-a.mjs', added: 1, fresh: true }]]);
  // 한 줄에 3만 자를 몰아 쓴 화면은 1줄이 아니라 150줄로 센다(200자마다 1)
  const { dir: other } = tempDir(t);
  fill(other, { 'index.html': '<!doctype html>' + '<p>가나다라</p>'.repeat(3000) + '\n' });
  const dense = measureDraftSize(other);
  assert.ok(dense.lines >= 150 && dense.lines <= 170, String(dense.lines));
  assert.equal(routeByDraftSize(dense).mode, 'review');
});

test('코드 · 화면 파일 판별: 템플릿(.ejs · .htm) · 다른 언어(.dart · .cpp)도 기존 코드로 세고, 화면 파일이 맨 위에 없어도 화면이 있는 폴더로 본다', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'lib/main.dart': 'void main() {}\n', 'design/시안.png': 'png' });
  const dart = routeRequest({ request: '화면 추가해줘', root: dir, pricing });
  assert.deepEqual([dart.kind, dart.draft, dart.facts.codeFiles, dart.facts.screenFiles], ['edit', 'standard', 1, 0], '기존 코드가 있으면 시안이 있어도 기본 초안 모델');
  const { dir: cpp } = tempDir(t); fill(cpp, { 'main.cpp': 'int main() { return 0; }\n' });
  assert.equal(scanWorkspace(cpp).codeFiles, 1);
  const { dir: web } = tempDir(t); fill(web, { 'public/index.html': '<html></html>\n', 'views/list.ejs': '<li></li>\n', 'src/app.js': 'x\n' });
  const found = scanWorkspace(web);
  assert.deepEqual([found.codeFiles, found.screenFiles, found.hasIndexHtml], [3, 2, false]);
  assert.deepEqual(['a.htm', 'A.EJS', 'x.tsx', 'style.less', 'main.dart', 'app.js', 'tool.py'].map(isScreenFile), [true, true, true, true, false, false, false]);
  // js 만 고쳐도 화면이 있는 폴더면 화면 작업이다
  const snap = snapshotCodeLines(web);
  fill(web, { 'src/visit.js': Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n' });
  const size = measureDraftSize(web, snap);
  assert.equal(routeByDraftSize(size, undefined, { hasScreen: scanWorkspace(web).screenFiles > 0 }).mode, 'review');
  assert.equal(routeByDraftSize(size).mode, 'solo', '화면이 없는 폴더였다면 Fast');
});

test('changedLines: 기존 파일에 더하거나 고친 줄만 줄 번호와 함께 뽑고(새 파일 · 그대로인 줄은 뺀다), 양이 많으면 자른다', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'app.js': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });
  const before = snapshotCodeLines(dir);
  fill(dir, { 'app.js': 'const a = 1;\n  const b = 20;\nconst c = 3;\n\nfunction visit() {}\n', 'new.js': 'export const x = 1;\n' });
  const size = measureDraftSize(dir, before);
  assert.deepEqual(changedLines(dir, before, size.touched), [{ rel: 'app.js', lines: [{ no: 2, text: '  const b = 20;' }, { no: 5, text: 'function visit() {}' }], more: 0 }]);
  fill(dir, { 'app.js': 'const a = 1;\n' + Array.from({ length: 30 }, (_, i) => `const n${i} = ${i};`).join('\n') + '\n' });
  const cut = changedLines(dir, before, measureDraftSize(dir, before).touched, { maxLines: 5 });
  assert.deepEqual([cut[0].lines.length, cut[0].more], [5, 25]);
});
