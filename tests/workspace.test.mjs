// 작업 폴더: 경로 정규화, 검증, 기억, 그리고 서버의 폴더 전환(차단·리셋·재로딩)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { measureFolder } from '../src/checkpoint.mjs';
import { WorkspaceError, WorkspaceStore, assertUsableFolder, listFiles, normalizeFolderPath } from '../src/workspace.mjs';
import { TEST_KEY, claudeText, claudeTools, isModelCall, mockGateway, tempDir, textReply } from './helpers.mjs';

const win = { platform: 'win32' };
const fails = (fn, code) => assert.throws(fn, (error) => error instanceof WorkspaceError && error.code === code);

test('normalizeFolderPath: Windows 절대 경로로 정규화한다 (한글·공백·슬래시·따옴표·끝 구분자)', () => {
  assert.equal(normalizeFolderPath('C:\\작업\\내 프로젝트', win), 'C:\\작업\\내 프로젝트');
  assert.equal(normalizeFolderPath('  "c:/작업/내 프로젝트/"  ', win), 'C:\\작업\\내 프로젝트');
  assert.equal(normalizeFolderPath('C:\\작업\\.\\하위\\..\\내 프로젝트\\\\', win), 'C:\\작업\\내 프로젝트');
  assert.equal(normalizeFolderPath("'D:\\a b\\c'", win), 'D:\\a b\\c');
  assert.equal(normalizeFolderPath('\\\\server\\share\\폴더\\', win), '\\\\server\\share\\폴더');
});

test('normalizeFolderPath: 빈 값·상대 경로·드라이브 루트는 받지 않는다', () => {
  fails(() => normalizeFolderPath('', win), 'empty');
  fails(() => normalizeFolderPath('   ', win), 'empty');
  fails(() => normalizeFolderPath('작업\\프로젝트', win), 'not_absolute');
  fails(() => normalizeFolderPath('./프로젝트', win), 'not_absolute');
  fails(() => normalizeFolderPath('C:프로젝트', win), 'not_absolute');
  fails(() => normalizeFolderPath('C:\\', win), 'drive_root');
  fails(() => normalizeFolderPath('C:\\작업\\..', win), 'drive_root');
  assert.match((() => { try { normalizeFolderPath('프로젝트', win); } catch (e) { return e.message; } })(), /전체 경로/);
});

test('assertUsableFolder: 없는 폴더·파일·앱 폴더를 거른다', (t) => {
  const { base, dir } = tempDir(t, '검증 폴더');
  mkdirSync(dir, { recursive: true });
  const file = path.join(base, '파일.txt');
  writeFileSync(file, 'x');
  assert.equal(assertUsableFolder(dir), dir);
  fails(() => assertUsableFolder(path.join(base, '없는 폴더')), 'not_found');
  fails(() => assertUsableFolder(file), 'not_dir');
  fails(() => assertUsableFolder(dir, { appRoot: dir }), 'app_folder');
  fails(() => assertUsableFolder(base, { appRoot: dir }), 'app_folder');
  fails(() => assertUsableFolder(dir, { appRoot: base }), 'app_folder');
  assert.deepEqual(listFiles(dir).files, [], '쓰기 확인용 파일이 남지 않는다');
});

test('WorkspaceStore: 마지막 폴더를 기억하고, 사라진 폴더는 설정 안 됨으로 돌린다', (t) => {
  const { base } = tempDir(t);
  const a = path.join(base, '첫째 폴더'); const b = path.join(base, '둘째 폴더');
  mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true });
  const configFile = path.join(base, 'data', 'config.json');
  const store = new WorkspaceStore({ configFile });
  assert.equal(store.get(), null);
  store.set(a); store.set(`"${b}\\"`);
  assert.equal(store.get(), b);
  assert.deepEqual(store.info().recent, [b, a]);

  const again = new WorkspaceStore({ configFile });
  assert.equal(again.get(), b, '다시 켜도 마지막 폴더가 유지된다');
  assert.throws(() => again.set(path.join(base, '없는 폴더')), WorkspaceError);
  assert.equal(again.get(), b, '실패한 전환은 지금 폴더를 바꾸지 않는다');

  writeFileSync(configFile, JSON.stringify({ workspace: path.join(base, '지워진 폴더'), recent: [] }));
  const gone = new WorkspaceStore({ configFile });
  assert.equal(gone.get(), null);
  assert.match(gone.info().notice, /열 수 없습니다/);
});

