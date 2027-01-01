using System.Net;
using System.Reflection;
using AgentHub.Api.Browser;
using AgentHub.Api.Controllers;
using AgentHub.Api.Persistence;

// The real HTTP path, with local sessions and a single browser address in place of a cluster.
var builder = WebApplication.CreateBuilder(args);
builder.Services.AddControllers().AddApplicationPart(typeof(BrowserController).Assembly);
builder.Services.AddHttpClient<IBrowserRuntimeClient, BrowserRuntimeClient>();
builder.Services.AddSingleton<IBrowserRequestAuthorizer, BrowserRequestAuthorizer>();
builder.Services.AddSingleton<IAgentPodIdentityResolver, LocalPods>();
builder.Services.AddSingleton(DispatchProxy.Create<ISessionStore, Fixture>());
builder.Services.AddSingleton(DispatchProxy.Create<IBrowserService, Fixture>());
var app = builder.Build();
app.MapControllers();
app.Run("http://127.0.0.1:5189");

sealed class LocalPods : IAgentPodIdentityResolver
{
    public Task<bool> IsLiveSessionPodAsync(string sessionId, IPAddress sourceIp, CancellationToken ct = default)
        => Task.FromResult(IPAddress.IsLoopback(sourceIp));
}

public class Fixture : DispatchProxy
{
    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
        if (method!.Name == "GetByCallbackTokenAsync")
        {
            var id = (string)args![0]!;
            return Task.FromResult<SessionRecord?>(id is "first" or "second"
                ? new SessionRecord { Id = id, CallbackToken = id, AgentSessionId = id, Owner = id } : null);
        }
        if (method.Name is "EnsureAsync" or "GetConnectionAsync")
        {
            var id = args![0] is BrowserCaller caller ? caller.Session.Id : (string)args[0]!;
            return Task.FromResult(new BrowserConnection(new(BrowserPhase.Running), "", new BrowserTarget("127.0.0.1", System.Security.Cryptography.SHA256.HashData("fixture"u8)), id));
        }
        throw new NotSupportedException(method.Name);
    }
}
