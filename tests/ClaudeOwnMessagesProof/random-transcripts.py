import json,random,sys
random.seed(int(sys.argv[1])); N=int(sys.argv[2])
T=["Hello","", "  ","<command-name>/clear</command-name>","<command-name>/clear</command-name> why?","<command-name>/new</command-name>\n<command-message>new</command-message>\n<command-args></command-args>",
"<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>","<local-command-stdout>Set model to `Sonnet 5.5` and saved</local-command-stdout>","<local-command-stdout>Kept model as `Opus`</local-command-stdout>",
"<command-message>say-it</command-message>\n<command-name>/say-it</command-name>\n<command-args>hi</command-args>","<command-message>clear</command-message>\n<command-name>/clear</command-name>\n<command-args></command-args>","<bash-input>ls</bash-input>","<bash-stdout>x</bash-stdout><bash-stderr></bash-stderr>","<local-command-stdout></local-command-stdout>","<local-command-stdout>\u001b[2mCompacted\u001b[22m</local-command-stdout>",
"<task-notification>\n<task-id>a</task-id>\n<status>completed</status>\n<summary>Background command \"B\" completed (exit code 0)</summary>\n</task-notification>","<task-notification>\n<task-id>a</task-id>\n<status>killed</status>\n<summary>Task \"B\" was stopped by the user</summary>\n</task-notification>",
"This session is being continued from a previous conversation that ran out of context.","\n\n<pasted_content id=\"c629\">\n<bash-input>ls</bash-input>\n</pasted_content id=\"c629\">\n","/workspace/.agenthub/files/"+"a"*32+"/pic.png look","The agenthub-fleet plugin sent a message:\n[AgentHub message from agent \"x\" (a1)]\nHi","Hand over"]
O=[None,None,{"kind":"human"},{"kind":"human"},{"kind":"task-notification"},{"kind":"plugin"},{"kind":"channel"},{},"text",7]
def content(r):
  t=r.choice(T); k=r.random()
  if k<.6: return t
  if k<.9: return [{"type":"text","text":r.choice(T)} for _ in range(r.choice([1,1,2,3]))]+([{"type":"image","source":{}}] if r.random()<.2 else [])
  if k<.95: return [{"type":"tool_result","tool_use_id":"x","content":t}]
  return r.choice([None,7,{},[],[{"type":"file","source":{"path":"/w/.agenthub/files/"+"b"*32+"/a.png"}}]])
def line(r):
  ty=r.choice(["user"]*8+["attachment","attachment","system","system","assistant","queue-operation"])
  d={"type":ty}
  def m(k,v,p):
    if r.random()<p: d[k]=v
  m("isSidechain",False,.8); m("isSidechain",True,.03); m("timestamp","2026-12-31T17:%02d:00.000Z"%r.randrange(60),.8)
  if ty in("user","assistant"):
    d["message"]={"role":ty,"content":content(r)}
    o=r.choice(O)
    if o is not None: d["origin"]=o
    m("promptSource",r.choice(["typed","sdk","system"]),.5); m("isMeta",True,.08); m("turnOrigin","scheduled",.08); m("isCompactSummary",True,.06); m("isSynthetic",True,.06); m("agenthub_echo",True,.05)
    m("local_command_run",{"command":"compact","args":""},.05); m("promptId",r.choice(["p1","p2"]),.3); m("turnCompanion",True,.05)
  elif ty=="attachment":
    a={"type":"queued_command","commandMode":r.choice(["prompt","task-notification"]),"prompt":content(r)}; o=r.choice(O)
    if o is not None: a["origin"]=o
    if r.random()<.6: a["humanTurn"]=True
    d["attachment"]=a
  else:
    d["subtype"]=r.choice(["local_command","task_notification","compact_boundary"]); d["content"]=r.choice(T); d["summary"]="Background command \"B\" completed"; d["status"]="completed"
  return json.dumps(d)
for _ in range(N): print(json.dumps("\n".join(line(random) for _ in range(random.randrange(1,9)))))
