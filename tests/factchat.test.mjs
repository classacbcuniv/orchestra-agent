// FactChatProvider: 연결 테스트, 오류 안내, 사용량 기록, 예산 가드. 모두 가짜 게이트웨이로 확인한다(실제 크레딧 0).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FactChatError, FactChatProvider } from '../src/factchat.mjs';
import { BudgetError, UsageTracker, costCredits, loadPricing, normalizeUsage, priceFor } from '../src/usage.mjs';
import { parseToolArgs } from '../src/agent-loop.mjs';
import { CLAUDE_PATH, TEST_KEY, claudeText, claudeTools, claudeUsage, mockGateway, sseAnthropic, sseChat, tempDir, textReply, usage } from './helpers.mjs';

const pricing = loadPricing(new URL('../pricing.json', import.meta.url));
const noSleep = () => Promise.resolve();

function setup(t, gateway, { budget = 5000, key = TEST_KEY } = {}) {
  const { dir } = tempDir(t, '기록 폴더');
  mkdirSync(dir, { recursive: true });
  const tracesFile = path.join(dir, 'traces.jsonl');
  const tracker = new UsageTracker({ tracesFile, pricing, budget });
  const provider = new FactChatProvider({ baseUrl: gateway.url, getKey: () => key, tracker, sleep: noSleep });
  return { provider, tracker, tracesFile };
}

test('checkKey: 200이면 연결됨, 모델 수를 알려 준다 (GET /models/ 경량 호출)', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === '/v1/gateway/models/' ? { status: 200, json: { data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } } : null));
  const { provider } = setup(t, gateway);
  const result = await provider.checkKey();
  assert.equal(result.ok, true);
  assert.equal(result.models, 3);
  assert.equal(gateway.requests.length, 1);
  assert.equal(gateway.requests[0].method, 'GET');
  assert.equal(gateway.requests[0].headers.authorization, `Bearer ${TEST_KEY}`);
});

test('checkKey: 401·402·429·5xx를 한국어 안내로 바꾸고 던지지 않는다', async (t) => {
  let status = 401;
  const gateway = await mockGateway(t, () => ({ status, json: { error: { message: `invalid key ${TEST_KEY}`, code: 6004 } } }));
  const { provider } = setup(t, gateway);
  const expected = { 401: ['auth', /인증/], 403: ['auth', /거부/], 402: ['credit', /크레딧/], 429: ['rate', /한도/], 500: ['http', /서버 오류/] };
  for (const [code, [kind, pattern]] of Object.entries(expected)) {
    status = Number(code);
    const result = await provider.checkKey();
    assert.equal(result.ok, false);
    assert.equal(result.code, kind, `상태 ${code}`);
    assert.match(result.message, pattern);
    assert.ok(!result.message.includes(TEST_KEY), '안내 문구에 키 원문이 없어야 한다');
  }
});

test('checkKey: 키가 없거나 형식이 틀리면 서버를 부르지 않는다', async (t) => {
  const gateway = await mockGateway(t, () => ({ status: 200, json: { data: [] } }));
  const missing = setup(t, gateway, { key: '' });
  assert.equal((await missing.provider.checkKey()).code, 'missing');
  const bad = setup(t, gateway, { key: 'sk-short' });
  assert.equal((await bad.provider.checkKey()).code, 'invalid_format');
  assert.equal(gateway.requests.length, 0);
});

test('checkKey·chat: 네트워크 오류는 크래시 없이 안내한다', async (t) => {
  const { dir } = tempDir(t);
  mkdirSync(dir, { recursive: true });
  const tracker = new UsageTracker({ tracesFile: path.join(dir, 'traces.jsonl'), pricing });
  const provider = new FactChatProvider({ baseUrl: 'http://127.0.0.1:9/v1/gateway', getKey: () => TEST_KEY, tracker, sleep: noSleep, timeoutMs: 3000 });
  const result = await provider.checkKey();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'network');
  assert.match(result.message, /연결하지 못했습니다|늦어/);
  await assert.rejects(provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: '안녕' }] }), (error) => error instanceof FactChatError && error.code === 'network');
});

test('chat: 토큰 사용량을 단가표로 환산해 traces.jsonl에 적고, 키는 적지 않는다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === '/v1/gateway/chat/completions/' ? textReply('네', usage(1_000_000, 100_000, 400_000)) : null));
  const { provider, tracker, tracesFile } = setup(t, gateway);
  const reply = await provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: '안녕' }], maxTokens: 1000, meta: { runId: 'r1', stage: 'plan', role: 'draft' } });
  assert.equal(reply.message.content, '네');
  // 입력 60만 × $1.5 + 캐시 40만 × $0.075 + 출력 10만 × $7.5 = $0.9 + $0.03 + $0.75 = $1.68 → 1,680 크레딧
  assert.equal(reply.credits, 1680);
  assert.deepEqual(reply.usage, { input: 600_000, cache_write: 0, cache_read: 400_000, output: 100_000 });
  assert.equal(tracker.monthTotal(), 1680);

  const raw = readFileSync(tracesFile, 'utf8');
  const row = JSON.parse(raw.trim());
  assert.deepEqual({ runId: row.runId, stage: row.stage, role: row.role, model: row.model, input: row.input, cache_read: row.cache_read, output: row.output, credits: row.credits },
    { runId: 'r1', stage: 'plan', role: 'draft', model: 'gemini-4-hydrogen', input: 600_000, cache_read: 400_000, output: 100_000, credits: 1680 });
  assert.ok(!raw.includes(TEST_KEY) && !raw.includes('Bearer'), '기록 파일에 키가 없어야 한다');
  assert.ok(!raw.includes('안녕'), '기록 파일에 프롬프트를 적지 않는다');
  assert.equal(gateway.requests[0].body.max_tokens, 1000);

  // 앱을 다시 켜도 이번 달 합계가 이어진다
  assert.equal(new UsageTracker({ tracesFile, pricing }).monthTotal(), 1680);
});

