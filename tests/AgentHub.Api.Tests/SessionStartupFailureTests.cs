using AgentHub.Api.Models;
using AgentHub.Api.Services;
using k8s.Models;
using Xunit;

namespace AgentHub.Api.Tests;

public class SessionStartupFailureTests
{
    [Fact]
    public void FifthCloneFailureIdentifiesRepoBranchAndRemedyEvenWhilePodPending()
    {
        var repos = Enumerable.Range(1, 5).Select(i => new RepoRef { Url = $"https://example.com/repo{i}", Branch = "main" }).ToList();
        var pod = FailedContainer("git-clone", "repository-index: 5\ndefault-branch: instagram\nfatal: Remote branch main not found in upstream origin", true);
        var failure = SessionStartupFailure.FromPod(pod, repos)!;
        Assert.True(failure.Terminal);
        Assert.Equal("clone", failure.Step);
        Assert.Equal("clone: Branch main does not exist in https://example.com/repo5. The default branch is instagram. Edit the session's repositories.", failure.Message);
    }

    [Fact]
    public void RetriedNetworkFailureSaysNetworkAndNamesTheRepository()
    {
        var repos = new List<RepoRef> { new() { Url = "https://example.com/repo", Branch = "main" } };
        var pod = FailedContainer("git-clone", "repository-index: 1\nfailure: network\nattempts: 8\nelapsed-seconds: 127\n" +
            "fatal: unable to access 'https://example.com/repo/': Could not resolve host: example.com", true);
        var failure = SessionStartupFailure.FromPod(pod, repos)!;
        Assert.True(failure.Terminal);
        Assert.Equal("clone: Network error: could not reach repository https://example.com/repo (branch main) after 8 attempts over 127 s. " +
            "Check the cluster's DNS and outbound access, then start the session again. " +
            "fatal: unable to access 'https://example.com/repo/': Could not resolve host: example.com", failure.Message);
    }

    [Fact]
    public void NetworkFailureReasonCarriesNoCredentialFromTheRepositoryUrl()
    {
        var repos = new List<RepoRef> { new() { Url = "https://agent:ghp_reasonsecret1@example.com/repo", Branch = "main" } };
        var pod = FailedContainer("git-clone", "repository-index: 1\nfailure: network\nattempts: 8\nelapsed-seconds: 122\n" +
            "fatal: unable to access 'https://agent:ghp_reasonsecret1@example.com/repo/': Could not resolve host: example.com", true);
        var failure = SessionStartupFailure.FromPod(pod, repos)!;
        Assert.StartsWith("clone: Network error: could not reach repository https://[redacted]@example.com/repo", failure.Message);
        Assert.DoesNotContain("reasonsecret1", failure.Message);
    }

    [Theory]
    [InlineData("https://user:arbitrary-secret@example.com/repo", "arbitrary-secret")]
    [InlineData("ssh://user:other-secret@example.com/repo", "other-secret")]
    [InlineData("fatal: https://example.com/repo?access_token=arbitrary-secret&x=1", "arbitrary-secret")]
    [InlineData("Authorization: Bearer arbitrary-secret\nnext line", "arbitrary-secret")]
    [InlineData("AUTHORIZATION: Basic arbitrary-secret", "arbitrary-secret")]
    [InlineData("x-api-key: arbitrary-secret", "arbitrary-secret")]
    [InlineData("Cookie: session=arbitrary-secret", "arbitrary-secret")]
    [InlineData("fatal: ghp_testsecret123 github_pat_testsecret glpat-testsecret sk-testsecret", "testsecret")]
    [InlineData("password=arbitrary-secret", "arbitrary-secret")]
    [InlineData("https://user:arbitrary-secret@example.com failed with arbitrary-secret", "arbitrary-secret")]
    [InlineData("https://user:arbitrary%2Dsecret@example.com failed with arbitrary-secret", "arbitrary-secret")]
    public void RedactsBeforeStoringOrDisplaying(string input, string secret)
    {
        var sanitized = SessionStartupFailure.Redact(input);
        Assert.DoesNotContain(secret, sanitized);
        Assert.Contains("[redacted]", sanitized);
        Assert.Equal(sanitized, SessionStartupFailure.Redact(sanitized));
    }

