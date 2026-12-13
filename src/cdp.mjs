// Windows에 깔린 Chrome/Edge를 찾아 띄우고, DevTools 프로토콜(CDP)로 조종한다. 외부 패키지를 쓰지 않는다.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Chrome → Edge 순으로 설치 경로를 찾는다. CHROME_BIN 환경 변수나 explicit 가 있으면 그것부터 본다. */
export function findBrowser({ env = process.env, exists = existsSync, explicit } = {}) {
  const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA, env.ProgramW6432].filter(Boolean);
  const candidates = [explicit, env.CHROME_BIN];
  for (const root of roots) candidates.push(path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  for (const root of roots) candidates.push(path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate.toLowerCase())) continue;
    seen.add(candidate.toLowerCase());
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** 앱 창(주소창 없는 창)으로 주소를 연다. 브라우저가 없으면 false. */
export function openAppWindow(url, { bin = findBrowser(), profileDir, width = 1440, height = 940 } = {}) {
  if (!bin) return false;
  const args = [`--app=${url}`, '--new-window'];
  // 전용 프로필: 사용자가 깔아 둔 확장(다크 모드, 번역 등)이 화면을 바꾸지 못한다
  if (profileDir) args.push(`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', `--window-size=${width},${height}`);
  const child = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
  return true;
}

class Page {
  constructor(browser, targetId, sessionId, contextId) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.contextId = contextId;
    this.errors = []; // 예외와 console.error
    this.failed = []; // 실패한 요청
    this.onLoad = null;
    this.off = browser.on((msg) => {
      if (msg.sessionId !== sessionId) return;
      const p = msg.params || {};
      if (msg.method === 'Page.loadEventFired') { this.onLoad?.(); this.onLoad = null; }
      else if (msg.method === 'Runtime.exceptionThrown') this.errors.push('예외: ' + (p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || '').split('\n').slice(0, 2).join(' ').slice(0, 220));
      else if (msg.method === 'Runtime.consoleAPICalled' && p.type === 'error') this.errors.push(('console.error: ' + (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ')).slice(0, 220));
      else if (msg.method === 'Log.entryAdded' && p.entry?.level === 'error' && !/\/favicon\.ico$/.test(p.entry.url || '')) this.errors.push(('로그 오류: ' + p.entry.text + (p.entry.url ? ' ' + p.entry.url.slice(-80) : '')).slice(0, 220));
      else if (msg.method === 'Network.responseReceived' && p.response?.status >= 400 && !/\/favicon\.ico$/.test(p.response.url || '')) this.failed.push(`${p.response.status} ${p.response.url}`.slice(0, 200));
      else if (msg.method === 'Network.loadingFailed' && !p.canceled && p.errorText !== 'net::ERR_ABORTED') this.failed.push(`실패 ${p.errorText || ''} (${p.type || ''})`.slice(0, 200));
    });
  }

  send(method, params = {}) { return this.browser.send(method, params, this.sessionId); }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  async navigate(url, { waitMs = 600, timeoutMs = 15000 } = {}) {
    const loaded = new Promise((resolve) => { this.onLoad = resolve; });
    await this.send('Page.navigate', { url });
    await Promise.race([loaded, sleep(timeoutMs)]);
    if (waitMs) await sleep(waitMs);
  }

  setViewport(width, height = 900) {
    return this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  }

  async click(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async press(key, code = key, vk = 0) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }

  async close() {
    this.off();
    try { await this.browser.send('Target.closeTarget', { targetId: this.targetId }); } catch { /* 이미 닫힘 */ }
    if (this.contextId) { try { await this.browser.send('Target.disposeBrowserContext', { browserContextId: this.contextId }); } catch { /* 이미 정리됨 */ } }
  }
}

/** 게이트 브라우저의 실행 인자. headed 면 보이는 창으로 띄운다(라이브 게이트). 측정이 같도록 나머지 인자는 그대로 둔다. */
export function browserArgs({ profileDir, headed = false, width = 1440, height = 900 } = {}) {
  const common = ['--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--mute-audio', '--disable-extensions', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'];
  // 보이는 창: 창 테두리 · 탭 줄 · 주소창만큼 넉넉히 잡고(뒤에 안쪽 크기에 맞춰 다시 맞춘다), 새 프로필이 띄우는 안내 창들을 끈다
  return headed
    ? [...common, `--window-size=${width + 16},${height + 96}`, '--window-position=40,20', '--disable-sync', '--disable-default-apps', '--disable-search-engine-choice-screen', '--disable-features=Translate', 'about:blank']
    : ['--headless=new', ...common, '--disable-gpu', 'about:blank'];
}

/**
 * 보이는 점검 창을 맨 앞으로 올리는 PowerShell 스크립트.
 * 뒤에서 도는 프로그램이 띄운 창은 Windows 가 앞으로 내보내지 않아, 앱 창 뒤에 깔린다. 그래서
 *   1) 기준 창(앱 창. 없으면 지금 맨 앞 창)이 있는 모니터로 점검 창을 옮기고,
 *   2) "항상 위"로 올렸다가 바로 풀어 맨 위에 보이게 한 뒤, 3) 초점도 넘겨 본다(안 넘어와도 창은 맨 위에 보인다).
 * 결과를 JSON 한 줄로 적는다: { ok, moved(모니터를 옮겼는가), above(기준 창보다 위인가), front(맨 앞 창이 되었는가) }
 */
const FRONT_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$target = [int]$env:ORCHESTRA_FRONT_PID; $anchorPid = [int]$env:ORCHESTRA_ANCHOR_PID
if (-not $target) { '{"ok":false}'; exit 0 }
Add-Type -Namespace Orch -Name Front -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
[DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr m, ref MI info);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
[StructLayout(LayoutKind.Sequential)] public struct MI { public int Size; public RECT Monitor; public RECT Work; public uint Flags; }
'@
$h = [IntPtr]::Zero
for ($i = 0; $i -lt 50 -and $h -eq [IntPtr]::Zero; $i++) {
  $p = Get-Process -Id $target; if (-not $p) { break }
  $p.Refresh(); $h = $p.MainWindowHandle
  if ($h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 100 }
}
if ($h -eq [IntPtr]::Zero) { '{"ok":false}'; exit 0 }
$anchor = [IntPtr]::Zero
if ($anchorPid) { $a = Get-Process -Id $anchorPid; if ($a) { $anchor = $a.MainWindowHandle } }
if ($anchor -eq [IntPtr]::Zero) { $anchor = [Orch.Front]::GetForegroundWindow() }
if ($anchor -eq $h) { $anchor = [IntPtr]::Zero }
if ([Orch.Front]::IsIconic($h)) { [void][Orch.Front]::ShowWindow($h, 9) }
$moved = $false; $x = 0; $y = 0
if ($anchor -ne [IntPtr]::Zero) {
  $want = [Orch.Front]::MonitorFromWindow($anchor, 2); $have = [Orch.Front]::MonitorFromWindow($h, 2)
  if ($want -ne [IntPtr]::Zero -and $want -ne $have) {
    $info = New-Object Orch.Front+MI; $info.Size = [Runtime.InteropServices.Marshal]::SizeOf($info)
    if ([Orch.Front]::GetMonitorInfo($want, [ref]$info)) { $x = $info.Work.L + 40; $y = $info.Work.T + 20; $moved = $true }
  }
}
$me = [Orch.Front]::GetCurrentThreadId(); $front = [Orch.Front]::GetWindowThreadProcessId([Orch.Front]::GetForegroundWindow(), [IntPtr]::Zero)
if ($front -and $front -ne $me) { [void][Orch.Front]::AttachThreadInput($me, $front, $true) }
$flags = 0x0001 -bor 0x0040; if (-not $moved) { $flags = $flags -bor 0x0002 }   # NOSIZE | SHOWWINDOW (| NOMOVE)
[void][Orch.Front]::SetWindowPos($h, [IntPtr](-1), $x, $y, 0, 0, $flags)
[void][Orch.Front]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0040)
[void][Orch.Front]::BringWindowToTop($h)
[void][Orch.Front]::SetForegroundWindow($h)
if ($front -and $front -ne $me) { [void][Orch.Front]::AttachThreadInput($me, $front, $false) }
Start-Sleep -Milliseconds 120
$above = $true
if ($anchor -ne [IntPtr]::Zero) { $above = $false; $w = $h; for ($i = 0; $i -lt 4000 -and $w -ne [IntPtr]::Zero; $i++) { $w = [Orch.Front]::GetWindow($w, 2); if ($w -eq $anchor) { $above = $true; break } } }
$isFront = [Orch.Front]::GetForegroundWindow() -eq $h
'{"ok":true,"moved":' + $moved.ToString().ToLower() + ',"above":' + $above.ToString().ToLower() + ',"front":' + $isFront.ToString().ToLower() + '}'
`;

/** pid 의 창을 맨 앞으로 올린다(Windows 만). anchorPid 가 있으면 그 프로그램의 창이 있는 모니터로 옮긴다. 실패해도 던지지 않는다. */
export function raiseWindow({ pid, anchorPid = 0, timeoutMs = 12000 } = {}) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve({ ok: false });
  return new Promise((resolve) => {
    let out = ''; let done = false;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(FRONT_SCRIPT, 'utf16le').toString('base64')],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ORCHESTRA_FRONT_PID: String(pid), ORCHESTRA_ANCHOR_PID: String(Number(anchorPid) || 0) } });
    } catch { resolve({ ok: false }); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 이미 끝남 */ } finish({ ok: false }); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', () => finish({ ok: false }));
    child.on('close', () => { try { finish(JSON.parse(out.trim().split(/\r?\n/).pop())); } catch { finish({ ok: false }); } });
  });
}