test('listFiles: 숨은 폴더를 빼고, .orchestra 는 최신 결과 파일만 보여 준다', (t) => {
  const { dir } = tempDir(t);
  for (const rel of ['index.html', 'js/app.js', '.git/config', 'node_modules/a/i.js', '.orchestra/report.md', '.orchestra/usage.json', '.orchestra/runs/r1/plan.md']) {
    const file = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'x');
  }
  assert.deepEqual(listFiles(dir).files.sort(), ['.orchestra/report.md', '.orchestra/usage.json', 'index.html', 'js/app.js']);
});

// ---------------------------------------------------------------- 서버를 거친 폴더 전환
async function startApp(t, { gatewayHandler, gate, workspaceLimit } = {}) {
  const { base } = tempDir(t, 'app');
  const appRoot = path.join(base, '앱 폴더');
  mkdirSync(path.join(appRoot, 'data'), { recursive: true });
  writeFileSync(path.join(appRoot, 'data', 'prefs.json'), '{"liveGate":false}'); // 기본은 켜짐이다. 시험 도중 보이는 창이 뜨지 않게 꺼 둔 설정에서 시작한다
  writeFileSync(path.join(appRoot, 'pricing.json'), readFileSync(new URL('../pricing.json', import.meta.url)));
  const gateway = await mockGateway(t, gatewayHandler || ((req) => (req.path.endsWith('/models/') ? { status: 200, json: { data: [{ id: 'm' }] } } : textReply('끝'))));
  const opened = [];
  const openedUrls = [];
  const options = { openUrl: (url) => { openedUrls.push(url); return true; }, openFolder: (folder) => { opened.push(folder); return true; }, appRoot, dataDir: path.join(appRoot, 'data'), envFile: path.join(appRoot, '.env'), publicDir: path.join(appRoot, 'public'), baseUrl: gateway.url, port: 0, pickFolder: async () => null };
  if (gate) options.gate = gate;
  if (workspaceLimit) options.workspaceLimit = workspaceLimit;
  const make = async () => {
    const app = createApp(options);
    const port = await app.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const call = async (method, route, body) => {
      const res = await fetch(url + route, { method, headers: method === 'POST' ? { 'content-type': 'application/json' } : {}, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
      return { status: res.status, data: await res.json() };
    };
    return { app, url, call };
  };
  const first = await make();
  t.after(() => first.app.close());
  const ws = (name) => { const dir = path.join(base, name); mkdirSync(dir, { recursive: true }); return dir; };
  return { ...first, base, appRoot, gateway, ws, make, options, opened, openedUrls };
}

function openEvents(url) {
  const events = [];
  const controller = new AbortController();
  let ended = false;
  const done = (async () => {
    const res = await fetch(`${url}/api/events`, { signal: controller.signal });
    const decoder = new TextDecoder(); let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
        const name = (block.match(/^event: (.*)$/m) || [])[1]; const data = (block.match(/^data: (.*)$/m) || [])[1];
        if (name) events.push({ name, data: data ? JSON.parse(data) : null });
      }
    }
    ended = true;
  })().catch(() => { ended = true; });
  return { events, close: () => controller.abort(), done, isEnded: () => ended };
}
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

test('서버: 작업 폴더가 없으면 안내하고 실행을 막는다', async (t) => {
  const { call } = await startApp(t);
  const state = (await call('GET', '/api/state')).data;
  assert.equal(state.workspace.path, null);
  const route = await call('POST', '/api/route', { request: '화면 만들어줘' });
  assert.equal(route.status, 409);
  assert.equal(route.data.code, 'no_workspace');
  assert.match(route.data.message, /먼저 작업 폴더를 선택\(설정\)해 주세요/);
  const job = await call('POST', '/api/job', { request: '화면 만들어줘', mode: 'review' });
  assert.equal(job.status, 409);
  assert.equal(job.data.code, 'no_workspace');
});

test('서버: 폴더 전환은 경로를 정규화·검증하고, 실패하면 지금 폴더를 그대로 둔다', async (t) => {
  const { call, ws, base, appRoot } = await startApp(t);
  const a = ws('첫째 작업 폴더');
  const ok = await call('POST', '/api/workspace', { path: `  "${a.replace(/\\/g, '/')}/"  ` });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.path, a);
  assert.equal(ok.data.state.workspace.name, '첫째 작업 폴더');

  for (const [input, code] of [['', 'empty'], ['상대\\경로', 'not_absolute'], [path.join(base, '없는 폴더'), 'not_found'], [appRoot, 'app_folder'], ['C:\\', 'drive_root']]) {
    const bad = await call('POST', '/api/workspace', { path: input });
    assert.equal(bad.status, 400, input);
    assert.equal(bad.data.code, code, input);
    assert.match(bad.data.message, /[가-힣]/);
  }
  assert.equal((await call('GET', '/api/state')).data.workspace.path, a);
});

