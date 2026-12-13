// 두 모드의 파이프라인.
//   Fast 모드(solo)    : 초안 → 체크포인트 #1 → 0토큰 게이트 → (실패 때만) 새 대화 수정 1회 → 회귀 게이트 → 자동 복귀
//   Draft 모드(review) : 초안 → 체크포인트 #1 → 0토큰 게이트 → 상위 모델 검토 1회(승인/반려, 최대 6건) → (반려 때만) 새 대화 수정 → 회귀 게이트 → 자동 복귀
//   자동(auto)         : 초안 → 체크포인트 #1 → 초안이 쓴 코드 줄 수 · 손댄 파일 수를 재서(0토큰) 위 둘 가운데 하나로 이어 간다
// 수정은 언제나 새 대화다. 초안 대화와 원래 요청은 넘기지 않고 검토 글(Fast 모드는 게이트 리포트)만 넘긴다.
// 모델 호출(provider)과 게이트(gate)는 밖에서 받아 쓰므로, 시험에서는 가짜로 바꿔 끼울 수 있다.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runAgentLoop } from './agent-loop.mjs';
import { createCheckpoint, decideRollback, diffFingerprints, fingerprint, restoreCheckpoint } from './checkpoint.mjs';
import { isClaudeModel } from './factchat.mjs';
import { summarizeTestOutput } from './gate.mjs';
import { buildReport, buildUsage } from './report.mjs';
import { hideLocalPaths } from './sandbox.mjs';
import { AUTO, DEFAULT_EFFORTS, DEFAULT_MODELS, DRAFTS, MODES, changedLines, estimateRest, measureDraftSize, pickDesignImages, recommendRoute, routeByDraftSize, scanWorkspace, snapshotCodeLines } from './router.mjs';

export const STAGES = [
  { id: 'route', label: '목표·라우팅' },
  { id: 'draft', label: '초안' },
  { id: 'check', label: '게이트·검토' },
  { id: 'fix', label: '수정·회귀 게이트' },
];

const OWNERS = {
  solo: { route: '0토큰 라우터', draft: '초안 모델', check: '0토큰 게이트', fix: '수정 모델 · 게이트 실패 때만' },
  review: { route: '0토큰 라우터', draft: '초안 모델', check: '0토큰 게이트 → 검토 모델', fix: '수정 모델 · 반려 때만' },
  auto: { route: '0토큰 라우터', draft: '초안 모델 → 작업량으로 모드 결정', check: '0토큰 게이트 (작업량이 크면 → 검토 모델)', fix: '수정 모델 · 게이트 실패나 반려 때만' },
};
export const stageOwners = (mode) => OWNERS[mode] || OWNERS.solo;
/** 모드에 맞는 단계 이름과 담당. Fast 모드에는 검토가 없으므로 셋째 단계를 '게이트'라고 부른다. */
export const stagesFor = (mode) => STAGES.map((s) => ({ ...s, label: s.id === 'check' && mode !== 'review' ? '게이트' : s.label, owner: stageOwners(mode)[s.id] }));

const WHO = { draft: '초안 모델', review: '검토 모델', fix: '수정 모델' };

// 초안·수정 대화의 한 번 출력 한도. 출력 한도를 확인한 Claude 모델(Sonnet 5.5 · Opus 5.5 는 한 번에 128K 토큰까지 낸다)에는 draftMaxTokens 를 그대로 싣는다.
// 그 밖의 모델(gemini-4-hydrogen 등)은 출력 한도를 확인하지 않아, 한도를 넘는 값이 400 으로 거절되지 않게 예전 값(16,000)을 넘기지 않는다.
export const UNVERIFIED_OUTPUT_CAP = 16000;
export const agentMaxTokens = (model, limit) => (isClaudeModel(model) ? limit : Math.min(limit, UNVERIFIED_OUTPUT_CAP));

/** 초안·수정 대화의 시스템 글. 작업을 시작할 때 tests/ 가 비어 있었으면(testsWritable) 시험을 새로 쓸 수 있다고 알려 준다. */
const agentSystem = (testsWritable, rules = {}) => [[
  '당신은 사용자의 작업 폴더 안에서 일하는 코딩 에이전트입니다. 쓸 수 있는 도구는 list_files, read_file, write_file, edit_file, run_test 다섯 개뿐입니다.',
  testsWritable
    ? '- 작업 폴더 바깥은 접근할 수 없습니다. design/ 은 읽기 전용이고 .env 는 읽을 수도 쓸 수도 없습니다. 시험을 쓸 때는 tests/ 아래에 *.test.mjs 로 둡니다(run_test 와 자동 점검이 그 파일만 돌립니다).'
    : '- 작업 폴더 바깥은 접근할 수 없습니다. tests/ 와 design/ 은 읽기 전용이고 .env 는 읽을 수도 쓸 수도 없습니다.',
  '- 셸 명령, 패키지 설치, 빌드 도구는 쓸 수 없습니다. 따로 지정이 없으면 브라우저에서 index.html 을 열면 바로 돌아가는 정적 웹(HTML·CSS·JS)으로 만듭니다.',
  '- 첨부된 이미지가 있으면 화면 시안입니다.',
  '- 먼저 list_files 로 폴더를 보고 필요한 파일만 읽습니다.',
  '- 한 응답에는 파일 하나만 씁니다(write_file 을 한 응답에 여러 개 내지 않습니다). 한 파일이 아주 길면 write_file 로 앞부분을 쓰고 edit_file 로 이어 붙여 나눠 씁니다.',
  '- 일을 마치면 run_test 로 시험을 돌려 보고(시험이 있을 때), 무엇을 했는지 세 줄 이내로 답합니다.',
].join('\n'),
  rules.common ? `## 공통 개발 규칙 (AGENTS.md)\n\n${rules.common}` : '',
  rules.project ? `## 이 작업 폴더의 규칙 (작업 폴더의 AGENTS.md)\n\n${rules.project}` : '',
  rules.design ? `## 화면 디자인 스킬 (skills/frontend-design/SKILL.md)\n\n${rules.design}` : '',
].filter(Boolean).join('\n\n');

/** 규칙 글 파일(AGENTS.md)을 읽는다. 없거나 비었으면 ''. 너무 길면 앞부분만 쓴다. */
export function readRulesFile(file, maxChars = 8000) {
  try {
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    return clipRules(text, maxChars);
  } catch { return ''; }
}
const clipRules = (text, maxChars) => (text.length > maxChars ? `${text.slice(0, maxChars)}\n…(길어서 여기까지만 붙였습니다)` : text);

