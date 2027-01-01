"""Run only with the isolated BrowserPopoutProof runtime."""
import os
from pathlib import Path
import signal
import subprocess
import time

root = Path(__file__).resolve().parents[2]


def listeners():
    result = set()
    for name in ('tcp', 'tcp6'):
        for row in Path('/proc/net', name).read_text().splitlines()[1:]:
            fields = row.split()
            if fields[3] == '0A':
                address, port = fields[1].split(':')
                if int(port, 16) in (5900, 5901, 6080, 6081, 6082, 9222, 9223):
                    result.add((name, address, int(port, 16)))
    return result


for child in ('x11vnc', 'websockify'):
    before = listeners()
    with subprocess.Popen(['bash', 'tests/BrowserPopoutProof/start-runtime.sh'],
                          cwd=root, start_new_session=True) as entry:
        try:
            for _ in range(120):
                added = listeners() - before
                ports = {port for _, _, port in added}
                if {6080, 6081, 6082, 9222, 9223} <= ports:
                    break
                assert entry.poll() is None
                time.sleep(.25)
            else:
                raise TimeoutError('runtime startup')
            print('runtime', sorted(added), flush=True)
            assert ports.isdisjoint({5900, 5901})
            if child == 'x11vnc':
                subprocess.run(['node', 'tests/BrowserPopoutProof/contract.mjs'], cwd=root, check=True, timeout=30)
            children = Path(f'/proc/{entry.pid}/task/{entry.pid}/children').read_text().split()
            pid = next(pid for pid in children if Path(f'/proc/{pid}/comm').read_text().strip() == child)
            os.kill(int(pid), signal.SIGKILL)
            assert entry.wait(timeout=55) != 0
            assert not (added & listeners())
            print(child, 'exit', entry.returncode, flush=True)
        finally:
            if entry.poll() is None:
                os.killpg(entry.pid, signal.SIGTERM)
