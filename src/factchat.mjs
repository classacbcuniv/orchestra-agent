// 팩트챗 API Gateway 호출. 앱의 모든 LLM 호출은 이 클래스를 거친다.
//  - Claude 모델(claude-*)  : Anthropic Messages 형식(POST /claude/v1/messages/). 프롬프트 캐시 표시(cache_control)를 자동으로 붙인다.
//  - 그 밖의 모델(Gemini 등) : OpenAI 호환 형식(POST /chat/completions/). 캐시는 게이트웨이·모델이 알아서 한다(표시를 붙일 수 없다).
// 앱 안쪽(agent-loop · engine)은 언제나 OpenAI 호환 모양의 메시지를 쓰고, 형식 변환은 이 파일에서만 한다.
// 연결 테스트는 GET /models/ 로 한다.
import { createRedactor, validateKeyFormat } from './env.mjs';
import { BudgetError } from './usage.mjs';

export const DEFAULT_BASE_URL = 'https://api.baze.co/v1/gateway'; // 팩트챗(BAZE) API 키가 통하는 주소. 2026-12-10 실제 키로 확인

export class FactChatError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'FactChatError';
    this.code = code; // missing | invalid_format | auth | credit | rate | network | http | bad_response | refused | aborted
    Object.assign(this, detail);
  }
}

const MESSAGES = {
  missing: '발급받은 팩트챗 API 키를 입력해 주세요.',
  auth: 'API 키 인증에 실패했습니다(401). 키가 맞는지, 만료되거나 비활성화되지 않았는지 확인해 주세요.',
  forbidden: '이 키로는 접근이 거부됐습니다(403). 키 상태나 허용 IP 설정을 확인해 주세요.',
  credit: '팩트챗 크레딧이 부족합니다(402). 남은 크레딧을 확인해 주세요.',
  rate: '요청 한도를 넘었습니다(429). 잠시 뒤에 다시 시도해 주세요.',
  refused: '모델이 안전 정책에 따라 이 요청에 답하지 않았습니다. 요청 내용을 바꿔 다시 시도해 주세요.',
  network: '팩트챗 서버에 연결하지 못했습니다. 인터넷 연결과 게이트웨이 주소를 확인해 주세요.',
  timeout: '팩트챗 서버 응답이 너무 늦어 중단했습니다. 잠시 뒤에 다시 시도해 주세요.',
  aborted: '작업을 중지했습니다.',
};

/** HTTP 상태를 사용자에게 보여 줄 { code, message } 로 바꾼다. */
export function classifyStatus(status, detail = '') {
  const tail = detail ? ` (${detail})` : '';
  if (status === 401) return { code: 'auth', message: MESSAGES.auth };
  if (status === 403) return { code: 'auth', message: MESSAGES.forbidden };
  if (status === 402) return { code: 'credit', message: MESSAGES.credit + tail };
  if (status === 429) return { code: 'rate', message: MESSAGES.rate + tail };
  if (status >= 500) return { code: 'http', message: `팩트챗 서버 오류입니다(${status}). 잠시 뒤에 다시 시도해 주세요.${tail}` };
  return { code: 'http', message: `요청이 거절됐습니다(${status}).${tail}` };
}

function bodyDetail(text) {
  try {
    const data = JSON.parse(text);
    // 팩트챗은 { detail: { code, message } } 모양으로도 답한다
    const msg = data?.error?.message ?? data?.message ?? data?.detail?.message ?? data?.detail ?? data?.error;
    const code = data?.error?.code ?? data?.code;
    const parts = [typeof msg === 'string' ? msg : '', code !== undefined && code !== null ? `코드 ${code}` : ''].filter(Boolean);
    return parts.join(' · ').slice(0, 300);
  } catch {
    return String(text || '').replace(/\s+/g, ' ').slice(0, 200);
  }
}

const num = (value) => { const n = Number(value); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };

