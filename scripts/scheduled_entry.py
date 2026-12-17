"""One selected task generation. Never registers tasks or retries an unknown intent."""
import argparse,hashlib,importlib.util,json,os,runpy,stat,subprocess,sys,uuid
from pathlib import Path
from datetime import datetime,timezone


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

def failure_receipt(trace,code,*,exit_code=None,exc=None,gate_exit_code=None):
    """Best-effort, create-only diagnostics; never a health or replay authority."""
    try:
        root=Path(trace['runtime'])
        if not root.is_absolute() or '..' in root.parts:return
        # A configured existing runtime is the only write authority. Do not fall
        # back to cwd, config/controller directories, or follow junctions/links.
        def plain_directory(path):
            info=path.lstat()
            return stat.S_ISDIR(info.st_mode) and not (getattr(info,'st_file_attributes',0)&0x400)
        if not all(plain_directory(path) for path in (root,*root.parents)):return
        directory=root/'scheduled-entry-failures'
        directory.mkdir(exist_ok=True)
        if not plain_directory(directory):return
        run_id=trace.setdefault('runId',uuid.uuid4().hex)
        value=dict(version=1,runId=run_id,entryPid=os.getpid(),startedAt=trace['startedAt'],
            at=datetime.now(timezone.utc).isoformat(),role=trace['role'],
            generationSha256=hashlib.sha256(trace['generation'].encode('utf-8')).hexdigest(),
            phase=trace['phase'],code=code,exitCode=exit_code,
            outcome='denied' if code in ('gate_denied','gate_nonzero') else 'unknown',
            replayAllowed=False,diagnosticOnly=True,serviceHealth='not_assessed')
        if exc is not None:
            # No exception messages, argv, stdout/stderr, environment or paths.
            names={'TimeoutExpired','JSONDecodeError','OSError','FileNotFoundError','PermissionError',
                'ImportError','ModuleNotFoundError','ValueError','TypeError','KeyError',
                'RuntimeError','AttributeError','SystemExit'}
            value['exceptionType']=type(exc).__name__ if type(exc).__name__ in names else 'Exception'
            for name in ('errno','winerror'):
                number=getattr(exc,name,None)
                if type(number) is int:value[name]=number
        if type(gate_exit_code) is int:value['gateExitCode']=gate_exit_code
        # Exclusive creation preserves previous diagnostics and application receipts.
        with (directory/(run_id+'-'+uuid.uuid4().hex+'.json')).open('x',encoding='utf-8') as stream:
            json.dump(value,stream,separators=(',',':'));stream.write('\n');stream.flush();os.fsync(stream.fileno())
    except Exception:
        pass  # Diagnostic failure must not replace the primary result/exception.

