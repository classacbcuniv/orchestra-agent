using System.Diagnostics;
using System.Text;

namespace OrchestraAgent;

internal sealed class ServerStartException(string message) : Exception(message);

/// <summary>
/// 로컬 서버(node server.mjs --hosted)를 창 없이 켜고 끈다.
/// 서버는 준비되면 표준 출력에 "ORCHESTRA_READY 주소" 한 줄을 쓴다. 입력 파이프가 닫히면 스스로 꺼지므로,
/// 이 프로그램이 비정상 종료해도 서버가 남지 않는다.
/// </summary>
internal sealed class NodeServer(string nodePath, string root, IReadOnlyList<string> extraArgs) : IDisposable
{
    private readonly object gate = new();
    private readonly Queue<string> tail = new();
    private Process? process;
    private StreamWriter? log;
    private bool stopping;
    private bool ready;

    /// <summary>우리가 켠 서버가 예기치 않게 끝났을 때.</summary>
    public event Action? Crashed;

    /// <summary>다른 실행(start.bat 등)이 이미 켜 둔 서버에 붙었으면 true. 이때는 서버를 끄지 않는다.</summary>
    public bool Attached { get; private set; }

    public string LastOutput { get { lock (gate) return string.Join(Environment.NewLine, tail); } }

    public async Task<string> StartAsync(TimeSpan timeout)
    {
        var started = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            var dataDir = Path.Combine(root, "data");
            Directory.CreateDirectory(dataDir);
            log = new StreamWriter(new FileStream(Path.Combine(dataDir, "server.log"), FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
        }
        catch (Exception) { log = null; /* 기록 파일을 못 써도 서버는 켠다 */ }

        var psi = new ProcessStartInfo(nodePath)
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        psi.ArgumentList.Add(Path.Combine(root, "server.mjs"));
        psi.ArgumentList.Add("--hosted");
        foreach (var arg in extraArgs) psi.ArgumentList.Add(arg);

        var child = new Process { StartInfo = psi, EnableRaisingEvents = true };
        void OnLine(string? line)
        {
            if (line is null) return;
            Remember(line);
            if (line.StartsWith("ORCHESTRA_READY ", StringComparison.Ordinal)) { ready = true; started.TrySetResult(line[16..].Trim()); }
            else if (line.StartsWith("ORCHESTRA_RUNNING ", StringComparison.Ordinal)) { Attached = true; started.TrySetResult(line[18..].Trim()); }
            else if (line.StartsWith("ORCHESTRA_ERROR ", StringComparison.Ordinal)) started.TrySetException(new ServerStartException(line[16..].Trim()));
        }
        child.OutputDataReceived += (_, e) => OnLine(e.Data);
        child.ErrorDataReceived += (_, e) => OnLine(e.Data);
        child.Exited += (_, _) =>
        {
            started.TrySetException(new ServerStartException("서버가 켜지자마자 끝났습니다."));
            if (ready && !stopping && !Attached) Crashed?.Invoke();
        };

        try { child.Start(); }
        catch (Exception error) { throw new ServerStartException($"Node.js 를 실행하지 못했습니다: {error.Message}"); }
        process = child;
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();

        var finished = await Task.WhenAny(started.Task, Task.Delay(timeout));
        if (finished != started.Task)
        {
            Stop();
            throw new ServerStartException("서버가 제때 켜지지 않았습니다.");
        }
        return await started.Task;
    }

    public void Stop()
    {
        stopping = true;
        var child = process;
        process = null;
        if (child is not null)
        {
            try
            {
                if (!child.HasExited)
                {
                    try { child.StandardInput.Close(); } catch (Exception) { /* 이미 닫힘 */ } // 서버가 스스로 정리하고 끝나게 한다
                    if (!child.WaitForExit(4000)) child.Kill(entireProcessTree: true);
                }
            }
            catch (Exception) { /* 이미 끝남 */ }
            child.Dispose();
        }
        try { log?.Dispose(); } catch (Exception) { /* 무시 */ }
        log = null;
    }

    public void Dispose() => Stop();

    private void Remember(string line)
    {
        lock (gate)
        {
            tail.Enqueue(line);
            while (tail.Count > 12) tail.Dequeue();
            try { log?.WriteLine(line); } catch (Exception) { /* 기록 실패는 무시 */ }
        }
    }
}
