using AgentHub.Api.Chat;
using Xunit;

namespace AgentHub.Api.Tests;

/// <summary>On a clock that only the test moves: with real pauses a busy machine ran too few frames, or none, in time.</summary>
public class WorkingIndicatorTests
{
    private static readonly TimeSpan Interval = TimeSpan.FromSeconds(5), Max = TimeSpan.FromSeconds(12);
    private readonly StepTime _time = new();

    private WorkingIndicator Indicator() => new(Interval, Max, time: _time);

    /// <summary>The loop waits for its next frame; let it come.</summary>
    private async Task NextFrameAsync()
    {
        await _time.UntilAsync(due => due.Contains(Interval));
        _time.Advance(Interval);
    }

    /// <summary>A loop that has ended gives back both of its timers.</summary>
    private Task EndedAsync() => _time.UntilAsync(due => due.Count == 0);

    [Fact]
    public async Task Animates_UntilStopped()
    {
        var frames = new List<string>();
        var wi = Indicator();
        wi.Start("s1", (text, _) => { frames.Add(text); return Task.FromResult(true); });
        await NextFrameAsync();
        await NextFrameAsync();
        await _time.UntilAsync(due => due.Contains(Interval));
        wi.Stop("s1");
        await EndedAsync();
        Assert.Equal([WorkingIndicator.Frames[1], WorkingIndicator.Frames[2]], frames);
    }

    [Fact]
    public async Task Start_ReplacesExistingLoop_And_StopIsIdempotent()
    {
        int first = 0, second = 0;
        var wi = Indicator();
        wi.Start("s1", (_, _) => { first++; return Task.FromResult(true); });
        await _time.UntilAsync(due => due.Count == 2);
        wi.Start("s1", (_, _) => { second++; return Task.FromResult(true); });
        // The first loop has given back its timers, and the second has its own.
        await _time.UntilAsync(due => due.Count == 2 && _time.Created == 4);
        await NextFrameAsync();
        await _time.UntilAsync(due => due.Contains(Interval));
        Assert.Equal((0, 1), (first, second));
        wi.Stop("s1");
        wi.Stop("s1"); // idempotent
        await EndedAsync();
    }

    [Fact]
    public async Task Edit_ReturningFalse_StopsLoop()
    {
        var count = 0;
        // First edit succeeds, second reports "message gone" — the loop must exit on its own.
        Indicator().Start("s1", (_, _) => Task.FromResult(++count < 2));
        await NextFrameAsync();
        await NextFrameAsync();
        await EndedAsync();
        Assert.Equal(2, count);
    }

    [Fact]
    public async Task Loop_SelfRemoves_AfterMaxDuration()
    {
        int oldFrames = 0, newFrames = 0;
        var wi = Indicator();
        wi.Start("s1", (_, _) => { oldFrames++; return Task.FromResult(true); });
        await NextFrameAsync();
        await NextFrameAsync();
        // 10 s have passed; the limit comes before the third frame.
        await NextFrameAsync();
        await EndedAsync();
        Assert.Equal(2, oldFrames);

        wi.Start("s1", (_, _) => { newFrames++; return Task.FromResult(true); });
        await NextFrameAsync();
        await _time.UntilAsync(due => due.Contains(Interval));
        wi.Stop("s1");
        await EndedAsync();
        Assert.Equal((2, 1), (oldFrames, newFrames));
    }

    private sealed class StepTime : TimeProvider
    {
        private readonly object _gate = new();
        private readonly List<Timer> _timers = [];
        private TaskCompletionSource _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private TimeSpan _now;

        public int Created { get; private set; }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            lock (_gate)
            {
                var timer = new Timer(this, () => callback(state), dueTime, _now + dueTime);
                _timers.Add(timer);
                Created++;
                Changed();
                return timer;
            }
        }

        /// <summary>Fires what is due, in the order of time.</summary>
        public void Advance(TimeSpan by)
        {
            Timer[] due;
            lock (_gate)
            {
                _now += by;
                due = _timers.Where(t => !t.Fired && t.At <= _now).OrderBy(t => t.At).ToArray();
                foreach (var timer in due) timer.Fired = true;
            }
            foreach (var timer in due) timer.Fire();
        }

        /// <summary>Until the timers that are set, by the time they were set for, are as wanted. The limit only ends a test that hangs.</summary>
        public async Task UntilAsync(Func<IReadOnlyList<TimeSpan>, bool> wanted)
        {
            while (true)
            {
                Task changed;
                lock (_gate)
                {
                    if (wanted(_timers.Where(t => !t.Fired || t.Due != Interval).Select(t => t.Due).ToList())) return;
                    changed = _changed.Task;
                }
                await changed.WaitAsync(TimeSpan.FromSeconds(60));
            }
        }

        private void Changed()
        {
            var before = _changed;
            _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
            before.SetResult();
        }

        private sealed class Timer(StepTime time, Action fire, TimeSpan due, TimeSpan at) : ITimer
        {
            public TimeSpan Due { get; } = due;
            public TimeSpan At { get; } = at;
            public bool Fired;
            public void Fire() => fire();
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;
            public void Dispose() { lock (time._gate) if (time._timers.Remove(this)) time.Changed(); }
            public ValueTask DisposeAsync() { Dispose(); return default; }
        }
    }
}
