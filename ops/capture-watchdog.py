"""Recover the Oracle capture process when only its heartbeat has gone stale."""
import json
import pathlib
import subprocess
import time


CAPTURE = pathlib.Path('/var/lib/qzss-ops/capture-status.json')
RESTART_STAMP = pathlib.Path('/var/lib/qzss-ops-watchdog/last-attempt')
STALE_SECONDS = 180
COOLDOWN_SECONDS = 900
DOCKER = '/usr/bin/docker'

SOURCE_PROBE = """
const socket = new WebSocket('ws://127.0.0.1:8080/');
const timer = setTimeout(() => process.exit(1), 6000);
socket.addEventListener('message', ({data}) => {
  const report = JSON.parse(data);
  if (report.type !== 'Heartbeat' && report.type !== 'ReceiverStatus') return;
  const fresh = report.type === 'Heartbeat'
    || (Number.isFinite(report.ageMs) && report.ageMs >= 0 && report.ageMs < 90000);
  if (!fresh || report.serial_connected !== true) return;
  clearTimeout(timer);
  process.exit(0);
});
socket.addEventListener('error', () => process.exit(1));
"""


def capture_is_fresh(snapshot, now):
    try:
        oracle = snapshot['sources']['oracle']
        ages = (now - snapshot['at'] / 1000, now - oracle['lastHeartbeat'] / 1000)
        return oracle['connected'] is True and all(0 <= age < STALE_SECONDS for age in ages)
    except (KeyError, TypeError):
        return False


def read_snapshot(path):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        return {}


def source_is_receiving():
    result = subprocess.run(
        [DOCKER, 'exec', 'qzss-server-review', 'node', '-e', SOURCE_PROBE],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
    )
    return result.returncode == 0


def restart_if_needed(now, capture, stamp, probe, restart):
    if capture_is_fresh(read_snapshot(capture), now):
        return False
    try:
        last_attempt = float(stamp.read_text())
    except (FileNotFoundError, ValueError):
        last_attempt = 0
    if now - last_attempt < COOLDOWN_SECONDS or not probe():
        return False
    # A late heartbeat can arrive during the independent probe.
    if capture_is_fresh(read_snapshot(capture), time.time()):
        return False
    temporary = stamp.with_suffix('.tmp')
    temporary.write_text(str(now))
    temporary.replace(stamp)
    print('Oracle source receives fresh heartbeats, but capture is stale; restarting qzss-ops.', flush=True)
    restart()
    return True


def restart_capture():
    subprocess.run([DOCKER, 'restart', '--timeout', '15', 'qzss-ops'], check=True, timeout=35)


if __name__ == '__main__':
    restart_if_needed(time.time(), CAPTURE, RESTART_STAMP, source_is_receiving, restart_capture)