    [Fact]
    public void RedactsBeforeTruncationAndTrimsUnknownFailures()
    {
        var reason = SessionStartupFailure.Redact("https://user:" + new string('x', 5000) + "@example.com/repo");
        Assert.Equal("https://[redacted]@example.com/repo", reason);
        var failure = SessionStartupFailure.FromPod(FailedContainer("copy-runtime", "  unknown problem  ", true), [])!;
        Assert.Contains("unknown problem", failure.Message);
        Assert.True(failure.Terminal);
        Assert.True(SessionStartupFailure.Redact(new string('x', 5000)).Length <= 2001);
    }

    [Theory]
    [InlineData("ImagePullBackOff", "image pull")]
    [InlineData("ErrImagePull", "image pull")]
    [InlineData("CreateContainerConfigError", "agent start")]
    public void WaitingFailuresRemainRecoverable(string reason, string step)
    {
        var pod = new V1Pod { Status = new V1PodStatus { Phase = "Pending", ContainerStatuses = [new V1ContainerStatus {
            Name = "agent", State = new V1ContainerState { Waiting = new V1ContainerStateWaiting { Reason = reason, Message = "Access refused" } }
        }] } };
        var failure = SessionStartupFailure.FromPod(pod, [])!;
        Assert.False(failure.Terminal);
        Assert.Equal(step, failure.Step);
    }

    [Fact]
    public void SchedulingQuotaAgentAndHealthyStates()
    {
        var pod = new V1Pod { Status = new V1PodStatus { Phase = "Pending", Conditions = [new V1PodCondition { Type = "PodScheduled", Status = "False", Reason = "Unschedulable", Message = "Insufficient cpu" }] } };
        Assert.Equal("scheduling", SessionStartupFailure.FromPod(pod, [])!.Step);
        var quota = SessionStartupFailure.Admission("exceeded quota: cpu. token=secret-value");
        Assert.Equal("quota", quota.Step);
        Assert.DoesNotContain("secret-value", quota.Message);
        Assert.Equal("agent start", SessionStartupFailure.FromPod(FailedContainer("agent", "cannot launch", false), [])!.Step);
        Assert.Null(SessionStartupFailure.FromPod(new V1Pod { Status = new V1PodStatus { Phase = "Running" } }, []));
        Assert.Null(SessionStartupFailure.FromPod(null, []));
    }

    // #244: the agent container's own termination message, as common/server.js now writes it for
    // a CLI that exited non-zero, is what the list shows instead of Kubernetes' bare "Error".
    [Fact]
    public void AgentExitShowsTheTerminationMessageTheSessionAgentWrote()
    {
        var container = new V1ContainerStatus { Name = "agent", State = new V1ContainerState { Terminated =
            new V1ContainerStateTerminated { ExitCode = 1, Reason = "Error",
                Message = "Claude exited with code 1: Failed to authenticate: OAuth session expired and could not be refreshed" } } };
        var pod = new V1Pod { Status = new V1PodStatus { Phase = "Failed", ContainerStatuses = [container] } };

        Assert.Equal("agent start: Claude exited with code 1: Failed to authenticate: OAuth session expired and could not be refreshed",
            SessionStartupFailure.FromPod(pod, [])!.Message);
        container.State.Terminated.Message = null;
        Assert.Equal("agent start: Error", SessionStartupFailure.FromPod(pod, [])!.Message);
    }

    [Fact]
    public void AdmissionUsesThePlainKubernetesStatusMessage()
    {
        var failure = SessionStartupFailure.Admission("{\"kind\":\"Status\",\"message\":\"exceeded quota: pods, token=private-value\",\"code\":403}");
        Assert.Equal("quota", failure.Step);
        Assert.DoesNotContain("Status", failure.Message);
        Assert.DoesNotContain("private-value", failure.Message);
        Assert.Contains("Free resources", failure.Message);
    }

