// 파일 샌드박스 잠금과 에이전트 도구 5개
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TOOL_DEFS, createToolbox, parseToolArgs, runAgentLoop } from '../src/agent-loop.mjs';
import { homedir } from 'node:os';
import { SandboxError, assertReadable, assertWritable, hideLocalPaths, resolveInside } from '../src/sandbox.mjs';
import { tempDir } from './helpers.mjs';

function workspace(t) {
  const { base, dir } = tempDir(t, '작업 폴더 (한글 공백)');
  for (const [rel, content] of Object.entries({ 'index.html': '<h1>안녕</h1>', 'js/app.js': 'const a = 1;\nconst b = 2;\n', 'tests/a.test.mjs': '// 시험', 'design/시안.png': 'png', '.env': 'SECRET=1', '.orchestra/runs/r1/usage.json': '{}' })) {
    const file = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  writeFileSync(path.join(base, '바깥 파일.txt'), '바깥');
  return { base, dir };
}
const denied = (fn, code) => assert.throws(fn, (error) => error instanceof SandboxError && (!code || error.code === code));

test('resolveInside: 작업 폴더 안은 통과, 바깥은 거부 (.. · 절대경로 · 다른 드라이브)', (t) => {
  const { base, dir } = workspace(t);
  assert.equal(resolveInside(dir, 'js/app.js'), path.join(dir, 'js', 'app.js'));
  assert.equal(resolveInside(dir, 'js\\app.js'), path.join(dir, 'js', 'app.js'));
  assert.equal(resolveInside(dir, '새 폴더/새 파일.txt'), path.join(dir, '새 폴더', '새 파일.txt'));
  denied(() => resolveInside(dir, '../바깥 파일.txt'), 'outside');
  denied(() => resolveInside(dir, 'js/../../바깥 파일.txt'), 'outside');
  denied(() => resolveInside(dir, path.join(base, '바깥 파일.txt')), 'outside');
  denied(() => resolveInside(dir, 'Z:\\other\\file.txt'), 'outside');
  denied(() => resolveInside(dir, '\\\\server\\share\\file.txt'), 'outside');
  denied(() => resolveInside(dir, ''), 'invalid');
});

test('resolveInside: Windows에서 잠금을 비켜 가는 이름을 받지 않는다', (t) => {
  const { dir } = workspace(t);
  for (const bad of ['tests./x.mjs', 'tests /x.mjs', 'TESTS~1/x.mjs', 'js/app.js:stream', 'nul', 'con.txt', 'js/a?.js']) denied(() => resolveInside(dir, bad), 'invalid');
});

test('resolveInside: 바깥을 가리키는 링크로 빠져나가지 못한다', (t) => {
  const { base, dir } = workspace(t);
  try { symlinkSync(base, path.join(dir, '바깥으로'), 'junction'); }
  catch { t.skip('이 환경에서는 링크를 만들 수 없음'); return; }
  denied(() => resolveInside(dir, '바깥으로/바깥 파일.txt'), 'outside');
});

test('잠긴 경로: tests/ · design/ · .env 는 쓸 수 없고, .env 는 읽을 수도 없다', (t) => {
  const { dir } = workspace(t);
  for (const rel of ['tests/a.test.mjs', 'tests/new.test.mjs', 'TESTS/a.test.mjs', 'design/시안.png', 'Design/new.png', '.env', '.ENV', '.env.local', 'config/.env', '.git/config', '.orchestra/x', 'node_modules/a/index.js']) {
    denied(() => assertWritable(dir, rel), 'locked');
  }
  assert.ok(assertWritable(dir, 'js/app.js'));
  assert.ok(assertWritable(dir, 'testsuite/ok.js'), 'tests 로 시작만 하는 다른 폴더는 잠기지 않는다');
  assert.ok(assertReadable(dir, 'tests/a.test.mjs'), 'tests/ 는 읽을 수 있다');
  assert.ok(assertReadable(dir, 'design/시안.png'));
  for (const rel of ['.env', '.env.local', '.git/config', '.orchestra/runs/r1/usage.json']) denied(() => assertReadable(dir, rel), 'locked');
});

test('도구는 다섯 개뿐이다', () => {
  assert.deepEqual(TOOL_DEFS.map((t) => t.function.name).sort(), ['edit_file', 'list_files', 'read_file', 'run_test', 'write_file']);
});

test('도구: 쓰기·고치기·읽기·목록이 작업 폴더 안에서 돈다', async (t) => {
  const { dir } = workspace(t);
  const box = createToolbox(dir, { runTests: async () => ({ text: '시험 2개 · 통과 2 · 실패 0' }) });
  assert.match(await box.run('write_file', { path: 'css/새 스타일.css', content: 'body{}\n' }), /새로 씀/);
  assert.equal(readFileSync(path.join(dir, 'css', '새 스타일.css'), 'utf8'), 'body{}\n');
  assert.match(await box.run('edit_file', { path: 'js/app.js', old_text: 'const a = 1;', new_text: 'const a = 10;' }), /바꿈/);
  assert.equal(readFileSync(path.join(dir, 'js', 'app.js'), 'utf8'), 'const a = 10;\nconst b = 2;\n');
  assert.match(await box.run('edit_file', { path: 'js/app.js', old_text: 'const', new_text: 'let' }), /2번 나옵니다/);
  assert.match(await box.run('edit_file', { path: 'js/app.js', old_text: '없는 글', new_text: 'x' }), /찾지 못했습니다/);
  assert.match(await box.run('read_file', { path: 'js/app.js' }), /const a = 10;/);
  assert.match(await box.run('read_file', { path: 'tests/a.test.mjs' }), /시험/);
  const listing = await box.run('list_files', {});
  assert.match(listing, /index\.html/);
  assert.match(listing, /tests\/\s+\(잠김/);
  assert.ok(!listing.includes('.env') && !listing.includes('.orchestra'), '.env 와 앱 내부 폴더는 목록에 없다');
  assert.match(await box.run('run_test', {}), /통과 2/);
  assert.match(await box.run('delete_everything', {}), /없는 도구/);
});

test('도구: 잠긴 경로와 바깥 경로 쓰기는 거부되고 파일은 그대로다', async (t) => {
  const { base, dir } = workspace(t);
  const events = [];
  const box = createToolbox(dir, { onEvent: (e) => events.push(e) });
  for (const rel of ['tests/a.test.mjs', 'design/시안.png', '.env', '../바깥 파일.txt', path.join(base, '새 바깥.txt')]) {
    assert.match(await box.run('write_file', { path: rel, content: '덮어씀' }), /^거부됨/, rel);
  }
  assert.match(await box.run('edit_file', { path: 'tests/a.test.mjs', old_text: '시험', new_text: '통과' }), /^거부됨/);
  assert.match(await box.run('read_file', { path: '.env' }), /^거부됨/);
  assert.match(await box.run('read_file', { path: '../바깥 파일.txt' }), /^거부됨/);
  assert.match(await box.run('list_files', { path: '..' }), /^거부됨/);
  assert.equal(readFileSync(path.join(dir, 'tests', 'a.test.mjs'), 'utf8'), '// 시험');
  assert.equal(readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=1');
  assert.equal(readFileSync(path.join(base, '바깥 파일.txt'), 'utf8'), '바깥');
  assert.equal(existsSync(path.join(base, '새 바깥.txt')), false);
  assert.equal(box.stats.denied, 9);
  assert.ok(events.every((e) => e.ok === false));
});

test('parseToolArgs: 깨진 JSON은 null', () => {
  assert.deepEqual(parseToolArgs('{"path":"a"}'), { path: 'a' });
  assert.deepEqual(parseToolArgs(''), {});
  assert.equal(parseToolArgs('{"path":"a'), null);
});

test('runAgentLoop: 도구 호출 → 결과 전달 → 마무리. 세션마다 메시지가 새로 시작된다', async (t) => {
  const { dir } = workspace(t);
  const seen = [];
  const script = [
    { message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'out.txt', content: '결과' }) } }, { id: 'c2', function: { name: 'write_file', arguments: JSON.stringify({ path: 'tests/x.test.mjs', content: '몰래' }) } }] }, finishReason: 'tool_calls' },
    { message: { content: '끝났습니다.' }, finishReason: 'stop' },
  ];
  let i = 0;
  const provider = { chat: async (req) => { seen.push(JSON.parse(JSON.stringify(req.messages))); return { ...script[i++], credits: 1, usage: null }; } };
  const first = await runAgentLoop({ provider, model: 'm', system: 's', user: '첫 요청', root: dir });
  assert.equal(first.text, '끝났습니다.');
  assert.equal(first.turns, 2);
  assert.equal(first.stats.writes, 1);
  assert.equal(first.stats.denied, 1);
  assert.equal(readFileSync(path.join(dir, 'out.txt'), 'utf8'), '결과');
  assert.equal(existsSync(path.join(dir, 'tests', 'x.test.mjs')), false);
  const toolMessages = seen[1].filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 2);
  assert.match(toolMessages[1].content, /^거부됨/);

  i = 1; // 새 세션: 바로 마무리하는 답
  await runAgentLoop({ provider, model: 'm', system: 's', user: '수정 목록만', root: dir });
  const fresh = seen[seen.length - 1];
  assert.equal(fresh.length, 2, '새 세션은 system + user 두 개로 시작한다');
  assert.ok(!JSON.stringify(fresh).includes('첫 요청'), '앞 세션의 대화가 넘어가지 않는다');
});

