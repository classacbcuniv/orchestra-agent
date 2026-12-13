#!/usr/bin/env node
// Orchestra Agent 로컬 서버. 127.0.0.1 에만 붙고, 화면(public/)과 API, 실시간 이벤트(SSE)를 내보낸다.
//   node server.mjs [--no-open] [--port 8765]
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser, openAppWindow } from './src/cdp.mjs';
import { WORKSPACE_LIMIT, createCheckpoint, diffFingerprints, fingerprint, measureFolder, restoreCheckpoint } from './src/checkpoint.mjs';
import { loadDevSkills, readRulesFile, runPipeline, stagesFor as stageList, shortTitle } from './src/engine.mjs';
import { KEY_NAME, createRedactor, maskKey, readEnvFile, validateKeyFormat, writeEnvValue } from './src/env.mjs';
import { DEFAULT_BASE_URL, FactChatProvider } from './src/factchat.mjs';
import { denyServed, findEntry, runGate, runTests, touchedPages } from './src/gate.mjs';
import { AUTO, DEFAULT_EFFORTS, DEFAULT_MODELS, DRAFTS, MODES, jobCapFor, routeRequest } from './src/router.mjs';
import { FORCE_BRIEF, PLAN_DEFAULTS, addModelTurn, addPlanUsage, addUserTurn, buildRequest, folderNote, loadSkill, newPlan, overAsked, parseReply, planMessages, planUsageRecord, publicPlan } from './src/plan.mjs';
import { resolveInside } from './src/sandbox.mjs';
import { DEFAULT_BUDGET, UsageTracker, loadPricing } from './src/usage.mjs';
import { serveFolder } from './src/web-probe.mjs';
import { WorkspaceError, WorkspaceStore, assertUsableFolder, listFiles, normalizeFolderPath, openFolderInExplorer, openInBrowser, pickFolderDialog } from './src/workspace.mjs';

export const APP_ID = 'orchestra-agent';
export const DEFAULT_PORT = 8765;

/** 팀 카드를 눌렀을 때 보이는 스킬 목록. 이 앱에서 각 팀원이 실제로 하는 일만 적는다. */
export const SKILLS = {
  draft: [
    { id: 'list_files', name: 'list_files', desc: '작업 폴더의 파일과 폴더 목록을 봅니다' },
    { id: 'read_file', name: 'read_file', desc: '글 파일을 읽습니다(긴 파일은 나눠서)' },
    { id: 'write_file', name: 'write_file', desc: '파일을 새로 쓰거나 통째로 덮어씁니다' },
    { id: 'edit_file', name: 'edit_file', desc: '파일 안의 한 곳을 정확히 바꿉니다' },
    { id: 'run_test', name: 'run_test', desc: 'tests/ 의 시험(node --test)을 돌려 봅니다' },
    { id: 'frontend-design', name: '화면 디자인', desc: '화면 디자인 지침(skills/frontend-design)을 초안 대화의 지침에 붙입니다. 화면 파일 없이 코드만 있는 폴더(명령줄 도구 등)에서는 붙이지 않습니다' },
  ],
  review: [
    { id: 'review', name: '검토 1회 (승인/반려)', desc: 'Draft 모드에서 초안을 한 번 보고 승인하거나, 고칠 항목을 최대 6건 짚어 반려합니다' },
    { id: 'code', name: '초안 소스 읽기', desc: '초안의 로직·화면 파일과 게이트 리포트를 읽습니다. 파일을 고치지는 못합니다' },
    { id: 'design', name: '시안 대조', desc: 'design/ 폴더의 시안 이미지와 모음 보드를 견줍니다' },
    { id: 'code-review', name: '코드 검토', desc: '코드 검토 지침(skills/code-review)을 검토 지시에 붙입니다: 근거 줄을 짚을 수 있는 결함만 내고, 빈 catch · 표시 없는 기본값 같은 조용한 실패를 소스에서 찾습니다' },
  ],
  fix: [
    { id: 'list_files', name: 'list_files', desc: '작업 폴더의 파일과 폴더 목록을 봅니다' },
    { id: 'read_file', name: 'read_file', desc: '글 파일을 읽습니다(긴 파일은 나눠서)' },
    { id: 'write_file', name: 'write_file', desc: '파일을 새로 쓰거나 통째로 덮어씁니다' },
    { id: 'edit_file', name: 'edit_file', desc: '파일 안의 한 곳을 정확히 바꿉니다' },
    { id: 'run_test', name: 'run_test', desc: 'tests/ 의 시험(node --test)을 돌려 봅니다' },
    { id: 'frontend-design', name: '화면 디자인', desc: '화면 작업으로 판정된 작업의 수정 대화에만 화면 디자인 지침(skills/frontend-design)을 붙입니다' },
  ],
  gate: [
    { id: 'views', name: '화면 찾기·갈무리', desc: '결과물을 진짜 브라우저로 띄워 화면마다 찍습니다' },
    { id: 'click', name: '전수 클릭', desc: '보이는 단추를 전부 눌러 예외·콘솔 오류를 셉니다' },
    { id: 'layout', name: '넘침·잘림·초점 측정', desc: '가로 넘침, 글자 잘림, 키보드 초점 표시를 잽니다' },
    { id: 'board', name: '모음 보드', desc: '갈무리를 review-board.jpg 한 장으로 모읍니다' },
    { id: 'cli', name: 'CLI 실행·재실행 비교', desc: '웹 화면이 없으면 샘플 입력으로 두 번 실행해 예외와 달라지는 출력을 봅니다' },
    { id: 'tests', name: '시험 실행', desc: 'tests/ 가 있으면 node --test 로 회귀를 봅니다' },
    { id: 'checkpoint', name: '체크포인트·자동 롤백', desc: '수정이 초안보다 나빠지면 체크포인트 #1로 되돌립니다' },
  ],
};
const PORT_TRIES = 10; // 8765가 쓰이고 있으면 8775까지 차례로 시도
const RESERVED_PORTS = new Set([8766]); // 기존 Orchestra 대시보드(WSL)의 포트. 여기를 차지하면 그 프로그램이 열리지 않는다
const HOST = '127.0.0.1';
const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const VIEW_IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

