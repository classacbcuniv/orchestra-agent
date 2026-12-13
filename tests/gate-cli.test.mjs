// CLI 게이트: 웹 화면이 없는 결과물을 샘플 입력으로 두 번 실행해 본다(모델 호출 없음, 이 PC의 node 로 실제 실행)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { findCliEntry, findEntry, findSampleInputs, runCliGate, runGate, runTests, touchedPages } from '../src/gate.mjs';
import { tempDir } from './helpers.mjs';

function fill(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
const SUM = "import { readFileSync } from 'node:fs';\nconst rows = readFileSync(process.argv[2], 'utf8').trim().split('\\n').slice(1);\nconsole.log('출석 ' + rows.filter((r) => r.endsWith(',O')).length + '명');\n";
const SAMPLE = '이름,출석\n가,O\n나,X\n다,O\n';

test('findCliEntry · findSampleInputs: 진입 파일과 샘플 입력을 폴더 모양만으로 찾는다', (t) => {
  const { dir } = tempDir(t, 'CLI 찾기');
  fill(dir, { 'cli.mjs': 'x', 'helper.mjs': 'x', 'cli.test.mjs': 'x', 'samples/b.csv': 'b', 'samples/a.csv': 'a', 'samples/사진.png': 'p', 'sample-큰.txt': 't', 'README.md': '#' });
  assert.equal(findCliEntry(dir), 'cli.mjs');
  assert.deepEqual(findSampleInputs(dir), ['samples/a.csv', 'samples/b.csv', 'sample-큰.txt']);

  const pkg = tempDir(t, '패키지').dir;
  fill(pkg, { 'package.json': JSON.stringify({ bin: { attend: './src/run.mjs' } }), 'src/run.mjs': 'x', 'index.js': 'x' });
  assert.equal(findCliEntry(pkg), 'src/run.mjs', 'package.json 의 bin 이 먼저');

  const one = tempDir(t, '하나뿐').dir;
  fill(one, { 'attendance.mjs': 'x' });
  assert.equal(findCliEntry(one), 'attendance.mjs');
  const many = tempDir(t, '여럿').dir;
  fill(many, { 'a.mjs': 'x', 'b.mjs': 'x' });
  assert.equal(findCliEntry(many), null, '무엇이 진입 파일인지 알 수 없으면 고르지 않는다');
});

test('CLI 게이트: 샘플 입력으로 두 번 돌려 예외가 없고 출력이 같으면 통과 (한글·공백 경로)', async (t) => {
  const { dir } = tempDir(t, '출석 정리 폴더');
  fill(dir, { 'cli.mjs': SUM, 'samples/출석 1반.csv': SAMPLE });
  const out = path.join(dir, '.orchestra', 'gate-1');
  const result = await runGate({ root: dir, outDir: out }); // index.html 이 없으므로 CLI 게이트로 간다
  assert.equal(result.ran, true);
  assert.equal(result.kind, 'cli');
  assert.equal(result.verdict, 'pass');
  assert.equal(result.exceptions, 0);
  assert.match(result.reportMd, /출석 2명/);
  assert.match(result.reportMd, /판정: 통과/);
  assert.equal(result.boardPath, null);
  assert.ok(existsSync(result.reportPath));
  assert.equal(JSON.parse(readFileSync(path.join(out, 'gate.json'), 'utf8')).entry, 'cli.mjs');
});

test('CLI 게이트: 잡히지 않은 예외와 재실행마다 달라지는 출력은 실패, 스택 없는 종료 코드는 적어만 둔다', async (t) => {
  const crash = tempDir(t, '예외').dir;
  fill(crash, { 'cli.mjs': "const rows = null;\nconsole.log(rows.length);\n", 'samples/a.csv': SAMPLE });
  const crashed = await runCliGate({ root: crash, outDir: path.join(crash, '.orchestra', 'g') });
  assert.equal(crashed.verdict, 'fail');
  assert.equal(crashed.exceptions, 1);
  assert.match(crashed.reportMd, /잡히지 않은 예외로 끝났습니다: TypeError/);

  const flaky = tempDir(t, '불일치').dir;
  fill(flaky, { 'main.mjs': "console.log(process.hrtime.bigint().toString());\n", 'samples/a.csv': SAMPLE });
  const unstable = await runCliGate({ root: flaky, outDir: path.join(flaky, '.orchestra', 'g') });
  assert.equal(unstable.verdict, 'fail');
  assert.match(unstable.reportMd, /같은 입력을 두 번 돌렸는데 출력이 다릅니다/);

  const usage = tempDir(t, '사용법').dir;
  fill(usage, { 'cli.mjs': "console.error('사용법: cli <입력> <출력>');\nprocess.exit(2);\n" });
  const polite = await runCliGate({ root: usage, outDir: path.join(usage, '.orchestra', 'g') });
  assert.equal(polite.verdict, 'pass', '스택 추적 없이 끝난 것은 판정에 넣지 않는다');
  assert.match(polite.problems[0], /종료 코드 2/);
  assert.match(polite.reportMd, /찾지 못해 입력 없이 실행/);
});

test('CLI 게이트: 끝나지 않는 프로그램은 멈추고 적어만 둔다. 실행할 것이 없으면 건너뛴다', async (t) => {
  const hang = tempDir(t, '서버').dir;
  fill(hang, { 'app.mjs': 'setInterval(() => {}, 1000);\n' });
  const slow = await runCliGate({ root: hang, outDir: path.join(hang, '.orchestra', 'g'), timeoutMs: 700 });
  assert.equal(slow.verdict, 'pass');
  assert.match(slow.problems[0], /끝나지 않아 멈췄습니다/);

  const empty = tempDir(t, '빈 폴더').dir;
  mkdirSync(empty, { recursive: true });
  const none = await runGate({ root: empty, outDir: path.join(empty, '.orchestra', 'g') });
  assert.equal(none.ran, false);
  assert.equal(none.verdict, 'skipped');
  assert.match(none.reason, /웹 화면\(index\.html\)도, 실행해 볼 CLI 진입 파일도 찾지 못했습니다/);
});

test('시험 실행: 끝나지 않는 시험 파일은 시간 상한에서 자식 프로세스까지 멈추고 실패로 센다', async (t) => {
  const root = tempDir(t, '안 끝나는 시험').dir;
  // node --test 는 파일마다 프로세스를 따로 띄운다. 그 프로세스가 살아 있으면 예전에는 결과를 영영 기다렸다.
  fill(root, { 'tests/hang.test.mjs': "import test from 'node:test';\nsetInterval(() => {}, 1000);\ntest('끝나지 않음', async () => { await new Promise(() => {}); });\n" });
  const started = Date.now();
  const result = await runTests({ root, timeoutMs: 2500 });
  assert.ok(Date.now() - started < 15000, `제때 돌아온다(${Date.now() - started}ms)`);
  assert.equal(result.ran, true);
  assert.ok(result.failures >= 1);
  assert.match(result.output, /시간 상한에 걸려 시험을 멈춤/);
});

test('touchedPages: 이번 작업이 손댄 HTML 가운데 첫 화면이 아닌 페이지만, 열 수 있는 주소로 고른다', (t) => {
  const { dir } = tempDir(t, '기존 앱 폴더');
  fill(dir, { 'index.html': 'a', 'graph 3d.html': 'b', 'pages/도움말.html': 'c', 'css/app.css': 'd', 'design/시안.html': 'e', 'tests/fixture.html': 'f', '.orchestra/x.html': 'g', 'a.html': '1', 'b.html': '2' });
  const entry = findEntry(dir);
  assert.equal(entry.rel, 'index.html');
  assert.deepEqual(touchedPages(dir, entry, ['css/app.css', 'index.html', 'graph 3d.html', 'pages/도움말.html', 'design/시안.html', 'tests/fixture.html', '.orchestra/x.html', '../밖.html', '없는.html', 'graph 3d.html']),
    [{ rel: 'graph 3d.html', label: 'graph 3d.html', page: '/graph%203d.html' }, { rel: 'pages/도움말.html', label: 'pages/도움말.html', page: '/pages/' + encodeURIComponent('도움말.html') }],
    '첫 화면 · 화면이 아닌 파일 · 읽기 전용 폴더 · 폴더 밖 · 없는 파일 · 중복은 뺀다');
  assert.equal(touchedPages(dir, entry, ['a.html', 'b.html', 'graph 3d.html', 'pages/도움말.html']).length, 3, '많아도 3개까지만 더 본다');
  assert.deepEqual(touchedPages(dir, entry, []), []);

  const pub = tempDir(t, 'public 아래 앱').dir;
  fill(pub, { 'public/index.html': 'a', 'public/report.html': 'b', 'notes.html': 'c' });
  const e2 = findEntry(pub);
  assert.deepEqual(touchedPages(pub, e2, ['public/report.html', 'public/index.html', 'notes.html']), [{ rel: 'public/report.html', label: 'report.html', page: '/report.html' }], '내보내는 폴더(public) 밖의 페이지는 열 수 없어 뺀다');
});
