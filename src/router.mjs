// 0토큰 경로 라우터. 모델을 부르지 않고, 작업 폴더의 사실만 보고 초안 모델과 모드를 권한다. 사용자는 한 번 눌러 바꿀 수 있다.
//   초안 모델 : 기본 초안 모델(Sonnet 5.5 medium). [기존 코드 없음 + 시안 이미지 있음]일 때만 시안 초안 모델(Gemini hydrogen high)
//   모드      : solo   = Fast 모드    초안 → 0토큰 게이트 → 실패 때만 새 대화 수정 1회
//               review = Draft 모드   초안 → 0토큰 게이트 → 상위 모델 검토 1회 → 반려 때만 새 대화 수정
//               auto   = 자동(기본)   초안이 나온 뒤 스크립트가 규모를 재서 둘 가운데 하나로 정한다(routeByDraftSize)
// 요청문의 낱말로 경로를 가르는 규칙은 두지 않는다. 상위 모델이 먼저 설계하는 경로(Plan-First)도 없다.
//   규모      : S · M · L. 폴더 사실과 요청 길이로 어림해 예상 크레딧과 작업별 상한에만 쓴다. 초안 뒤에는 실제 코드로 다시 잰다(estimateRest)
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { priceFor } from './usage.mjs';

export const MODES = {
  solo: { id: 'solo', name: 'Fast 모드', title: '초안 + 0토큰 게이트',
    steps: ['초안', '체크포인트 #1', '0토큰 게이트', '실패 때만 새 대화 수정 1회', '회귀 게이트 · 자동 복귀'] },
  review: { id: 'review', name: 'Draft 모드', title: '초안 뒤 상위 모델 검토 1회',
    steps: ['초안', '체크포인트 #1', '0토큰 게이트', '상위 모델 검토 1회 (승인/반려, 최대 6건)', '반려 때만 새 대화 수정', '회귀 게이트 · 자동 복귀'] },
};

// 모드를 초안 뒤에 스크립트가 정하게 하는 선택지. 모드가 아니라 '모드를 고르는 방법'이다.
export const AUTO = { id: 'auto', name: '자동', title: '초안이 한 작업량을 보고 Fast · Draft 결정',
  steps: ['초안', '체크포인트 #1', '초안이 쓴 코드 줄 수 · 손댄 파일 수 · 화면 작업 여부 측정(0토큰)', '기준 이상이면 Draft 모드, 아니면 Fast 모드'] };
/**
 * 초안이 실제로 한 일의 크기가 이 기준 이상이면 Draft 모드: 새로 쓰거나 고친 코드 줄 수, 또는 손댄 코드 파일 수.
 * 실측(경량 모델의 초안): 작은 과제(출석 정리)는 143~930줄 · 파일 2~4개, 큰 화면 과제(공용장비 · 주차장)는 2,028~6,895줄 · 파일 10~12개였다. 기준은 그 사이에 둔다.
 * 토큰 비용은 기준으로 쓰지 않는다: 같은 과제의 초안이 모델에 따라 약 1,000 대 2,465크레딧으로 갈렸고, 큰 저장소를 읽기만 해도 늘어난다.
 */
export const DRAFT_SIZE = { lines: 1500, files: 8, screenLines: 50, smallProjectBytes: 8000 };
// 다만 초안 뒤의 코드 전체가 아주 작은 앱(smallProjectBytes 미만)은 화면 기준으로는 검토하지 않는다. 화면 사이에 얽힌 로직이 거의 없어 검토가 찾을 것이 없었다.
// 실측(Sonnet 초안): 할 일 페이지 54줄 · 전체 3KB 승인, 가계부 전체 5KB 승인 / 독서 모임 216줄 · 전체 11.7KB 반려 2건, 큰 앱(130KB)에 98줄을 더한 작업은 로직 결함. 기준은 그 사이에 둔다.
// 화면이 있는 작업은 훨씬 작아도 검토한다(screenLines). 줄 수만으로는 초안 모델이 갈릴 뿐이었다: 같은 화면 과제를 hydrogen 은 3,462줄, Sonnet 은 219줄로 썼다.
// 화면의 로직 결함(예: 시간이 겹쳐도 승인됨)은 0토큰 게이트가 잡지 못하므로, 화면을 50줄 이상 새로 쓰거나 고쳤으면 초안 모델과 상관없이 검토를 붙인다. 문구 · 색 같은 작은 손질은 붙이지 않는다.
// 화면 파일: 마크업 · 스타일 · 화면 컴포넌트 · 서버 템플릿. (.dart · .swift 처럼 화면과 로직이 한 확장자인 언어는 가르지 못해 넣지 않았다)
const SCREEN_EXT = new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less', '.styl', '.vue', '.svelte', '.jsx', '.tsx', '.astro', '.ejs', '.hbs', '.pug', '.erb', '.twig', '.cshtml', '.razor', '.xaml']);
export const isScreenFile = (name) => SCREEN_EXT.has(path.extname(String(name)).toLowerCase());