class HttpError extends Error {
  constructor(status, message, code = 'error', extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

/**
 * 앱을 만든다. listen() 을 불러야 포트를 연다. 시험에서는 임시 폴더와 가짜 게이트웨이 주소를 넘겨 쓴다.
 */
export { shortTitle };

export function createApp({ appRoot = APP_ROOT, dataDir = path.join(appRoot, 'data'), envFile = path.join(appRoot, '.env'), publicDir = path.join(appRoot, 'public'),
  port = DEFAULT_PORT, fetchImpl = globalThis.fetch, gate = { runGate, runTests }, baseUrl, pickFolder = pickFolderDialog, openFolder = openFolderInExplorer, openUrl = null, anchorPid = 0, workspaceLimit = WORKSPACE_LIMIT } = {}) {
  mkdirSync(dataDir, { recursive: true });
  const env = readEnvFile(envFile);
  let apiKey = env[KEY_NAME] || ''; // 키 원문은 이 변수와 .env 에만 있다. process.env 에도 넣지 않는다.
  const redact = createRedactor(() => apiKey);
  const num = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
  const effort = (value, fallback) => { const v = String(value ?? '').trim().toLowerCase(); return !v ? fallback : ['off', 'none', '0'].includes(v) ? '' : v; }; // off 면 reasoning_effort 를 보내지 않는다
  const settings = {
    baseUrl: baseUrl || env.FACTCHAT_BASE_URL || process.env.FACTCHAT_BASE_URL || DEFAULT_BASE_URL,
    // 역할별 모델과 추론 강도. 기본값이 최종 구조다: 초안 Sonnet 5.5 medium(시안 초안만 Gemini hydrogen high) · 검토 Opus 5.5 high · 수정 Sonnet 5.5 medium
    models: { draft: env.FACTCHAT_DRAFT_MODEL || DEFAULT_MODELS.draft, designDraft: env.FACTCHAT_DESIGN_DRAFT_MODEL || DEFAULT_MODELS.designDraft,
      review: env.FACTCHAT_REVIEW_MODEL || DEFAULT_MODELS.review, fix: env.FACTCHAT_FIX_MODEL || DEFAULT_MODELS.fix },
    efforts: { draft: effort(env.DRAFT_EFFORT, DEFAULT_EFFORTS.draft), designDraft: effort(env.DESIGN_DRAFT_EFFORT, DEFAULT_EFFORTS.designDraft),
      review: effort(env.REVIEW_EFFORT, DEFAULT_EFFORTS.review), fix: effort(env.FIX_EFFORT, DEFAULT_EFFORTS.fix) },
    // 기획 탭의 모델과 질문 상한. 개발 쪽 역할별 모델과 따로 둔다.
    plan: { model: env.FACTCHAT_PLAN_MODEL || PLAN_DEFAULTS.model, effort: effort(env.PLAN_EFFORT, PLAN_DEFAULTS.effort), cap: Math.min(20, Math.max(1, Math.round(num(env.PLAN_MAX_QUESTIONS, PLAN_DEFAULTS.cap)))), maxTokens: num(env.PLAN_MAX_TOKENS, PLAN_DEFAULTS.maxTokens) },
    // 사용자가 직접 정한 앱 한도. 비워 두면(기본) 팩트챗이 알려 주는 실제 한도와 잔액을 따른다
    budget: num(env.FACTCHAT_MONTHLY_BUDGET, null),
    // 작업별 상한: 시작할 때 보여 준 예상 크레딧의 몇 배에서 멈출지. off 나 0 이면 쓰지 않는다.
    autoOpenResult: !['off', 'none', '0', 'false'].includes(String(env.AUTO_OPEN_RESULT ?? '').trim().toLowerCase()),
    jobCapFactor: ['off', 'none', '0'].includes(String(env.JOB_CAP_FACTOR ?? '').trim().toLowerCase()) ? 0 : num(env.JOB_CAP_FACTOR, 2),
    // Claude 모델을 Anthropic Messages 경로로 보낸다(프롬프트 캐시 표시를 붙이려면 이 경로여야 한다). chat 이면 예전처럼 /chat/completions/ 로 보낸다.
    claudeNative: String(env.FACTCHAT_CLAUDE_ROUTE ?? '').trim().toLowerCase() !== 'chat',
    streaming: !['off', '0', 'false', 'no'].includes(String(env.FACTCHAT_STREAM ?? '').trim().toLowerCase()),
    limits: { draftMaxTokens: num(env.DRAFT_MAX_TOKENS, 32000), reviewMaxTokens: num(env.REVIEW_MAX_TOKENS, 16000), draftMaxTurns: num(env.DRAFT_MAX_TURNS, 60), fixMaxTurns: num(env.FIX_MAX_TURNS, 40),
      gateViewLimitSec: num(env.GATE_VIEW_LIMIT_SEC, 120), reviewMaxChars: num(env.REVIEW_MAX_CHARS, 120000) },
  };
  if (env.CHROME_BIN && !process.env.CHROME_BIN) process.env.CHROME_BIN = env.CHROME_BIN;

  const pricing = loadPricing(path.join(appRoot, 'pricing.json'));
  const tracker = new UsageTracker({ tracesFile: path.join(dataDir, 'traces.jsonl'), pricing, budget: settings.budget });
  const provider = new FactChatProvider({ baseUrl: settings.baseUrl, getKey: () => apiKey, tracker, fetchImpl, claudeNative: settings.claudeNative, streaming: settings.streaming });
  const store = new WorkspaceStore({ configFile: path.join(dataDir, 'config.json'), appRoot });

  // ------------------------------------------------------------ 상태
  let epoch = 1;            // 작업 폴더가 바뀔 때마다 오른다. 옛 화면이 보낸 요청과 옛 이벤트를 가려낸다.
  let logs = [];
  let logSeq = 0;
  let liveNow = null; // 모델이 지금 쓰고 있는 글 · 파일(스트리밍). 호출이 끝나면 null
  let job = null;
  let lastRoute = null;
  let abortCtl = null;
  let jobPromise = null;
  let baseline = null;      // 작업 시작 때의 파일 지문(바뀐 파일 표시용)
  let resultSite = null;    // [결과물 열기]용 정적 서버(다른 포트 = 다른 출처)
  let lastPages = null;     // 방금 끝난 작업이 만들거나 고친 HTML 페이지 { root, pages }
  let undoPoint = null;          // 방금 작업의 '작업 전' 체크포인트 { root, dir, runId }
  let treeTimer = null;
  let plan = null;          // 기획 탭의 대화. 작업 폴더가 바뀌거나 [처음부터]를 누르면 비운다
  let planAbort = null;
  const planSkill = loadSkill(appRoot);
  const agents = { draft: false, review: false, fix: false, gate: false };
  // 화면에서 켜고 끄는 설정. 앱 폴더의 data/prefs.json 에 남아 다음 실행에도 이어진다.
  //   liveGate: 0토큰 게이트를 보이는 창에서 돌린다(라이브 게이트). 기본은 켜짐이고, 끄면 보이지 않는 창에서 돈다.
  const prefsFile = path.join(dataDir, 'prefs.json');
  //   theme: 화면 색. 'light'(기본) 또는 'dark'.
  const THEMES = ['light', 'dark'];
  const prefs = { liveGate: true, theme: 'light', onboarded: false }; // onboarded: 처음 쓰는 사람을 위한 둘러보기를 끝냈거나 건너뜀
  try { const saved = JSON.parse(readFileSync(prefsFile, 'utf8')); if (typeof saved.liveGate === 'boolean') prefs.liveGate = saved.liveGate; if (THEMES.includes(saved.theme)) prefs.theme = saved.theme; if (typeof saved.onboarded === 'boolean') prefs.onboarded = saved.onboarded; } catch { /* 처음 실행이거나 읽지 못함: 기본값 */ }
  const savePrefs = () => { const tmp = `${prefsFile}.tmp-${process.pid}`; writeFileSync(tmp, JSON.stringify(prefs, null, 2), 'utf8'); renameSync(tmp, prefsFile); };
  // 게이트를 부를 때의 설정을 그때그때 읽어 넘긴다(작업 도중에 바꾸면 다음 점검부터 따른다)
  const gateNow = { ...gate, runGate: (args) => gate.runGate({ ...args, live: prefs.liveGate, anchorPid }) };
  const clients = new Set();
  const MODEL_LABELS = { draft: '기본 초안 모델', designDraft: '시안 초안 모델', review: '검토 모델', fix: '수정 모델' };
  const keyStatus = { state: 'unchecked', message: '', checkedAt: null };
  // 팩트챗이 알려 주는 실제 잔액. 화면이 요청할 때만 조회한다(GET /credits/, /usage/).
  const liveCredit = { state: 'none', message: '', balance: null, usage: null, fetchedAt: null };
  let creditBusy = null;
  const skillUse = { draft: {}, review: {}, fix: {}, gate: {} }; // 이번 작업에서 스킬별로 쓴 횟수

  const busy = () => !!job && job.status === 'running';

  function keyInfo() {
    return { present: !!apiKey, masked: maskKey(apiKey), state: keyStatus.state, message: keyStatus.message, checkedAt: keyStatus.checkedAt, ok: keyStatus.state === 'ok', missingModels: keyStatus.state === 'ok' ? keyStatus.missingModels || [] : [] };
  }
  const withEffort = (model, value) => (value ? `${model} · ${value}` : model);
  const skillsOf = (id) => SKILLS[id].map((skill) => ({ ...skill, used: skillUse[id][skill.id] || 0 }));
  // 모델 이름으로 고르는 로고(public/logos). 모르는 모델은 글자 아바타로 둔다.
  const logoOf = (model) => { const m = String(model || '').toLowerCase(); return /claude/.test(m) ? 'claude' : /gemini/.test(m) ? 'gemini' : /gpt|codex|openai|^o\d/.test(m) ? 'codex' : null; };
  function agentList() {
    return [
      { id: 'draft', name: '초안 모델', role: '초안 구현', logo: logoOf(job ? job.draft.model : settings.models.draft), detail: job ? job.draft.model : [...new Set([settings.models.draft, settings.models.designDraft])].join('\n'), working: agents.draft, skills: skillsOf('draft') },
      { id: 'review', name: '검토 모델', role: 'Draft 모드에서 검토 1회', logo: logoOf(settings.models.review), detail: `${settings.models.review}${job && job.mode === 'auto' ? '\n초안의 작업량을 보고 부를지 정함' : job && job.mode !== 'review' ? '\n이번 작업에서는 부르지 않음' : ''}`, working: agents.review, skills: skillsOf('review') },
      { id: 'fix', name: '수정 모델', role: '새 대화 수정', logo: logoOf(settings.models.fix), detail: settings.models.fix, working: agents.fix, skills: skillsOf('fix') },
      { id: 'gate', name: '0토큰 자동 게이트', role: '갈무리·전수 클릭·회귀 점검', detail: findBrowser() ? '모델 호출 없음' : 'Chrome/Edge를 찾지 못함', working: agents.gate, skills: skillsOf('gate') },
    ];
  }
  const stagesFor = (mode) => stageList(mode || 'solo').map((s) => ({ ...s, state: 'todo' }));
  function history() {
    const root = store.get();
    if (!root) return [];
    const runs = path.join(root, '.orchestra', 'runs');
    let names = [];
    try { names = readdirSync(runs).sort().slice(-8); } catch { return []; }
    const out = [];
    for (const name of names) {
      try {
        const usage = JSON.parse(readFileSync(path.join(runs, name, 'usage.json'), 'utf8'));
        out.push({ id: name, title: usage.title || name, request: typeof usage.request === 'string' ? usage.request : '', outcome: usage.outcome, credits: usage.totals?.credits ?? 0, startedAt: usage.startedAt, endedAt: usage.endedAt });
      } catch { /* 끝나지 않은 실행 */ }
    }
    return out;
  }
  function treeInfo() {
    const root = store.get();
    if (!root) return { files: [], truncated: false, changes: {} };
    const { files, truncated } = listFiles(root);
    const changes = {};
    if (baseline && files.length <= 1500) {
      const diff = diffFingerprints(baseline, fingerprint(root));
      for (const rel of diff.added) changes[rel] = 'added';
      for (const rel of diff.modified) changes[rel] = 'modified';
      for (const rel of diff.deleted) changes[rel] = 'deleted';
    }
    return { files, truncated, changes };
  }
  // "결과 보기"가 열 페이지. 방금 끝난 작업이 첫 화면은 그대로 두고 다른 HTML 페이지를 만들거나 고쳤으면 그 페이지를 연다.
  function resultEntry() {
    const root = store.get();
    const entry = root ? findEntry(root) : null;
    if (!entry || !lastPages || lastPages.root !== root || lastPages.pages.includes(entry.rel)) return entry;
    const [page] = touchedPages(root, entry, lastPages.pages, 1);
    return page ? { ...entry, entry: page.page, rel: page.rel } : entry;
  }
  /** 결과물을 보여 줄 주소. 필요하면 결과물 폴더를 내보내는 작은 서버를 띄운다. 열 것이 없으면 null. */
  async function resultUrl() {
    const entry = resultEntry();
    if (!entry) return null;
    if (!resultSite || resultSite.root !== entry.serveRoot) { await closeResultSite(); resultSite = { root: entry.serveRoot, ...(await serveFolder(entry.serveRoot, { deny: denyServed })) }; }
    return resultSite.base + entry.entry;
  }
  /** 작업이 끝나면 결과물을 브라우저로 바로 연다(.env 의 AUTO_OPEN_RESULT=off 로 끈다). 못 열어도 작업 결과에는 영향이 없다. */
  async function autoOpenResult() {
    if (!openUrl || !settings.autoOpenResult) return;
    try {
      const url = await resultUrl();
      if (url && openUrl(url)) addLog({ kind: 'ok', who: 'system', text: '결과물을 브라우저로 열었습니다. 다시 열려면 [결과물 열기]를 누르세요.' });
    } catch { /* 여는 데 실패하면 [결과물 열기] 단추로 열면 된다 */ }
  }
  function resultInfo() {
    const entry = resultEntry();
    return { available: !!entry, entry: entry?.rel || null };
  }
  function snapshot() {
    return { app: APP_ID, epoch, key: keyInfo(), workspace: store.info(), budget: tracker.summary(), credit: { ...liveCredit }, models: settings.models, efforts: settings.efforts, gatewayHost: safeHost(settings.baseUrl),
      agents: agentList(), stages: job ? job.stages : stagesFor(lastRoute?.recommended), job, logs, live: liveNow, history: history(), tree: treeInfo(), result: resultInfo(), modes: Object.values(MODES), prefs: { ...prefs },
      plan: planInfo() };
  }
  /** 기획 대화의 지금 모습. 아직 시작하지 않았어도 모델과 질문 상한은 알려 준다. */
  function planInfo() {
    return publicPlan(plan) || { id: null, status: 'idle', model: settings.plan.model, effort: settings.plan.effort || '', asked: 0, cap: settings.plan.cap, more: PLAN_DEFAULTS.more, turns: [], heard: [], brief: '', title: '', built: false, credits: 0, calls: 0 };
  }
  function safeHost(url) { try { return new URL(url).host; } catch { return ''; } }

  function broadcast(event, data) {
    const chunk = `event: ${event}\ndata: ${JSON.stringify({ epoch, ...data })}\n\n`;
    for (const res of clients) { try { res.write(chunk); } catch { clients.delete(res); } }
  }
  function addLog({ stage = job?.stage || 'route', kind = 'say', who = 'system', text = '', detail = '' }) {
    const row = { n: ++logSeq, t: Date.now(), stage, kind, who, text: redact(String(text)).slice(0, 20000) };
    if (detail) row.detail = redact(String(detail)).slice(0, 4000); // 도구가 쓴 파일의 앞부분 · 바꾼 곳의 전후 같은 자세한 내용
    logs.push(row);
    if (logs.length > 4000) logs = logs.slice(-3000);
    broadcast('log', { log: row });
    return row;
  }
  function pushJob() { broadcast('job', { job, stages: job ? job.stages : stagesFor(lastRoute?.recommended), agents: agentList(), budget: tracker.summary(), result: resultInfo() }); }
  let jobTimer = null;
  function pushJobSoon() { if (jobTimer) return; jobTimer = setTimeout(() => { jobTimer = null; pushJob(); }, 200); } // 도구 호출이 몰릴 때 한 번으로 묶는다
  function pushTree() {
    clearTimeout(treeTimer);
    treeTimer = setTimeout(() => { try { broadcast('tree', { tree: treeInfo(), result: resultInfo() }); } catch { /* 폴더가 바뀌는 중 */ } }, 350);
  }
  tracker.onRecord(() => broadcast('budget', { budget: tracker.summary() }));

  // ------------------------------------------------------------ 키
  async function checkKeyNow() {
    const format = validateKeyFormat(apiKey);
    if (!format.ok) Object.assign(keyStatus, { state: format.code, message: format.message, checkedAt: Date.now(), missingModels: [] });
    else {
      Object.assign(keyStatus, { state: 'checking', message: '연결을 확인하고 있습니다…' });
      broadcast('key', { key: keyInfo() });
      const result = await provider.checkKey();
      // 0토큰 대조: 설정한 모델 이름이 게이트웨이의 모델 목록에 있는지 본다. 없으면 막지는 않고 알리기만 한다(목록과 호출 이름이 다를 수 있다).
      const listed = result.ok && result.modelIds ? new Set(result.modelIds.map((id) => id.toLowerCase())) : null;
      const missing = listed ? Object.entries(MODEL_LABELS).filter(([key]) => !listed.has(String(settings.models[key]).toLowerCase())).map(([key, label]) => ({ role: key, label, model: settings.models[key] })) : [];
      const warning = missing.length ? ` 설정한 모델이 목록에 없습니다: ${missing.map((m) => `${m.label} ${m.model}`).join(', ')}. .env 의 모델 이름을 확인해 주세요.` : '';
      Object.assign(keyStatus, { state: result.ok ? 'ok' : result.code, message: redact(result.message + warning), checkedAt: Date.now(), missingModels: missing });
      if (result.ok) refreshCredits({ force: true }).catch(() => {}); // 키가 연결되면 실제 한도와 잔액부터 받아 둔다(0토큰)
    }
    broadcast('key', { key: keyInfo() });
    return keyInfo();
  }

  // ------------------------------------------------------------ 크레딧
  /** 팩트챗에 실제 잔액과 이번 달 모델별 사용량을 묻는다. force 가 아니면 15초 안에는 다시 묻지 않는다. */
  async function refreshCredits({ force = false } = {}) {
    if (!validateKeyFormat(apiKey).ok) { Object.assign(liveCredit, { state: 'none', message: '', balance: null, usage: null, fetchedAt: null }); tracker.setLive(null); return liveCredit; }
    if (creditBusy) return creditBusy;
    if (!force && liveCredit.fetchedAt && Date.now() - liveCredit.fetchedAt < 15000) return liveCredit;
    creditBusy = (async () => {
      const [balance, usage] = await Promise.all([provider.credits(), provider.usageSummary()]);
      if (balance.ok) {
        Object.assign(liveCredit, { state: 'ok', message: '', balance: balance.balance, usage: usage.ok ? usage.summary : null, fetchedAt: Date.now() });
        tracker.setLive(balance.balance.total); // 한도를 고정하지 않고 받은 값을 따른다(추가 지원으로 늘어나면 그대로 늘어난다)
        broadcast('budget', { budget: tracker.summary() });
      }
      else Object.assign(liveCredit, { state: balance.code === 'unsupported' ? 'unsupported' : 'error', message: redact(balance.message), fetchedAt: Date.now() }); // 전에 받은 잔액은 남겨 둔다
      broadcast('credit', { credit: { ...liveCredit } });
      return liveCredit;
    })().finally(() => { creditBusy = null; });
    return creditBusy;
  }
  const creditDetail = () => ({ budget: tracker.summary(), credit: { ...liveCredit }, app: tracker.breakdown(job?.id || null), job: job ? { id: job.id, title: job.title, status: job.status } : null });

  // ------------------------------------------------------------ 작업 폴더
  async function closeResultSite() { const site = resultSite; resultSite = null; if (site) await site.close().catch(() => {}); }

  async function stopJob(reason = '사용자가 중지했습니다.') {
    if (!busy()) return false;
    addLog({ kind: 'user', who: 'user', text: reason });
    abortCtl?.abort();
    await Promise.race([jobPromise, new Promise((r) => setTimeout(r, 15000))]);
    return true;
  }

  /**
   * 너무 큰 폴더는 작업 폴더로 쓰지 못하게 막는다(0토큰, 내용은 읽지 않는다).
   * 작업을 시작할 때 폴더 전체의 지문을 뜨고 통째로 복사해 두는데, 다운로드 폴더 같은 곳에서는 그 복사가 끝나지 않아 프로그램이 멈춘다.
   */
  function assertFolderSize(dir, status) {
    const size = measureFolder(dir, workspaceLimit);
    if (!size.over) return;
    const why = size.over === 'files' ? `파일이 ${workspaceLimit.files.toLocaleString('ko-KR')}개보다 많습니다` : `${Math.round(workspaceLimit.bytes / 1024 / 1024).toLocaleString('ko-KR')}MB보다 큽니다`;
    throw new HttpError(status, `이 폴더는 너무 커서 작업 폴더로 쓸 수 없습니다(${why}). 작업 전 상태로 되돌릴 수 있도록 시작할 때 폴더를 통째로 복사해 두기 때문입니다. 결과물을 넣을 폴더를 새로 만들어 그 폴더를 골라 주세요.`, 'workspace_too_big');
  }

  /** 작업 폴더를 바꾼다. 진행 중인 작업이 있으면 막고(force 면 중지한 뒤), 이벤트 스트림·작업 상태·로그·트리를 비우고 새 폴더를 읽는다. */
  async function switchWorkspace(input, { force = false } = {}) {
    if (busy()) {
      if (!force) throw new HttpError(409, '진행 중인 작업이 있습니다. 작업을 중지한 뒤에 폴더를 바꿀 수 있습니다.', 'busy', { busy: true });
      await stopJob('작업 폴더를 바꾸기 위해 진행 중인 작업을 중지합니다.');
      if (busy()) throw new HttpError(409, '작업이 아직 멈추지 않았습니다. 잠시 뒤에 다시 시도해 주세요.', 'busy', { busy: true });
    }
    let folder;
    try { assertFolderSize(assertUsableFolder(normalizeFolderPath(input), { appRoot }), 400); folder = store.set(input); } // 큰 폴더는 저장하기 전에 거른다
    catch (error) { if (error instanceof WorkspaceError) throw new HttpError(400, error.message, error.code); throw error; }
    await closeResultSite();
    clearTimeout(treeTimer);
    // 옛 화면에는 reset 을 보내고 스트림을 닫는다. 화면은 새 epoch 로 다시 붙는다.
    const old = [...clients];
    clients.clear();
    for (const res of old) { try { res.write(`event: reset\ndata: ${JSON.stringify({ epoch: epoch + 1 })}\n\n`); res.end(); } catch { /* 이미 닫힘 */ } }
    epoch += 1;
    logs = []; logSeq = 0; liveNow = null; job = null; lastRoute = null; baseline = null; abortCtl = null; jobPromise = null;
    planAbort?.abort(); planAbort = null; plan = null; // 기획은 그 폴더에 만들 것에 대한 이야기다
    for (const id of Object.keys(agents)) { agents[id] = false; skillUse[id] = {}; }
    return { folder, state: snapshot() };
  }

  // ------------------------------------------------------------ 작업
  function assertCanStart() {
    if (!store.get()) throw new HttpError(409, '먼저 작업 폴더를 선택(설정)해 주세요.', 'no_workspace');
    if (busy()) throw new HttpError(409, '이미 진행 중인 작업이 있습니다.', 'busy');
    assertFolderSize(store.get(), 409); // 전에 골라 둔 폴더가 그 사이 커졌을 수도 있다
    if (!apiKey || ['missing', 'invalid_format', 'auth'].includes(keyStatus.state)) throw new HttpError(409, keyStatus.message || 'API 키를 먼저 설정해 주세요.', 'no_key');
    if (tracker.summary().blocked) throw new HttpError(409, `이번 달 크레딧 예산(${tracker.summary().budget.toLocaleString('ko-KR')})을 모두 써서 새 작업을 시작할 수 없습니다.`, 'budget');
  }

  // ------------------------------------------------------------ 기획
  const pushPlan = () => broadcast('plan', { plan: planInfo(), budget: tracker.summary() });
  // 기획 호출의 사용량: 기록된 줄(traces.jsonl, 월 합계에 들어간다)을 지금 기획의 합에도 더한다. [처음부터] 뒤에 끝난 옛 호출은 새 기획에 더하지 않는다.
  tracker.onRecord((row) => { if (plan && row.role === 'plan' && row.runId === plan.id) addPlanUsage(plan, row); });
  function assertCanPlan() {
    if (!store.get()) throw new HttpError(409, '먼저 작업 폴더를 선택(설정)해 주세요.', 'no_workspace');
    if (!apiKey || ['missing', 'invalid_format', 'auth'].includes(keyStatus.state)) throw new HttpError(409, keyStatus.message || 'API 키를 먼저 설정해 주세요.', 'no_key');
    if (tracker.summary().blocked) throw new HttpError(409, `이번 달 크레딧 예산(${tracker.summary().budget.toLocaleString('ko-KR')})을 모두 써서 기획을 이어갈 수 없습니다.`, 'budget');
    if (plan?.status === 'thinking') throw new HttpError(409, '답을 기다리는 중입니다. 잠시만 기다려 주세요.', 'busy');
  }
  /** 사용자의 말 하나(또는 누른 보기 · 단추)를 받아 모델을 한 번 부르고, 질문이나 기획서를 돌려준다. */
  async function planSay(input) {
    assertCanPlan();
    if (!plan) plan = newPlan({ model: settings.plan.model, effort: settings.plan.effort, cap: settings.plan.cap });
    if (plan.calls >= PLAN_DEFAULTS.maxCalls) throw new HttpError(409, '대화가 너무 길어졌습니다. 기획서를 확인하거나 [처음부터]를 눌러 다시 시작해 주세요.', 'plan_too_long');
    const mine = plan; const myEpoch = epoch; const before = mine.status;
    let turn;
    try { turn = addUserTurn(mine, input, { folder: mine.msgs.length ? '' : folderNote(store.get(), findEntry(store.get())) }); }
    catch (error) { throw new HttpError(400, error.message, error.code || 'bad_plan'); }
    mine.status = 'thinking'; pushPlan();
    const ctl = new AbortController(); planAbort = ctl;
    const ask = async () => {
      mine.calls += 1;
      const reply = await provider.chat({ model: mine.model, messages: planMessages(mine, planSkill), maxTokens: settings.plan.maxTokens, effort: mine.effort || undefined, cache: true, meta: { runId: mine.id, stage: 'plan', role: 'plan' }, signal: ctl.signal });
      const text = typeof reply.message?.content === 'string' ? reply.message.content : '';
      return { text, parsed: parseReply(text) };
    };
    try {
      let answer = await ask();
      if (overAsked(mine, answer.parsed)) { // 질문 횟수를 다 썼는데 또 물었다: 그 답은 버리고 기획서를 한 번 더 청한다
        mine.msgs.push({ role: 'assistant', content: answer.text }, { role: 'user', content: FORCE_BRIEF });
        answer = await ask();
        if (answer.parsed.kind === 'question') throw new HttpError(502, '기획서를 받지 못했습니다. 다시 한 번 눌러 주세요.', 'plan_no_brief');
      }
      if (plan !== mine || myEpoch !== epoch) throw new HttpError(409, '기획을 처음부터 다시 시작했습니다.', 'plan_reset');
      const { handoff } = addModelTurn(mine, answer.text, answer.parsed);
      pushPlan();
      return { ok: true, plan: planInfo(), handoff, budget: tracker.summary() };
    } catch (error) {
      if (plan === mine) { turn.undo(); mine.status = before; pushPlan(); } // 보낸 말은 화면의 입력칸에 그대로 남아 다시 보낼 수 있다
      if (error instanceof HttpError) throw error;
      throw new HttpError(error?.code === 'aborted' ? 409 : 502, redact(String(error?.message || error)), error?.code || 'plan_failed');
    } finally { if (planAbort === ctl) planAbort = null; }
  }
  function planReset() { planAbort?.abort(); planAbort = null; plan = null; pushPlan(); return { ok: true, plan: planInfo(), budget: tracker.summary() }; }
  /** 사용자가 기획서를 직접 고쳤다(모델을 부르지 않는다). 다음에 말을 걸면 고친 기획서를 모델에 알려 준다. */
  function planEdit(text) {
    if (!plan || !plan.brief) throw new HttpError(409, '아직 기획서가 없습니다.', 'no_brief');
    if (plan.status === 'thinking') throw new HttpError(409, '답을 기다리는 중입니다. 잠시만 기다려 주세요.', 'busy');
    const brief = typeof text === 'string' ? text.replace(/\u0000/g, '').trim().slice(0, 12000) : '';
    if (!brief) throw new HttpError(400, '기획서 내용을 입력해 주세요.', 'empty');
    if (brief !== plan.brief) { plan.brief = brief; plan.briefEdited = true; plan.built = false; }
    pushPlan();
    return { ok: true, plan: planInfo() };
  }
  /** 기획서를 작업 폴더에 남기고(.orchestra/brief.md), 개발 탭에 넘길 요청 글을 돌려준다. 작업은 화면이 평소처럼 시작한다. */
  function planBuild() {
    if (!plan || !plan.brief) throw new HttpError(409, '아직 기획서가 없습니다. 기획을 마친 뒤에 넘길 수 있습니다.', 'no_brief');
    if (plan.status === 'thinking') throw new HttpError(409, '답을 기다리는 중입니다. 잠시만 기다려 주세요.', 'busy');
    if (!store.get()) throw new HttpError(409, '먼저 작업 폴더를 선택(설정)해 주세요.', 'no_workspace');
    if (busy()) throw new HttpError(409, '진행 중인 작업이 있습니다. 작업이 끝난 뒤에 넘길 수 있습니다.', 'busy');
    try { const dir = path.join(store.get(), '.orchestra'); mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, 'brief.md'), plan.brief + '\n', 'utf8');
      writeFileSync(path.join(dir, 'plan-usage.json'), JSON.stringify(planUsageRecord(plan), null, 2) + '\n', 'utf8'); } catch { /* 남기지 못해도 요청 글에 기획서가 들어 있다 */ }
    plan.built = true; pushPlan();
    return { ok: true, request: buildRequest(plan.brief), plan: planInfo() };
  }