test('chat: 401·402는 한국어 FactChatError, 응답에 섞인 키는 가려진다', async (t) => {
  let status = 402;
  const gateway = await mockGateway(t, () => ({ status, json: { error: { message: `insufficient credit for ${TEST_KEY}`, code: 6010 } } }));
  const { provider, tracesFile } = setup(t, gateway);
  await assert.rejects(provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'x' }] }), (error) => {
    assert.ok(error instanceof FactChatError);
    assert.equal(error.code, 'credit');
    assert.match(error.message, /크레딧이 부족/);
    assert.ok(!error.message.includes(TEST_KEY));
    return true;
  });
  status = 401;
  await assert.rejects(provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'x' }] }), (error) => error.code === 'auth' && /인증/.test(error.message));
  assert.equal(existsSync(tracesFile), false, '실패한 호출은 사용량으로 적지 않는다');
});

test('chat: 429는 Retry-After만큼 기다렸다 다시 시도한다', async (t) => {
  let n = 0;
  const gateway = await mockGateway(t, () => (++n === 1 ? { status: 429, headers: { 'retry-after': '1' }, json: { error: { message: 'slow down' } } } : textReply('됐다')));
  const { provider } = setup(t, gateway);
  const reply = await provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(reply.message.content, '됐다');
  assert.equal(n, 2);
});

test('예산 가드: 월 한도에 닿으면 호출 전에 멈춘다(서버를 부르지 않는다)', async (t) => {
  const gateway = await mockGateway(t, () => textReply('네', usage(1_000_000, 100_000, 400_000))); // 한 번에 1,680 크레딧
  const { provider, tracker } = setup(t, gateway, { budget: 3000 });
  const call = () => provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 });
  await call();
  await call(); // 3,360 → 한도를 넘김
  assert.equal(tracker.summary().blocked, true);
  await assert.rejects(call(), (error) => error instanceof BudgetError && /예산/.test(error.message) && /멈췄습니다/.test(error.message));
  assert.equal(gateway.requests.length, 2, '세 번째 호출은 나가지 않는다');
});

test('예산 가드: 남은 크레딧으로 다음 호출의 최대 비용을 못 대면 미리 멈춘다', async (t) => {
  const gateway = await mockGateway(t, () => textReply('네'));
  const { provider } = setup(t, gateway, { budget: 100 });
  // claude-fable-5-2 출력 6,000토큰 × $40/M = $0.24 = 240 크레딧 > 예산 100
  await assert.rejects(provider.chat({ model: 'claude-fable-5-2', messages: [{ role: 'user', content: 'x' }], maxTokens: 6000 }), (error) => error instanceof BudgetError && /감당할 수 없어/.test(error.message));
  assert.equal(gateway.requests.length, 0);
});

test('단가: 모델 이름 앞부분으로 찾고, 모르는 모델은 비싼 쪽으로 잡는다', () => {
  assert.equal(priceFor('gemini-4-hydrogen-high', pricing).input, 1.5);
  assert.equal(priceFor('claude-fable-5-2', pricing).output, 40);
  assert.equal(priceFor('unknown-model', pricing).priced, false);
  assert.equal(costCredits('claude-haiku-5-5', { input: 1_000_000, cache_read: 0, output: 0 }, pricing), 100);
  assert.deepEqual(normalizeUsage({ input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }), { input: 10, cache_write: 0, cache_read: 90, output: 5 });
  assert.deepEqual(normalizeUsage({ input_tokens: 10, cache_creation_input_tokens: 40, cache_read_input_tokens: 90, output_tokens: 5 }), { input: 10, cache_write: 40, cache_read: 90, output: 5 });
  assert.deepEqual(normalizeUsage(null), { input: 0, cache_write: 0, cache_read: 0, output: 0 });
  // 팩트챗의 Gemini 응답(실측): 추론 토큰이 completion_tokens 밖에 있고 prompt_tokens_details 는 null 이다. 출력에 추론 토큰을 넣어 센다
  assert.deepEqual(normalizeUsage({ completion_tokens: 13, prompt_tokens: 1790, total_tokens: 1876, completion_tokens_details: { reasoning_tokens: 73 }, prompt_tokens_details: null }), { input: 1790, cache_write: 0, cache_read: 0, output: 86 });
  assert.deepEqual(normalizeUsage({ completion_tokens: 50, prompt_tokens: 100, total_tokens: 150 }), { input: 100, cache_write: 0, cache_read: 0, output: 50 });
  // 캐시에 새로 적는 입력은 입력 단가의 1.25배, 캐시에서 읽는 입력은 단가표의 cache_read(Sonnet 5.5 는 입력의 5%)
  assert.equal(costCredits('claude-sonnet-5-5', { input: 0, cache_write: 1_000_000, cache_read: 0, output: 0 }, pricing), 2500);
  assert.equal(costCredits('claude-sonnet-5-5', { input: 0, cache_write: 0, cache_read: 1_000_000, output: 0 }, pricing), 100);
});

