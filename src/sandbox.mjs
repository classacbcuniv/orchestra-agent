// 작업 폴더 울타리. 에이전트 도구가 받는 모든 경로는 여기서 풀고 검사한다.
//  - 작업 폴더 바깥(.. · 절대경로 · 다른 드라이브 · 링크로 빠져나가기)은 읽기·쓰기 모두 막는다.
//  - 잠긴 경로(tests/, design/, .env 등)는 쓰기를 막는다. .env 는 읽기도 막는다.
//  - tests/ 는 작업을 시작할 때 이미 있던 시험을 지키려는 잠금이다. 그때 비어 있었다면 그 작업 동안은 풀어 줄 수 있다(unlocked).
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export class SandboxError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SandboxError';
    this.code = code; // outside | locked | invalid
  }
}

/** 쓰기를 막는 최상위 폴더. tests·design은 과제가 준 것이고, 나머지는 앱과 도구가 쓰는 곳이다. */
export const LOCKED_DIRS = ['tests', 'design', '.git', '.orchestra', 'node_modules'];
/** 읽기도 막는 최상위 폴더. */
export const HIDDEN_DIRS = ['.git', '.orchestra', 'node_modules'];
/** 작업에 따라 잠금을 풀어 줄 수 있는 폴더. 나머지 잠금은 풀 수 없다. */
export const UNLOCKABLE_DIRS = ['tests'];

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const isEnvName = (name) => /^\.env(\..*)?$/i.test(name);

function segmentsOf(root, target) {
  return path.relative(root, target).split(/[\\/]+/).filter(Boolean);
}

function realOf(target) {
  // 아직 없는 파일이면 있는 조상 폴더까지 올라가 실제 경로를 구한다(링크·정션으로 빠져나가는 것을 막는다).
  let current = target;
  const rest = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return target;
    rest.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync.native(current), ...rest);
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

/** 상대 경로를 작업 폴더 안의 절대 경로로 푼다. 바깥이면 던진다. */
export function resolveInside(root, rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new SandboxError('invalid', '경로가 비어 있습니다.');
  if (rel.includes('\0')) throw new SandboxError('invalid', '경로에 쓸 수 없는 글자가 있습니다.');
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, rel.trim());
  if (!inside(rootAbs, target)) throw new SandboxError('outside', `작업 폴더 바깥 경로는 쓸 수 없습니다: ${rel}`);
  for (const segment of segmentsOf(rootAbs, target)) {
    // Windows는 끝의 점·공백을 떼고, 8.3 짧은 이름과 장치 이름을 따로 풀기 때문에 잠금을 비켜 갈 수 있다. 처음부터 받지 않는다.
    if (/[. ]$/.test(segment) || /~\d+(\.|$)/.test(segment) || segment.includes(':') || RESERVED.test(segment) || /[<>"|?*]/.test(segment)) {
      throw new SandboxError('invalid', `쓸 수 없는 경로 이름입니다: ${segment}`);
    }
  }
  let rootReal = rootAbs;
  try { rootReal = realpathSync.native(rootAbs); } catch { /* 폴더가 아직 없으면 그대로 */ }
  const real = realOf(target);
  if (!inside(rootReal, real)) throw new SandboxError('outside', `작업 폴더 바깥을 가리키는 링크입니다: ${rel}`);
  return target;
}

/**
 * 모델에게 보낼 글(오류 문구 · 시험 출력 · 게이트 리포트)에서 이 PC 의 절대 경로를 가린다.
 * 작업 폴더는 '.', 사용자 폴더는 '~' 로 바꾼다(경로에는 Windows 사용자 이름이 들어 있다). 파일 내용에는 쓰지 않는다.
 */
export function hideLocalPaths(text, root) {
  let out = String(text ?? '');
  const swap = (abs, to) => {
    if (!abs || abs.length < 4) return;
    const slash = abs.replace(/\\/g, '/');
    const forms = [...new Set(['file:///' + encodeURI(slash), 'file:///' + slash, abs.replace(/\\/g, '\\\\'), abs, slash])].sort((a, b) => b.length - a.length);
    for (const form of forms) out = out.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), to);
  };
  if (root) swap(path.resolve(root), '.');
  try { swap(homedir(), '~'); } catch { /* 사용자 폴더를 모르면 그대로 */ }
  return out;
}

/** 쓰기가 잠긴 경로면 이유를 돌려준다. 아니면 null. unlocked 에는 이번 작업에서 풀어 줄 폴더(UNLOCKABLE_DIRS 안에서만)를 넘긴다. */
export function lockReason(root, target, { unlocked = [] } = {}) {
  const segments = segmentsOf(path.resolve(root), target).map((s) => s.toLowerCase());
  if (!segments.length) return '작업 폴더 자체는 바꿀 수 없습니다.';
  const open = unlocked.filter((name) => UNLOCKABLE_DIRS.includes(name));
  if (LOCKED_DIRS.includes(segments[0]) && !open.includes(segments[0])) return `${segments[0]}/ 는 잠긴 폴더입니다(읽기 전용).`;
  if (segments.some(isEnvName)) return '.env 파일은 잠겨 있습니다.';
  return null;
}

/** 읽기가 막힌 경로면 이유를 돌려준다. 아니면 null. */
export function hideReason(root, target) {
  const segments = segmentsOf(path.resolve(root), target).map((s) => s.toLowerCase());
  if (segments.length && HIDDEN_DIRS.includes(segments[0])) return `${segments[0]}/ 는 볼 수 없는 폴더입니다.`;
  if (segments.some(isEnvName)) return '.env 파일은 읽을 수 없습니다.';
  return null;
}

export function assertWritable(root, rel, options = {}) {
  const target = resolveInside(root, rel);
  const reason = lockReason(root, target, options);
  if (reason) throw new SandboxError('locked', reason);
  return target;
}

export function assertReadable(root, rel) {
  const target = resolveInside(root, rel);
  const reason = hideReason(root, target);
  if (reason) throw new SandboxError('locked', reason);
  return target;
}

/** 작업 폴더 기준 상대 경로를 슬래시(/)로 돌려준다. 화면과 모델에 보여 줄 때 쓴다. */
export function toRel(root, target) {
  return path.relative(path.resolve(root), target).split(path.sep).join('/');
}
