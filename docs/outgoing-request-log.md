# The log and outgoing requests

The HTTP client factory writes no address of an outgoing request into the hub's log (#1163).

An address can be a credential: whoever knows a webhook's address can call it, and some services take their key in the
path. It can also contain a person's data. More people may read the log than may know these, and copies of it travel.

`OutgoingRequestLog` replaces the factory's loggers for all of its clients. It writes one line, at level
Information, for each request that failed: the method, the host, and the status or the kind of error.
An answer below 400 writes nothing.

```
POST request to hooks.example.com was answered with 404
GET request to 10.0.0.7 failed: ConnectionError
```

The clients of the cluster and of the object storage do not come from that factory. They have their own libraries, which
write nothing into the hub's log by themselves.

Callers that have more to say, such as which session or file it was about, write their own line as before. What they
write is their own responsibility: a caller must not put an address into it.

**A new client needs nothing.** `ProgramContainerResolveTests` sends a request through every client that has options
of its own in `Program.cs`, and through the default that all others get. It fails when one of them writes the path.

## Rejected

- **Switching the loggers off client by client.** That was the rule before, and a client without the call wrote every
  path without anybody noticing.
- **No line at all.** Several callers treat a failed request as "nothing there", for example a pod that is gone. The
  factory's log was then the only place that showed it.
- **Hiding the path by a log level or a filter in the configuration.** Somebody who raises the level to look for a
  problem gets the addresses back.
- **Masking known secrets in the path.** The hub does not know all of them, and a person's data has no pattern.