  function startJob({ request, mode, draft }) {
    const text = typeof request === 'string' ? request.trim() : '';
    if (!text) throw new HttpError(400, '요청 내용을 입력해 주세요.', 'empty');
    const knownMode = typeof mode === 'string' && Object.hasOwn(MODES, mode);
    if (!knownMode && mode !== AUTO.id) throw new HttpError(400, '모드를 골라 주세요(auto · solo · review).', 'bad_mode');
    const modeInfo = knownMode ? MODES[mode] : AUTO;
    if (draft !== undefined && draft !== null && !(typeof draft === 'string' && Object.hasOwn(DRAFTS, draft))) throw new HttpError(400, '초안 모델을 골라 주세요(standard · design).', 'bad_draft');
    assertCanStart();
    const root = store.get();
    const stamp = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    const runId = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
    // 라우터 추천(0토큰). 화면이 /api/route 로 먼저 받은 것이 있으면 그것을, 없으면 지금 다시 본다.
    const recommended = lastRoute && lastRoute.request === text ? lastRoute : routeRequest({ request: text, root, models: settings.models, efforts: settings.efforts, pricing });
    const draftId = draft || recommended.draft;
    const draftKey = DRAFTS[draftId].key;
    const modeByUser = recommended.recommended !== mode; const draftByUser = recommended.draft !== draftId;
    logs = []; logSeq = 0; liveNow = null;
    for (const id of Object.keys(agents)) { agents[id] = false; skillUse[id] = {}; }
    job = { id: runId, title: shortTitle(text), request: text, mode, modeName: modeInfo.name, modeDecision: null, draft: { id: draftId, name: DRAFTS[draftId].name, model: settings.models[draftKey], effort: settings.efforts[draftKey] },
      status: 'running', stage: 'route', stages: stagesFor(mode),
      startedAt: Date.now(), endedAt: null, error: null, summary: null };
    job.stages[0].state = 'done';
    baseline = fingerprint(root);
    // 작업 전 상태를 통째로 떠 둔다(0토큰). 끝난 뒤 [되돌리기]가 이것으로 돌려놓는다. 못 뜨면 되돌리기만 못 쓴다.
    undoPoint = null;
    try { const dir = path.join(root, '.orchestra', 'runs', runId, 'checkpoint-0'); createCheckpoint(root, dir, '작업 전'); undoPoint = { root, dir, runId }; } catch { /* 잠긴 파일이 있거나 자리가 모자람 */ }
    job.undo = { available: !!undoPoint, done: false };
    abortCtl = new AbortController();
    const myEpoch = epoch;
    const live = () => myEpoch === epoch; // 폴더가 바뀐 뒤에 도착한 이벤트는 버린다
    broadcast('started', { job, stages: job.stages, logs });
    addLog({ stage: 'route', kind: 'user', who: 'user', text });
    addLog({ stage: 'route', kind: 'ok', who: 'system', text: `모드: ${modeInfo.name} (${modeInfo.title})${modeByUser ? ' · 사용자가 바꿈' : ''}\n초안: ${DRAFTS[draftId].name} ${withEffort(job.draft.model, job.draft.effort)}${draftByUser ? ' · 사용자가 바꿈' : ''}\n근거: ${recommended.reasons.join(' / ')}` });

    const emit = (type, payload) => {
      if (!live() || !job) return;
      if (type === 'log') addLog(payload);
      else if (type === 'live') { liveNow = payload.live || null; broadcast('live', { live: liveNow }); } // 모델이 지금 쓰고 있는 글 · 파일(로그에는 남기지 않는다)
      else if (type === 'stage') {
        const slot = job.stages.find((s) => s.id === payload.stage);
        if (slot) slot.state = payload.state;
        if (payload.state === 'active') job.stage = payload.stage;
        pushJob();
      } else if (type === 'mode') {
        // 자동: 초안 뒤에 스크립트가 정한 모드로 단계 이름과 담당을 바꾼다(진행 상태는 그대로)
        const fresh = stagesFor(payload.mode);
        job.mode = payload.mode; job.modeName = MODES[payload.mode].name; job.modeDecision = payload.decision;
        job.stages = job.stages.map((s, i) => ({ ...fresh[i], state: s.state }));
        pushJob();
      } else if (type === 'agent') { if (payload.id in agents) agents[payload.id] = !!payload.working; pushJob(); }
      else if (type === 'skill') { const bag = skillUse[payload.id]; if (bag && SKILLS[payload.id].some((skill) => skill.id === payload.name)) { bag[payload.name] = (bag[payload.name] || 0) + 1; pushJobSoon(); } }
      else if (type === 'tree') pushTree();
    };
    // 작업별 상한 = 시작할 때 보여 준 예상 범위의 위쪽 × 배수. 어림이 빗나가도 작업이 중간에 끊기지 않게 바닥값(JOB_CAP_FLOOR)을 둔다.
    const shown = recommended.routes?.find((r) => r.id === mode);
    const shownEstimate = Number((shown?.estimatesMax || shown?.estimates)?.[draftId]) || 0;
    const jobCap = jobCapFor(shownEstimate, settings.jobCapFactor);
    if (jobCap) addLog({ stage: 'route', kind: 'tool', who: 'system', text: `이 작업의 비용 상한: ${jobCap.toLocaleString('ko-KR')} 크레딧(예상 ${Number(shown.estimates[draftId]).toLocaleString('ko-KR')}~${shownEstimate.toLocaleString('ko-KR')} · 보통 약 ${Number(shown.estimatesTypical?.[draftId] ?? shown.estimate).toLocaleString('ko-KR')}, 규모 ${recommended.size}). 넘으면 다음 호출 전에 멈춥니다.` });
    jobPromise = runPipeline({ runId, request: text, mode, draft: draftId, jobCap, jobCapFactor: settings.jobCapFactor, pricing, root, runDir: path.join(root, '.orchestra', 'runs', runId), models: settings.models, efforts: settings.efforts, limits: settings.limits, commonRules: readRulesFile(path.join(appRoot, 'AGENTS.md')), skills: loadDevSkills(appRoot), provider, tracker, gate: gateNow,
      emit, signal: abortCtl.signal, modeChosenBy: modeByUser ? 'user' : 'router', draftChosenBy: draftByUser ? 'user' : 'router', routeReasons: recommended.reasons })
      .then((result) => {
        if (!live() || !job) return;
        // [결과물 열기]가 열 페이지: 이번 작업이 만들거나 고친 화면. 바꾼 것이 없으면 게이트가 본 화면(모델이 마지막으로 읽은 화면)을 연다.
        if (result.changes) { const made = [...result.changes.added, ...result.changes.modified].filter((rel) => /\.html?$/i.test(rel)); lastPages = { root, pages: made.length ? made : (result.focusPages || []) }; }
        job.status = result.outcome; job.endedAt = Date.now(); job.error = result.error;
        job.summary = { credits: result.credits, verdict: result.verdict, fixed: result.fix ? result.fix.reason : null, rollback: !!result.rollback?.done, rollbackReasons: result.rollback?.reasons || [], defects: result.defects?.length ?? null,
          exceptions: (result.measures.m2 && !result.rollback?.done ? result.measures.m2 : result.measures.m1)?.exceptions ?? null,
          changed: result.changes ? result.changes.added.length + result.changes.modified.length + result.changes.deleted.length : 0 };
        // 이번 작업의 점검이 찍은 화면 모음이 있는지(예전 작업의 것이 남아 있을 수 있어 시각으로 가린다)
        try { job.summary.board = statSync(path.join(root, '.orchestra', 'review-board.jpg')).mtimeMs >= job.startedAt - 1000; } catch { job.summary.board = false; }
        if (result.outcome !== 'done') for (const s of job.stages) if (s.state === 'active') s.state = 'todo';
        for (const id of Object.keys(agents)) agents[id] = false;
        pushJob();
        broadcast('history', { history: history() });
        pushTree();
        refreshCredits({ force: true }).catch(() => {}); // 작업이 끝나면 실제 잔액을 다시 받는다
        if (result.outcome === 'done' && job.summary.changed > 0) autoOpenResult();
      })
      .catch((error) => {
        if (!live() || !job) return;
        job.status = 'failed'; job.endedAt = Date.now(); job.error = redact(String(error?.message || error));
        addLog({ kind: 'fail', who: 'system', text: `작업이 멈췄습니다: ${job.error}` });
        pushJob();
      });
    return job;
  }

