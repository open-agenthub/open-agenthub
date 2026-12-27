using System.Text.Json.Nodes;
using AgentHub.Api.Webhooks;
using Xunit;

namespace AgentHub.Api.Tests;

public class GitWebhookParserTests
{
    [Theory]
    [InlineData(null)]
    [InlineData("null")]
    [InlineData("\"12\"")]
    [InlineData("false")]
    [InlineData("1.5")]
    [InlineData("9223372036854775808")]
    [InlineData("0")]
    [InlineData("-1")]
    public void GitLabMergeRequest_IgnoresInvalidIid(string? value)
    {
        var root = JsonNode.Parse(WebhookTestPayloads.GitLabMergeRequestOpened)!;
        var attrs = root["object_attributes"]!.AsObject();
        if (value is null) attrs.Remove("iid");
        else attrs["iid"] = JsonNode.Parse(value);
        Assert.Null(GitWebhookParser.Parse(root.ToJsonString()));
    }

    [Fact]
    public void GitLabMergeRequest_IsParsedAndActionNormalized()
    {
        var evt = GitWebhookParser.Parse(WebhookTestPayloads.GitLabMergeRequestOpened);

        Assert.NotNull(evt);
        Assert.Equal("merge_request", evt.Kind);
        Assert.Equal("opened", evt.Action); // GitLab "open" → normalized "opened"
        Assert.Equal(12, evt.Number);
        Assert.Equal("Add rate limiter", evt.Title);
        Assert.Equal("Please review the new limiter.", evt.Description);
        Assert.Equal("feat/rate-limit", evt.SourceBranch);
        Assert.Equal("main", evt.TargetBranch);
        Assert.Equal("https://gitlab.example.test/group/demo/-/merge_requests/12", evt.Url);
        Assert.Equal("group/demo", evt.RepoFullName);
        Assert.Equal("https://gitlab.example.test/group/demo.git", evt.CloneUrl);
    }

    [Theory]
    [InlineData(WebhookTestPayloads.GitLabMergeRequestClosed, "closed")]
    public void GitLabActions_MapToGitHubNames(string payload, string expected)
    {
        var evt = GitWebhookParser.Parse(payload);
        Assert.NotNull(evt);
        Assert.Equal(expected, evt.Action);
    }

    [Fact]
    public void GitHubPullRequest_IsParsed()
    {
        var evt = GitWebhookParser.Parse(WebhookTestPayloads.GitHubPullRequestOpened);

        Assert.NotNull(evt);
        Assert.Equal("pull_request", evt.Kind);
        Assert.Equal("opened", evt.Action);
        Assert.Equal(7, evt.Number);
        Assert.Equal("Fix login redirect", evt.Title);
        Assert.Equal("Redirect loop after logout.", evt.Description);
        Assert.Equal("fix/login-redirect", evt.SourceBranch);
        Assert.Equal("main", evt.TargetBranch);
        Assert.Equal("https://github.com/octo/demo/pull/7", evt.Url);
        Assert.Equal("octo/demo", evt.RepoFullName);
        Assert.Equal("https://github.com/octo/demo.git", evt.CloneUrl);
    }

    [Fact]
    public void GitHubPullRequest_NullBody_YieldsEmptyDescription()
    {
        var evt = GitWebhookParser.Parse("""
            {
              "action": "reopened",
              "number": 3,
              "pull_request": { "title": "t", "body": null, "head": { "ref": "b" }, "base": { "ref": "main" } },
              "repository": { "full_name": "octo/demo", "clone_url": "https://github.com/octo/demo.git" }
            }
            """);
        Assert.NotNull(evt);
        Assert.Equal("", evt.Description);
        Assert.Equal("reopened", evt.Action);
    }

    [Theory]
    [InlineData("\"1\"")]
    [InlineData("null")]
    [InlineData("false")]
    [InlineData("1.5")]
    [InlineData("0")]
    [InlineData("-1")]
    [InlineData("9223372036854775808")]
    public void Forgejo_InvalidNumber_IsIgnoredAtEitherLocation(string invalid)
    {
        var root = JsonNode.Parse(WebhookTestPayloads.ForgejoOpened)!.AsObject();
        root["number"] = JsonNode.Parse(invalid);
        Assert.Null(GitWebhookParser.Parse(root.ToJsonString(), forgejo: true));

        root.Remove("number");
        root["pull_request"]!["number"] = JsonNode.Parse(invalid);
        Assert.Null(GitWebhookParser.Parse(root.ToJsonString(), forgejo: true));
    }

    [Fact]
    public void Forgejo_AbsentRootNumber_RequiresValidNestedNumber()
    {
        var root = JsonNode.Parse(WebhookTestPayloads.ForgejoOpened)!.AsObject();
        root.Remove("number");
        Assert.Equal(1, GitWebhookParser.Parse(root.ToJsonString(), forgejo: true)?.Number);

        root["pull_request"]!.AsObject().Remove("number");
        Assert.Null(GitWebhookParser.Parse(root.ToJsonString(), forgejo: true));
    }

    [Fact]
    public void Forgejo_MissingHead_IsIgnored()
    {
        var root = JsonNode.Parse(WebhookTestPayloads.ForgejoOpened)!;
        root["pull_request"]!.AsObject().Remove("head");
        Assert.Null(GitWebhookParser.Parse(root.ToJsonString(), forgejo: true));
    }

    [Theory]
    [InlineData(WebhookTestPayloads.GitLabPush)]
    [InlineData(WebhookTestPayloads.GitHubPing)]
    [InlineData("not json at all")]
    [InlineData("[1,2,3]")]
    [InlineData("{}")]
    public void OtherPayloads_ReturnNull(string payload)
        => Assert.Null(GitWebhookParser.Parse(payload));
}
