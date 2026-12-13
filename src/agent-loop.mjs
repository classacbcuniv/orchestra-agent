// 코딩 에이전트 루프(초안·수정 대화가 함께 쓴다). 도구는 다섯 개뿐이다: read_file, write_file, edit_file, list_files, run_test.
// 모든 경로는 sandbox.mjs 를 거친다. 작업 폴더 바깥과 잠긴 경로(tests/, design/, .env)는 쓸 수 없다.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HIDDEN_DIRS, LOCKED_DIRS, SandboxError, assertReadable, assertWritable, hideLocalPaths, resolveInside, toRel } from './sandbox.mjs';

const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });

/** 모델에 주는 도구 정의(OpenAI 호환 function calling). 다섯 개를 넘기지 않는다. */
export const TOOL_DEFS = [
  fn('list_files', '작업 폴더의 파일과 폴더 목록을 본다. path를 비우면 최상위부터 전체를 보여 준다.', { path: { type: 'string', description: '작업 폴더 기준 상대 경로 (선택)' } }, []),
  fn('read_file', '글 파일을 읽는다. 긴 파일은 offset(시작 줄, 1부터)과 limit(줄 수)으로 나눠 읽는다.', { path: { type: 'string', description: '작업 폴더 기준 상대 경로' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, ['path']),
  fn('write_file', '파일을 새로 쓰거나 통째로 덮어쓴다. 없는 폴더는 만들어진다.', { path: { type: 'string', description: '작업 폴더 기준 상대 경로' }, content: { type: 'string', description: '파일 전체 내용' } }, ['path', 'content']),
  fn('edit_file', '파일 안의 글 한 곳을 바꾼다. old_text는 파일에 정확히 한 번만 나와야 한다(replace_all이 true면 전부 바꾼다).', { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, ['path', 'old_text', 'new_text']),
  fn('run_test', 'tests/ 폴더의 시험(node --test)을 돌려 결과를 본다. 인자는 없다.', {}, []),
];

const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 24_000;
const MAX_WRITE_CHARS = 1_000_000;
const MAX_LIST = 400;
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.woff', '.woff2', '.ttf', '.mp3', '.mp4', '.wasm', '.exe', '.dll']);

/**
 * 도구 실행기. run(name, args) 는 항상 글(모델에게 돌려줄 결과)을 돌려주고 던지지 않는다.
 * @param {string} root 작업 폴더
 * @param {{ runTests?: () => Promise<{ text: string }>, onEvent?: (e: object) => void, unlocked?: string[] }} [options] unlocked: 이번 작업에서 쓰기를 풀어 줄 잠긴 폴더(tests 만 가능)
 */
const clipLine = (line) => (line.length > 160 ? line.slice(0, 160) + '…' : line);
/** 글의 앞 몇 줄만(화면의 로그용). */
function headLines(text, max, prefix = '') {
  const lines = String(text).replace(/\r/g, '').replace(/\n+$/, '').split('\n'); // 끝의 빈 줄은 보여 주지 않는다
  const shown = lines.slice(0, max).map((line) => prefix + clipLine(line));
  if (lines.length > max) shown.push(`${prefix ? '  ' : ''}… (+${lines.length - max}줄)`);
  return shown.join('\n');
}
/**
 * 도구 한 번을 화면의 로그에 어떻게 보여 줄지: 한 줄 요약과, 그 아래에 붙일 자세한 내용(쓴 파일의 앞부분 · 바꾼 곳의 전후 · 폴더 목록 · 시험 출력).
 * 모델에게 돌려주는 결과 글은 건드리지 않는다. done 은 그 도구가 실제로 일을 했는지(읽었다 · 썼다 · 바꿨다)다.
 */
export function describeTool(name, args, text, done) {
  const lines = String(text).split('\n');
  const first = lines[0].slice(0, 160);
  if (!done) return { summary: first, detail: '' };
  if (name === 'read_file') {
    const part = String(text).match(/… \(전체 (\d+)줄 가운데 (\d+)~(\d+)줄/);
    return { summary: part ? `${part[2]}~${part[3]}줄 읽음 (전체 ${part[1]}줄)` : `${lines.length}줄 읽음`, detail: '' };
  }
  if (name === 'write_file') return { summary: first.replace(/^(새로 씀|덮어씀): .* \((\d+줄)\)$/, '$1 · $2'), detail: headLines(args.content, 6) };
  if (name === 'edit_file') return { summary: first.replace(/^바꿈: .* \((\d+곳)\)$/, '바꿈 · $1'), detail: `${headLines(args.old_text, 6, '- ')}\n${headLines(args.new_text, 6, '+ ')}` };
  if (name === 'list_files') return { summary: first === '(비어 있음)' ? first : `항목 ${lines.length}개`, detail: first === '(비어 있음)' ? '' : headLines(text, 10) };
  if (name === 'run_test') return { summary: first, detail: lines.length > 1 ? headLines(lines.slice(1).join('\n').trim(), 12) : '' };
  return { summary: first, detail: '' };
}

export function createToolbox(root, { runTests = null, onEvent = () => {}, unlocked = [] } = {}) {
  const stats = { reads: 0, writes: 0, edits: 0, tests: 0, denied: 0, cut: 0, touched: new Set() };

  const listFiles = ({ path: rel = '' } = {}) => {
    const start = rel && rel !== '.' ? assertReadable(root, rel) : path.resolve(root);
    if (!existsSync(start)) return `없는 경로입니다: ${rel}`;
    if (!statSync(start).isDirectory()) return `폴더가 아닙니다: ${rel}`;
    const out = [];
    const walk = (dir) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (out.length >= MAX_LIST) return;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        const shown = toRel(root, full);
        const top = shown.split('/')[0].toLowerCase();
        if (HIDDEN_DIRS.includes(top) || /^\.env(\..*)?$/i.test(entry.name) || /^\.orchestra-write-test-/.test(entry.name)) continue;
        if (entry.isDirectory()) { out.push(`${shown}/${LOCKED_DIRS.includes(top) && !unlocked.includes(top) && shown.toLowerCase() === top ? '  (잠김: 읽기 전용)' : ''}`); walk(full); }
        else if (entry.isFile()) out.push(`${shown}  (${statSync(full).size}바이트)`);
      }
    };
    walk(start);
    if (!out.length) return '(비어 있음)';
    return out.join('\n') + (out.length >= MAX_LIST ? `\n… (${MAX_LIST}개까지만 보임. path로 좁혀 보세요)` : '');
  };

  const readFile = ({ path: rel, offset, limit } = {}) => {
    const file = assertReadable(root, rel);
    if (!existsSync(file)) return `없는 파일입니다: ${rel}`;
    if (statSync(file).isDirectory()) return `폴더입니다. list_files를 쓰세요: ${rel}`;
    if (BINARY_EXT.has(path.extname(file).toLowerCase())) return `글 파일이 아닙니다(${path.extname(file)}). 이미지 시안은 첫 메시지에 첨부돼 있습니다.`;
    const lines = readFileSync(file, 'utf8').split('\n');
    const from = Math.max(1, Number(offset) || 1);
    const count = Math.min(MAX_READ_LINES, Math.max(1, Number(limit) || MAX_READ_LINES));
    let text = lines.slice(from - 1, from - 1 + count).join('\n');
    let cut = false;
    if (text.length > MAX_READ_CHARS) { text = text.slice(0, MAX_READ_CHARS); cut = true; }
    const last = Math.min(lines.length, from - 1 + count);
    stats.reads += 1;
    const more = last < lines.length || cut ? `\n… (전체 ${lines.length}줄 가운데 ${from}~${last}줄${cut ? ', 글자 수 상한에서 잘림' : ''}. offset으로 이어 읽으세요)` : '';
    return text + more;
  };

  const writeFile = ({ path: rel, content } = {}) => {
    if (typeof content !== 'string') return 'content가 글이 아닙니다.';
    if (content.length > MAX_WRITE_CHARS) return `파일이 너무 큽니다(${content.length}자). 나눠서 쓰세요.`;
    const file = assertWritable(root, rel, { unlocked });
    if (existsSync(file) && statSync(file).isDirectory()) return `폴더가 있는 자리입니다: ${rel}`;
    const existed = existsSync(file);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
    stats.writes += 1; stats.touched.add(toRel(root, file));
    return `${existed ? '덮어씀' : '새로 씀'}: ${toRel(root, file)} (${content.split('\n').length}줄)`;
  };

  const editFile = ({ path: rel, old_text: oldText, new_text: newText, replace_all: all } = {}) => {
    if (typeof oldText !== 'string' || typeof newText !== 'string') return 'old_text와 new_text가 글이어야 합니다.';
    if (!oldText) return 'old_text가 비어 있습니다.';
    const file = assertWritable(root, rel, { unlocked });
    if (!existsSync(file)) return `없는 파일입니다: ${rel}`;
    const before = readFileSync(file, 'utf8');
    const hits = before.split(oldText).length - 1;
    if (hits === 0) return 'old_text를 파일에서 찾지 못했습니다. read_file로 지금 내용을 확인하세요(공백·줄바꿈까지 같아야 합니다).';
    if (hits > 1 && !all) return `old_text가 ${hits}번 나옵니다. 앞뒤 글을 더 넣어 한 곳만 가리키거나 replace_all을 쓰세요.`;
    const after = all ? before.split(oldText).join(newText) : before.replace(oldText, () => newText);
    if (after.length > MAX_WRITE_CHARS) return '바꾼 뒤 파일이 너무 큽니다.';
    writeFileSync(file, after, 'utf8');
    stats.edits += 1; stats.touched.add(toRel(root, file));
    return `바꿈: ${toRel(root, file)} (${all ? hits : 1}곳)`;
  };

  const handlers = { list_files: listFiles, read_file: readFile, write_file: writeFile, edit_file: editFile };

  return {
    stats,
    async run(name, args) {
      const target = typeof args?.path === 'string' ? args.path : '';
      const was = stats.reads + stats.writes + stats.edits;
      let text; let ok = true; let listed = false;
      try {
        if (name === 'run_test') {
          stats.tests += 1;
          text = runTests ? hideLocalPaths((await runTests()).text, root) : '이 작업에서는 시험을 돌릴 수 없습니다.';
        } else if (handlers[name]) {
          if (name !== 'list_files') resolveInside(root, target); // 경로부터 검사해 오류 문구를 고르게 한다
          text = handlers[name](args || {});
          listed = name === 'list_files' && !/^(없는 경로입니다|폴더가 아닙니다)/.test(text);
        } else {
          ok = false;
          text = `없는 도구입니다: ${name}. 쓸 수 있는 도구: ${TOOL_DEFS.map((t) => t.function.name).join(', ')}`;
        }
      } catch (error) {
        ok = false;
        if (error instanceof SandboxError) { stats.denied += 1; text = `거부됨: ${error.message}`; }
        else text = `실패: ${hideLocalPaths(String(error?.message || error), root).slice(0, 300)}`;
      }
      const done = ok && (name === 'run_test' || listed || stats.reads + stats.writes + stats.edits > was);
      onEvent({ type: 'tool', name, path: target, ok, ...describeTool(name, args || {}, String(text), done) });
      return String(text);
    },
    /** 출력 상한에서 끊겨 돌리지 않은 호출을 화면의 로그에 알린다(도구는 돌리지 않는다). */
    skipCut(name, rawArgs, maxTokens) {
      stats.cut += 1;
      const raw = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
      const parsed = parseToolArgs(rawArgs);
      const target = typeof parsed?.path === 'string' ? parsed.path : (raw.match(/"path"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? '');
      const limit = Number(maxTokens) > 0 ? `(${Number(maxTokens).toLocaleString('ko-KR')}토큰)` : '';
      onEvent({ type: 'tool', name, path: target.slice(0, 200), ok: false, summary: `실행하지 않음: 출력이 상한${limit}에서 끊겨 인자가 끝까지 오지 않았습니다. 다시 보내게 합니다.`, detail: '' });
    },
  };
}

/** 출력 상한에서 끊겨 돌리지 않은 호출에 모델에게 돌려주는 결과. */
export const CUT_CALL_RESULT = '출력이 상한에서 끊겨 이 호출은 실행하지 않았습니다(인자가 끝까지 오지 않았습니다). 같은 파일을 다시 보내되, 한 응답에는 파일 하나만 쓰고, 큰 파일은 write_file로 앞부분을 쓴 뒤 edit_file로 이어 붙이세요(앞서 쓴 끝부분을 old_text로 잡아 그 뒤에 덧붙입니다).';

/**
 * 출력 상한에서 끊긴 응답(finishReason 'length')에서 돌리면 안 되는 도구 호출을 고른다.
 *  - 응답이 도구 호출로 끝났으면 그 마지막 호출이 끊긴 것이다. 인자 JSON 이 닫혀 있어도 믿지 않는다:
 *    한 번에 받는 경로(스트리밍이 꺼졌거나 끊겨 다시 부른 때)와 OpenAI 호환 경로는 공급자가 만든 인자를 그대로 받으므로, 잘린 입력이 {} 나 고쳐 닫힌 JSON 으로 올 수 있다.
 *    Claude 경로는 받은 블록 차례를 보고, 마지막 블록이 그 호출일 때만 고른다(뒤에 글이 더 왔으면 호출은 끝까지 온 것이다). OpenAI 호환 경로는 차례를 모르므로 마지막 호출을 고른다.
 *  - 인자 JSON 이 깨진 호출도 고른다.
 * 같은 응답에서 인자가 끝까지 온 앞쪽 호출은 고르지 않는다. 상한에서 끊긴 응답이 아니면 빈 집합이다.
 */
export function findCutCalls(reply, calls) {
  const cut = new Set();
  if (reply?.finishReason !== 'length' || !calls?.length) return cut;
  const last = calls[calls.length - 1];
  const blocks = Array.isArray(reply.message?._blocks) ? reply.message._blocks.filter(Boolean) : null;
  const tail = blocks?.[blocks.length - 1];
  if (!blocks || (tail?.type === 'tool_use' && tail.id === last.id)) cut.add(last);
  for (const call of calls) if (parseToolArgs(call.function?.arguments) === null) cut.add(call);
  return cut;
}

/** 모델이 준 도구 인자(JSON 글)를 읽는다. 깨졌으면 null. */
export function parseToolArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw ?? '').trim();
  if (!text) return {};
  try { const value = JSON.parse(text); return value && typeof value === 'object' ? value : null; } catch { return null; }
}

/**
 * 에이전트 루프를 한 세션 돌린다. 세션마다 메시지를 새로 만들기 때문에, 다시 부르면 그 자체가 새 컨텍스트다.
 * @returns {Promise<{ text: string, turns: number, stopReason: 'done'|'max_turns', stats: object }>}
 */
export async function runAgentLoop({ provider, model, system, user, root, runTests = null, maxTurns = 60, maxTokens = 32000, effort, meta = {}, signal, onEvent = () => {}, unlocked = [] }) {
  const toolbox = createToolbox(root, { runTests, onEvent, unlocked });
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let turns = 0; let nudges = 0; let lastText = '';
  while (turns < maxTurns) {
    if (signal?.aborted) throw Object.assign(new Error('작업을 중지했습니다.'), { code: 'aborted' });
    turns += 1;
    const reply = await provider.chat({ model, messages, tools: TOOL_DEFS, maxTokens, effort, meta, signal, onDelta: (delta) => onEvent({ ...delta, type: 'delta', delta: delta.type, turn: turns }) });
    const msg = reply.message;
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls.filter((c) => c?.function?.name) : [];
    const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p) => p?.text || '').join('') : '';
    if (text.trim()) { lastText = text.trim(); onEvent({ type: 'say', text: lastText, turn: turns }); }
    onEvent({ type: 'turn', turn: turns, credits: reply.credits, usage: reply.usage });

    const kept = { role: 'assistant', content: text || null };
    // extra_content 는 모델이 붙여 보낸 값이다(Gemini 의 thought_signature). 빼고 돌려보내면 다음 호출이 400 으로 거절되므로 그대로 둔다.
    if (calls.length) kept.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.function.name, arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}) }, ...(c.extra_content ? { extra_content: c.extra_content } : {}) }));
    if (msg.extra_content) kept.extra_content = msg.extra_content;
    if (Array.isArray(msg._blocks)) kept._blocks = msg._blocks; // Claude 경로에서 받은 원래 블록. 다음 호출에 그대로 돌려보낸다
    messages.push(kept);

    if (!calls.length) {
      // 출력 한도에서 끊겼으면 두 번까지 이어 가게 한다
      if (reply.finishReason === 'length' && nudges < 2) { nudges += 1; messages.push({ role: 'user', content: '출력이 중간에 끊겼습니다. 끊긴 곳부터 이어서 마무리해 주세요. 큰 파일은 나눠서 쓰세요.' }); continue; }
      return { text: lastText, turns, stopReason: 'done', stats: { ...toolbox.stats, touched: [...toolbox.stats.touched] } };
    }
    // 출력 상한에서 끊긴 응답이면 끊긴 호출은 돌리지 않고 다시 보내라고 알린다(빈 인자로 돌려 '경로가 비어 있습니다'가 나거나 잘린 파일이 쓰이지 않게)
    const cut = findCutCalls(reply, calls);
    for (const call of calls) {
      if (signal?.aborted) throw Object.assign(new Error('작업을 중지했습니다.'), { code: 'aborted' });
      if (cut.has(call)) {
        toolbox.skipCut(call.function.name, call.function.arguments, maxTokens);
        messages.push({ role: 'tool', tool_call_id: call.id, content: CUT_CALL_RESULT });
        continue;
      }
      const args = parseToolArgs(call.function.arguments);
      const result = args === null
        ? '도구 인자를 읽지 못했습니다(JSON이 깨졌습니다). 출력이 끊겼다면 파일을 더 작게 나눠 다시 보내세요.'
        : await toolbox.run(call.function.name, args);
      messages.push({ role: 'tool', tool_call_id: call.id, content: result });
    }
  }
  onEvent({ type: 'say', text: `도구 호출 상한(${maxTurns}턴)에 닿아 여기서 멈춥니다.`, turn: turns });
  return { text: lastText, turns, stopReason: 'max_turns', stats: { ...toolbox.stats, touched: [...toolbox.stats.touched] } };
}