  /** 방금 끝난(또는 멈춘) 작업이 바꾼 파일을 작업 전 상태로 되돌린다. 모델을 부르지 않는다. */
  function undoJob() {
    if (busy()) throw new HttpError(409, '작업이 진행 중일 때는 되돌릴 수 없습니다. 먼저 [중지]를 눌러 주세요.', 'busy');
    if (job?.undo?.done) throw new HttpError(409, '이미 작업 전 상태로 되돌렸습니다.', 'no_undo');
    if (!job || !undoPoint || undoPoint.runId !== job.id || undoPoint.root !== store.get() || !existsSync(path.join(undoPoint.dir, 'manifest.json'))) throw new HttpError(409, '되돌릴 수 있는 작업이 없습니다.', 'no_undo');
    let out;
    try { out = restoreCheckpoint(undoPoint.root, undoPoint.dir); }
    catch (error) { throw new HttpError(500, `되돌리지 못했습니다: ${redact(String(error?.message || error))}`, 'undo_failed'); }
    job.undo = { available: false, done: true, restored: out.restored.length, removed: out.removed.length };
    baseline = fingerprint(undoPoint.root); lastPages = null;
    addLog({ kind: 'ok', who: 'system', text: `작업 전 상태로 되돌렸습니다(0토큰): 되살린 파일 ${out.restored.length}개 · 지운 파일 ${out.removed.length}개` });
    pushJob(); pushTree();
    return { restored: out.restored, removed: out.removed };
  }

