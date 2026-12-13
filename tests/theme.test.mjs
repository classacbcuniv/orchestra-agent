// 라이트/다크 모드: 설정 저장, 첫 화면에 미리 적어 보내기, 색 변수 점검.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.mjs';
import { mockGateway, tempDir } from './helpers.mjs';

const PUBLIC = fileURLToPath(new URL('../public', import.meta.url));
const css = readFileSync(path.join(PUBLIC, 'app.css'), 'utf8');
const block = (re) => Object.fromEntries([...css.match(re)[1].matchAll(/--([\w-]+):([^;}]+)/g)].map((m) => [m[1], m[2]]));
const LIGHT = block(/:root\{([^}]*)\}/);
const DARK = block(/:root\[data-theme="dark"\]\{([^}]*)\}/);

async function start(t) {
  const { base } = tempDir(t, 'app');
  const appRoot = path.join(base, '앱 폴더'); mkdirSync(appRoot, { recursive: true });
  writeFileSync(path.join(appRoot, 'pricing.json'), readFileSync(new URL('../pricing.json', import.meta.url)));
  const gateway = await mockGateway(t, () => ({ status: 200, json: { data: [] } }));
  const make = async () => {
    const app = createApp({ appRoot, dataDir: path.join(appRoot, 'data'), envFile: path.join(appRoot, '.env'), publicDir: PUBLIC, baseUrl: gateway.url, port: 0, pickFolder: async () => null, openUrl: () => true, openFolder: () => true });
    const url = `http://127.0.0.1:${await app.listen(0)}`;
    t.after(() => app.close());
    const post = async (body) => { const res = await fetch(`${url}/api/prefs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, data: await res.json() }; };
    const prefs = async () => (await (await fetch(`${url}/api/state`)).json()).prefs;
    const page = async () => (await fetch(`${url}/`)).text();
    return { post, prefs, page };
  };
  return { make, appRoot };
}

test('서버: 다크 모드는 저장되어 다시 켜도 이어지고, 첫 화면 문서에 미리 적혀 나간다', async (t) => {
  const { make, appRoot } = await start(t);
  const a = await make();
  assert.deepEqual(await a.prefs(), { liveGate: true, theme: 'light', onboarded: false }, '기본은 라이트, 라이브 게이트는 켜짐');
  assert.match(await a.page(), /<html lang="ko">/);
  assert.match(await a.page(), /name="color-scheme" content="only light"/);

  for (const bad of [{ theme: 'blue' }, { theme: true }, { theme: '' }, { theme: 'dark', liveGate: 'yes' }])
    assert.equal((await a.post(bad)).status, 400, JSON.stringify(bad));
  assert.deepEqual(await a.prefs(), { liveGate: true, theme: 'light', onboarded: false }, '잘못된 요청은 아무것도 바꾸지 않는다');

  const on = await a.post({ theme: 'dark' });
  assert.deepEqual(on.data.prefs, { liveGate: true, theme: 'dark', onboarded: false });
  assert.match(await a.page(), /<html lang="ko" data-theme="dark">/);
  assert.match(await a.page(), /name="color-scheme" content="only dark"/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(appRoot, 'data', 'prefs.json'), 'utf8')), { liveGate: true, theme: 'dark', onboarded: false });

  // 한쪽 설정만 보내면 다른 쪽은 그대로다
  assert.deepEqual((await a.post({ liveGate: false })).data.prefs, { liveGate: false, theme: 'dark', onboarded: false });

  const b = await make();
  assert.deepEqual(await b.prefs(), { liveGate: false, theme: 'dark', onboarded: false }, '다시 켠 앱이 이어받는다');
  assert.deepEqual((await b.post({ theme: 'light' })).data.prefs, { liveGate: false, theme: 'light', onboarded: false });
  assert.match(await b.page(), /<html lang="ko">/);
});

test('화면 색: 스타일은 변수만 쓰고, 라이트와 다크가 같은 변수를 빠짐없이 정한다', () => {
  const rest = css.replace(/:root\{[^}]*\}/, '').replace(/:root\[data-theme="dark"\]\{[^}]*\}/, '');
  assert.deepEqual(rest.match(/#[0-9A-Fa-f]{3,8}\b|rgba?\(\s*\d[^)]*\)/g) || [], [], '변수 밖에 직접 적은 색이 없어야 다크 모드에서 빠지는 곳이 없다');
  assert.deepEqual(Object.keys(DARK).sort(), Object.keys(LIGHT).sort());
  const used = new Set([...rest.matchAll(/var\(--([\w-]+)\)/g)].map((m) => m[1]));
  for (const name of used) if (!['level', 'tab-x', 'tab-y', 'main-w', 'i'].includes(name)) assert.ok(name in LIGHT, `정의되지 않은 변수 --${name}`);
  const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8') + readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  assert.deepEqual(html.match(/#[0-9A-Fa-f]{6}\b/g) || [], [], '화면 문서와 스크립트에도 직접 적은 색이 없다');
});

test('화면 색: 다크 모드의 글자는 바탕과 4.5:1 이상으로 구분된다', () => {
  const lum = (hex) => { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const fg of ['ink', 'ink-2', 'ink-3', 'ink-4', 'ink-5', 'accent', 'danger', 'warn', 'good', 'teal'])
    for (const bg of ['bg', 'surface', 'surface-2']) assert.ok(ratio(DARK[fg], DARK[bg]) >= 4.5, `--${fg} on --${bg}: ${ratio(DARK[fg], DARK[bg]).toFixed(2)}`);
  for (const [fg, bg] of [['on-accent', 'accent-solid'], ['on-accent', 'accent-solid-hover'], ['on-ink', 'ink'], ['on-ink', 'accent'], ['ink', 'accent-soft'], ['ink-2', 'accent-soft'], ['ink-5', 'accent-soft-2'], ['good', 'good-bg'], ['danger', 'danger-bg']])
    assert.ok(ratio(DARK[fg], DARK[bg]) >= 4.5, `--${fg} on --${bg}: ${ratio(DARK[fg], DARK[bg]).toFixed(2)}`);
});

test('둘러보기: 처음에는 안 본 것으로 시작하고, 끝내면 그 사실이 다음 실행에도 남는다', async (t) => {
  const { make } = await start(t);
  const a = await make();
  assert.equal((await a.prefs()).onboarded, false);
  assert.equal((await a.post({ onboarded: 'yes' })).status, 400);
  const done = await a.post({ onboarded: true });
  assert.equal(done.status, 200);
  assert.deepEqual(done.data.prefs, { liveGate: true, theme: 'light', onboarded: true });
  assert.equal((await (await make()).prefs()).onboarded, true, '다시 켜도 다시 띄우지 않는다');
});