const BALANCE = { object: 'credit_balance', monthly_allocated: { quota: 5000, used: 1523.45, remaining: 3476.55, renewal_date: '2027-01-01T00:00:00+09:00' }, purchased: { quota: 0, used: 0, remaining: 0 }, org_granted: { quota: 3000, used: 500, remaining: 2500 }, total: { quota: 8000, used: 2023.45, remaining: 5976.55 } };

test('credits: GET /credits/ 로 실제 잔액을 읽어 숫자만 남긴다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === '/v1/gateway/credits/' ? { status: 200, json: BALANCE } : null));
  const { provider, tracesFile } = setup(t, gateway);
  const result = await provider.credits();
  assert.equal(result.ok, true);
  assert.deepEqual(result.balance.total, { quota: 8000, used: 2023.45, remaining: 5976.55 });
  assert.deepEqual(result.balance.monthly, { quota: 5000, used: 1523.45, remaining: 3476.55, renewalDate: '2027-01-01' });
  assert.equal(result.balance.orgGranted.remaining, 2500);
  assert.equal(gateway.requests.length, 1);
  assert.equal(gateway.requests[0].method, 'GET');
  assert.equal(gateway.requests[0].headers.authorization, `Bearer ${TEST_KEY}`);
  assert.equal(existsSync(tracesFile), false, '잔액 조회는 사용량으로 기록하지 않는다');
  assert.ok(!JSON.stringify(result).includes(TEST_KEY));
});

test('credits: 합계가 없으면 칸을 더해 만들고, 숫자가 없으면 실패로 알린다', async (t) => {
  let body = { monthly_allocated: { quota: 100, used: 40 }, purchased: { quota: 50, used: 10, remaining: 40 } };
  const gateway = await mockGateway(t, () => ({ status: 200, json: body }));
  const { provider } = setup(t, gateway);
  assert.deepEqual((await provider.credits()).balance.total, { quota: 150, used: 50, remaining: 100 });
  body = { hello: 'world' };
  const bad = await provider.credits();
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'bad_response');
});

test('credits: 지원하지 않는 게이트웨이(404)·인증 실패(401)·키 없음을 던지지 않고 한국어로 알린다', async (t) => {
  let status = 404;
  const gateway = await mockGateway(t, () => ({ status, json: { error: { message: `nope ${TEST_KEY}` } } }));
  const { provider } = setup(t, gateway);
  const missing = await provider.credits();
  assert.equal(missing.code, 'unsupported');
  assert.match(missing.message, /지원하지 않습니다/);
  status = 401;
  const auth = await provider.credits();
  assert.equal(auth.code, 'auth');
  assert.ok(!auth.message.includes(TEST_KEY));
  const before = gateway.requests.length;
  const noKey = await setup(t, gateway, { key: '' }).provider.credits();
  assert.equal(noKey.ok, false);
  assert.equal(noKey.code, 'missing');
  assert.equal(gateway.requests.length, before, '키가 없으면 서버를 부르지 않는다');
});

test('usageSummary: GET /usage/?by=model 의 모델별 합계를 읽는다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path.startsWith('/v1/gateway/usage/') ? { status: 200, json: { object: 'usage_summary', start_date: '2026-12-01', end_date: '2026-12-07', scope: 'key', total: { call_count: 31, credits: 2023.45 }, rows: [{ key: 'claude-fable-5-2', call_count: 6, credits: 1410.2 }, { key: 'gemini-4-hydrogen', call_count: 25, credits: 613.25 }] } } : null));
  const { provider } = setup(t, gateway);
  const result = await provider.usageSummary();
  assert.equal(result.ok, true);
  assert.equal(gateway.requests[0].path, '/v1/gateway/usage/?by=model');
  assert.deepEqual(result.summary, { from: '2026-12-01', to: '2026-12-07', scope: 'key', calls: 31, credits: 2023.45, rows: [{ key: 'claude-fable-5-2', calls: 6, credits: 1410.2 }, { key: 'gemini-4-hydrogen', calls: 25, credits: 613.25 }] });
});

test('breakdown: 이번 달 기록을 역할별로 모으고, 작업 하나의 합도 준다', async (t) => {
  const gateway = await mockGateway(t, () => claudeText('ok', claudeUsage(1000, 100)));
  const { provider, tracker } = setup(t, gateway);
  await provider.chat({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'a' }], meta: { runId: 'r1', role: 'review' } });
  await provider.chat({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'b' }], meta: { runId: 'r1', role: 'draft' } });
  await provider.chat({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'c' }], meta: { runId: 'r2', role: 'draft' } });
  const all = tracker.breakdown('r1');
  assert.equal(all.calls, 3);
  assert.equal(all.byRole.review.calls, 1);
  assert.equal(all.byRole.draft.calls, 2);
  assert.equal(all.byRole.draft.input, 2000);
  assert.equal(all.run.calls, 2);
  assert.equal(all.credits, tracker.summary().used);
  assert.ok(Math.abs(all.run.credits + all.byRole.draft.credits / 2 - all.credits) < 0.05);
});