  // ------------------------------------------------------------ HTTP
  function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(text);
  }
  async function readBody(req) {
    const chunks = []; let size = 0;
    // 너무 큰 본문은 담지 않고 끝까지 읽어서 버린 뒤 거절한다(읽다 말고 끊으면 보낸 쪽이 답을 못 받는다). 끝없이 보내면 끊는다.
    for await (const chunk of req) { size += chunk.length; if (size > 32_000_000) break; if (size <= 2_000_000) chunks.push(chunk); }
    if (size > 2_000_000) throw new HttpError(413, '요청이 너무 큽니다.');
    if (!chunks.length) return {};
    try { const data = JSON.parse(Buffer.concat(chunks).toString('utf8')); return data && typeof data === 'object' ? data : {}; }
    catch { throw new HttpError(400, '요청 형식이 올바르지 않습니다(JSON).'); }
  }
  function guard(req) {
    // 이 컴퓨터의 이 앱 화면에서 온 요청만 받는다(다른 사이트가 몰래 부르는 것과 DNS 리바인딩을 막는다).
    const host = String(req.headers.host || '').toLowerCase();
    const actual = server.address()?.port ?? port;
    if (host !== `127.0.0.1:${actual}` && host !== `localhost:${actual}`) throw new HttpError(403, '허용되지 않은 주소입니다.');
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) throw new HttpError(403, '허용되지 않은 출처입니다.');
    if (req.method === 'POST' && !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw new HttpError(415, 'JSON 요청만 받습니다.');
  }

  const routes = {
    'GET /api/ping': async () => ({ app: APP_ID }),
    'GET /api/state': async () => snapshot(),
    'GET /api/key': async () => keyInfo(),
    'POST /api/key': async (body) => {
      const key = String(body.key ?? '').trim();
      const format = validateKeyFormat(key);
      if (!format.ok) throw new HttpError(400, format.message, format.code);
      if (busy()) throw new HttpError(409, '작업이 진행 중일 때는 키를 바꿀 수 없습니다.', 'busy');
      writeEnvValue(envFile, KEY_NAME, key);
      apiKey = key;
      Object.assign(liveCredit, { state: 'none', message: '', balance: null, usage: null, fetchedAt: null });
      const info = await checkKeyNow();
      return { ok: info.ok, key: info, message: info.ok ? `저장했습니다. ${info.message}` : `저장했지만 연결 확인에 실패했습니다. ${info.message}` };
    },
    'POST /api/key/test': async () => { const info = await checkKeyNow(); return { ok: info.ok, key: info, message: info.message }; },
    'GET /api/credits': async () => creditDetail(),
    'POST /api/credits/refresh': async (body) => { await refreshCredits({ force: body.force === true }); return creditDetail(); },
    'GET /api/workspace/pick': async () => ({ path: await pickFolder({ start: store.get() || '' }) }),
    'POST /api/prefs': async (body) => {
      const has = (key) => body[key] !== undefined;
      if (!has('liveGate') && !has('theme') && !has('onboarded')) throw new HttpError(400, '바꿀 설정(liveGate, theme, onboarded)이 없습니다.', 'bad_prefs');
      if (has('onboarded') && typeof body.onboarded !== 'boolean') throw new HttpError(400, 'onboarded 는 true 나 false 여야 합니다.', 'bad_prefs');
      if (has('liveGate') && typeof body.liveGate !== 'boolean') throw new HttpError(400, 'liveGate 는 true 나 false 여야 합니다.', 'bad_prefs');
      if (has('theme') && !THEMES.includes(body.theme)) throw new HttpError(400, 'theme 은 light 나 dark 여야 합니다.', 'bad_prefs');
      // 작업이 시작된 뒤 끝날 때까지는 라이브 게이트를 바꿀 수 없다(같은 작업의 점검이 도중에 방식이 바뀌지 않게). 화면 색은 언제든 바꿀 수 있다.
      if (has('liveGate') && body.liveGate !== prefs.liveGate && busy()) throw new HttpError(409, '작업이 진행 중일 때는 라이브 게이트를 바꿀 수 없습니다. 작업이 끝난 뒤에 바꿔 주세요.', 'busy');
      if (has('liveGate')) prefs.liveGate = body.liveGate;
      if (has('theme')) prefs.theme = body.theme;
      if (has('onboarded')) prefs.onboarded = body.onboarded;
      try { savePrefs(); } catch { /* 저장하지 못해도 이번 실행에는 적용된다 */ }
      broadcast('prefs', { prefs: { ...prefs }, agents: agentList() });
      return { ok: true, prefs: { ...prefs } };
    },
    'POST /api/workspace/open': async () => {
      const root = store.get();
      if (!root) throw new HttpError(409, '먼저 작업 폴더를 선택(설정)해 주세요.', 'no_workspace');
      if (!openFolder(root)) throw new HttpError(500, '작업 폴더를 열지 못했습니다. 폴더가 그대로 있는지 확인해 주세요.', 'open_failed');
      return { ok: true };
    },
    'POST /api/workspace': async (body) => {
      const { folder, state } = await switchWorkspace(body.path, { force: body.force === true });
      return { ok: true, path: folder, state };
    },
    'GET /api/tree': async () => ({ tree: treeInfo(), result: resultInfo() }),
    'POST /api/route': async (body) => {
      const text = typeof body.request === 'string' ? body.request.trim() : '';
      if (!text) throw new HttpError(400, '요청 내용을 입력해 주세요.', 'empty');
      if (!store.get()) throw new HttpError(409, '먼저 작업 폴더를 선택(설정)해 주세요.', 'no_workspace');
      assertFolderSize(store.get(), 409); // 추천 카드를 보여 주기 전에 알린다
      lastRoute = { request: text, ...routeRequest({ request: text, root: store.get(), models: settings.models, efforts: settings.efforts, pricing }) };
      return { route: lastRoute, budget: tracker.summary() };
    },
    'POST /api/plan/say': async (body) => planSay({ text: body.text, option: body.option, action: body.action }),
    'POST /api/plan/reset': async () => planReset(),
    'POST /api/plan/brief': async (body) => planEdit(body.brief),
    'POST /api/plan/build': async () => planBuild(),
    'POST /api/job': async (body) => ({ ok: true, job: startJob({ request: body.request, mode: body.mode, draft: body.draft }) }),
    'POST /api/job/stop': async () => ({ ok: await stopJob() }),
    'POST /api/job/undo': async () => ({ ok: true, ...undoJob() }),
    'POST /api/result/open': async () => {
      const url = await resultUrl();
      if (!url) throw new HttpError(404, '열 수 있는 결과물(index.html)이 아직 없습니다.', 'no_result');
      return { ok: true, url };
    },
    'GET /api/file': async (_body, url) => {
      const root = store.get();
      if (!root) throw new HttpError(409, '작업 폴더가 없습니다.', 'no_workspace');
      const rel = url.searchParams.get('path') || '';
      let file;
      try { file = resolveInside(root, rel); } catch (error) { throw new HttpError(400, error.message); }
      const clean = path.relative(path.resolve(root), file).replace(/\\/g, '/');
      if (denyServed(clean) && !/^\.orchestra\/(report\.md|usage\.json|review-board\.jpg|gate-report\.md)$/.test(clean)) throw new HttpError(403, '볼 수 없는 파일입니다.');
      if (!existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, '없는 파일입니다.');
      const ext = path.extname(file).toLowerCase();
      if (VIEW_IMAGE[ext]) return { kind: 'image', path: rel, dataUrl: statSync(file).size <= 6_000_000 ? `data:${VIEW_IMAGE[ext]};base64,${readFileSync(file).toString('base64')}` : null };
      const size = statSync(file).size;
      if (size > 400_000) return { kind: 'text', path: rel, text: readFileSync(file, 'utf8').slice(0, 400_000), truncated: true };
      const buf = readFileSync(file);
      if (buf.includes(0)) return { kind: 'binary', path: rel, size };
      return { kind: 'text', path: rel, text: buf.toString('utf8'), truncated: false };
    },
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${HOST}`);
      guard(req);
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write(`retry: 1500\nevent: hello\ndata: ${JSON.stringify({ epoch })}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      const handler = routes[`${req.method} ${url.pathname}`];
      if (handler) {
        const body = req.method === 'POST' ? await readBody(req) : {};
        // 옛 화면(폴더를 바꾸기 전)이 보낸 변경 요청은 받지 않는다
        if (req.method === 'POST' && body.epoch !== undefined && Number(body.epoch) !== epoch) throw new HttpError(409, '작업 폴더가 바뀌었습니다. 화면을 새로 읽습니다.', 'stale');
        sendJson(res, 200, await handler(body, url));
        return;
      }
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
        let rel; try { rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1)); } catch { throw new HttpError(404, '없는 주소입니다.'); }
        const file = path.normalize(path.join(publicDir, rel));
        if (file.startsWith(publicDir + path.sep) && existsSync(file) && statSync(file).isFile()) {
          res.writeHead(200, { 'content-type': STATIC_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'" });
          // 다크 모드면 첫 화면부터 어둡게 그리도록 문서에 미리 적어 보낸다(밝은 화면이 잠깐 비치지 않게)
          if (rel === 'index.html' && prefs.theme === 'dark') res.end(readFileSync(file, 'utf8').replace('<html lang="ko">', '<html lang="ko" data-theme="dark">').replace('content="only light"', 'content="only dark"'));
          else res.end(readFileSync(file));
          return;
        }
      }
      throw new HttpError(404, '없는 주소입니다.');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = redact(error instanceof HttpError ? error.message : `서버 오류: ${String(error?.message || error)}`);
      if (!res.headersSent) sendJson(res, status, { ok: false, code: error.code || 'error', message, ...(error.extra || {}) });
      else res.end();
    }
  });

  const heartbeat = setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch { clients.delete(res); } } }, 20000);
  heartbeat.unref?.();

  return {
    server, settings, tracker, store, provider,
    snapshot, checkKeyNow, switchWorkspace, startJob, stopJob, planSay, planReset,
    get epoch() { return epoch; },
    get job() { return job; },
    get clientCount() { return clients.size; },
    wait: () => jobPromise,
    listen: (listenPort = port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(listenPort, HOST, () => { server.off('error', reject); resolve(server.address().port); }); }),
    close: async () => {
      clearInterval(heartbeat); clearTimeout(treeTimer); clearTimeout(jobTimer);
      await creditBusy?.catch(() => {});
      abortCtl?.abort(); planAbort?.abort();
      for (const res of clients) { try { res.end(); } catch { /* 이미 닫힘 */ } }
      clients.clear();
      await closeResultSite();
      await new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    },
  };
}