def gate(config,generation,role,trace=None):
    previous=trace['phase'] if trace is not None else None
    if trace is not None:trace['phase']='gate_config'
    cfg=json.loads(Path(config).read_text(encoding='utf-8-sig'))
    command=[cfg.get('powershell',r'C:\Program Files\PowerShell\7\pwsh.exe'),'-NoProfile','-NonInteractive','-File',
             str(Path(__file__).with_name('Test-WorkspaceGeneration.ps1')),'-Config',config,'-Generation',generation,'-Role',role]
    if trace is not None:trace['phase']='gate_run'
    result=subprocess.run(command,capture_output=True,text=True,encoding='utf8',timeout=15,creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        if trace is not None:
            failure_receipt(trace,'gate_nonzero',exit_code=0,gate_exit_code=result.returncode)
            trace['phase']=previous
        return None
    if trace is not None:trace['phase']='gate_decode'
    value=json.loads(result.stdout)
    accepted=value if value.get('Allowed') is True and value.get('Generation')==generation and value.get('Role')==role else None
    if trace is not None:
        if not accepted:failure_receipt(trace,'gate_denied',exit_code=0)
        trace['phase']=previous
    return accepted

def main():
    trace=dict(phase='arguments',startedAt=datetime.now(timezone.utc).isoformat())
    try:
        result=selected_main(trace)
    except SystemExit as exc:
        if exc.code is not None and exc.code!=0:
            failure_receipt(trace,'entry_exit',exit_code=exc.code if type(exc.code) is int else 1,exc=exc)
        raise
    except Exception as exc:
        code='gate_timeout' if trace['phase']=='gate_run' and isinstance(exc,subprocess.TimeoutExpired) else 'entry_exception'
        failure_receipt(trace,code,exit_code=1,exc=exc)
        raise
    if result:failure_receipt(trace,'entry_return',exit_code=result if type(result) is int else None)
    return result

def selected_main(trace):
    parser=argparse.ArgumentParser();parser.add_argument('--config',required=True);parser.add_argument('--generation',required=True)
    parser.add_argument('--role',required=True,choices=['manager','web','backup','recovery']);args=parser.parse_args()
    trace.update(role=args.role,generation=args.generation,phase='config_read')
    # Retained inactive tasks exit before starting PowerShell or querying Scheduler.
    cfg=json.loads(Path(args.config).read_text(encoding='utf-8-sig'))
    trace.update(runtime=cfg['runtime'],phase='binding_read')
    try:bindings=bounded_selection_files(Path(cfg['runtime'])/'task-generations'/'bindings')
    except ValueError:return 0  # Beyond the finite reader contract: inactive, no Start.
    if not bindings or len(bindings)>256:return 0
    with bindings[-1].open('rb') as f:raw=f.read(8193)
    if len(raw)>8192 or json.loads(raw).get('Generation')!=args.generation:return 0
    accepted=gate(args.config,args.generation,args.role,trace)
    if not accepted:return 0  # Inactive definitions are retained evidence, not retryable work.
    trace['phase']='source_setup'
    source=Path(accepted['SourceScripts']);cfg=json.loads(Path(args.config).read_text(encoding='utf-8-sig'))
    if args.role in ('manager','web'):
        # The supervisor is immutable with this task generation. Application code
        # remains in the reviewed source root, including compatible rollback files.
        supervisor=Path(__file__).with_name('guardian.py')
        trace['phase']='guardian_import'
        spec=importlib.util.spec_from_file_location('selected_guardian',supervisor);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        sys.argv=[str(supervisor),'--config',args.config,'--role',args.role]
        trace['phase']='guardian_run'
        return module.main(permit=lambda:bool(gate(args.config,args.generation,args.role,trace)),source=source.parent)
    if args.role=='backup':
        trace['phase']='backup_run'
        sys.path.insert(0,str(source));sys.argv=[str(source/'backup.py'),'--config',args.config,'--managed']
        runpy.run_path(str(source/'backup.py'),run_name='__main__');return 0
    # The PowerShell recovery tick waits for OWNED before touching any service.
    trace['phase']='recovery_setup'
    from guardian import OwnedJob
    job=OwnedJob();child=None
    try:
        trace['phase']='recovery_launch'
        child=subprocess.Popen([cfg.get('powershell',r'C:\Program Files\PowerShell\7\pwsh.exe'),'-NoProfile','-NonInteractive','-File',
            str(Path(__file__).with_name('Recover-WorkspaceServices.ps1')),'-Config',args.config,'-Generation',args.generation,'-OwnedGate'],
            stdin=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW)
        trace['phase']='recovery_ownership'
        job.assign(child);child.stdin.write(b'OWNED\n');child.stdin.flush();child.stdin.close()
        trace['phase']='recovery_child_wait'
        return child.wait(timeout=180)
    except subprocess.TimeoutExpired:
        # Diagnostic only: the child may have issued an action before timeout.
        # Preserve the observation before closing its job; never infer success
        # or authorize a repeated Start from this receipt.
        try:
            from supervision import write_status
            write_status(Path(cfg['runtime'])/'recovery-tick-timeout.json',dict(
                version=1,at=datetime.now(timezone.utc).isoformat(),generation=args.generation,
                phase='recovery_child_wait',timeoutSeconds=180,childPid=child.pid,
                outcome='unknown',replayAllowed=False,diagnosticOnly=True))
        except Exception as diagnostic:
            print(json.dumps({'error':'Recovery timeout diagnostic unavailable','detail':str(diagnostic)}),file=sys.stderr,flush=True)
        raise
    finally:
        job.close()
        if child:
            if child.stdin and not child.stdin.closed:child.stdin.close()
            if child.poll() is None:child.wait(timeout=5)

if __name__=='__main__':
    try:sys.exit(main())
    except Exception as exc:print(json.dumps({'error':str(exc),'state':'unknown'}),file=sys.stderr);sys.exit(1)