// ── Claude 모델: OpenAI 호환 모양 ↔ Anthropic Messages 형식 ─────────────────────────
export const CLAUDE_MESSAGES_PATH = '/claude/v1/messages/';
export const ANTHROPIC_VERSION = '2023-06-01'; // 팩트챗 문서가 적어 둔 값
export const CACHE_BETA = 'prompt-caching-2024-07-31'; // 팩트챗 문서가 프롬프트 캐시에 요구하는 헤더
const CACHE_MARK = { type: 'ephemeral' }; // 5분 캐시. 읽힐 때마다 5분이 다시 시작된다
const CACHEABLE = new Set(['text', 'image', 'document', 'tool_use', 'tool_result']);

export const isClaudeModel = (model) => /^claude-/i.test(String(model || ''));

function imageBlock(part) {
  const url = String(part?.image_url?.url ?? part?.image_url ?? '');
  const data = url.match(/^data:([^;,]+);base64,(.*)$/s);
  return data ? { type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } } : { type: 'image', source: { type: 'url', url } };
}

function userBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') { if (part.text) out.push({ type: 'text', text: String(part.text) }); }
    else if (part.type === 'image_url') out.push(imageBlock(part));
    else out.push(part);
  }
  return out;
}

function assistantBlocks(msg) {
  // 이 경로로 받은 답이면 받은 블록을 한 글자도 바꾸지 않고 돌려보낸다(추론 블록 포함). 바꾸면 캐시가 어긋나고 모델이 앞선 추론을 잃는다.
  if (Array.isArray(msg._blocks) && msg._blocks.length) return msg._blocks;
  const out = [];
  const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p) => p?.text || '').join('') : '';
  if (text) out.push({ type: 'text', text });
  for (const call of msg.tool_calls || []) {
    let input = {};
    try { const value = typeof call?.function?.arguments === 'string' ? JSON.parse(call.function.arguments || '{}') : call?.function?.arguments; if (value && typeof value === 'object') input = value; } catch { /* 깨진 인자는 빈 값으로 */ }
    out.push({ type: 'tool_use', id: call.id, name: call?.function?.name, input });
  }
  return out;
}

/**
 * OpenAI 호환 모양의 요청을 Anthropic Messages 요청 본문으로 바꾼다.
 * cache 가 참이면 캐시 표시를 두 곳에 붙인다: 시스템 글 끝(도구 정의 + 시스템 글), 마지막 메시지의 마지막 블록(지금까지의 대화 전체).
 * 다음 호출은 앞 호출이 표시해 둔 곳까지를 캐시에서 읽고, 새로 붙은 부분만 다시 계산한다. 표시는 호출마다 끝으로 옮겨 가며, 메시지 내용은 건드리지 않는다.
 */