// 초안을 누가 쓰는가. key 는 설정(models · efforts)의 이름이다.
export const DRAFTS = {
  standard: { id: 'standard', name: '기본 초안 모델', key: 'draft', hint: '기존 코드가 있거나 시안이 없을 때' },
  design: { id: 'design', name: '시안 초안 모델', key: 'designDraft', hint: '기존 코드가 없고 시안 이미지가 있을 때만' },
};

export const DEFAULT_MODELS = { draft: 'claude-sonnet-5-5', designDraft: 'gemini-4-hydrogen', review: 'claude-opus-5-5', fix: 'claude-sonnet-5-5' };
export const DEFAULT_EFFORTS = { draft: 'medium', designDraft: 'high', review: 'high', fix: 'medium' };

// '기존 코드'로 세는 확장자. 설정·데이터 파일(.json · .yml · .md 등)은 넣지 않는다: package.json 이나 샘플 데이터만 있는 폴더는 코드가 없는 폴더다.
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.html', '.css', '.scss', '.vue', '.svelte', '.py', '.java', '.kt', '.go', '.rs', '.cs', '.php', '.rb', '.sql',
  '.htm', '.sass', '.less', '.styl', '.astro', '.ejs', '.hbs', '.pug', '.erb', '.twig', '.cshtml', '.razor', '.xaml', // 화면 · 템플릿
  '.c', '.h', '.cc', '.cpp', '.hpp', '.m', '.mm', '.swift', '.dart', '.scala', '.lua', '.r', '.pl', '.ex', '.exs', '.sh', '.ps1']); // 그 밖의 언어
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const SKIP_DIRS = new Set(['.git', '.orchestra', 'node_modules', 'dist', 'build', '.next', 'out', 'target', '__pycache__', '.venv', 'venv']);

/** 이미지의 가로 · 세로(픽셀). 머리 부분만 읽는다. PNG · JPEG · WebP 가 아니거나 읽지 못하면 null. */
export function imageSize(file) {
  let buf;
  try { const fd = openSync(file, 'r'); try { buf = Buffer.alloc(65536); buf = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)); } finally { closeSync(fd); } } catch { return null; }
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let at = 2; at + 9 < buf.length;) {
      if (buf[at] !== 0xff) { at += 1; continue; }
      const marker = buf[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: buf.readUInt16BE(at + 7), height: buf.readUInt16BE(at + 5) };
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      at += 2 + buf.readUInt16BE(at + 2);
    }
    return null;
  }
  if (buf.length >= 30 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const kind = buf.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') { const bits = buf.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
  }
  return null;
}
/** 화면 시안으로 보기에는 너무 작은 이미지(아이콘 · 로고)의 기준. design/ 밖에 있고 이름에 시안이라는 표시도 없는 이미지에만 쓴다. */
export const DESIGN_MIN = { width: 480, height: 300 };

/** 작업 폴더를 훑어 라우터가 쓸 사실만 모은다(코드 내용은 읽지 않는다. 폴더 맨 위의 이미지는 크기를 알려고 머리 부분만 읽는다). */
export function scanWorkspace(root, { limit = 5000 } = {}) {
  const facts = { codeFiles: 0, codeBytes: 0, screenFiles: 0, totalFiles: 0, designImages: [], testFiles: 0, hasIndexHtml: false, truncated: false };
  if (!root || !existsSync(root)) return facts;
  const walk = (dir, rel, depth) => {
    if (depth > 12 || facts.totalFiles >= limit) { facts.truncated = facts.totalFiles >= limit; return; }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), child, depth + 1); continue; }
      if (!entry.isFile()) continue;
      facts.totalFiles += 1;
      const ext = path.extname(entry.name).toLowerCase();
      const top = child.split('/')[0].toLowerCase();
      if (IMAGE_EXT.has(ext)) {
        // design/ 안이거나 이름에 표시가 있으면 시안이다. 폴더 맨 위에 그냥 놓인 이미지는 아이콘 · 로고처럼 작으면 시안으로 치지 않는다.
        const named = top === 'design' || /시안|design|mock|wire|figma/i.test(entry.name);
        const dims = !named && !rel ? imageSize(path.join(dir, entry.name)) : null;
        if (named || (!rel && !(dims && (dims.width < DESIGN_MIN.width || dims.height < DESIGN_MIN.height)))) facts.designImages.push(child);
      }
      if (top === 'tests' && /\.test\.(mjs|cjs|js)$/.test(entry.name)) facts.testFiles += 1;
      if (top !== 'tests' && top !== 'design' && CODE_EXT.has(ext)) { facts.codeFiles += 1; if (SCREEN_EXT.has(ext)) facts.screenFiles += 1; try { facts.codeBytes += statSync(path.join(dir, entry.name)).size; } catch { /* 읽는 사이 사라진 파일 */ } }
      if (child.toLowerCase() === 'index.html') facts.hasIndexHtml = true;
    }
  };
  walk(root, '', 0);
  facts.designImages.sort((a, b) => (a.startsWith('design/') ? 0 : 1) - (b.startsWith('design/') ? 0 : 1) || a.localeCompare(b));
  return facts;
}

