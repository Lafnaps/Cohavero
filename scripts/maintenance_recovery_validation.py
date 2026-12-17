"""Pure read-only validation and seal checks for maintenance_recovery.

This module performs no process termination, no lock/pointer/state writes,
and no Task Scheduler calls. Every decision authority remains in
maintenance_recovery.py.
"""
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import traceback

from recovery_process import IdentityChanged

CONTROLLER_REQUIRED_FILES = frozenset({
    'Recover-WorkspaceServices.ps1',
    'Workspace.Files.ps1',
    'maintenance_recovery.py',
    'maintenance_recovery_validation.py',
    'recovery_process.py',
    'guarded_publication.py',
    'guardian.py',
    'supervision.py',
    'Workspace.Generations.ps1',
    'Test-WorkspaceGeneration.ps1',
    'scheduled_entry.py',
})


def digest(p):
    with Path(p).open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def obj(p, limit=1024 * 1024):
    with Path(p).open('rb') as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Recovery metadata exceeds limit')
    value = json.loads(data.decode('utf-8-sig'))
    if not isinstance(value, dict):
        raise ValueError('Recovery metadata must be an object')
    return value


def under(p, root):
    return p == root or root in p.parents


def is_handover(plan):
    return plan.get('mode') in ('legacy-handover', 'versioned-handover', 'provider-pause')


def file_paths(plan, record):
    target = Path(record['path'])
    before = Path(record['before'])
    after = Path(record['after'])
    source = Path(plan['source'])
    assets = Path(plan['assets'])
    work = Path(plan['work'])
    if target.resolve() != target or not any(under(target, r) for r in (source, assets)):
        raise ValueError('Managed file boundary changed')
    if not under(before.resolve(), work / 'images') or not under(after.resolve(), work / 'images'):
        raise ValueError('Recovery image boundary changed')
    return target, before, after


def protected_files(cfg, source, roles, managed, items):
    """Seal the reviewed startup closure, including unchanged entry points/binaries."""
    required = {source / 'scripts' / n for n in ('guardian.py', 'supervision.py', 'bootstrap.mjs')}
    required.update(source / 'src' / (role + '.ts') for role in roles)
    binaries = {Path(cfg[k]).resolve() for k in ('node', 'python')}
    binaries.add(Path(cfg['python']).resolve().with_name('pythonw.exe'))
    required.update(binaries)
    paths = set()
    # A reviewed closure includes application packages and interpreter modules,
    # not merely the few entry points. Still bound both count and serialized size.
    runtime_roots = {Path(cfg['python']).resolve().parent}
    if cfg.get('powershell'):
        runtime_roots.add(Path(cfg['powershell']).resolve().parent)
    if not isinstance(items, list) or len(items) > 16384:
        raise ValueError('Invalid startup manifest')
    for rec in items:
        p = Path(rec['path'])
        if (
            p.resolve() != p
            or (not under(p, source) and p not in binaries and not any(under(p, r) for r in runtime_roots))
        ):
            raise ValueError('Invalid startup file boundary')
        if p in paths or p in managed:
            raise ValueError('Duplicate startup file')
        if not re.fullmatch('[a-f0-9]{64}', rec['sha256']):
            raise ValueError('Invalid startup seal')
        if digest(p) != rec['sha256']:
            raise ValueError('Reviewed startup file changed; preserved')
        paths.add(p)
    if required - set(managed) - paths:
        raise ValueError('Startup manifest is missing required files')


def controller_seal(cfg, source, directory, expected=None):
    directory = Path(directory)
    if directory.resolve() != directory or directory.parent != Path(cfg['runtime']).resolve() / 'recovery-controllers':
        raise ValueError('Invalid controller boundary')
    manifest = directory / 'controller.json'
    sha = digest(manifest)
    if directory.name != sha or (expected and sha != expected):
        raise ValueError('Controller seal changed')
    value = obj(manifest)
    if Path(value['sourceScripts']).resolve() != source / 'scripts':
        raise ValueError('Controller source changed')
    if value.get('version') != 1 or set(value['files']) != CONTROLLER_REQUIRED_FILES:
        raise ValueError('Incomplete recovery controller')
    for name, checksum in value['files'].items():
        if digest(directory / name) != checksum:
            raise ValueError('Controller file changed')
    return {'path': str(directory), 'sha256': sha}


# Bounded directory observation only; neither compacts nor publishes bindings.
def bounded_selection_files(directory):
    rows = []
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                if not entry.name.lower().endswith('.json'):
                    continue
                if len(rows) >= 256:
                    raise ValueError('selection_capacity_exceeded')
                if not entry.is_file(follow_symlinks=False):
                    raise ValueError('unknown_selection_entry')
                rows.append(Path(entry.path))
    except FileNotFoundError:
        return []
    return sorted(rows)


def read_metadata_image(file):
    """One bounded read supplies both parsed metadata and its exact sealed bytes."""
    with Path(file).open('rb') as stream:
        raw = stream.read(16385)
    try:
        if not 0 < len(raw) <= 16384:
            raise IdentityChanged('Invalid versioned metadata size')

        def unique(pairs):
            value = {}
            for key, item in pairs:
                if key in value:
                    raise IdentityChanged('Duplicate versioned metadata field')
                value[key] = item
            return value

        value = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=unique)
        if type(value) is not dict:
            raise IdentityChanged('Invalid versioned metadata object')
        return raw, value
    except (ValueError, UnicodeError, IdentityChanged) as exc:
        exc.metadataRaw = raw
        raise