export function toAnthropicBody({ model, messages, tools, maxTokens, effort, cache = false }) {
  const system = []; const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (role === 'user' && last?.role === 'user') last.content.push(...blocks); // 도구 결과 여러 개는 user 메시지 하나에 모은다
    else out.push({ role, content: [...blocks] });
  };
  for (const msg of messages || []) {
    if (msg?.role === 'system') { const text = userBlocks(msg.content).map((b) => b.text || '').join('\n'); if (text) system.push(text); }
    else if (msg?.role === 'user') push('user', userBlocks(msg.content));
    else if (msg?.role === 'assistant') push('assistant', assistantBlocks(msg));
    else if (msg?.role === 'tool') push('user', [{ type: 'tool_result', tool_use_id: msg.tool_call_id, content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') }]);
  }
  const body = { model, max_tokens: maxTokens, messages: out };
  if (system.length) body.system = [{ type: 'text', text: system.join('\n\n'), ...(cache ? { cache_control: CACHE_MARK } : {}) }];
  if (tools?.length) {
    body.tools = tools.map((tool) => ({ name: tool.function.name, description: tool.function.description, input_schema: tool.function.parameters }));
    if (cache && !system.length) body.tools[body.tools.length - 1] = { ...body.tools[body.tools.length - 1], cache_control: CACHE_MARK };
  }
  if (effort) body.output_config = { effort };
  if (cache && out.length) {
    const blocks = out[out.length - 1].content;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      if (CACHEABLE.has(blocks[i]?.type)) { blocks[i] = { ...blocks[i], cache_control: CACHE_MARK }; break; } // 복사본에 붙인다(보관 중인 블록은 그대로)
    }
  }
  return body;
}

const STOP_REASONS = { end_turn: 'stop', stop_sequence: 'stop', pause_turn: 'stop', tool_use: 'tool_calls', max_tokens: 'length', refusal: 'refusal' };

/** Anthropic Messages 응답을 앱이 쓰는 모양({ message, finishReason })으로 바꾼다. 읽지 못하면 null. */
export function fromAnthropicMessage(data) {
  if (!data || data.type === 'error' || !Array.isArray(data.content)) return null;
  const text = data.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
  const calls = data.content.filter((b) => b?.type === 'tool_use' && b.name).map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
  const message = { role: 'assistant', content: text || null, _blocks: data.content };
  if (calls.length) message.tool_calls = calls;
  return { message, finishReason: STOP_REASONS[data.stop_reason] || data.stop_reason || null };
}

/**
 * Anthropic Messages 스트림(SSE)을 받아, 스트리밍 없이 받았을 때와 같은 응답 모양으로 다시 맞춘다.
 * push(이벤트 하나의 JSON) 를 차례로 부르고, 끝나면 result() 가 { data, complete, broken } 을 준다.
 *   data: 한 번에 받은 응답과 같은 모양({ content, stop_reason, usage }). 블록(생각 블록의 서명 포함)은 받은 그대로라 다음 호출에 그대로 돌려보낼 수 있다.
 *   complete: message_stop 까지 다 받았는가.  broken: 도구 입력 JSON 이 깨진 도구 호출(id → 받은 글).
 */
export function anthropicStream(onDelta = () => {}) {
  const blocks = []; const partial = new Map(); const broken = new Map();
  let usage = {}; let stopReason = null; let complete = false; let failure = null;
  return {
    push(ev) {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'message_start') usage = { ...(ev.message?.usage || {}) };
      else if (ev.type === 'content_block_start') {
        const block = { ...(ev.content_block || {}) };
        blocks[ev.index] = block;
        if (block.type === 'tool_use') { partial.set(ev.index, ''); onDelta({ type: 'tool', index: ev.index, id: block.id, name: block.name }); }
      } else if (ev.type === 'content_block_delta') {
        const block = blocks[ev.index]; const d = ev.delta || {};
        if (!block) return;
        if (d.type === 'text_delta') { block.text = (block.text || '') + (d.text || ''); if (d.text) onDelta({ type: 'text', text: d.text }); }
        else if (d.type === 'input_json_delta') { partial.set(ev.index, (partial.get(ev.index) || '') + (d.partial_json || '')); if (d.partial_json) onDelta({ type: 'tool_input', index: ev.index, json: d.partial_json }); }
        else if (d.type === 'thinking_delta') { block.thinking = (block.thinking || '') + (d.thinking || ''); onDelta({ type: 'thinking' }); }
        else if (d.type === 'signature_delta') block.signature = (block.signature || '') + (d.signature || '');
      } else if (ev.type === 'content_block_stop') {
        const block = blocks[ev.index];
        if (block?.type === 'tool_use' && partial.has(ev.index)) {
          const raw = partial.get(ev.index);
          let input = {};
          if (raw.trim()) { try { input = JSON.parse(raw); } catch { input = null; } }
          if (input && typeof input === 'object' && !Array.isArray(input)) block.input = input;
          else { block.input = {}; broken.set(block.id, raw); } // 끊기거나 깨진 입력: 도구를 돌리지 않고 모델에게 다시 보내라고 알린다
        }
      } else if (ev.type === 'message_delta') {
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        if (ev.usage) usage = { ...usage, ...ev.usage };
      } else if (ev.type === 'message_stop') complete = true;
      else if (ev.type === 'error') failure = String(ev.error?.message || ev.error?.type || '스트림 오류');
    },
    result() { return { data: { type: 'message', role: 'assistant', content: blocks.filter(Boolean), stop_reason: stopReason, usage }, complete: complete && !failure && stopReason !== null, broken, failure }; },
  };
}

