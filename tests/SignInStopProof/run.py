"""Run each shipped entrypoint, watcher and PTY server with synthetic sign-ins."""
import http.server
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

SOURCE = Path(os.environ.get('PROOF_SOURCE', Path(__file__).resolve().parents[2] / 'agent-runtime'))


def value(agent, tag):
    fields = {'claude': {'claudeAiOauth': {'accessToken': tag, 'refreshToken': tag}},
              'codex': {'tokens': {'access_token': tag}},
              'cursor': {'accessToken': tag},
              'opencode': {'example': {'type': 'oauth', 'access': tag}}}
    return json.dumps(fields[agent]).encode()


def run(root, agent, case):
    received = []
    release = threading.Event()
    entered = threading.Event()

    class Hub(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def handle_request(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            if self.command == 'PUT' and self.path.endswith('-credentials'):
                received.append(body)
                entered.set()
                if case in ('blocked', 'busy') and len(received) == 1:
                    release.wait(12)
            self.send_response(204)
            self.end_headers()

        do_PUT = do_GET = do_POST = handle_request

    if agent == 'opencode':
        subprocess.run(['node', root / 'rt/opencode/managed-config.js', root / 'managed/opencode.json',
                        root / 'rt'], check=True, stdout=subprocess.DEVNULL)
    home = root / 'home'
    home.mkdir()
    secret = root / 'secrets' / agent / ('credentials.json' if agent == 'claude' else 'auth.json')
    secret.parent.mkdir(parents=True)
    secret.write_bytes(value(agent, 'initial'))
    binary = root / {'cursor': 'agent'}.get(agent, agent)
    binary.write_text('#!/bin/sh\nif [ ! -t 0 ] || [ "$1" = login ]; then exit 0; fi\ntouch "$HOME/started"\nexec sleep 75\n')
    binary.chmod(0o700)
    # A previous start must never be signalled. Use an impossible PID.
    pidfile = root / 'tmp/agenthub-auth-watcher.pid'
    pidfile.write_text('99999999')
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Hub) as hub:
        threading.Thread(target=hub.serve_forever, daemon=True).start()
        env = dict(PATH=f'{root}:{Path(shutil.which("node")).parent}:/usr/bin:/bin',
                   NODE_PATH=os.environ['NODE_PATH'], HOME=str(home), AGENTHUB_WORKDIR=str(home),
                   AGENTHUB_SESSION_ID='fixture', AGENTHUB_PORT='0', AGENTHUB_MODE='interactive', AGENTHUB_AUTH_MODE='subscription',
                   AGENTHUB_CALLBACK_TOKEN='fixture', AGENTHUB_CALLBACK_URL=f'http://127.0.0.1:{hub.server_port}',
                   AGENTHUB_SKILLS_MCP_ENABLED='0', NODE_OPTIONS='--max-old-space-size=1024')
        if case == 'endpoint':
            env.update(AGENTHUB_AUTH_MODE='customendpoint', AGENTHUB_MODEL_NAME='fixture',
                       AGENTHUB_MODEL_ENDPOINT_URL=env['AGENTHUB_CALLBACK_URL'])
        if case == 'key':
            env.update(AGENTHUB_AUTH_MODE='apikey', CODEX_API_KEY='fixture', OPENCODE_API_KEY='fixture', CURSOR_API_KEY='fixture')
        with (root / 'out').open('w') as log:
            child = subprocess.Popen(['bash', root / 'rt' / agent / 'entrypoint.sh'], cwd=home, env=env,
                                     start_new_session=True, stdout=log, stderr=log)
        try:
            until = time.monotonic() + 10
            while not (home / "started").exists() or "Agent server listening" not in (root / "out").read_text():
                if child.poll() is not None or time.monotonic() > until:
                    raise RuntimeError((root / 'out').read_text()[-1100:])
                time.sleep(.025)
            # The PTY child can run before the server has registered its stop handlers.
            time.sleep(.15)
            path = home / ('.' + agent) / ('.credentials.json' if agent == 'claude' else 'auth.json')
            if case in ('key', 'endpoint'):
                assert not pidfile.exists()
            else:
                assert path.read_bytes() == value(agent, 'initial')
            if case in ('renew', 'busy', 'blocked'):
                path.write_bytes(value(agent, 'renewed'))
            if case == 'busy':
                assert entered.wait(35)
                path.write_bytes(value(agent, 'latest'))
            start = time.monotonic()
            child.terminate()
            if case == 'busy':
                time.sleep(.25)
                release.set()
            zombie = False
            while child.poll() is None and time.monotonic() - start < 8:
                if pidfile.exists():
                    stat = Path('/proc') / pidfile.read_text().strip() / 'stat'
                    try:
                        zombie |= stat.read_text().rsplit(') ', 1)[1].startswith('Z ')
                    except FileNotFoundError:
                        pass
                time.sleep(.02)
            assert child.wait(timeout=2) == 0
            elapsed = time.monotonic() - start
            expected = [] if case in ('same', 'key', 'endpoint') else [value(agent, 'renewed')]
            if case == 'busy':
                expected.append(value(agent, 'latest'))
            print(agent, case, len(received), 'PUTs', round(elapsed, 2), 's', 'zombie seen' if zombie else '', flush=True)
            assert received == expected
            assert elapsed < (7 if case == 'blocked' else 3)
        finally:
            release.set()
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
            hub.shutdown()


def main():
    failed = []
    for agent in os.environ.get('PROOF_AGENTS', 'codex opencode cursor claude').split():
        for case in sys.argv[1:] or ['renew', 'same', 'key', 'endpoint', 'blocked', 'busy']:
            if (agent, case) in [('claude', 'key'), ('cursor', 'endpoint')]:
                continue
            with tempfile.TemporaryDirectory() as name:
                root = Path(name)
                (root / 'tmp').mkdir()
                # Isolate all image paths from the session running this proof.
                for part in ('common', agent, 'claude/hooks', 'sessions', 'files', 'skills', 'network', 'browser'):
                    for src in (SOURCE / part).glob('*'):
                        if src.suffix not in ('.js', '.mjs', '.sh', '.json') or not src.is_file():
                            continue
                        dst = root / 'rt' / part / src.name
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        text = src.read_text()
                        for old, new in (('/tmp/', 'tmp/'), ('/etc/opencode/', 'managed/'), ('/opt/agenthub/session-agent', 'rt'),
                                         ('/opt/session-agent', 'rt'), ('/secrets/', 'secrets/'),
                                         ('/workspace/', 'home/')):
                            text = text.replace(old, str(root / new) + ('/' if new.endswith('/') else ''))
                        dst.write_text(text)
                        dst.chmod(0o700)
                try:
                    run(root, agent, case)
                except AssertionError as error:
                    print(agent, case, error.__traceback__.tb_next.tb_lineno, flush=True)
                    failed.append((agent, case))
    if failed:
        raise SystemExit(f'failed {failed}')


if __name__ == '__main__':
    main()
