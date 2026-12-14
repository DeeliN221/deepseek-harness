#!/usr/bin/env python3
"""Private, bounded per-file snapshots; SQLite uses its online backup API."""
import argparse
from contextlib import closing, contextmanager
import datetime
import fcntl
import gzip
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid

SKIP = {'node_modules', '.git', '__pycache__', 'cache', 'tmp', 'import-tmp'}
CHUNK_SIZE = 1024 * 1024
ARCHIVE_NAME = re.compile(r'dsh-\d{8}T\d{6}Z(?:-\d{6}-[0-9a-f]{12})?\.tar\.gz')


class BackupError(Exception):
    """A safe error description: never include source contents or OS messages."""

    def __init__(self, error_type, *, file=None, phase='setup', elapsed_seconds=0):
        super().__init__(f'{error_type} during {phase}')
        self.error_type = error_type
        self.file = file
        self.phase = phase
        self.elapsed_seconds = elapsed_seconds

    def as_dict(self):
        return {'ok': False, 'error': {
            'type': self.error_type, 'file': self.file, 'phase': self.phase,
            'elapsedSeconds': round(self.elapsed_seconds, 3)}}


class BackupCancelled(Exception):
    """Raised by CLI signal handlers so context managers can clean up."""


class _State:
    def __init__(self):
        self.started = time.monotonic()
        self.deadline = math.inf
        self.phase = 'validate'
        self.file = None

    def error(self, kind):
        return BackupError(kind, file=self.file, phase=self.phase,
                           elapsed_seconds=max(0, time.monotonic() - self.started))

    def check(self, sqlite_deadline=math.inf):
        now = time.monotonic()
        if now >= self.deadline:
            raise self.error('TotalTimeout')
        if now >= sqlite_deadline:
            raise self.error('SQLiteTimeout')


def seconds_until_daily_backup(destination=Path('/home/xbugs/dsh/users/dmh/backups'), now=None, interval=86400):
    """Schedule from the last successful archive so restarts do not defer it."""
    now = now or datetime.datetime.now(datetime.timezone.utc)
    try:
        latest = json.loads((Path(destination) / 'latest.json').read_text())
        last = datetime.datetime.strptime(latest['createdAt'], '%Y%m%dT%H%M%SZ').replace(
            tzinfo=datetime.timezone.utc)
    except (FileNotFoundError, KeyError, ValueError, json.JSONDecodeError):
        return 0
    return max(0, int((last + datetime.timedelta(seconds=interval) - now).total_seconds()))


