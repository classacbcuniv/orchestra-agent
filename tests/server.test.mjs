// 서버의 키 설정 API(마스킹·저장·연결 테스트)와 접근 보호
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { readEnvFile } from '../src/env.mjs';
import { TEST_KEY, mockGateway, tempDir } from './helpers.mjs';

async function startApp(t, handler, { env } = {}) {
  const { base } = tempDir(t, 'app');
  const appRoot = path.join(base, '앱 폴더');
  mkdirSync(path.join(appRoot, 'public'), { recursive: true });
  mkdirSync(path.join(appRoot, 'data'), { recursive: true });
  writeFileSync(path.join(appRoot, 'data', 'prefs.json'), '{"liveGate":false}'); // 기본은 켜짐이다. 시험 도중 보이는 창이 뜨지 않게 꺼 둔 설정에서 시작한다
  writeFileSync(path.join(appRoot, 'pricing.json'), readFileSync(new URL('../pricing.json', import.meta.url)));
  writeFileSync(path.join(appRoot, 'public', 'index.html'), '<!doctype html><title>t</title>');
  const envFile = path.join(appRoot, '.env');
  if (env !== undefined) writeFileSync(envFile, env);
  const gateway = await mockGateway(t, handler);
  const app = createApp({ appRoot, dataDir: path.join(appRoot, 'data'), envFile, publicDir: path.join(appRoot, 'public'), baseUrl: gateway.url, port: 0, pickFolder: async () => null });
  const port = await app.listen(0);
  t.after(() => app.close());
  const url = `http://127.0.0.1:${port}`;
  const call = async (method, route, body, headers = {}) => {
    const res = await fetch(url + route, { method, headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch { /* HTML */ }
    return { status: res.status, data, text };
  };
  return { app, url, port, call, envFile, gateway, base, appRoot };
}
const okModels = (req) => (req.path.endsWith('/models/') ? { status: 200, json: { data: [{ id: 'a' }, { id: 'b' }] } } : null);

test('키가 없으면 크래시 없이 한국어로 안내하고, 서버를 부르지 않는다', async (t) => {
  const { app, call, gateway } = await startApp(t, okModels);
  const key = await app.checkKeyNow();
  assert.equal(key.present, false);
  assert.equal(key.state, 'missing');
  assert.match(key.message, /발급받은 팩트챗 API 키를 입력해 주세요/);
  assert.equal(gateway.requests.length, 0);
  const state = (await call('GET', '/api/state')).data;
  assert.equal(state.key.masked, '');
  assert.equal(state.budget.budget, 5000);
});

test('설정에서 키를 넣으면 .env에 저장하고 바로 연결 테스트한다. 응답에는 마스킹한 값만 있다', async (t) => {
  const { call, envFile, gateway } = await startApp(t, okModels, { env: '# 내 설정\nFACTCHAT_DRAFT_MODEL=claude-haiku-5-5\nREVIEW_EFFORT=off\n' });
  const saved = await call('POST', '/api/key', { key: `  ${TEST_KEY}  ` });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.ok, true);
  assert.equal(saved.data.key.masked, 'sk-...WXYZ');
  assert.match(saved.data.message, /저장했습니다.*연결됐습니다/);
  assert.ok(!saved.text.includes(TEST_KEY), '응답에 키 원문이 없다');
  assert.deepEqual(readEnvFile(envFile), { FACTCHAT_DRAFT_MODEL: 'claude-haiku-5-5', REVIEW_EFFORT: 'off', FACTCHAT_API_KEY: TEST_KEY });
  assert.match(readFileSync(envFile, 'utf8'), /^# 내 설정/);
  assert.equal(gateway.requests.length, 1);
  assert.equal(gateway.requests[0].path, '/v1/gateway/models/');
  assert.equal(gateway.requests[0].headers.authorization, `Bearer ${TEST_KEY}`);

  for (const route of ['/api/state', '/api/key']) {
    const res = await call('GET', route);
    assert.ok(!res.text.includes(TEST_KEY), `${route} 응답에 키 원문이 없다`);
    assert.ok(!res.text.includes('0123456789abcdef'));
  }
  const shown = (await call('GET', '/api/state')).data;
  assert.deepEqual(shown.models, { draft: 'claude-haiku-5-5', designDraft: 'gemini-4-hydrogen', review: 'claude-opus-5-5', fix: 'claude-sonnet-5-5' }, '.env 에서 바꾼 것만 바뀌고 나머지는 최종 구조의 기본값');
  assert.deepEqual(shown.efforts, { draft: 'medium', designDraft: 'high', review: '', fix: 'medium' }, 'off 면 추론 강도를 보내지 않는다');
  assert.equal(process.env.FACTCHAT_API_KEY, undefined, '키를 프로세스 환경 변수에 올리지 않는다');
});

test('형식이 틀린 키는 저장하지 않는다', async (t) => {
  const { call, envFile, gateway } = await startApp(t, okModels);
  for (const bad of ['', 'sk-short', 'YOUR_API_KEY_GOES_HERE', 'sk-with space-0123456789']) {
    const res = await call('POST', '/api/key', { key: bad });
    assert.equal(res.status, 400);
    assert.match(res.data.message, /[가-힣]/);
  }
  assert.equal(existsSync(envFile), false);
  assert.equal(gateway.requests.length, 0);
});

test('401·402·429는 저장은 하되 상태와 안내를 알려 주고, 401이면 작업 시작을 막는다', async (t) => {
  let status = 401;
  const { call, base } = await startApp(t, () => ({ status, json: { error: { message: `bad key ${TEST_KEY}` } } }));
  const ws = path.join(base, '작업 폴더'); mkdirSync(ws);
  await call('POST', '/api/workspace', { path: ws });

  const auth = await call('POST', '/api/key', { key: TEST_KEY });
  assert.equal(auth.status, 200);
  assert.equal(auth.data.ok, false);
  assert.equal(auth.data.key.state, 'auth');
  assert.match(auth.data.message, /저장했지만 연결 확인에 실패했습니다.*인증/);
  assert.ok(!auth.text.includes(TEST_KEY));
  const job = await call('POST', '/api/job', { request: '화면 만들어줘', mode: 'solo' });
  assert.equal(job.status, 409);
  assert.equal(job.data.code, 'no_key');

  status = 402;
  const credit = await call('POST', '/api/key/test');
  assert.equal(credit.data.key.state, 'credit');
  assert.match(credit.data.message, /크레딧이 부족/);
  status = 429;
  assert.equal((await call('POST', '/api/key/test')).data.key.state, 'rate');
});

test('시작할 때 .env의 키를 읽어 검증한다', async (t) => {
  const { app, gateway } = await startApp(t, okModels, { env: `FACTCHAT_API_KEY=${TEST_KEY}\n` });
  const key = await app.checkKeyNow();
  assert.equal(key.ok, true);
  assert.equal(key.masked, 'sk-...WXYZ');
  assert.equal(gateway.requests.length, 1);
});

test('127.0.0.1 에만 붙고, 다른 Host·출처·형식의 요청은 받지 않는다', async (t) => {
  const { app, call, port } = await startApp(t, okModels);
  assert.equal(app.server.address().address, '127.0.0.1');
  assert.equal((await call('GET', '/api/ping')).data.app, 'orchestra-agent');
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/key', { key: TEST_KEY }, { 'content-type': 'text/plain' })).status, 415);
  const rebinding = await new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/state', headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
  });
  assert.equal(rebinding, 403);
  assert.equal((await call('GET', '/')).status, 200);
  assert.equal((await call('GET', '/..%2f..%2f.env')).status, 404);
});

