// 작업 폴더: 경로 정규화, 존재·쓰기 권한 검증, 마지막 폴더 기억, 파일 트리.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export class WorkspaceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code; // empty | not_absolute | drive_root | not_found | not_dir | not_writable | app_folder | busy
  }
}

/**
 * 사용자가 넣은 폴더 글을 Windows 절대 경로로 정규화한다.
 * 따옴표·앞뒤 공백·슬래시(/)·끝의 구분자·중복 구분자·'.'·'..' 를 정리한다. 한글과 공백은 그대로 둔다.
 */
export function normalizeFolderPath(input, { platform = process.platform } = {}) {
  let text = String(input ?? '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1).trim();
  if (!text) throw new WorkspaceError('empty', '작업 폴더 경로를 입력해 주세요.');
  if (text.includes('\0')) throw new WorkspaceError('not_absolute', '경로에 쓸 수 없는 글자가 있습니다.');
  if (platform === 'win32') {
    text = text.replace(/\//g, '\\');
    const drive = /^[A-Za-z]:\\/.test(text);
    const unc = /^\\\\[^\\]+\\[^\\]+/.test(text);
    if (!drive && !unc) throw new WorkspaceError('not_absolute', '드라이브 문자로 시작하는 전체 경로를 입력해 주세요. 예: C:\\작업\\내 프로젝트');
    let resolved = path.win32.resolve(text);
    if (drive) resolved = resolved[0].toUpperCase() + resolved.slice(1);
    if (/^[A-Za-z]:\\$/.test(resolved)) throw new WorkspaceError('drive_root', '드라이브 전체를 작업 폴더로 쓸 수 없습니다. 그 안의 폴더를 골라 주세요.');
    return resolved;
  }
  if (!text.startsWith('/')) throw new WorkspaceError('not_absolute', '전체 경로(절대 경로)를 입력해 주세요.');
  const resolved = path.posix.resolve(text);
  if (resolved === '/') throw new WorkspaceError('drive_root', '루트 전체를 작업 폴더로 쓸 수 없습니다.');
  return resolved;
}

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const within = (parent, child) => {
  const rel = path.relative(path.resolve(parent).toLowerCase(), path.resolve(child).toLowerCase());
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
};

/** 폴더가 있고, 폴더이고, 쓸 수 있는지 본다. 문제가 있으면 WorkspaceError. */
export function assertUsableFolder(folder, { appRoot } = {}) {
  let stat;
  try { stat = statSync(folder); } catch { throw new WorkspaceError('not_found', `폴더를 찾을 수 없습니다: ${folder}`); }
  if (!stat.isDirectory()) throw new WorkspaceError('not_dir', `폴더가 아니라 파일입니다: ${folder}`);
  if (appRoot && (within(folder, appRoot) || within(appRoot, folder))) {
    throw new WorkspaceError('app_folder', '이 앱이 설치된 폴더(또는 그 상위·하위 폴더)는 작업 폴더로 쓸 수 없습니다.');
  }
  // Windows에서는 access(W_OK)가 믿을 만하지 않아, 실제로 작은 파일을 써 보고 지운다.
  const probe = path.join(folder, `.orchestra-write-test-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
  } catch {
    throw new WorkspaceError('not_writable', `이 폴더에 쓸 권한이 없습니다: ${folder}`);
  }
  return folder;
}

/** 마지막 작업 폴더와 최근 폴더 목록을 data/config.json 에 둔다. */
export class WorkspaceStore {
  constructor({ configFile, appRoot }) {
    this.configFile = configFile;
    this.appRoot = appRoot;
    this.current = null;
    this.recent = [];
    this.notice = '';
    try {
      const saved = JSON.parse(readFileSync(configFile, 'utf8'));
      this.recent = Array.isArray(saved.recent) ? saved.recent.filter((p) => typeof p === 'string').slice(0, 8) : [];
      if (typeof saved.workspace === 'string' && saved.workspace) {
        try { this.current = assertUsableFolder(saved.workspace, { appRoot }); }
        catch (error) { this.notice = `지난번 작업 폴더를 열 수 없습니다. ${error.message}`; }
      }
    } catch { /* 처음 실행 */ }
  }

  #save() {
    mkdirSync(path.dirname(this.configFile), { recursive: true });
    const tmp = `${this.configFile}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ workspace: this.current, recent: this.recent }, null, 2), 'utf8');
    renameSync(tmp, this.configFile);
  }

  get() { return this.current; }

  /** 정규화·검증을 거쳐 작업 폴더를 바꾸고 저장한다. 바뀐 절대 경로를 돌려준다. */
  set(input) {
    const folder = assertUsableFolder(normalizeFolderPath(input), { appRoot: this.appRoot });
    this.current = folder;
    this.notice = '';
    this.recent = [folder, ...this.recent.filter((p) => !samePath(p, folder))].slice(0, 8);
    this.#save();
    return folder;
  }

  info() {
    return { path: this.current, name: this.current ? path.basename(this.current) : null, recent: this.recent.filter((p) => existsSync(p)), notice: this.notice };
  }
}

const TREE_SKIP = new Set(['.git', 'node_modules']);
const ORCHESTRA_SHOWN = new Set(['report.md', 'usage.json', 'review-board.jpg', 'gate-report.md']);