/** 줄을 견줄 때의 모양: 앞뒤 공백을 떼고, 빈 줄은 세지 않는다(들여쓰기만 바꾸거나 빈 줄만 늘린 것은 작업량이 아니다). */
const normLines = (text) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
/** 한 줄의 무게: 보통 줄은 1, 아주 긴 줄은 200자마다 1(한 줄에 몰아 쓴 화면이 1줄로 세어지지 않게). */
const LONG_LINE = 200;
const weigh = (line) => Math.max(1, Math.ceil(line.length / LONG_LINE));

/** 코드 파일의 줄 묶음(줄 → 나온 횟수). 초안 전에 한 번 찍어 두고, 초안 뒤에 measureDraftSize 가 견준다. 시험·시안·건너뛰는 폴더는 세지 않는다. */
export function snapshotCodeLines(root, { limit = 5000, maxBytes = 1024 * 1024 } = {}) {
  const out = new Map();
  if (!root || !existsSync(root)) return out;
  const walk = (dir, rel, depth) => {
    if (depth > 12 || out.size >= limit) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), child, depth + 1); continue; }
      const top = child.split('/')[0].toLowerCase();
      if (!entry.isFile() || top === 'tests' || top === 'design' || !CODE_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      const file = path.join(dir, entry.name);
      try {
        if (statSync(file).size > maxBytes) continue; // 아주 큰 파일(묶음 결과물 등)은 손으로 쓴 코드가 아니라고 보고 뺀다
        const counts = new Map();
        for (const line of normLines(readFileSync(file, 'utf8'))) counts.set(line, (counts.get(line) || 0) + 1);
        out.set(child, counts);
      } catch { /* 읽는 사이 사라진 파일 */ }
    }
  };
  walk(root, '', 0);
  return out;
}

/**
 * 초안이 새로 쓰거나 고친 코드의 크기(0토큰). 파일마다 '전에는 없던 줄'을 센다.
 * 세지 않는 것: 줄 순서만 바꾼 것, 들여쓰기 · 빈 줄 · 줄바꿈 방식만 바꾼 것, 파일을 다른 이름 · 폴더로 옮기기만 한 것(사라진 파일의 줄과 맞춰 본다).
 * bytes 는 손댄 파일 전체의 크기(검토가 읽을 양), screenFiles 는 손댄 화면 파일의 수, touched 는 손댄 파일 목록이다(fresh = 전에 없던 파일).
 */
export function measureDraftSize(root, before = new Map()) {
  const after = snapshotCodeLines(root);
  // 사라진 파일의 줄을 모아 둔다: 새 파일이 이 줄들로 이뤄져 있으면 옮긴 것이다
  const moved = new Map();
  for (const [rel, counts] of before) if (!after.has(rel)) for (const [line, n] of counts) moved.set(line, (moved.get(line) || 0) + n);
  let files = 0; let lines = 0; let bytes = 0; let screenFiles = 0; const touched = [];
  for (const [rel, counts] of after) {
    const old = before.get(rel);
    let added = 0;
    for (const [line, n] of counts) {
      let fresh = Math.max(0, n - (old?.get(line) || 0));
      if (fresh && !old && moved.has(line)) { const take = Math.min(fresh, moved.get(line)); fresh -= take; moved.set(line, moved.get(line) - take); }
      added += fresh * weigh(line);
    }
    if (added > 0) {
      files += 1; lines += added; touched.push({ rel, added, fresh: !old });
      if (SCREEN_EXT.has(path.extname(rel).toLowerCase())) screenFiles += 1;
      try { bytes += statSync(path.join(root, ...rel.split('/'))).size; } catch { /* 읽는 사이 사라진 파일 */ }
    }
  }
  return { files, lines, bytes, screenFiles, touched };
}