// 출력 상한에서 끊긴 응답: 가짜 공급자가 정해 둔 답을 차례로 돌려주고, 모델에게 간 메시지와 화면 이벤트를 모은다
async function runScript(dir, script, options = {}) {
  const seen = []; const events = []; let i = 0;
  const provider = { chat: async (req) => { seen.push(JSON.parse(JSON.stringify(req.messages))); return { ...script[i++], credits: 1, usage: null }; } };
  const result = await runAgentLoop({ provider, model: 'm', system: 's', user: '요청', root: dir, maxTokens: 32000, onEvent: (e) => events.push(e), ...options });
  const toolResults = seen[1].filter((m) => m.role === 'tool');
  return { result, events: events.filter((e) => e.type === 'tool'), toolResults };
}
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
const DONE = { message: { content: '끝났습니다.' }, finishReason: 'stop' };

test('runAgentLoop: 상한에서 끊긴 응답의 빈 인자 호출은 돌리지 않고 다시 보내라고 알린다. 같은 응답의 온전한 호출은 돌린다', async (t) => {
  const { dir } = workspace(t);
  const { CUT_CALL_RESULT } = await import('../src/agent-loop.mjs');
  const script = [
    { message: { content: null, tool_calls: [call('c1', 'write_file', { path: 'index.html', content: '<h1>새 화면</h1>\n' }), call('c2', 'write_file', '')] }, finishReason: 'length' },
    DONE,
  ];
  const { result, events, toolResults } = await runScript(dir, script);
  assert.equal(readFileSync(path.join(dir, 'index.html'), 'utf8'), '<h1>새 화면</h1>\n', '앞쪽의 온전한 호출은 실행된다');
  assert.equal(toolResults.length, 2, '끊긴 호출에도 결과를 돌려준다');
  assert.match(toolResults[0].content, /^덮어씀/);
  assert.equal(toolResults[1].content, CUT_CALL_RESULT);
  assert.match(CUT_CALL_RESULT, /한 응답에는 파일 하나만/);
  assert.equal(result.stats.writes, 1);
  assert.equal(result.stats.cut, 1);
  assert.equal(result.stats.denied, 0, '빈 경로 거부로 세지 않는다');
  assert.equal(events.length, 2);
  assert.equal(events[1].ok, false);
  assert.match(events[1].summary, /^실행하지 않음: 출력이 상한\(32,000토큰\)에서 끊겨/);
  assert.ok(!events.some((e) => /경로가 비어/.test(e.summary)), '화면에 "경로가 비어 있습니다"가 뜨지 않는다');
});

