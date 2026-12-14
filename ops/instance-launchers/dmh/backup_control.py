"""Persisted daily backup scheduling and bounded worker process supervision."""
import datetime as dt
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

BACKUP_ZONE = dt.timezone(dt.timedelta(hours=8), 'UTC+08:00')
RETRY_SECONDS = 3600
MAX_ATTEMPTS = 3


def parse_time(value):
    if not isinstance(value, str):
        return None
    try:
        return dt.datetime.strptime(value, '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc)
    except ValueError:
        try:
            parsed = dt.datetime.fromisoformat(value)
            return parsed if parsed.tzinfo is not None else None
        except ValueError:
            return None


def slot_start(now):
    """One daily window starts at 03:30 NAS time, including across midnight."""
    local = now.astimezone(BACKUP_ZONE)
    start = local.replace(hour=3, minute=30, second=0, microsecond=0)
    if local < start:
        start -= dt.timedelta(days=1)
    return start


def next_run(now, latest, state):
    start = slot_start(now)
    next_slot = start + dt.timedelta(days=1)
    successful = parse_time(latest.get('createdAt'))
    if successful is not None and successful >= start:
        return next_slot
    if state.get('slot') != start.date().isoformat():
        return max(now, start)
    attempts = state.get('attempts', 0)
    if not isinstance(attempts, int) or attempts < 0:
        raise ValueError('Invalid backup attempt counter')
    if attempts >= MAX_ATTEMPTS:
        return next_slot
    last_attempt = parse_time(state.get('lastAttemptAt'))
    if attempts and last_attempt is None:
        raise ValueError('Invalid backup attempt timestamp')
    return max(now, start, last_attempt + dt.timedelta(seconds=RETRY_SECONDS)) if last_attempt else max(now, start)


def read_json(path):
    try:
        value = path.read_text()
    except FileNotFoundError:
        return {}
    result = json.loads(value)
    if not isinstance(result, dict):
        raise ValueError('Backup state must be an object')
    return result


class BackupController:
    def __init__(self, destination=Path('/home/xbugs/dsh/users/dmh/backups'), source=Path('/home/xbugs/dsh/users/dmh/harness'),
                 script=None, total_timeout=900, sqlite_timeout=300,
                 terminate_grace=5, timeout_grace=5, log=None):
        self.destination = Path(destination).resolve()
        self.source = Path(source).resolve()
        self.script = Path(script) if script else Path(__file__).with_name('backup.py')
        self.total_timeout = total_timeout
        self.sqlite_timeout = sqlite_timeout
        self.terminate_grace = terminate_grace
        self.timeout_grace = timeout_grace
        if total_timeout <= 0 or sqlite_timeout <= 0 or terminate_grace < 0 or timeout_grace < 0:
            raise ValueError('Backup time limits must be positive')
        self.state_path = self.destination / 'schedule-state.json'
        self.log = log or (lambda obj: print('DSH backup: ' + json.dumps(obj, ensure_ascii=False), flush=True))

    def _save_state(self, state):
        self.destination.mkdir(parents=True, exist_ok=True)
        if self.state_path.is_symlink():
            raise ValueError('Backup schedule state must not be a symlink')
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode='w', prefix='.schedule-', suffix='.tmp',
                                             dir=self.destination, delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(state, stream, ensure_ascii=False)
                stream.write('\n')
                stream.flush()
                os.fsync(stream.fileno())
            # Both resolved paths are confined to the configured backup directory.
            if temporary.parent.resolve() != self.destination or self.state_path.parent.resolve() != self.destination:
                raise ValueError('Unexpected backup schedule path')
            temporary.replace(self.state_path)
        finally:
            if temporary is not None and temporary.exists():
                if temporary.parent.resolve() != self.destination:
                    raise ValueError('Unexpected schedule temporary path')
                temporary.unlink()

    def record_attempt(self, now):
        state = read_json(self.state_path)
        slot = slot_start(now).date().isoformat()
        attempts = state.get('attempts', 0) if state.get('slot') == slot else 0
        if not isinstance(attempts, int) or attempts < 0 or attempts >= MAX_ATTEMPTS:
            raise ValueError('Backup attempt budget exhausted or invalid')
        state = {'slot': slot, 'attempts': attempts + 1, 'lastAttemptAt': now.isoformat()}
        self._save_state(state)
        return state

    def _terminate(self, worker):
        if worker.poll() is not None:
            return
        # start_new_session below makes this process group exclusively ours.
        try:
            os.killpg(worker.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            worker.wait(timeout=self.terminate_grace)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(worker.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            worker.wait(timeout=3)

    def execute(self, stop_event):
        command = [sys.executable, str(self.script), '--source', str(self.source),
                   '--destination', str(self.destination),
                   '--total-timeout', str(self.total_timeout),
                   '--sqlite-timeout', str(self.sqlite_timeout)]
        started = time.monotonic()
        worker = None
        with tempfile.TemporaryFile() as output:
            try:
                if stop_event.is_set():
                    return {'ok': False, 'error': {'type': 'Cancelled', 'phase': 'worker'}}
                worker = subprocess.Popen(command, stdout=output, stderr=output, start_new_session=True)
                while worker.poll() is None:
                    if stop_event.wait(0.2):
                        self._terminate(worker)
                        return {'ok': False, 'error': {'type': 'Cancelled', 'phase': 'worker'}}
                    if time.monotonic() - started >= self.total_timeout + self.timeout_grace:
                        self._terminate(worker)
                        return {'ok': False, 'error': {'type': 'Timeout', 'phase': 'worker'}}
                output.seek(0)
                lines = output.read(65536).decode('utf-8', errors='replace').splitlines()
                result = None
                for line in reversed(lines):
                    try:
                        value = json.loads(line)
                        if isinstance(value, dict):
                            result = value
                            break
                    except ValueError:
                        continue
                if worker.returncode == 0 and result and result.get('archive') and result.get('sha256'):
                    return {'ok': True, 'result': result, 'elapsedSeconds': round(time.monotonic() - started, 3)}
                return {'ok': False, 'error': (result or {}).get('error', {'type': 'WorkerExit', 'exitCode': worker.returncode})}
            finally:
                if worker is not None and worker.poll() is None:
                    self._terminate(worker)

    def run(self, stop_event):
        """Wait in a daemon thread; persist attempts before starting each worker."""
        announced = None
        while not stop_event.is_set():
            try:
                now = dt.datetime.now(dt.timezone.utc)
                scheduled = next_run(now, read_json(self.destination / 'latest.json'), read_json(self.state_path))
                if announced != scheduled.isoformat():
                    announced = scheduled.isoformat()
                    self.log({'event': 'scheduled', 'nextAt': announced, 'zone': 'UTC+08:00',
                              'retrySeconds': RETRY_SECONDS, 'maxAttemptsPerDay': MAX_ATTEMPTS})
                wait = max(0, (scheduled - now).total_seconds())
                if stop_event.wait(wait):
                    return
                state = self.record_attempt(dt.datetime.now(dt.timezone.utc))
                result = self.execute(stop_event)
                state.update({'lastFinishedAt': dt.datetime.now(dt.timezone.utc).isoformat(),
                              'lastOutcome': 'success' if result['ok'] else 'failed'})
                self._save_state(state)
                self.log({'event': 'finished', 'attempt': state['attempts'], **result})
                announced = None
            except Exception as error:
                self.log({'event': 'controller-error', 'error': {'type': type(error).__name__}})
                if stop_event.wait(RETRY_SECONDS):
                    return
