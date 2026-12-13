// 배포 ZIP 을 만든다:  npm run release   (= node scripts/build-release.mjs)
//
//   dist/OrchestraAgent-v<버전>-win-x64.zip
//     OrchestraAgent.exe      프로그램 창 (.NET 런타임 포함, 단일 파일)
//     runtime/node.exe        이 PC 의 node.exe 를 그대로 묶는다 → 받는 쪽에 Node.js 가 없어도 된다
//     server.mjs, src/, public/, skills/, pricing.json, AGENTS.md, .env.example, README.md, LICENSE …
//     (start.bat 은 소스에서 실행할 때 쓰는 것이라 넣지 않는다. 배포본은 OrchestraAgent.exe 하나로 연다)
//
// 필요한 것: Windows, .NET 10 SDK(dotnet), Node.js 22 이상. dist/ 는 .gitignore 에 들어 있다.
// 선택 인자: --node <node.exe 경로>  묶을 node.exe 를 직접 지정
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// --out <폴더>: dist/ 대신 다른 폴더에 만든다(dist/ 안의 프로그램이 켜져 있어 비울 수 없을 때 쓴다)
const outArg = process.argv.indexOf('--out');
const DIST = outArg >= 0 && process.argv[outArg + 1] ? path.resolve(process.argv[outArg + 1]) : path.join(ROOT, 'dist');
const PROJECT = path.join(ROOT, 'windows', 'OrchestraAgent', 'OrchestraAgent.csproj');
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const NAME = `OrchestraAgent-v${pkg.version}-win-x64`;
const STAGE = path.join(DIST, NAME);
const ZIP = path.join(DIST, `${NAME}.zip`);

const args = process.argv.slice(2);
const nodeArg = args.indexOf('--node');
const nodeExe = path.resolve(nodeArg >= 0 ? args[nodeArg + 1] : process.execPath);

const step = (text) => console.log(`\n▸ ${text}`);
const fail = (text) => { console.error(`\n✖ ${text}`); process.exit(1); };
function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: ROOT, stdio: 'inherit', windowsHide: true, ...options });
  if (result.error) fail(`${command} 을(를) 실행하지 못했습니다: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} 이(가) 실패했습니다 (종료 코드 ${result.status}).`);
  return result;
}
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

if (process.platform !== 'win32') fail('Windows 에서 실행해 주세요.');
if (!existsSync(nodeExe) || path.basename(nodeExe).toLowerCase() !== 'node.exe') fail(`묶을 node.exe 를 찾지 못했습니다: ${nodeExe}`);
const nodeVersion = spawnSync(nodeExe, ['--version'], { encoding: 'utf8' }).stdout?.trim() || '';
if (Number(nodeVersion.replace(/^v/, '').split('.')[0]) < 22) fail(`묶을 Node.js 가 22 보다 낮습니다: ${nodeVersion || '알 수 없음'}`);
if (spawnSync('dotnet', ['--version'], { encoding: 'utf8', windowsHide: true }).status !== 0) fail('.NET SDK(dotnet)를 찾지 못했습니다. https://dotnet.microsoft.com/download 에서 .NET 10 SDK 를 설치해 주세요.');