test('runAgentLoop: 상한에서 끊긴 응답의 마지막 호출은 인자 JSON 이 닫혀 와도 돌리지 않는다(잘린 파일이 쓰이지 않는다)', async (t) => {
  const { dir } = workspace(t);
  // 한 번에 받는 Claude 경로: 공급자가 잘린 입력을 고쳐 닫아 줄 수 있다. 받은 블록의 맨 끝이 그 호출이다
  const truncated = { path: 'style.css', content: 'body { margin: 0; }\n.hero { col' };
  const blocks = [{ type: 'text', text: '두 파일을 씁니다.' }, { type: 'tool_use', id: 't1', name: 'write_file', input: { path: 'a.html', content: '<p>a</p>' } }, { type: 'tool_use', id: 't2', name: 'write_file', input: truncated }];
  const { events, toolResults, result } = await runScript(dir, [
    { message: { content: '두 파일을 씁니다.', tool_calls: [call('t1', 'write_file', blocks[1].input), call('t2', 'write_file', truncated)], _blocks: blocks }, finishReason: 'length' },
    DONE,
  ]);
  assert.equal(readFileSync(path.join(dir, 'a.html'), 'utf8'), '<p>a</p>');
  assert.equal(existsSync(path.join(dir, 'style.css')), false, '잘린 style.css 는 쓰이지 않는다');
  assert.match(toolResults[1].content, /상한에서 끊겨/);
  assert.equal(events[1].path, 'style.css', '화면 로그에는 어느 파일이 끊겼는지 보인다');
  assert.equal(result.stats.cut, 1);

  // 같은 Claude 경로라도 호출 뒤에 글이 더 왔다면(글에서 끊겼다면) 호출은 끝까지 온 것이므로 돌린다
  const { toolResults: after } = await runScript(dir, [
    { message: { content: '다 썼습니다. 이제', tool_calls: [call('t3', 'write_file', { path: 'b.html', content: '<p>b</p>' })], _blocks: [{ type: 'tool_use', id: 't3', name: 'write_file', input: { path: 'b.html', content: '<p>b</p>' } }, { type: 'text', text: '다 썼습니다. 이제' }] }, finishReason: 'length' },
    DONE,
  ]);
  assert.match(after[0].content, /^새로 씀/);
  assert.equal(readFileSync(path.join(dir, 'b.html'), 'utf8'), '<p>b</p>');
});

