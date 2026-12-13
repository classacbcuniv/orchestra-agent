// 체크포인트·롤백, 그리고 두 모드의 파이프라인 전체(가짜 게이트웨이 + 가짜 게이트)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCheckpoint, decideRollback, diffFingerprints, fingerprint, restoreCheckpoint } from '../src/checkpoint.mjs';
import { buildFixPrompt, buildGateFixPrompt, gateFailed, loadDevSkills, parseDefects, parseReview, pickReviewFiles, readRulesFile, readSkillFile, runPipeline, stagesFor } from '../src/engine.mjs';
import { FactChatProvider } from '../src/factchat.mjs';
import { UsageTracker, loadPricing } from '../src/usage.mjs';
import { TEST_KEY, claudeText, claudeTools, claudeUsage, mockGateway, tempDir, textReply, toolReply } from './helpers.mjs';

const pricing = loadPricing(new URL('../pricing.json', import.meta.url));

function fill(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
const read = (root, rel) => readFileSync(path.join(root, ...rel.split('/')), 'utf8');

test('체크포인트: 저장한 상태로 정확히 되돌린다 (수정·삭제·새 파일·새 폴더)', (t) => {
  const { dir } = tempDir(t, '롤백 시험 폴더');
  fill(dir, { 'index.html': '초안', 'js/app.js': 'v1', 'css/한글 이름.css': 'a{}', '.orchestra/runs/keep.txt': '남는다', 'node_modules/pkg/i.js': 'x' });
  const cp = path.join(dir, '.orchestra', 'runs', 'r1', 'checkpoint-1');
  const manifest = createCheckpoint(dir, cp, '체크포인트 #1');
  assert.equal(manifest.count, 3, '.orchestra 와 node_modules 는 스냅샷에 넣지 않는다');

  fill(dir, { 'index.html': '수정본', 'js/extra/new.js': '새 파일', 'new.txt': 'x' });
  rmSync(path.join(dir, 'css', '한글 이름.css'));
  const diff = diffFingerprints(manifest.files, fingerprint(dir));
  assert.deepEqual(diff, { added: ['js/extra/new.js', 'new.txt'], modified: ['index.html'], deleted: ['css/한글 이름.css'] });

  const result = restoreCheckpoint(dir, cp);
  assert.deepEqual(result.removed, ['js/extra/new.js', 'new.txt']);
  assert.deepEqual(result.restored, ['css/한글 이름.css', 'index.html']);
  assert.equal(read(dir, 'index.html'), '초안');
  assert.equal(read(dir, 'css/한글 이름.css'), 'a{}');
  assert.equal(existsSync(path.join(dir, 'js', 'extra')), false, '빈 폴더도 치운다');
  assert.equal(read(dir, '.orchestra/runs/keep.txt'), '남는다');
  assert.deepEqual(fingerprint(dir), manifest.files);
});

test('decideRollback: 예외나 시험 실패가 하나라도 늘면 되돌린다', () => {
  assert.equal(decideRollback({ exceptions: 0, testFailures: 0 }, { exceptions: 0, testFailures: 0 }).rollback, false);
  assert.equal(decideRollback({ exceptions: 2, testFailures: 1 }, { exceptions: 0, testFailures: 0 }).rollback, false);
  assert.equal(decideRollback({ exceptions: 0, testFailures: 0 }, { exceptions: 1, testFailures: 0 }).rollback, true);
  assert.equal(decideRollback({ exceptions: 0, testFailures: 1 }, { exceptions: 0, testFailures: 2 }).rollback, true);
  const mixed = decideRollback({ exceptions: 3, testFailures: 0 }, { exceptions: 0, testFailures: 1 });
  assert.equal(mixed.rollback, true, '예외가 줄어도 시험 실패가 늘면 되돌린다');
  assert.match(mixed.reasons[0], /시험 실패가 0건에서 1건/);
  assert.equal(decideRollback({ exceptions: null, testFailures: null }, { exceptions: null, testFailures: null }).rollback, false, '잴 수 없던 값은 비교하지 않는다');
  assert.equal(decideRollback({ exceptions: 0, testFailures: 0 }, { exceptions: null, testFailures: 0 }).rollback, true, '수정 뒤 게이트가 돌지 않으면 되돌린다');
});

test('parseDefects: JSON·코드 울타리·번호 목록을 읽고 6건으로 자른다', () => {
  assert.deepEqual(parseDefects('{"defects":[]}'), []);
  const fenced = parseDefects('검토 결과입니다.\n```json\n{"defects":[{"title":"검색창 초점 표시 없음","where":"index.html","problem":"outline 없음","fix":"초점 테두리 추가"}]}\n```');
  assert.equal(fenced.length, 1);
  assert.equal(fenced[0].where, 'index.html');
  const many = parseDefects(JSON.stringify({ defects: Array.from({ length: 9 }, (_, i) => ({ title: `결함 ${i}` })) }));
  assert.equal(many.length, 6);
  const listed = parseDefects('1. **상단 바 줄바꿈**: 필터가 둘째 줄로 밀립니다.\n   시안처럼 한 줄에 둡니다.\n2. 개인정보 차단 범위');
  assert.equal(listed.length, 2);
  assert.match(listed[0].problem, /시안처럼/);
  assert.match(buildFixPrompt(listed), /^아래 항목만 고쳐줘\. 지시된 항목만 최소한으로 수정하고/);
});

test('parseReview: 승인/반려를 읽는다. 고칠 항목이 없으면 승인, 읽지 못하면 readable: false', () => {
  assert.deepEqual(parseReview('{"verdict":"approve","defects":[]}'), { verdict: 'approve', defects: [], readable: true });
  const rejected = parseReview(JSON.stringify({ verdict: 'reject', defects: Array.from({ length: 8 }, (_, i) => ({ title: `결함 ${i}` })) }));
  assert.equal(rejected.verdict, 'reject');
  assert.equal(rejected.defects.length, 6, '반려 항목은 최대 6건');
  assert.equal(parseReview('{"verdict":"반려","defects":[{"title":"중복 예약 허용"}]}').verdict, 'reject');
  assert.equal(parseReview('{"verdict":"reject","defects":[]}').verdict, 'approve', '반려라고 적어도 고칠 항목이 없으면 수정하지 않는다');
  assert.equal(parseReview('{"defects":[{"title":"판정 없이 결함만"}]}').verdict, 'reject');
  const noted = parseReview('{"verdict":"approve","defects":[{"title":"참고: 여백"}]}');
  assert.equal(noted.verdict, 'approve');
  assert.equal(noted.defects.length, 1);
  assert.equal(parseReview('1. 제목이 잘림\n2. 초점 표시 없음').verdict, 'reject');
  assert.deepEqual(parseReview('승인합니다. 고칠 것이 없습니다.'), { verdict: 'approve', defects: [], readable: true });
  assert.equal(parseReview('').readable, false);
  assert.equal(parseReview('{"verdict":"reject","defects":[{"title":"끊긴 답').readable, false);
});

test('gateFailed · buildGateFixPrompt: 예외나 시험 실패만 실패로 보고, 수정 대화에는 게이트 리포트만 넘긴다', () => {
  const pass = { gate: { ran: true, verdict: 'pass', reportMd: '통과' }, tests: { ran: false, failures: 0 } };
  const fail = { gate: { ran: true, verdict: 'fail', reportMd: '# 자동 점검 리포트\n예외 2건: TypeError' }, tests: { ran: true, failures: 1, total: 3, passed: 2, output: 'not ok 1 - 합계\n  error: 기대 3 실제 2' } };
  assert.equal(gateFailed(pass), false);
  assert.equal(gateFailed({ gate: { ran: false, verdict: 'skipped' }, tests: { ran: false, failures: 0 } }), false, '게이트를 못 돌렸으면 실패로 보지 않는다');
  assert.equal(gateFailed({ gate: { ran: true, verdict: 'pass' }, tests: { ran: true, failures: 2 } }), true);
  assert.equal(gateFailed(fail), true);
  const prompt = buildGateFixPrompt(fail);
  assert.match(prompt, /^자동 점검에서 실패로 판정된 항목만 고쳐줘\. 지시된 항목만 최소한으로 수정하고/);
  assert.match(prompt, /TypeError/);
  assert.match(prompt, /실패한 시험/);
});

test('pickReviewFiles: 로직 파일을 먼저, 그다음 화면·스타일을 글자 수 예산 안에서 고른다', (t) => {
  const { dir } = tempDir(t);
  fill(dir, { 'js/domain.js': 'x'.repeat(4000), 'js/ui.js': 'y'.repeat(9000), 'js/utils.js': 'z'.repeat(3000), 'js/store.js': 's'.repeat(2500), 'css/app.css': 'c'.repeat(3000), 'tests/a.test.mjs': 't'.repeat(5000), 'vendor.min.js': 'm'.repeat(50000), 'index.html': '<html>' + 'h'.repeat(1000) });
  const picked = pickReviewFiles(dir);
  const names = picked.map((f) => f.rel);
  assert.equal(names[0], 'js/domain.js');
  assert.ok(names.includes('index.html') && names.includes('css/app.css'), '화면과 스타일도 읽힌다');
  assert.ok(names.indexOf('js/store.js') < names.indexOf('index.html'), '로직이 화면보다 먼저');
  assert.ok(!names.includes('tests/a.test.mjs') && !names.includes('vendor.min.js'));
  const tight = pickReviewFiles(dir, { maxChars: 5000 });
  assert.deepEqual(tight.map((f) => [f.rel, f.clipped]), [['js/domain.js', false]], '예산이 차면 멈춘다');
  const clipped = pickReviewFiles(dir, { maxChars: 9000, perFile: 3000 });
  assert.equal(clipped[0].text.length, 3000);
  assert.equal(clipped[0].clipped, true);
  // 기존 코드를 고친 작업: 이번에 손댄 파일이 이름 점수와 상관없이 맨 앞에 온다
  assert.deepEqual(pickReviewFiles(dir, { prefer: ['css/app.css', 'js/utils.js'] }).slice(0, 3).map((f) => f.rel), ['css/app.css', 'js/utils.js', 'js/domain.js']);
  // 손대지 않은 파일은 예산의 30%까지만: 1만 자 예산이면 손댄 파일(3,000자) 뒤에 다른 파일은 3,000자까지
  const lean = pickReviewFiles(dir, { prefer: ['css/app.css'], maxChars: 10_000 });
  assert.deepEqual(lean.map((f) => [f.rel, f.text.length]), [['css/app.css', 3000], ['js/domain.js', 3000]]);
});

test('stagesFor: Fast 모드에는 검토가 없어 셋째 단계를 게이트라고 부른다', () => {
  assert.deepEqual(stagesFor('solo').map((s) => [s.id, s.label]), [['route', '목표·라우팅'], ['draft', '초안'], ['check', '게이트'], ['fix', '수정·회귀 게이트']]);
  assert.equal(stagesFor('review')[2].label, '게이트·검토');
  assert.match(stagesFor('review')[2].owner, /검토 모델/);
});

// ---------------------------------------------------------------- 파이프라인
const DRAFT_HTML = '<!doctype html><title>초안</title><h1>초안</h1>';
const MODELS = { draft: 'draft-model', designDraft: 'design-model', review: 'review-model', fix: 'fix-model' };
const REJECT = JSON.stringify({ verdict: 'reject', defects: [{ title: '제목 글자가 잘림', where: 'index.html', problem: '제목이 한 줄에 안 들어감', fix: '폭을 넓힌다' }] });
const firstText = (body) => (typeof body.messages[1]?.content === 'string' ? body.messages[1].content : body.messages[1]?.content?.[0]?.text) || '';

function scriptedGateway(t, { review = REJECT } = {}) {
  let draftTurn = 0; let fixTurn = 0;
  return mockGateway(t, (req) => {
    if (!req.path.endsWith('/chat/completions/')) return null;
    const { model } = req.body;
    if (model === 'review-model') return textReply(review);
    if (model === 'fix-model') {
      fixTurn += 1;
      if (fixTurn === 1) return toolReply([{ name: 'write_file', args: { path: 'index.html', content: '<!doctype html><title>수정</title><h1>수정본</h1>' } }, { name: 'write_file', args: { path: 'js/fix.js', content: 'throw new Error("새 예외")' } }]);
      return textReply('고쳤습니다.');
    }
    draftTurn += 1;
    if (draftTurn === 1) return toolReply([{ name: 'write_file', args: { path: 'index.html', content: DRAFT_HTML } }]);
    return textReply('초안을 만들었습니다.');
  });
}

async function runMode(t, { mode, draft, gateScript, review, files = {}, testFailures = [], handler = null, skills }) {
  const { dir } = tempDir(t, '파이프라인 작업 폴더');
  mkdirSync(dir, { recursive: true });
  fill(dir, files);
  const gateway = handler ? await mockGateway(t, handler) : await scriptedGateway(t, { review });
  const tracker = new UsageTracker({ tracesFile: path.join(dir, '..', 'traces.jsonl'), pricing });
  const provider = new FactChatProvider({ baseUrl: gateway.url, getKey: () => TEST_KEY, tracker });
  let gateCalls = 0; let testCalls = 0;
  const gate = {
    runGate: async ({ outDir }) => {
      const exceptions = gateScript[gateCalls++];
      mkdirSync(outDir, { recursive: true });
      const reportPath = path.join(outDir, 'gate-report.md');
      writeFileSync(reportPath, `# 자동 점검 리포트\n예외 ${exceptions}건\n`);
      return { ran: true, kind: 'web', verdict: exceptions ? 'fail' : 'pass', exceptions, problems: [], dead: 0, views: ['첫 화면'], reportMd: `# 자동 점검 리포트\n예외 ${exceptions}건: TypeError at app.js`, reportPath, boardPath: null };
    },
    runTests: async () => { const failures = testFailures[Math.max(0, gateCalls - 1)] || 0; testCalls += 1; return failures ? { ran: true, failures, passed: 1, total: 1 + failures, output: 'not ok 1 - 합계', files: 1 } : { ran: false, failures: 0, passed: 0, total: 0, output: '시험 파일이 없습니다.', files: 0 }; },
  };
  const events = [];
  const runId = 'run-1';
  const result = await runPipeline({ runId, request: '할 일 목록 화면 만들어줘', mode, draft, root: dir, runDir: path.join(dir, '.orchestra', 'runs', runId),
    models: MODELS, provider, tracker, gate, skills, emit: (type, payload) => events.push({ type, ...payload }) });
  const chats = gateway.requests.filter((r) => r.path.endsWith('/chat/completions/'));
  const by = (model) => chats.filter((r) => r.body.model === model);
  const stages = events.filter((e) => e.type === 'stage').map((e) => `${e.stage}:${e.state}`).filter((v, i, a) => a.indexOf(v) === i);
  return { dir, gateway, result, events, stages, chats, by, gateCalls: () => gateCalls, tracker };
}

test('Draft 모드: 반려 → 새 대화 수정 → 게이트 예외가 늘면 체크포인트 #1로 자동 롤백하고 사유를 보고한다', async (t) => {
  const { dir, result, events, stages, chats, by, gateCalls } = await runMode(t, { mode: 'review', gateScript: [0, 2] });
  assert.equal(result.outcome, 'done');
  assert.equal(result.verdict, 'reject');
  assert.equal(result.fix.reason, 'review');
  assert.equal(gateCalls(), 2, '초안 게이트 + 회귀 게이트');
  assert.equal(result.rollback.done, true);
  assert.match(result.rollback.reasons[0], /0건에서 2건으로 늘었습니다/);
  assert.equal(read(dir, 'index.html'), DRAFT_HTML, '초안으로 돌아왔다');
  assert.equal(existsSync(path.join(dir, 'js', 'fix.js')), false, '수정이 만든 파일은 지워졌다');

  const report = read(dir, '.orchestra/report.md');
  assert.match(report, /모드: Draft 모드/);
  assert.match(report, /검토 결과: 반려 \(1건\)/);
  assert.match(report, /체크포인트 #1\(초안\)로 자동 롤백/);
  assert.match(report, /사유: 게이트 예외·콘솔 오류가 0건에서 2건으로/);
  const usage = JSON.parse(read(dir, '.orchestra/usage.json'));
  assert.equal(usage.totals.calls, 5, '초안 2턴 + 검토 1회 + 수정 2턴');
  assert.equal(usage.byRole.review.calls, 1, '검토 모델은 한 번만 부른다');
  assert.equal(usage.byRole.draft.calls, 2);
  assert.equal(usage.byRole.fix.calls, 2);
  assert.ok(usage.totals.credits > 0);
  assert.ok(!JSON.stringify(usage).includes(TEST_KEY) && !report.includes(TEST_KEY));
  assert.ok(events.some((e) => e.type === 'log' && /자동 롤백/.test(e.text)));
  assert.deepEqual(stages, ['route:done', 'draft:active', 'draft:done', 'check:active', 'check:done', 'fix:active', 'fix:done']);

  // 역할마다 정해진 모델과 추론 강도로 부른다
  assert.deepEqual([...new Set(chats.map((r) => `${r.body.model}:${r.body.reasoning_effort}`))], ['draft-model:medium', 'review-model:high', 'fix-model:medium']);
  // 검토는 도구 없이 한 번. 요청, 게이트 리포트, 초안 소스를 읽는다
  const reviewCall = by('review-model')[0];
  assert.equal(by('review-model').length, 1);
  assert.equal(reviewCall.body.tools, undefined, '검토는 읽기 전용: 도구를 주지 않는다');
  const reviewText = reviewCall.body.messages[0].content[0].text;
  assert.match(reviewText, /할 일 목록 화면 만들어줘/);
  assert.match(reviewText, /예외 0건/);
  assert.ok(reviewText.includes(DRAFT_HTML), '초안 소스가 들어 있다');
  assert.match(reviewText, /최대 6건/);
  // 수정은 새 대화: 검토가 짚은 항목만 받고, 초안 대화와 원래 요청은 넘어가지 않는다
  const fixFirst = by('fix-model')[0];
  assert.equal(fixFirst.body.messages.length, 2);
  assert.match(firstText(fixFirst.body), /^아래 항목만 고쳐줘/);
  assert.match(firstText(fixFirst.body), /제목 글자가 잘림/);
  assert.ok(!JSON.stringify(fixFirst.body.messages).includes('할 일 목록 화면 만들어줘'));
  assert.deepEqual(chats[0].body.tools.map((x) => x.function.name).sort(), ['edit_file', 'list_files', 'read_file', 'run_test', 'write_file']);
});

test('Draft 모드: 예외가 늘지 않으면 수정본을 유지한다', async (t) => {
  const { dir, result } = await runMode(t, { mode: 'review', gateScript: [1, 0] });
  assert.equal(result.rollback.done, false);
  assert.match(read(dir, 'index.html'), /수정본/);
  assert.equal(existsSync(path.join(dir, 'js', 'fix.js')), true);
  assert.match(read(dir, '.orchestra/report.md'), /수정본을 유지했습니다/);
  assert.deepEqual(result.changes.added.sort(), ['index.html', 'js/fix.js']);
});

test('Draft 모드: 승인이면 수정 모델을 부르지 않고 초안으로 마친다', async (t) => {
  const { dir, result, stages, by, gateCalls } = await runMode(t, { mode: 'review', gateScript: [0], review: '{"verdict":"approve","defects":[]}' });
  assert.equal(result.outcome, 'done');
  assert.equal(result.verdict, 'approve');
  assert.equal(result.fix, null);
  assert.equal(result.rollback, null);
  assert.equal(gateCalls(), 1);
  assert.equal(by('review-model').length, 1);
  assert.equal(by('fix-model').length, 0);
  assert.equal(read(dir, 'index.html'), DRAFT_HTML);
  assert.deepEqual(stages, ['route:done', 'draft:active', 'draft:done', 'check:active', 'check:done', 'fix:skipped']);
  assert.match(read(dir, '.orchestra/report.md'), /검토 결과: 승인/);
});

test('Draft 모드: 검토 답을 읽지 못하면 초안을 그대로 둔다', async (t) => {
  const { dir, result, by, events } = await runMode(t, { mode: 'review', gateScript: [0], review: '음… 잘 모르겠습니다' });
  assert.equal(result.outcome, 'done');
  assert.equal(result.verdict, 'unreadable');
  assert.equal(by('fix-model').length, 0);
  assert.equal(read(dir, 'index.html'), DRAFT_HTML);
  assert.ok(events.some((e) => e.type === 'log' && /검토 답을 읽지 못했습니다/.test(e.text)));
  assert.match(read(dir, '.orchestra/report.md'), /검토 결과: 읽지 못함/);
});

test('Fast 모드: 게이트를 통과하면 초안 모델만 부르고 끝낸다', async (t) => {
  const { dir, result, stages, chats, by, gateCalls } = await runMode(t, { mode: 'solo', gateScript: [0] });
  assert.equal(result.outcome, 'done');
  assert.equal(result.verdict, null);
  assert.equal(result.fix, null);
  assert.equal(gateCalls(), 1);
  assert.equal(chats.length, 2, '초안 2턴뿐');
  assert.equal(by('review-model').length + by('fix-model').length, 0);
  assert.deepEqual(stages, ['route:done', 'draft:active', 'draft:done', 'check:active', 'check:done', 'fix:skipped']);
  const report = read(dir, '.orchestra/report.md');
  assert.match(report, /모드: Fast 모드/);
  assert.match(report, /게이트를 통과해 수정 없이 초안으로 마쳤습니다/);
  assert.match(report, /검토: 없음\(Fast 모드\)/);
});

test('Fast 모드: 게이트가 실패하면 게이트 리포트만 넘겨 새 대화에서 한 번 수정하고 회귀 게이트를 돌린다', async (t) => {
  const { dir, result, stages, by, gateCalls } = await runMode(t, { mode: 'solo', gateScript: [3, 0] });
  assert.equal(result.outcome, 'done');
  assert.equal(result.fix.reason, 'gate');
  assert.equal(result.rollback.done, false);
  assert.equal(gateCalls(), 2);
  assert.equal(by('review-model').length, 0, 'Fast 모드는 검토 모델을 부르지 않는다');
  const fixFirst = by('fix-model')[0];
  assert.equal(fixFirst.body.messages.length, 2);
  assert.match(firstText(fixFirst.body), /^자동 점검에서 실패로 판정된 항목만 고쳐줘/);
  assert.match(firstText(fixFirst.body), /예외 3건: TypeError at app\.js/);
  assert.ok(!JSON.stringify(fixFirst.body.messages).includes('할 일 목록 화면 만들어줘'));
  assert.equal(fixFirst.body.reasoning_effort, 'medium');
  assert.match(read(dir, 'index.html'), /수정본/);
  assert.deepEqual(stages, ['route:done', 'draft:active', 'draft:done', 'check:active', 'check:done', 'fix:active', 'fix:done']);
  assert.match(read(dir, '.orchestra/report.md'), /수정한 까닭: 게이트 실패/);
});

test('Fast 모드: 수정 뒤 예외가 늘면 초안으로 되돌린다', async (t) => {
  const { dir, result } = await runMode(t, { mode: 'solo', gateScript: [1, 4] });
  assert.equal(result.rollback.done, true);
  assert.equal(read(dir, 'index.html'), DRAFT_HTML);
});

test('초안 모델: 기존 코드 없이 시안이 있으면 시안 초안 모델(high)이 시안 이미지를 받고, 사용자가 고르면 그 모델을 쓴다', async (t) => {
  const design = { 'design/시안.png': 'png' };
  const auto = await runMode(t, { mode: 'solo', gateScript: [0], files: design });
  assert.equal(auto.by('design-model').length, 2);
  assert.equal(auto.by('draft-model').length, 0);
  assert.equal(auto.chats[0].body.reasoning_effort, 'high');
  assert.equal(auto.chats[0].body.messages[1].content[1].type, 'image_url', '시안 이미지가 붙는다');
  assert.equal(auto.result.draft.id, 'design');
  assert.match(read(auto.dir, '.orchestra/report.md'), /초안: 시안 초안 모델 design-model \(high\)/);

  const picked = await runMode(t, { mode: 'solo', draft: 'standard', gateScript: [0], files: design });
  assert.equal(picked.by('draft-model').length, 2);
  assert.equal(picked.by('design-model').length, 0);
  assert.equal(picked.chats[0].body.reasoning_effort, 'medium');

  const coded = await runMode(t, { mode: 'solo', gateScript: [0], files: { ...design, 'js/app.js': 'console.log(1)' } });
  assert.equal(coded.by('draft-model').length, 2, '기존 코드가 있으면 시안이 있어도 기본 초안 모델');
});

// ---------------------------------------------------------------- tests/ 잠금
/** 초안도 수정도 tests/ 에 쓰려고 드는 대본. */
function testWritingHandler() {
  const turns = { 'draft-model': 0, 'fix-model': 0 };
  return (req) => {
    if (!req.path.endsWith('/chat/completions/')) return null;
    const { model } = req.body;
    turns[model] += 1;
    if (turns[model] > 1) return textReply('끝냈습니다.');
    if (model === 'draft-model') return toolReply([{ name: 'write_file', args: { path: 'index.html', content: DRAFT_HTML } }, { name: 'write_file', args: { path: 'tests/sum.test.mjs', content: '// 초안이 쓴 시험' } }]);
    return toolReply([{ name: 'write_file', args: { path: 'tests/sum.test.mjs', content: '// 수정 모델이 바꾼 시험' } }, { name: 'write_file', args: { path: 'index.html', content: '<!doctype html><title>수정</title><h1>수정본</h1>' } }]);
  };
}
const systemOf = (chat) => chat.body.messages[0].content;

test('tests/ 가 비어 있으면 초안은 시험을 새로 쓸 수 있고, 수정 대화에서는 다시 잠긴다', async (t) => {
  const { dir, by, result } = await runMode(t, { mode: 'solo', gateScript: [1, 0], handler: testWritingHandler() });
  assert.equal(result.fix?.reason, 'gate');
  assert.equal(read(dir, 'tests/sum.test.mjs'), '// 초안이 쓴 시험', '수정 모델은 시험을 바꾸지 못한다');
  assert.match(read(dir, 'index.html'), /수정본/, '수정 모델의 다른 파일 쓰기는 된다');
  assert.match(systemOf(by('draft-model')[0]), /tests\/ 아래에/);
  assert.match(systemOf(by('fix-model')[0]), /tests\/ 와 design\/ 은 읽기 전용/);
});

test('tests/ 에 기존 시험이 있으면 초안도 시험을 쓰지 못한다', async (t) => {
  const { dir, by } = await runMode(t, { mode: 'solo', gateScript: [0], files: { 'tests/given.test.mjs': '// 사용자가 준 시험' }, handler: testWritingHandler() });
  assert.equal(existsSync(path.join(dir, 'tests', 'sum.test.mjs')), false);
  assert.equal(read(dir, 'tests/given.test.mjs'), '// 사용자가 준 시험');
  assert.match(read(dir, 'index.html'), /초안/);
  assert.match(systemOf(by('draft-model')[0]), /tests\/ 와 design\/ 은 읽기 전용/);
});

// ---------------------------------------------------------------- 규칙 글(AGENTS.md)
test('공통 개발 규칙과 작업 폴더의 AGENTS.md 를 초안·수정 대화의 지침 뒤에 붙인다. 검토 호출에는 붙이지 않는다', async (t) => {
  const { dir } = tempDir(t, '규칙 작업 폴더');
  fill(dir, { 'AGENTS.md': '- 스택: 바닐라 JS' });
  const gateway = await scriptedGateway(t);
  const provider = new FactChatProvider({ baseUrl: gateway.url, getKey: () => TEST_KEY });
  let calls = 0;
  const gate = { runGate: async () => ({ ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: [], reportMd: '# 리포트', reportPath: null, boardPath: null }), runTests: async () => { calls += 1; return { ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }; } };
  await runPipeline({ runId: 'r', request: '만들어줘', mode: 'review', root: dir, runDir: path.join(dir, '.orchestra', 'runs', 'r'), models: MODELS, provider, gate, emit: () => {}, commonRules: '- 하드코딩 금지: 특정 입력값을 코드에 박아넣지 않는다.' });
  const chats = gateway.requests.filter((r) => r.path.endsWith('/chat/completions/'));
  for (const model of ['draft-model', 'fix-model']) {
    const system = chats.find((r) => r.body.model === model).body.messages[0].content;
    assert.match(system, /^당신은 사용자의 작업 폴더 안에서 일하는 코딩 에이전트입니다/);
    assert.match(system, /## 공통 개발 규칙 \(AGENTS.md\)[^#]*하드코딩 금지/);
    assert.match(system, /## 이 작업 폴더의 규칙[^#]*스택: 바닐라 JS/);
  }
  assert.ok(!JSON.stringify(chats.find((r) => r.body.model === 'review-model').body.messages).includes('하드코딩 금지'));
});

test('규칙 글이 없으면 지침은 전과 같다. readRulesFile 은 없는 파일에 빈 글을, 긴 파일은 앞부분만 돌려준다', async (t) => {
  const { by } = await runMode(t, { mode: 'solo', gateScript: [0] });
  assert.doesNotMatch(systemOf(by('draft-model')[0]), /AGENTS.md|공통 개발 규칙/);
  const { dir } = tempDir(t, '규칙 파일');
  mkdirSync(dir, { recursive: true });
  assert.equal(readRulesFile(path.join(dir, '없음.md')), '');
  writeFileSync(path.join(dir, 'AGENTS.md'), '가'.repeat(9000));
  const clipped = readRulesFile(path.join(dir, 'AGENTS.md'));
  assert.ok(clipped.startsWith('가'.repeat(8000)) && clipped.length < 8100 && clipped.includes('여기까지만'));
});

// ---------------------------------------------------------------- 자동: 초안 뒤에 작업량으로 모드를 정한다
const bigDraftHandler = (lines) => { let turn = 0; return (req) => {
  if (!req.path.endsWith('/chat/completions/')) return null;
  if (req.body.model === 'review-model') return textReply('{"verdict":"approve","defects":[]}');
  turn += 1;
  if (turn === 1) return toolReply([{ name: 'write_file', args: { path: 'index.html', content: DRAFT_HTML } }, { name: 'write_file', args: { path: 'js/app.js', content: Array.from({ length: lines }, (_, i) => `const v${i} = ${i};`).join('\n') } }]);
  return textReply('초안을 만들었습니다.');
}; };

test('자동: 초안의 작업량이 작으면 Fast 모드로 정해 검토 모델을 부르지 않는다', async (t) => {
  const { dir, result, events, by } = await runMode(t, { mode: 'auto', gateScript: [0] });
  assert.equal(result.mode, 'solo');
  assert.deepEqual([result.modeDecision.lines, result.modeDecision.files], [1, 1]);
  assert.equal(by('review-model').length, 0);
  assert.deepEqual(events.filter((e) => e.type === 'mode').map((e) => e.mode), ['solo'], '정한 모드를 화면에 한 번 알린다');
  const report = read(dir, '.orchestra/report.md');
  assert.match(report, /모드: Fast 모드/);
  assert.match(report, /모드 결정\(0토큰\): 초안이 새로 쓰거나 고친 코드 1줄 · 손댄 코드 파일 1개 .*→ Fast 모드/);
});

test('자동: 초안의 작업량이 기준 이상이면 Draft 모드로 정해 검토 모델을 한 번 부른다', async (t) => {
  const { dir, result, events, by } = await runMode(t, { mode: 'auto', gateScript: [0], handler: bigDraftHandler(1600) });
  assert.equal(result.mode, 'review');
  assert.equal(result.modeDecision.lines, 1601);
  assert.equal(by('review-model').length, 1);
  assert.equal(result.verdict, 'approve');
  assert.deepEqual(events.filter((e) => e.type === 'mode').map((e) => e.mode), ['review']);
  assert.ok(events.findIndex((e) => e.type === 'mode') < events.findIndex((e) => e.type === 'stage' && e.stage === 'check'), '모드는 게이트 전에 정한다');
  assert.match(read(dir, '.orchestra/report.md'), /모드: Draft 모드[\s\S]*모드 결정\(0토큰\): .*1,601줄.*→ Draft 모드/);
});

test('자동: 기존 코드가 있으면 초안이 고친 만큼만 센다', async (t) => {
  const existing = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`js/m${i}.js`, Array.from({ length: 400 }, (_, j) => `export const k${i}_${j} = ${j};`).join('\n')]));
  const { result, by } = await runMode(t, { mode: 'auto', gateScript: [0], files: existing });
  assert.equal(result.mode, 'solo', '저장소는 4,800줄이지만 초안이 쓴 것은 한 줄');
  assert.deepEqual([result.modeDecision.lines, result.modeDecision.files], [1, 1]);
  assert.equal(by('review-model').length, 0);
});

// ---------------------------------------------------------------- 캐시 감시 · 작업별 상한
async function runClaudeDraft(t, { turns, usageOf, jobCap = 0, mode = 'solo', toolOf = () => ({ name: 'list_files', args: {} }), files = {} }) {
  const { dir } = tempDir(t, '캐시 시험 폴더');
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { const f = path.join(dir, ...rel.split('/')); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); }
  let n = 0;
  const gateway = await mockGateway(t, (req) => {
    if (!req.path.endsWith('/claude/v1/messages/')) return null;
    n += 1;
    return n < turns ? claudeTools([{ id: `toolu_${n}`, ...toolOf(n) }], usageOf(n)) : claudeText(n === turns ? '끝냈습니다.' : '{"verdict":"approve","defects":[]}', usageOf(n)); // 초안이 끝난 뒤의 호출은 검토다
  });
  const tracker = new UsageTracker({ tracesFile: path.join(dir, '..', 'traces.jsonl'), pricing });
  const provider = new FactChatProvider({ baseUrl: gateway.url, getKey: () => TEST_KEY, tracker });
  const gate = {
    runGate: async ({ outDir }) => { mkdirSync(outDir, { recursive: true }); return { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 자동 점검 리포트', reportPath: null, boardPath: null }; },
    runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }),
  };
  const events = [];
  const result = await runPipeline({ runId: 'run-c', request: '고쳐줘', mode, draft: 'standard', root: dir, runDir: path.join(dir, '.orchestra', 'runs', 'run-c'),
    models: { draft: 'claude-sonnet-5-5', designDraft: 'gemini-4-hydrogen', review: 'claude-opus-5-5', fix: 'claude-sonnet-5-5' }, provider, tracker, gate, jobCap, jobCapFactor: 3, emit: (type, payload) => events.push({ type, ...payload }) });
  const logs = events.filter((e) => e.type === 'log').map((e) => e.text);
  return { result, logs, gateway, dir, calls: () => gateway.requests.filter((r) => r.path.endsWith('/claude/v1/messages/')).length };
}