// 개발 탭의 스킬 글(앱 폴더 기준). 화면 디자인은 초안·수정 대화의 지침 뒤에, 코드 검토는 검토 지시 뒤에 붙는다. 기획 탭의 스킬은 plan.mjs 가 따로 읽는다.
export const DEV_SKILL_FILES = { design: path.join('skills', 'frontend-design', 'SKILL.md'), review: path.join('skills', 'code-review', 'SKILL.md') };

/** 스킬 글 파일을 읽는다. 앞머리의 --- 묶음은 뺀다. 없거나 비었으면 ''(붙이지 않고 그대로 진행한다). 너무 길면 앞부분만 쓴다(AGENTS.md 와 같은 상한). */
export function readSkillFile(file, maxChars = 8000) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return ''; }
  return clipRules(text.replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').trim(), maxChars);
}

/** 앱 폴더의 개발 탭 스킬 글 두 개(화면 디자인 · 코드 검토). 작업을 시작할 때마다 읽는다(고친 스킬 글이 다음 작업부터 바로 쓰인다). */
export const loadDevSkills = (appRoot) => ({ design: readSkillFile(path.join(appRoot, DEV_SKILL_FILES.design)), review: readSkillFile(path.join(appRoot, DEV_SKILL_FILES.review)) });

/** 폴더에 파일이 하나라도 있는가(하위 폴더 포함). */
function hasFiles(dir, depth = 0) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  return entries.some((entry) => entry.isFile() || entry.isSymbolicLink() || (entry.isDirectory() && depth < 6 && hasFiles(path.join(dir, entry.name), depth + 1)));
}

const REVIEW_PROMPT = [
  '사용자의 요청을 받아 다른 개발자가 초안을 만들었습니다. 당신은 이 초안을 한 번 검토합니다. 파일을 고칠 수 없고 아래 자료만 봅니다: 사용자의 요청, 자동 점검 리포트, 초안의 소스 파일, 그리고 이미지로 붙인 초안 화면 갈무리 모음 보드(와 시안이 있으면 시안).',
  '',
  '초안을 그대로 내보내도 되면 승인(approve), 한 번의 수정으로 꼭 고쳐야 할 결함이 있으면 반려(reject)입니다.',
  '- 요청에 적힌 규칙·금지·차단 조건이 실제 로직에서 빠지거나 우회되는 곳(경고만 띄우고 통과시키는 것 포함)을 소스에서 확인합니다.',
  '- 시안과 다르거나 깨져 보이는 화면, 눌러도 동작하지 않는 요소, 자동 점검이 잡은 문제를 봅니다.',
  '- 사소한 취향과 개선 제안은 넣지 않습니다. 반려 항목은 중요한 것부터 최대 6건입니다. 기획서나 해설은 쓰지 않습니다.',
  '',
  '아래 JSON 하나만 답합니다(다른 글 없이).',
  '{"verdict":"approve 또는 reject","defects":[{"title":"한 줄 제목","where":"파일:줄 또는 화면 위치","problem":"어디가 어떻게 잘못됐는지","fix":"어떻게 되어야 하는지"}]}',
  '승인이면 {"verdict":"approve","defects":[]} 입니다.',
].join('\n');

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const imagePart = (file) => ({ type: 'image_url', image_url: { url: `data:${IMAGE_MIME[path.extname(file).toLowerCase()] || 'image/png'};base64,${readFileSync(file).toString('base64')}` } });
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n… (뒤 ${text.length - max}자 생략)` : text);
const aborted = () => Object.assign(new Error('작업을 중지했습니다.'), { code: 'aborted' });
/** 화면 제목과 지난 작업 목록에 쓸 짧은 제목: 요청의 첫 문장만, 길면 낱말 경계에서 자른다. 요청 전체는 로그 첫 줄에 그대로 있다. */
export function shortTitle(request, max = 30) {
  const line = String(request).trim().split(/\r?\n/)[0].trim();
  const sentence = (line.match(/^.*?[.!?。](?=\s|$)/)?.[0] || line).replace(/[.!?。\s]+$/, '');
  if (sentence.length <= max) return sentence || '작업';
  const cut = sentence.slice(0, max);
  const at = cut.lastIndexOf(' ');
  return (at >= max * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,·]+$/, '') + '…';
}

/**
 * 아직 다 오지 않은 JSON 글에서 문자열 값 하나를 읽는다(스트리밍 중인 도구 입력에서 path · content 를 미리 보기 위해).
 * 닫는 따옴표가 아직 없으면 지금까지 온 데까지 돌려준다. 그 키가 아직 없으면 null.
 */
export function peekJsonString(json, key) {
  const m = new RegExp(`"${key}"\\s*:\\s*"`).exec(json);
  if (!m) return null;
  let out = ''; let i = m.index + m[0].length;
  const ESC = { n: '\n', t: '\t', r: '', b: '', f: '', '"': '"', '\\': '\\', '/': '/' };
  for (; i < json.length; i += 1) {
    const ch = json[i];
    if (ch === '"') return { value: out, done: true };
    if (ch !== '\\') { out += ch; continue; }
    const next = json[i + 1];
    if (next === undefined) break; // 이스케이프가 반만 왔다
    if (next === 'u') { const hex = json.slice(i + 2, i + 6); if (hex.length < 4) break; out += String.fromCharCode(parseInt(hex, 16) || 32); i += 5; }
    else { out += ESC[next] ?? next; i += 1; }
  }
  return { value: out, done: false };
}

const LIVE_BODY = { write_file: 'content', edit_file: 'new_text' };
/** 화면에 보낼 실시간 상태: 쓰고 있는 글의 끝부분, 도구마다 대상 파일과 지금까지 쓴 줄 수 · 마지막 몇 줄. */
export function liveView(live) {
  const clip = (line) => (line.length > 160 ? line.slice(0, 160) + '…' : line);
  const tools = live.tools.filter(Boolean).map((tool) => {
    const target = peekJsonString(tool.json, 'path');
    const body = LIVE_BODY[tool.name] ? peekJsonString(tool.json, LIVE_BODY[tool.name]) : null;
    const lines = body ? body.value.split('\n') : [];
    return { name: tool.name, path: target?.done ? target.value.slice(0, 200) : '', lines: body ? lines.length : 0, tail: body ? lines.slice(-8).map(clip).join('\n') : '', chars: tool.json.length };
  });
  return { who: live.who, quiet: !!live.quiet, thinking: live.thinking, chars: live.text.length, text: live.quiet ? '' : live.text.slice(-1500), tools };
}

