using AgentHub.Api.Controllers;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace AgentHub.Api.Tests;

public class DictationTests
{
    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("/audio/transcriptions")]
    [InlineData("file:///audio")]
    [InlineData("https://user@example.com/audio")]
    public void MissingOrInvalidEndpointDisablesCapture(string? endpoint)
    {
        using var config = new ConfigurationManager { ["Dictation:Endpoint"] = endpoint, ["Dictation:Model"] = "local" };
        Assert.Null(Dictation.From(config));
    }

    [Theory]
    [InlineData("", "false", "off")]
    [InlineData("", "true", "browser")]
    [InlineData("invalid", "true", "off")]
    [InlineData("https://example.com/audio/transcriptions", "true", "hub")]
    public void BrowserRequiresExplicitOptInAndNoEndpoint(string endpoint, string enabled, string expected)
    {
        using var config = new ConfigurationManager
        {
            ["Dictation:Endpoint"] = endpoint, ["Dictation:Model"] = "local",
            ["Dictation:BrowserSpeechRecognition"] = enabled
        };
        Assert.Equal(expected, Dictation.Mode(config));
    }

    [Fact]
    public void RequiresAnExplicitModelAndAllowsPrivateServiceWithoutKey()
    {
        using var config = new ConfigurationManager { ["Dictation:Endpoint"] = "https://example.com/audio/transcriptions" };
        Assert.Null(Dictation.From(config));
        config["Dictation:Model"] = "local";
        var target = Assert.IsType<Dictation>(Dictation.From(config));
        Assert.Equal("local", target.Model);
        Assert.Null(target.Key);
    }

    private static ConfigurationManager Order(string? order, string endpoint = "https://example.com/audio/transcriptions", string browser = "false") => new()
    {
        ["Dictation:Order"] = order, ["Dictation:Endpoint"] = endpoint, ["Dictation:Model"] = "local",
        ["Dictation:BrowserSpeechRecognition"] = browser
    };

    /// <summary>Both were configurable before the order existed, and then only the hub was used.</summary>
    [Theory]
    [InlineData(null, "https://example.com/audio/transcriptions", "true", "hub")]
    [InlineData(" ", "", "true", "browser")]
    [InlineData("", "", "false", "")]
    [InlineData("", "invalid", "true", "")]
    [InlineData("browser,server", "https://example.com/audio/transcriptions", "false", "browser,hub")]
    [InlineData(" Browser , SERVER ", "https://example.com/audio/transcriptions", "false", "browser,hub")]
    [InlineData("server", "https://example.com/audio/transcriptions", "true", "hub")]
    [InlineData("browser", "https://example.com/audio/transcriptions", "false", "browser")]
    public void SourcesFollowTheOrderAndStayAsTheyWereWithoutOne(string? order, string endpoint, string browser, string expected)
    {
        using var config = Order(order, endpoint, browser);
        Assert.Equal(expected, string.Join(',', Dictation.Sources(config)));
    }

    [Theory]
    [InlineData("server,browser", "https://example.com/audio/transcriptions", "browser vendor")]
    [InlineData("browser,server", "", "Dictation:Endpoint")]
    [InlineData("browser,server", "invalid", "Dictation:Endpoint")]
    [InlineData("browser,browser", "", "twice")]
    [InlineData("browser,server,device", "https://example.com/audio/transcriptions", "device")]
    [InlineData("browser,", "", "known are")]
    public void AnOrderThatCannotWorkIsRefused(string order, string endpoint, string reason)
    {
        using var config = Order(order, endpoint);
        Assert.Contains(reason, Assert.Throws<InvalidOperationException>(() => Dictation.Sources(config)).Message);
    }

    /// <summary>The operator left the hub out: a request that sends audio there anyway finds nothing.</summary>
    [Fact]
    public async Task TheHubTakesNoAudioWhenTheOrderLeavesItOut()
    {
        using var config = Order("browser");
        var controller = new DictationController(config, null!);
        Assert.IsType<Microsoft.AspNetCore.Mvc.NotFoundResult>(await controller.Transcribe("de", default));
    }
}