// ---------------------------------------------------------------- 직접 실행
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const hosted = args.includes('--hosted');         // OrchestraAgent.exe 가 화면을 맡는다: 창을 열지 않고, 띄운 쪽이 끝나면 같이 끝난다
  const noOpen = args.includes('--no-open') || hosted;
  const machine = (line) => { if (hosted) process.stdout.write(`${line}\n`); }; // exe 가 읽는 한 줄 신호
  const background = args.includes('--background'); // start.bat: 콘솔 없이 켜고 이 창은 닫는다
  const service = args.includes('--service');       // --background 가 띄우는 숨은 서버
  const portArg = args.indexOf('--port');
  const fixedPort = portArg >= 0 ? Number(args[portArg + 1]) || 0 : 0;
  const dataDir = path.join(APP_ROOT, 'data');
  // 숨은 서버는 콘솔이 없으므로, 켜는 동안의 안내를 띄운 쪽(start.bat 창)으로도 보낸다
  const tell = (text, kind = 'info') => { (kind === 'error' ? console.error : console.log)(text); if (kind === 'error') machine(`ORCHESTRA_ERROR ${text.replace(/\s+/g, ' ')}`); if (process.connected) { try { process.send({ text, kind }); } catch { /* 띄운 쪽이 이미 끝남 */ } } };
  const finish = (code, extra = {}) => { if (process.connected) { try { process.send({ done: true, code, ...extra }); process.disconnect(); } catch { /* 무시 */ } } };
  if (Number(process.versions.node.split('.')[0]) < 22) {
    tell(`[Orchestra Agent] Node.js 22 이상이 필요합니다(지금 ${process.versions.node}). https://nodejs.org 에서 새 버전을 설치해 주세요.`, 'error');
    process.exit(1);
  }

  if (background) {
    mkdirSync(dataDir, { recursive: true });
    const logFile = path.join(dataDir, 'server.log');
    const logFd = openSync(logFile, 'w');
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--service', ...args.filter((a) => a !== '--background')],
      { cwd: APP_ROOT, detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd, 'ipc'] });
    const code = await new Promise((resolve) => {
      child.on('message', (m) => { if (m?.text) (m.kind === 'error' ? console.error : console.log)(m.text); if (m?.done) resolve(m.code); });
      child.on('exit', (exitCode) => resolve(exitCode ?? 1));
      child.on('error', (error) => { console.error(`[Orchestra Agent] 서버를 띄우지 못했습니다: ${error.message}`); resolve(1); });
      setTimeout(() => { console.error(`[Orchestra Agent] 서버가 제때 켜지지 않았습니다. 기록을 확인해 주세요: ${logFile}`); resolve(1); }, 30000).unref();
    });
    try { child.disconnect(); } catch { /* 이미 끊김 */ }
    child.unref();
    process.exit(code);
  }

  const profileDir = path.join(dataDir, 'browser-profile');
  const openWindow = (target) => noOpen || openAppWindow(target, { profileDir });
  // 포트를 지정하지 않았으면 8765부터 차례로 빈 포트를 찾는다. 다른 프로그램이 쓰는 포트는 건너뛴다.
  const candidates = fixedPort ? [fixedPort] : Array.from({ length: PORT_TRIES + RESERVED_PORTS.size }, (_, i) => DEFAULT_PORT + i).filter((p) => !RESERVED_PORTS.has(p));
  const answers = (p) => new Promise((resolve) => {
    const socket = connect({ host: HOST, port: p });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(500, () => done(false)); socket.once('connect', () => done(true)); socket.once('error', () => done(false));
  });
  const isOurs = async (p) => { try { return (await (await fetch(`http://${HOST}:${p}/api/ping`, { signal: AbortSignal.timeout(2000) })).json()).app === APP_ID; } catch { return false; } };
  let app;
  try { app = createApp({ port: candidates[0], openUrl: noOpen && !hosted ? null : openInBrowser, anchorPid: hosted ? process.ppid : 0 /* exe 가 띄웠으면 그 창이 라이브 게이트 창을 둘 자리의 기준 */ }); }
  catch (error) {
    // 앱 폴더에 쓸 수 없으면(읽기 전용 폴더·Program Files 등) 설정과 기록을 둘 곳이 없다
    const blocked = ['EPERM', 'EACCES', 'EROFS'].includes(error?.code);
    tell(blocked ? `[Orchestra Agent] 이 폴더에는 파일을 쓸 수 없어 앱을 켤 수 없습니다. 앱 폴더를 바탕 화면이나 문서 폴더처럼 쓸 수 있는 곳으로 옮긴 뒤 다시 실행해 주세요. (지금 위치: ${APP_ROOT})`
      : `[Orchestra Agent] 서버를 켜지 못했습니다: ${error?.message || error}`, 'error');
    finish(1); process.exit(1);
  }
  // 어디서도 잡지 못한 오류 하나로 서버 전체가 꺼지지 않게 한다(돌고 있는 작업과 열린 화면을 지킨다). 기록만 남기고 계속 돈다. 키 모양의 글은 가린다.
  const noteCrash = (kind, error) => { try { console.error(`[Orchestra Agent] ${kind}(계속 실행합니다): ${String(error?.stack || error).replace(/sk-[A-Za-z0-9._-]{6,}/g, 'sk-...').slice(0, 2000)}`); } catch { /* 기록도 못 하면 넘어간다 */ } };
  process.on('unhandledRejection', (reason) => noteCrash('처리되지 않은 오류', reason));
  process.on('uncaughtException', (error) => noteCrash('잡히지 않은 예외', error));
  let port = 0;
  const skipped = [];
  for (const candidate of candidates) {
    let busy = await answers(candidate);
    if (!busy) {
      try { port = await app.listen(candidate); break; }
      catch (error) {
        if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') { tell(`[Orchestra Agent] 서버를 켜지 못했습니다: ${error?.message || error}`, 'error'); finish(1); process.exit(1); }
        busy = true;
      }
    }
    if (busy && await isOurs(candidate)) {
      const running = `http://${HOST}:${candidate}`;
      tell(`[Orchestra Agent] 이미 켜져 있습니다. 창만 다시 엽니다: ${running}`);
      machine(`ORCHESTRA_RUNNING ${running}`);
      openWindow(running);
      finish(0); process.exit(0);
    }
    skipped.push(candidate);
  }
  if (!port) {
    tell(fixedPort ? `[Orchestra Agent] ${fixedPort}번 포트를 다른 프로그램이 쓰고 있습니다. 다른 번호를 주거나 --port 없이 실행해 주세요.`
      : `[Orchestra Agent] ${candidates[0]}~${candidates.at(-1)}번 포트가 모두 쓰이고 있습니다. --port 로 빈 포트를 지정해 주세요.`, 'error');
    finish(1); process.exit(1);
  }
  const url = `http://${HOST}:${port}`;
  if (skipped.length) tell(`[Orchestra Agent] ${skipped.join(', ')}번 포트는 다른 프로그램이 쓰고 있어 ${port}번으로 켭니다.`);
  tell(`[Orchestra Agent] 켜졌습니다: ${url}  (이 컴퓨터에서만 열립니다)`);
  console.log(service ? '[Orchestra Agent] 앱 창을 닫으면 서버도 잠시 뒤 꺼집니다.' : '[Orchestra Agent] 이 창을 닫으면 서버도 꺼집니다.');
  const shutdown = async () => { await app.close().catch(() => {}); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (hosted) {
    // 띄운 프로그램이 닫히거나 죽으면 입력 파이프가 끊긴다 → 서버도 끝낸다
    process.stdin.on('end', shutdown); process.stdin.on('close', shutdown); process.stdin.on('error', shutdown);
    process.stdin.resume();
    machine(`ORCHESTRA_READY ${url}`);
  }
  const opened = openWindow(url);
  if (!opened) tell(`[Orchestra Agent] Chrome이나 Edge를 찾지 못했습니다. 브라우저에서 직접 열어 주세요: ${url}`, 'error');
  finish(opened ? 0 : 2); // 2: 켜졌지만 창을 못 열었다 → start.bat 이 안내를 띄운 채 멈춘다
  const key = await app.checkKeyNow();
  console.log(`[Orchestra Agent] API 키: ${key.present ? key.masked : '없음'} · ${key.message || (key.ok ? '연결됨' : '')}`);

  if (service) {
    // 콘솔이 없으니 스스로 꺼진다: 열린 화면이 없고 돌고 있는 작업도 없는 상태가 이어지면 종료
    const TICK_MS = 3000; const IDLE_TICKS = 5; const NEVER_OPENED_TICKS = 60;
    let idle = 0; let seen = false;
    setInterval(() => {
      if (app.clientCount > 0) { seen = true; idle = 0; return; }
      if (app.job?.status === 'running') { idle = 0; return; }
      idle += 1;
      if (idle >= (seen ? IDLE_TICKS : NEVER_OPENED_TICKS)) { console.log('[Orchestra Agent] 열린 화면이 없어 서버를 끕니다.'); shutdown(); }
    }, TICK_MS);
  }
}
