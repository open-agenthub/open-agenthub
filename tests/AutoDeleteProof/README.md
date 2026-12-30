# Auto-delete proof (#916)

`working.mjs`: does a session survive its own auto-delete time while its agent works, and is it deleted
after that? The real backend on PostgreSQL, the pinned Claude Code in the real `common/server.js` under
proot, and a mock model that has it run one command without any output. A second session stays idle. The
Kubernetes API is a stand-in that knows one pod, the working session's.

    ../PermissionPromptProof/build.sh <worktree>/agent-runtime $RIG/runtime
    createdb expiry
    BACKEND_DLL=<build>/AgentHub.Api.dll RUNTIME=$RIG/runtime PROOT=$RIG/proot PSQL=psql DB=expiry \
      WORK=$RIG/expiry AFTER=90 COMMAND=300 node working.mjs

PostgreSQL is expected on 127.0.0.1:54329. The rows are written directly, because the API refuses an
auto-delete time below five minutes. The sweep runs once a minute and waits two minutes after a start.

Expected: the idle session goes at the first pass after its time. The working one goes only when its time
has passed since the end of its command. Against a runtime without the reports the working one goes too.