test('chat: 추론 강도를 받지 않는 모델이면 그 값만 빼고 한 번 더 부르고, 다음부터는 보내지 않는다', async (t) => {
  const gateway = await mockGateway(t, (req) => {
    if (req.path !== '/v1/gateway/chat/completions/') return null;
    if (req.body.model === 'no-effort-model' && req.body.reasoning_effort) return { status: 400, json: { error: { message: 'unsupported parameter: reasoning_effort' } } };
    if (req.body.model === 'broken-model') return { status: 400, json: { error: { message: 'context too long' } } };
    return textReply('네');
  });
  const { provider } = setup(t, gateway);
  const chat = (model, effort) => provider.chat({ model, messages: [{ role: 'user', content: '안녕' }], effort, meta: { runId: 'r1', role: 'draft' } });

  await chat('gemini-4-hydrogen', 'medium');
  assert.equal(gateway.requests[0].body.reasoning_effort, 'medium', '기본은 그대로 보낸다');
  assert.equal(provider.effortUnsupported.size, 0);

  const reply = await chat('no-effort-model', 'high');
  assert.equal(reply.message.content, '네');
  assert.deepEqual(gateway.requests.slice(1).map((r) => r.body.reasoning_effort), ['high', undefined], '400 뒤에 그 값 없이 다시 부른다');
  assert.ok(provider.effortUnsupported.has('no-effort-model'));
  await chat('no-effort-model', 'high');
  assert.equal(gateway.requests.length, 4, '다음 호출은 처음부터 그 값 없이 한 번에');
  assert.equal(gateway.requests[3].body.reasoning_effort, undefined);

  await assert.rejects(chat('broken-model', 'high'), (error) => error instanceof FactChatError);
  assert.ok(!provider.effortUnsupported.has('broken-model'), '다른 까닭의 400이면 미지원으로 적지 않는다');
});

test('checkKey: 목록에서 읽은 모델 이름을 돌려준다. 이름을 못 읽으면 null', async (t) => {
  const lists = [{ data: [{ id: 'claude-sonnet-5-5' }, { id: 'gemini-4-hydrogen' }] }, ['m1', 'm2'], { data: [{ name: '이름 없음' }] }, { models: 3 }];
  const want = [['claude-sonnet-5-5', 'gemini-4-hydrogen'], ['m1', 'm2'], null, null];
  for (let i = 0; i < lists.length; i++) {
    const gateway = await mockGateway(t, (req) => (req.path === '/v1/gateway/models/' ? { status: 200, json: lists[i] } : null));
    const result = await setup(t, gateway).provider.checkKey();
    assert.equal(result.ok, true);
    assert.deepEqual(result.modelIds, want[i]);
  }
});

// ── Claude 모델: Anthropic Messages 경로와 자동 프롬프트 캐시 표시 ─────────────────────
const TOOLS = [{ type: 'function', function: { name: 'read_file', description: '파일을 읽는다', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } }];
const MARK = { type: 'ephemeral' };

test('Claude: Messages 경로로 보내고, 시스템 글과 마지막 블록에 캐시 표시를 자동으로 붙인다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === CLAUDE_PATH ? claudeTools([{ id: 'toolu_1', name: 'read_file', args: { path: 'a.js' } }], claudeUsage(200, 50, 0, 3000), [{ type: 'thinking', thinking: '', signature: 'sig-1' }, { type: 'text', text: '파일을 봅니다.' }]) : null));
  const { provider } = setup(t, gateway);
  const png = Buffer.from('fake').toString('base64');
  const messages = [{ role: 'system', content: '지침' }, { role: 'user', content: [{ type: 'text', text: '화면 만들어줘' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] }];
  const reply = await provider.chat({ model: 'claude-sonnet-5-5', messages, tools: TOOLS, maxTokens: 2000, effort: 'medium', meta: { runId: 'r1', role: 'draft' } });

  const req = gateway.requests[0];
  assert.equal(req.path, CLAUDE_PATH);
  assert.equal(req.headers['x-api-key'], TEST_KEY);
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.headers['anthropic-beta'], 'prompt-caching-2024-07-31');
  assert.equal(req.headers.authorization, undefined);
  assert.deepEqual(req.body.system, [{ type: 'text', text: '지침', cache_control: MARK }]);
  assert.deepEqual(req.body.tools, [{ name: 'read_file', description: '파일을 읽는다', input_schema: TOOLS[0].function.parameters }]);
  assert.deepEqual(req.body.output_config, { effort: 'medium' });
  assert.equal(req.body.reasoning_effort, undefined);
  assert.equal(req.body.tool_choice, undefined);
  assert.equal(req.body.max_tokens, 2000);
  assert.deepEqual(req.body.messages, [{ role: 'user', content: [{ type: 'text', text: '화면 만들어줘' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png }, cache_control: MARK }] }]);

  // 답은 앱이 쓰는 모양(tool_calls)으로 바뀌고, 받은 블록은 그대로 보관된다
  assert.equal(reply.message.content, '파일을 봅니다.');
  assert.deepEqual(reply.message.tool_calls, [{ id: 'toolu_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }]);
  assert.equal(reply.finishReason, 'tool_calls');
  assert.equal(reply.message._blocks.length, 3);
  // 입력 200 × $2 + 캐시 쓰기 3000 × $2.5 + 출력 50 × $10 = 0.0004 + 0.0075 + 0.0005 달러 → 8.4 크레딧
  assert.deepEqual(reply.usage, { input: 200, cache_write: 3000, cache_read: 0, output: 50 });
  assert.equal(reply.credits, 8.4);
});

test('Claude: 다음 호출은 받은 블록을 그대로 돌려보내고, 캐시 표시는 새 끝으로만 옮긴다', async (t) => {
  let n = 0;
  const thinking = { type: 'thinking', thinking: '', signature: 'sig-1' };
  const gateway = await mockGateway(t, () => { n += 1; return n === 1 ? claudeTools([{ id: 'toolu_1', name: 'read_file', args: { path: 'a.js' } }, { id: 'toolu_2', name: 'read_file', args: { path: 'b.js' } }], claudeUsage(200, 50, 0, 3000), [thinking]) : claudeText('끝', claudeUsage(30, 10, 3250, 400)); });
  const { provider } = setup(t, gateway);
  const messages = [{ role: 'system', content: '지침' }, { role: 'user', content: '고쳐줘' }];
  const first = await provider.chat({ model: 'claude-sonnet-5-5', messages, tools: TOOLS });
  // agent-loop 이 하는 대로 대화를 잇는다
  messages.push({ role: 'assistant', content: null, tool_calls: first.message.tool_calls, _blocks: first.message._blocks });
  messages.push({ role: 'tool', tool_call_id: 'toolu_1', content: 'A 내용' }, { role: 'tool', tool_call_id: 'toolu_2', content: 'B 내용' });
  const second = await provider.chat({ model: 'claude-sonnet-5-5', messages, tools: TOOLS });

  const body = gateway.requests[1].body;
  assert.deepEqual(body.messages[0], { role: 'user', content: [{ type: 'text', text: '고쳐줘' }] }, '앞 호출에서 붙였던 표시는 내용에 남지 않는다');
  assert.deepEqual(body.messages[1], { role: 'assistant', content: [thinking, { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.js' } }, { type: 'tool_use', id: 'toolu_2', name: 'read_file', input: { path: 'b.js' } }] }, '추론 블록까지 그대로');
  assert.deepEqual(body.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'A 내용' }, { type: 'tool_result', tool_use_id: 'toolu_2', content: 'B 내용', cache_control: MARK }] }, '도구 결과는 user 메시지 하나에 모으고 마지막에만 표시');
  assert.equal(JSON.stringify(body).split('"cache_control"').length - 1, 2, '표시는 시스템 글과 마지막 블록 두 곳뿐');
  assert.equal(first.message._blocks[1].cache_control, undefined, '보관 중인 블록은 건드리지 않는다');
  assert.deepEqual(body.system, gateway.requests[0].body.system, '시스템 글은 호출마다 같다(캐시 앞부분이 어긋나지 않는다)');
  assert.deepEqual(body.tools, gateway.requests[0].body.tools);
  assert.deepEqual(second.usage, { input: 30, cache_write: 400, cache_read: 3250, output: 10 });
  assert.equal(second.finishReason, 'stop');
});

test('Claude: 한 번만 부르는 호출(도구 없음)에는 캐시 표시를 붙이지 않는다', async (t) => {
  const gateway = await mockGateway(t, () => claudeText('{"verdict":"approve","defects":[]}'));
  const { provider } = setup(t, gateway);
  await provider.chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: '검토해줘' }] }], effort: 'high' });
  const req = gateway.requests[0];
  assert.equal(req.path, CLAUDE_PATH);
  assert.equal(req.headers['anthropic-beta'], undefined);
  assert.ok(!JSON.stringify(req.body).includes('cache_control'));
  assert.deepEqual(req.body.output_config, { effort: 'high' });
});

