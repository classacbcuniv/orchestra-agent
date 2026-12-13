using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace OrchestraAgent;

/// <summary>
/// Orchestra Agent 를 프로그램 창으로 띄우는 껍데기.
/// 뒤에서 `node server.mjs --hosted` 를 창 없이 켜고, 그 화면을 WebView2 로 보여 준다.
/// 엔진과 서버는 전부 Node.js 쪽에 있고, 이 프로그램은 창·실행·종료만 맡는다.
/// </summary>
internal static class Program
{
    public const string AppName = "Orchestra Agent";

    [STAThread]
    private static int Main(string[] args)
    {
        // 화면 없이 "무엇을 찾았는지"만 적고 끝낸다. 설치 문제를 확인할 때 쓴다: OrchestraAgent.exe --diagnose 결과.txt
        var diagnose = Array.IndexOf(args, "--diagnose");
        if (diagnose >= 0) return Diagnose(diagnose + 1 < args.Length ? args[diagnose + 1] : null);

        // 직접 그리는 제목 표시줄을 그림 파일로만 그려 본다(창을 띄우지 않는다): OrchestraAgent.exe --titlebar-preview 미리보기.png
        var preview = Array.IndexOf(args, "--titlebar-preview");
        if (preview >= 0 && preview + 1 < args.Length) return TitleBarPreview(args[preview + 1]);

        // 창을 잠깐 띄워 창 동작(끌기·크기 조절·최대화·최소화)을 스스로 점검한다: OrchestraAgent.exe --window-selftest 결과.txt [--dark]
        var selfTest = Array.IndexOf(args, "--window-selftest");
        if (selfTest >= 0 && selfTest + 1 < args.Length) return WindowSelfTest(args, args[selfTest + 1]);

        using var mutex = new Mutex(true, @"Local\OrchestraAgent.SingleInstance", out var first);
        if (!first) { ActivateExisting(); return 0; }

        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm(args));
        return 0;
    }

    /// <summary>이미 켜진 창이 있으면 그 창을 앞으로 가져온다.</summary>
    private static void ActivateExisting()
    {
        using var me = Process.GetCurrentProcess();
        foreach (var other in Process.GetProcessesByName(me.ProcessName))
        {
            using (other)
            {
                if (other.Id == me.Id || other.MainWindowHandle == IntPtr.Zero) continue;
                if (IsIconic(other.MainWindowHandle)) ShowWindow(other.MainWindowHandle, 9 /* SW_RESTORE */);
                SetForegroundWindow(other.MainWindowHandle);
                return;
            }
        }
    }

    private static int TitleBarPreview(string outFile)
    {
        Icon? icon = null;
        try { icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath ?? ""); } catch (Exception) { /* 아이콘 없이 그린다 */ }
        const int width = 900, gap = 12;
        // 기획 탭 바탕(주황 그라데이션): 중심은 표시줄 아래 42px, 왼쪽에서 210px 자리의 기획 단추
        TitleBar.Ground Plan(bool dark, float scale = 1f) => TitleBar.Ground.Plan(dark, new PointF(210 * scale, (TitleBar.LogicalHeight + 42) * scale), scale);
        var grounds = new (TitleBar.Palette Colors, TitleBar.Part Hover, int Dpi, TitleBar.Ground? Ground, TitleBar.Ground? Under, float Radius)[]
        {
            (TitleBar.Palette.Light, TitleBar.Part.None, 96, Plan(false), null, -1),
            (TitleBar.Palette.Light, TitleBar.Part.Maximize, 96, Plan(false), null, -1),
            (TitleBar.Palette.Light, TitleBar.Part.None, 96, Plan(false), null, 420),      // 개발 → 기획으로 퍼지는 도중
            (TitleBar.Palette.Light, TitleBar.Part.None, 96, null, Plan(false), 420),      // 기획 → 개발로 퍼지는 도중
            (TitleBar.Palette.Dark, TitleBar.Part.Minimize, 96, Plan(true), null, -1),
            (TitleBar.Palette.Light, TitleBar.Part.None, 144, Plan(false, 1.5f), null, -1),
        };
        var rows = new (TitleBar.Palette Colors, bool Active, bool Maximized, TitleBar.Part Hover, TitleBar.Part Down, int Dpi)[]
        {
            (TitleBar.Palette.Light, true, false, TitleBar.Part.None, TitleBar.Part.None, 96),
            (TitleBar.Palette.Light, true, false, TitleBar.Part.Maximize, TitleBar.Part.None, 96),
            (TitleBar.Palette.Light, true, true, TitleBar.Part.Close, TitleBar.Part.None, 96),
            (TitleBar.Palette.Light, false, false, TitleBar.Part.None, TitleBar.Part.None, 96),
            (TitleBar.Palette.Dark, true, false, TitleBar.Part.None, TitleBar.Part.None, 96),
            (TitleBar.Palette.Dark, true, true, TitleBar.Part.Minimize, TitleBar.Part.None, 96),
            (TitleBar.Palette.Dark, true, false, TitleBar.Part.Close, TitleBar.Part.Close, 96),
            (TitleBar.Palette.Dark, false, false, TitleBar.Part.None, TitleBar.Part.None, 96),
            (TitleBar.Palette.Light, true, false, TitleBar.Part.Maximize, TitleBar.Part.None, 144),
        };
        var total = rows.Sum(row => TitleBar.LogicalHeight * row.Dpi / 96 + gap) + grounds.Sum(row => TitleBar.LogicalHeight * row.Dpi / 96 + gap) + gap;
        using var sheet = new Bitmap(width + gap * 2, total);
        using (var g = Graphics.FromImage(sheet))
        {
            g.Clear(Color.FromArgb(0x80, 0x80, 0x80));
            var y = gap;
            foreach (var row in rows)
            {
                var height = TitleBar.LogicalHeight * row.Dpi / 96;
                using var strip = new Bitmap(width, height);
                using (var inner = Graphics.FromImage(strip)) TitleBar.Render(inner, strip.Size, row.Dpi, row.Colors, row.Active, row.Maximized, row.Hover, row.Down, icon, AppName);
                g.DrawImageUnscaled(strip, gap, y);
                y += height + gap;
            }
            foreach (var row in grounds)
            {
                var height = TitleBar.LogicalHeight * row.Dpi / 96;
                using var strip = new Bitmap(width, height);
                var at = new PointF(210f * row.Dpi / 96, (TitleBar.LogicalHeight + 42f) * row.Dpi / 96);
                using (var inner = Graphics.FromImage(strip)) TitleBar.Render(inner, strip.Size, row.Dpi, row.Colors, true, false, row.Hover, TitleBar.Part.None, icon, AppName, row.Ground, row.Under, at, row.Radius);
                g.DrawImageUnscaled(strip, gap, y);
                y += height + gap;
            }
        }
        sheet.Save(outFile, System.Drawing.Imaging.ImageFormat.Png);
        return 0;
    }

    private static int WindowSelfTest(string[] args, string outFile)
    {
        ApplicationConfiguration.Initialize();
        using var form = new MainForm(args, selfTest: true);
        var lines = new List<string>();
        form.Shown += (_, _) =>
        {
            try { lines.AddRange(form.RunSelfTest(Path.ChangeExtension(outFile, ".png"))); }
            catch (Exception error) { lines.Add($"FAIL 예외: {error}"); lines.Add("result fail"); }
            form.Close();
        };
        Application.Run(form);
        File.WriteAllLines(outFile, lines, new UTF8Encoding(false));
        return lines.Any(line => line.StartsWith("result pass", StringComparison.Ordinal)) ? 0 : 1;
    }

    /// <returns>0 정상, 2 앱 폴더 없음, 3 Node.js 없음, 4 Node.js 가 너무 낮음</returns>
    private static int Diagnose(string? outFile)
    {
        var lines = new List<string>();
        var code = 0;
        var root = AppPaths.FindRoot();
        lines.Add($"root={root ?? "(없음)"}");
        if (root is null) code = 2;
        else
        {
            var node = NodeLocator.Find(root);
            lines.Add($"node={node?.Path ?? "(없음)"}");
            lines.Add($"node.bundled={node?.Bundled.ToString().ToLowerInvariant() ?? "-"}");
            lines.Add($"node.version={node?.Version?.ToString() ?? "-"}");
            if (node is null) code = 3;
            else if (!node.IsSupported) code = 4;
        }
        lines.Add($"code={code}");
        if (outFile is not null) File.WriteAllLines(outFile, lines, new UTF8Encoding(false));
        return code;
    }

    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
}

internal static class AppPaths
{
    /// <summary>server.mjs 가 있는 앱 폴더. 배포판에서는 exe 와 같은 폴더이고, 개발 중에는 위쪽 폴더에서 찾는다.</summary>
    public static string? FindRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (var depth = 0; dir is not null && depth < 8; depth++, dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "server.mjs")) && Directory.Exists(Path.Combine(dir.FullName, "public"))) return dir.FullName;
        }
        return null;
    }

    /// <summary>WebView2 가 쓰는 프로필 폴더. 앱 폴더가 아니라 사용자 폴더에 둔다.</summary>
    public static string WebViewDataDir =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OrchestraAgent", "WebView2");
}
