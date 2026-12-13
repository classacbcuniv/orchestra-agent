using System.Diagnostics;

namespace OrchestraAgent;

internal sealed record NodeInfo(string Path, bool Bundled, Version? Version)
{
    /// <summary>버전을 읽지 못했으면 일단 써 본다(서버가 다시 확인한다).</summary>
    public bool IsSupported => Version is null || Version.Major >= NodeLocator.MinMajor;
}

/// <summary>
/// 쓸 node.exe 를 찾는다. 순서: ① 앱 폴더의 runtime\node.exe(배포 ZIP 에 묶인 것) → ② 시스템에 설치된 Node.js.
/// </summary>
internal static class NodeLocator
{
    public const int MinMajor = 22;

    public static NodeInfo? Find(string root)
    {
        var bundled = System.IO.Path.Combine(root, "runtime", "node.exe");
        if (File.Exists(bundled)) return new NodeInfo(bundled, true, ReadVersion(bundled));

        NodeInfo? tooOld = null;
        foreach (var candidate in SystemCandidates())
        {
            if (!File.Exists(candidate)) continue;
            var info = new NodeInfo(candidate, false, ReadVersion(candidate));
            if (info.IsSupported) return info;
            tooOld ??= info; // 낮은 버전만 있으면 그것을 알려 준다
        }
        return tooOld;
    }

    private static IEnumerable<string> SystemCandidates()
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var clean = dir.Trim('"');
            if (clean.Length == 0) continue;
            string candidate;
            try { candidate = System.IO.Path.Combine(clean, "node.exe"); } catch (ArgumentException) { continue; }
            if (seen.Add(candidate)) yield return candidate;
        }
        // PATH 에 없더라도 흔한 설치 위치는 확인한다
        foreach (var name in new[] { "ProgramFiles", "ProgramW6432", "ProgramFiles(x86)" })
        {
            var baseDir = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrEmpty(baseDir)) continue;
            var candidate = System.IO.Path.Combine(baseDir, "nodejs", "node.exe");
            if (seen.Add(candidate)) yield return candidate;
        }
        var nvm = Environment.GetEnvironmentVariable("NVM_SYMLINK");
        if (!string.IsNullOrEmpty(nvm))
        {
            var candidate = System.IO.Path.Combine(nvm, "node.exe");
            if (seen.Add(candidate)) yield return candidate;
        }
    }

    private static Version? ReadVersion(string nodePath)
    {
        try
        {
            var psi = new ProcessStartInfo(nodePath, "--version") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            using var process = Process.Start(psi);
            if (process is null) return null;
            var text = process.StandardOutput.ReadToEnd();
            if (!process.WaitForExit(5000)) { try { process.Kill(true); } catch { /* 이미 끝남 */ } return null; }
            return Version.TryParse(text.Trim().TrimStart('v', 'V'), out var version) ? version : null;
        }
        catch (Exception) { return null; }
    }
}
