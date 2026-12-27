# Tests and proofs

`AgentHub.Api.Tests`, `ArtifactRenderer.Tests` and `helm` are suites that run in CI. A folder ending
in `Proof` shows one change working against real parts: a real browser, hub, CLI or cluster. Each has
a README with its rig. Except for the ones named in `.github/workflows`, they are run by hand.

## Which interface a browser proof belongs to

The redesign (#783, 1.40) moved much of what these scripts click. A proof is evidence for one change
at one time, so the scripts whose subject is gone stay as they were. Run them on the release they
belong to; the newest commit of the folder says which. Changing them until they pass would leave a
green script that no longer shows what its README says.

**Work with 1.40**, all run on a real hub or, where the README says so, with fixed answers:
`CompanionPaneOverflowProof`, `FileSecretValueProof`, `InlineProjectProof`, `InlineSecretProof`,
`OnboardingProof/templates.cjs`, `SecretNamesProof`, `SessionResourcesProof`, `SessionSectionsProof`,
`ThemeProof` and everything in `UiRedesignProof`.

**Changed for 1.40 but not run since**, because their rigs need more than was at hand:
`ComposerDefaultsProof`, `ModelDiscoveryProof/browser-dialog.mjs`, `SecretLibraryProof` and the four
scripts in `SessionOrganizationProof`. Only their way into the app changed.

**Belong to an earlier release**, because what they measure or click does not exist any more:

| Proof | What is gone |
|---|---|
| `BrowserLayoutProof`, `SessionHeaderProof`, `WorkspaceFrameProof`, `WorkspaceRoomProof`, `WorkspaceSecretsProof` | the session header, the tabs over the panes and the bar as measured then |
| `TerminalDrawerProof`, `ConversationFindProof`, `QuestionToolProof/browser343.mjs` and `browser361.mjs` | the terminal as a drawer under the chat |
| `BrowserSpeechProof/access.mjs`, `DependencyAlertProof/browser-proof.cjs`, `ResumeReconnectProof`, `WorkspaceReconnectProof` | the switch between terminal and Workspace |
| `DeletedUsageProof/capture.mjs`, `ShareLinkRoleProof` | headings of the old pages |
| `SecretGrantsProof` | choosing secrets in the session view; that is in *Edit session* since #684 |
| `SharedListProof`, `SharedSessionListProof` | the old lists on Home and Sessions |
| `SalesDemoProof/demo` | the walkthrough recorded for the video, step by step |

A new proof that opens New task or Edit uses `new-task.cjs`, so that the next change of the form is
made in one place.