    // What a policy could quote from the pod: the task, the callback token and an upload url, as
    // JSON pairs, bare, and without a Status document around them.
    private const string Task = "synthetic-task-text", Token = "0123456789abcdefsyntheticcallback", Upload = "https://s3.example.com/state?X-Amz-Signature=syntheticsignature";
    public static TheoryData<string> Quoted => new()
    {
        $$"""{"kind":"Status","message":"denied: [{"name":"AGENTHUB_PROMPT","value":"{{Task}}"},{"name":"AGENTHUB_CALLBACK_TOKEN","value":"{{Token}}"},{"name":"URL","value":"{{Upload}}"}]","code":422}""",
        $"{Token} {Task} {Upload}",
        $"exceeded quota: x, requested: limits.cpu=2 {Task} {Token} {Upload}",
        $"maximum memory usage per Container is {Token}, {Task} {Upload}",
        $"violates PodSecurity \"restricted:latest\": runAsNonRoot != true ({Task} {Token} {Upload})",
        $"admission webhook \"{Token}\" denied the request: {Task} {Upload}",
    };

    private static void AssertFixedText(string? text)
    {
        foreach (var part in new[] { Task, Token, Upload, "syntheticsignature", "s3.example.com" }) Assert.DoesNotContain(part, text);
    }

    [Theory, MemberData(nameof(Quoted))]
    public void RefusalsAreDescribedInFixedWords(string answer)
    {
        AssertFixedText(KubernetesRefusal.Describe(answer, 422));
        var stored = SessionStartupFailure.Admission(answer, 422).Message;
        AssertFixedText(stored);
        // Today's wording is final: reading it back changes nothing.
        Assert.Equal(stored, SessionStartupFailure.Stored(stored));
        AssertFixedText(SessionStartupFailure.Stored($"Scheduling: {answer}"));
        AssertFixedText(SessionStartupFailure.Stored($"Quota: {answer}. Free resources or ask an administrator to increase the quota."));
        AssertFixedText(SessionStartupFailure.Stored($"Operation returned an invalid status code 'Forbidden', response body {answer}"));
    }

    [Theory]
    [InlineData("exceeded quota: sessions, requested: limits.memory=8Gi, used: limits.memory=4Gi", "resource quota exceeded (limits.memory) (HTTP 403). Free resources or ask an administrator to increase the quota.")]
    [InlineData("is forbidden: maximum cpu usage per Container is 2, but limit is 4", "maximum cpu usage per Container is 2 in this namespace (HTTP 403). Choose values within it or ask an administrator.")]
    [InlineData("violates PodSecurity \"restricted:latest\": allowPrivilegeEscalation != false, runAsNonRoot != true", "the namespace's pod security level does not allow it (allowPrivilegeEscalation, runAsNonRoot) (HTTP 403).")]
    public void RefusalsKeepWhatTheOwnerCanActOn(string answer, string expected) =>
        Assert.Equal(expected, KubernetesRefusal.Describe(answer, 403));

    [Theory]
    [InlineData("No node for the session yet: 0/3 nodes are available: 3 Insufficient cpu. Check available cluster capacity and scheduling constraints.")]
    [InlineData("clone: Could not clone repository https://git.example.com/a/b.git (branch default)")]
    [InlineData(null)]
    public void OtherStoredReasonsStayAsTheyAre(string? reason) => Assert.Equal(reason, SessionStartupFailure.Stored(reason));