test('서버: 전환하면 이벤트 스트림을 닫고(epoch 증가) 로그·작업·트리를 비운 새 상태를 준다. 새로고침·재시작에도 유지된다', async (t) => {
  const { call, url, ws, make } = await startApp(t);
  const a = ws('폴더 A'); const b = ws('폴더 B');
  writeFileSync(path.join(a, 'a-only.txt'), 'a'); writeFileSync(path.join(b, 'b-only.txt'), 'b');
  const first = (await call('POST', '/api/workspace', { path: a })).data.state;
  assert.deepEqual(first.tree.files, ['a-only.txt']);

  const stream = openEvents(url);
  assert.ok(await until(() => stream.events.some((e) => e.name === 'hello')));
  const switched = (await call('POST', '/api/workspace', { path: b })).data.state;
  assert.equal(switched.epoch, first.epoch + 1);
  assert.equal(switched.workspace.path, b);
  assert.deepEqual(switched.tree.files, ['b-only.txt'], '새 폴더의 트리를 바로 읽는다');
  assert.deepEqual(switched.logs, []);
  assert.equal(switched.job, null);
  assert.ok(await until(() => stream.isEnded()), '옛 스트림은 서버가 닫는다');
  assert.equal(stream.events.at(-1).name, 'reset');
  assert.equal(stream.events.at(-1).data.epoch, switched.epoch);

  // 옛 화면(옛 epoch)이 보낸 요청은 받지 않는다
  const stale = await call('POST', '/api/route', { request: '화면', epoch: first.epoch });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'stale');

  // 새로고침(상태 다시 읽기)과 앱 재시작 뒤에도 마지막 폴더
  assert.equal((await call('GET', '/api/state')).data.workspace.path, b);
  const second = await make();
  t.after(() => second.app.close());
  const restored = (await second.call('GET', '/api/state')).data;
  assert.equal(restored.workspace.path, b);
  assert.deepEqual(restored.workspace.recent, [b, a]);
});

test('서버: 진행 중인 작업이 있으면 전환을 막고, force 면 중지한 뒤 깨끗이 전환한다', async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const gate = { runGate: async () => ({ ran: false, verdict: 'skipped', exceptions: null, problems: [], dead: 0, views: [], reportMd: '', reportPath: null, boardPath: null, reason: '시험' }), runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }) };
  const { call, ws, app } = await startApp(t, { gate, gatewayHandler: async (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    await held; // 모델이 답하지 않고 붙들고 있는 상황
    return textReply('늦은 답');
  } });
  t.after(() => release());
  const a = ws('작업 중 폴더'); const b = ws('옮겨 갈 폴더');
  await call('POST', '/api/workspace', { path: a });
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY })).data.ok, true);
  const started = await call('POST', '/api/job', { request: '오래 걸리는 작업', mode: 'solo' });
  assert.equal(started.status, 200);
  assert.equal(app.job.status, 'running');

  const blocked = await call('POST', '/api/workspace', { path: b });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'busy');
  assert.match(blocked.data.message, /진행 중인 작업이 있습니다/);
  assert.equal((await call('GET', '/api/state')).data.workspace.path, a, '막힌 전환은 폴더를 바꾸지 않는다');
  assert.equal((await call('POST', '/api/job', { request: '또 하나', mode: 'solo' })).data.code, 'busy');

  const forced = await call('POST', '/api/workspace', { path: b, force: true });
  assert.equal(forced.status, 200);
  assert.equal(forced.data.state.workspace.path, b);
  assert.equal(forced.data.state.job, null);
  assert.deepEqual(forced.data.state.logs, []);
  assert.ok(forced.data.state.agents.every((agent) => !agent.working));
  assert.ok(existsSync(path.join(a, '.orchestra', 'report.md')), '중지된 작업도 보고서를 남긴다');
  assert.match(readFileSync(path.join(a, '.orchestra', 'report.md'), 'utf8'), /결과: \*\*중지\*\*/);
  assert.equal(existsSync(path.join(b, '.orchestra')), false, '옛 작업의 흔적이 새 폴더로 넘어가지 않는다');
});