test('Claude: 추론 강도를 받지 않으면 그 값만 빼고 다시 부른다. 거절(refusal)은 한국어 오류로 알린다', async (t) => {
  let refuse = false;
  const gateway = await mockGateway(t, (req) => {
    if (refuse) return { status: 200, json: { type: 'message', role: 'assistant', content: [], stop_reason: 'refusal', usage: claudeUsage(10, 0) } };
    if (req.body.output_config) return { status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'output_config: Extra inputs are not permitted' } } };
    return claudeText('네');
  });
  const { provider } = setup(t, gateway);
  const reply = await provider.chat({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: '안녕' }], effort: 'medium' });
  assert.equal(reply.message.content, '네');
  assert.deepEqual(gateway.requests.map((r) => r.body.output_config), [{ effort: 'medium' }, undefined]);
  assert.ok(provider.effortUnsupported.has('claude-sonnet-5-5'));
  refuse = true;
  await assert.rejects(provider.chat({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: '안녕' }] }), (error) => error instanceof FactChatError && error.code === 'refused' && /답하지 않았습니다/.test(error.message));
});

test('Claude 가 아닌 모델은 예전 경로(/chat/completions/) 그대로이고, 보관용 블록은 보내지 않는다', async (t) => {
  const gateway = await mockGateway(t, () => textReply('네'));
  const { provider } = setup(t, gateway);
  await provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: '안녕' }, { role: 'assistant', content: '네', _blocks: [{ type: 'text', text: '네' }] }, { role: 'user', content: '또' }], tools: TOOLS, effort: 'high' });
  const req = gateway.requests[0];
  assert.equal(req.path, '/v1/gateway/chat/completions/');
  assert.equal(req.headers.authorization, `Bearer ${TEST_KEY}`);
  assert.equal(req.body.reasoning_effort, 'high');
  assert.ok(!JSON.stringify(req.body).includes('_blocks') && !JSON.stringify(req.body).includes('cache_control'));
  assert.deepEqual(req.body.tools, TOOLS);

  // 설정으로 끄면 Claude 도 예전 경로로 간다
  const { dir } = tempDir(t, '끈 기록');
  mkdirSync(dir, { recursive: true });
  const off = new FactChatProvider({ baseUrl: gateway.url, getKey: () => TEST_KEY, tracker: new UsageTracker({ tracesFile: path.join(dir, 'traces.jsonl'), pricing }), sleep: noSleep, claudeNative: false });
  await off.chat({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: '안녕' }], tools: TOOLS });
  assert.equal(gateway.requests[1].path, '/v1/gateway/chat/completions/');
});

