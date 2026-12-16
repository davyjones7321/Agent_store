"""Fabricated isolation probe for a disposable Kata release-test host."""

from pathlib import Path
import subprocess
import sys


marker = Path("/tmp/first-tenant")
assert not marker.exists()
if sys.stdin.buffer.read(int(sys.argv[-1])) == b"first tenant":
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"])
    marker.write_text(str(child.pid), encoding="ascii")
    child.wait()
else:
    print('{"outcome":"unsupported","reason_codes":["fresh_guest"]}')
