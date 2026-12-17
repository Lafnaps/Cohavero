"""Own Windows child processes and RUN-compatible leases; never inspect credentials."""
import argparse
import ctypes
import json
import os
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from ctypes import wintypes as w
from pathlib import Path
from supervision import healthy, policy, write_status, stopping, maintenance_holds, legacy_generation_allowed


def child_environment(cfg,config,environ=None):
    env=dict(os.environ if environ is None else environ,AW_CONFIG=str(Path(config).resolve()),TEMP=cfg['cache'],TMP=cfg['cache'])
    if 'sharedStorageWrites' in cfg:
        if type(cfg['sharedStorageWrites']) is not bool:raise ValueError('sharedStorageWrites must be boolean')
    if 'sqliteStorageWrites' in cfg:
        if type(cfg['sqliteStorageWrites']) is not bool:raise ValueError('sqliteStorageWrites must be boolean')
        env['COHAVERO_SQLITE_STORAGE_WRITE']='1' if cfg['sqliteStorageWrites'] else '0'
    return env


def creation_time():
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.GetCurrentProcess.restype=w.HANDLE
    kernel.GetProcessTimes.argtypes=[w.HANDLE]+[ctypes.POINTER(w.FILETIME)]*4
    times=[w.FILETIME() for _ in range(4)]
    if not kernel.GetProcessTimes(kernel.GetCurrentProcess(),*(ctypes.byref(t) for t in times)):
        raise ctypes.WinError(ctypes.get_last_error())
    return str((times[0].dwHighDateTime<<32)|times[0].dwLowDateTime)

class LeaseBusyError(RuntimeError):
    pass

class Lease:
    def __init__(self, path, create_new=False):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        self.kernel.CreateFileW.argtypes = [w.LPCWSTR,w.DWORD,w.DWORD,w.LPVOID,w.DWORD,w.DWORD,w.HANDLE]
        self.kernel.CreateFileW.restype = w.HANDLE
        self.kernel.CloseHandle.argtypes = [w.HANDLE]
        # Entity active.lock uses CREATE_NEW (1) + FILE_FLAG_DELETE_ON_CLOSE (0x04000000),
        # matching Start-Entity.ps1 [IO.FileMode]::CreateNew so a pre-existing closed file
        # is never opened, modified, or deleted. Service role locks keep OPEN_ALWAYS (4).
        disposition = 1 if create_new else 4
        self.handle = self.kernel.CreateFileW(str(path),0xC0010000,0,None,disposition,0x04000000,None)
        if self.handle == ctypes.c_void_p(-1).value:
            error = ctypes.get_last_error()
            self.handle = None
            if error in (32, 33, 80, 183):
                raise LeaseBusyError('Entity is already open in RUN or another manager: '+str(path))
            raise ctypes.WinError(error)
    def close(self):
        if self.handle is not None:
            self.kernel.CloseHandle(self.handle);self.handle=None

class OwnedJob:
    def __init__(self):
        class Basic(ctypes.Structure):
            _fields_=[('process_time',ctypes.c_int64),('job_time',ctypes.c_int64),('flags',w.DWORD),('min_ws',ctypes.c_size_t),('max_ws',ctypes.c_size_t),('active',w.DWORD),('affinity',ctypes.c_size_t),('priority',w.DWORD),('scheduling',w.DWORD)]
        class IO(ctypes.Structure):
            _fields_=[(x,ctypes.c_uint64) for x in ('ro','wo','oo','rb','wb','ob')]
        class Extended(ctypes.Structure):
            _fields_=[('basic',Basic),('io',IO),('pm',ctypes.c_size_t),('jm',ctypes.c_size_t),('peak_pm',ctypes.c_size_t),('peak_jm',ctypes.c_size_t)]
        self.k=ctypes.WinDLL('kernel32',use_last_error=True)
        self.k.CreateJobObjectW.argtypes=[w.LPVOID,w.LPCWSTR];self.k.CreateJobObjectW.restype=w.HANDLE
        self.k.SetInformationJobObject.argtypes=[w.HANDLE,ctypes.c_int,w.LPVOID,w.DWORD]
        self.k.AssignProcessToJobObject.argtypes=[w.HANDLE,w.HANDLE];self.k.CloseHandle.argtypes=[w.HANDLE]
        self.handle=self.k.CreateJobObjectW(None,None)
        if not self.handle:raise ctypes.WinError(ctypes.get_last_error())
        limits=Extended();limits.basic.flags=0x2000
        if not self.k.SetInformationJobObject(self.handle,9,ctypes.byref(limits),ctypes.sizeof(limits)):
            error=ctypes.get_last_error();self.close();raise ctypes.WinError(error)
    def assign(self,process):
        if not self.k.AssignProcessToJobObject(self.handle,w.HANDLE(int(process._handle))):raise ctypes.WinError(ctypes.get_last_error())
    def close(self):
        if self.handle:self.k.CloseHandle(self.handle);self.handle=None

def log_output(process, file):
    # A full/unavailable log volume must not leave a live child blocked on stdout.
    warned=False
    for data in iter(lambda:process.stdout.read1(16384),b''):
        try:
            if file.exists() and file.stat().st_size+len(data)>5*1024*1024:
                oldest=Path(str(file)+'.4')
                if oldest.exists():oldest.unlink()
                for n in range(3,0,-1):
                    prior=Path(str(file)+'.'+str(n))
                    if prior.exists():prior.replace(Path(str(file)+'.'+str(n+1)))
                file.replace(Path(str(file)+'.1'))
            with file.open('ab') as log:log.write(data)
        except OSError as exc:
            if not warned:
                print(json.dumps({'error':'Service log unavailable','detail':str(exc)}),file=sys.stderr,flush=True)
                warned=True