    [PostgreSqlFact]
    public async Task EarlierReasonsAreReadAndRewrittenInTodaysWording()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var interruptions = new AgentHub.Api.Persistence.PostgresSessionInterruptionStore(database.Configuration);
        await interruptions.InitializeAsync();
        const string kept = "clone: Could not clone repository https://git.example.com/a/b.git (branch default)";
        var rows = new Dictionary<string, string>
        {
            ["scheduling"] = $"Scheduling: denied: {Task} {Token} {Upload}",
            // An answer can end the way the scheduler's verdict did.
            ["suffix"] = $"Scheduling: {Task} {Token} {Upload}. Check available cluster capacity and scheduling constraints.",
            ["scheduler"] = "Scheduling: 0/3 nodes are available: 3 Insufficient cpu. Check available cluster capacity and scheduling constraints.",
            ["quota"] = $"Quota: exceeded quota: x {Task} {Token}. Free resources or ask an administrator to increase the quota.",
            ["client"] = $"Operation returned an invalid status code 'Forbidden', response body {Task} {Token} {Upload}",
            ["kept"] = kept
        };
        await using var connection = new Npgsql.NpgsqlConnection(database.Configuration["ConnectionStrings:Postgres"]);
        await connection.OpenAsync();
        // Past the stores, as an earlier version left them.
        foreach (var (id, reason) in rows)
        {
            await database.Sessions.UpsertAsync(new AgentHub.Api.Persistence.SessionRecord { Id = id, Owner = "alice", CallbackToken = id });
            await using var insert = new Npgsql.NpgsqlCommand("""
                UPDATE sessions SET failure_reason = @r WHERE id = @id;
                INSERT INTO session_interruptions (session_id, state, interrupted_at, reason) VALUES (@id, 'restarting', now(), @r)
                """, connection);
            insert.Parameters.AddWithValue("id", id); insert.Parameters.AddWithValue("r", reason);
            await insert.ExecuteNonQueryAsync();
        }
        async Task CheckAsync()
        {
            var listed = (await database.Sessions.ListAsync("alice")).ToDictionary(s => s.Id, s => s.FailureReason);
            var interrupted = await interruptions.GetManyAsync(rows.Keys);
            foreach (var id in rows.Keys)
                foreach (var reason in new[] { listed[id], (await database.Sessions.GetAsync("alice", id))!.FailureReason, interrupted[id].Reason })
                {
                    if (id == "kept") { Assert.Equal(kept, reason); continue; }
                    Assert.StartsWith("The cluster refused an earlier start of this session: ", reason);
                    AssertFixedText(reason);
                }
        }
        async Task<string> StoredAsync()
        {
            await using var read = new Npgsql.NpgsqlCommand("""
                SELECT string_agg(r, '|') FROM (SELECT failure_reason AS r FROM sessions UNION ALL SELECT reason FROM session_interruptions) AS all_reasons
                """, connection);
            return (string)(await read.ExecuteScalarAsync())!;
        }

        await CheckAsync();
        Assert.Contains(Token, await StoredAsync());
        // A start, although the schema script is unchanged; then another one that finds nothing to do.
        for (var start = 0; start < 2; start++)
        {
            await database.Sessions.InitializeAsync();
            await interruptions.InitializeAsync();
            var stored = await StoredAsync();
            AssertFixedText(stored);
            Assert.DoesNotContain("Scheduling: ", stored);
            Assert.Equal(2, stored.Split(kept).Length - 1);
            await CheckAsync();
        }
    }

    [Theory]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("plain unknown refusal")]
    public void AdmissionDoesNotRepeatUnknownAnswers(string answer)
    {
        var message = SessionStartupFailure.Admission(answer, 403).Message;
        Assert.DoesNotContain(answer, message);
        Assert.Contains("HTTP 403", message);
    }

    [PostgreSqlFact]
    public async Task FailureReasonSurvivesPersistenceAndTargetedUpdates()
    {
        await using var database = await PostgresSharingDatabase.CreateAsync();
        var row = new AgentHub.Api.Persistence.SessionRecord {
            Id = "failure", Owner = "alice", Title = "Original", Mode = SessionMode.Interactive,
            AgentSessionId = "thread", CallbackToken = "callback", FailureReason = "https://user:private-value@example.com/repo"
        };
        await database.Sessions.UpsertAsync(row);
        Assert.DoesNotContain("private-value", (await database.Sessions.GetAsync("alice", "failure"))!.FailureReason!);
        await database.ExecuteAsync("UPDATE sessions SET title='Concurrent edit' WHERE id='failure'");
        await database.Sessions.SetFailureReasonAsync("failure", "Authorization: Bearer private-value", true);
        var stored = (await database.Sessions.GetAsync("alice", "failure"))!;
        Assert.Equal("Concurrent edit", stored.Title);
        Assert.Equal("Failed", stored.Status);
        Assert.DoesNotContain("private-value", stored.FailureReason!);
        stored.Status = "Pending"; stored.FailureReason = null;
        await database.Sessions.UpsertAsync(stored);
        Assert.Null((await database.Sessions.GetAsync("alice", "failure"))!.FailureReason);
    }

    public static V1Pod FailedContainer(string name, string message, bool init)
    {
        var container = new V1ContainerStatus { Name = name, State = new V1ContainerState { Terminated = new V1ContainerStateTerminated { ExitCode = 128, Message = message } } };
        return new V1Pod { Status = new V1PodStatus { Phase = "Pending", InitContainerStatuses = init ? [container] : [], ContainerStatuses = init ? [] : [container] } };
    }
}