test('chat: 팩트챗 모양의 오류({ detail: { code, message } })도 거절 사유를 메시지에 담는다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === '/v1/gateway/chat/completions/' ? { status: 400, json: { detail: { code: 400, message: 'invalid_request_error - Function call is missing a thought_signature' } } } : null));
  const { provider } = setup(t, gateway);
  await assert.rejects(provider.chat({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: '안녕' }], meta: { runId: 'r1', role: 'draft' } }), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /missing a thought_signature/);
    return true;
  });
});

// ------------------------------------------------------------ 스트리밍
const A_STREAM = (inputJson = ['{"path": "a.txt", "content": "첫 줄\\n둘', '째 줄 \\"따옴표\\""}']) => sseAnthropic([
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 4, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '생각' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'ping' },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '파일을 ' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '쓰겠습니다.' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write_file', input: {} } },
  ...inputJson.map((partial_json) => ({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json } })),
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 4, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 200 } },
  { type: 'message_stop' },
]);
const STREAM_TOOLS = [{ type: 'function', function: { name: 'write_file', description: '파일 쓰기', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } } }];
const ask = (provider, model, onDelta, extra = {}) => provider.chat({ model, messages: [{ role: 'system', content: '규칙' }, { role: 'user', content: '써줘' }], tools: STREAM_TOOLS, effort: 'medium', meta: { runId: 'r1', role: 'draft' }, onDelta, ...extra });

test('스트리밍(Claude): 조각을 바로바로 넘기고, 끝나면 한 번에 받은 것과 같은 답을 돌려준다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === CLAUDE_PATH ? { sse: A_STREAM() } : null));
  const { provider } = setup(t, gateway);
  const deltas = [];
  const reply = await ask(provider, 'claude-sonnet-5-5', (d) => deltas.push(d));
  const sent = gateway.requests.find((r) => r.path === CLAUDE_PATH).body;
  assert.equal(sent.stream, true);
  assert.ok(sent.tools.every((tool) => tool.eager_input_streaming === true), '도구 입력도 쓰는 대로 흘러오게 청한다');
  assert.equal(deltas.filter((d) => d.type === 'text').map((d) => d.text).join(''), '파일을 쓰겠습니다.');
  assert.deepEqual(deltas.find((d) => d.type === 'tool'), { type: 'tool', index: 2, id: 'toolu_1', name: 'write_file' });
  assert.equal(deltas.filter((d) => d.type === 'tool_input').map((d) => d.json).join(''), '{"path": "a.txt", "content": "첫 줄\\n둘째 줄 \\"따옴표\\""}');
  assert.equal(reply.finishReason, 'tool_calls');
  assert.equal(reply.message.content, '파일을 쓰겠습니다.');
  assert.deepEqual(JSON.parse(reply.message.tool_calls[0].function.arguments), { path: 'a.txt', content: '첫 줄\n둘째 줄 "따옴표"' });
  // 다음 호출에 그대로 돌려보낼 블록: 생각 블록의 서명까지 받은 그대로
  assert.deepEqual(reply.message._blocks, [{ type: 'thinking', thinking: '생각', signature: 'sig-abc' }, { type: 'text', text: '파일을 쓰겠습니다.' }, { type: 'tool_use', id: 'toolu_1', name: 'write_file', input: { path: 'a.txt', content: '첫 줄\n둘째 줄 "따옴표"' } }]);
  assert.deepEqual(reply.usage, { input: 4, cache_write: 1000, cache_read: 0, output: 200 }, '사용량은 시작 이벤트와 끝 이벤트를 합쳐 읽는다');
  // onDelta 를 주지 않으면 스트리밍을 청하지 않는다
  await ask(provider, 'claude-sonnet-5-5', null).catch(() => {});
  const plain = gateway.requests.filter((r) => r.path === CLAUDE_PATH)[1].body;
  assert.equal(plain.stream, undefined);
  assert.ok(plain.tools.every((tool) => !('eager_input_streaming' in tool)));
});

test('스트리밍(Claude): 도구 입력 JSON 이 깨져서 오면 도구를 돌리지 않도록 받은 글 그대로 넘긴다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === CLAUDE_PATH ? { sse: A_STREAM(['{"path": "a.txt", "content": "끊긴']) } : null));
  const { provider } = setup(t, gateway);
  const reply = await ask(provider, 'claude-sonnet-5-5', () => {});
  assert.equal(reply.message.tool_calls[0].function.arguments, '{"path": "a.txt", "content": "끊긴');
  assert.equal(parseToolArgs(reply.message.tool_calls[0].function.arguments), null);
  assert.deepEqual(reply.message._blocks[2].input, {}, '돌려보낼 블록은 형식에 맞게 둔다');
});

test('스트리밍: 중간에 끊기거나 끝까지 오지 않으면 받던 것을 버리고 한 번에 받는 방식으로 다시 부른다', async (t) => {
  let n = 0;
  const gateway = await mockGateway(t, (req) => {
    if (req.path !== CLAUDE_PATH) return null;
    n += 1;
    if (req.body.stream) return n === 1 ? { sse: A_STREAM().split('event: content_block_stop')[0] } : { sse: A_STREAM(), cut: true };
    return claudeText('한 번에 받은 답');
  });
  const { provider } = setup(t, gateway);
  const deltas = [];
  const reply = await ask(provider, 'claude-sonnet-5-5', (d) => deltas.push(d.type));
  assert.equal(reply.message.content, '한 번에 받은 답');
  assert.ok(deltas.includes('reset'));
  assert.deepEqual(gateway.requests.filter((r) => r.path === CLAUDE_PATH).map((r) => Boolean(r.body.stream)), [true, false]);
  assert.equal(provider.streamUnsupported.size, 0, '한 번 끊긴 것으로 스트리밍을 아예 끄지는 않는다');
});