/**
 * 기존 파일에 초안이 더하거나 고친 줄을 줄 번호와 함께 뽑는다(0토큰). 검토가 '이번에 바뀐 곳'을 알게 하려는 것이다. 새로 만든 파일은 통째로 새것이라 넣지 않는다.
 * @returns {{ rel: string, lines: { no: number, text: string }[], more: number }[]}
 */
export function changedLines(root, before, touched, { maxLines = 240, maxChars = 14_000, lineChars = 220 } = {}) {
  const out = []; let leftLines = maxLines; let leftChars = maxChars;
  for (const { rel, fresh } of touched) {
    if (fresh) continue;
    const old = new Map(before.get(rel) || []);
    let text;
    try { text = readFileSync(path.join(root, ...rel.split('/')), 'utf8'); } catch { continue; }
    const picked = []; let more = 0;
    text.split(/\r?\n/).forEach((raw, index) => {
      const line = raw.trim(); if (!line) return;
      const had = old.get(line) || 0;
      if (had > 0) { old.set(line, had - 1); return; }
      if (leftLines <= 0 || leftChars <= 0) { more += 1; return; }
      const shown = raw.trimEnd().length > lineChars ? raw.trimEnd().slice(0, lineChars) + '…' : raw.trimEnd();
      picked.push({ no: index + 1, text: shown }); leftLines -= 1; leftChars -= shown.length;
    });
    if (picked.length || more) out.push({ rel, lines: picked, more });
  }
  return out;
}

/**
 * 초안이 실제로 한 작업량으로 모드를 정한다(0토큰). Draft 모드(상위 모델 검토 1회)로 가는 경우는 셋이다:
 * 줄 수가 기준 이상, 손댄 파일 수가 기준 이상, 또는 화면이 있는 작업에서 기준(screenLines) 이상을 쓰거나 고친 경우. 그 밖에는 Fast 모드.
 * 예외: 화면 기준에만 걸렸는데 초안 뒤의 코드 전체(projectBytes)가 아주 작은 앱이면 Fast 모드.
 * 화면이 있는 작업 = 초안이 화면 파일을 손댔거나(size.screenFiles), 폴더에 화면 파일이 하나라도 있다(hasScreen: scanWorkspace 의 screenFiles).
 */
export function routeByDraftSize(size, limit = DRAFT_SIZE, { hasScreen = false, projectBytes = 0 } = {}) {
  const byLines = size.lines >= limit.lines; const byFiles = size.files >= limit.files;
  const screen = (size.screenFiles || 0) > 0 || hasScreen;
  const overScreen = screen && limit.screenLines > 0 && size.lines >= limit.screenLines;
  // 아주 작은 앱: 초안 뒤의 코드 전체가 기준보다 작다(projectBytes 를 모르면 작은 앱으로 치지 않는다)
  const small = overScreen && projectBytes > 0 && limit.smallProjectBytes > 0 && projectBytes < limit.smallProjectBytes;
  const byScreen = overScreen && !small;
  const mode = byLines || byFiles || byScreen ? 'review' : 'solo';
  const n = (v) => v.toLocaleString('en-US');
  const why = byLines ? `${n(limit.lines)}줄 이상` : byFiles ? `파일 ${limit.files}개 이상` : byScreen ? `화면이 있는 작업 · ${n(limit.screenLines)}줄 이상`
    : small ? `화면이 있는 작업이지만 코드 전체가 ${Math.round(limit.smallProjectBytes / 1000)}KB 미만인 작은 앱`
    : screen ? `화면이 있는 작업이지만 ${n(limit.screenLines)}줄 미만` : `${n(limit.lines)}줄 · 파일 ${limit.files}개 미만 · 화면 없음`;
  return { mode, lines: size.lines, files: size.files, bytes: size.bytes || 0, screen, limit: { ...limit },
    reason: `초안이 새로 쓰거나 고친 코드 ${n(size.lines)}줄 · 손댄 코드 파일 ${n(size.files)}개 (기준 ${why}) → ${MODES[mode].name}` };
}