/** 작업 폴더의 파일 목록(상대 경로, 슬래시). .orchestra 는 최신 결과 파일만 보여 준다. */
export function listFiles(root, { limit = 3000 } = {}) {
  const out = [];
  let truncated = false;
  const walk = (dir, rel) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= limit) { truncated = true; return; }
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (TREE_SKIP.has(entry.name) && !rel) continue;
        if (entry.name === 'node_modules') continue;
        if (!rel && entry.name === '.orchestra') {
          for (const name of ORCHESTRA_SHOWN) if (existsSync(path.join(dir, entry.name, name))) out.push(`.orchestra/${name}`);
          continue;
        }
        walk(path.join(dir, entry.name), child);
      } else if (entry.isFile()) {
        if (/^\.orchestra-write-test-/.test(entry.name)) continue;
        out.push(child);
      }
    }
  };
  walk(root, '');
  return { files: out, truncated };
}

// 탐색기 모양의 폴더 선택 창(IFileOpenDialog + FOS_PICKFOLDERS). Windows 에 들어 있는 PowerShell 로 띄운다.
const PICK_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OrchestraFolderPick {
  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")] private class FileOpenDialog { }
  [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
    void SetOptions(uint options); void GetOptions(out uint options);
    void SetDefaultFolder(); void SetFolder(IShellItem folder); void GetFolder(); void GetCurrentSelection();
    void SetFileName(); void GetFileName();
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel(); void SetFileNameLabel();
    void GetResult(out IShellItem item);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(); void GetParent();
    void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
  public static string Show(IntPtr owner, string title, string start) {
    IFileDialog dialog = (IFileDialog)new FileOpenDialog();
    uint options; dialog.GetOptions(out options);
    dialog.SetOptions(options | 0x20 | 0x40); // 폴더만 고르기 | 실제 파일 시스템 경로만
    dialog.SetTitle(title);
    if (!String.IsNullOrEmpty(start)) {
      Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"); IShellItem folder;
      if (SHCreateItemFromParsingName(start, IntPtr.Zero, ref iid, out folder) == 0) dialog.SetFolder(folder);
    }
    SetForegroundWindow(owner);
    if (dialog.Show(owner) != 0) return "";
    IShellItem item; dialog.GetResult(out item);
    string path; item.GetDisplayName(0x80058000, out path);
    return path ?? "";
  }
}
'@
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); $owner.Activate()
try { [Console]::Out.Write([OrchestraFolderPick]::Show($owner.Handle, '작업 폴더를 골라 주세요', $env:ORCHESTRA_PICK_START)) } finally { $owner.Close() }
`;

/** 폴더를 이 PC의 파일 탐색기로 열고 그 창을 맨 앞으로 올린다. 열 폴더는 서버가 정한 작업 폴더뿐이다(화면에서 경로를 받지 않는다). */
const OPEN_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$target = $env:ORCHESTRA_OPEN_FOLDER
if (-not $target -or -not (Test-Path -LiteralPath $target -PathType Container)) { exit 1 }
Add-Type -Namespace Orch -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
'@
$shell = New-Object -ComObject Shell.Application
function Find-Window { foreach ($w in @($shell.Windows())) { try { if ($w.Document.Folder.Self.Path -eq $target) { return $w } } catch {} } return $null }
$win = Find-Window
if (-not $win) { $shell.Open($target); for ($i = 0; $i -lt 40 -and -not $win; $i++) { Start-Sleep -Milliseconds 100; $win = Find-Window } }
if (-not $win) { exit 0 }
$h = [IntPtr]$win.HWND
if ([Orch.Win]::IsIconic($h)) { [void][Orch.Win]::ShowWindow($h, 9) }
# 뒤에서 도는 프로그램은 창을 앞으로 올릴 권한이 없다. Alt 키를 한 번 눌렀다 떼면 Windows가 허락한다.
# 그래도 안 되는 PC가 있어, 지금 맨 앞 창의 입력에 잠깐 붙고, 창을 "항상 위"로 올렸다가 바로 풀어 맨 위에 보이게 한다.
$me = [Orch.Win]::GetCurrentThreadId(); $front = [Orch.Win]::GetWindowThreadProcessId([Orch.Win]::GetForegroundWindow(), [IntPtr]::Zero)
if ($front -and $front -ne $me) { [void][Orch.Win]::AttachThreadInput($me, $front, $true) }
[Orch.Win]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [Orch.Win]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
[void][Orch.Win]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x0043); [void][Orch.Win]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x0043)
[void][Orch.Win]::BringWindowToTop($h); [void][Orch.Win]::SetForegroundWindow($h)
if ($front -and $front -ne $me) { [void][Orch.Win]::AttachThreadInput($me, $front, $false) }
exit 0
`;
export function openFolderInExplorer(folder) {
  if (process.platform !== 'win32' || !folder || !existsSync(folder)) return false;
  try {
    const encoded = Buffer.from(OPEN_SCRIPT, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, ORCHESTRA_OPEN_FOLDER: path.resolve(folder) } });
    child.on('error', () => { try { spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' }).unref(); } catch { /* 탐색기도 못 띄움 */ } });
    child.unref();
    return true;
  } catch { return false; }
}

/** 주소를 기본 브라우저로 연다. 이 컴퓨터 안의 http 주소만 받는다. */
export function openInBrowser(url) {
  if (process.platform !== 'win32' || !/^http:\/\/127\.0\.0\.1:\d+\//.test(String(url))) return false;
  try { spawn('rundll32.exe', ['url.dll,FileProtocolHandler', String(url)], { detached: true, windowsHide: true, stdio: 'ignore' }).unref(); return true; }
  catch { return false; }
}

/** Windows 탐색기 모양의 폴더 선택 창을 띄운다. 고른 경로나 null. start 는 처음 보여 줄 폴더. */
export function pickFolderDialog({ timeoutMs = 300000, start = '' } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    let out = '';
    const encoded = Buffer.from(PICK_SCRIPT, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ORCHESTRA_PICK_START: start && existsSync(start) ? start : '' } });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 이미 끝남 */ } }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => { clearTimeout(timer); resolve(out.trim() || null); });
  });
}
