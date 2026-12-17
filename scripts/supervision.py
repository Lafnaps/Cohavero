"""Small process-health primitives; probes never submit or replay user work."""
import http.client
import hashlib
import json
import math
import os
import ssl
import socket
import tempfile
import threading
from dataclasses import dataclass, replace
from pathlib import Path

def legacy_generation_allowed(runtime):
    """A retained canonical task must not bypass a selected generation's gate.

    Partial requests and pre-commit .next files leave legacy availability intact.
    Published .json bindings, including unknown/corrupt ones, require reviewed
    reconciliation, matching Get-WorkspaceGeneration's commit namespace.
    No directory creation or Scheduler mutation is performed here.
    """
    bindings=Path(runtime)/'task-generations'/'bindings'
    if not bindings.exists():return True
    return not any(bindings.glob('*.json'))


@dataclass(frozen=True)
class Policy:
    interval: float = 5
    timeout: float = 2
    startup: float = 120
    failures: int = 6
    backoff: float = 1
    maxBackoff: float = 30
    stable: float = 60


def policy(cfg):
    value = Policy()
    # Only synthetic/private testMode processes can shorten watchdog deadlines.
    if cfg.get('testMode') is True and '_testSupervision' in cfg:
        overrides = cfg['_testSupervision']
        if not isinstance(overrides, dict):
            raise ValueError('Invalid test supervision policy')
        value = replace(value, **overrides)
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) or
               not math.isfinite(v) or v <= 0 for v in vars(value).values()):
            raise ValueError('Invalid supervision deadline')
        if not isinstance(value.failures, int) or value.maxBackoff < value.backoff:
            raise ValueError('Invalid supervision retry policy')
    return value


def healthy(cfg, role, pid, timeout):
    host = '127.0.0.1' if role == 'manager' else cfg.get('host', '127.0.0.1')
    if host in ('0.0.0.0', '::'):
        host = '127.0.0.1' if host == '0.0.0.0' else '::1'
    port = cfg['managerPort'] if role == 'manager' else cfg['port']
    # A local service's self-signed TLS certificate must not disable supervision.
    # This probe carries no credentials/data; identity is checked by child PID.
    tls = role == 'web' and cfg.get('tlsCert') and cfg.get('tlsKey')
    connection = (http.client.HTTPSConnection(host, port, timeout=timeout,
                  context=ssl._create_unverified_context()) if tls else
                  http.client.HTTPConnection(host, port, timeout=timeout))
    timer = None
    try:
        connection.connect()
        wire = connection.sock
        def abort():
            try:
                wire.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        # A trickling header/body must not reset an inactivity timeout forever.
        timer = threading.Timer(timeout, abort)
        timer.daemon = True
        timer.start()
        connection.request('GET', '/api/health' if role == 'manager' else '/internal/health')
        response = connection.getresponse()
        data = response.read(4097)
        if response.status != 200 or len(data) > 4096:
            return False
        value = json.loads(data)
        return (isinstance(value, dict) and value.get('ok') is True and
                type(value.get('pid')) is int and value['pid'] == pid)
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        if timer:
            timer.cancel()
        connection.close()


def write_status(file, value):
    """Readers must see one complete generation, never a truncated PID record."""
    target = Path(file)
    fd, temporary = tempfile.mkstemp(prefix=target.name+'.', suffix='.next', dir=target.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(value, stream)
            stream.flush()
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def stopping(runtime, role, pid, token):
    try:
        with (Path(runtime)/(role+'-stopping.json')).open('rb') as stream:
            data=stream.read(513)
        if len(data)>512:return False
        value=json.loads(data)
        return (isinstance(value,dict) and type(value.get('pid')) is int and
                value['pid']==pid and value.get('token')==token)
    except (OSError,ValueError):
        return False


def maintenance_holds(runtime,role):
    """A scheduled retry must not start unpublished code during an armed intent."""
    pointer=Path(runtime)/'maintenance-recovery.json'
    def read(p,limit=1024*1024):
        with Path(p).open('rb') as f:data=f.read(limit+1)
        if len(data)>limit:raise ValueError('Maintenance metadata exceeds limit')
        value=json.loads(data)
        if not isinstance(value,dict):raise ValueError('Invalid maintenance metadata')
        return value,data
    try:
        try:ref,_=read(pointer)
        except FileNotFoundError:return False
        plan,raw=read(ref['plan'],8*1024*1024)
        if hashlib.sha256(raw).hexdigest()!=ref['sha256'] or ref['key']!=plan['key']:return True
        if not isinstance(plan['roles'],dict) or set(plan['roles'])-{'manager','web'}:return True
        if role not in plan['roles']:return False
        state,_=read(Path(plan['work'])/'recovery-state.json')
        phase=state.get('state')
        if phase in ('published','installed_unconfirmed'):
            # A complete known candidate may start, but a partially written one may not.
            with Path(plan['config']).open('rb') as f:
                if hashlib.file_digest(f,'sha256').hexdigest()!=plan['configSha256']:return True
            for item in plan['files']:
                with Path(item['path']).open('rb') as f:
                    if hashlib.file_digest(f,'sha256').hexdigest()!=item['afterSha256']:return True
            for item in plan['protected']:
                with Path(item['path']).open('rb') as f:
                    if hashlib.file_digest(f,'sha256').hexdigest()!=item['sha256']:return True
            return False
        return phase not in ('awaiting_start','recovered','completed')
    except (OSError,ValueError,KeyError,TypeError):return True