/** 시안 이미지의 절대 경로(큰 파일과 넘치는 개수는 뺀다). */
export function pickDesignImages(root, facts, { max = 2, maxBytes = 4 * 1024 * 1024 } = {}) {
  const out = [];
  for (const rel of facts.designImages) {
    if (out.length >= max) break;
    const file = path.join(root, ...rel.split('/'));
    try { if (statSync(file).size <= maxBytes) out.push({ rel, file }); } catch { /* 사라진 파일 */ }
  }
  return out;
}

// ---------------------------------------------------------------- 규모(S · M · L)와 예상 크레딧
// 시작 전에는 폴더 사실과 요청 길이로 어림하고(0토큰), 초안이 나오면 실제로 쓴 코드로 남은 비용을 다시 잰다(estimateRest).
// 규모는 예상 크레딧과 작업별 상한에만 쓴다. 경로(초안 모델 · 모드)는 바꾸지 않는다.
// 값은 팩트챗에서 실제로 돌린 작업 9건에 맞췄다(2026-12-10, 초안 크레딧 · 초안이 쓴 출력 토큰):
//   새로 만들기 · 시안 없음 (Sonnet)   17 · 1.3천(할 일 페이지)   31 · 2.1천(단어 세기)   79 · 5.8천(회비 정리, 요청 317자)
//                                      87 · 6.8천(독서 모임 웹앱, 화면 4개 · 219줄)   107 · 7.8천(출석 정리)
//   기존 코드 고치기 (Sonnet)          55 · 2.7천(코드 8KB, 전부 읽음)   73 · 3.0천(코드 130KB, 약 20%만 읽음)
//   시안으로 새 화면 (hydrogen)        473 · 49.8천(화면 1개 · 3,462줄)   598 · 61.1천(화면 4개 · 4,210줄)
//   검토 (Opus)  63(작은 CLI) · 64(시안 없는 웹앱 216줄) · 286 · 306(시안 있는 화면)        수정 (Sonnet)  30(작은 CLI) · 33(웹앱, 2건)
// 알게 된 것: Sonnet 초안은 화면이 여럿이어도 짧고(수백 줄), 요청 길이(300자 안팎)는 작업량을 거의 가르지 못한다. 큰 코드는 다 읽지 않고 필요한 곳만 읽는다.
// 대화 하나의 비용 = 새로 들어가는 입력(지침 + 읽은 코드 + 모델이 쓴 글) + 그 입력을 호출마다 캐시에서 다시 읽는 값 + 출력.
const BASE_TOKENS = 2_000;                   // 지침 + 도구 정의
const TOKENS_PER_BYTE = 0.45;                // 코드 1바이트 ≈ 0.45토큰(한글이 섞인 코드 실측)
const TOKENS_PER_LINE = 14.5;                // 초안이 코드 한 줄을 쓰는 데 든 출력 토큰(생각 포함, 화면 과제 실측 14.4 · 14.5)
// 기존 코드를 읽는 양(토큰)의 [적게, 보통, 많이]. 작은 코드는 전부, 큰 코드는 일부만 읽는다(실측: 3.6천 가운데 전부, 5.9만 가운데 1.2만)
const readOf = (code) => [Math.min(code, 4_000), Math.min(code, 6_000 + 0.1 * code, 60_000), Math.min(code, 15_000 + 0.5 * code, 120_000)].map(Math.round);
const REVIEW_SOURCE_CAP = 50_000;            // 검토에 붙이는 초안 소스의 상한(REVIEW_MAX_CHARS 12만 자 ≈ 5만 토큰)
const REVIEW_OVERHEAD = 3_000;               // 검토 지침 + 요청 + 게이트 리포트
const REVIEW_DESIGN = 8_000;                 // 시안이 있는 화면 과제에 더 붙는 것: 시안 이미지 + 긴 게이트 리포트(시안 없는 화면 과제는 실측상 거의 안 늘었다)
const REVIEW_OUT = [300, 3_000, 5_000];      // 검토 글(생각 포함). 승인이면 짧고(실측 113 · 631) 반려면 길다(실측 1.5천~3.7천)
const FIX_OUT = [[1_000, 0.05], [1_500, 0.1], [3_000, 0.25]]; // 수정이 쓰는 토큰 = 고정 + 초안 출력의 몇 %
const FIX_TURNS = 8;
// 일의 종류 × 요청 길이(300자 미만 · 2,500자 미만 · 그 이상) → 초안이 쓰는 토큰 [적게, 보통, 많이]과 호출 횟수
const WORK = {
  new: [{ out: [1_000, 4_000, 10_000], turns: 4 }, { out: [3_000, 8_000, 20_000], turns: 6 }, { out: [15_000, 40_000, 120_000], turns: 12 }],
  edit: [{ out: [800, 3_000, 10_000], turns: 5 }, { out: [2_000, 6_000, 20_000], turns: 8 }, { out: [10_000, 30_000, 100_000], turns: 12 }],
  design: [{ out: [40_000, 55_000, 100_000], turns: 10 }, { out: [40_000, 55_000, 100_000], turns: 10 }, { out: [60_000, 90_000, 160_000], turns: 14 }],
};
const KIND_NAME = { new: '새로 만들기', edit: '기존 코드 고치기', design: '시안으로 새 화면 만들기' };
/** 규모 이름의 기준: '보통' 예상 크레딧이 S 미만이면 S, M 미만이면 M, 그 이상은 L. */
export const SIZE_LIMITS = { S: 100, M: 400 };
export const SIZE_NAME = { S: '작음', M: '보통', L: '큼' };
export const sizeOf = (credits) => (credits < SIZE_LIMITS.S ? 'S' : credits < SIZE_LIMITS.M ? 'M' : 'L');