test('캐시 감시: 여러 번 불렀는데 캐시 읽기가 0이면 로그와 보고서에 알린다. 캐시가 읽히면 조용하다', async (t) => {
  // 캐시가 안 먹는 경우: 부를 때마다 대화 전체(1만 토큰씩)를 제값으로 다시 낸다
  const miss = await runClaudeDraft(t, { turns: 6, usageOf: (n) => claudeUsage(10_000 * n, 100, 0, 0) });
  assert.equal(miss.result.outcome, 'done');
  const warned = miss.logs.filter((text) => /캐시가 적용되지 않고 있습니다/.test(text));
  assert.equal(warned.length, 1, '한 대화에서 한 번만 알린다');
  assert.match(warned[0], /초안 모델\(claude-sonnet-5-5\) 대화를 4번 불렀는데 캐시에서 읽은 입력이 0토큰/);
  assert.match(readFileSync(path.join(miss.dir, '.orchestra', 'report.md'), 'utf8'), /주의: 초안 모델\(claude-sonnet-5-5\) 대화에서 캐시가 적용되지 않았습니다/);
  assert.equal(JSON.parse(readFileSync(path.join(miss.dir, '.orchestra', 'usage.json'), 'utf8')).cacheWarnings.length, 1);

  // 캐시가 먹는 경우: 첫 호출은 쓰기, 다음부터는 읽기 + 새로 붙은 만큼만 쓰기
  const hit = await runClaudeDraft(t, { turns: 6, usageOf: (n) => (n === 1 ? claudeUsage(50, 100, 0, 10_000) : claudeUsage(50, 100, 10_000 * (n - 1), 10_000)) });
  assert.equal(hit.result.outcome, 'done');
  assert.ok(!hit.logs.some((text) => /캐시가 적용되지 않고/.test(text)));
  assert.ok(hit.result.credits < miss.result.credits / 2, `캐시가 먹으면 훨씬 싸다(${hit.result.credits} < ${miss.result.credits})`);
  const usage = JSON.parse(readFileSync(path.join(hit.dir, '.orchestra', 'usage.json'), 'utf8'));
  assert.deepEqual([usage.totals.cache_write, usage.totals.cache_read], [60_000, 150_000]);
});