test('서버: 모드와 초안 모델을 받아 작업을 돌리고, 요약에 검토 결과를 담는다. 잘못된 값은 받지 않는다', async (t) => {
  const gate = {
    runGate: async ({ outDir }) => { mkdirSync(outDir, { recursive: true }); return { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 자동 점검 리포트', reportPath: null, boardPath: null }; },
    runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }),
  };
  const { call, ws, app, gateway } = await startApp(t, { gate, gatewayHandler: (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    if (!isModelCall(req)) return { status: 404, json: {} }; // 잔액·사용량 조회 같은 것
    if (req.body.model === 'claude-opus-5-5') return claudeText('{"verdict":"approve","defects":[]}');
    if (req.path.endsWith('/claude/v1/messages/')) return claudeText('만들었습니다.');
    return textReply('만들었습니다.');
  } });
  const a = ws('모드 시험 폴더');
  await call('POST', '/api/workspace', { path: a });
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY })).data.ok, true);

  const badMode = await call('POST', '/api/job', { request: '화면', mode: 'plan' });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.data.code, 'bad_mode');
  assert.equal((await call('POST', '/api/job', { request: '화면', mode: 'solo', draft: 'fable' })).data.code, 'bad_draft');

  const route = (await call('POST', '/api/route', { request: '화면 만들어줘' })).data.route;
  assert.equal(route.recommended, 'auto');
  assert.equal(route.draft, 'standard');
  assert.deepEqual(route.routes.map((r) => r.id), ['auto', 'solo', 'review']);

  const started = await call('POST', '/api/job', { request: '화면 만들어줘', mode: 'review', draft: 'design' });
  assert.equal(started.status, 200);
  assert.equal(started.data.job.mode, 'review');
  assert.deepEqual(started.data.job.draft, { id: 'design', name: '시안 초안 모델', model: 'gemini-4-hydrogen', effort: 'high' });
  assert.deepEqual(started.data.job.stages.map((s) => s.label), ['목표·라우팅', '초안', '게이트·검토', '수정·회귀 게이트']);
  await app.wait();

  const state = (await call('GET', '/api/state')).data;
  assert.equal(state.job.status, 'done');
  assert.equal(state.job.summary.verdict, 'approve');
  assert.equal(state.job.summary.fixed, null);
  assert.deepEqual(state.job.stages.map((s) => s.state), ['done', 'done', 'done', 'skipped']);
  assert.ok(state.agents.every((agent) => !agent.working));
  assert.equal(state.agents[0].detail, 'gemini-4-hydrogen', '초안 카드는 이번 작업의 초안 모델을 보여 준다');
  assert.ok(state.logs.some((row) => /Draft 모드.*사용자가 바꿈/.test(row.text) && /시안 초안 모델.*사용자가 바꿈/.test(row.text)));
  const chats = gateway.requests.filter(isModelCall);
  assert.deepEqual(chats.map((r) => `${r.path.endsWith('/claude/v1/messages/') ? 'messages' : 'chat'}:${r.body.model}:${r.body.reasoning_effort || r.body.output_config?.effort}`), ['chat:gemini-4-hydrogen:high', 'messages:claude-opus-5-5:high'], '초안 1턴 + 검토 1회. 승인이라 수정 모델은 부르지 않는다');
  const report = readFileSync(path.join(a, '.orchestra', 'report.md'), 'utf8');
  assert.match(report, /검토 결과: 승인/);
  assert.match(report, /초안: 시안 초안 모델 gemini-4-hydrogen \(high\) · 사용자가 바꿈/);
  assert.equal(state.history[0].outcome, 'done');

  // 자동: 초안 뒤에 스크립트가 작업량을 재서 모드를 정하고, 화면의 단계 이름도 그 모드로 바뀐다
  const auto = await call('POST', '/api/job', { request: '화면 만들어줘', mode: 'auto' });
  assert.equal(auto.status, 200);
  assert.deepEqual([auto.data.job.mode, auto.data.job.modeName], ['auto', '자동']);
  await app.wait();
  const after = (await call('GET', '/api/state')).data;
  assert.equal(after.job.status, 'done');
  assert.deepEqual([after.job.mode, after.job.modeName], ['solo', 'Fast 모드'], '초안이 쓴 코드가 없어 Fast 모드로 정해진다');
  assert.equal(after.job.modeDecision.mode, 'solo');
  assert.deepEqual(after.job.stages.map((s) => s.label), ['목표·라우팅', '초안', '게이트', '수정·회귀 게이트']);
  assert.ok(after.logs.some((row) => /모드: 자동/.test(row.text)) && after.logs.some((row) => /모드 결정\(0토큰\): .*→ Fast 모드/.test(row.text)));
  assert.equal(gateway.requests.filter((r) => isModelCall(r) && r.body.model === 'claude-opus-5-5').length, 1, '자동이 Fast 로 정하면 검토 모델을 더 부르지 않는다');
});