@contextmanager
def _backup_lock(destination, state):
    state.phase = 'lock'
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(destination / '.backup.lock', flags, 0o600)
    with os.fdopen(fd, 'a') as lock:
        os.fchmod(lock.fileno(), 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise state.error('BackupLocked') from None
        try:
            state.check()
            yield
        finally:
            # Keep the inode: unlinking a lock permits a second lock on a new inode.
            fcntl.flock(lock, fcntl.LOCK_UN)


@contextmanager
def _temporary_file(destination, suffix):
    fd, name = tempfile.mkstemp(prefix='.dsh-backup-', suffix=suffix, dir=destination)
    os.close(fd)
    path = Path(name)
    try:
        yield path
    finally:
        path.unlink(missing_ok=True)


def _hash_stream(stream, state):
    digest = hashlib.sha256()
    while True:
        state.check()
        block = stream.read(CHUNK_SIZE)
        state.check()
        if not block:
            return digest.hexdigest()
        digest.update(block)


def _hash_file(path, state):
    with path.open('rb') as stream:
        return _hash_stream(stream, state)


def _copy_file(original, target, state):
    digest = hashlib.sha256()
    with original.open('rb') as src, target.open('wb') as dst:
        while True:
            state.check()
            block = src.read(CHUNK_SIZE)
            state.check()
            if not block:
                break
            dst.write(block)
            digest.update(block)
        state.check()
    return digest.hexdigest()


def _snapshot_sqlite(original, target, state, sqlite_timeout):
    deadline = time.monotonic() + sqlite_timeout
    state.phase = 'sqlite-backup'
    state.check(deadline)

    def progress(status, remaining, total):
        state.check(deadline)

    # Connection context managers commit/rollback but do not close connections.
    with closing(sqlite3.connect(original.as_uri() + '?mode=ro', uri=True,
                                 timeout=min(sqlite_timeout, 0.1))) as src:
        with closing(sqlite3.connect(target, timeout=min(sqlite_timeout, 0.1))) as dst:
            src.backup(dst, pages=256, progress=progress, sleep=0.05)
            state.check(deadline)
            state.phase = 'sqlite-integrity'
            interrupted = []

            def integrity_progress():
                try:
                    state.check(deadline)
                except (BackupError, BackupCancelled) as error:
                    interrupted.append(error)
                    return 1
                return 0

            dst.set_progress_handler(integrity_progress, 1000)
            try:
                with closing(dst.execute('PRAGMA integrity_check')) as check:
                    valid = False
                    for row in check:
                        state.check(deadline)
                        if row != ('ok',):
                            raise state.error('SQLiteIntegrityError')
                        valid = True
                    if not valid:
                        raise state.error('SQLiteIntegrityError')
            except sqlite3.Error:
                if interrupted:
                    raise interrupted[0] from None
                state.check(deadline)
                raise
            finally:
                dst.set_progress_handler(None, 0)
            state.check(deadline)


def _snapshot(source, root, state, sqlite_timeout):
    tree = root / 'dsh'
    tree.mkdir(mode=0o700)
    manifest = {}

    def walk_error(error):
        state.file = Path(error.filename).relative_to(source).as_posix()
        raise error

    for current, dirs, files in os.walk(source, followlinks=False, onerror=walk_error):
        state.check()
        current = Path(current)
        dirs[:] = sorted(d for d in dirs if d not in SKIP
                         and not d.startswith('node_modules.')
                         and not (current == source and d == 'migration-restart-backups')
                         and not (current / d).is_symlink())
        for name in sorted(files):
            original = current / name
            if original.is_symlink() or not original.is_file():
                continue
            # This full-text index is rebuildable and previously blocked backups.
            if (name == 'session-search.sqlite' or name == 'bootstrap-url.txt'
                    or name.endswith(('-wal', '-shm', '.lock', '.log', '.tmp'))):
                continue
            relative = original.relative_to(source)
            state.file = relative.as_posix()
            state.phase = 'copy'
            state.check()
            target = tree / relative
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with original.open('rb') as stream:
                sqlite = stream.read(16) == b'SQLite format 3\0'
            # Detect a damaged header in files explicitly named as SQLite databases.
            sqlite = sqlite or original.suffix.lower() in {'.sqlite', '.sqlite3'}
            if sqlite:
                _snapshot_sqlite(original, target, state, sqlite_timeout)
                state.phase = 'hash'
                digest = _hash_file(target, state)
            else:
                digest = _copy_file(original, target, state)
            target.chmod(0o600)
            manifest[state.file] = digest
    state.file = 'manifest.json'
    state.phase = 'manifest'
    state.check()
    with (root / 'manifest.json').open('w', encoding='utf-8') as stream:
        json.dump(manifest, stream, indent=2, sort_keys=True)
        stream.write('\n')
    (root / 'manifest.json').chmod(0o600)
    state.check()
    return manifest


class _CheckedReader:
    def __init__(self, stream, state):
        self.stream = stream
        self.state = state

    def read(self, size):
        self.state.check()
        block = self.stream.read(size)
        self.state.check()
        return block


def _create_archive(root, temporary, state):
    state.phase = 'archive'
    with tarfile.open(temporary, 'w:gz') as tar:
        for current, dirs, files in os.walk(root / 'dsh'):
            dirs.sort()
            state.file = Path(current).relative_to(root).as_posix()
            state.check()
            tar.add(current, arcname=state.file, recursive=False)
            for name in sorted(files):
                path = Path(current) / name
                state.file = path.relative_to(root / 'dsh').as_posix()
                state.check()
                info = tar.gettarinfo(str(path), arcname='dsh/' + state.file)
                with path.open('rb') as stream:
                    tar.addfile(info, _CheckedReader(stream, state))
        state.file = 'manifest.json'
        state.check()
        path = root / 'manifest.json'
        with path.open('rb') as stream:
            tar.addfile(tar.gettarinfo(str(path), arcname='manifest.json'),
                        _CheckedReader(stream, state))
    state.check()


def _verify_archive(temporary, root, manifest, state):
    state.phase = 'archive-verify'
    expected = {'dsh/' + name: digest for name, digest in manifest.items()}
    state.file = 'manifest.json'
    expected['manifest.json'] = _hash_file(root / 'manifest.json', state)
    seen = set()
    with gzip.open(temporary, 'rb') as compressed:
        with tarfile.open(fileobj=compressed, mode='r|') as tar:
            for member in tar:
                state.check()
                if member.isdir():
                    continue
                state.file = member.name.removeprefix('dsh/')
                if not member.isfile() or member.name not in expected or member.name in seen:
                    raise state.error('ArchiveIntegrityError')
                with closing(tar.extractfile(member)) as stream:
                    if _hash_stream(stream, state) != expected[member.name]:
                        raise state.error('ArchiveIntegrityError')
                seen.add(member.name)
        # Tar EOF can precede gzip EOF; consume the trailer to validate its CRC.
        _hash_stream(compressed, state)
    state.check()
    if seen != expected.keys():
        raise state.error('ArchiveIntegrityError')


def _archives(destination):
    return sorted(path for path in destination.glob('dsh-*.tar.gz')
                  if ARCHIVE_NAME.fullmatch(path.name)
                  and not path.is_symlink() and path.is_file())


def _write_latest(destination, result, state):
    with _temporary_file(destination, '.json.tmp') as temporary:
        with temporary.open('w', encoding='utf-8') as stream:
            json.dump(result, stream, indent=2)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        state.check()
        temporary.replace(destination / 'latest.json')


def backup(source=Path('/home/xbugs/dsh/users/dmh/harness'), destination=Path('/home/xbugs/dsh/users/dmh/backups'), retention=None,
           *, total_timeout=900, sqlite_timeout=300):
    state = _State()
    archive = None
    committed = False
    result = None
    try:
        total_timeout, sqlite_timeout = float(total_timeout), float(sqlite_timeout)
        if not all(math.isfinite(value) and value > 0
                   for value in (total_timeout, sqlite_timeout)):
            raise ValueError('timeouts must be positive and finite')
        state.deadline = state.started + total_timeout
        if retention is None:
            retention = int(os.environ.get('DSH_BACKUP_RETENTION', '7'))
        if not isinstance(retention, int) or isinstance(retention, bool) or not 1 <= retention <= 30:
            raise ValueError('backup retention must be between 1 and 30')
        source = Path(source).resolve(strict=True)
        destination = Path(destination).resolve()
        if not source.is_dir():
            raise ValueError('backup source must be a directory')
        if destination == source or source in destination.parents:
            raise ValueError('backup destination must be outside source')
        state.check()
        destination.mkdir(parents=True, exist_ok=True, mode=0o700)
        destination.chmod(0o700)
        with _backup_lock(destination, state):
            try:
                now = datetime.datetime.now(datetime.timezone.utc)
                stamp = now.strftime('%Y%m%dT%H%M%SZ')
                archive = destination / f'dsh-{stamp}-{now.microsecond:06d}-{uuid.uuid4().hex[:12]}.tar.gz'
                # Never replace a valid archive, even in an improbable name collision.
                while archive.exists() or archive.is_symlink():
                    archive = destination / f'dsh-{stamp}-{now.microsecond:06d}-{uuid.uuid4().hex[:12]}.tar.gz'
                    state.check()
                with _temporary_file(destination, '.tar.gz.tmp') as temporary:
                    with tempfile.TemporaryDirectory(prefix='dsh-backup-', dir=destination) as scratch:
                        root = Path(scratch)
                        manifest = _snapshot(source, root, state, sqlite_timeout)
                        _create_archive(root, temporary, state)
                        _verify_archive(temporary, root, manifest, state)
                        state.phase, state.file = 'archive-hash', None
                        digest = _hash_file(temporary, state)
                        state.phase, state.file = 'snapshot-cleanup', None
                    # Clean the snapshot before committing anything visible to consumers.
                    existing = _archives(destination)
                    obsolete = existing[:max(0, len(existing) + 1 - retention)]
                    result = {'createdAt': stamp, 'archive': archive.name,
                              'files': len(manifest), 'retention': retention,
                              'retained': len(existing) + 1 - len(obsolete),
                              'sha256': digest,
                              'elapsedSeconds': round(time.monotonic() - state.started, 3)}
                    state.phase, state.file = 'publish', None
                    state.check()
                    temporary.replace(archive)
                    _write_latest(destination, result, state)
                    committed = True
                # Retention follows publication: a failed snapshot cannot prune history.
                state.phase = 'retention'
                for old in obsolete:
                    state.file = old.name
                    try:
                        state.check()
                        old.unlink()
                    except (OSError, BackupError, BackupCancelled) as error:
                        result['retained'] = len(_archives(destination))
                        result['retentionWarning'] = (error.error_type if isinstance(error, BackupError)
                                                      else type(error).__name__)
                        break
                if 'retentionWarning' in result:
                    # The first manifest is already committed and references a valid archive.
                    try:
                        _write_latest(destination, result, state)
                    except (OSError, BackupError, BackupCancelled):
                        pass
                return result
            finally:
                if archive is not None and not committed:
                    # A signal can arrive immediately after the atomic manifest rename.
                    # At that point the archive is committed and must remain usable.
                    try:
                        committed = (json.loads((destination / 'latest.json').read_text())
                                     .get('archive') == archive.name)
                    except (OSError, ValueError, AttributeError):
                        pass
                    if not committed:
                        archive.unlink(missing_ok=True)
    except BackupError:
        raise
    except BackupCancelled:
        if committed and result is not None:
            return result
        raise state.error('BackupCancelled') from None
    except sqlite3.Error:
        raise state.error('SQLiteError') from None
    except tarfile.TarError:
        raise state.error('ArchiveError') from None
    except Exception as error:
        raise state.error(type(error).__name__) from None


@contextmanager
def _signal_handlers():
    def cancel(signum, frame):
        raise BackupCancelled()

    previous = {}
    try:
        for signum in (signal.SIGTERM, signal.SIGINT):
            previous[signum] = signal.signal(signum, cancel)
        yield
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


def _lower_priority():
    try:
        os.nice(10)
    except OSError:
        pass
    if sys.platform.startswith('linux'):
        ionice = shutil.which('ionice')
        if ionice:
            try:
                subprocess.run([ionice, '-c', '3', '-p', str(os.getpid())],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               check=False, timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise BackupError('InvalidArguments', phase='arguments')


def main(argv=None):
    started = time.monotonic()
    try:
        parser = _ArgumentParser(description=__doc__)
        parser.add_argument('--source', type=Path, default=Path('/home/xbugs/dsh/users/dmh/harness'))
        parser.add_argument('--destination', type=Path, default=Path('/home/xbugs/dsh/users/dmh/backups'))
        parser.add_argument('--retention', type=int)
        parser.add_argument('--total-timeout', type=float, default=900)
        parser.add_argument('--sqlite-timeout', type=float, default=300)
        args = parser.parse_args(argv)
        with _signal_handlers():
            _lower_priority()
            result = backup(args.source, args.destination, args.retention,
                            total_timeout=args.total_timeout, sqlite_timeout=args.sqlite_timeout)
    except BackupError as error:
        print(json.dumps(error.as_dict()), file=sys.stderr)
        return 1
    except (BackupCancelled, KeyboardInterrupt):
        error = BackupError('BackupCancelled', elapsed_seconds=time.monotonic() - started)
        print(json.dumps(error.as_dict()), file=sys.stderr)
        return 1
    except Exception as cause:
        error = BackupError(type(cause).__name__, elapsed_seconds=time.monotonic() - started)
        print(json.dumps(error.as_dict()), file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    sys.exit(main())