test('runAgentLoop: 상한에서 끊기지 않은 응답의 빈 경로는 지금처럼 거부한다', async (t) => {
  const { dir } = workspace(t);
  const { events, toolResults, result } = await runScript(dir, [
    { message: { content: null, tool_calls: [call('c1', 'write_file', {}), call('c2', 'write_file', '')] }, finishReason: 'tool_calls' },
    DONE,
  ]);
  assert.equal(toolResults[0].content, '거부됨: 경로가 비어 있습니다.');
  assert.equal(toolResults[1].content, '거부됨: 경로가 비어 있습니다.');
  assert.equal(events[0].summary, '거부됨: 경로가 비어 있습니다.');
  assert.equal(result.stats.cut, 0);
  assert.equal(result.stats.denied, 2);
});

test('초안·수정의 출력 한도: Claude 모델은 32,000, 출력 한도를 확인하지 않은 모델은 16,000 을 넘기지 않는다', async () => {
  const { agentMaxTokens } = await import('../src/engine.mjs');
  assert.equal(agentMaxTokens('claude-sonnet-5-5', 32000), 32000);
  assert.equal(agentMaxTokens('gemini-4-hydrogen', 32000), 16000);
  assert.equal(agentMaxTokens('gemini-4-hydrogen', 8000), 8000);
});

test('잠금 풀기: tests/ 만 작업에 따라 풀 수 있고, design/ · .env · .orchestra/ 는 풀리지 않는다', (t) => {
  const { dir } = workspace(t);
  const open = { unlocked: ['tests', 'design', '.orchestra', '.git'] };
  assert.ok(assertWritable(dir, 'tests/new.test.mjs', open));
  assert.ok(assertWritable(dir, 'TESTS/new.test.mjs', { unlocked: ['tests'] }));
  for (const rel of ['design/new.png', '.orchestra/x', '.git/config', '.env', 'tests/.env']) denied(() => assertWritable(dir, rel, open), 'locked');
  denied(() => assertWritable(dir, 'tests/new.test.mjs'), 'locked');
  denied(() => assertWritable(dir, '../tests/new.test.mjs', open), 'outside');
});