test('서버: 첫 화면은 그대로 두고 다른 HTML 페이지를 새로 만든 작업은, 게이트에 그 페이지를 알리고 [결과 보기]도 그 페이지를 연다', async (t) => {
  const seen = [];
  const gate = {
    runGate: async ({ outDir, pages }) => { seen.push(pages); mkdirSync(outDir, { recursive: true }); return { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 자동 점검 리포트', reportPath: null, boardPath: null }; },
    runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }),
  };
  let turn = 0;
  const { call, ws, app, openedUrls } = await startApp(t, { gate, gatewayHandler: (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    if (!isModelCall(req)) return textReply('끝');
    turn += 1;
    return turn === 1 ? claudeTools([{ name: 'write_file', args: { path: 'graph 3d.html', content: '<!doctype html><title>그래프</title><canvas></canvas>' } }]) : claudeText('만들었습니다.');
  } });
  const a = ws('기존 앱이 있는 폴더');
  writeFileSync(path.join(a, 'index.html'), '<!doctype html><title>기존 앱</title><h1>기존 앱</h1>');
  await call('POST', '/api/workspace', { path: a });
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY })).data.ok, true);
  assert.equal((await call('GET', '/api/state')).data.result.entry, 'index.html', '작업 전에는 첫 화면을 연다');

  assert.equal((await call('POST', '/api/job', { request: '그래프 페이지 하나 만들어줘', mode: 'solo' })).status, 200);
  await app.wait();
  assert.deepEqual(seen, [['graph 3d.html']], '게이트는 이번에 새로 만든 페이지를 받는다');
  const state = (await call('GET', '/api/state')).data;
  assert.equal(state.job.status, 'done');
  assert.equal(state.result.entry, 'graph 3d.html');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(openedUrls.length, 1, '작업이 끝나면 결과물을 스스로 한 번 연다');
  assert.match(openedUrls[0], /^http:\/\/127\.0\.0\.1:\d+\/graph%203d\.html$/);
  const opened = await call('POST', '/api/result/open');
  assert.match(opened.data.url, /\/graph%203d\.html$/);
  assert.match(await (await fetch(opened.data.url)).text(), /그래프/);

  const b = ws('다른 폴더');
  writeFileSync(path.join(b, 'index.html'), '<!doctype html><title>다른 앱</title>');
  await call('POST', '/api/workspace', { path: b });
  assert.equal((await call('GET', '/api/state')).data.result.entry, 'index.html', '폴더를 바꾸면 앞 작업의 페이지를 끌고 가지 않는다');
});

test('서버: [열기]는 지금 작업 폴더만 탐색기로 연다(경로를 받지 않는다). 팀 카드에는 모델 로고 이름이 들어 있다', async (t) => {
  const { call, ws, opened } = await startApp(t);
  const none = await call('POST', '/api/workspace/open', { path: 'C:\\Windows' });
  assert.equal(none.status, 409);
  assert.equal(none.data.code, 'no_workspace');
  const a = ws('열어 볼 폴더');
  await call('POST', '/api/workspace', { path: a });
  assert.equal((await call('POST', '/api/workspace/open', { path: 'C:\\Windows' })).status, 200);
  assert.deepEqual(opened, [a], '요청에 실린 경로는 무시하고 작업 폴더만 연다');
  const agents = (await call('GET', '/api/state')).data.agents;
  assert.deepEqual(agents.map((x) => [x.id, x.logo ?? null]), [['draft', 'claude'], ['review', 'claude'], ['fix', 'claude'], ['gate', null]]);
});