test('작업별 상한: 쓴 크레딧이 상한을 넘으면 다음 호출 전에 멈춘다(서버를 더 부르지 않는다)', async (t) => {
  // 한 번에 입력 10만 토큰 × $2 = 200 크레딧(+출력). 상한 500 → 3번 부른 뒤(약 603) 4번째 호출 전에 멈춘다
  const capped = await runClaudeDraft(t, { turns: 10, usageOf: () => claudeUsage(100_000, 100, 0, 0), jobCap: 500 });
  assert.equal(capped.result.outcome, 'failed');
  assert.match(capped.result.error, /비용 상한\(500 크레딧\)을 넘어 안전하게 멈췄습니다/);
  assert.equal(capped.calls(), 3);
  // 상한이 없으면 끝까지 간다
  const free = await runClaudeDraft(t, { turns: 5, usageOf: () => claudeUsage(100_000, 100, 0, 0) });
  assert.equal(free.result.outcome, 'done');
  assert.equal(free.calls(), 5);
});

test('초안 뒤 다시 재기: 실제로 쓴 코드로 남은 비용을 알리고, 처음 어림이 작았으면 상한을 올린다(내리지는 않는다)', async (t) => {
  const body = Array.from({ length: 400 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  const write = (n) => (n === 1 ? { name: 'write_file', args: { path: 'big.mjs', content: body } } : { name: 'list_files', args: {} });
  // 처음 상한이 1 크레딧뿐: 초안(아주 싸다)은 지나가고, 초안 뒤에 400줄 기준의 남은 예상으로 올린다
  const raised = await runClaudeDraft(t, { turns: 3, usageOf: () => claudeUsage(100, 20, 0, 0), jobCap: 1, mode: 'auto', toolOf: write });
  assert.equal(raised.result.outcome, 'done');
  assert.ok(raised.logs.some((text) => /모드 결정\(0토큰\): 초안이 새로 쓰거나 고친 코드 400줄 · 손댄 코드 파일 1개/.test(text)));
  const rest = raised.logs.find((text) => /^남은 예상\(초안 실측 400줄 · 파일 1개 기준, 0토큰\)/.test(text));
  assert.match(rest, /게이트를 통과하면 0 크레딧 · 실패하면 수정 약 \d+\(많으면 \d+\)\./);
  const up = raised.logs.find((text) => /비용 상한을 1에서 [\d,]+ 크레딧으로 올렸습니다/.test(text));
  assert.ok(up, raised.logs.join('\n'));
  const usage = JSON.parse(readFileSync(path.join(raised.dir, '.orchestra', 'usage.json'), 'utf8'));
  assert.ok(usage.jobCap > 100 && usage.jobCap < 1200, `올린 상한 ${usage.jobCap}`);
  // 처음 상한이 넉넉하면 그대로 둔다
  const kept = await runClaudeDraft(t, { turns: 3, usageOf: () => claudeUsage(100, 20, 0, 0), jobCap: 5000, mode: 'auto', toolOf: write });
  assert.ok(kept.logs.some((text) => /^남은 예상\(/.test(text)) && !kept.logs.some((text) => /상한을 .*올렸습니다/.test(text)));
  assert.equal(JSON.parse(readFileSync(path.join(kept.dir, '.orchestra', 'usage.json'), 'utf8')).jobCap, 5000);
});

test('자동 모드: 화면을 50줄 이상 쓴 초안은 줄 수가 적어도 Draft 모드로 가서 검토를 한 번 받는다. 화면이 없으면 Fast 모드', async (t) => {
  const page = '<!doctype html>\n<html lang="ko"><body>\n' + Array.from({ length: 80 }, (_, i) => `<p id="p${i}" class="row">${'화면에 보이는 긴 문장 '.repeat(8)}${i}</p>`).join('\n') + '\n</body></html>\n';
  const screen = await runClaudeDraft(t, { turns: 2, usageOf: () => claudeUsage(100, 20, 0, 0), mode: 'auto', toolOf: () => ({ name: 'write_file', args: { path: 'index.html', content: page } }) });
  assert.equal(screen.result.outcome, 'done');
  assert.ok(screen.logs.some((text) => /모드 결정\(0토큰\): 초안이 새로 쓰거나 고친 코드 8\d줄 · 손댄 코드 파일 1개 \(기준 화면이 있는 작업 · 50줄 이상\) → Draft 모드/.test(text)), screen.logs.join('\n'));
  assert.ok(screen.logs.some((text) => /^남은 예상\(초안 실측 8\d줄 · 파일 1개 기준, 0토큰\): 검토 약 \d+~\d+ 크레딧\(승인이면 적게\) · 반려되면 수정 약 \d+/.test(text)));
  assert.equal(screen.calls(), 3, '초안 2번 + 검토 1번');
  assert.equal(JSON.parse(readFileSync(path.join(screen.dir, '.orchestra', 'usage.json'), 'utf8')).mode, 'review');
  // 같은 크기의 CLI 코드는 Fast 모드: 검토를 부르지 않는다
  const body = Array.from({ length: 80 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  const cli = await runClaudeDraft(t, { turns: 2, usageOf: () => claudeUsage(100, 20, 0, 0), mode: 'auto', toolOf: () => ({ name: 'write_file', args: { path: 'tool.mjs', content: body } }) });
  assert.ok(cli.logs.some((text) => /화면 없음\) → Fast 모드/.test(text)));
  assert.equal(cli.calls(), 2);
});

test('기존 화면 코드를 고친 작업의 검토: 이번에 손댄 파일을 먼저 붙이고 바뀐 줄을 줄 번호와 함께 알려 준다. 새로 만든 작업에는 그 안내가 없다', async (t) => {
  const old = Array.from({ length: 300 }, (_, i) => `export const old${i} = ${i};`).join('\n') + '\n';
  const edited = old.replace('export const old7 = 7;', 'export const old7 = 70; // 고침') + Array.from({ length: 60 }, (_, i) => `export const visit${i} = ${i};`).join('\n') + '\n';
  const run = await runClaudeDraft(t, { turns: 2, usageOf: () => claudeUsage(100, 20, 0, 0), mode: 'auto',
    files: { 'index.html': '<!doctype html>\n<html><body><p>기존</p></body></html>\n', 'js/domain.js': 'export const rule = 1;\n'.repeat(40), 'js/zz-list.js': old },
    toolOf: () => ({ name: 'write_file', args: { path: 'js/zz-list.js', content: edited } }) });
  assert.equal(run.result.outcome, 'done');
  assert.ok(run.logs.some((text) => /모드 결정\(0토큰\): 초안이 새로 쓰거나 고친 코드 61줄 · 손댄 코드 파일 1개 \(기준 화면이 있는 작업 · 50줄 이상\) → Draft 모드/.test(text)), run.logs.join('\n'));
  assert.ok(run.logs.some((text) => /검토 입력: .*초안 파일 js\/zz-list\.js, .*이번에 바뀐 곳 1개 파일\(먼저 붙임\)/.test(text)));
  const asked = JSON.stringify(run.gateway.requests.filter((r) => r.path.endsWith('/claude/v1/messages/')).at(-1).body);
  assert.match(asked, /## 이번 초안이 바꾼 곳/);
  assert.match(asked, /- js\/zz-list\.js: 기존 파일 · 61줄/);
  assert.match(asked, /8: export const old7 = 70; \/\/ 고침/);
  assert.match(asked, /301: export const visit0 = 0;/);
  assert.ok(asked.indexOf('## 초안 파일: js/zz-list.js') < asked.indexOf('## 초안 파일: js/domain.js'), '손댄 파일이 먼저');
  // 빈 폴더에서 새로 만든 작업
  const page = '<!doctype html>\n<html lang="ko"><body>\n' + Array.from({ length: 80 }, (_, i) => `<p id="p${i}" class="row">${'화면에 보이는 긴 문장 '.repeat(8)}${i}</p>`).join('\n') + '\n</body></html>\n';
  const fresh = await runClaudeDraft(t, { turns: 2, usageOf: () => claudeUsage(100, 20, 0, 0), mode: 'auto', toolOf: () => ({ name: 'write_file', args: { path: 'index.html', content: page } }) });
  assert.ok(!JSON.stringify(fresh.gateway.requests.at(-1).body).includes('이번 초안이 바꾼 곳'));
});

// ---------------------------------------------------------------- 게이트에 알려 주는 "이번 작업의 화면"
test('게이트에 바뀐 파일 전체와 이번 작업의 화면을 알려 준다. 아무것도 바꾸지 않았으면 모델이 마지막으로 읽은 화면을 알려 준다', async (t) => {
  const PASS = { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 리포트', reportPath: null, boardPath: null };
  const run = async (name, handler) => {
    const { dir } = tempDir(t, name);
    fill(dir, { 'index.html': '<h1>예전 결과물</h1>', 'landing.html': '<h1>랜딩</h1>' });
    const gateway = await mockGateway(t, handler);
    const provider = new FactChatProvider({ baseUrl: gateway.url, getKey: () => TEST_KEY });
    const seen = [];
    const gate = { runGate: async ({ pages, changed }) => { seen.push({ pages, changed }); return PASS; }, runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }) };
    const result = await runPipeline({ runId: 'r', request: '랜딩 페이지 만들어줘', mode: 'solo', root: dir, runDir: path.join(dir, '.orchestra', 'runs', 'r'), models: MODELS, provider, gate, emit: () => {} });
    return { seen, result };
  };
  // 읽기만 하고 끝낸 작업: 마지막으로 읽은 화면이 대상이다
  let turn = 0;
  const idle = await run('읽기만', (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    turn += 1;
    if (turn === 1) return toolReply([{ name: 'read_file', args: { path: 'index.html' } }]);
    if (turn === 2) return toolReply([{ name: 'read_file', args: { path: './landing.html' } }]);
    return textReply('landing.html 이 이미 요청대로 있어 바꾸지 않았습니다.');
  });
  assert.deepEqual(idle.seen, [{ pages: ['landing.html'], changed: [] }]);
  assert.deepEqual(idle.result.focusPages, ['landing.html']);
  // 새 페이지를 쓴 작업: 쓴 화면과 바뀐 파일 전체
  let n = 0;
  const made = await run('새로 씀', (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    n += 1;
    if (n === 1) return toolReply([{ name: 'read_file', args: { path: 'index.html' } }, { name: 'write_file', args: { path: 'pricing.html', content: '<link rel="stylesheet" href="pricing.css"><h1>요금</h1>' } }, { name: 'write_file', args: { path: 'pricing.css', content: 'h1{color:red}' } }]);
    return textReply('끝냈습니다.');
  });
  assert.deepEqual(made.seen, [{ pages: ['pricing.html'], changed: ['pricing.css', 'pricing.html'] }]);
});

// ---------------------------------------------------------------- 스킬 글(화면 디자인 · 코드 검토)
const TEST_SKILLS = { design: '# 화면 디자인\n시험용 디자인 지침: 주제에서 출발한다', review: '# 코드 검토\n시험용 검토 지침: 확신 있는 것만 낸다' };
const reviewTextOf = (chat) => chat.body.messages[0].content[0].text;
const skillEvents = (events) => events.filter((e) => e.type === 'skill' && ['frontend-design', 'code-review'].includes(e.name)).map((e) => `${e.id}:${e.name}`);

test('스킬: 빈 폴더의 초안과 화면 작업의 수정 대화 지침에 화면 디자인이, 검토 지시 뒤에 코드 검토가 붙는다(서로 섞이지 않는다)', async (t) => {
  const { by, events, result, dir } = await runMode(t, { mode: 'review', gateScript: [0, 0], skills: TEST_SKILLS });
  assert.equal(result.outcome, 'done');
  assert.equal(result.fix.reason, 'review');
  assert.match(read(dir, '.orchestra/report.md'), /^- 붙인 스킬: 화면 디자인\(초안 · 수정\), 코드 검토\(검토\)$/m, '작업이 끝난 뒤에도 보고서에서 확인할 수 있다');
  assert.deepEqual(JSON.parse(read(dir, '.orchestra/usage.json')).skills, [{ id: 'frontend-design', name: '화면 디자인', roles: ['draft', 'fix'] }, { id: 'code-review', name: '코드 검토', roles: ['review'] }]);
  for (const model of ['draft-model', 'fix-model']) {
    const system = systemOf(by(model)[0]);
    assert.match(system, /^당신은 사용자의 작업 폴더 안에서 일하는 코딩 에이전트입니다/);
    assert.match(system, /## 화면 디자인 스킬 \(skills\/frontend-design\/SKILL\.md\)\n\n# 화면 디자인\n시험용 디자인 지침/, model);
    assert.ok(!system.includes('시험용 검토 지침'), model);
  }
  assert.match(firstText(by('fix-model')[0].body), /^아래 항목만 고쳐줘/, '수정 대화의 첫 글은 그대로');
  const reviewText = reviewTextOf(by('review-model')[0]);
  assert.ok(!reviewText.includes('시험용 디자인 지침'), '검토 호출에는 디자인 스킬을 붙이지 않는다');
  const at = (s) => reviewText.indexOf(s);
  assert.ok(at('최대 6건') >= 0 && at('{"verdict":"approve 또는 reject"') >= 0, '검토 지시(답 형식 · 6건)는 그대로');
  assert.ok(at('{"verdict":"approve","defects":[]}') < at('## 검토 기준 (skills/code-review/SKILL.md)'), '검토 지시 뒤에 붙인다');
  assert.ok(at('시험용 검토 지침') < at('## 사용자의 요청'), '요청과 자료보다 앞');
  assert.deepEqual(skillEvents(events), ['draft:frontend-design', 'review:code-review', 'fix:frontend-design'], '팀 카드의 스킬 목록에 쓴 횟수가 붙는다');
  const logs = events.filter((e) => e.type === 'log').map((e) => e.text);
  assert.equal(logs.filter((text) => text === '지침에 붙인 스킬: 화면 디자인(skills/frontend-design)').length, 2);
  assert.equal(logs.filter((text) => text === '검토 지시에 붙인 스킬: 코드 검토(skills/code-review)').length, 1);

  // 화면 파일이 있는 기존 코드 폴더도 초안에 붙인다
  const web = await runMode(t, { mode: 'solo', gateScript: [0], files: { 'index.html': '<h1>기존</h1>', 'js/app.js': 'console.log(1)' }, skills: TEST_SKILLS });
  assert.match(systemOf(web.by('draft-model')[0]), /시험용 디자인 지침/);
  assert.match(read(web.dir, '.orchestra/report.md'), /^- 붙인 스킬: 화면 디자인\(초안\)$/m, 'Fast 모드: 검토 · 수정이 없으면 초안만');
});

test('스킬: 화면 파일 없이 코드만 있는 폴더(명령줄 프로젝트)는 요청에 "화면"이 있어도 초안에 화면 디자인을 붙이지 않고, 화면이 없는 작업의 수정에도 붙이지 않는다', async (t) => {
  const turns = { 'draft-model': 0, 'fix-model': 0 };
  const handler = (req) => {
    if (!req.path.endsWith('/chat/completions/')) return null;
    const { model } = req.body;
    turns[model] += 1;
    if (turns[model] > 1) return textReply('끝냈습니다.');
    return toolReply([{ name: 'write_file', args: { path: 'tool.mjs', content: model === 'draft-model' ? 'export const sum = (a, b) => a + b;\n' : 'export const sum = (a, b) => Number(a) + Number(b);\n' } }]);
  };
  const { by, events, result, dir } = await runMode(t, { mode: 'solo', gateScript: [1, 0], files: { 'tool.mjs': 'export const sum = 0;\n' }, handler, skills: TEST_SKILLS });
  assert.equal(result.outcome, 'done');
  assert.equal(result.fix?.reason, 'gate', '수정 대화까지 갔다');
  for (const model of ['draft-model', 'fix-model']) assert.doesNotMatch(systemOf(by(model)[0]), /화면 디자인 스킬|시험용 디자인 지침/, model);
  assert.deepEqual(skillEvents(events), []);
  assert.match(read(dir, '.orchestra/report.md'), /^- 붙인 스킬: 없음$/m);
  assert.deepEqual(JSON.parse(read(dir, '.orchestra/usage.json')).skills, []);
  assert.ok(!events.some((e) => e.type === 'log' && /붙인 스킬/.test(e.text)));
});

test('스킬: 파일이 없거나 비면 붙이지 않고 작업을 끝까지 마친다. 앞머리는 빼고, 긴 글은 앞부분만 읽는다', async (t) => {
  const { dir } = tempDir(t, '스킬 없는 앱 폴더');
  mkdirSync(path.join(dir, 'skills', 'code-review'), { recursive: true });
  writeFileSync(path.join(dir, 'skills', 'code-review', 'SKILL.md'), '---\nname: code-review\n---\n\n'); // 앞머리뿐인 빈 글. 화면 디자인 글은 아예 없다
  const none = loadDevSkills(dir);
  assert.deepEqual(none, { design: '', review: '' });
  const { result, by, events, dir: work } = await runMode(t, { mode: 'review', gateScript: [0, 0], skills: none });
  assert.equal(result.outcome, 'done');
  assert.equal(result.fix.reason, 'review');
  for (const model of ['draft-model', 'fix-model']) assert.doesNotMatch(systemOf(by(model)[0]), /화면 디자인 스킬/);
  assert.doesNotMatch(reviewTextOf(by('review-model')[0]), /## 검토 기준/);
  assert.deepEqual(skillEvents(events), []);
  assert.match(read(work, '.orchestra/report.md'), /^- 붙인 스킬: 없음$/m, '검토 · 수정까지 갔어도 스킬 글이 비었으면 없음');
  assert.ok(!events.some((e) => e.type === 'log' && /붙인 스킬/.test(e.text)));

  writeFileSync(path.join(dir, 'long.md'), '﻿---\nname: t\ntitle: 시험\n---\n\n# 제목\n' + '가'.repeat(9000));
  const long = readSkillFile(path.join(dir, 'long.md'));
  assert.ok(long.startsWith('# 제목\n') && long.includes('여기까지만') && long.length < 8100, long.slice(0, 40));
  assert.equal(readSkillFile(path.join(dir, '없음.md')), '');
});

test('앱의 스킬 글: 화면 디자인 · 코드 검토가 앞머리 없이 읽히고, 라이선스 사본이 같은 폴더에 있다', () => {
  const APP = fileURLToPath(new URL('..', import.meta.url));
  const skills = loadDevSkills(APP);
  assert.match(skills.design, /^# 화면 디자인\n/);
  assert.match(skills.design, /화면이 없는 결과물\(명령줄 도구 등\)을 만드는 작업이면 이 글은 따르지 않습니다/);
  assert.match(skills.design, /## 요청이 먼저다\n\n- 요청\(기획서\)이 [^\n]*\n- 시안 이미지가 주어졌으면 그 시안의 색·글꼴·배치를 그대로 따릅니다\. 이 글은 시안에 없는 화면과 상태에만 씁니다\.\n/, '요청 다음이 시안');
  assert.match(skills.review, /^# 코드 검토\n/);
  assert.ok(skills.review.length >= 600 && skills.review.length <= 900, `검토 스킬 본문 ${skills.review.length}자`);
  assert.match(skills.review, /catch/);
  assert.doesNotMatch(skills.review, /verdict|JSON|확신도/, '답의 형식은 검토 지시만 정한다');
  for (const rel of ['skills/frontend-design/LICENSE-frontend-design.txt', 'skills/code-review/LICENSE-claude-plugins-official.txt']) assert.match(readFileSync(path.join(APP, ...rel.split('/')), 'utf8'), /Apache License\s+Version 2\.0/, rel);
});
