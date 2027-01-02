using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using AgentHub.Api.Models;

namespace AgentHub.Api.Services;

/// <summary>
/// Talks to an agent pod's terminal WebSocket (same endpoint the browser proxy
/// uses) to inject input, so a chat reply drives the session exactly like typing
/// in the web terminal. Also owns the control-sequence stripping the transcript
/// endpoints apply.
/// </summary>
public static class AgentTerminal
{
    // Long enough for a busy pod. One that does not know the question never answers.
    private static readonly TimeSpan PodAnswer = TimeSpan.FromSeconds(3);
    // The pod waits up to ten seconds for a message it is typing itself.
    private static readonly TimeSpan PodWrite = TimeSpan.FromSeconds(13);

    /// <summary>
    /// Types <paramref name="text"/> into the session's terminal once <paramref name="podIp"/> is
    /// confirmed as its live pod (#229): a chat reply can hold anything the person would type,
    /// and the stored IP may already be another session's pod. Throws
    /// <see cref="AgentPodNotConfirmedException"/> without connecting otherwise, and
    /// <see cref="AgentDialogOpenException"/> when the agent shows a dialog that the text does not answer (#1032).
    /// The pod is asked on the connection that types: what the hub has stored can be late or lost.
    /// </summary>
    public static async Task SendInputAsync(IAgentPodRequests pods, string sessionId, string podIp, int port,
        AgentKind? agent, string text, CancellationToken ct, Func<Task>? beforeSubmit = null, Func<Task>? beforeWrite = null,
        AgentDialog.Identity? expected = null, Func<Task>? onIdle = null)
    {
        await pods.ConfirmAsync(sessionId, podIp, ct);
        using var ws = new ClientWebSocket();
        ws.Options.AddSubProtocol("tty");
        await ws.ConnectAsync(new Uri($"ws://{podIp}:{port}/"), ct);
        using var reading = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var pod = new PodWatch();
        var reader = pod.ReadAsync(ws, reading.Token);
        try
        {
            await SendAsync(ws, new { type = "subscribe", channel = "activity" }, ct);
            await Task.WhenAny(pod.Known, reader, Task.Delay(PodAnswer, ct));
            ct.ThrowIfCancellationRequested();
            if (pod.Report is not { } before) throw new AgentDialogOpenException(AgentDialogOpenException.Reply.Unknown);
            if (AgentDialog.KeysFor(agent, before.Open, text) is not { } keys) throw Refused(before.Open);
            // Nothing but keys: its Enter would submit what the person has in the prompt.
            if (string.IsNullOrWhiteSpace(TypedText.Clean(keys.Text))) throw Refused(before.Open);
            // OpenCode reads plain keys one by one, which is slow for long texts and not safe for every character.
            // The others keep plain keys: in an open question a number has to be one.
            keys = keys with { Text = agent == AgentKind.OpenCode && keys.Enter ? TypedText.Paste(keys.Text) : TypedText.Keys(keys.Text) };
            // Only a live question can take a reserved reply. Ordinary messages also work at an idle prompt.
            if (beforeWrite is not null)
            {
                if (before.Idle && before.Guard is not null && onIdle is not null)
                    await onIdle();
                else
                {
                    if (expected is null || before.Open is null || before.Launch != expected.Launch ||
                        before.Guard != expected.Number) throw Refused(null);
                    await beforeWrite();
                }
            }
            // Between two messages a dialog can open. A pod that can, checks and writes in one step.
            object? guard = before.Guard is not { } number ? null : before.Open is null ? true : number;
            var wrote = false;
            if (keys.Enter)
            {
                // Submit the reply as if typed. The Enter goes out as its OWN write after a
                // pause: Claude Code's TUI treats a fast multi-character burst as a paste, and
                // a "\r" inside the same chunk becomes a newline IN the input box instead of
                // submitting it — the text then sits in the prompt until someone hits Enter
                // manually. A separate, delayed write is recognized as a real keypress.
                await WriteAsync(keys.Text);
                await Task.Delay(300, ct);
                if (before.Open is null && pod.Report.Open is { } opened) throw Refused(opened);
            }
            // A fast CLI may report Stop before the terminal socket closes.
            if (beforeSubmit is not null) await beforeSubmit();
            await WriteAsync(keys.Enter ? "\r" : keys.Text);
            await Task.Delay(150, ct);

            async Task WriteAsync(string data)
            {
                if (guard is null)
                {
                    await SendAsync(ws, new { type = "input", data }, ct);
                    return;
                }
                var answer = pod.NextAnswer();
                await SendAsync(ws, new { type = "input", data, guard, launch = before.Launch }, ct);
                var result = await answer.WaitAsync(PodWrite, ct);
                if (result.Draft) throw new AgentDialogOpenException(AgentDialogOpenException.Reply.Draft, firstWriteRefused: true);
                if (!result.Accepted) throw Refused(pod.Report?.Open, !wrote);
                wrote = true;
            }
        }
        finally
        {
            // CloseAsync would read the pod's answer, which the reader does.
            try { await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None); }
            catch (Exception e) when (e is WebSocketException or ObjectDisposedException or InvalidOperationException) { }
            await Task.WhenAny(reader, Task.Delay(TimeSpan.FromSeconds(1), CancellationToken.None));
            await reading.CancelAsync();
            await reader;
        }

