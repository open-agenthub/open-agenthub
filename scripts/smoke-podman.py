#!/usr/bin/env python3
"""Exercise two Podman executions in a dedicated local AgentHub lab. Leaves one paused session."""
import argparse
import asyncio
import json
from pathlib import Path
import subprocess
import time
import urllib.request
import websockets


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--key-file', type=Path, required=True)
parser.add_argument('--port', type=int, default=8082)
args = parser.parse_args()
address = f'127.0.0.1:{args.port}'
headers = {'Authorization': 'Bearer ' + args.key_file.read_text().strip(), 'Content-Type': 'application/json'}


def api(path, body=None):
    req = urllib.request.Request(f'http://{address}/api/{path}', headers=headers,
                                 data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(req, timeout=100) as response:
        return json.load(response)


def podman(*cmd):
    return subprocess.check_output(['podman', *cmd], timeout=15, stderr=subprocess.DEVNULL, text=True).strip()


config = api('config')
if config['runtime'] != 'podman' or config['runtime'] not in config['supportedRuntimes']:
    raise RuntimeError('This drill requires the Podman driver')
for feature in ('scheduled', 'customImages', 'rootSessions', 'persistentWorkspaces',
                'browserSessions', 'sessionContainers', 'dynamicNetworkAccess'):
    if config['capabilities'][feature]:
        raise RuntimeError(f'Unsupported Podman capability advertised: {feature}')


def check_running(session):
    for _ in range(30):
        if any(s['id'] == session and s['runtime'] == 'podman' and s['phase'] == 'Running' for s in api('sessions')):
            break
        time.sleep(1)
    else:
        raise RuntimeError('No running session')
    uid = podman('pod', 'inspect', '--format', '{{.Id}}', 'session-' + session)
    podman('exec', 'agent-' + uid, 'test', '-w', '/workspace')
    return uid


async def terminal(session):
    async with websockets.connect(f'ws://{address}/ws/sessions/{session}/terminal', additional_headers=headers) as ws:
        if not await asyncio.wait_for(ws.recv(), timeout=12):
            raise RuntimeError('Empty terminal frame')


def pause(session, uid):
    if api('sessions/' + session + '/pause', {})['phase'] != 'Paused':
        raise RuntimeError('Session did not pause')
    if uid and (podman('secret', 'ls', '-q', '--filter', 'name=^agenthub-' + uid + '-') or
                podman('volume', 'ls', '-q', '--filter', 'label=agenthub.local/pod=' + uid) or
                (Path('/run/agenthub') / uid).exists()):
        raise RuntimeError('Session resources remain after pause')


session = api('sessions', {'title': 'Podman smoke', 'mode': 'interactive', 'agent': 'codex',
                           'authMode': 'subscription', 'gitPatIds': []})['id']
previous = None
for attempt in range(2):
    if attempt:
        api('sessions/' + session + '/resume', {})
    current = None
    try:
        current = check_running(session)
        if previous == current:
            raise RuntimeError('Resume reused the old pod')
        asyncio.run(terminal(session))
        previous = current
    finally:
        pause(session, current)
print('PASS: writable workspace, terminal, pause, resume, generation cleanup')
