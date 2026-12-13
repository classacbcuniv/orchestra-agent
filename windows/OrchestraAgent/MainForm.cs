using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace OrchestraAgent;

internal sealed class MainForm : Form
{
    private const string NodeDownloadUrl = "https://nodejs.org/ko/download";
    private const string WebViewDownloadUrl = "https://developer.microsoft.com/ko-kr/microsoft-edge/webview2/";

    private readonly string[] serverArgs;
    private readonly WebView2 web = new() { Dock = DockStyle.Fill, Visible = false, DefaultBackgroundColor = Color.FromArgb(0xF5, 0xF6, 0xF8) };
    private readonly Label status = new()
    {
        Dock = DockStyle.Fill,
        TextAlign = ContentAlignment.MiddleCenter,
        Text = "Orchestra Agent 를 켜는 중…",
        Font = new Font("Malgun Gothic", 11f),
        ForeColor = Color.FromArgb(0x5B, 0x66, 0x76),
    };
    private readonly TitleBar titleBar = new() { Title = Program.AppName };
    private readonly bool selfTest;
    private NodeServer? server;
    private Uri? appUrl;
    private bool restarting;

    /// <param name="selfTest">창만 띄우고 서버는 켜지 않는다(--window-selftest).</param>
    public MainForm(string[] args, bool selfTest = false)
    {
        this.selfTest = selfTest;
        serverArgs = PassThrough(args);
        Text = Program.AppName;
        ApplyTheme(args.Contains("--dark") || SavedThemeIsDark());
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(960, 640);
        var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 940);
        ClientSize = new Size(Math.Min(1440, area.Width - 80), Math.Min(940, area.Height - 80));
        // 지난번에 쓰던 창 자리와 크기가 있으면 그대로 연다(자리는 창이 만들어진 뒤 OnLoad 에서 잡는다)
        if (!selfTest && TryReadPlace(PlaceFile, out var place, out var wasMaximized) && OnScreen(place)) { StartPosition = FormStartPosition.Manual; savedPlace = place; savedMaximized = wasMaximized; }
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch (Exception) { /* 기본 아이콘 */ }
        titleBar.AppIcon = Icon;
        Controls.Add(web);
        Controls.Add(status);
        Controls.Add(titleBar); // 맨 뒤에 넣은 것이 먼저 자리를 잡는다: 제목 표시줄이 맨 위, 나머지가 그 아래를 채운다
    }

    // ── 직접 그리는 제목 표시줄 ──
    // Windows 가 그리던 위쪽 띠를 없앤다(WM_NCCALCSIZE 에서 위쪽을 내주지 않는다). 창 종류는 그대로라서
    // 가장자리로 크기 바꾸기, 그림자, 최소화·최대화 움직임, 화면 가장자리에 붙이기는 그대로 된다.
    private const int WM_NCCALCSIZE = 0x0083, WM_NCHITTEST = 0x0084, WM_NCACTIVATE = 0x0086;
    private const int HTCLIENT = 1, HTCAPTION = 2, HTTOP = 12, HTTOPLEFT = 13, HTTOPRIGHT = 14;

    internal TitleBar Bar => titleBar;
    private int Dip(int logical) => Math.Max(1, (int)Math.Round(logical * DeviceDpi / 96.0));

    private bool IsMaximizedNow()
    {
        var placement = new WINDOWPLACEMENT { length = Marshal.SizeOf<WINDOWPLACEMENT>() };
        return IsHandleCreated && GetWindowPlacement(Handle, ref placement) && placement.showCmd == 3 /* SW_SHOWMAXIMIZED */;
    }

    protected override void WndProc(ref Message m)
    {
        switch (m.Msg)
        {
            case WM_NCCALCSIZE when m.WParam != IntPtr.Zero:
            {
                var top = Marshal.ReadInt32(m.LParam, 4); // 새 창 사각형의 top
                base.WndProc(ref m);                        // 왼쪽·오른쪽·아래 테두리는 Windows 가 잡은 대로 둔다
                // 최대화하면 창이 화면보다 테두리 두께만큼 크게 놓이므로, 그만큼 내려야 위가 잘리지 않는다
                if (IsMaximizedNow()) top += GetSystemMetricsForDpi(33 /* SM_CYSIZEFRAME */, (uint)DeviceDpi) + GetSystemMetricsForDpi(92 /* SM_CXPADDEDBORDER */, (uint)DeviceDpi);
                Marshal.WriteInt32(m.LParam, 4, top);
                m.Result = IntPtr.Zero;
                return;
            }
            case WM_NCACTIVATE:
                m.LParam = new IntPtr(-1); // 창이 켜지고 꺼질 때 Windows 가 옛 모양의 제목 띠를 덧그리지 않게 한다
                break;
            case WM_NCHITTEST:
            {
                base.WndProc(ref m);
                if ((int)m.Result != HTCLIENT) return;
                var point = PointToClient(new Point(unchecked((short)(long)m.LParam), unchecked((short)((long)m.LParam >> 16))));
                if (point.Y < 0 || point.Y >= titleBar.Height) return;
                if (!IsMaximizedNow() && point.Y < Dip(6)) m.Result = point.X < Dip(12) ? HTTOPLEFT : point.X >= ClientSize.Width - Dip(12) ? HTTOPRIGHT : HTTOP;
                else m.Result = HTCAPTION; // 끌어서 옮기기 · 두 번 눌러 최대화 · 오른쪽 눌러 창 메뉴
                return;
            }
        }
        base.WndProc(ref m);
    }

    // ---- 창 자리와 크기 기억: %LOCALAPPDATA%\OrchestraAgent\window.json
    private Rectangle? savedPlace;
    private bool savedMaximized;
    private static string PlaceFile => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OrchestraAgent", "window.json");

    internal static bool TryReadPlace(string file, out Rectangle rect, out bool maximized)
    {
        rect = Rectangle.Empty; maximized = false;
        try
        {
            if (!File.Exists(file)) return false;
            using var doc = JsonDocument.Parse(File.ReadAllText(file));
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return false;
            int Num(string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var n) ? n : int.MinValue;
            int x = Num("x"), y = Num("y"), width = Num("width"), height = Num("height");
            if (x == int.MinValue || y == int.MinValue || width < 200 || height < 200) return false;
            rect = new Rectangle(x, y, width, height);
            maximized = root.TryGetProperty("maximized", out var max) && max.ValueKind == JsonValueKind.True;
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return false; }
    }

    internal static bool WritePlace(string file, Rectangle rect, bool maximized)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.WriteAllText(file, $"{{\"x\":{rect.X},\"y\":{rect.Y},\"width\":{rect.Width},\"height\":{rect.Height},\"maximized\":{(maximized ? "true" : "false")}}}");
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return false; }
    }

    /// <summary>그 자리의 창이 지금 연결된 화면에 충분히(넓이의 60% 이상, 위쪽 띠 포함) 보이는가. 모니터를 뺐으면 가운데에 새로 연다.</summary>
    internal static bool OnScreen(Rectangle rect)
    {
        if (rect.Width <= 0 || rect.Height <= 0) return false;
        long seen = 0; var grip = new Rectangle(rect.X, rect.Y, rect.Width, 40); var gripSeen = false;
        foreach (var screen in Screen.AllScreens)
        {
            var part = Rectangle.Intersect(screen.WorkingArea, rect);
            if (part.Width > 0 && part.Height > 0) seen += (long)part.Width * part.Height;
            var top = Rectangle.Intersect(screen.WorkingArea, grip);
            if (top.Width >= 200 && top.Height >= 20) gripSeen = true;
        }
        return gripSeen && seen * 10 >= (long)rect.Width * rect.Height * 6;
    }

    protected override void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        if (savedPlace is not { } place) return;
        Bounds = new Rectangle(place.X, place.Y, Math.Max(place.Width, MinimumSize.Width), Math.Max(place.Height, MinimumSize.Height));
        if (savedMaximized) WindowState = FormWindowState.Maximized;
    }

    private void SavePlace()
    {
        if (selfTest || !IsHandleCreated) return;
        var rect = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        if (rect.Width >= MinimumSize.Width && rect.Height >= MinimumSize.Height) WritePlace(PlaceFile, rect, WindowState == FormWindowState.Maximized);
    }

    // ---- 작업이 끝났는데 다른 창을 보고 있으면 작업 표시줄 단추를 깜빡인다(이 창으로 돌아오면 멈춘다)
    [StructLayout(LayoutKind.Sequential)] private struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
    [DllImport("user32.dll")] private static extern bool FlashWindowEx(ref FLASHWINFO info);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    private void FlashTaskbar()
    {
        if (!IsHandleCreated || GetForegroundWindow() == Handle) return;
        var info = new FLASHWINFO { cbSize = (uint)Marshal.SizeOf<FLASHWINFO>(), hwnd = Handle, dwFlags = 0x2 | 0xC /* FLASHW_TRAY | FLASHW_TIMERNOFG */, uCount = uint.MaxValue, dwTimeout = 0 };
        FlashWindowEx(ref info);
    }

    protected override void OnActivated(EventArgs e) { base.OnActivated(e); titleBar.SetActive(true); }
    protected override void OnDeactivate(EventArgs e) { base.OnDeactivate(e); titleBar.SetActive(false); }
    protected override void OnResize(EventArgs e) { base.OnResize(e); titleBar.Invalidate(); }
    protected override void OnDpiChanged(DpiChangedEventArgs e) { base.OnDpiChanged(e); titleBar.FitHeight(); }

    [StructLayout(LayoutKind.Sequential)]
    private struct WINDOWPLACEMENT { public int length, flags, showCmd; public Point ptMinPosition, ptMaxPosition; public Rectangle rcNormalPosition; }
    [DllImport("user32.dll")] private static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
    [DllImport("user32.dll")] private static extern int GetSystemMetricsForDpi(int index, uint dpi);
    [DllImport("user32.dll")] private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
    [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }

    /// <summary>
    /// 창 동작 자체 점검(--window-selftest 결과.txt). 창을 잠깐 띄워 직접 그리는 제목 표시줄이 제대로 붙었는지 적는다:
    /// 위쪽 띠가 없어졌는지, 자리별 응답(끌기·크기 조절·단추), 최대화·최소화 뒤에 크기가 그대로인지. 창 모습도 PNG 로 남긴다.
    /// </summary>
    internal List<string> RunSelfTest(string? pngFile)
    {
        var lines = new List<string>();
        var failed = 0;
        void Check(string name, bool ok, string detail) { lines.Add($"{(ok ? "ok" : "FAIL")} {name}: {detail}"); if (!ok) failed++; }
        void Pump(int ms) { var until = Environment.TickCount64 + ms; while (Environment.TickCount64 < until) { Application.DoEvents(); Thread.Sleep(10); } }
        int Hit(IntPtr target, Point screen) => (int)SendMessage(target, WM_NCHITTEST, IntPtr.Zero, (IntPtr)((screen.Y << 16) | (screen.X & 0xFFFF)));

        Pump(400);
        GetWindowRect(Handle, out var outer);
        var clientTop = PointToScreen(Point.Empty).Y;
        Check("위쪽 띠 없음", clientTop == outer.Top, $"창 위 {outer.Top}, 화면 영역 위 {clientTop}");
        Check("제목 표시줄 자리", titleBar.Top == 0 && titleBar.Width == ClientSize.Width && titleBar.Height == Dip(TitleBar.LogicalHeight), $"top {titleBar.Top}, {titleBar.Width}x{titleBar.Height} (창 안쪽 폭 {ClientSize.Width})");
        web.Visible = true; PerformLayout(); // 화면(WebView)도 같은 자리에 놓이는지 본다
        Check("화면이 그 아래", status.Top == titleBar.Height && web.Top == titleBar.Height && web.Height == ClientSize.Height - titleBar.Height, $"status.top {status.Top}, web.top {web.Top}, web.height {web.Height} (창 안쪽 높이 {ClientSize.Height})");
        web.Visible = false;

        var mid = PointToScreen(new Point(ClientSize.Width / 2, titleBar.Height / 2));
        Check("가운데는 끌기", Hit(Handle, mid) == HTCAPTION && Hit(titleBar.Handle, mid) == -1, $"창 {Hit(Handle, mid)}, 표시줄 {Hit(titleBar.Handle, mid)}");
        var edge = PointToScreen(new Point(ClientSize.Width / 2, 2));
        Check("맨 위는 크기 조절", Hit(Handle, edge) == HTTOP && Hit(titleBar.Handle, edge) == -1, $"창 {Hit(Handle, edge)}, 표시줄 {Hit(titleBar.Handle, edge)}");
        Check("위 모서리", Hit(Handle, PointToScreen(new Point(2, 2))) == HTTOPLEFT && Hit(Handle, PointToScreen(new Point(ClientSize.Width - 2, 2))) == HTTOPRIGHT, $"왼쪽 {Hit(Handle, PointToScreen(new Point(2, 2)))}, 오른쪽 {Hit(Handle, PointToScreen(new Point(ClientSize.Width - 2, 2)))}");
        foreach (var part in new[] { TitleBar.Part.Minimize, TitleBar.Part.Maximize, TitleBar.Part.Close })
        {
            var at = titleBar.PointToScreen(titleBar.CenterOf(part));
            Check($"단추 {part}", Hit(titleBar.Handle, at) == HTCLIENT && titleBar.PartAt(titleBar.CenterOf(part)) == part, $"표시줄 {Hit(titleBar.Handle, at)}");
        }
        var below = PointToScreen(new Point(ClientSize.Width / 2, titleBar.Height + 30));
        Check("표시줄 아래는 화면", Hit(Handle, below) == HTCLIENT, $"창 {Hit(Handle, below)}");

        if (pngFile is not null)
        {
            try
            {
                // 이 창이 화면에 그려지는 그대로를 받는다(이 창만. 화면 전체를 찍지 않는다)
                using var shot = new Bitmap(ClientSize.Width, ClientSize.Height);
                using (var g = Graphics.FromImage(shot)) { var hdc = g.GetHdc(); try { PrintWindow(Handle, hdc, 1 /* PW_CLIENTONLY */ | 2 /* PW_RENDERFULLCONTENT */); } finally { g.ReleaseHdc(hdc); } }
                shot.Save(pngFile, System.Drawing.Imaging.ImageFormat.Png); lines.Add($"png {pngFile}");
            }
            catch (Exception error) { lines.Add($"png 실패: {error.Message}"); }
        }

        var normal = Bounds;
        titleBar.Run(TitleBar.Part.Maximize); Pump(500);
        var area = Screen.FromHandle(Handle).WorkingArea;
        var top = PointToScreen(Point.Empty);
        Check("최대화", WindowState == FormWindowState.Maximized && top.Y == area.Top && top.X == area.Left && ClientSize.Width == area.Width, $"상태 {WindowState}, 화면 영역 시작 {top}, 폭 {ClientSize.Width} (작업 영역 {area})");
        Check("최대화에서는 맨 위도 끌기", Hit(Handle, PointToScreen(new Point(ClientSize.Width / 2, 2))) == HTCAPTION, $"창 {Hit(Handle, PointToScreen(new Point(ClientSize.Width / 2, 2)))}");
        titleBar.Run(TitleBar.Part.Maximize); Pump(500);
        Check("되돌리기", WindowState == FormWindowState.Normal && Bounds == normal, $"{Bounds} (처음 {normal})");
        titleBar.Run(TitleBar.Part.Minimize); Pump(500);
        Check("최소화", WindowState == FormWindowState.Minimized, $"상태 {WindowState}");
        WindowState = FormWindowState.Normal; Pump(500);
        Check("최소화에서 되돌리기", WindowState == FormWindowState.Normal && Bounds == normal, $"{Bounds} (처음 {normal})");
        for (var i = 0; i < 3; i++) { WindowState = FormWindowState.Minimized; Pump(200); WindowState = FormWindowState.Normal; Pump(200); }
        Check("되풀이해도 크기 그대로", Bounds == normal, $"{Bounds} (처음 {normal})");
        // 창 자리 기억: 적은 것을 그대로 읽는지, 화면 밖 자리는 쓰지 않는지
        var placeFile = Path.Combine(Path.GetTempPath(), $"orchestra-place-{Environment.ProcessId}.json");
        try
        {
            var wrote = WritePlace(placeFile, normal, true);
            var read = TryReadPlace(placeFile, out var back, out var backMax);
            Check("창 자리 적고 읽기", wrote && read && back == normal && backMax, $"적기 {wrote}, 읽기 {read}, {back}, 최대화 {backMax}");
            File.WriteAllText(placeFile, "{\"x\":1,\"y\":2}");
            Check("모자란 기록은 무시", !TryReadPlace(placeFile, out _, out _), "");
            Check("화면 안팎 판정", OnScreen(normal) && !OnScreen(new Rectangle(-30000, -30000, 1200, 800)) && !OnScreen(new Rectangle(SystemInformation.VirtualScreen.Right - 100, area.Top, 1200, 800)), $"지금 자리 {OnScreen(normal)}, 먼 자리 {OnScreen(new Rectangle(-30000, -30000, 1200, 800))}, 대부분 밖 {OnScreen(new Rectangle(SystemInformation.VirtualScreen.Right - 100, area.Top, 1200, 800))}");
        }
        finally { try { File.Delete(placeFile); } catch (IOException) { /* 임시 파일 */ } }
        lines.Add($"dpi {DeviceDpi}");
        lines.Add($"result {(failed == 0 ? "pass" : "fail")} ({failed})");
        return lines;
    }

    /// <summary>지난번에 고른 화면 색. 앱 폴더의 data/prefs.json 에서 읽고, 없거나 읽지 못하면 밝은 색이다.</summary>
    private static bool SavedThemeIsDark()
    {
        try
        {
            var root = AppPaths.FindRoot();
            if (root is null) return false;
            var file = Path.Combine(root, "data", "prefs.json");
            if (!File.Exists(file)) return false;
            using var doc = JsonDocument.Parse(File.ReadAllText(file));
            return doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("theme", out var theme) && theme.ValueKind == JsonValueKind.String && theme.GetString() == "dark";
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return false; }
    }

    /// <summary>창 바탕과 켜는 중 글자, 직접 그리는 제목 표시줄, 창 테두리를 화면 색(라이트/다크)에 맞춘다.</summary>
    private void ApplyTheme(bool dark, bool plan = false, PointF center = default, float scale = 1f, (PointF At, float Radius)? spread = null)
    {
        var back = dark ? Color.FromArgb(0x0E, 0x11, 0x16) : Color.FromArgb(0xF5, 0xF6, 0xF8);
        BackColor = back;
        status.ForeColor = dark ? Color.FromArgb(0xA4, 0xAE, 0xBC) : Color.FromArgb(0x5B, 0x66, 0x76);
        web.DefaultBackgroundColor = back;
        titleBar.SetTheme(dark);
        // 기획 탭이면 화면의 주황 바탕을 제목 표시줄까지 잇는다. 화면이 알려 준 자리는 화면(웹뷰) 기준이라 표시줄 높이만큼 내린다.
        var bar = titleBar.Height;
        titleBar.SetGround(plan ? TitleBar.Ground.Plan(dark, new PointF(center.X, bar + center.Y), scale) : null, spread is { } go ? (new PointF(go.At.X, bar + go.At.Y), go.Radius) : null);
        try { var on = dark ? 1 : 0; DwmSetWindowAttribute(Handle, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, ref on, sizeof(int)); }
        catch (Exception error) when (error is DllNotFoundException or EntryPointNotFoundException) { /* 제목 표시줄 색은 못 바꿔도 된다 */ }
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    /// <summary>서버로 넘길 인자만 고른다(--port N).</summary>
    private static string[] PassThrough(string[] args)
    {
        var index = Array.IndexOf(args, "--port");
        return index >= 0 && index + 1 < args.Length && int.TryParse(args[index + 1], out _) ? ["--port", args[index + 1]] : [];
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        if (selfTest) return;
        await StartAsync();
    }

    private async Task StartAsync()
    {
        status.Text = "Orchestra Agent 를 켜는 중…";
        status.Visible = true;
        web.Visible = false;

        var root = AppPaths.FindRoot();
        if (root is null)
        {
            Fatal("앱 파일(server.mjs)을 찾지 못했습니다.\n\n압축을 푼 폴더에서 OrchestraAgent.exe 만 따로 옮기지 말고, 폴더째로 두고 실행해 주세요.");
            return;
        }

        var node = NodeLocator.Find(root);
        if (node is null || !node.IsSupported)
        {
            var why = node is null
                ? "Node.js 를 찾지 못했습니다.\n\n앱 폴더에 runtime\\node.exe 가 없고, 이 컴퓨터에도 Node.js 가 설치되어 있지 않습니다."
                : $"설치된 Node.js 가 너무 낮습니다(지금 {node.Version}, 필요 {NodeLocator.MinMajor} 이상).\n\n{node.Path}";
            var answer = MessageBox.Show(this, why + $"\n\nNode.js {NodeLocator.MinMajor} 이상을 설치한 뒤 다시 실행해 주세요.\n지금 다운로드 페이지를 열까요?",
                Program.AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (answer == DialogResult.Yes) OpenExternal(NodeDownloadUrl);
            Close();
            return;
        }

        server = new NodeServer(node.Path, root, serverArgs);
        server.Crashed += OnServerCrashed;
        string url;
        try { url = await server.StartAsync(TimeSpan.FromSeconds(30)); }
        catch (ServerStartException error)
        {
            var detail = server.LastOutput;
            Fatal($"서버를 켜지 못했습니다.\n\n{error.Message}" + (detail.Length > 0 ? $"\n\n{detail}" : ""));
            return;
        }
        appUrl = new Uri(url);

        try
        {
            if (web.CoreWebView2 is null)
            {
                Directory.CreateDirectory(AppPaths.WebViewDataDir);
                var environment = await CoreWebView2Environment.CreateAsync(null, AppPaths.WebViewDataDir);
                await web.EnsureCoreWebView2Async(environment);
                ConfigureWebView(web.CoreWebView2!);
            }
        }
        catch (Exception error) when (error is WebView2RuntimeNotFoundException or DllNotFoundException or System.Runtime.InteropServices.COMException)
        {
            var answer = MessageBox.Show(this, "화면을 그리는 Microsoft Edge WebView2 런타임을 찾지 못했습니다.\n\nWindows 11 에는 기본으로 들어 있습니다. Windows 10 이라면 설치한 뒤 다시 실행해 주세요.\n지금 다운로드 페이지를 열까요?",
                Program.AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (answer == DialogResult.Yes) OpenExternal(WebViewDownloadUrl);
            Close();
            return;
        }

        web.CoreWebView2!.Navigate(appUrl.ToString());
        web.Visible = true;
        status.Visible = false;
        web.Focus();
    }

    private void ConfigureWebView(CoreWebView2 core)
    {
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false; // API 키 입력 칸을 저장하겠냐고 묻지 않게
        core.Settings.IsGeneralAutofillEnabled = false;
        core.DocumentTitleChanged += (_, _) => Text = Program.AppName;
        // 앱 화면 밖으로 가는 주소와 새 창(결과물 열기 등)은 기본 브라우저로 연다
        core.NewWindowRequested += (_, e) => { e.Handled = true; OpenExternal(e.Uri); };
        core.NavigationStarting += (_, e) =>
        {
            if (IsAppUrl(e.Uri)) return;
            e.Cancel = true;
            OpenExternal(e.Uri);
        };
        // 화면의 [찾아보기]: 탐색기 모양의 폴더 선택 창을 이 창에 붙여 띄운다
        core.WebMessageReceived += (_, e) =>
        {
            if (!IsAppUrl(e.Source)) return;
            try
            {
                using var doc = JsonDocument.Parse(e.WebMessageAsJson);
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("type", out var type)) return;
                // 화면의 다크 모드 토글: 창 테두리와 바탕도 같은 색으로 맞춘다
                if (type.GetString() == "theme")
                {
                    var dark = root.TryGetProperty("theme", out var theme) && theme.ValueKind == JsonValueKind.String && theme.GetString() == "dark";
                    static float Num(JsonElement node, string name) => node.ValueKind == JsonValueKind.Object && node.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetSingle(out var number) && float.IsFinite(number) ? number : 0f;
                    var plan = root.TryGetProperty("view", out var view) && view.ValueKind == JsonValueKind.String && view.GetString() == "plan";
                    var center = new PointF(Num(root, "x"), Num(root, "y"));
                    var ratio = Num(root, "scale");
                    var scale = ratio >= 0.25f && ratio <= 8f ? ratio : 1f;
                    (PointF At, float Radius)? spread = root.TryGetProperty("spread", out var go) && go.ValueKind == JsonValueKind.Object ? (new PointF(Num(go, "x"), Num(go, "y")), Num(go, "r")) : null;
                    BeginInvoke(() => ApplyTheme(dark, plan, center, scale, spread));
                    return;
                }
                if (type.GetString() == "attention") { BeginInvoke(FlashTaskbar); return; }
                if (type.GetString() != "pick-folder") return;
                var start = root.TryGetProperty("start", out var from) && from.ValueKind == JsonValueKind.String ? from.GetString() : null;
                BeginInvoke(() => PickFolder(core, start));
            }
            catch (Exception error) when (error is JsonException or ArgumentException) { /* 모르는 메시지는 무시 */ }
        };
        core.ProcessFailed += (_, e) =>
        {
            if (e.ProcessFailedKind is CoreWebView2ProcessFailedKind.RenderProcessExited or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive) BeginInvoke(() => core.Reload());
        };
    }

    private void PickFolder(CoreWebView2 core, string? start)
    {
        var picked = "";
        var problem = "";
        try
        {
            using var dialog = new FolderBrowserDialog { Description = "작업 폴더를 골라 주세요", UseDescriptionForTitle = true, ShowNewFolderButton = true };
            if (!string.IsNullOrWhiteSpace(start) && Directory.Exists(start)) dialog.InitialDirectory = start;
            if (dialog.ShowDialog(this) == DialogResult.OK) picked = dialog.SelectedPath;
        }
        catch (Exception error) { problem = $"{error.GetType().Name}: {error.Message}"; } // 화면이 이유를 보여 주고, 경로는 직접 입력할 수 있다
        try { core.PostWebMessageAsJson(JsonSerializer.Serialize(new Dictionary<string, string> { ["type"] = "folder-picked", ["path"] = picked, ["error"] = problem })); }
        catch (Exception) { /* 화면이 이미 닫힘 */ }
    }

    private bool IsAppUrl(string uri) =>
        appUrl is not null && Uri.TryCreate(uri, UriKind.Absolute, out var target)
        && target.Scheme == appUrl.Scheme && target.Host == appUrl.Host && target.Port == appUrl.Port;

    private static void OpenExternal(string uri)
    {
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var target) || (target.Scheme != Uri.UriSchemeHttp && target.Scheme != Uri.UriSchemeHttps)) return;
        try { Process.Start(new ProcessStartInfo(target.ToString()) { UseShellExecute = true }); }
        catch (Exception) { /* 기본 브라우저가 없으면 조용히 넘어간다 */ }
    }

    private void OnServerCrashed()
    {
        if (IsDisposed || restarting) return;
        BeginInvoke(async () =>
        {
            if (IsDisposed || restarting) return;
            restarting = true;
            var detail = server?.LastOutput ?? "";
            var answer = MessageBox.Show(this, "서버가 멈췄습니다. 다시 켤까요?" + (detail.Length > 0 ? $"\n\n{detail}" : ""), Program.AppName, MessageBoxButtons.RetryCancel, MessageBoxIcon.Warning);
            server?.Dispose();
            server = null;
            if (answer == DialogResult.Retry) { await StartAsync(); restarting = false; }
            else Close();
        });
    }

    private void Fatal(string message)
    {
        MessageBox.Show(this, message, Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }

    /// <summary>돌고 있는 작업이 있는지 서버에 묻는다. 묻지 못하면 없다고 본다.</summary>
    private bool JobInProgress()
    {
        if (appUrl is null || server is null) return false;
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(1500) };
            var task = Task.Run(() => client.GetStringAsync(new Uri(appUrl, "/api/state")));
            if (!task.Wait(2000)) return false;
            using var doc = JsonDocument.Parse(task.Result);
            return doc.RootElement.TryGetProperty("job", out var job) && job.ValueKind == JsonValueKind.Object
                && job.TryGetProperty("status", out var state) && state.GetString() is "running" or "waiting";
        }
        catch (Exception) { return false; }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason == CloseReason.UserClosing && server is { Attached: false } && JobInProgress())
        {
            var answer = MessageBox.Show(this, "진행 중인 작업이 있습니다.\n지금 닫으면 작업이 중지됩니다. 닫을까요?", Program.AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
            if (answer != DialogResult.Yes) { e.Cancel = true; return; }
        }
        SavePlace();
        base.OnFormClosing(e);
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        restarting = true; // 닫는 중에 서버가 끝나도 "멈췄습니다" 를 띄우지 않는다
        var owned = server;
        server = null;
        if (owned is not null)
        {
            owned.Crashed -= OnServerCrashed;
            if (owned.Attached) owned.Dispose(); // 남이 켠 서버는 그대로 둔다(우리 쪽 자원만 정리)
            else owned.Stop();
        }
        base.OnFormClosed(e);
    }
}
