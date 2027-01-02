# The Signal service's image with the chart's settings

Proves an update of `chat.signal.image` and the way back ([docs/chat-relay.md](../../docs/chat-relay.md)) with the complete
images. `SignalServiceProof` covers what the hub and the service say to each other.

**signal-cli must never reach Signal from here.** It connects to the real server even without working DNS. Both scripts
therefore cut the network off first and show it with Java of the same image, with a run that has network as control. If
the block does not hold, they stop. The account is made up by `account.mjs`. Nothing registers, verifies or links.

```bash
# the images in Docker, every container with --network none
tests/SignalImageProof/docker.sh helm/open-agenthub bbernhard/signal-cli-rest-api:0.94@sha256:<digest>
# on a GitHub runner only: k3s, a volume with fsGroup, the pod network cut off by the firewall
K3S_VERSION=<version> tests/SignalImageProof/k3s.sh helm/open-agenthub <folder of the old chart> [<folder of the chart before this one>]
# which of the chart's settings an image does not bear: as root without restrictions first, then one more at a time
tests/SignalImageProof/steps.sh <image>
```

The old image must be one up to 0.100, which starts as root. Both scripts also show that the chart stops it with a message
and leaves the account unchanged (#1201).

`copy.sh` tests only the script that copies the account, with files in every state. It needs no image and runs in CI.

There is no workflow for the others. Run them again when the image moves: add a workflow with a push trigger for the branch, with
`contents: read` and without secrets, and remove it before the merge.

Not covered: signing in, sending and receiving, which need a registered number. "Opens the account" means that
signal-cli has read it and fails at the sign-in, because there is no network.
