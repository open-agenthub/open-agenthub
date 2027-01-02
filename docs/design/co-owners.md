# Co-owners of sessions and projects

Proposed decision for #832. Design only. No permission changes ship with this record.
The inventory is pinned to [13ad18ff](https://github.com/open-agenthub/open-agenthub/tree/13ad18ff0127701ed9e6917f30d00bfdfa91ddc1).
Line numbers below refer to that tree.

## What can each person do?

Proposed rights for a signed-in person with just the role shown. Each column
covers only the sessions shared with that person.

| Action | Viewer | Collaborator | Co-owner | Creator |
|---|---|---|---|---|
| Read the conversation and view files | Yes | Yes | Yes | Yes |
| Type in the terminal, upload files and answer ordinary questions | No | Yes | Yes | Yes |
| Open a separate shell | No | No | Yes | Yes |
| See and change attached secrets in settings | No | No | Yes | Yes |
| See costs for shared work | No | No | Yes | Yes |
| Approve a command once in the app | No | No | Yes | Yes |
| Stop one unattended run (#1215) | No | Yes, signed in | Yes | Yes |
| Pause a session or disable future runs | No | No | Yes | Yes |
| Restart or adjust resources within limits | No | No | Yes | Yes |
| Invite a Viewer or Collaborator | No | No | Within scope | Yes |
| Start a new session in this project | No | No | No | Yes |
| Change the running account, add co-owners, transfer or delete | No | No | No | Yes |

A project role covers all its sessions. A role on one session covers just that
session. Anyone who can type in a terminal may see values available there.
The creator's account still pays for the work.

## What granting access means

The creator delegates management of one session or one project to a named person
or group. A project grant covers existing and future sessions while they belong
to that project. A session grant never gives access to sibling sessions or to
project settings. The confirmation shows the recipients, scope, number of
affected sessions, future inheritance and this warning before the person saves.

> Co-owners can open a shell, use signed-in websites, see and change attached
> secrets, and run work billed to you. Only grant this to people you trust
> with everything accessible inside these sessions.

The four product decisions are fixed. The original owner supplies the running
account, Git credentials and billing. Co-owners can see and change attached
secrets, see costs by project and session, and lose access when their grant or
membership ends. The acting person is always recorded separately. Here
“creator” means the single accountable owner until an explicit handover.

**Creator only.** Delete the project or session, transfer it, change its running
identity, grant or remove co-ownership, move a session between projects, export
or replace state, and create public links. Nobody can remove the creator through
sharing. Handover atomically installs one successor and ends the old delegation.
No last-owner election. Account deletion follows the existing administrative
transfer or deletion process. A copy receives no direct grants. Show inherited
access before moving or copying into a shared project.

## Three decisions for the product owner

1. **Edition.** Should named people and groups both require Enterprise?
   Recommend yes, using the existing sharing entitlement. Use the normal seat
   rules for each distinct human, without a seat per grant, project or group.
   Check entitlement on every use. Allow the creator to revoke even after
   expiry. Require confirmation to reactivate suspended grants.
2. **Groups reported only at sign-in.** Is a delay of up to five minutes
   after a token was issued acceptable? Recommend starting with locally
   managed groups and provider groups with live checks. Offer the bounded
   option below only if the owner accepts the delay.
3. **New sessions.** Should project co-owners be able to create sessions on
   their own accounts inside someone else's project? Recommend no for the
   first release. They can start their own session outside the project and
   share it separately. The project creator can start one inside it.

### When choosing a group

Show the source beside each group name. **Managed in AgentHub** is available
immediately. Removing a member takes effect when the change is saved.
For a provider with live membership checks, explain that the provider must
report the change before AgentHub can act. If groups come only from sign-in
tokens, keep those names visible but disabled for co-ownership. Explain why.

> Your sign-in provider sends group membership only at sign-in. AgentHub
> cannot check who has left. Choose a group managed in AgentHub or ask an
> administrator to enable live membership checks.

A middle option would allow a verified membership claim only until the first
of token renewal, expiry or five minutes after the token's **issue time**.
On renewal replace the old membership immediately, even across replicas.
Require matching identity, a trusted issue time and a current membership
snapshot on renewal. Replaying a token cannot extend the window. Without a
fresh token, close connections and suspend background access too. If the
provider repeats obsolete claims on renewal, this option cannot bound the
delay and must stay disabled. Show the following before granting.

> Membership is checked when sign-in renews. Someone who leaves may keep
> access for up to five minutes. If membership cannot be renewed in time,
> access stops until the person signs in again.

This works with more providers but permits a departed member to reveal a
secret during that window. It also interrupts long-lived sessions if renewal
cannot happen silently. Prefer live checks under the stated removal rule.

### Starting work in another person's project

Today **even a project Collaborator using their own account cannot create a
session in that project**. In `backend/Services/KubernetesSessionService.cs`
1754 and 2127–2130 creation checks the project against the creating account.
Duplication does the same at 1876. A
project share grants access to existing and future sessions, without changing
the project owner. Moving an existing session checks both owners too
(`backend/Controllers/SessionOrganizationController.cs` 41–42).

Keep that boundary for co-owners and explain it alongside the project actions.

> You can manage the sessions here. Ask the project creator to start a new
> one, or start one in your own project with your own account.

Allowing mixed ownership would require separate rules for project secrets,
signed-in servers, inherited access, deletion, attribution and what happens
to the new person's session when they leave. Never silently substitute the
project creator's account.

## Endpoint decision table

The first rows are the live connections and chat paths. The inventory below
them includes every HTTP action and MCP tool declaration in the two backend
trees, even ones that use an independent identity today. Each number points
to the attribute immediately above its action, including route aliases.
**Yes** allows the operation in scope with its normal validation. **Limited**
requires the restrictions in the row and this record. **No** gives no new
authority through co-ownership. A person's own account, existing shares,
administrator rights and independent workload identities keep their rules.
New actions default to No until reviewed.

| Entry point and line | Co-owner | Scope or reason |
|---|---|---|
| `backend/Program.cs` 944–952 shell check, 954 terminal, 961 dispatch, 975 user resolution, 1041 shell | Yes | Live read and write with the revocation protocol below. Attribute input to the person. |
| `backend/Program.cs` 1004 browser resolution, 1033 browser | Limited | Interact with this live profile, including its signed-in sites. No cookie, saved login or state export API. |
| `backend/Program.cs` 1070 events | Limited | Session events only. Revalidate each subscription. |
| `backend/Program.cs` 993 terminal, 1037 browser, 1074 events, 855 shared MCP | No | A link cannot carry or combine with this role. |
| `backend/Program.cs` 854 MCP | Limited | Authenticated caller and token scopes must allow each tool below. No new rights for a personal token by default. |
| `backend/Program.cs` 881, 886 catalogue gateway, 890, 895 session gateway | No | Keep existing integration identity. Never impersonate the creator to call a gateway. |
| `backend/Program.cs` 858, 868, 876–877, 901 | No | Discovery, disabled transport, controller registration, health and config grant no resource access. |
| `backend/Chat/Telegram/TelegramUpdateService.cs` 143, 173, 500, 556, 603–615 | Limited | Only the person's own verified delivery and reply. No use of the creator's linked chat. |
| `backend/Chat/Signal/SignalReceiveService.cs` 155, 212, 405 | Limited | Same rule for reactions and text. Never create a persistent approval rule. |
| `ee/backend/Slack/SlackSenderGate.cs` 53–80 and `ee/backend/Slack/SlackSocketModeService.cs` 249, 454–471, 595 | Limited | Verify the actual sender, current grant and prompt. Channel membership alone is insufficient. |
| `ee/backend/Sharing/SharedChatRelay.cs` 102–122, 201, 235 and `ee/backend/Sharing/SharedQuestions.cs` 161, 184 | Limited | Opt-in scoped copies, prepared text, exact replies and a single winner across channels. |
| `ee/backend/Sharing/SharedTelegramChat.cs` 25, `ee/backend/Sharing/SharedSignalChat.cs` 37, `ee/backend/Sharing/SharedSlackChat.cs` 69 | Limited | Recheck each target on send and edit. Do not send sensitive details to a group destination. |
| `backend/Files/AgentCallbackAuthorizer.cs` 15 and `backend/Controllers/InternalController.cs` 216 | No | A callback authenticates the workload only. Never return the token in a human response. |

### Where to apply the checks

These are proposed decisions, not a description of current rights. In
`backend/Controllers/SessionsController.cs` 95, 363 and 382 already resolve
shares for reads. Lines 429, 443, 469, 506, 533 and 544 use the caller as owner
for deletion, messages and approvals. Keep the deletion check. Resolve the
other operations explicitly. In `ee/backend/Sharing/ShareModels.cs` 176–180
file write and management differ, and 514–516 project terminal write, management
and shell access separately. Return action flags including delete and handover
instead of turning on every owner control through one management flag.
Enforce the same decisions server-side even with a stale client.

### Web sessions, projects and costs

| File and action at line | Co-owner | Scope or reason |
|---|---|---|
| `backend/Controllers/SessionsController.cs` 71 List · 75 PreviewSchedule · 91 Get | Limited | Return only accessible sessions and scoped fields. Preview timing without account details. |
| `backend/Controllers/SessionsController.cs` 105 CreateWithFiles · 117 Create · 141 Created · 149 Complete | No | Personal creation and start key. A project grant does not confer the right to create a workload billed to someone else. |
| `backend/Controllers/SessionsController.cs` 55 ClearContext · 87 ControlHistory · 315 Resume · 340 Pause | Yes | Pause or resume a non-scheduled session. Record who acted. |
| `backend/Controllers/SessionsController.cs` 236 UpdateRuntime · 250 PauseAndResumeRuntime · 273 ApplyResources | Limited | Restart with the approved runtime and saved resources within the creator’s quota. Keep save checks. |
| `backend/Controllers/SessionsController.cs` 156 Update · 303 CreateScheduleAgain · 330 Convert | Limited | Edit safe settings and schedule within existing limits. See the change rules below. |
| `backend/Controllers/SessionsController.cs` 214 SwitchGitPats | No | Selects a personal repository identity and can replace credentials in the running session. |
| `backend/Controllers/SessionsController.cs` 198 SwitchCredential · 224 Duplicate · 404 DownloadState · 411 UploadState · 426 Delete | No | Account, repository identity, copying state and destruction stay with the creator. |
| `backend/Controllers/SessionsController.cs` 291 ResyncSecrets | Limited | Refresh only the approved attachment set. |
| `backend/Controllers/SessionsController.cs` 360 Transcript · 375 Conversation · 440 Messages · 466 SendMessage · 502 PushMessage | Limited | Session history and local queue only. Attribute writes to the caller. No sibling lookup. |
| `backend/Controllers/SessionsController.cs` 530 PendingPermissions · 540 DecidePermission | Limited | See the pending request and decide once for this session. No persistent rule. |
| `backend/Controllers/ProjectsController.cs` 33 List · 62 Update | Limited | Scoped projection, edit project defaults only with a project grant. |
| `backend/Controllers/ProjectsController.cs` 40 Create · 109 Delete · 132 Keep | No | Personal creation, deletion and retention. |
| `backend/Controllers/SessionOrganizationController.cs` 25 GetOrder · 28 SetOrder · 37 Move | No | Ordering remains personal. Moving changes inherited access. |
| `backend/Controllers/ProviderSwitchController.cs` 27 Status · 31 Repositories · 35 Preview · 40 Start · 46 Retry · 53 Cancel | No | No provider change, handover, local archive, takeover or return link. |
| `backend/Controllers/SessionHandoverController.cs` 19 Preview | No | No provider change, handover, local archive, takeover or return link. |
| `backend/Controllers/SessionTransferController.cs` 46 RemoteStatus · 51 RemoteTakeLocal · 56 RemoteLocalArchive · 65 RemoteHandBack · 71 RemoteHandBackLink · 78 Status · 84 TakeLocal · 89 HandBackLink · 102 LinkDownload · 113 LinkUpload | No | No provider change, handover, local archive, takeover or return link. |
| `backend/Controllers/SessionCommandsController.cs` 16 Read | Yes | Use this workspace with existing file and command checks. |
| `backend/Controllers/WorkspaceDiffController.cs` 14 Read | Yes | Use this workspace with existing file and command checks. |
| `backend/Controllers/SessionTerminalAttachmentsController.cs` 20 Materialize | Yes | Use this workspace with existing file and command checks. |
| `backend/Controllers/SessionModelsController.cs` 25 Read · 61 Switch | Limited | Models of the configured account only. No account switch. |
| `backend/Controllers/NeedsYouController.cs` 29 Get | Limited | Only visible pending work. Recheck on action. |
| `backend/Controllers/UsageController.cs` 41 Session | Limited | Scoped session breakdown only, with project totals in a separate scoped view. |
| `backend/Controllers/UsageController.cs` 37 Sessions · 50 Summary · 55 Periods · 75 Limit · 82 SetLimit | No | Personal totals, limits and unrelated usage stay private. |

### Files, browser and requests

| File and action at line | Co-owner | Scope or reason |
|---|---|---|
| `backend/Files/SessionFilesController.cs` 41 Capabilities · 53 Reserve · 80 Upload · 103 Complete · 123 List · 135 Deletions · 144 Content · 230 Delete · 251 CancelUpload · 271 Presentation · 280 SetPresentation | Yes | Normal file rules, including quotas, reservations and delete checks. |
| `backend/Files/SessionFilesController.cs` 168 IssueStream · 196 Stream | Limited | Bind streams to actor and grant revision. Cancel outstanding reads on loss. |
| `backend/Files/StartFilesController.cs` 26 Status · 35 Retry · 44 WithoutMissing · 53 Upload | Limited | Manage only this pending set, including explicit omission of missing files. |
| `backend/Files/StartFilesController.cs` 108 Read · 120 Received | No | Runtime acknowledgement only. |
| `backend/Controllers/BrowserClipboardController.cs` 22 Downloads · 30 Arm · 31 Arm · 46 Dialog · 53 Paste · 60 Copy | Limited | Live session only. Downloads obey Files rules. No export of profile or cookie store. |
| `backend/Controllers/BrowserViewportController.cs` 23 Resize | Yes | Resize the existing view. |
| `backend/Controllers/BrowserUploadsController.cs` 15 List · 40 Decide | Limited | See deliveries and decide once for the named files and site. |
| `backend/Controllers/BrowserUploadsController.cs` 24 AllowSite · 31 Revoke | No | Standing site permissions stay with creator. |
| `backend/Controllers/DecisionsController.cs` 21 List · 29 Get · 38 History · 50 Answer | Limited | Visible requests only. Use prepared text and the existing single winner update. |
| `backend/Controllers/SecretRequestsController.cs` 54 List · 69 History · 80 Get · 92 Provide · 174 Refuse | Limited | Only this scope. Provide a scoped value or refuse. Never enumerate the creator’s vault. |
| `backend/Controllers/SecretsController.cs` 26 List · 33 Upsert · 41 Delete | No | These are personal routes. Use new scoped operations for attached values. |
| `backend/Controllers/McpServersController.cs` 40 List · 48 Create · 65 CreateFromApi · 97 Update · 116 Delete | No | Personal catalogue and credentials. Project settings may reference approved bindings only. |
| `backend/Controllers/WebhookTriggersController.cs` 43 List · 60 Create · 81 Delete | No | Personal trigger list, signing material and authority to launch new tasks. |

### Grants and existing shared routes

| File and action at line | Co-owner | Scope or reason |
|---|---|---|
| `ee/backend/Sharing/SharingController.cs` 35 ListSharedWithMe · 53 SharedChats · 57 SetMessages · 63 ResetMessages · 71 SharedProjects · 76 SetProjectMessages | Yes | Own incoming shares and own message preferences. |
| `ee/backend/Sharing/SharingController.cs` 81 List · 98 FindRecipient · 117 CreateUser · 146 UpdateUser · 176 DeleteUser · 205 ListGroups · 220 UpsertGroup · 235 DeleteGroup | Limited | See and manage subordinate named grants only within this scope. No self promotion. |
| `ee/backend/Sharing/SharingController.cs` 247 CreateLink · 276 UpdateLink · 307 DeleteLink · 328 SetMcpPolicy | No | Link management and changing the tool policy can expand exposure. |
| `ee/backend/Sharing/ProjectSharingController.cs` 29 List · 34 Upsert · 38 Delete · 53 FindRecipients | Limited | Project grant required. Same delegation limits as for sessions. |
| `ee/backend/Sharing/SharedBrowserClipboardController.cs` 23 Dialog · 30 Paste · 37 Copy | No | Link endpoints never inherit management rights. Existing token rules stand. |
| `ee/backend/Sharing/SharedSessionFilesController.cs` 23 Capabilities · 32 List · 41 Deletions · 48 Content · 70 Presentation | No | Link endpoints never inherit management rights. Existing token rules stand. |
| `ee/backend/Sharing/SharedSessionsController.cs` 19 GetSession · 32 GetTranscript · 52 GetConversation | No | Link endpoints never inherit management rights. Existing token rules stand. |
| `ee/backend/Sharing/SharedWorkspaceDiffController.cs` 18 Read | No | Link endpoints never inherit management rights. Existing token rules stand. |
| `backend/Controllers/RemoteShareLinkController.cs` 24 Read · 29 Send | No | Link endpoints never inherit management rights. Existing token rules stand. |
| `backend/Mcp/ShareLinkMcpTools.cs` 12 Read · 17 Send | No | Link endpoints never inherit management rights. Existing token rules stand. |

### Personal tokens and external tools

| File and action at line | Co-owner | Scope or reason |
|---|---|---|
| `backend/Controllers/RemoteController.cs` 67 Control · 77 ClearContext · 128 Get · 145 Transcript · 166 Update · 181 List · 252 SendMessage · 320 Pause · 337 Resume · 358 Convert | Limited | Caller token scope AND current grant. Use the same task controls, filters and attribution as the web app. |
| `backend/Controllers/RemoteController.cs` 94 Create · 194 Credentials · 211 AccountStatus · 229 SwitchCredential · 374 DownloadState · 385 UploadState · 402 Delete | No | No inherited personal, destructive or state transfer operations. |
| `backend/Controllers/RemoteReadController.cs` 47 Projects · 55 Project · 74 Conversation · 94 Messages | Limited | Filter each project, conversation and queue to the caller. |
| `backend/Controllers/RemoteReadController.cs` 63 McpServers | No | No personal server catalogue. |
| `backend/Files/RemoteSessionFilesController.cs` 31 List · 40 Content | Limited | Scoped reads with existing token limits. |
| `ee/backend/Sharing/RemoteSharingController.cs` 53 ListSharedWithMe · 62 List · 72 ShareWithUser · 84 UnshareUser | Limited | Same named grant rules and personal incoming list. |
| `ee/backend/Sharing/RemoteSharingController.cs` 101 CreateLink · 113 DeleteLink | No | No link management. |
| `ee/backend/Sharing/SessionSharingMcpTools.cs` 31 Share · 47 Unshare · 82 ListShares | Limited | Same named grant rules. |
| `ee/backend/Sharing/SessionSharingMcpTools.cs` 62 CreateLink | No | No link management. |
| `backend/Mcp/AgentHubMcpTools.cs` 36 UpdateSession · 226 PauseSession · 231 ResumeSession · 248 GetSession · 253 GetSessionLogs · 278 GetSessionTranscript · 302 ListSessions · 316 WaitForSession · 337 ClearContext · 351 ConvertSession · 448 ListAgents · 459 SendToAgent | Limited | Same field and action checks as the web app. Resolve names only in the caller’s accessible set. |
| `backend/Mcp/AgentHubMcpTools.cs` 51 CreateSession · 174 ListCredentials · 190 GetAccountStatus · 202 SwitchAccount · 389 TakeLocal · 418 HandBack · 436 DeleteSession | No | No creator identity, creation, transfer or deletion. |
| `backend/Mcp/SessionFileMcpTools.cs` 15 ListFiles · 24 ReadFile | Limited | Scoped reads with existing tool limits. |

### Workload identities

| File and action at line | Co-owner | Scope or reason |
|---|---|---|
| `backend/Controllers/InternalController.cs` 138 ClearContext · 205 CommitTrailer · 235 Status · 332 TurnStarted · 349 Notify · 409 ReportMcp · 437 ReportNotices · 457 ReportRepositorySettings | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/InternalController.cs` 479 ReportModel · 515 AgentState · 529 TerminalApproval · 550 QuestionState · 591 Resources · 609 ReportModels · 625 Usage · 649 AccountExhausted | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/InternalController.cs` 665 SetupTokenRefused · 679 ProviderCredentials · 714 Scrollback · 735 Transcript · 757 GetScrollback · 771 GetTranscript · 789 RequestPermission · 846 PermissionStatus | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/InternalController.cs` 868 OfferRepeat · 881 ExpirePermission · 908 McpPolicy · 919 AgentPolicy · 964 Skills · 984 ArtifactUrls · 998 ArtifactUrl · 1011 Spawn | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/InternalController.cs` 1106 Secrets · 1130 CreateSecretRequest · 1204 GetSecretRequest · 1218 ExpireSecretRequest · 1260 CreateDecision · 1271 GetDecision · 1281 CancelDecision · 1307 Children | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/InternalController.cs` 1318 Control · 1329 GetPeer · 1349 DeletePeer · 1372 ConvertPeer · 1391 AccountStatus · 1394 PeerAccountStatus · 1412 SwitchCredential · 1416 SwitchPeerCredential | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/InternalController.cs` 1449 ProjectAgents · 1583 SendMessage · 1661 InboxMessages | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/BrowserController.cs` 27 Start · 62 Status · 69 Blocked · 93 AskUpload · 102 UploadStatus · 111 CancelUpload · 120 DeliverUpload · 131 Download | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/BrowserController.cs` 146 Downloads · 154 PageTool · 179 Dialog · 186 Secret · 200 Stop | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/BrowserLeaseController.cs` 14 Download · 15 Download · 16 Download · 55 Values · 67 State | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Files/InternalSessionFilesController.cs` 51 Capabilities · 57 List · 69 DeleteFiles · 88 Materialize · 126 Reserve · 155 Upload · 184 Content · 200 Complete | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Files/InternalSessionFilesController.cs` 217 Presentation · 244 ProjectFiles · 296 ProjectFileContent | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/NetworkPortsController.cs` 32 RequestPort · 63 PortRequestStatus · 73 ExpirePortRequest · 82 ListPorts | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/SessionContainersController.cs` 30 Run · 40 List · 44 Logs · 52 Stop | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/OtelController.cs` 34 Metrics | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/GitWebhooksController.cs` 35 Deliver | No | Workload, integration or separate tool authentication only. No human delegation. |
| `backend/Controllers/SkillLibraryMcpController.cs` 44 Post · 76 Get · 94 SkillFile · 120 SkillBundle · 202 Import | No | Workload, integration or separate tool authentication only. No human delegation. |

### Independent account, library and administrative checks

| File and action at line | Co-owner | Scope or reason |
|---|---|---|
| `backend/Controllers/AccountController.cs` 32 Delete | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/AdminClaudeStateCleanupController.cs` 16 ProviderLogins · 26 Run | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/AdminController.cs` 41 Access · 69 GetOverview · 90 Diagnostics · 145 StartCheckout · 183 Activate · 197 OpenBillingPortal · 231 ClaimLicense · 279 Deactivate · 290 SetSeat | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/AdminHandoverController.cs` 21 Overview · 37 Preview · 47 Apply | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/AdminMcpServersController.cs` 42 List · 50 Create · 65 Update · 85 Delete | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/AdminRolesController.cs` 40 List · 50 SetRole · 84 Audit | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/AdminSessionStorageController.cs` 18 Preview · 25 Apply | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/AgentsController.cs` 22 GetAllowed | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/ApiTokensController.cs` 44 List · 49 Create · 66 Update · 75 Delete | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/ChatController.cs` 48 Me · 66 CreateTelegramLinkCode · 83 UpdateTelegram · 91 UnlinkTelegram · 112 UpdateSignal · 157 VerifySignal | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/CredentialsController.cs` 26 Store · 38 UpsertGitPat · 59 DeleteGitPat · 67 Status · 81 DeleteSubscription · 93 Accounts · 98 UpdateAccount · 113 AddSetupToken · 117 ReplaceSetupToken · 130 DeleteAccount | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/DictationController.cs` 66 Transcribe | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/GitController.cs` 33 Providers · 39 Connect · 48 Callback · 59 Disconnect · 67 Projects | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/ModelCatalogController.cs` 26 Read · 38 Refresh | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/OnboardingController.cs` 19 Get · 23 Put | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/RemoteGitController.cs` 35 Providers · 44 Projects | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/RepositorySettingsController.cs` 17 List · 23 Remember | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/SessionDefaultsController.cs` 12 Read · 17 Trailer · 23 SaveTrailer · 35 Save · 46 SaveRepositorySettings | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/SkillBrowserController.cs` 20 Libraries · 23 Browse | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/SkillsController.cs` 44 List · 54 Search · 72 Get · 86 Versions · 102 VersionContent · 120 Restore · 140 Create · 157 Update · 183 Delete | No | Existing personal, library or administrative authority only. |
| `backend/Controllers/SlackController.cs` 32 Me · 43 Update | No | Existing personal, library or administrative authority only. |
| `backend/Mcp/McpAuthorizationController.cs` 67 Register · 145 Authorize · 146 Authorize · 302 Exchange | No | Existing personal, library or administrative authority only. |
| `ee/backend/Agents/AllowedAgentsAdminController.cs` 59 Get · 67 Put | No | Existing personal, library or administrative authority only. |
| `ee/backend/Library/LibraryController.cs` 46 ListUsers · 58 GetSettings · 65 SetSettings · 76 GetShares · 85 SetShares | No | Existing personal, library or administrative authority only. |
| `ee/backend/Usage/UsageAdminController.cs` 67 ListLimits · 76 SetLimit · 85 DeleteLimit · 99 ListGroups · 109 SetGroupRole · 154 CreateGroup · 171 DeleteGroup · 201 ListMembers · 217 MemberCandidates · 232 AddMember · 250 RemoveMember | No | Existing personal, library or administrative authority only. |

## Authority and compatibility

Use a **CoOwner role in the existing sharing resolver**, backed by separate
session and project grant tables. Each row has a resource foreign key, creator,
typed subject (person or group), immutable grant ID, issuer and grant time.
Enforce uniqueness per resource and subject. Regenerate the ID on regrant.
Cascade on resource deletion, remove grants on account or group deletion and
invalidate them inside the handover transaction. Check the current resource
owner and current project on every lookup, including after a move.

Extend `ee/backend/Sharing/SessionAccessService.cs` 76–87 and
`ShareModels.cs` 109–136. Keep the creator branch and licence gate. Return
actor, execution owner, scope, contributing grants and revision. Authorize a
specific operation on a specific resource before using an owner-keyed service.
Recheck the same facts under the lifecycle lock or in the conditional write
before committing. A missing dependency denies delegated access. An operation
must have its own applicable grant. For example, a project Viewer with a
session CoOwner grant cannot edit the project. Enforce existing tool restrictions
independently. Do not equate terminal write access with management.

Rejected an owner array because a run needs one unambiguous account, bill and
transfer target. Rejected adding another value directly to the existing rows.
`ee/backend/Sharing/SessionShareStore.cs` 33–36, 120–124, 143–147 and 161–164
constrain their roles. Old readers and replacement writes understand only the
two current roles. A separate table also keeps an independent Viewer grant
intact when management ends. No synthetic Collaborator or owner rows.

Roll out readers, grant cleanup and revocation support first. Keep writes and
use disabled until every serving replica and background worker supports the
protocol. An old binary cannot attest to its absence. Require an explicit
operator enablement after rollout, with deployment checks that fence old
writers and drain old sockets before enabling. During a mixed deployment
old servers see no delegated grants, new servers deny management until enabled,
and unsupported clients get an update message. Before rollback disable and
invalidate grants, drain delegated operations and sockets, then admit old
writers. Do not revive grants automatically after rollback. Test old and new
hubs against one database, including old owner moves and deletion.

## What changes can reach the creator's account

### Stopping costs while the creator is away

**Dependency on #1215.** The Stop run row assumes [#1215](https://github.com/open-agenthub/open-agenthub/pull/1215)
at `a63d679a`, outside the pinned inventory. In that revision,
`backend/Controllers/RunStopController.cs` 21–32 permits the creator and
named Collaborators to stop one autonomous task or one occurrence of a routine.
Preserve both and add co-owners to the same checks at preview and confirmation.
A share link never qualifies. Stopping one run does not grant permission to
pause the session or change its schedule.

A co-owner can **pause a session, stop the current run and disable a
schedule** without waiting for the creator. Deletion is never required.
Show whether work is still running and when another run could start.
Stopping a single run leaves the schedule on. Disabling future runs leaves
an already running job alone. Offer both actions together and report the
outcome of each, including a job that started during the change. Neither
action reverses charges already incurred or removes stored data.

These are proposed controls. Today Pause explicitly rejects scheduled
sessions (`backend/Services/KubernetesSessionService.cs` 2841–2842).
Persist suspension under the lifecycle lock, suspend the scheduler and
preserve it through edits, repair and recovery. Confirm the scheduler state
before reporting success. Re-enabling requires a fresh grant and quota check.
Test a simultaneous start, a failed suspension and a restart while disabled.

### Restart and identity boundaries

- **Runtime and resources.** Restarting or applying saved CPU and memory
  settings can recover a stuck session without changing its account. Permit
  the configured runtime update and restart within the creator's existing
  limits. Check the creator's aggregate quota, installation limits and
  available capacity again when applying, even if the actor has higher
  limits. Never let the caller select an arbitrary image or bypass save
  confirmation. Show disruption and possible cost changes before applying.
  Preserve the existing refusal when a safe restart is unavailable
  (`backend/Controllers/SessionsController.cs` 236–289).
- **Git credentials.** SwitchGitPats selects from the creator's personal
  repository tokens and can install them in a live pod
  (`backend/Services/KubernetesSessionService.cs` 1331–1348). That can change
  which repositories are reachable and whose identity writes to them.
  Editing an attached value changes only that binding. It must never select
  a Git login, expose the personal token list or replace the credential
  used by the repository integration.
- **Settings and schedules.** Allow task text, title, model within the assigned
  account, pause, resume, schedule, run controls and resources within existing
  quotas. Converting a mode or rebuilding a schedule requires the same identity,
  project, bindings and restrictions. Forbid auto-delete, widening network or
  browser permissions, changing billing, attaching another personal account,
  replacing repository credentials or adding a new webhook. Check every field
  in bulk updates and reject the whole change if one field is forbidden.
  Include before and after timing, actor and affected runs in the audit.
  A scheduled run continues under the creator after removal. Preserve the
  edit history and let the creator disable future runs directly.
- **Sharing.** Co-owners can manage named Viewer and Collaborator grants
  within scope up to the creator's policy. Keep creator-issued grants and
  higher roles protected. Bind delegated shares to the issuing grant and
  membership, so they cannot outlive that authority. Reject self-grants
  including through groups. No new links. Show the effective remaining
  rights when another independent grant survives.
- **Usage.** Add a scoped read that joins authorized resource IDs to usage
  before aggregation, grouping by project and session. Include dates, tokens
  and costs. Do not expose personal limits, payment data, other projects,
  historical account totals or deleted sessions through a retained billing
  row. Invalidate cached totals on changes to scope. Leave owner attribution
  and seat accounting independent of who pressed Start.
- **Credentials and tools.** Show only the configured account name and type.
  An already attached MCP server can act with the creator's sign-in. Show that
  capability in the grant confirmation and enforce the existing tool policy.
  Co-owners can disable a binding or select among explicitly delegated ones.
  Only the creator can authorize a new login, change an authenticated server's
  destination, headers or command, or widen policy. Personal MCP, Git and
  skill libraries remain separate. Existing sessions keep their browser
  profile. A co-owner can act on its signed-in pages. No separate API for
  saved logins, browser-only site grants, cookie export or profile migration.

## Attached secrets and the real boundary

Resolve the attachment by scope, attachment ID and revision on the server
for every list, reveal, replace, add or detach. Include project bindings
effective for a session, values supplied through secret requests and later
additions by authorized people. Exclude unrelated personal secrets, provider
tokens, callback tokens and credentials merely used by an integration.
The creator's personal catalogue never becomes searchable. Keep browser-only
values out of the session pod. A human reveal is a separate, explicit,
audited action for an attached secret. Do not put its value in list results,
notifications, transcripts, caches, audit logs or agent responses.

For a shared backing value, use a scoped replacement with a new version.
A session-only change shadows an inherited binding locally. A project change
shows the affected sessions before confirmation and changes only that project.
Never edit the personal source or another project's uses as a side effect.
New values belong to the resource and survive the contributor leaving.
Preserve existing delivery and restart requirements. Record actor, effective
grant, scope, attachment, old and new version IDs, time and outcome, never
values or value hashes. Audit reveals, replacements, detachments, changes of
access and decisions. Keep audit history available to the creator.

### What follows a session when it moves

A value set for a session belongs to that session. Replacing an inherited
value creates a session attachment of its own. It still wins by name if
the creator removes the project binding, moves the session or moves it back.
An inherited value without a local replacement leaves with its project.

Detaching locally removes any session attachment and records the name as
excluded for this session. Keep that exclusion across project changes and
changes to the project's binding, even if a different secret has the same
name. Only explicit reattachment in the session clears it. Reattaching the
project binding uses the current project's current value. Never restore an
old local value silently.

Before a move from P to Q show the creator three lists by name, never value.

| Stays with the session | Comes from Q | Goes with P |
|---|---|---|
| Local values, including replacements, and names kept detached | Q bindings without a local value or exclusion | Inherited P bindings with no local replacement |

For the same inherited name with a different source show both the departing
and incoming binding. Check name and file path conflicts before committing.
Require confirmation again if either project's bindings or the session
revision changed. Test P to Q and back, removal at P, replacement, local
detach and explicit reattachment at Q. Check the effective set in both
the running session and its next start.

**Trust boundary.** A shell can read files and environment values available
to its process and use any reachable signed-in tools. Terminal output, saved
state and an authenticated website can disclose information too. UI filtering
cannot confine someone with that access. The enforceable boundary is which
values and capabilities enter the workspace in the first place. Before enabling
the role, verify the workspace contains only intended capabilities. If ambient
workload authority exceeds the promised scope, isolate it or withhold the
grant. Never promise recovery of a previously copied value. Recommend rotation
and ending external sign-ins when removing a trusted operator.

## Chats, decisions and agents

- Keep personal chat links and routing private. Deliver opt-in copies only
  to a currently verified recipient. Check licence, current grant, identity,
  destination and prompt reference before each send, edit and answer. Use
  existing masking and exact reply rules. A stale button receives a neutral
  refusal. No secret reveal or replacement by chat. Previously sent text can
  remain in the chat.
- Permit one-time allow or deny for session commands and one answer to a
  decision or supported question. Keep standing rules creator-only. Bind the
  response to the current session, launch and prompt. Use the same conditional
  claim across web and chats and record the actual person. Never send the
  answer twice. Preserve lower roles' existing independent permissions.
- For human callers, filter `agents_list` before title matching, pagination
  or counts. For `agent_send`, resolve each destination independently. Do
  not grant access to peers through the sender's project or imply a read
  receipt. Keep normal priority across owners. Priority and interruption
  require direct control of the destination through an authorized surface.
- For the running agent, `InternalController.cs` 1011, 1307–1449 and
  1583–1661 continue to use workload identity. A co-owner's personal grants
  never flow into the pod. Review peer discovery, child control, account
  switching and signed-in tools as part of the workspace boundary above.
  The callback is neither a human session nor evidence of which person typed
  a command. Keep actor attribution on the authenticated input path.

## Leaving and revocation

Give each continuous membership its own ID for the person, group and
membership source. Keep that ID on an unchanged refresh. Bind derived shares,
chat receipts, buttons, streams and pending actions to both the grant ID
and the issuing member's membership ID. When one member leaves, retire
only that person's period and its derivatives. Keep the group grant and
other members' periods intact. A returning member starts with a new ID.
Old buttons and downstream invitations stay retired even if the group
grant never changed. Never reassign them to a surviving independent grant.
Test two members, one leaving and returning, with two replicas. A gap in
verified membership must end delegated access until it can be verified again.

**Guide wording for the proposed role.** If your sign-in provider never
reports that someone left and rejoined between checks, AgentHub cannot
tell that their membership was interrupted.

1. On a committed removal, membership loss, expiry, project move, transfer or
   licence loss, invalidate the grant revision and all derived receipts,
   permissions, delegated shares and streams. Re-evaluate independent grants.
   Require a fresh connection even on downgrade. Deny new operations immediately
   once the hub knows, including pending actions at their final authorization
   check. A completed external action cannot be recalled.
2. Publish the change to every replica after commit. Close terminal, shell,
   browser, event and file streams, cancel queued deliveries and invalidate
   cached projections. Clear revealed values, forms and session data in open
   pages. Revalidate on reconnect, tab restore and before showing cached
   views. Never store revealed values offline. A disconnected page or a
   screenshot cannot be remotely erased.
3. Require fresh authorization for input and a short renewable authorization
   lease for output. Target at most two seconds to close a missed notification,
   including idle sockets. On timeout or lookup failure stop forwarding.
   This is proposed work. The browser check currently waits two seconds
   (`backend/WebSockets/BrowserProxy.cs` 85), events use 30 seconds
   (`SessionEventSocket.cs` 24), and terminal admission alone is insufficient
   (`backend/Program.cs` 970–980). Do not rely on the client to disconnect.
4. Local group removal is known at database commit. Provider removal is
   observable only when the source reports it. Today refresh defaults to
   300 seconds on the next request, retry to 60 seconds, stale retention to
   60 minutes and userinfo timeout to five seconds
   (`ee/backend/Identity/GroupSource.cs` 36–44 and [group source rules](../enterprise-groups.md)).
   Token claims may remain unchanged until token renewal. Five minutes is
   **not** an upper bound. For delegated management require a fresh authoritative
   check on grant use and renewable membership for open connections. Deny on
   failure, never use stale fallback. Withhold provider group grants by default
   where only token claims are available. Background chats must also stop if
   freshness cannot be established. Provider propagation delay remains outside
   the hub's control.

## Delivery order

1. Add the disabled grant schema, role resolver, creator invariants, audit and
   rollout checks. Prove mixed versions, independent grants, licence loss,
   transfer and concurrent changes with two hubs and PostgreSQL.
2. Implement revocation, short leases, group freshness and workspace isolation
   checks before any grant can be used. Test open and idle connections, a missed
   notification, sign-out, provider outage and membership loss.
3. Add creator grant management and read-only scoped projections including
   cost breakdowns. Verify filtering before totals and project inheritance.
4. Add scoped secret operations and audit with tests for shared sources,
   concurrent detach, old versions, requests and private catalogue separation.
5. Add terminal, shell, browser and Files, then task and schedule management
   including durable suspension and active run stop, with creator-only field tests on web, remote and MCP paths.
6. Add approval, decision, chat and fleet paths with two-replica claim and
   revocation tests. Keep unsupported channels denied. Complete the grant
   warning, access review and user guide, obtain independent review on a
   different model, then enable only after the rollout conditions hold.
