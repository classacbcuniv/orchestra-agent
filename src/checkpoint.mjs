// 체크포인트(로컬 스냅샷)와 롤백.
// 초안이 끝나면 작업 폴더를 통째로 .orchestra/runs/<id>/checkpoint-1 에 복사해 두고,
// 수정 뒤 게이트 예외나 시험 실패가 초안보다 늘면 그 상태로 되돌린다. git은 건드리지 않는다.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 스냅샷에 넣지 않는 최상위 폴더. */
export const SNAPSHOT_SKIP = ['.git', '.orchestra', 'node_modules'];

function walkFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (!rel && SNAPSHOT_SKIP.includes(entry.name)) continue;
      if (entry.name === 'node_modules') continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), child);
      else if (entry.isFile()) out.push(child);
    }
  };
  walk(root, '');
  return out.sort();
}

/**
 * 작업 폴더로 쓸 수 있는 크기. 작업을 시작할 때마다 폴더 전체의 지문을 뜨고 통째로 복사해 두므로(되돌리기·자동 복귀),
 * 다운로드 폴더처럼 큰 폴더를 고르면 그 복사가 끝나지 않아 프로그램이 멈춘다. 이 한도를 넘는 폴더는 고를 때와 시작할 때 막는다.
 */
export const WORKSPACE_LIMIT = { files: 5000, bytes: 500 * 1024 * 1024 };

/**
 * 스냅샷에 들어갈 파일의 수와 크기를 잰다(내용은 읽지 않는다). 한도를 넘는 순간 멈추므로 아주 큰 폴더에서도 금방 끝난다.
 * { files, bytes, over } 를 돌려준다. over 는 'files' · 'bytes' · null.
 */
export function measureFolder(root, limit = WORKSPACE_LIMIT) {
  let files = 0; let bytes = 0; let over = null;
  const walk = (dir, top) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (over) return;
      if (entry.isSymbolicLink()) continue;
      if (top && SNAPSHOT_SKIP.includes(entry.name)) continue;
      if (entry.name === 'node_modules') continue;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(child, false);
      else if (entry.isFile()) {
        files += 1;
        try { bytes += statSync(child).size; } catch { /* 읽는 사이 사라진 파일 */ }
        if (files > limit.files) over = 'files'; else if (bytes > limit.bytes) over = 'bytes';
      }
    }
  };
  walk(root, true);
  return { files, bytes, over };
}

const hashFile = (file) => createHash('sha1').update(readFileSync(file)).digest('hex');
const abs = (root, rel) => path.join(root, ...rel.split('/'));

/** 파일 내용의 지문만 모은다(복사하지 않음). 무엇이 바뀌었는지 볼 때 쓴다. */
export function fingerprint(root) {
  const files = {};
  for (const rel of walkFiles(root)) {
    try { files[rel] = hashFile(abs(root, rel)); } catch { /* 읽는 사이 사라진 파일 */ }
  }
  return files;
}

/** 두 지문을 비교해 { added, modified, deleted } 를 돌려준다. */
export function diffFingerprints(before, after) {
  const added = [], modified = [], deleted = [];
  for (const rel of Object.keys(after)) {
    if (!(rel in before)) added.push(rel);
    else if (before[rel] !== after[rel]) modified.push(rel);
  }
  for (const rel of Object.keys(before)) if (!(rel in after)) deleted.push(rel);
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}

/** 작업 폴더를 dir 에 복사해 체크포인트를 만든다. */
export function createCheckpoint(root, dir, label = '체크포인트') {
  rmSync(dir, { recursive: true, force: true });
  const filesDir = path.join(dir, 'files');
  mkdirSync(filesDir, { recursive: true });
  const files = {};
  for (const rel of walkFiles(root)) {
    const from = abs(root, rel);
    const to = abs(filesDir, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
    files[rel] = hashFile(to);
  }
  const manifest = { label, createdAt: new Date().toISOString(), count: Object.keys(files).length, files };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8');
  return manifest;
}

export function readCheckpoint(dir) {
  return JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
}

function pruneEmptyDirs(root) {
  const walk = (dir, top) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (top && SNAPSHOT_SKIP.includes(entry.name)) continue;
      if (entry.name === 'node_modules') continue;
      walk(path.join(dir, entry.name), false);
    }
    if (!top) { try { if (!readdirSync(dir).length) rmdirSync(dir); } catch { /* 비어 있지 않거나 잠김 */ } }
  };
  walk(root, true);
}

/**
 * 작업 폴더를 체크포인트 상태로 되돌린다.
 * 체크포인트 뒤에 생긴 파일은 지우고, 바뀌었거나 지워진 파일은 되살린다. { restored, removed } 를 돌려준다.
 */
export function restoreCheckpoint(root, dir) {
  const manifest = readCheckpoint(dir);
  const filesDir = path.join(dir, 'files');
  const removed = [], restored = [];
  for (const rel of walkFiles(root)) {
    if (rel in manifest.files) continue;
    rmSync(abs(root, rel), { force: true });
    removed.push(rel);
  }
  for (const [rel, hash] of Object.entries(manifest.files)) {
    const target = abs(root, rel);
    let same = false;
    try { same = existsSync(target) && statSync(target).isFile() && hashFile(target) === hash; } catch { same = false; }
    if (same) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(abs(filesDir, rel), target);
    restored.push(rel);
  }
  pruneEmptyDirs(root);
  return { restored: restored.sort(), removed: removed.sort(), label: manifest.label };
}

/**
 * 수정본을 초안과 견줘 되돌릴지 정한다.
 * 게이트 예외 수나 시험 실패 수 가운데 하나라도 초안보다 늘면 되돌린다. 잴 수 없었던 값(null)은 비교하지 않는다.
 * @param {{ exceptions: number|null, testFailures: number|null }} draft
 * @param {{ exceptions: number|null, testFailures: number|null }} fixed
 */
export function decideRollback(draft, fixed) {
  const reasons = [];
  const grew = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b > a;
  if (grew(draft.exceptions, fixed.exceptions)) reasons.push(`게이트 예외·콘솔 오류가 ${draft.exceptions}건에서 ${fixed.exceptions}건으로 늘었습니다`);
  if (grew(draft.testFailures, fixed.testFailures)) reasons.push(`시험 실패가 ${draft.testFailures}건에서 ${fixed.testFailures}건으로 늘었습니다`);
  if (Number.isFinite(draft.exceptions) && fixed.exceptions === null) reasons.push('수정 뒤에는 게이트를 돌리지 못했습니다(초안에서는 돌았습니다)');
  return { rollback: reasons.length > 0, reasons };
}
