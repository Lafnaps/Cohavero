"""Read one exact Gemini SQLite original; preserve opaque data via SQLite backup."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import time


def ordinary_path(value, directory=False):
    p = Path(value)
    if not p.is_absolute():
        raise ValueError('Absolute Gemini path required')
    for part in (p, *p.parents):
        if part.exists() or part.is_symlink():
            info = part.lstat()
            if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
                raise ValueError('Gemini path contains a reparse point')
    if directory and not p.is_dir():
        raise ValueError('Configured Gemini root is missing')
    return p


def snapshot(root, app, session, destination=None):
    root = ordinary_path(root, directory=True)
    if not app or re.search(r'[\\/:<>"|?*]', app) or app.rstrip(' .') != app:
        raise ValueError('Explicit Gemini appDataDir required')
    if not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', session):
        raise ValueError('Exact Gemini native UUID required')
    source = ordinary_path(root / app / 'conversations' / (session + '.db'))
    if not source.is_file():
        raise ValueError('Exact Gemini SQLite source missing')
    identity = source.stat()
    for suffix in ('-wal', '-shm', '-journal'):
        ordinary_path(str(source) + suffix)
    deadline = time.monotonic() + 30
    def progress(*_):
        if time.monotonic() > deadline:
            raise TimeoutError('Gemini SQLite snapshot deadline exceeded')
    connection = sqlite3.connect(source.as_uri() + '?mode=ro', uri=True, timeout=5)
    target = None
    created = False
    try:
        connection.execute('PRAGMA query_only=ON')
        connection.execute('BEGIN')
        # The first read pins the WAL read mark; subsequent writer commits are
        # not mixed into this snapshot. No immutable=1, checkpoint or SQL writes.
        connection.execute('SELECT rootpage FROM sqlite_schema LIMIT 1').fetchall()
        connection.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        result = {'kind': 'sqlite', 'path': str(source), 'sessionId': session,
                  'consistency': 'sqlite-backup-read-transaction', 'integrity': 'ok'}
        if destination:
            target = ordinary_path(destination)
            if target == source or target.exists():
                raise ValueError('Gemini snapshot destination already exists')
            target.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(fd)
            created = True
            with closing(sqlite3.connect(target)) as copied:
                connection.backup(copied, pages=128, progress=progress, sleep=0.01)
                copied.execute('PRAGMA journal_mode=DELETE')
                copied.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
                if copied.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                    raise ValueError('Gemini snapshot integrity check failed')
            with target.open('rb') as data:
                digest = hashlib.file_digest(data, 'sha256').hexdigest()
            result.update(snapshotPath=str(target), bytes=target.stat().st_size, sha256=digest)
        elif connection.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
            raise ValueError('Gemini source integrity check failed')
        current = source.stat()
        if (identity.st_dev, identity.st_ino) != (current.st_dev, current.st_ino):
            raise ValueError('Gemini source identity changed during read')
        ordinary_path(source)
        progress()
        return result
    except Exception:
        if created and target is not None:
            target.unlink(missing_ok=True)
        raise
    finally:
        connection.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--app-data-dir', required=True)
    parser.add_argument('--session', required=True)
    parser.add_argument('--destination')
    args = parser.parse_args()
    print(json.dumps(snapshot(args.root, args.app_data_dir, args.session, args.destination)))
