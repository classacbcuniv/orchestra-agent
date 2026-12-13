// 시험 도우미: 임시 폴더와 가짜 팩트챗 게이트웨이(Mock HTTP 서버). 실제 게이트웨이는 부르지 않는다.
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const TEST_KEY = 'sk-test-0123456789abcdefWXYZ';

/** 한글과 공백이 들어간 임시 폴더를 만든다. 시험이 끝나면 지운다. */
export function tempDir(t, name = '임시 작업 폴더') {
  const base = mkdtempSync(path.join(tmpdir(), 'orchestra 시험 '));
  const dir = path.join(base, name);
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { base, dir };
}

/**
 * 가짜 게이트웨이. handler({ method, path, headers, body }) 가 { status, json, headers } 를 돌려준다.
 * 받은 요청은 requests 에 쌓인다.
 */
export async function mockGateway(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const seen = { method: req.method, path: req.url, headers: req.headers, body };
    requests.push(seen);
    const out = (await handler(seen)) || { status: 404, json: { error: { message: 'not found' } } };
    if (out.sse !== undefined) {
      // 스트리밍 답: 글을 일부러 어중간한 자리에서 잘라 여러 번에 나눠 보낸다(이벤트 경계와 조각 경계가 다르다)
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const bytes = Buffer.from(out.sse, 'utf8'); const size = out.chunk || 37;
      for (let i = 0; i < bytes.length; i += size) { res.write(bytes.subarray(i, i + size)); await new Promise((r) => setImmediate(r)); }
      if (out.cut) { res.destroy(); return; }
      res.end(); return;
    }
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers || {}) });
    res.end(JSON.stringify(out.json ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${server.address().port}/v1/gateway`, requests };
}

export const usage = (prompt, completion, cached = 0) => ({ prompt_tokens: prompt, completion_tokens: completion, prompt_tokens_details: { cached_tokens: cached } });
export const textReply = (content, u = usage(100, 20)) => ({ status: 200, json: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: u } });
export const toolReply = (calls, u = usage(100, 20)) => ({ status: 200, json: { choices: [{ message: { role: 'assistant', content: null, tool_calls: calls.map((c, i) => ({ id: `call_${Date.now()}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }, finish_reason: 'tool_calls' }], usage: u } });

// Claude 모델은 Anthropic Messages 경로(/claude/v1/messages/)로 가므로 답도 그 형식으로 준다.
export const CLAUDE_PATH = '/v1/gateway/claude/v1/messages/';
export const isModelCall = (r) => r.path.endsWith('/chat/completions/') || r.path.endsWith('/claude/v1/messages/');
export const claudeUsage = (input, output, read = 0, write = 0) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write });
export const claudeText = (text, u = claudeUsage(100, 20), extra = []) => ({ status: 200, json: { id: 'msg_test', type: 'message', role: 'assistant', content: [...extra, { type: 'text', text }], stop_reason: 'end_turn', usage: u } });
export const claudeTools = (calls, u = claudeUsage(100, 20), extra = []) => ({ status: 200, json: { id: 'msg_test', type: 'message', role: 'assistant', content: [...extra, ...calls.map((c, i) => ({ type: 'tool_use', id: c.id || `toolu_${i}`, name: c.name, input: c.args }))], stop_reason: 'tool_use', usage: u } });

// 스트리밍(SSE) 답 만들기
export const sseAnthropic = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
export const sseChat = (chunks) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