/** chat completions 스트림(SSE)을 한 번에 받은 응답 모양({ choices: [{ message, finish_reason }], usage })으로 다시 맞춘다. */
export function openaiStream(onDelta = () => {}) {
  const message = { role: 'assistant', content: null }; const calls = [];
  let finish = null; let usage = null; let failure = null;
  return {
    push(chunk) {
      if (!chunk || typeof chunk !== 'object') return;
      if (chunk.error) { failure = String(chunk.error?.message || chunk.error); return; }
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0]; if (!choice) return;
      const d = choice.delta || {};
      if (typeof d.content === 'string' && d.content) { message.content = (message.content || '') + d.content; onDelta({ type: 'text', text: d.content }); }
      if (d.extra_content) message.extra_content = d.extra_content; // Gemini 의 thought_signature. 다음 호출에 그대로 돌려보내야 한다
      for (const part of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        const at = Number.isInteger(part.index) ? part.index : calls.length;
        let call = calls[at];
        if (!call) { call = calls[at] = { id: part.id || '', type: 'function', function: { name: '', arguments: '' } }; }
        if (part.id) call.id = part.id;
        const fresh = !call.function.name && part.function?.name;
        if (part.function?.name) call.function.name += part.function.name;
        if (fresh) onDelta({ type: 'tool', index: at, id: call.id, name: call.function.name });
        if (typeof part.function?.arguments === 'string' && part.function.arguments) { call.function.arguments += part.function.arguments; onDelta({ type: 'tool_input', index: at, json: part.function.arguments }); }
        if (part.extra_content) call.extra_content = part.extra_content;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    },
    result() {
      const list = calls.filter(Boolean);
      if (list.length) message.tool_calls = list;
      return { data: { choices: [{ message, finish_reason: finish }], usage }, complete: finish !== null && usage !== null && !failure, failure };
    },
  };
}