const fmtN = (n) => Math.round(n).toLocaleString('ko-KR');
const fmtCredits = (n) => (Number(n) || 0).toLocaleString('ko-KR', { maximumFractionDigits: 1 });
const fmtSec = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}초` : `${Math.floor(ms / 60_000)}분 ${Math.round((ms % 60_000) / 1000)}초`);

// 캐시 감시: 이어 부르는 대화에서 이만큼 불렀는데도 캐시에서 읽은 입력이 0이면 캐시가 안 먹는 것으로 보고 알린다.
export const CACHE_WATCH = { calls: 4, inputTokens: 30_000 };

/**
 * 검토에 붙일 초안 소스 파일을 0토큰 규칙으로 고른다. 로직 파일을 먼저, 그다음 화면(HTML)·스타일(CSS) 순서로 글자 수 예산이 찰 때까지 넣는다.
 * @returns {{ rel: string, text: string, clipped: boolean, chars: number }[]}
 */
export function pickReviewFiles(root, { maxFiles = 8, maxChars = 120_000, perFile = 60_000, prefer = [], otherShare = 0.3 } = {}) {
  // 기존 코드를 고친 작업이면 이번에 손댄 파일을 맨 앞에 두고, 손대지 않은 파일은 예산의 일부(otherShare)까지만 붙인다(작은 변경에 코드 전체를 읽히지 않게)
  const first = new Set(prefer);
  const SKIP = new Set(['.git', '.orchestra', 'node_modules', 'tests', 'design', 'dist', 'build', 'vendor', 'lib', 'assets']);
  const NAME = [[/domain|logic|rule|polic|valid|guard/i, 60], [/store|state|model|service|core|engine|reserv|booking|order|auth|data/i, 40], [/app|main|index|script|cli/i, 15], [/util|helper|const|config|i18n|mock|seed|sample/i, -25]];
  const found = [];
  const walk = (dir, rel, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!SKIP.has(entry.name.toLowerCase())) walk(path.join(dir, entry.name), child, depth + 1); continue; }
      if (/\.(test|spec)\./i.test(entry.name)) continue;
      const code = /\.(js|mjs|cjs|ts|py|java|kt|go|cs|php|rb)$/i.test(entry.name);
      const markup = /\.html?$/i.test(entry.name);
      const style = /\.css$/i.test(entry.name);
      if (!code && !markup && !style) continue;
      const size = statSync(path.join(dir, entry.name)).size;
      if (size < 20 || size > (code ? 200_000 : 600_000) || /\.min\./i.test(entry.name)) continue; // 빈 파일, 아주 큰 파일, 압축된 파일은 뺀다
      let score;
      if (code) { score = 20 + Math.min(40, size / 1500); for (const [re, points] of NAME) if (re.test(entry.name)) score += points; }
      else score = markup ? (/^index\.html?$/i.test(entry.name) ? 18 : 12) : 4;
      found.push({ rel: child, size, score: score + (first.has(child) ? 1000 : 0) });
    }
  };
  walk(root, '', 0);
  found.sort((a, b) => b.score - a.score || b.size - a.size || a.rel.localeCompare(b.rel));
  const out = []; let left = maxChars; let others = first.size ? Math.round(maxChars * otherShare) : maxChars;
  for (const file of found) {
    if (out.length >= maxFiles || left < 2000) break;
    const mine = first.has(file.rel);
    if (!mine && others < 2000) continue;
    let text;
    try { text = readFileSync(path.join(root, ...file.rel.split('/')), 'utf8'); } catch { continue; }
    const cap = Math.min(perFile, left, mine ? left : others);
    out.push({ rel: file.rel, text: text.length > cap ? text.slice(0, cap) : text, clipped: text.length > cap, chars: text.length });
    left -= Math.min(text.length, cap); if (!mine) others -= Math.min(text.length, cap);
  }
  return out;
}

/** 검토 답에서 결함 목록을 꺼낸다. JSON이 아니면 번호 목록으로 읽는다. 최대 6건. */
export function parseDefects(text) {
  const raw = String(text ?? '');
  const clean = (d) => ({ title: String(d.title ?? d.name ?? '').trim().slice(0, 200), where: String(d.where ?? d.location ?? '').trim().slice(0, 200), problem: String(d.problem ?? d.issue ?? '').trim().slice(0, 600), fix: String(d.fix ?? d.expected ?? '').trim().slice(0, 600) });
  for (const candidate of jsonCandidates(raw)) {
    try {
      const data = JSON.parse(candidate);
      const list = Array.isArray(data) ? data : data.defects;
      if (Array.isArray(list)) return list.filter((d) => d && typeof d === 'object').map(clean).filter((d) => d.title || d.problem).slice(0, 6);
    } catch { /* 다음 후보 */ }
  }
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)[.)]\s+(.*\S)/);
    if (m) items.push({ title: m[2].replace(/\*\*/g, '').slice(0, 200), where: '', problem: '', fix: '' });
    else if (items.length && line.trim() && !/^#+\s/.test(line)) items[items.length - 1].problem = `${items[items.length - 1].problem} ${line.trim()}`.trim().slice(0, 600);
  }
  return items.slice(0, 6);
}

function jsonCandidates(raw) {
  const candidates = [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1]);
  const first = raw.indexOf('{'); const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  return candidates;
}

/**
 * 검토 답을 승인/반려와 결함 목록으로 읽는다.
 *  - 고칠 항목이 없으면 승인이다(반려라고 적었어도 고칠 것이 없으면 수정하지 않는다).
 *  - 판정이 적혀 있지 않으면 결함이 있을 때 반려로 본다.
 *  - 아무것도 읽지 못하면 readable: false (초안을 그대로 둔다).
 * @returns {{ verdict: 'approve'|'reject', defects: object[], readable: boolean }}
 */
export function parseReview(text) {
  const raw = String(text ?? '');
  const defects = parseDefects(raw);
  let stated = null; let json = false;
  for (const candidate of jsonCandidates(raw)) {
    try {
      const data = JSON.parse(candidate);
      if (data && typeof data === 'object') {
        json = true;
        const word = String(data.verdict ?? data.decision ?? '').trim().toLowerCase();
        if (/^(approve|approved|pass|ok|승인)/.test(word)) stated = 'approve';
        else if (/^(reject|rejected|fail|반려)/.test(word)) stated = 'reject';
        break;
      }
    } catch { /* 다음 후보 */ }
  }
  if (!json && !defects.length) {
    if (/승인|\bapprove/i.test(raw) && !/반려|\breject/i.test(raw)) return { verdict: 'approve', defects: [], readable: true };
    return { verdict: 'approve', defects: [], readable: false };
  }
  if (!defects.length) return { verdict: 'approve', defects: [], readable: true };
  return { verdict: stated || 'reject', defects, readable: true };
}

/** 수정 대화에 넘길 글(Draft 모드). 검토가 짚은 항목만 들어간다. */
export function buildFixPrompt(defects) {
  const lines = ['아래 항목만 고쳐줘. 지시된 항목만 최소한으로 수정하고, 나머지 동작과 화면은 바꾸지 마.', ''];
  defects.forEach((d, i) => {
    lines.push(`${i + 1}. ${d.title || d.problem}${d.where ? ` (${d.where})` : ''}`);
    if (d.problem && d.title) lines.push(`   문제: ${d.problem}`);
    if (d.fix) lines.push(`   고칠 방향: ${d.fix}`);
  });
  return lines.join('\n');
}

/** 게이트가 실패로 판정했는가(예외·콘솔 오류가 있거나 시험이 실패). 넘침·잘림처럼 적어만 두는 항목은 넣지 않는다. */
export const gateFailed = (m) => !!m && ((m.gate?.ran && m.gate.verdict === 'fail') || (m.tests?.ran && m.tests.failures > 0));

/** 수정 대화에 넘길 글(Fast 모드). 게이트 리포트와 실패한 시험만 들어간다. */
export function buildGateFixPrompt(m, root = '') {
  const lines = ['자동 점검에서 실패로 판정된 항목만 고쳐줘. 지시된 항목만 최소한으로 수정하고, 나머지 동작과 화면은 바꾸지 마. 리포트에 적혀 있어도 판정에 들어가지 않은 항목은 건드리지 마.'];
  if (m.gate?.ran && m.gate.verdict === 'fail') lines.push('', '## 자동 점검 리포트', '', clip(hideLocalPaths(m.gate.reportMd, root), 12000));
  if (m.tests?.ran && m.tests.failures > 0) lines.push('', '## 실패한 시험', '', clip(hideLocalPaths(summarizeTestOutput(m.tests), root), 4000));
  return lines.join('\n');
}

/**
 * 작업 하나를 끝까지 돌린다. 던지지 않고 결과를 돌려준다.
 * @param {object} ctx
 * @param {'auto'|'solo'|'review'} ctx.mode 모드. auto 면 초안 뒤에 작업량을 재서 정한다.
 * @param {'standard'|'design'} [ctx.draft] 초안을 맡길 모델. 비우면 라우터 규칙대로 고른다.
 * @param {(type: string, payload: object) => void} ctx.emit 화면으로 보낼 일(stage · log · agent · skill · tree)
 */
export async function runPipeline(ctx) {
  const { runId, request, root, runDir, provider, gate, emit, signal } = ctx;
  const autoMode = ctx.mode === 'auto';
  let mode = MODES[ctx.mode] ? ctx.mode : 'solo'; // 자동이면 초안 뒤에 다시 정한다
  const limits = { draftMaxTokens: 32000, reviewMaxTokens: 16000, draftMaxTurns: 60, fixMaxTurns: 40, gateViewLimitSec: 120, reviewMaxChars: 120_000, ...ctx.limits };
  const models = { ...DEFAULT_MODELS, ...ctx.models };
  const efforts = { ...DEFAULT_EFFORTS, ...ctx.efforts };
  const tracker = ctx.tracker || null;
  // 작업별 상한(크레딧). 시작할 때 보여 준 예상 범위의 위쪽 × 배수를 넘으면 다음 호출 전에 멈춘다. 0 이면 쓰지 않는다.
  // 초안이 어림보다 크게 나오면, 초안 뒤에 실제 코드로 남은 비용을 다시 재서 상한을 올린다(내리지는 않는다).
  let jobCap = Number(ctx.jobCap) > 0 ? Number(ctx.jobCap) : 0;
  const pricing = ctx.pricing || tracker?.pricing || null;
  let spent = 0; // 이 작업이 지금까지 쓴 환산 크레딧
  let watch = null; // 지금 열려 있는 대화의 캐시 감시 값
  let lastReadPage = ''; // 모델이 마지막으로 읽은 HTML 파일(작업 폴더 기준 경로)
  let draftWork = null; // 초안이 실제로 한 작업(measureDraftSize): 모드 결정과 검토 입력에 쓴다

  const facts = scanWorkspace(root); // 초안을 쓰기 전의 폴더 상태
  const designs = pickDesignImages(root, facts, { max: 2 });
  // tests/ 잠금은 사용자가 준 시험을 지키려는 것이다. 작업을 시작할 때 tests/ 에 파일이 없으면 초안 대화에만 시험 쓰기를 푼다.
  // 수정 대화에서는 다시 잠근다: 초안이 쓴 시험이 수정 전후를 견주는 기준이라, 수정 모델이 시험을 고쳐 통과시키면 자동 복귀 판정이 무너진다.
  const testsWritable = !hasFiles(path.join(root, 'tests'));
  const unlocked = testsWritable ? ['tests'] : [];
  // 규칙 글: 앱의 공통 개발 규칙(ctx.commonRules)과, 작업 폴더에 AGENTS.md 가 있으면 그것. 초안·수정 대화의 지침 뒤에 붙인다.
  const rules = { common: String(ctx.commonRules || '').trim(), project: readRulesFile(path.join(root, 'AGENTS.md')) };
  if (rules.project === rules.common) rules.project = '';
  // 스킬 글(앱 폴더의 skills/, loadDevSkills 가 읽어 넘긴다). 비어 있으면 붙이지 않고 그대로 진행한다.
  const skills = { design: String(ctx.skills?.design ?? '').trim(), review: String(ctx.skills?.review ?? '').trim() };
  // 화면 디자인 스킬을 붙일 대화. 요청문의 낱말로 가르지 않고 폴더 사실로만 정한다.
  //   초안: 기존 코드가 있는데 화면 파일이 하나도 없으면(명령줄 프로젝트) 붙이지 않는다. 빈 폴더와 화면 파일이 있는 폴더는 붙인다.
  //   수정: 초안 뒤 모드 판정이 화면 작업으로 본 경우에만 붙인다(초안 뒤에 정한다).
  const designFor = { draft: !!skills.design && !(facts.codeFiles > 0 && facts.screenFiles === 0), fix: false };
  const draftId = DRAFTS[ctx.draft] ? ctx.draft : recommendRoute(request, facts).draft;
  const draftKey = DRAFTS[draftId].key;
  const cast = {
    draft: { model: models[draftKey], effort: efforts[draftKey] || '' },
    review: { model: models.review, effort: efforts.review || '' },
    fix: { model: models.fix, effort: efforts.fix || '' },
  };

  const data = {
    runId, title: shortTitle(request), request, mode: autoMode ? 'auto' : mode, modeName: autoMode ? AUTO.name : MODES[mode].name, modeTitle: autoMode ? '초안 전에 멈춰 정하지 못함' : MODES[mode].title, modeDecision: null,
    modeChosenBy: ctx.modeChosenBy || 'router', draft: { id: draftId, name: DRAFTS[draftId].name, chosenBy: ctx.draftChosenBy || 'router' }, routeReasons: ctx.routeReasons || [],
    cast, models: { draft: cast.draft.model, review: cast.review.model, fix: cast.fix.model }, workspace: root,
    startedAt: new Date().toISOString(), endedAt: null, outcome: 'done', error: null,
    measures: { m1: null, m2: null }, review: null, defects: null, fix: null, rollback: null, changes: null, calls: [], budget: null, jobCap: jobCap || null, cacheWarnings: [],
    skills: [], // 이번 작업에서 지침에 붙인 스킬과 붙인 대화: [{ id, name, roles: ['draft' | 'review' | 'fix'] }] (보고서에 적는다)
  };
  mkdirSync(runDir, { recursive: true });
  const offRecord = tracker?.onRecord((row) => { if (row.runId === runId) data.calls.push(row); });
  const before = fingerprint(root);
  const linesBefore = snapshotCodeLines(root); // 초안이 한 작업량을 재려고 초안 전의 코드 줄을 찍어 둔다(모드 결정 · 남은 비용 어림)
  const checkpointDir = path.join(runDir, 'checkpoint-1');
  let stage = 'draft';
  let checkpointReady = false;
  let fixing = false;

  const log = (kind, who, text, detail = '') => emit('log', { stage, kind, who, text, ...(detail ? { detail } : {}) });
  const setStage = (id, state) => { if (state === 'active') stage = id; emit('stage', { stage: id, state }); };
  const working = (id, on) => emit('agent', { id, working: on });
  const used = (id, ...names) => { for (const name of names) emit('skill', { id, name }); }; // 팀 카드의 스킬 목록에 '이번 작업에서 몇 번' 을 보여 준다
  const attached = (id, name, role) => { // 지침에 붙인 스킬을 보고서용으로 적어 둔다(작업이 끝난 뒤에도 확인할 수 있게)
    const row = data.skills.find((s) => s.id === id) || (data.skills.push({ id, name, roles: [] }), data.skills.at(-1));
    if (!row.roles.includes(role)) row.roles.push(role);
  };
  const stopIfAborted = () => { if (signal?.aborted) throw aborted(); };
  const castLabel = (who) => `${WHO[who]}(${cast[who].model}${cast[who].effort ? ` · ${cast[who].effort}` : ''})`;
  const noteEffort = (who) => { if (cast[who].effort && provider.effortUnsupported?.has(cast[who].model)) log('tool', 'system', `게이트웨이가 ${cast[who].model} 의 추론 강도(${cast[who].effort}) 설정을 받지 않아, 그 설정 없이 불렀습니다.`); };

  // 실시간 보기: 스트리밍으로 받는 글과 도구 입력(쓰는 중인 파일)을 0.12초에 한 번 화면으로 보낸다. 로그에는 남기지 않고, 호출이 끝나면 지운다.
  let live = null; let liveTimer = null;
  const sendLive = () => { liveTimer = null; if (live) emit('live', { live: liveView(live) }); };
  const clearLive = () => { if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; } if (live) { live = null; emit('live', { live: null }); } };
  const onDeltaFor = (who, { quiet = false } = {}) => (d) => {
    const kind = d.delta || d.type;
    if (kind === 'reset' || !live || live.who !== who) live = { who, quiet, text: '', thinking: false, tools: [] };
    if (kind === 'text') live.text += d.text || '';
    else if (kind === 'thinking') live.thinking = true;
    else if (kind === 'tool') live.tools[d.index] = { name: d.name, json: '' };
    else if (kind === 'tool_input' && live.tools[d.index]) live.tools[d.index].json += d.json || '';
    if (!liveTimer) liveTimer = setTimeout(sendLive, 120);
  };

  // 모델 호출은 모두 여기를 거친다: 작업별 상한 확인 → 호출 → 쓴 크레딧 합산 → 캐시 감시.
  const callModel = async (args) => {
    if (jobCap && spent >= jobCap) throw Object.assign(new Error(`이 작업의 비용 상한(${fmtN(jobCap)} 크레딧)을 넘어 안전하게 멈췄습니다. 지금까지 약 ${fmtN(spent)} 크레딧을 썼습니다.`), { code: 'job_cap' });
    const began = Date.now();
    let reply;
    try { reply = await provider.chat(args); } finally { clearLive(); }
    spent += Number(reply.credits) || 0;
    if (reply.usage) {
      const u = reply.usage; const role = args.meta?.role;
      const nth = watch ? `${watch.calls + 1}번째 호출` : '호출 1회';
      log('meta', WHO[role] ? role : 'system', `${nth} · ${fmtSec(Date.now() - began)} · 입력 ${fmtN((u.input || 0) + (u.cache_write || 0) + (u.cache_read || 0))}(캐시 읽기 ${fmtN(u.cache_read || 0)}) / 출력 ${fmtN(u.output || 0)} 토큰 · ${fmtCredits(reply.credits)} 크레딧`);
    }
    if (watch && reply.usage) {
      watch.calls += 1;
      watch.fresh += (reply.usage.input || 0) + (reply.usage.cache_write || 0);
      watch.read += reply.usage.cache_read || 0;
      if (!watch.warned && watch.read === 0 && watch.calls >= CACHE_WATCH.calls && watch.fresh >= CACHE_WATCH.inputTokens) {
        watch.warned = true;
        data.cacheWarnings.push({ role: watch.who, model: args.model, calls: watch.calls, input: watch.fresh });
        log('fail', 'system', `캐시가 적용되지 않고 있습니다: ${WHO[watch.who]}(${args.model}) 대화를 ${watch.calls}번 불렀는데 캐시에서 읽은 입력이 0토큰입니다(제값을 낸 입력 ${fmtN(watch.fresh)}토큰). 부를 때마다 대화 전체를 다시 계산하고 있어, 이 단계 비용이 예상의 몇 배가 될 수 있습니다. 지금까지 약 ${fmtN(spent)} 크레딧${jobCap ? ` · 상한 ${fmtN(jobCap)} 크레딧에 닿으면 멈춥니다` : ''}.`);
      }
    }
    return reply;
  };
  const guarded = { chat: callModel };

  const testsForAgent = async () => {
    const result = await gate.runTests({ root, signal });
    return { text: summarizeTestOutput(result) };
  };

  // 도구를 쓰는 대화 하나(초안 또는 수정). 부를 때마다 메시지를 새로 만들기 때문에 그 자체가 새 대화다.
  const session = async (who, label, userText, { images = [], maxTurns }) => {
    stopIfAborted();
    working(who, true);
    log('say', 'system', `${label}: ${castLabel(who)}의 새 대화를 엽니다.`);
    if (designFor[who]) { log('tool', 'system', '지침에 붙인 스킬: 화면 디자인(skills/frontend-design)'); used(who, 'frontend-design'); attached('frontend-design', '화면 디자인', who); }
    watch = { who, calls: 0, fresh: 0, read: 0, warned: false };
    try {
      const user = images.length ? [{ type: 'text', text: userText }, ...images.map((img) => imagePart(img.file))] : userText;
      const result = await runAgentLoop({
        provider: guarded, model: cast[who].model, system: agentSystem(testsWritable && who === 'draft', designFor[who] ? { ...rules, design: skills.design } : rules), user, root, runTests: testsForAgent, unlocked: who === 'draft' ? unlocked : [], maxTurns, maxTokens: agentMaxTokens(cast[who].model, limits.draftMaxTokens), effort: cast[who].effort || undefined,
        meta: { runId, stage, role: who }, signal,
        onEvent: (e) => {
          if (e.type === 'delta') onDeltaFor(who)(e);
          else if (e.type === 'tool') { used(who, e.name); if (e.ok && e.name === 'read_file' && /\.html?$/i.test(String(e.path || ''))) lastReadPage = String(e.path).replace(/\\/g, '/').replace(/^\.\//, ''); log(e.ok ? 'tool' : 'fail', who, `${e.name}${e.path ? ' ' + e.path : ''} → ${e.summary}`, e.detail); if (e.ok && (e.name === 'write_file' || e.name === 'edit_file')) emit('tree', {}); }
          else if (e.type === 'say') log('say', who, e.text);
        },
      });
      noteEffort(who);
      // 모델이 글도 없이, 파일도 건드리지 않고 끝냈으면 "통과"로만 보이지 않게 따로 알린다
      if (!result.stats.writes && !result.stats.edits && !String(result.text || '').trim()) log('fail', 'system', `${label} 모델이 아무 답도 하지 않았고 파일도 바꾸지 않았습니다. 요청을 조금 더 구체적으로 적어 다시 시도해 주세요.`);
      log('ok', 'system', `${label} 끝: ${result.turns}턴 · 파일 쓰기 ${result.stats.writes}회 · 고치기 ${result.stats.edits}회${result.stats.denied ? ` · 거부된 접근 ${result.stats.denied}회` : ''}${result.stats.cut ? ` · 출력 상한에서 끊겨 돌리지 않은 호출 ${result.stats.cut}회` : ''}${result.stopReason === 'max_turns' ? ' · 턴 상한에서 멈춤' : ''}`);
      return result;
    } finally { watch = null; working(who, false); emit('tree', {}); }
  };

  const measure = async (n, label) => {
    stopIfAborted();
    working('gate', true);
    log('say', 'gate', `${label}: 0토큰 게이트를 돌립니다(모델을 부르지 않습니다).`);
    try {
      const outDir = path.join(runDir, `gate-${n}`);
      // 이번 작업이 만들거나 고친 HTML 페이지를 알려 준다. 첫 화면(index.html)에서 닿지 않는 새 페이지도 게이트가 열어 보게 하려는 것이다.
      const touchedNow = diffFingerprints(before, fingerprint(root));
      const changed = [...touchedNow.added, ...touchedNow.modified, ...touchedNow.deleted];
      let pages = [...touchedNow.added, ...touchedNow.modified].filter((rel) => /\.html?$/i.test(rel));
      // 아무것도 바꾸지 않고 끝냈으면(이미 요청대로 되어 있다고 본 경우), 모델이 마지막으로 읽은 화면이 이번 작업의 화면이다.
      // 그것을 알려 주지 않으면 게이트는 폴더의 첫 화면(index.html)을 보는데, 그것이 요청과 상관없는 예전 결과물일 수 있다.
      if (!changed.length && lastReadPage) pages = [lastReadPage];
      data.focusPages = pages;
      const gateResult = await gate.runGate({ root, outDir, pages, changed, viewLimitSec: limits.gateViewLimitSec, signal, onLog: (text) => log('tool', 'gate', text) });
      const tests = await gate.runTests({ root, signal });
      stopIfAborted();
      const cli = gateResult.kind === 'cli';
      if (gateResult.ran) used('gate', ...(cli ? ['cli'] : ['views', 'click', 'layout', 'board']));
      if (tests.ran) used('gate', 'tests');
      const m = { gate: gateResult, tests, exceptions: gateResult.ran ? gateResult.exceptions : null, testFailures: tests.ran ? tests.failures : null };
      const verdict = gateResult.verdict === 'pass' ? '통과' : '실패';
      if (gateResult.ran && cli) log(gateResult.verdict === 'pass' ? 'ok' : 'fail', 'gate', `게이트 ${verdict}(CLI): 예외·재실행 불일치 ${gateResult.exceptions}건 · 실행해 본 입력 ${gateResult.views.length}개`);
      else if (gateResult.ran) log(gateResult.verdict === 'pass' ? 'ok' : 'fail', 'gate', `게이트 ${verdict}: 예외·콘솔 오류 ${gateResult.exceptions}건 · 화면 ${gateResult.views.length}개 · 화면 문제 ${gateResult.problems.length}건 · 눌러도 변화 없음 ${gateResult.dead}개`);
      else log('tool', 'gate', `게이트를 건너뜁니다: ${gateResult.reason}`);
      if (tests.ran) log(tests.failures ? 'fail' : 'ok', 'gate', `시험: ${tests.total}개 가운데 실패 ${tests.failures}건`);
      else log('tool', 'gate', '시험 파일이 없어 시험은 건너뜁니다.');
      return m;
    } finally { working('gate', false); }
  };

  // 상위 모델 검토 1회. 도구 없이 한 번만 부른다(읽기 전용: 붙여 준 자료만 본다).
  const review = async (m1) => {
    stopIfAborted();
    // 기존 코드를 고친 작업이면 이번에 손댄 파일을 먼저 붙이고, 바뀐 줄을 따로 알려 준다(검토가 무엇이 바뀌었는지 모른 채 옛 코드를 보지 않게)
    const edited = linesBefore.size > 0 && draftWork ? draftWork.touched : [];
    const changes = edited.length ? changedLines(root, linesBefore, edited) : [];
    const files = pickReviewFiles(root, { maxChars: limits.reviewMaxChars, prefer: edited.map((f) => f.rel) });
    // 검토 스킬(확신 있는 결함만 · 조용한 실패 점검 목록)은 검토 지시 뒤에 붙인다. 답의 형식 · 건수 · 승인/반려 규칙은 REVIEW_PROMPT 그대로다.
    const text = [REVIEW_PROMPT, ...(skills.review ? ['', '## 검토 기준 (skills/code-review/SKILL.md)', '', skills.review] : []), '', '## 사용자의 요청', '', request.trim(), '', '## 자동 점검 리포트', '', clip(hideLocalPaths(m1.gate.reportMd, root), 12000)];
    if (m1.tests.ran) text.push('', '## 시험 결과', '', clip(hideLocalPaths(summarizeTestOutput(m1.tests), root), 3000));
    if (edited.length) {
      text.push('', '## 이번 초안이 바꾼 곳', '', '이번 작업은 기존 코드를 고친 것입니다. 아래가 이번 초안이 새로 만들거나 고친 부분입니다. 이 부분을 중심으로 검토하고, 바뀌지 않은 기존 코드의 문제는 이번 변경 때문에 생긴 것만 짚으세요.', '',
        ...edited.map((f) => `- ${f.rel}: ${f.fresh ? '새 파일' : '기존 파일'} · ${f.added}줄`));
      for (const change of changes) text.push('', `### ${change.rel} 에 더하거나 고친 줄 (줄 번호: 내용)`, '', '```', ...change.lines.map((l) => `${l.no}: ${l.text}`), ...(change.more ? [`… 그 밖에 ${change.more}줄`] : []), '```');
    }
    for (const file of files) text.push('', `## 초안 파일: ${file.rel}${file.clipped ? ` (전체 ${file.chars}자 가운데 앞부분)` : ''}`, '', '```', file.text, '```');
    const parts = [{ type: 'text', text: text.join('\n') }];
    if (designs[0]) parts.push(imagePart(designs[0].file));
    if (m1.gate.boardPath && existsSync(m1.gate.boardPath)) parts.push(imagePart(m1.gate.boardPath));
    log('tool', 'system', `검토 입력: 모음 보드 ${m1.gate.boardPath ? '1장' : '없음'} · 시안 ${designs[0] ? designs[0].rel : '없음'} · 초안 파일 ${files.length ? files.map((f) => f.rel).join(', ') : '없음'}${edited.length ? ` · 이번에 바뀐 곳 ${edited.length}개 파일(먼저 붙임)` : ''}`);
    working('review', true);
    used('review', 'review', 'code', ...(designs[0] ? ['design'] : []), ...(skills.review ? ['code-review'] : []));
    if (skills.review) { log('tool', 'system', '검토 지시에 붙인 스킬: 코드 검토(skills/code-review)'); attached('code-review', '코드 검토', 'review'); }
    log('say', 'system', `검토: ${castLabel('review')}을 한 번 부릅니다.`);
    let answer = ''; let finishReason = null;
    try {
      const reply = await callModel({ model: cast.review.model, messages: [{ role: 'user', content: parts }], cache: false, maxTokens: limits.reviewMaxTokens, effort: cast.review.effort || undefined, meta: { runId, stage, role: 'review' }, signal, onDelta: onDeltaFor('review', { quiet: true }) });
      const content = reply.message.content;
      answer = typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => p?.text || '').join('') : '';
      finishReason = reply.finishReason;
    } finally { working('review', false); }
    noteEffort('review');
    const result = parseReview(answer);
    writeFileSync(path.join(runDir, 'review.json'), JSON.stringify({ ...result, finishReason, raw: answer }, null, 1), 'utf8');
    if (!result.readable) log('fail', 'review', `검토 답을 읽지 못했습니다${finishReason === 'length' ? '(출력 한도에서 끊김)' : ''}. 검토 없이 초안을 유지합니다.`);
    else if (result.verdict === 'approve') log('ok', 'review', `승인: 고쳐야 할 결함이 없습니다.${result.defects.length ? `\n참고로 적은 항목 ${result.defects.length}건은 수정하지 않습니다.` : ''}`);
    else log('say', 'review', `반려: 고칠 항목 ${result.defects.length}건\n` + result.defects.map((d, i) => `${i + 1}. ${d.title || d.problem}${d.where ? ` (${d.where})` : ''}`).join('\n'));
    return result;
  };

  // 새 대화 수정 1회 → 회귀 게이트 → 초안보다 나빠졌으면 체크포인트 #1로 복귀
  const fixAndVerify = async (m1, reason, fixPrompt) => {
    setStage('check', 'done');
    setStage('fix', 'active');
    fixing = true;
    data.fix = { reason };
    writeFileSync(path.join(runDir, 'fix-prompt.txt'), fixPrompt, 'utf8');
    await session('fix', '수정(새 대화)', fixPrompt, { maxTurns: limits.fixMaxTurns });
    data.measures.m2 = await measure(2, '회귀 게이트');
    fixing = false;
    const decision = decideRollback(m1, data.measures.m2);
    if (decision.rollback) {
      const restored = restoreCheckpoint(root, checkpointDir);
      data.rollback = { done: true, reasons: decision.reasons, restored: restored.restored, removed: restored.removed };
      log('fail', 'gate', `체크포인트 #1로 자동 롤백했습니다. 사유: ${decision.reasons.join(' · ')}`);
      emit('tree', {});
    } else {
      data.rollback = { done: false, reasons: [] };
      log('ok', 'gate', '수정본을 유지합니다(게이트 예외와 시험 실패가 초안보다 늘지 않았습니다).');
    }
    setStage('fix', 'done');
  };

  try {
    if (rules.common || rules.project) log('tool', 'system', `지침에 붙인 규칙: ${[rules.common && '공통 개발 규칙(AGENTS.md)', rules.project && '작업 폴더의 AGENTS.md'].filter(Boolean).join(' · ')}`);
    setStage('route', 'done');
    setStage('draft', 'active');
    log('tool', 'system', testsWritable ? 'tests/ 에 기존 시험이 없어, 초안에서는 시험을 새로 쓸 수 있습니다(수정 단계에서는 다시 잠급니다).' : 'tests/ 에 기존 시험이 있어 읽기 전용으로 잠급니다.');
    await session('draft', '초안', request, { images: designs, maxTurns: limits.draftMaxTurns });
    const manifest = createCheckpoint(root, checkpointDir, '체크포인트 #1');
    used('gate', 'checkpoint');
    checkpointReady = true;
    log('ok', 'system', `체크포인트 #1 저장: 파일 ${manifest.count}개`);
    const draftSize = measureDraftSize(root, linesBefore);
    draftWork = draftSize;
    const after = scanWorkspace(root); // 초안 뒤의 폴더: 화면이 있는지, 코드 전체가 얼마나 되는지
    const sized = routeByDraftSize(draftSize, undefined, { hasScreen: after.screenFiles > 0, projectBytes: after.truncated ? 0 : after.codeBytes });
    designFor.fix = !!skills.design && sized.screen; // 수정 대화의 화면 디자인 스킬: 모드 판정이 쓰는 화면 작업 여부 그대로
    if (autoMode) {
      const decision = sized;
      mode = decision.mode;
      Object.assign(data, { mode, modeName: MODES[mode].name, modeTitle: MODES[mode].title, modeDecision: decision });
      log('ok', 'system', `모드 결정(0토큰): ${decision.reason}`);
      emit('mode', { mode, decision });
    }
    // 초안 뒤 다시 재기(0토큰): 실제로 쓴 코드로 남은 단계의 비용을 어림하고, 처음 어림이 작았으면 상한을 올린다.
    if (pricing && draftSize.lines > 0) {
      const rest = estimateRest(draftSize, { models, pricing, designs: after.designImages.length > 0, edited: linesBefore.size > 0 });
      data.rest = { lines: draftSize.lines, files: draftSize.files, review: rest.review, fix: rest.fix };
      const size = `초안 실측 ${fmtN(draftSize.lines)}줄 · 파일 ${fmtN(draftSize.files)}개`;
      log('tool', 'system', mode === 'review'
        ? `남은 예상(${size} 기준, 0토큰): 검토 약 ${fmtN(rest.review[0])}~${fmtN(rest.review[1])} 크레딧(승인이면 적게) · 반려되면 수정 약 ${fmtN(rest.fix[1])}(많으면 ${fmtN(rest.fix[2])}).`
        : `남은 예상(${size} 기준, 0토큰): 게이트를 통과하면 0 크레딧 · 실패하면 수정 약 ${fmtN(rest.fix[1])}(많으면 ${fmtN(rest.fix[2])}).`);
      const factor = Number(ctx.jobCapFactor) > 0 ? Number(ctx.jobCapFactor) : 0;
      const need = Math.round(spent + factor * ((mode === 'review' ? rest.review[2] : 0) + rest.fix[2]));
      if (jobCap && factor && need > jobCap) {
        log('tool', 'system', `초안이 처음 어림보다 커서 이 작업의 비용 상한을 ${fmtN(jobCap)}에서 ${fmtN(need)} 크레딧으로 올렸습니다(지금까지 ${fmtN(spent)} + 남은 예상 위쪽의 ${factor}배).`);
        jobCap = need; data.jobCap = need;
      }
    }
    setStage('draft', 'done');

    setStage('check', 'active');
    const m1 = data.measures.m1 = await measure(1, '초안 점검');
    let fix = null;
    if (mode === 'review') {
      data.review = await review(m1);
      data.defects = data.review.defects;
      if (data.review.readable && data.review.verdict === 'reject') fix = { reason: 'review', prompt: buildFixPrompt(data.review.defects) };
      else if (!data.review.readable && gateFailed(m1)) { fix = { reason: 'gate', prompt: buildGateFixPrompt(m1, root) }; log('say', 'system', '검토 답은 읽지 못했지만 게이트가 실패해, 게이트 리포트만으로 한 번 수정합니다.'); }
    } else if (gateFailed(m1)) {
      fix = { reason: 'gate', prompt: buildGateFixPrompt(m1, root) };
      log('say', 'system', '게이트가 실패해 새 대화에서 한 번 수정합니다.');
    } else log('ok', 'system', '게이트를 통과해 초안으로 마칩니다(모델을 더 부르지 않습니다).');

    if (fix) await fixAndVerify(m1, fix.reason, fix.prompt);
    else { setStage('check', 'done'); setStage('fix', 'skipped'); }
  } catch (error) {
    data.outcome = error?.code === 'aborted' ? 'stopped' : 'failed';
    data.error = error?.code === 'aborted' ? '사용자가 중지했습니다.' : String(error?.message || error);
    log('fail', 'system', data.outcome === 'stopped' ? '작업을 중지했습니다.' : `작업이 멈췄습니다: ${data.error}`);
    // 수정 도중에 멈췄으면 반쯤 고쳐진 상태로 두지 않고 초안으로 되돌린다
    if (fixing && checkpointReady) {
      try {
        const restored = restoreCheckpoint(root, checkpointDir);
        data.rollback = { done: true, reasons: ['수정이 끝나기 전에 작업이 멈췄습니다'], restored: restored.restored, removed: restored.removed };
        log('fail', 'gate', '수정이 끝나지 않아 체크포인트 #1로 되돌렸습니다.');
      } catch (restoreError) { log('fail', 'system', `체크포인트로 되돌리지 못했습니다: ${String(restoreError?.message || restoreError)}`); }
    }
    for (const id of ['draft', 'review', 'fix', 'gate']) working(id, false);
  }

  // 0토큰 마감: 바뀐 파일, 최신 게이트 결과 복사, report.md · usage.json
  try {
    data.endedAt = new Date().toISOString();
    data.changes = diffFingerprints(before, fingerprint(root));
    data.budget = tracker ? tracker.summary() : null;
    const latestDir = path.join(root, '.orchestra');
    mkdirSync(latestDir, { recursive: true });
    const final = data.measures.m2 && !data.rollback?.done ? data.measures.m2 : data.measures.m1;
    if (final?.gate?.reportPath && existsSync(final.gate.reportPath)) copyFileSync(final.gate.reportPath, path.join(latestDir, 'gate-report.md'));
    if (final?.gate?.boardPath && existsSync(final.gate.boardPath)) copyFileSync(final.gate.boardPath, path.join(latestDir, 'review-board.jpg'));
    const report = buildReport(data);
    const usage = JSON.stringify(buildUsage(data), null, 2);
    for (const dir of [runDir, latestDir]) { writeFileSync(path.join(dir, 'report.md'), report, 'utf8'); writeFileSync(path.join(dir, 'usage.json'), usage, 'utf8'); }
    log('ok', 'system', `보고서를 저장했습니다(0토큰): .orchestra/report.md · .orchestra/usage.json`);
  } catch (error) {
    log('fail', 'system', `보고서를 저장하지 못했습니다: ${String(error?.message || error)}`);
  }
  offRecord?.();
  emit('tree', {});
  const totalCredits = Math.round(data.calls.reduce((n, c) => n + (c.credits || 0), 0) * 10) / 10;
  return { outcome: data.outcome, error: data.error, mode: data.mode, modeDecision: data.modeDecision, draft: { ...data.draft, ...cast.draft }, verdict: data.review ? (data.review.readable ? data.review.verdict : 'unreadable') : null,
    fix: data.fix, rollback: data.rollback, defects: data.defects, measures: data.measures, changes: data.changes, focusPages: data.focusPages || [], credits: totalCredits, title: data.title, startedAt: data.startedAt, endedAt: data.endedAt };
}