test('서버: AUTO_OPEN_RESULT=off 면 작업이 끝나도 결과물을 스스로 열지 않는다', async (t) => {
  let turn = 0;
  const gate = {
    runGate: async ({ outDir }) => { mkdirSync(outDir, { recursive: true }); return { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 자동 점검 리포트', reportPath: null, boardPath: null }; },
    runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }),
  };
  const { make, ws, options, openedUrls } = await startApp(t, { gate, gatewayHandler: (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    if (!isModelCall(req)) return textReply('끝');
    turn += 1;
    return turn === 1 ? claudeTools([{ name: 'write_file', args: { path: 'index.html', content: '<!doctype html><title>새 앱</title>' } }]) : claudeText('만들었습니다.');
  } });
  writeFileSync(options.envFile, 'AUTO_OPEN_RESULT=off\n');
  const second = await make();
  t.after(() => second.app.close());
  await second.call('POST', '/api/workspace', { path: ws('빈 폴더') });
  assert.equal((await second.call('POST', '/api/key', { key: TEST_KEY })).data.ok, true);
  assert.equal((await second.call('POST', '/api/job', { request: '페이지 하나 만들어줘', mode: 'solo' })).status, 200);
  await second.app.wait();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await second.call('GET', '/api/state')).data.job.status, 'done');
  assert.deepEqual(openedUrls, []);
});

test('서버: 라이브 게이트 토글은 저장되어 다시 켜도 이어지고, 켜져 있으면 게이트를 보이는 창으로 부른다', async (t) => {
  const seen = []; const anchors = [];
  const gate = {
    runGate: async ({ outDir, live, anchorPid }) => { seen.push(live); anchors.push(anchorPid); mkdirSync(outDir, { recursive: true }); return { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 자동 점검 리포트', reportPath: null, boardPath: null }; },
    runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }),
  };
  let turn = 0;
  const { call, ws, app, make, appRoot } = await startApp(t, { gate, gatewayHandler: (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    if (!isModelCall(req)) return textReply('끝');
    turn += 1;
    return turn % 2 === 1 ? claudeTools([{ name: 'write_file', args: { path: `page${turn}.html`, content: '<!doctype html><title>t</title>' } }]) : claudeText('만들었습니다.');
  } });
  const gateCard = async (c) => (await c('GET', '/api/state')).data.agents.find((a) => a.id === 'gate');
  const first = (await call('GET', '/api/state')).data;
  assert.deepEqual(first.prefs, { liveGate: false, theme: 'light', onboarded: false }, '저장해 둔 대로 꺼짐');
  assert.doesNotMatch((await gateCard(call)).detail, /라이브/);
  assert.equal((await call('POST', '/api/prefs', { liveGate: 'yes' })).status, 400, '참 · 거짓만 받는다');
  assert.equal((await call('POST', '/api/prefs', {})).status, 400);

  await call('POST', '/api/workspace', { path: ws('폴더') });
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY })).data.ok, true);
  assert.equal((await call('POST', '/api/job', { request: '페이지 만들어줘', mode: 'solo' })).status, 200);
  await app.wait();
  assert.deepEqual(seen, [false], '꺼져 있으면 숨은 창');

  const on = await call('POST', '/api/prefs', { liveGate: true });
  assert.deepEqual(on.data.prefs, { liveGate: true, theme: 'light', onboarded: false });
  assert.equal((await gateCard(call)).detail, '모델 호출 없음', '팀 카드에는 라이브 여부를 적지 않는다(위쪽 스위치가 보여 준다)');
  assert.deepEqual(JSON.parse(readFileSync(path.join(appRoot, 'data', 'prefs.json'), 'utf8')), { liveGate: true, theme: 'light', onboarded: false });
  assert.equal((await call('POST', '/api/job', { request: '페이지 하나 더 만들어줘', mode: 'solo' })).status, 200);
  await app.wait();
  assert.deepEqual(seen, [false, true], '켜면 다음 점검부터 보이는 창');
  assert.deepEqual(anchors, [0, 0], '앱 창(exe)이 띄운 것이 아니면 기준 창 없이 부른다');

  // 다시 켠 앱도 설정을 이어받는다
  const again = await make();
  t.after(() => again.app.close());
  assert.deepEqual((await again.call('GET', '/api/state')).data.prefs, { liveGate: true, theme: 'light', onboarded: false });
});