test('스트리밍: 게이트웨이가 받지 않는 설정은 그것만 빼고 다시 부르고, 다음부터 보내지 않는다', async (t) => {
  const gateway = await mockGateway(t, (req) => {
    if (req.path !== CLAUDE_PATH) return null;
    if (req.body.tools?.some((tool) => 'eager_input_streaming' in tool)) return { status: 400, json: { detail: { code: 400, message: 'tools.0.eager_input_streaming: Extra inputs are not permitted' } } };
    if (req.body.stream) return { status: 400, json: { detail: { code: 400, message: 'unsupported parameter' } } };
    return claudeText('네');
  });
  const { provider } = setup(t, gateway);
  assert.equal((await ask(provider, 'claude-sonnet-5-5', () => {})).message.content, '네');
  const first = gateway.requests.filter((r) => r.path === CLAUDE_PATH);
  assert.deepEqual(first.map((r) => [Boolean(r.body.stream), Boolean(r.body.tools[0].eager_input_streaming), Boolean(r.body.output_config)]), [[true, true, true], [true, false, true], [false, false, true]], '추론 강도는 빼지 않는다');
  assert.deepEqual([[...provider.streamUnsupported], provider.eagerUnsupported, provider.effortUnsupported.size], [['claude'], false, 0]);
  await ask(provider, 'claude-sonnet-5-5', () => {});
  assert.equal(gateway.requests.filter((r) => r.path === CLAUDE_PATH).length, 4, '다음 호출은 처음부터 스트리밍 없이 한 번만');
});

test('스트리밍: 게이트웨이가 스트리밍 요청에 보통 JSON 으로 답해도 그대로 읽는다', async (t) => {
  const gateway = await mockGateway(t, (req) => (req.path === CLAUDE_PATH ? claudeText('보통 답') : null));
  const { provider } = setup(t, gateway);
  assert.equal((await ask(provider, 'claude-sonnet-5-5', () => {})).message.content, '보통 답');
  assert.equal(gateway.requests.filter((r) => r.path === CLAUDE_PATH).length, 1);
});