/** SSE 본문을 이벤트 단위로 잘라 data 줄의 JSON 을 넘긴다. '[DONE]' 과 JSON 이 아닌 줄은 건너뛴다. */
async function readSse(body, onJson) {
  const decoder = new TextDecoder(); let buf = '';
  const flush = (frame) => {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n').trim();
    if (!data || data === '[DONE]') return;
    let json; try { json = JSON.parse(data); } catch { return; }
    onJson(json);
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    for (;;) {
      const m = buf.match(/\r?\n\r?\n/);
      if (!m) break;
      flush(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) flush(buf);
}

/** GET /credits/ 응답을 화면에 넘길 숫자만 남긴 모양으로 바꾼다. 숫자가 하나도 없으면 null. */
export function normalizeBalance(data) {
  const bucket = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    if (![raw.quota, raw.used, raw.remaining].some((v) => v !== undefined && v !== null && Number.isFinite(Number(v)))) return null;
    const quota = num(raw.quota); const used = num(raw.used);
    return { quota, used, remaining: raw.remaining === undefined || raw.remaining === null ? num(Math.max(0, quota - used)) : num(raw.remaining) };
  };
  const monthly = bucket(data?.monthly_allocated);
  const purchased = bucket(data?.purchased);
  const orgGranted = bucket(data?.org_granted);
  let total = bucket(data?.total);
  const parts = [monthly, purchased, orgGranted].filter(Boolean);
  if (!total && parts.length) total = { quota: num(parts.reduce((s, b) => s + b.quota, 0)), used: num(parts.reduce((s, b) => s + b.used, 0)), remaining: num(parts.reduce((s, b) => s + b.remaining, 0)) };
  if (!total) return null;
  const renewal = typeof data?.monthly_allocated?.renewal_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(data.monthly_allocated.renewal_date) ? data.monthly_allocated.renewal_date.slice(0, 10) : null;
  return { monthly: monthly ? { ...monthly, renewalDate: renewal } : null, purchased, orgGranted, total };
}

export class FactChatProvider {
  /**
   * @param {object} options
   * @param {string} options.baseUrl 게이트웨이 주소 (…/v1/gateway)
   * @param {() => string} options.getKey 키 원문을 돌려주는 함수
   * @param {import('./usage.mjs').UsageTracker} [options.tracker] 사용량 기록·예산 가드
   * @param {boolean} [options.claudeNative] Claude 모델을 Anthropic Messages 경로로 보낸다(기본). 끄면 모든 모델이 /chat/completions/ 로 간다
   * @param {boolean} [options.streaming] chat 에 onDelta 를 주면 스트리밍으로 받아 글자를 바로바로 넘긴다(기본). 끄면 항상 한 번에 받는다
   */
  constructor({ baseUrl = DEFAULT_BASE_URL, getKey, tracker = null, fetchImpl = globalThis.fetch, timeoutMs = 300000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), claudeNative = true, streaming = true }) {
    this.claudeNative = claudeNative !== false;
    this.streaming = streaming !== false;
    this.streamUnsupported = new Set();  // 스트리밍을 받지 않는 것으로 확인된 경로('claude' · 'chat')
    this.eagerUnsupported = false;       // 도구 입력을 바로바로 흘려 주는 설정(eager_input_streaming)을 받지 않는 게이트웨이
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.getKey = getKey;
    this.tracker = tracker;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sleep = sleep;
    this.redact = createRedactor(getKey);
    this.effortUnsupported = new Set(); // reasoning_effort 를 받지 않는 것으로 확인된 모델
  }

  #headers(key) {
    return { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' };
  }

  async #request(path, { method = 'GET', body, key, signal, timeoutMs = this.timeoutMs, headers = null, onSse = null }) {
    const timer = AbortSignal.timeout(timeoutMs);
    const merged = signal ? AbortSignal.any([signal, timer]) : timer;
    try {
      const res = await this.fetch(`${this.baseUrl}${path}`, { method, headers: headers || this.#headers(key), body: body ? JSON.stringify(body) : undefined, signal: merged });
      // 스트리밍을 청했고 게이트웨이가 SSE 로 답하면 조각을 읽으며 넘긴다. 오류나 보통 JSON 답이면 아래의 한 번에 읽기로 간다.
      if (onSse && res.ok && /text\/event-stream/i.test(res.headers.get('content-type') || '') && res.body) {
        await readSse(res.body, onSse);
        return { status: res.status, ok: true, text: '', streamed: true, retryAfter: 0 };
      }
      const text = await res.text();
      return { status: res.status, ok: res.ok, text, retryAfter: Number(res.headers.get('retry-after')) || 0 };
    } catch (error) {
      if (signal?.aborted) throw new FactChatError('aborted', MESSAGES.aborted);
      if (timer.aborted) throw new FactChatError('network', MESSAGES.timeout);
      const cause = this.redact(String(error?.cause?.code || error?.cause?.message || error?.message || '')).slice(0, 80);
      throw new FactChatError('network', cause ? `${MESSAGES.network} (원인: ${cause})` : MESSAGES.network, { cause });
    }
  }

  /**
   * 키가 쓸 수 있는지 가볍게 확인한다(GET /models/). 던지지 않고 { ok, code, message, models, modelIds } 를 돌려준다.
   * @param {{ key?: string }} [options] 저장하기 전의 새 키를 시험할 때 넘긴다
   */
  async checkKey({ key } = {}) {
    const value = key ?? this.getKey();
    const format = validateKeyFormat(value);
    if (!format.ok) return { ok: false, code: format.code, message: format.message };
    try {
      const res = await this.#request('/models/', { key: value, timeoutMs: Math.min(this.timeoutMs, 20000) });
      if (!res.ok) {
        const { code, message } = classifyStatus(res.status, createRedactor(() => value)(bodyDetail(res.text)));
        return { ok: false, code, message, status: res.status };
      }
      let count = null; let ids = null;
      try {
        const data = JSON.parse(res.text);
        const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : null;
        if (list) { count = list.length; ids = list.map((item) => (typeof item === 'string' ? item : item?.id)).filter((id) => typeof id === 'string' && id); }
      } catch { /* 목록 형식이 달라도 200이면 연결은 된 것 */ }
      // modelIds: 목록에서 읽어 낸 모델 이름. 이름을 하나도 읽지 못했으면 null(대조하지 않는다).
      return { ok: true, code: 'ok', message: count === null ? '연결됐습니다.' : `연결됐습니다. 쓸 수 있는 모델 ${count}개.`, models: count, modelIds: ids?.length ? ids : null };
    } catch (error) {
      return { ok: false, code: error.code || 'network', message: error.message };
    }
  }

  /** 조회 전용 GET. 던지지 않고 { ok, code, message, data } 를 돌려준다. */
  async #lookup(path, what, signal) {
    const key = this.getKey();
    const format = validateKeyFormat(key);
    if (!format.ok) return { ok: false, code: format.code, message: format.message };
    try {
      const res = await this.#request(path, { key, signal, timeoutMs: Math.min(this.timeoutMs, 20000) });
      if (res.status === 404 || res.status === 405) return { ok: false, code: 'unsupported', message: `이 게이트웨이는 ${what} 조회를 지원하지 않습니다(${res.status}).`, status: res.status };
      if (!res.ok) {
        const { code, message } = classifyStatus(res.status, this.redact(bodyDetail(res.text)));
        return { ok: false, code, message, status: res.status };
      }
      try { return { ok: true, code: 'ok', message: '', data: JSON.parse(res.text) }; }
      catch { return { ok: false, code: 'bad_response', message: `${what} 응답을 읽지 못했습니다(JSON 아님).` }; }
    } catch (error) {
      return { ok: false, code: error.code || 'network', message: error.message };
    }
  }

  /**
   * 계정의 실제 크레딧 잔액(GET /credits/). 던지지 않고 { ok, code, message, balance } 를 돌려준다.
   * balance = { monthly, purchased, orgGranted, total } 이고 각 칸은 { quota, used, remaining } (없는 칸은 null).
   */
  async credits({ signal } = {}) {
    const res = await this.#lookup('/credits/', '크레딧 잔액', signal);
    if (!res.ok) return res;
    const balance = normalizeBalance(res.data);
    if (!balance) return { ok: false, code: 'bad_response', message: '크레딧 잔액 응답에서 숫자를 찾지 못했습니다.' };
    return { ok: true, code: 'ok', message: '', balance };
  }

  /**
   * 이 키로 부른 게이트웨이 사용량을 모델별로 합친 값(GET /usage/?by=model, 기본 기간은 이번 달).
   * 던지지 않고 { ok, code, message, summary } 를 돌려준다.
   */
  async usageSummary({ signal } = {}) {
    const res = await this.#lookup('/usage/?by=model', '사용량', signal);
    if (!res.ok) return res;
    const data = res.data || {};
    const clean = (value, max) => this.redact(String(value ?? '')).slice(0, max);
    const rows = (Array.isArray(data.rows) ? data.rows : []).slice(0, 12).map((row) => ({ key: clean(row?.key, 80), calls: num(row?.call_count), credits: num(row?.credits) }));
    return { ok: true, code: 'ok', message: '', summary: { from: clean(data.start_date, 10), to: clean(data.end_date, 10), scope: clean(data.scope, 12), calls: num(data.total?.call_count), credits: num(data.total?.credits), rows } };
  }

  /**
   * 채팅 한 번. 사용량을 기록하고 { message, finishReason, usage, credits } 를 돌려준다.
   * 예산을 넘기면 BudgetError, 게이트웨이 문제면 FactChatError 를 던진다(둘 다 한국어 안내 문구).
   * cache: 이 대화를 이어서 여러 번 부를 것인가. 비우면 도구가 있을 때(에이전트 대화) 켠다. 한 번만 부르는 호출(검토)은 캐시에 적는 값만 더 들므로 끈다.
   * onDelta: 주면 스트리밍으로 받으며 조각을 넘긴다. { type: 'text', text } · { type: 'thinking' } · { type: 'tool', index, name } · { type: 'tool_input', index, json } · { type: 'reset' }(받던 것을 버리고 다시 부름).
   *   돌려주는 값은 스트리밍이 아닐 때와 같다. 게이트웨이가 스트리밍을 받지 않거나 중간에 끊기면 한 번에 받는 방식으로 다시 부른다.
   */
  async chat({ model, messages, tools, maxTokens = 4096, effort, cache, meta = {}, signal, onDelta = null }) {
    const key = this.getKey();
    const format = validateKeyFormat(key);
    if (!format.ok) throw new FactChatError(format.code, format.message);
    const native = this.claudeNative && isClaudeModel(model);
    const sendEffort = effort && !this.effortUnsupported.has(model) ? effort : undefined;
    const useCache = native && (cache ?? Boolean(tools?.length));
    let body; let path; let headers = null;
    if (native) {
      body = toAnthropicBody({ model, messages, tools, maxTokens, effort: sendEffort, cache: useCache });
      path = CLAUDE_MESSAGES_PATH;
      headers = { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json', accept: 'application/json', ...(useCache ? { 'anthropic-beta': CACHE_BETA } : {}) };
    } else {
      body = { model, messages: messages.map(({ _blocks, ...rest }) => rest), max_tokens: maxTokens }; // _blocks 는 Claude 경로에서만 쓰는 보관용이다
      if (tools?.length) { body.tools = tools; body.tool_choice = 'auto'; }
      if (sendEffort) body.reasoning_effort = sendEffort;
      path = '/chat/completions/';
    }
    const effortField = native ? 'output_config' : 'reasoning_effort';
    const route = native ? 'claude' : 'chat';
    const plainTools = body.tools;
    const setStream = (on) => {
      if (on) {
        body.stream = true;
        if (native) { if (plainTools && !this.eagerUnsupported) body.tools = plainTools.map((tool) => ({ ...tool, eager_input_streaming: true })); } // 파일 내용 같은 긴 도구 입력도 쓰는 대로 흘러오게 한다
        else body.stream_options = { include_usage: true };
      } else { delete body.stream; delete body.stream_options; if (plainTools) body.tools = plainTools; }
    };
    const eagerOn = () => native && Boolean(body.stream) && body.tools !== plainTools;
    if (onDelta && this.streaming && !this.streamUnsupported.has(route)) setStream(true);
    this.tracker?.guard({ model, inputChars: JSON.stringify(body.messages).length + (body.system ? JSON.stringify(body.system).length : 0) + (tools ? JSON.stringify(tools).length : 0), maxTokens });

    const started = Date.now();
    let attempt = 0;
    let droppedEffort = false; let droppedStream = false; let droppedEager = false;
    for (;;) {
      attempt += 1;
      let res;
      const asm = body.stream ? (native ? anthropicStream(onDelta) : openaiStream(onDelta)) : null;
      try {
        res = await this.#request(path, { method: 'POST', body, key, signal, headers, onSse: asm ? (json) => asm.push(json) : null });
      } catch (error) {
        // 스트림을 받다가 끊겼으면 받던 것을 버리고, 한 번에 받는 방식으로 다시 부른다
        if (error.code === 'network' && attempt < 2 && !signal?.aborted) { if (body.stream) { setStream(false); onDelta?.({ type: 'reset' }); } await this.sleep(1500); continue; }
        throw error;
      }
      if (res.ok) {
        let data; let broken = null;
        if (res.streamed) {
          const got = asm.result();
          if (!got.complete) {
            // 끝까지 오지 않았다(중간 오류 · 사용량 없음). 이 호출은 한 번에 받는 방식으로 다시 부른다.
            if (attempt >= 3) throw new FactChatError('bad_response', `팩트챗 스트림이 끝까지 오지 않았습니다.${got.failure ? ` (${this.redact(got.failure).slice(0, 200)})` : ''}`);
            setStream(false); onDelta?.({ type: 'reset' }); continue;
          }
          data = got.data; broken = got.broken || null;
        } else {
          try { data = JSON.parse(res.text); } catch { throw new FactChatError('bad_response', '팩트챗 응답을 읽지 못했습니다(JSON 아님).'); }
        }
        const answer = native ? fromAnthropicMessage(data) : (data?.choices?.[0]?.message ? { message: data.choices[0].message, finishReason: data.choices[0].finish_reason || null } : null);
        if (!answer) throw new FactChatError('bad_response', '팩트챗 응답에 답이 없습니다.');
        if (broken?.size) for (const call of answer.message.tool_calls || []) if (broken.has(call.id)) call.function.arguments = broken.get(call.id); // 깨진 입력은 받은 글 그대로 넘겨, 도구를 돌리지 않게 한다
        if (droppedEffort) this.effortUnsupported.add(model);
        if (droppedStream) this.streamUnsupported.add(route);
        if (droppedEager) this.eagerUnsupported = true;
        const row = this.tracker?.record({ runId: meta.runId, stage: meta.stage, role: meta.role, model, usage: data.usage, ms: Date.now() - started });
        if (answer.finishReason === 'refusal') throw new FactChatError('refused', MESSAGES.refused);
        return { message: answer.message, finishReason: answer.finishReason, usage: row ? { input: row.input, cache_write: row.cache_write, cache_read: row.cache_read, output: row.output } : null, credits: row?.credits ?? 0, trace: row || null };
      }
      // 받지 않는 설정이 있으면 그것만 빼고 다시 부른다. 다음부터는 보내지 않는다.
      //   도구 입력 흘려보내기(eager_input_streaming) → 스트리밍(stream) → 추론 강도(reasoning_effort · output_config.effort)
      // 오류 글이 어느 설정인지 말해 주면 그것부터 빼고, 아니면 위 차례대로 하나씩 뺀다.
      if (res.status === 400 || res.status === 422) {
        const why = bodyDetail(res.text).toLowerCase();
        droppedEager = false; droppedStream = false; droppedEffort = false; // 앞서 뺀 것으로는 풀리지 않았다: 그 설정 탓이 아니므로 '받지 않음'으로 적지 않는다
        const dropEager = () => { body.tools = plainTools; droppedEager = true; };
        const dropStream = () => { setStream(false); droppedStream = true; onDelta?.({ type: 'reset' }); };
        const dropEffort = () => { delete body[effortField]; droppedEffort = true; };
        if (eagerOn() && why.includes('eager_input_streaming')) { dropEager(); continue; }
        if (body[effortField] && /reasoning_effort|output_config|effort/.test(why)) { dropEffort(); continue; }
        if (body.stream && /stream/.test(why)) { dropStream(); continue; }
        if (eagerOn()) { dropEager(); continue; }
        if (body.stream) { dropStream(); continue; }
        if (body[effortField]) { dropEffort(); continue; }
      }
      const detail = this.redact(bodyDetail(res.text));
      const retryable = (res.status === 429 && res.retryAfter > 0 && res.retryAfter <= 30) || res.status >= 500;
      if (retryable && attempt < 3 && !signal?.aborted) { await this.sleep(res.status === 429 ? res.retryAfter * 1000 : 2000); continue; }
      const { code, message } = classifyStatus(res.status, detail);
      throw new FactChatError(code, message, { status: res.status });
    }
  }
}

export { BudgetError };