test('파일 보기: 작업 폴더 밖과 .env 는 보여 주지 않는다', async (t) => {
  const { call, base } = await startApp(t, okModels);
  const ws = path.join(base, '작업 폴더'); mkdirSync(path.join(ws, '.orchestra'), { recursive: true });
  writeFileSync(path.join(ws, 'a.txt'), '안녕'); writeFileSync(path.join(ws, '.env'), 'SECRET=1'); writeFileSync(path.join(ws, '.orchestra', 'report.md'), '# 보고서');
  writeFileSync(path.join(base, 'outside.txt'), '바깥');
  await call('POST', '/api/workspace', { path: ws });
  assert.equal((await call('GET', '/api/file?path=a.txt')).data.text, '안녕');
  assert.equal((await call('GET', '/api/file?path=' + encodeURIComponent('.orchestra/report.md'))).data.text, '# 보고서');
  assert.equal((await call('GET', '/api/file?path=.env')).status, 403);
  assert.equal((await call('GET', '/api/file?path=' + encodeURIComponent('../outside.txt'))).status, 400);
});

test('크레딧: 한도를 고정하지 않고 팩트챗이 알려 주는 값을 따른다. 묻지 못해도 전에 받은 값과 앱 기록은 남는다', async (t) => {
  let creditStatus = 200;
  let quota = 5000;
  const { app, call, gateway } = await startApp(t, (req) => {
    if (req.path.endsWith('/models/')) return { status: 200, json: { data: [{ id: 'a' }] } };
    if (req.path.endsWith('/credits/')) return creditStatus === 200 ? { status: 200, json: { monthly_allocated: { quota, used: 1200, remaining: quota - 1200, renewal_date: '2027-01-01T00:00:00+09:00' }, total: { quota, used: 1200, remaining: quota - 1200 } } } : { status: creditStatus, json: { error: { message: 'down' } } };
    if (req.path.includes('/usage/')) return { status: 200, json: { start_date: '2026-12-01', end_date: '2026-12-07', scope: 'key', total: { call_count: 3, credits: 1200 }, rows: [{ key: 'claude-fable-5-2', call_count: 3, credits: 1200 }] } };
    return null;
  }, { env: `FACTCHAT_API_KEY=${TEST_KEY}\n` });
  const before0 = (await call('GET', '/api/state')).data.budget;
  assert.equal(before0.source, 'default', '잔액을 받기 전에는 기본값');
  assert.equal(before0.budget, 5000);

  await app.checkKeyNow();
  // 키가 연결되면 서버가 스스로 한도와 잔액을 받아 둔다
  let idle;
  for (let i = 0; i < 50; i++) { idle = (await call('GET', '/api/credits')).data; if (idle.credit.state === 'ok') break; await new Promise((r) => setTimeout(r, 20)); }
  assert.equal(idle.credit.state, 'ok');
  assert.deepEqual({ source: idle.budget.source, budget: idle.budget.budget, used: idle.budget.used, remaining: idle.budget.remaining, blocked: idle.budget.blocked }, { source: 'live', budget: 5000, used: 1200, remaining: 3800, blocked: false });
  assert.equal(idle.budget.appUsed, 0, '이 앱이 쓴 양은 따로 센다');
  assert.equal(idle.app.calls, 0);
  const before = gateway.requests.length;
  await call('GET', '/api/credits');
  assert.equal(gateway.requests.length, before, '보기만 할 때는 게이트웨이를 부르지 않는다');

  // 추가 지원으로 한도가 늘면, 다시 물었을 때 그대로 따라간다
  quota = 10000;
  const live = (await call('POST', '/api/credits/refresh', { force: true })).data;
  assert.equal(live.credit.state, 'ok');
  assert.equal(live.credit.balance.total.remaining, 8800);
  assert.equal(live.credit.balance.monthly.renewalDate, '2027-01-01');
  assert.equal(live.credit.usage.rows[0].key, 'claude-fable-5-2');
  assert.deepEqual({ source: live.budget.source, budget: live.budget.budget, remaining: live.budget.remaining }, { source: 'live', budget: 10000, remaining: 8800 });
  assert.equal((await call('GET', '/api/state')).data.budget.budget, 10000);
  const asked = gateway.requests.length;
  await call('POST', '/api/credits/refresh', {});
  assert.equal(gateway.requests.length, asked, '15초 안에 다시 누르면 다시 묻지 않는다');

  creditStatus = 500;
  const failed = (await call('POST', '/api/credits/refresh', { force: true })).data;
  assert.equal(failed.credit.state, 'error');
  assert.equal(failed.credit.balance.total.remaining, 8800, '전에 받은 잔액은 남겨 둔다');
  assert.equal(failed.budget.budget, 10000, '전에 받은 한도도 남겨 둔다');
  assert.ok(!JSON.stringify(failed).includes(TEST_KEY));
});