        AgentDialogOpenException Refused(AgentDialog? open, bool firstWriteRefused = false) => new(open?.TakesNumber(agent) == true
            ? AgentDialogOpenException.Reply.Number : AgentDialogOpenException.Reply.None, firstWriteRefused);
    }

    /// <summary>Follows what the pod says while a reply is typed.</summary>
    private sealed class PodWatch
    {
        // Far above any frame. What is longer is terminal output, such as the replay of a long session.
        private const int MaxFrame = 1024 * 1024;
        private readonly TaskCompletionSource _known = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private volatile AgentDialog.Report? _report;
        private volatile TaskCompletionSource<AgentDialog.Answer>? _answer;
        public AgentDialog.Report? Report => _report;
        public Task Known => _known.Task;

        public Task<AgentDialog.Answer> NextAnswer() =>
            (_answer = new TaskCompletionSource<AgentDialog.Answer>(TaskCreationOptions.RunContinuationsAsynchronously)).Task;

        public async Task ReadAsync(ClientWebSocket ws, CancellationToken ct)
        {
            var buffer = new byte[16 * 1024];
            using var frame = new MemoryStream();
            try
            {
                while (await ws.ReceiveAsync(buffer, ct) is { MessageType: not WebSocketMessageType.Close } part)
                {
                    if (frame.Length <= MaxFrame) frame.Write(buffer, 0, part.Count);
                    if (!part.EndOfMessage) continue;
                    if (frame.Length <= MaxFrame && AgentDialog.TryRead(frame.GetBuffer().AsSpan(0, (int)frame.Length), out var report, out var accepted))
                    {
                        if (report is not null) { _report = report; _known.TrySetResult(); }
                        if (accepted is { } answer) _answer?.TrySetResult(answer);
                    }
                    frame.SetLength(0);
                }
            }
            // Reported to the writer below.
            catch (Exception e) when (e is WebSocketException or OperationCanceledException or ObjectDisposedException or InvalidOperationException) { }
            _answer?.TrySetException(new WebSocketException("The terminal connection ended before the reply was typed."));
        }
    }

    private static Task SendAsync(ClientWebSocket ws, object message, CancellationToken ct) =>
        ws.SendAsync(JsonSerializer.SerializeToUtf8Bytes(message), WebSocketMessageType.Text, true, ct);

    // ANSI/terminal escape stripping. ESC (0x1b) and BEL (0x07) are built from char
    // codes so the source contains only plain ASCII (no hidden control bytes).
    private static readonly string Esc = ((char)27).ToString();
    private static readonly string Bel = ((char)7).ToString();
    private static readonly Regex Osc = new("(?:" + Esc + "\\]|\u009d).*?(?:" + Bel + "|\u009c|" + Esc + "\\\\)", RegexOptions.Singleline | RegexOptions.Compiled);
    private static readonly Regex Csi = new("(?:" + Esc + "\\[|\u009b)[0-?]*[ -/]*[@-~]", RegexOptions.Compiled);
    private static readonly Regex OtherEsc = new(Esc + "(?:[78]|[ -/]*[@-~])", RegexOptions.Compiled);
    private static readonly Regex C1 = new("[\u0080-\u009f]", RegexOptions.Compiled);

    /// <summary>Strips terminal escape sequences and carriage returns for readable plain text.</summary>
    public static string StripAnsi(string s)
    {
        s = Osc.Replace(s, "");
        // TUIs can encode blank cells as cursor motion instead of literal spaces. Deleting
        // those moves joins words in transcript pages even though the terminal looks correct.
        s = PreserveHorizontalGaps(s);
        s = Csi.Replace(s, "");
        s = OtherEsc.Replace(s, "");
        s = C1.Replace(s, "");
        return s.Replace("\r\n", "\n").Replace('\r', '\n');
    }

    private static string PreserveHorizontalGaps(string text)
    {
        const int maximumGap = 4096;
        var output = new StringBuilder(text.Length);
        var column = 0;
        var position = 0;
        var remainingGapBudget = Math.Clamp(text.Length, maximumGap, 1_000_000);
        foreach (Match control in Csi.Matches(text))
        {
            AppendText(text.AsSpan(position, control.Index - position));
            var sequence = control.Value.AsSpan(control.Value[0] == '\u009b' ? 1 : 2);
            var command = sequence[^1];
            var parameter = sequence[..^1];
            if ((command == 'C' || command == 'G' || command == '`') &&
                (parameter.IsEmpty || int.TryParse(parameter, out _)))
            {
                var amount = parameter.IsEmpty ? 1 : int.Parse(parameter);
                amount = Math.Clamp(amount, 1, maximumGap);
                var gap = command == 'C' ? amount : Math.Max(0, amount - 1 - column);
                gap = Math.Min(gap, remainingGapBudget);
                output.Append(' ', gap);
                remainingGapBudget -= gap;
                column = command == 'C' ? Math.Min(maximumGap, column + gap) : amount - 1;
            }
            else output.Append(control.Value);
            position = control.Index + control.Length;
        }
        AppendText(text.AsSpan(position));
        return output.ToString();

        void AppendText(ReadOnlySpan<char> value)
        {
            output.Append(value);
            foreach (var character in value)
            {
                if (character is '\r' or '\n') column = 0;
                else if (!char.IsControl(character)) column = Math.Min(maximumGap, column + 1);
            }
        }
    }

    /// <summary>Preserves a missing transcript and converts stored terminal output to plain text.</summary>
    public static string? CleanTranscript(string? s) => s is null ? null : StripAnsi(s);
}