test('스트리밍(chat completions): 글 조각과 도구 호출을 모으고, Gemini 의 thought_signature 와 마지막 조각의 사용량을 그대로 읽는다', async (t) => {
  const sig = { google: { thought_signature: 'AY89-sig' } };
  const d = (delta, extra = {}) => ({ id: 'x', choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: null, ...delta }, finish_reason: null, ...extra.choice }], ...extra.top });
  const gateway = await mockGateway(t, (req) => (req.path === '/v1/gateway/chat/completions/' ? { sse: sseChat([
    d({ content: '파일을 ' }), d({ content: '쓰겠습니다.' }),
    d({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"content":"가\\n나","path":"a.txt"}' }, extra_content: sig }] }),
    d({ content: '' }, { choice: { finish_reason: 'tool_calls' }, top: { usage: { prompt_tokens: 1790, completion_tokens: 13, total_tokens: 1876, prompt_tokens_details: null } } }),
  ]) } : null));
  const { provider } = setup(t, gateway);
  const deltas = [];
  const reply = await ask(provider, 'gemini-4-hydrogen', (x) => deltas.push(x));
  const sent = gateway.requests.find((r) => r.path.endsWith('/chat/completions/')).body;
  assert.deepEqual([sent.stream, sent.stream_options], [true, { include_usage: true }]);
  assert.equal(deltas.filter((x) => x.type === 'text').map((x) => x.text).join(''), '파일을 쓰겠습니다.');
  assert.deepEqual(reply.message.tool_calls, [{ id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"content":"가\\n나","path":"a.txt"}' }, extra_content: sig }]);
  assert.equal(reply.finishReason, 'tool_calls');
  assert.deepEqual(reply.usage, { input: 1790, cache_write: 0, cache_read: 0, output: 86 });
});

test('사용량 기록기: 한도는 팩트챗이 알려 준 값을 따르고, 받은 뒤에 쓴 만큼을 잔액에서 뺀다', (t) => {
  const { dir } = tempDir(t, '한도');
  const model = 'claude-sonnet-5-5';
  const spend = (tracker) => tracker.record({ model, usage: { input_tokens: 1_000_000, output_tokens: 0 } }).credits;

  // 정한 한도가 없고 잔액도 못 받았으면 기본값 5,000 과 이 앱의 기록
  const free = new UsageTracker({ tracesFile: path.join(dir, 'a', 'traces.jsonl'), pricing });
  assert.deepEqual({ source: free.summary().source, budget: free.summary().budget, used: free.summary().used }, { source: 'default', budget: 5000, used: 0 });

  // 잔액을 받으면 그 한도를 따른다(5,000 에 묶이지 않는다)
  free.setLive({ quota: 10000, used: 5300, remaining: 4700 });
  assert.deepEqual(free.summary(), { used: 5300, budget: 10000, remaining: 4700, month: free.month, blocked: false, source: 'live', appUsed: 0 });
  const cost = spend(free);
  assert.ok(cost > 0);
  const after = free.summary();
  assert.equal(after.used, Math.round((5300 + cost) * 1000) / 1000, '받은 뒤에 쓴 만큼 더한다');
  assert.equal(after.remaining, Math.round((4700 - cost) * 1000) / 1000);
  assert.equal(after.appUsed, cost);
  // 다시 받으면 그 값이 기준이 된다(이미 반영된 사용량을 두 번 빼지 않는다)
  free.setLive({ quota: 10000, used: 5300 + cost, remaining: 4700 - cost });
  assert.equal(free.summary().remaining, Math.round((4700 - cost) * 1000) / 1000);

  // 실제 잔액이 바닥이면 앱 기록이 얼마든 멈춘다
  free.setLive({ quota: 10000, used: 10000, remaining: 0 });
  assert.equal(free.summary().blocked, true);
  assert.throws(() => free.guard({ model, inputChars: 10, maxTokens: 10 }), BudgetError);
  free.setLive({ quota: 10000, used: 9999.999, remaining: 0.001 });
  assert.throws(() => free.guard({ model, inputChars: 100_000, maxTokens: 4000 }), /남은 크레딧\(0\.001\)으로는 다음 호출/);
  free.setLive(null);
  assert.equal(free.summary().source, 'default', '지우면 기본값으로 돌아간다');

  // .env 로 정한 한도가 있으면 이 앱의 기록으로 그 한도를 지키되, 실제 잔액이 더 적으면 그쪽을 따른다
  const capped = new UsageTracker({ tracesFile: path.join(dir, 'b', 'traces.jsonl'), pricing, budget: 3000 });
  assert.deepEqual({ source: capped.summary().source, budget: capped.summary().budget, remaining: capped.summary().remaining }, { source: 'cap', budget: 3000, remaining: 3000 });
  capped.setLive({ quota: 10000, used: 9500, remaining: 500 });
  assert.deepEqual({ source: capped.summary().source, budget: capped.summary().budget, used: capped.summary().used, remaining: capped.summary().remaining }, { source: 'cap', budget: 3000, used: 0, remaining: 500 });
});

// ------------------------------------------------------------ 출력 상한에서 끊긴 응답(가짜 게이트웨이 → 공급자 → 에이전트 루프)
test('상한에서 끊긴 응답: 공급자 세 경로 모두 끝까지 온 호출만 돌리고, 끊긴 호출은 빈 경로로 돌리지 않는다', async (t) => {
  const { runAgentLoop, CUT_CALL_RESULT } = await import('../src/agent-loop.mjs');
  const full = { path: 'a.txt', content: '온전한 파일' };
  const finalUsage = { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 32000 };
  // Claude 스트리밍: 둘째 도구 호출은 입력이 하나도 오기 전에 상한에 닿았다(예전에는 빈 인자 {} 로 돌아 '경로가 비어 있습니다'가 났다)
  const claudeCutStream = sseAnthropic([
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 4, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write_file', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(full) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'write_file', input: {} } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: finalUsage },
    { type: 'message_stop' },
  ]);
  // Claude 한 번에 받기: 공급자가 잘린 입력을 닫힌 JSON 으로 고쳐 줄 수 있다
  const claudeCutJson = { status: 200, json: { id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'write_file', input: full }, { type: 'tool_use', id: 'toolu_2', name: 'write_file', input: { path: 'b.txt', content: '잘린 내' } }], stop_reason: 'max_tokens', usage: finalUsage } };
  // OpenAI 호환(gemini): 끊긴 호출의 인자가 비어서 온다
  const chatCut = { status: 200, json: { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify(full) } }, { id: 'call_2', type: 'function', function: { name: 'write_file', arguments: '' } }] }, finish_reason: 'length' }], usage: usage(4, 32000) } };
  const cases = [
    { name: 'Claude 스트리밍', model: 'claude-sonnet-5-5', first: { sse: claudeCutStream }, done: claudeText('끝났습니다.') },
    { name: 'Claude 한 번에 받기', model: 'claude-sonnet-5-5', first: claudeCutJson, done: claudeText('끝났습니다.'), streaming: false },
    { name: 'OpenAI 호환', model: 'gemini-4-hydrogen', first: chatCut, done: textReply('끝났습니다.') },
  ];
  for (const c of cases) {
    let n = 0;
    const gateway = await mockGateway(t, (req) => (req.path === CLAUDE_PATH || req.path.endsWith('/chat/completions/') ? (n++ === 0 ? c.first : c.done) : null));
    const { provider: base } = setup(t, gateway);
    const provider = c.streaming === false ? new FactChatProvider({ baseUrl: gateway.url, getKey: () => TEST_KEY, sleep: noSleep, streaming: false }) : base;
    const { dir } = tempDir(t, `작업 ${c.name}`);
    mkdirSync(dir, { recursive: true });
    const events = [];
    const result = await runAgentLoop({ provider, model: c.model, system: 's', user: '두 파일 써줘', root: dir, maxTokens: 32000, onEvent: (e) => events.push(e) });
    assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), '온전한 파일', `${c.name}: 앞쪽 호출은 실행된다`);
    assert.equal(existsSync(path.join(dir, 'b.txt')), false, `${c.name}: 끊긴 호출은 쓰지 않는다`);
    assert.equal(result.stats.cut, 1, c.name);
    assert.equal(result.stats.denied, 0, c.name);
    const tools = events.filter((e) => e.type === 'tool');
    assert.ok(!tools.some((e) => /경로가 비어/.test(e.summary)), `${c.name}: 빈 경로 거부가 뜨지 않는다`);
    assert.match(tools[1].summary, /^실행하지 않음: 출력이 상한/, c.name);
    const sent = JSON.stringify(gateway.requests[1].body.messages);
    assert.ok(sent.includes(JSON.stringify(CUT_CALL_RESULT).slice(1, -1)), `${c.name}: 다음 호출에 새 안내가 실린다`);
  }
});
