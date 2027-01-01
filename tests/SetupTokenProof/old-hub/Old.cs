using System.Text.Json; using AgentHub.Api.Models; using AgentHub.Api.Services;
// The unmodified code of 1.47.0 on a secret with a token account.
var dir = args[0]; var id = args[1]; var now = DateTime.UtcNow; var login = ProviderAccountSecret.Bytes("{\"claudeAiOauth\":{\"accessToken\":\"b\",\"refreshToken\":\"r2\",\"expiresAt\":" + DateTimeOffset.UtcNow.AddHours(8).ToUnixTimeMilliseconds() + ",\"scopes\":[\"user:inference\"]}}");
void Do(string name, Action<ProviderAccountSet> act) { var set = ProviderAccountSecret.Read(JsonSerializer.Deserialize<Dictionary<string, byte[]>>(File.ReadAllText(dir + "/before.json"))!, AgentKind.Claude); act(set); File.WriteAllText(dir + "/after-" + name + ".json", JsonSerializer.Serialize(ProviderAccountSecret.Write(set, AgentKind.Claude))); }
Do("1 read and written back", _ => { });
Do("2 limit marked, made the default", s => { ProviderAccountSecret.MarkExhausted(s, id, now.AddHours(1), "x"); ProviderAccountSecret.MakeDefault(s, id); });
Do("3 sign-in in its session, person known", s => Console.WriteLine("old hub, person known: " + ProviderAccountSecret.Attach(s, login, new("login-2", "two@example.com", null), id, now, AgentKind.Claude)));
Do("4 sign-in in its session, person unknown", s => Console.WriteLine("old hub, person unknown: " + ProviderAccountSecret.Attach(s, login, null, id, now, AgentKind.Claude)));
Do("5 sign-in elsewhere, person known", s => ProviderAccountSecret.Attach(s, login, new("login-2", null, null), null, now, AgentKind.Claude));
var file = ProviderAccountSecret.Read(JsonSerializer.Deserialize<Dictionary<string, byte[]>>(File.ReadAllText(dir + "/before.json"))!, AgentKind.Claude).Files[id];
Console.WriteLine("old hub sees a login it could renew: " + (ClaudeCredentialFile.Read(file) is { IsBlank: false, RefreshToken: not null }));