/**
 * 일의 종류와 크기를 폴더 사실과 요청 길이만으로 어림한다(0토큰, 요청문의 낱말은 보지 않는다).
 * @returns {{ kind: 'new'|'edit'|'design', tier: 0|1|2, length: number, out: number[], read: number[], turns: number, codeTokens: number, screens: boolean, designs: boolean }}
 */
export function sizeUp(request, facts) {
  const length = String(request ?? '').trim().length;
  const tier = length >= 2500 ? 2 : length >= 300 ? 1 : 0;
  const kind = facts.codeFiles > 0 ? 'edit' : facts.designImages.length > 0 ? 'design' : 'new';
  const work = WORK[kind][tier];
  const codeTokens = kind === 'edit' ? Math.round((facts.codeBytes ?? facts.codeFiles * 6_000) * TOKENS_PER_BYTE) : 0;
  return { kind, tier, length, out: [...work.out], read: readOf(codeTokens), turns: work.turns, codeTokens, screens: kind === 'design' || (facts.screenFiles ?? (facts.hasIndexHtml ? 1 : 0)) > 0, designs: facts.designImages.length > 0 };
}

/**
 * 초안 모델과 모드를 권한다. 초안 모델의 0토큰 규칙은 하나뿐이다: [기존 코드 없음 + 시안 이미지 있음]이면 시안 초안 모델, 아니면 기본 초안 모델.
 * 모드는 언제나 '자동'을 권한다: 시작 전에는 작업 규모를 알 수 없으므로, 초안이 나온 뒤 routeByDraftSize 가 정한다.
 * @returns {{ mode: 'auto', draft: 'standard'|'design', reasons: string[], signals: object, work: object }}
 */
export function recommendRoute(request, facts) {
  const work = sizeUp(request, facts);
  const hasDesign = facts.designImages.length > 0;
  const noCode = facts.codeFiles === 0;
  const draft = noCode && hasDesign ? 'design' : 'standard';
  const reasons = [];
  if (draft === 'design') reasons.push(`기존 코드가 없고 시안 이미지가 있어(${facts.designImages[0]}) 초안은 시안 초안 모델에 맡깁니다.`);
  else if (!noCode && hasDesign) reasons.push(`시안 이미지가 있지만 기존 코드 파일이 ${facts.codeFiles}개 있어 초안은 기본 초안 모델에 맡깁니다.`);
  else if (!noCode) reasons.push(`기존 코드 파일이 ${facts.codeFiles}개 있어 초안은 기본 초안 모델에 맡깁니다.`);
  else reasons.push('시안 이미지가 없어 초안은 기본 초안 모델에 맡깁니다.');
  reasons.push(`모드는 초안이 나온 뒤 실제 작업량으로 정합니다: 초안이 새로 쓰거나 고친 코드가 ${DRAFT_SIZE.lines.toLocaleString('en-US')}줄 이상이거나 손댄 코드 파일이 ${DRAFT_SIZE.files}개 이상이거나, 화면을 ${DRAFT_SIZE.screenLines}줄 이상 쓰거나 고쳤으면(코드 전체가 ${Math.round(DRAFT_SIZE.smallProjectBytes / 1000)}KB 미만인 작은 앱은 빼고) Draft 모드, 아니면 Fast 모드.`);
  return { mode: 'auto', draft, reasons, signals: { length: work.length, codeFiles: facts.codeFiles, designImage: hasDesign, testFiles: facts.testFiles }, work };
}

const toCredits = (usd, pricing) => (usd / 1e6) * pricing.creditsPerUsd;

