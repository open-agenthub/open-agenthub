using System.Text.Json; using AgentHub.Api.Models; using AgentHub.Api.Services;
// write: what the new hub stores. check: what it makes of the secret an old hub has written back.
var token = "sk-ant-oat01-" + string.Concat(Enumerable.Repeat("SETUP", 16)) + "-AA"; var now = DateTime.UtcNow; var path = args[1];
if (args[0] == "write") { var set = new ProviderAccountSet(); ProviderAccountSecret.Attach(set, ProviderAccountSecret.Bytes("{\"claudeAiOauth\":{\"accessToken\":\"a\",\"refreshToken\":\"r\",\"expiresAt\":1}}"), new("login-1", "one@example.com", null), null, now, AgentKind.Claude);
  var a = ProviderAccountSecret.StoreToken(set, null, "Team", ClaudeSetupToken.Create(token, new DateOnly(2027, 12, 1), DateOnly.FromDateTime(now)), now); File.WriteAllText(path, JsonSerializer.Serialize(ProviderAccountSecret.Write(set, AgentKind.Claude))); Console.WriteLine(a.Id); }
else foreach (var f in Directory.GetFiles(path, "after-*.json").Order()) { var set = ProviderAccountSecret.Read(JsonSerializer.Deserialize<Dictionary<string, byte[]>>(File.ReadAllText(f))!, AgentKind.Claude); var tokens = set.Accounts.Where(a => ClaudeSetupToken.ValueToMask(set.Files[a.Id]) == token).ToList();
  Console.WriteLine($"{Path.GetFileNameWithoutExtension(f)[6..],-46} token account: {(tokens.Count == 1 ? "kept, \"" + tokens[0].Label + "\"" : "LOST")}, accounts: {set.Accounts.Count}"); }