/** 브라우저를 띄운다. 기본은 보이지 않는(headless) 창이고, headed 면 보이는 창이다. 못 띄우면 던진다. */
export async function launchBrowser({ bin = findBrowser(), startTimeoutMs = 15000, headed = false } = {}) {
  if (!bin) throw new Error('Chrome이나 Edge를 찾지 못했습니다. 설치하거나 .env의 CHROME_BIN에 실행 파일 경로를 적어 주세요.');
  const profileDir = mkdtempSync(path.join(tmpdir(), 'orchestra-gate-'));
  const child = spawn(bin, browserArgs({ profileDir, headed }), { stdio: 'ignore', windowsHide: !headed });
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.on('error', () => { exited = true; });

  const cleanup = () => {
    try { child.kill(); } catch { /* 이미 끝남 */ }
    setTimeout(() => { try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 잠긴 파일은 임시 폴더에 남긴다 */ } }, 400).unref?.();
  };

  let port = 0;
  const deadline = Date.now() + startTimeoutMs;
  while (!port && Date.now() < deadline && !exited) {
    await sleep(100);
    try { port = Number(readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { /* 아직 안 켜짐 */ }
  }
  if (!port) { cleanup(); throw new Error('브라우저가 제때 켜지지 않았습니다.'); }

  let version, ws;
  try {
    version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', () => reject(new Error('브라우저에 연결하지 못했습니다.')), { once: true }); });
  } catch (error) { cleanup(); throw error; }

  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { const done = pending.get(msg.id); pending.delete(msg.id); done(msg); return; }
    if (msg.method) for (const fn of listeners) { try { fn(msg); } catch { /* 듣는 쪽 오류 무시 */ } }
  });
  let lost = false;
  ws.addEventListener('close', () => { lost = true; for (const done of pending.values()) done({ error: { message: '브라우저 연결이 끊겼습니다' } }); pending.clear(); });

  let fitted = false; // 보이는 창의 크기를 한 번 맞췄는가
  const browser = {
    bin,
    version: version.Browser,
    headed,
    /** 창이 닫혔거나 브라우저가 죽어 더는 쓸 수 없다(보이는 창은 사용자가 닫을 수 있다). */
    get closed() { return lost || exited; },
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) { reject(new Error(`${method}: 브라우저 연결이 끊겼습니다`)); return; }
        const id = ++seq;
        pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
    },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** 새 탭. isolated 면 저장소(localStorage 등)가 따로인 컨텍스트에 만든다. */
    async newPage({ width = 1440, height = 900, isolated = false, hook = '' } = {}) {
      let contextId = null;
      // 보이는 창에서는 따로 떼어 낸 컨텍스트가 새 창으로 뜨므로 쓰지 않는다(화면을 하나씩 차례로 보고, 열 때마다 저장소를 비운다)
      if (isolated && !headed) contextId = (await browser.send('Target.createBrowserContext', {})).browserContextId;
      const { targetId } = await browser.send('Target.createTarget', contextId ? { url: 'about:blank', browserContextId: contextId } : { url: 'about:blank' });
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      const page = new Page(browser, targetId, sessionId, contextId);
      for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await page.send(`${domain}.enable`);
      if (headed) {
        // 창이 맨 앞이 아니어도 초점이 있는 것처럼 동작하게 하고(초점 표시 점검), 안쪽 크기가 점검 크기와 같아지게 창을 한 번 맞춘다
        await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        if (!fitted) {
          fitted = true;
          try {
            const m = await page.evaluate('({ dw: outerWidth - innerWidth, dh: outerHeight - innerHeight, aw: screen.availWidth, ah: screen.availHeight, al: screen.availLeft || 0, at: screen.availTop || 0 })');
            const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId });
            const w = Math.min(width + Math.max(0, m.dw), m.aw); const h = Math.min(height + Math.max(0, m.dh), m.ah);
            await browser.send('Browser.setWindowBounds', { windowId, bounds: { left: m.al + Math.max(0, Math.round((m.aw - w) / 2)), top: m.at, width: w, height: h, windowState: 'normal' } }); // 창이 지금 있는 모니터 안에서 가운데 위에 둔다
          } catch { /* 창 크기를 못 맞춰도 점검은 그대로 한다 */ }
        }
      }
      await page.setViewport(width, height);
      if (hook) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: hook });
      return page;
    },
    /** 보이는 창을 맨 앞으로 올린다. anchorPid 의 창(없으면 지금 맨 앞 창)이 있는 모니터로 옮긴다. */
    front({ anchorPid = 0 } = {}) { return headed ? raiseWindow({ pid: child.pid, anchorPid }) : Promise.resolve({ ok: false }); },
    async close() {
      try { await Promise.race([browser.send('Browser.close'), sleep(1500)]); } catch { /* 이미 끝남 */ }
      try { ws.close(); } catch { /* 이미 닫힘 */ }
      cleanup();
    },
  };
  return browser;
}