test('크레딧: 키가 없으면 잔액을 묻지 않는다. 팀 카드에는 스킬 목록이 들어 있다', async (t) => {
  const { call, gateway } = await startApp(t, okModels);
  const data = (await call('POST', '/api/credits/refresh', { force: true })).data;
  assert.equal(data.credit.state, 'none');
  assert.equal(gateway.requests.length, 0);
  const agents = (await call('GET', '/api/state')).data.agents;
  assert.deepEqual(agents.map((a) => a.id), ['draft', 'review', 'fix', 'gate']);
  assert.deepEqual(agents[0].skills.map((s) => s.id), ['list_files', 'read_file', 'write_file', 'edit_file', 'run_test', 'frontend-design']);
  assert.deepEqual(agents[2].skills.map((s) => s.id), agents[0].skills.map((s) => s.id));
  assert.deepEqual(agents[1].skills.map((s) => [s.id, s.name]), [['review', '검토 1회 (승인/반려)'], ['code', '초안 소스 읽기'], ['design', '시안 대조'], ['code-review', '코드 검토']]);
  assert.equal(agents[0].skills.at(-1).name, '화면 디자인');
  assert.equal(agents[0].detail, 'claude-sonnet-5-5\ngemini-4-hydrogen', '초안 카드에는 모델 이름 두 개만 줄을 바꿔 적는다');
  assert.equal(agents[1].detail, 'claude-opus-5-5');
  assert.ok(agents.every((a) => a.skills.length >= 3 && a.skills.every((s) => s.name && s.desc && s.used === 0)));
});