def supervise(cfg, config, role, permit=None, source=None):
    created=creation_time()
    rules=policy(cfg)
    source=Path(source).resolve() if source else Path(__file__).resolve().parent.parent
    logdir=Path(cfg.get('logsPath') or Path(cfg['runtime'])/'logs');logdir.mkdir(parents=True,exist_ok=True)
    runtime=Path(cfg['runtime']).resolve()
    status_file=Path(cfg['runtime'])/(role+'-process.json')
    token=uuid.uuid4().hex
    def status(state, process=None, **extra):
        try:
            write_status(status_file,dict(guardianPid=os.getpid(),guardianCreated=created,pid=process.pid if process else None,generation=token,
                role=role,state=state,restarts=0,updatedAt=datetime.now(timezone.utc).isoformat(),**extra))
            return True
        except OSError as exc:
            print(json.dumps({'error':'Process status unavailable','detail':str(exc)}),file=sys.stderr,flush=True)
            return False
    if permit and not permit():return 0
    if maintenance_holds(runtime,role):return 0
    env=child_environment(cfg,config)
    job=OwnedJob();process=None;logger=None;reason='child_exit';code=None
    stop_requested=False
    try:
        process=subprocess.Popen([cfg['node'],'--import','tsx',str(source/'scripts'/'bootstrap.mjs'),role],
            cwd=source,env=dict(env,AW_SUPERVISION_TOKEN=token),stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NO_WINDOW)
        # bootstrap cannot run application code before it belongs to this job.
        job.assign(process)
        process.stdin.write(b'OWNED\n');process.stdin.flush();process.stdin.close()
        logger=threading.Thread(target=log_output,args=(process,logdir/(role+'.log')),daemon=True);logger.start()
        status('starting',process)
        started=time.monotonic();next_probe=started;ever_ready=False;healthy_published=False;unhealthy_published=False;failures=0
        while process.poll() is None:
            now=time.monotonic()
            if now>=next_probe:
                if not stop_requested and stopping(cfg['runtime'],role,process.pid,token):
                    stop_requested=True;status('stopping',process)
                if stop_requested:
                    time.sleep(min(0.1,rules.interval))
                    continue
                ok=healthy(cfg,role,process.pid,rules.timeout)
                now=time.monotonic();next_probe=now+rules.interval
                if process.poll() is not None:break
                if ok:
                    # A transient metadata lock must not suppress publication forever.
                    if not healthy_published or failures:healthy_published=status('healthy',process)
                    ever_ready=True;failures=0;unhealthy_published=False
                else:
                    failures+=1
                    if (not ever_ready and now-started>=rules.startup) or (ever_ready and failures>=rules.failures):
                        # Stop may have been accepted while this probe was pending.
                        if stopping(cfg['runtime'],role,process.pid,token):continue
                        timeout_reason='health_timeout' if ever_ready else 'startup_timeout'
                        if not unhealthy_published:
                            unhealthy_published=status('unhealthy',process,reason=timeout_reason)
            time.sleep(min(0.1,max(0.01,next_probe-time.monotonic())))
        code=process.poll()
        stop_requested=stop_requested or stopping(cfg['runtime'],role,process.pid,token)
    except OSError as exc:
        reason='launch_error'
        print(json.dumps({'error':reason,'detail':str(exc)}),file=sys.stderr,flush=True)
    finally:
        # Close the old job before exiting: no old grandchildren survive.
        if process and process.stdin and not process.stdin.closed:process.stdin.close()
        job.close()
        if process:
            if process.poll() is None:
                try:process.wait(timeout=3)
                except subprocess.TimeoutExpired:process.kill();process.wait(timeout=5)
            if logger:logger.join(timeout=5)
            if process.stdout:process.stdout.close()
    if code==0 or stop_requested:
        status('stopped',process,exitCode=code,stopRequested=stop_requested)
        return 0  # Explicit shutdown/maintenance must not resurrect the service.
    status('stopped',process,reason=reason,exitCode=code,stopRequested=False)
    return 0  # Handled child failure must not trigger Scheduler failure retry.

def main(permit=None, source=None):
    parser=argparse.ArgumentParser();parser.add_argument('--lease',action='append',default=[]);parser.add_argument('--config');parser.add_argument('--role',choices=['manager','web']);args=parser.parse_args()
    leases=[];job=None;process=None
    try:
        if args.role:
            cfg=json.loads(Path(args.config).read_text(encoding='utf-8-sig'))
            if permit is None:permit=lambda:legacy_generation_allowed(cfg['runtime'])
            if permit and not permit():return 0
            if maintenance_holds(cfg['runtime'],args.role):return 0
            leases.append(Lease(str(Path(cfg['runtime'])/(args.role+'.lock'))))
            return supervise(cfg,args.config,args.role,permit,source)
        for file in args.lease:leases.append(Lease(file,create_new=True))
        print(json.dumps({'ready':True}),flush=True)
        for line in sys.stdin:
            if line.strip()=='release':break
        return 0
    finally:
        try:
            if process and process.stdin and not process.stdin.closed:process.stdin.close()
            if job:job.close()
            if process and process.poll() is None:
                try:process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill();process.wait(timeout=5)
        finally:
            for lease in reversed(leases):lease.close()

if __name__=='__main__':
    try:sys.exit(main())
    except Exception as exc:print(json.dumps({'error':str(exc),'code':'RUN_BUSY' if isinstance(exc,LeaseBusyError) else 'LEASE_ERROR'},ensure_ascii=False),flush=True);sys.exit(1)
