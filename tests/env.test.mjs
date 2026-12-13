// API 키 검증·마스킹과 .env 읽기·쓰기
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRedactor, maskKey, parseEnv, readEnvFile, validateKeyFormat, writeEnvValue } from '../src/env.mjs';
import { TEST_KEY, tempDir } from './helpers.mjs';

test('maskKey: 원문 대신 sk-...끝 네 글자만 남긴다', () => {
  assert.equal(maskKey(TEST_KEY), 'sk-...WXYZ');
  assert.equal(maskKey('abcdefghijklmnop1234'), '...1234');
  assert.equal(maskKey('short'), '****');
  assert.equal(maskKey(''), '');
  assert.ok(!maskKey(TEST_KEY).includes('0123456789'));
});

test('validateKeyFormat: 없음·공백·예시 값·짧은 값·한글을 거른다', () => {
  assert.equal(validateKeyFormat('').code, 'missing');
  assert.equal(validateKeyFormat('   ').code, 'missing');
  assert.equal(validateKeyFormat(undefined).code, 'missing');
  assert.equal(validateKeyFormat('sk-abc def0123456789xyz').code, 'invalid_format');
  assert.equal(validateKeyFormat('YOUR_API_KEY_GOES_HERE').code, 'invalid_format');
  assert.equal(validateKeyFormat('sk-short').code, 'invalid_format');
  assert.equal(validateKeyFormat('sk-한글이들어간키0123456789').code, 'invalid_format');
  assert.equal(validateKeyFormat(TEST_KEY).ok, true);
  for (const bad of ['', 'sk-short', 'a b']) assert.match(validateKeyFormat(bad).message, /[가-힣]/, '안내 문구는 한국어');
});

test('parseEnv: 주석·따옴표·export·BOM을 읽는다', () => {
  const env = parseEnv('﻿# 주석\nFACTCHAT_API_KEY="sk-abc"\nexport A=1\nB = two words # 꼬리 주석\nC=\'x#y\'\n\n잘못된 줄\n');
  assert.deepEqual(env, { FACTCHAT_API_KEY: 'sk-abc', A: '1', B: 'two words', C: 'x#y' });
});

test('writeEnvValue: 다른 줄은 두고 키만 바꾸거나 덧붙인다 (한글·공백 경로)', (t) => {
  const { dir } = tempDir(t, '설정 폴더 한글');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.env');
  writeEnvValue(file, 'FACTCHAT_API_KEY', TEST_KEY);
  assert.equal(readEnvFile(file).FACTCHAT_API_KEY, TEST_KEY);

  writeFileSync(file, '# 내 설정\nFACTCHAT_DEV_MODEL=gemini-4-hydrogen\nFACTCHAT_API_KEY=old-key-0000000000000\nFACTCHAT_API_KEY=dup\n', 'utf8');
  writeEnvValue(file, 'FACTCHAT_API_KEY', TEST_KEY);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.startsWith('# 내 설정\n'));
  assert.equal(text.match(/FACTCHAT_API_KEY=/g).length, 1, '같은 이름은 한 줄만 남는다');
  assert.deepEqual(readEnvFile(file), { FACTCHAT_DEV_MODEL: 'gemini-4-hydrogen', FACTCHAT_API_KEY: TEST_KEY });
  assert.throws(() => writeEnvValue(file, 'FACTCHAT_API_KEY', 'a\nINJECT=1'), /줄바꿈/);
});

test('createRedactor: 글에 섞인 키 원문과 Bearer 값을 가린다', () => {
  const redact = createRedactor(() => TEST_KEY);
  const out = redact(`Authorization: Bearer ${TEST_KEY} 실패, key=${TEST_KEY}`);
  assert.ok(!out.includes(TEST_KEY));
  assert.ok(!out.includes('0123456789abcdef'));
  assert.match(out, /sk-\.\.\.WXYZ|\*\*\*\*/);
  assert.equal(createRedactor(() => '')('Bearer abcdefghijklmnop'), 'Bearer ****');
});
