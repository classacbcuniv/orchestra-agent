// 실시간 보기: 스트리밍 중인 도구 입력에서 대상 파일과 쓰는 중인 내용을 미리 읽는다
import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgentLoop } from '../src/agent-loop.mjs';
import { liveView, peekJsonString } from '../src/engine.mjs';
import { tempDir } from './helpers.mjs';

test('peekJsonString: 아직 다 오지 않은 JSON 에서 문자열 값을 지금까지 온 데까지 읽는다', () => {
  assert.equal(peekJsonString('{"pa', 'path'), null);
  assert.deepEqual(peekJsonString('{"path": "js/ap', 'path'), { value: 'js/ap', done: false });
  assert.deepEqual(peekJsonString('{"path": "js/app.js", "content": "a\\n', 'path'), { value: 'js/app.js', done: true });
  assert.deepEqual(peekJsonString('{"path":"a.txt","content":"첫 줄\\n둘째 \\"줄\\" \\\\ \\uAC00\\', 'content'), { value: '첫 줄\n둘째 "줄" \\ 가', done: false }, '반만 온 이스케이프는 버린다');
  assert.deepEqual(peekJsonString('{"content":"x\\u00', 'content'), { value: 'x', done: false });
  assert.deepEqual(peekJsonString('{"content":"끝","path":"b.txt"}', 'path'), { value: 'b.txt', done: true }, '키 순서가 달라도 읽는다');
});

test('liveView: 쓰는 중인 글의 끝부분과, 도구마다 대상 파일 · 줄 수 · 마지막 8줄을 준다', () => {
  const content = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\\n');
  const view = liveView({ who: 'draft', quiet: false, thinking: true, text: '가'.repeat(2000), tools: [undefined, { name: 'write_file', json: `{"path": "src/a.mjs", "content": "${content}` }, { name: 'list_files', json: '' }] });
  assert.deepEqual([view.who, view.thinking, view.chars, view.text.length], ['draft', true, 2000, 1500]);
  assert.deepEqual(view.tools[0], { name: 'write_file', path: 'src/a.mjs', lines: 20, tail: Array.from({ length: 8 }, (_, i) => `line ${i + 13}`).join('\n'), chars: view.tools[0].chars });
  assert.deepEqual([view.tools[1].name, view.tools[1].path, view.tools[1].lines, view.tools[1].tail], ['list_files', '', 0, '']);
  const quiet = liveView({ who: 'review', quiet: true, thinking: false, text: '{"verdict":"approve"}', tools: [] });
  assert.deepEqual([quiet.text, quiet.chars], ['', 21], '검토 답(JSON)은 글자 수만 보낸다');
  assert.equal(liveView({ who: 'draft', text: '', tools: [{ name: 'write_file', json: '{"path": "src/a' }] }).tools[0].path, '', '경로가 다 오기 전에는 비워 둔다');
});

test('runAgentLoop: 스트리밍 조각을 delta 이벤트로 넘긴다', async (t) => {
  const { dir } = tempDir(t, '작업 폴더');
  const events = [];
  const provider = { chat: async ({ onDelta }) => { onDelta({ type: 'text', text: '끝' }); onDelta({ type: 'tool', index: 1, name: 'write_file' }); return { message: { content: '끝' }, finishReason: 'stop', credits: 0, usage: null }; } };
  await runAgentLoop({ provider, model: 'm', system: 's', user: 'u', root: dir, onEvent: (e) => events.push(e) });
  assert.deepEqual(events.filter((e) => e.type === 'delta'), [{ type: 'delta', delta: 'text', text: '끝', turn: 1 }, { type: 'delta', delta: 'tool', index: 1, name: 'write_file', turn: 1 }]);
});