/** 도구를 쓰는 대화 하나의 비용. 새로 들어가는 입력은 한 번씩 제값(Anthropic 형식은 캐시에 적는 값)을 내고, 호출마다 앞부분을 캐시에서 다시 읽는다. */
function chatCost(model, pricing, { read = 0, out, turns }) {
  const price = priceFor(model, pricing);
  const fresh = BASE_TOKENS + read + out;
  const freshPrice = /^claude/i.test(String(model)) ? (price.cache_write ?? price.input * 1.25) : price.input;
  const reread = (fresh * (turns - 1)) / 2;
  return toCredits(fresh * freshPrice + reread * (price.cache_read ?? price.input * 0.1) + out * price.output, pricing);
}

/** 검토 한 번의 비용. 초안 소스(상한까지)와 리포트를 한 번에 읽고 짧게 답한다. 캐시는 없다. */
function reviewCost(sourceTokens, level, { models, pricing, designs }) {
  const price = priceFor(models.review, pricing);
  const input = Math.min(sourceTokens, REVIEW_SOURCE_CAP) + REVIEW_OVERHEAD + (designs ? REVIEW_DESIGN : 0);
  return toCredits(input * price.input + REVIEW_OUT[level] * price.output, pricing);
}

/** 수정 대화의 비용. 지적받은 파일을 읽고(소스의 60%쯤) 그 일부를 다시 쓴다. */
function fixCost(sourceTokens, outTokens, level, { models, pricing }) {
  const [fixed, share] = FIX_OUT[level];
  return chatCost(models.fix, pricing, { read: 0.6 * Math.min(sourceTokens, REVIEW_SOURCE_CAP), out: fixed + share * outTokens, turns: FIX_TURNS });
}

const roundCredits = (n) => (n < 100 ? Math.max(5, Math.round(n / 5) * 5) : Math.round(n / 10) * 10);
const LEVELS = [0, 1, 2]; // 적게 · 보통 · 많이

/**
 * 모드별 예상 크레딧을 [적게, 보통, 많이] 범위로 낸다(어림).
 *   Fast  : 초안 ~ 초안 + 수정(게이트가 실패할 때만)
 *   Draft : 초안 + 검토 ~ 초안 + 검토 + 수정(반려될 때만)
 *   자동  : 초안이 기준(1,500줄)보다 클 것으로 보이거나 화면이 있는 작업이면 검토를 더한다
 * @param {{ work: ReturnType<typeof sizeUp>, models?: object, pricing: object }} args
 */
export function estimateCredits({ work, models = DEFAULT_MODELS, pricing }) {
  const ctx = { models, pricing, designs: work.designs };
  const source = LEVELS.map((i) => work.read[i] + work.out[i] * 0.9); // 검토 · 수정이 읽게 될 소스
  const review = LEVELS.map((i) => reviewCost(source[i], i, ctx));
  const fix = LEVELS.map((i) => fixCost(source[i], work.out[i], i, ctx));
  // 자동 모드가 Draft 로 정할 것인가: 초안이 기준 줄 수를 넘을 크기이거나, 화면이 있는 작업이다. 빈 폴더의 새 작업은 화면일지 알 수 없어 '많이' 쪽에만 검토를 넣는다.
  const reviewed = LEVELS.map((i) => work.out[i] >= DRAFT_SIZE.lines * TOKENS_PER_LINE || (work.screens && work.out[i] >= DRAFT_SIZE.screenLines * TOKENS_PER_LINE) || (i === 2 && work.kind === 'new'));
  const byDraft = (model) => {
    const draft = LEVELS.map((i) => chatCost(model, pricing, { read: work.read[i], out: work.out[i], turns: work.turns }));
    return {
      draft,
      solo: [draft[0], draft[1], draft[2] + fix[2]],
      review: [draft[0] + review[0], draft[1] + review[1], draft[2] + review[2] + fix[2]],
      auto: [draft[0] + (reviewed[0] ? review[0] : 0), draft[1] + (reviewed[1] ? review[1] : 0), draft[2] + (reviewed[2] ? review[2] : 0) + fix[2]],
    };
  };
  const made = { standard: byDraft(models.draft), design: byDraft(models.designDraft) };
  const pick = (mode, level) => ({ standard: roundCredits(made.standard[mode][level]), design: roundCredits(made.design[mode][level]) });
  const out = { parts: { standard: made.standard.draft.map(roundCredits), design: made.design.draft.map(roundCredits), review: review.map(roundCredits), fix: fix.map(roundCredits) } };
  for (const mode of ['auto', 'solo', 'review']) out[mode] = { low: pick(mode, 0), typical: pick(mode, 1), high: pick(mode, 2) };
  return out;
}

