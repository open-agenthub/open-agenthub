"""Cuts a recording of record.mjs down to the lines and fields the transcript reader looks at."""
import json, re, sys

KEEP = ('type', 'subtype', 'timestamp', 'isSidechain', 'isMeta', 'isCompactSummary', 'origin', 'promptSource', 'turnOrigin', 'message', 'content', 'commandRun')
def clean(value):
    if isinstance(value, dict): return {k: clean(v) for k, v in value.items() if k not in ('usage', 'id', 'runId', 'signature')}
    if isinstance(value, list): return [clean(v) for v in value]
    # Paths of the machine it was recorded on.
    return re.sub(r'/[^\s"<>]*/(tasks/[^\s"<>]+|[^/\s"<>]+\.jsonl)', r'/recorded/\1', value) if isinstance(value, str) else value
for line in open(sys.argv[1]):
    row = json.loads(line)
    queued = row.get('attachment') or {}
    if row.get('type') == 'attachment':
        if queued.get('type') != 'queued_command': continue
        out = {'type': 'attachment', 'timestamp': row.get('timestamp'), 'attachment': clean({k: queued[k] for k in ('type', 'prompt', 'commandMode', 'origin', 'humanTurn') if k in queued})}
    elif row.get('type') in ('user', 'assistant') or row.get('type') == 'system' and row.get('subtype') != 'turn_duration':
        out = clean({k: row[k] for k in KEEP if k in row})
    else: continue
    text = json.dumps(out, ensure_ascii=False)
    if len(text) < 6000: print(text)