test('서버: 작업이 도는 동안에는 라이브 게이트를 바꿀 수 없고, 끝나면 다시 바꿀 수 있다. 화면 색은 언제든 바꾼다', async (t) => {
  const during = {}; const hold = {};
  const gate = {
    runGate: async ({ outDir, live }) => {
      mkdirSync(outDir, { recursive: true });
      during.live = live;
      during.flip = await hold.call('POST', '/api/prefs', { liveGate: !live });
      during.same = await hold.call('POST', '/api/prefs', { liveGate: live });
      during.theme = await hold.call('POST', '/api/prefs', { theme: 'dark' });
      during.prefs = (await hold.call('GET', '/api/state')).data.prefs;
      return { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 자동 점검 리포트', reportPath: null, boardPath: null };
    },
    runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }),
  };
  let turn = 0;
  const { call, ws, app } = await startApp(t, { gate, gatewayHandler: (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    if (!isModelCall(req)) return textReply('끝');
    turn += 1;
    return turn === 1 ? claudeTools([{ name: 'write_file', args: { path: 'index.html', content: '<!doctype html><title>t</title>' } }]) : claudeText('만들었습니다.');
  } });
  hold.call = call;
  await call('POST', '/api/workspace', { path: ws('폴더') });
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY })).data.ok, true);
  assert.equal((await call('POST', '/api/job', { request: '페이지 만들어줘', mode: 'solo' })).status, 200);
  await app.wait();
  assert.equal(during.live, false);
  assert.equal(during.flip.status, 409, '작업 중에는 바꾸지 못한다');
  assert.equal(during.flip.data.code, 'busy');
  assert.match(during.flip.data.message, /작업이 진행 중일 때는 라이브 게이트를 바꿀 수 없습니다/);
  assert.equal(during.same.status, 200, '같은 값으로 다시 보내는 것은 막지 않는다');
  assert.equal(during.theme.status, 200, '화면 색은 작업 중에도 바꾼다');
  assert.deepEqual(during.prefs, { liveGate: false, theme: 'dark', onboarded: false });
  assert.deepEqual((await call('POST', '/api/prefs', { liveGate: true })).data.prefs, { liveGate: true, theme: 'dark', onboarded: false }, '끝나면 바꿀 수 있다');
});

test('서버: 끝난 작업은 작업 전 상태로 되돌릴 수 있다. 새로 생긴 파일은 지우고 고친 파일은 되살린다(진행 중에는 막는다)', async (t) => {
  let release; const hold = new Promise((resolve) => { release = resolve; });
  const gate = {
    runGate: async ({ outDir }) => { await hold; mkdirSync(outDir, { recursive: true }); return { ran: true, kind: 'web', verdict: 'pass', exceptions: 0, problems: [], dead: 0, views: ['첫 화면'], reportMd: '# 자동 점검 리포트', reportPath: null, boardPath: null }; },
    runTests: async () => ({ ran: false, failures: 0, passed: 0, total: 0, output: '', files: 0 }),
  };
  let turn = 0;
  const { call, ws, app } = await startApp(t, { gate, gatewayHandler: (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [] } };
    if (!isModelCall(req)) return { status: 404, json: {} };
    turn += 1;
    return turn === 1 ? claudeTools([{ name: 'write_file', args: { path: 'index.html', content: '<!doctype html><title>새로 만든 것</title>' } }, { name: 'write_file', args: { path: 'memo.txt', content: '고쳐 쓴 메모' } }]) : claudeText('만들었습니다.');
  } });
  const root = ws('되돌리기 폴더');
  writeFileSync(path.join(root, 'memo.txt'), '원래 메모');
  writeFileSync(path.join(root, 'keep.txt'), '그대로');
  await call('POST', '/api/workspace', { path: root });
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY })).data.ok, true);
  assert.equal((await call('POST', '/api/job/undo', {})).data.code, 'no_undo', '작업이 없으면 되돌릴 것도 없다');

  const started = await call('POST', '/api/job', { request: '첫 화면 만들어줘', mode: 'solo' });
  assert.equal(started.status, 200);
  assert.deepEqual(started.data.job.undo, { available: true, done: false });
  assert.equal((await call('POST', '/api/job/undo', {})).data.code, 'busy', '진행 중에는 막는다');
  release(); await app.wait();

  const done = (await call('GET', '/api/state')).data;
  assert.equal(done.job.status, 'done');
  assert.equal(readFileSync(path.join(root, 'memo.txt'), 'utf8'), '고쳐 쓴 메모');
  assert.ok(existsSync(path.join(root, 'index.html')));
  assert.equal(done.history[0].request, '첫 화면 만들어줘', '지난 작업에 요청 원문이 남는다');
  assert.ok(done.history[0].endedAt);

  const undo = await call('POST', '/api/job/undo', {});
  assert.equal(undo.status, 200);
  assert.deepEqual([undo.data.restored, undo.data.removed], [['memo.txt'], ['index.html']]);
  assert.equal(readFileSync(path.join(root, 'memo.txt'), 'utf8'), '원래 메모');
  assert.equal(readFileSync(path.join(root, 'keep.txt'), 'utf8'), '그대로');
  assert.equal(existsSync(path.join(root, 'index.html')), false);
  const after = (await call('GET', '/api/state')).data;
  assert.deepEqual(after.job.undo, { available: false, done: true, restored: 1, removed: 1 });
  assert.deepEqual(after.tree.changes, {}, '되돌린 뒤에는 바뀐 파일 표시가 없다');
  assert.equal(after.result.available, false);
  assert.match(after.logs.at(-1).text, /작업 전 상태로 되돌렸습니다\(0토큰\): 되살린 파일 1개 · 지운 파일 1개/);
  assert.equal((await call('POST', '/api/job/undo', {})).data.code, 'no_undo', '두 번 되돌리지 않는다');
});