/**
 * 초안이 나온 뒤, 실제로 쓴 코드로 남은 단계(검토 · 수정)의 비용을 다시 어림한다(0토큰).
 * @param {{ lines: number, bytes?: number }} size measureDraftSize 의 결과
 * @returns {{ review: number[], fix: number[] }} [적게, 보통, 많이] 크레딧
 */
export function estimateRest(size, { models = DEFAULT_MODELS, pricing, designs = false, edited = false }) {
  // 기존 코드를 고친 작업은 손댄 파일 전체에 더해, 손대지 않은 파일도 예산의 30%까지 붙는다(pickReviewFiles 의 otherShare)
  const source = (size.bytes ? size.bytes * TOKENS_PER_BYTE : size.lines * TOKENS_PER_LINE) + (edited ? REVIEW_SOURCE_CAP * 0.3 : 0);
  const wrote = size.lines * TOKENS_PER_LINE;
  const ctx = { models, pricing, designs };
  return { review: LEVELS.map((i) => roundCredits(reviewCost(source, i, ctx))), fix: LEVELS.map((i) => roundCredits(fixCost(source, wrote, i, ctx))) };
}

/** 작업별 상한(크레딧): 보여 준 예상 범위의 위쪽 × 배수. 어림이 빗나가도 작업이 중간에 끊기지 않게 바닥값을 둔다. */
export const JOB_CAP_FLOOR = 1200;
export const jobCapFor = (high, factor) => (factor > 0 && high > 0 ? Math.max(JOB_CAP_FLOOR, Math.round(high * factor)) : 0);

/** 화면에 보여 줄 추천 한 덩어리. */
export function routeRequest({ request, root, models = DEFAULT_MODELS, efforts = DEFAULT_EFFORTS, pricing }) {
  const facts = scanWorkspace(root);
  const picked = recommendRoute(request, facts);
  const { work } = picked;
  const estimates = estimateCredits({ work, models, pricing });
  const typical = estimates.auto.typical[picked.draft];
  const size = sizeOf(typical);
  const basis = work.kind === 'edit' ? `기존 코드 약 ${Math.max(1, Math.round((facts.codeBytes || 0) / 1024)).toLocaleString('en-US')}KB` : work.kind === 'design' ? `시안 이미지 ${facts.designImages.length}장` : '빈 폴더에서 시작';
  const [, reviewTypical] = estimates.parts.review; const [, fixTypical] = estimates.parts.fix;
  const notes = {
    auto: `초안이 ${DRAFT_SIZE.lines.toLocaleString('en-US')}줄 · 파일 ${DRAFT_SIZE.files}개 이상이거나 화면을 ${DRAFT_SIZE.screenLines}줄 이상 손대면 검토(약 ${reviewTypical})가 붙고, 반려되면 수정(약 ${fixTypical})이 더 듭니다`,
    solo: `게이트가 실패할 때만 수정(약 ${fixTypical})이 듭니다`,
    review: `검토 약 ${reviewTypical} 포함 · 반려되면 수정 약 ${fixTypical}`,
  };
  return {
    recommended: picked.mode,
    draft: picked.draft,
    reasons: [...picked.reasons, `규모는 ${size}(${SIZE_NAME[size]})로 어림했습니다: ${KIND_NAME[work.kind]} · ${basis} · 요청 ${work.length.toLocaleString('en-US')}자.`],
    size,
    kind: work.kind,
    signals: picked.signals,
    facts: { codeFiles: facts.codeFiles, codeBytes: facts.codeBytes, screenFiles: facts.screenFiles, designImages: facts.designImages.slice(0, 3), testFiles: facts.testFiles, hasIndexHtml: facts.hasIndexHtml },
    parts: estimates.parts,
    // 예상 크레딧은 범위다: estimates(적게) ~ estimatesMax(많이), 보통은 estimatesTypical
    routes: [AUTO, ...Object.values(MODES)].map((mode) => { const e = estimates[mode.id];
      return { ...mode, estimates: e.low, estimatesTypical: e.typical, estimatesMax: e.high, estimate: e.typical[picked.draft], note: notes[mode.id], recommended: mode.id === picked.mode }; }),
    drafts: Object.values(DRAFTS).map((d) => ({ id: d.id, name: d.name, hint: d.hint, model: models[d.key], effort: efforts[d.key] || '', recommended: d.id === picked.draft })),
  };
}