def pause_metadata_image(value, expected, rec, *, recovering=False):
    """A sealed exact before image binds all fields except monotonic heartbeat time."""
    image = rec['metadataImage']
    if not isinstance(image, str):
        raise IdentityChanged('Invalid pause metadata image')
    raw = image.encode('utf-8')
    if not 0 < len(raw) <= 16384 or hashlib.sha256(raw).hexdigest() != rec['metadataSha256']:
        raise IdentityChanged('Pause metadata image seal changed')

    def unique(pairs):
        result = {}
        for key, item in pairs:
            if key in result:
                raise IdentityChanged('Duplicate pause metadata field')
            result[key] = item
        return result

    before = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=unique)
    if (
        not isinstance(before, dict)
        or set(before) != set(expected) | {'state', 'restarts', 'updatedAt'}
        or before.get('state') != 'healthy'
        or any(before.get(k) != v for k, v in expected.items())
        or type(before.get('restarts')) is not int
        or before['restarts'] < 0
        or type(value.get('restarts')) is not int
    ):
        raise IdentityChanged('Pause metadata before image differs')
    times = []
    for record in (before, value):
        stamp = record.get('updatedAt')
        if not isinstance(stamp, str):
            raise IdentityChanged('Invalid pause metadata timestamp')
        try:
            parsed = datetime.fromisoformat(stamp)
        except ValueError as exc:
            raise IdentityChanged('Invalid pause metadata timestamp') from exc
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            raise IdentityChanged('Unbound pause metadata timestamp')
        times.append(parsed)
    if times[1] < times[0]:
        raise IdentityChanged('Pause metadata timestamp moved backwards')
    old = {k: v for k, v in before.items() if k != 'updatedAt'}
    current = {k: v for k, v in value.items() if k != 'updatedAt'}
    if recovering and value.get('state') in ('healthy', 'stopping', 'stopped'):
        current['state'] = 'healthy'
        if value.get('state') == 'stopped':
            current.pop('exitCode', None)
            current.pop('stopRequested', None)
    if current != old:
        raise IdentityChanged('Pause metadata stable fields changed')


def validate_handover_metadata_fields(value, expected, rec, raw, *, recovering=False, allow_timestamp=False):
    """Pure schema/timestamp/seal check for versioned handover metadata."""
    stopped_fields = {'exitCode', 'stopRequested'} if recovering and value.get('state') == 'stopped' else set()
    required_fields = set(expected) | {'state', 'restarts', 'updatedAt'} | stopped_fields
    if set(value) != required_fields:
        raise IdentityChanged('Unknown versioned metadata fields preserved')
    if type(value.get('restarts')) is not int or value['restarts'] < 0:
        raise IdentityChanged('Invalid versioned metadata restarts')
    stamp = value.get('updatedAt')
    if not isinstance(stamp, str):
        raise IdentityChanged('Invalid versioned metadata timestamp')
    try:
        parsed = datetime.fromisoformat(stamp)
    except ValueError as exc:
        raise IdentityChanged('Invalid versioned metadata timestamp') from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise IdentityChanged('Unbound versioned metadata timestamp')
    if stopped_fields:
        code = value.get('exitCode')
        requested = value.get('stopRequested')
        if (
            'exitCode' not in value
            or type(requested) is not bool
            or (code is not None and type(code) is not int)
            or not (code == 0 or requested)
        ):
            raise IdentityChanged('Unknown stopped guardian outcome preserved')
    valid_state = value.get('state') in (('healthy', 'stopping', 'stopped') if recovering else ('healthy',))
    timestamp_bound = allow_timestamp and 'metadataImage' in rec
    if timestamp_bound:
        pause_metadata_image(value, expected, rec, recovering=recovering)
    if (
        (not recovering and not timestamp_bound and hashlib.sha256(raw).hexdigest() != rec['metadataSha256'])
        or not valid_state
        or any(value.get(k) != v for k, v in expected.items())
    ):
        raise IdentityChanged('Versioned handover metadata changed; new owner/process preserved')


def validate_plan_fields(plan, file):
    """Pure structural validation of a loaded recovery plan before config/seal checks."""
    if plan.get('version') != 1 or plan.get('rollbackCompatible') is not True:
        raise ValueError('Unsupported recovery plan')
    if Path(plan['work']).resolve() != Path(file).parent:
        raise ValueError('Recovery plan work changed')
    if plan.get('key') is None or not re.fullmatch(r'[A-Za-z0-9.-]{4,80}', plan['key']):
        raise ValueError('Invalid recovery key')
    if not plan.get('roles') or set(plan['roles']) - {'manager', 'web'}:
        raise ValueError('Invalid recovery roles')
    if type(plan.get('deadlineSeconds')) is not int or not 1 <= plan['deadlineSeconds'] <= 5400:
        raise ValueError('Invalid deadline')
    handover = is_handover(plan)
    if handover and plan.get('mode') != 'provider-pause' and len(plan['roles']) != 1:
        raise ValueError('Handover is one service at a time')
    if not isinstance(plan.get('files'), list) or not (
        len(plan['files']) == 0 if handover else 1 <= len(plan['files']) <= 512
    ):
        raise ValueError('Invalid managed manifest')
    return handover


def pause_error(operation, exc):
    # No locals, source lines, command lines or arbitrary process data.
    return dict(
        operation=operation,
        type=type(exc).__name__,
        message=str(exc),
        errno=getattr(exc, 'errno', None),
        winerror=getattr(exc, 'winerror', None),
        traceback=[
            dict(file=Path(f.filename).name, function=f.name, line=f.lineno)
            for f in traceback.extract_tb(exc.__traceback__)
        ],
    )