test('연결 테스트: 설정한 모델 이름이 게이트웨이 목록에 없으면 막지 않고 알린다 (모델 호출 없음)', async (t) => {
  const listed = ['claude-sonnet-5-5', 'Claude-Opus-5-5', 'gemini-4-neon'];
  const { call, gateway } = await startApp(t, (req) => (req.path.endsWith('/models/') ? { status: 200, json: { data: listed.map((id) => ({ id })) } } : null));
  const saved = await call('POST', '/api/key', { key: TEST_KEY });
  assert.equal(saved.data.key.state, 'ok', '연결은 된 것으로 둔다');
  assert.deepEqual(saved.data.key.missingModels.map((m) => [m.role, m.model]), [['designDraft', 'gemini-4-hydrogen']]);
  assert.match(saved.data.key.message, /목록에 없습니다: 시안 초안 모델 gemini-4-hydrogen/);
  assert.ok(gateway.requests.every((r) => r.method === 'GET'), '모델을 부르지 않는다');
});

test('연결 테스트: 네 모델이 모두 목록에 있거나 목록에서 이름을 못 읽으면 경고하지 않는다', async (t) => {
  for (const json of [{ data: ['claude-sonnet-5-5', 'claude-opus-5-5', 'gemini-4-hydrogen'].map((id) => ({ id })) }, { ok: true }]) {
    const { call } = await startApp(t, (req) => (req.path.endsWith('/models/') ? { status: 200, json } : null));
    const saved = await call('POST', '/api/key', { key: TEST_KEY });
    assert.equal(saved.data.key.state, 'ok');
    assert.deepEqual(saved.data.key.missingModels, []);
    assert.doesNotMatch(saved.data.key.message, /목록에 없습니다/);
  }
});

test('shortTitle: 화면 제목은 요청의 첫 문장만 쓰고, 길면 낱말 경계에서 자른다', async () => {
  const { shortTitle } = await import('../server.mjs');
  assert.equal(shortTitle('학교 주차장 관제 웹앱 하나 만들어줘. 데스크톱용이고 화면은 4개 정도. 실제 브라우저에서 눌러보면 다 돌아가게 해줘.'), '학교 주차장 관제 웹앱 하나 만들어줘');
  assert.equal(shortTitle('조교 일 하는데 출석 정리가 너무 귀찮아서 자동으로 돌리고 싶어.\ndata 폴더에 넣어두면'), '조교 일 하는데 출석 정리가 너무 귀찮아서 자동으로…');
  assert.equal(shortTitle('index.html 의 v1.2 버튼 색을 파란색으로 바꿔줘'), 'index.html 의 v1.2 버튼 색을 파란색으로…', '파일 이름 · 버전의 점에서는 끊지 않는다');
  assert.equal(shortTitle('가'.repeat(80)).length, 31);
  assert.equal(shortTitle('  \n'), '작업');
});

test('이상한 요청: 깨진 주소 · 너무 큰 본문 · 글이 아닌 요청 · 남의 이름(__proto__)으로는 작업이 시작되지 않는다', async (t) => {
  const { call, url, base } = await startApp(t, okModels, { env: `FACTCHAT_API_KEY=${TEST_KEY}\n` });
  const ws = path.join(base, '작업 폴더'); mkdirSync(ws, { recursive: true });
  writeFileSync(path.join(ws, '.env'), 'SECRET=1');
  await call('POST', '/api/workspace', { path: ws });

  assert.equal((await fetch(url + '/%')).status, 404, '깨진 % 주소는 서버 오류(500)가 아니다');
  assert.equal((await fetch(url + '/a%zz')).status, 404);

  // 끝에 공백을 붙여도(Windows 는 끝 공백을 떼고 연다) .env 는 보여 주지 않는다
  for (const name of ['.env ', '.ENV', './x/../.env', 'sub/../.env ']) assert.equal((await call('GET', '/api/file?path=' + encodeURIComponent(name))).status, 403, name);

  const big = await call('POST', '/api/route', { request: '가'.repeat(1_200_000) });
  assert.equal(big.status, 413);
  assert.equal((await call('GET', '/api/ping')).status, 200, '큰 본문을 거절한 뒤에도 다음 요청을 받는다');

  for (const request of [5, { a: 1 }, ['만들어줘'], true, null]) {
    assert.equal((await call('POST', '/api/route', { request })).status, 400);
    assert.equal((await call('POST', '/api/job', { request, mode: 'solo' })).status, 400);
  }
  for (const mode of ['__proto__', 'constructor', 'toString', { a: 1 }, 1]) assert.equal((await call('POST', '/api/job', { request: '안녕', mode })).data.code, 'bad_mode', String(mode));
  for (const draft of ['__proto__', 'constructor', { a: 1 }, 1]) assert.equal((await call('POST', '/api/job', { request: '안녕', mode: 'solo', draft })).data.code, 'bad_draft', String(draft));
  assert.equal((await call('GET', '/api/state')).data.job, null, '어느 것으로도 작업이 시작되지 않았다');
});