step(`${DIST} 를 비웁니다`);
rmSync(DIST, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
mkdirSync(STAGE, { recursive: true });

step('OrchestraAgent.exe 를 빌드합니다 (self-contained, 단일 파일)');
const publishDir = path.join(DIST, 'publish');
run('dotnet', ['publish', PROJECT, '-c', 'Release', '-o', publishDir, '-nologo', '-v', 'minimal']);
const builtExe = path.join(publishDir, 'OrchestraAgent.exe');
if (!existsSync(builtExe)) fail('빌드 결과에 OrchestraAgent.exe 가 없습니다.');

step('배포 폴더를 채웁니다');
cpSync(builtExe, path.join(STAGE, 'OrchestraAgent.exe'));
for (const file of ['server.mjs', 'package.json', 'pricing.json', 'AGENTS.md', 'README.md', 'LICENSE', '.env.example']) cpSync(path.join(ROOT, file), path.join(STAGE, file));
for (const dir of ['src', 'public', 'skills']) cpSync(path.join(ROOT, dir), path.join(STAGE, dir), { recursive: true });

step(`Node.js ${nodeVersion} 를 runtime/node.exe 로 묶습니다`);
mkdirSync(path.join(STAGE, 'runtime'), { recursive: true });
cpSync(nodeExe, path.join(STAGE, 'runtime', 'node.exe'));
// Node.js 는 MIT 라이선스다. 재배포할 때는 라이선스 글을 함께 넣어야 하므로 같은 버전의 원문을 받아 둔다.
const licenseUrl = `https://raw.githubusercontent.com/nodejs/node/${nodeVersion}/LICENSE`;
let nodeLicense = '';
try {
  const response = await fetch(licenseUrl, { signal: AbortSignal.timeout(20000) });
  if (response.ok) nodeLicense = await response.text();
} catch { /* 아래에서 안내 */ }
if (nodeLicense) writeFileSync(path.join(STAGE, 'runtime', 'NODE-LICENSE.txt'), nodeLicense);
else console.warn(`  ! Node.js 라이선스 원문을 받지 못했습니다. 공개 배포 전에 ${licenseUrl} 을 runtime/NODE-LICENSE.txt 로 넣어 주세요.`);
writeFileSync(path.join(STAGE, 'THIRD-PARTY-NOTICES.txt'), [
  'Orchestra Agent 배포 ZIP 에 함께 들어 있는 다른 소프트웨어',
  '',
  `1. Node.js ${nodeVersion} (runtime/node.exe)`,
  '   https://nodejs.org · MIT License 와 포함된 구성 요소들의 라이선스',
  nodeLicense ? '   전문: runtime/NODE-LICENSE.txt' : `   전문: ${licenseUrl}`,
  '',
  '2. .NET Runtime, Windows Forms (OrchestraAgent.exe 안에 포함)',
  '   https://github.com/dotnet/runtime · https://github.com/dotnet/winforms · MIT License, Copyright (c) .NET Foundation and Contributors',
  '',
  '3. Microsoft Edge WebView2 SDK (OrchestraAgent.exe 안에 포함)',
  '   https://www.nuget.org/packages/Microsoft.Web.WebView2 · Copyright (C) Microsoft Corporation. 패키지의 LICENSE.txt 조건에 따라 재배포',
  '',
  '4. anthropics/skills 의 frontend-design 스킬 (skills/frontend-design/SKILL.md 는 이것을 한국어로 줄이고 고쳐 쓴 것)',
  '   https://github.com/anthropics/skills · Apache License 2.0 · 전문: skills/frontend-design/LICENSE-frontend-design.txt',
  '',
  '5. anthropics/claude-plugins-official 의 code-reviewer(feature-dev), silent-failure-hunter(pr-review-toolkit) 에이전트 글 (skills/code-review/SKILL.md 는 이 둘을 한국어로 줄이고 고쳐 쓴 것)',
  '   https://github.com/anthropics/claude-plugins-official · Apache License 2.0 · 전문: skills/code-review/LICENSE-claude-plugins-official.txt',
  '',
  '화면 글꼴(Courier Prime, Nanum Gothic Coding)은 묶지 않고 실행 중에 Google Fonts 에서 불러옵니다(SIL Open Font License).',
  '',
].join('\r\n'));

step('묶은 프로그램이 runtime/node.exe 를 찾는지 확인합니다');
const report = path.join(DIST, 'diagnose.txt');
const check = spawnSync(path.join(STAGE, 'OrchestraAgent.exe'), ['--diagnose', report], { windowsHide: true });
const lines = existsSync(report) ? readFileSync(report, 'utf8').trim().split(/\r?\n/) : [];
for (const line of lines) console.log(`  ${line}`);
if (check.status !== 0 || !lines.includes('node.bundled=true')) fail(`확인에 실패했습니다 (종료 코드 ${check.status}).`);
rmSync(report, { force: true });

step('ZIP 으로 묶습니다');
// Windows 에 들어 있는 tar(bsdtar)는 -a 로 확장자를 보고 zip 을 만든다. Git 의 GNU tar 와 헷갈리지 않게 전체 경로로 부른다.
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
if (existsSync(tar)) run(tar, ['-a', '-cf', ZIP, '-C', DIST, NAME]);
else run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -LiteralPath '${STAGE.replace(/'/g, "''")}' -DestinationPath '${ZIP.replace(/'/g, "''")}' -Force`]);
rmSync(publishDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

const sha256 = createHash('sha256').update(readFileSync(ZIP)).digest('hex');
writeFileSync(`${ZIP}.sha256`, `${sha256}  ${path.basename(ZIP)}\n`);
console.log(`
✔ 배포 ZIP 을 만들었습니다
  ${ZIP}
  크기   ${mb(statSync(ZIP).size)}  (OrchestraAgent.exe ${mb(statSync(path.join(STAGE, 'OrchestraAgent.exe')).size)}, node.exe ${mb(statSync(nodeExe).size)})
  SHA256 ${sha256}
  풀어 본 내용: ${STAGE}

GitHub Release 에 올리기:
  gh release create v${pkg.version} "dist/${NAME}.zip" --title "Orchestra Agent v${pkg.version}" --notes "압축을 풀고 OrchestraAgent.exe 를 실행하세요."
`);
