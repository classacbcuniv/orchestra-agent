// .env 읽기·쓰기와 API 키 검증·마스킹.
// 키 원문은 이 모듈과 FactChatProvider 안에서만 다루고, 밖으로는 마스킹한 값만 내보낸다.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const KEY_NAME = 'FACTCHAT_API_KEY';

/** .env 글을 { 이름: 값 } 으로 읽는다. 주석과 빈 줄은 건너뛴다. */
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text ?? '').replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));
    value = quoted ? value.slice(1, -1) : value.replace(/\s+#.*$/, '').trim();
    out[m[1]] = value;
  }
  return out;
}

export function readEnvFile(file) {
  try { return parseEnv(readFileSync(file, 'utf8')); } catch { return {}; }
}

/** .env의 한 줄만 바꾸거나 덧붙인다. 다른 줄과 주석은 그대로 둔다. */
export function writeEnvValue(file, name, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('잘못된 환경 변수 이름입니다.');
  const text = String(value ?? '');
  if (/[\r\n]/.test(text)) throw new Error('값에 줄바꿈을 넣을 수 없습니다.');
  const lines = existsSync(file) ? readFileSync(file, 'utf8').replace(/^﻿/, '').split(/\r?\n/) : [];
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  let done = false;
  const next = lines.map((line) => {
    if (!pattern.test(line)) return line;
    if (done) return null; // 같은 이름이 두 번 있으면 하나만 남긴다
    done = true;
    return `${name}=${text}`;
  }).filter((line) => line !== null);
  if (!done) {
    while (next.length && next[next.length - 1].trim() === '') next.pop();
    next.push(`${name}=${text}`);
  }
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, next.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

/** 키 원문 대신 보여 줄 값. 예: sk-...abcd */
export function maskKey(key) {
  const text = String(key ?? '').trim();
  if (!text) return '';
  if (text.length < 12) return '****';
  return `${text.startsWith('sk-') ? 'sk-' : ''}...${text.slice(-4)}`;
}

const PLACEHOLDERS = [/your[_-]?api[_-]?key/i, /^sk-\.{3}/, /^x{4,}$/i, /여기에/, /입력/, /^<.*>$/, /^changeme$/i];

/** 서버에 묻기 전에 하는 형식 검사. { ok, code, message } */
export function validateKeyFormat(key) {
  const text = String(key ?? '');
  if (!text.trim()) return { ok: false, code: 'missing', message: '발급받은 팩트챗 API 키를 입력해 주세요.' };
  if (text !== text.trim() || /\s/.test(text)) return { ok: false, code: 'invalid_format', message: 'API 키에 공백이나 줄바꿈이 들어 있습니다. 키만 다시 붙여 넣어 주세요.' };
  if (PLACEHOLDERS.some((re) => re.test(text))) return { ok: false, code: 'invalid_format', message: '예시 값이 그대로 들어 있습니다. 발급받은 실제 API 키를 입력해 주세요.' };
  if (!/^[\x21-\x7E]+$/.test(text)) return { ok: false, code: 'invalid_format', message: 'API 키에 쓸 수 없는 글자가 들어 있습니다. 영문·숫자·기호만 있어야 합니다.' };
  if (text.length < 16) return { ok: false, code: 'invalid_format', message: 'API 키가 너무 짧습니다. 전체를 복사했는지 확인해 주세요.' };
  return { ok: true, code: 'ok', message: '' };
}

/** 글 안에 섞여 들어온 키 원문을 가린다. 로그·오류 문구·기록 파일에 쓰기 전에 거친다. */
export function createRedactor(getKey) {
  return (value) => {
    let text = typeof value === 'string' ? value : String(value ?? '');
    const key = String(getKey?.() ?? '');
    if (key.length >= 6) text = text.split(key).join(maskKey(key) || '****');
    return text
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1****')
      .replace(/(x-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, '$1****');
  };
}
