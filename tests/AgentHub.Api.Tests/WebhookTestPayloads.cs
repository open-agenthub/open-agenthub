namespace AgentHub.Api.Tests;

/// <summary>Sample webhook payloads (trimmed to the fields the parser reads).</summary>
internal static class WebhookTestPayloads
{
    public const string GitLabMergeRequestOpened = """
        {
          "object_kind": "merge_request",
          "event_type": "merge_request",
          "user": { "name": "Alice" },
          "project": {
            "id": 1,
            "name": "demo",
            "path_with_namespace": "group/demo",
            "git_http_url": "https://gitlab.example.test/group/demo.git",
            "web_url": "https://gitlab.example.test/group/demo"
          },
          "object_attributes": {
            "iid": 12,
            "title": "Add rate limiter",
            "description": "Please review the new limiter.",
            "source_branch": "feat/rate-limit",
            "target_branch": "main",
            "url": "https://gitlab.example.test/group/demo/-/merge_requests/12",
            "state": "opened",
            "action": "open"
          }
        }
        """;

    public const string GitLabMergeRequestClosed = """
        {
          "object_kind": "merge_request",
          "project": {
            "path_with_namespace": "group/demo",
            "git_http_url": "https://gitlab.example.test/group/demo.git"
          },
          "object_attributes": {
            "iid": 12,
            "title": "Add rate limiter",
            "source_branch": "feat/rate-limit",
            "target_branch": "main",
            "url": "https://gitlab.example.test/group/demo/-/merge_requests/12",
            "action": "close"
          }
        }
        """;

    public const string GitLabPush = """
        { "object_kind": "push", "ref": "refs/heads/main" }
        """;

    public const string GitHubPullRequestOpened = """
        {
          "action": "opened",
          "number": 7,
          "pull_request": {
            "number": 7,
            "title": "Fix login redirect",
            "body": "Redirect loop after logout.",
            "html_url": "https://github.com/octo/demo/pull/7",
            "head": { "ref": "fix/login-redirect" },
            "base": { "ref": "main" }
          },
          "repository": {
            "full_name": "octo/demo",
            "clone_url": "https://github.com/octo/demo.git"
          }
        }
        """;

    public const string GitHubPing = """
        { "zen": "Keep it logically awesome.", "hook_id": 1 }
        """;

    // Captured from a disposable Forgejo 15.0.15 repository. Only the host and
    // scheme were replaced; a push and a title edit are distinct deliveries.
    public const string ForgejoOpened = """
        {
          "action": "opened",
          "number": 1,
          "pull_request": {
            "number": 1,
            "title": "Fix login",
            "body": "Review the redirect.",
            "html_url": "https://example.com/alice/demo/pulls/1",
            "merged": false,
            "head": { "ref": "fix/login", "repo": { "full_name": "alice/demo" } },
            "base": { "ref": "main" }
          },
          "repository": { "full_name": "alice/demo", "clone_url": "https://example.com/alice/demo.git" }
        }
        """;

    public const string ForgejoSynchronized = """
        {
          "action": "synchronized",
          "number": 1,
          "pull_request": {
            "number": 1,
            "title": "Fix login",
            "body": "Review the redirect.",
            "html_url": "https://example.com/alice/demo/pulls/1",
            "merged": false,
            "head": { "ref": "fix/login", "repo": { "full_name": "alice/demo" } },
            "base": { "ref": "main" }
          },
          "repository": { "full_name": "alice/demo", "clone_url": "https://example.com/alice/demo.git" }
        }
        """;

    public const string ForgejoEdited = """
        {
          "action": "edited",
          "number": 1,
          "pull_request": {
            "number": 1,
            "title": "Fix login redirect",
            "body": "Review the redirect.",
            "html_url": "https://example.com/alice/demo/pulls/1",
            "merged": false,
            "head": { "ref": "fix/login", "repo": { "full_name": "alice/demo" } },
            "base": { "ref": "main" }
          },
          "repository": { "full_name": "alice/demo", "clone_url": "https://example.com/alice/demo.git" }
        }
        """;

    public const string ForgejoMerged = """
        {
          "action": "closed",
          "number": 1,
          "pull_request": {
            "number": 1,
            "title": "Fix login redirect",
            "body": "Review the redirect.",
            "html_url": "https://example.com/alice/demo/pulls/1",
            "merged": true,
            "head": { "ref": "fix/login", "repo": { "full_name": "alice/demo" } },
            "base": { "ref": "main" }
          },
          "repository": { "full_name": "alice/demo", "clone_url": "https://example.com/alice/demo.git" }
        }
        """;

    public const string ForgejoFork = """
        {
          "action": "opened",
          "number": 2,
          "pull_request": {
            "number": 2,
            "title": "Fork change",
            "body": "",
            "html_url": "https://example.com/alice/demo/pulls/2",
            "merged": false,
            "head": { "ref": "fix/fork", "repo": { "full_name": "bob/demo" } },
            "base": { "ref": "main" }
          },
          "repository": { "full_name": "alice/demo", "clone_url": "https://example.com/alice/demo.git" }
        }
        """;
}