test('runAgentLoop: 모델이 도구 호출에 붙여 보낸 extra_content(Gemini 의 thought_signature)를 다음 호출에 그대로 돌려보낸다', async (t) => {
  // 팩트챗의 gemini-4-hydrogen 실측: 이 값을 빼고 돌려보내면 두 번째 호출이 400(Function call is missing a thought_signature)으로 거절된다
  const { dir } = workspace(t);
  const seen = [];
  const sig = { google: { thought_signature: 'AY89-signature' } };
  const script = [
    { message: { content: null, tool_calls: [{ id: 'c1', type: 'function', index: 0, function: { name: 'list_files', arguments: '{}' }, extra_content: sig }] }, finishReason: 'tool_calls' },
    { message: { content: '끝났습니다.', extra_content: sig }, finishReason: 'stop' },
  ];
  let i = 0;
  const provider = { chat: async (req) => { seen.push(JSON.parse(JSON.stringify(req.messages))); return { ...script[i++], credits: 1, usage: null }; } };
  await runAgentLoop({ provider, model: 'gemini-4-hydrogen', system: 's', user: '요청', root: dir });
  const replayed = seen[1].find((m) => m.role === 'assistant');
  assert.deepEqual(replayed.tool_calls, [{ id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' }, extra_content: sig }]);
});

test('describeTool: 화면 로그용 요약과 자세한 내용(쓴 파일의 앞부분 · 바꾼 곳의 전후 · 목록)을 만든다', async (t) => {
  const { describeTool } = await import('../src/agent-loop.mjs');
  const { dir } = workspace(t);
  const events = [];
  const box = createToolbox(dir, { onEvent: (e) => events.push(e), runTests: async () => ({ text: '시험 2개 · 통과 1 · 실패 1\n✖ 합계가 맞아야 한다\n  expected 3, got 2' }) });
  await box.run('list_files', {});
  await box.run('read_file', { path: 'js/app.js' });
  await box.run('write_file', { path: 'out.js', content: Array.from({ length: 9 }, (_, i) => `const v${i} = ${i};`).join('\n') });
  await box.run('edit_file', { path: 'js/app.js', old_text: 'const a = 1;', new_text: 'const a = 10;\nconst c = 3;' });
  await box.run('run_test', {});
  await box.run('read_file', { path: '없는 파일.js' });
  await box.run('write_file', { path: 'tests/x.test.mjs', content: 'x' });
  const [list, read, write, edit, test_, missing, denied] = events;
  assert.match(list.summary, /^항목 \d+개$/);
  assert.ok(list.detail.includes('index.html'));
  assert.deepEqual([read.summary, read.detail], ['3줄 읽음', '']);
  assert.equal(write.summary, '새로 씀 · 9줄');
  assert.equal(write.detail, 'const v0 = 0;\nconst v1 = 1;\nconst v2 = 2;\nconst v3 = 3;\nconst v4 = 4;\nconst v5 = 5;\n… (+3줄)');
  assert.deepEqual([edit.summary, edit.detail], ['바꿈 · 1곳', '- const a = 1;\n+ const a = 10;\n+ const c = 3;']);
  assert.deepEqual([test_.summary, test_.detail], ['시험 2개 · 통과 1 · 실패 1', '✖ 합계가 맞아야 한다\n  expected 3, got 2']);
  assert.deepEqual([missing.ok, missing.summary, missing.detail], [true, '없는 파일입니다: 없는 파일.js', ''], '일을 하지 못한 호출은 결과 글의 첫 줄만 보여 준다');
  assert.deepEqual([denied.ok, denied.detail], [false, '']);
  assert.match(denied.summary, /^거부됨/);
  assert.deepEqual(describeTool('read_file', {}, 'a\nb\n… (전체 900줄 가운데 1~400줄. offset으로 이어 읽으세요)', true).summary, '1~400줄 읽음 (전체 900줄)');
});

test('hideLocalPaths: 모델에게 보낼 글에서 작업 폴더와 사용자 폴더의 절대 경로를 가린다', () => {
  const root = path.join(homedir(), '작업 폴더', '내 앱');
  const slash = root.replace(/\\/g, '/');
  const text = [`EPERM: operation not permitted, open '${path.join(root, 'ro.txt')}'`, `at ${slash}/src/a.mjs:3:1`, `location: 'file:///${slash}/tests/a.test.mjs:5:1'`, JSON.stringify(path.join(root, 'b.js')), path.join(homedir(), 'AppData', 'npm'), path.join(root.toUpperCase(), 'C.JS')].join('\n');
  const out = hideLocalPaths(text, root);
  assert.equal(out.toLowerCase().includes(homedir().toLowerCase()), false, '사용자 폴더(계정 이름)가 남지 않는다');
  assert.match(out, /open '\.[\\/]ro\.txt'/);
  assert.match(out, /at \.\/src\/a\.mjs:3:1/);
  assert.match(out, /location: '\.\/tests\/a\.test\.mjs:5:1'/);
  assert.match(out, /~[\\/]AppData/);
  assert.equal(hideLocalPaths('경로가 없는 글', root), '경로가 없는 글');
  assert.equal(hideLocalPaths(null, root), '');
});