// ---------------------------------------------------------------- 너무 큰 작업 폴더
test('measureFolder: 스냅샷에 들어갈 파일만 세고(.orchestra · .git · node_modules 제외), 한도를 넘으면 바로 멈춘다', (t) => {
  const { base } = tempDir(t, '크기');
  const dir = path.join(base, '폴더'); mkdirSync(path.join(dir, 'sub'), { recursive: true });
  for (const skip of ['.orchestra', '.git', 'node_modules', 'sub/node_modules']) { mkdirSync(path.join(dir, skip), { recursive: true }); writeFileSync(path.join(dir, skip, 'big.bin'), 'x'.repeat(5000)); }
  writeFileSync(path.join(dir, 'a.txt'), 'x'.repeat(100)); writeFileSync(path.join(dir, 'sub', 'b.txt'), 'x'.repeat(200));
  assert.deepEqual(measureFolder(dir, { files: 10, bytes: 1000 }), { files: 2, bytes: 300, over: null });
  assert.equal(measureFolder(dir, { files: 1, bytes: 1000 }).over, 'files');
  assert.equal(measureFolder(dir, { files: 10, bytes: 250 }).over, 'bytes');
  for (let i = 0; i < 50; i += 1) writeFileSync(path.join(dir, `f${i}.txt`), 'x');
  assert.equal(measureFolder(dir, { files: 5, bytes: 1000 }).files, 6, '한도를 넘는 순간 세기를 멈춘다');
});

test('서버: 너무 큰 폴더는 작업 폴더로 고를 수 없다. 전에 골라 둔 폴더가 커졌으면 추천과 시작을 막고, 폴더를 복사하지 않는다', async (t) => {
  const { call, ws, gateway } = await startApp(t, { workspaceLimit: { files: 3, bytes: 1000 } });
  const small = ws('작은 폴더'); writeFileSync(path.join(small, 'index.html'), '<h1>가</h1>');
  const many = ws('파일이 많은 폴더'); for (let i = 0; i < 4; i += 1) writeFileSync(path.join(many, `${i}.txt`), 'x');
  const heavy = ws('무거운 폴더'); writeFileSync(path.join(heavy, 'movie.bin'), 'x'.repeat(2000));

  assert.equal((await call('POST', '/api/workspace', { path: small })).status, 200);
  for (const [dir, why] of [[many, /파일이 3개보다 많습니다/], [heavy, /MB보다 큽니다/]]) {
    const bad = await call('POST', '/api/workspace', { path: dir });
    assert.equal(bad.status, 400); assert.equal(bad.data.code, 'workspace_too_big');
    assert.match(bad.data.message, why); assert.match(bad.data.message, /새로 만들어 그 폴더를 골라 주세요/);
  }
  assert.equal((await call('GET', '/api/state')).data.workspace.path, small, '고르지 못한 폴더는 저장되지 않는다');

  for (let i = 0; i < 4; i += 1) writeFileSync(path.join(small, `더${i}.txt`), 'x'); // 골라 둔 뒤에 커졌다
  await call('POST', '/api/key', { key: TEST_KEY });
  const before = gateway.requests.filter(isModelCall).length;
  const route = await call('POST', '/api/route', { request: '만들어줘' });
  assert.equal(route.status, 409); assert.equal(route.data.code, 'workspace_too_big');
  const job = await call('POST', '/api/job', { request: '만들어줘', mode: 'solo' });
  assert.equal(job.status, 409); assert.equal(job.data.code, 'workspace_too_big');
  assert.equal(existsSync(path.join(small, '.orchestra')), false, '막힌 시작은 폴더를 복사하지 않는다');
  assert.equal(gateway.requests.filter(isModelCall).length, before, '모델을 부르지 않는다');
});
