"""Reviewed, opt-in compensation for one maintenance intent. Never replay its script.

The controller and its dependencies must live in the installer's immutable capsule.
Only known before/after file images are restored; new owner data blocks compensation.
"""
import argparse
import base64
from contextlib import contextmanager
from datetime import datetime,timezone
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback

from guardian import Lease,LeaseBusyError
from supervision import write_status,healthy,stopping
from recovery_process import identity,exact,IdentityChanged,parent_pid,loopback_peer_pid
from guarded_publication import replace_known as guarded_replace,reconcile as reconcile_files
from guarded_publication import exclusive,digest_handle,discard_handle
from maintenance_recovery_validation import (
    CONTROLLER_REQUIRED_FILES,
    bounded_selection_files,
    controller_seal,
    digest,
    file_paths,
    is_handover,
    obj,
    pause_error,
    pause_metadata_image,
    protected_files,
    read_metadata_image,
    under,
    validate_handover_metadata_fields,
    validate_plan_fields,
)


def now():return datetime.now(timezone.utc).isoformat()
def create(p,value):
    with Path(p).open('x',encoding='utf8') as f:
        json.dump(value,f,ensure_ascii=False);f.flush();os.fsync(f.fileno())
def pointer(cfg):return Path(cfg['runtime'])/'maintenance-recovery.json'
def statefile(plan):return Path(plan['work'])/'recovery-state.json'
def state(plan):return obj(statefile(plan))
def status(plan,value):write_status(statefile(plan),dict(value,updatedAt=now()))
def busy(plan):return Lease(Path(plan['work'])/'recovery.lock')
@contextmanager
def locked(plan):
    lease=busy(plan)
    try:yield
    finally:lease.close()


def trusted_source(cfg):
    manifest=Path(__file__).with_name('controller.json')
    if manifest.exists():return Path(obj(manifest)['sourceScripts']).resolve().parent
    if cfg.get('testMode') is True and cfg.get('_testRecoverySource'):
        return Path(cfg['_testRecoverySource']).resolve()
    return Path(__file__).resolve().parent.parent


def handover_selection(plan,cfg):
    """Read-only validation of the already selected, independently scheduled rescue."""
    selected=plan['selection'];generation=selected['generation']
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]{7,63}',generation):raise ValueError('Invalid handover generation')
    def binding():
        files=bounded_selection_files(Path(cfg['runtime'])/'task-generations/bindings')
        if not files or len(files)>256:raise ValueError('Selected recovery generation is unavailable')
        return files[-1].resolve()
    file=binding()
    if str(file)!=selected['binding'] or digest(file)!=selected['sha256']:raise ValueError('Selected recovery generation changed')
    for role in list(plan['roles'])+['recovery']:
        result=subprocess.run([cfg.get('powershell',r'C:\Program Files\PowerShell\7\pwsh.exe'),'-NoProfile','-NonInteractive','-File',
            str(Path(plan['controller']['path'])/'Test-WorkspaceGeneration.ps1'),'-Config',plan['config'],'-Generation',generation,'-Role',role],
            capture_output=True,text=True,encoding='utf8',timeout=15,creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode:raise ValueError('Selected recovery task/owner definition changed')
        value=json.loads(result.stdout)
        if value.get('Allowed') is not True or value.get('Generation')!=generation or value.get('Role')!=role or Path(value['SourceScripts']).resolve()!=Path(plan['source'])/'scripts':
            raise ValueError('Selected recovery gate did not confirm this handover')
    if binding()!=file or digest(file)!=selected['sha256']:raise ValueError('Selection changed during handover validation')


def legacy_metadata(cfg,role,rec):
    file=Path(cfg['runtime'])/(role+'-process.json')
    value=obj(file,16384)
    if digest(file)!=rec['metadataSha256'] or value!={'guardianPid':rec['guardian']['pid'],'pid':rec['child']['pid'],'role':role}:
        raise IdentityChanged('Legacy metadata changed; new owner/process preserved')


def metadata_failure(evidence,role,rec,raw,exc):
    """Create-only diagnostic for a new image-bound plan; never mask its refusal."""
    if not evidence or not isinstance(rec,dict) or 'metadataImage' not in rec:return
    try:
        plan=evidence['plan'];phase=evidence['phase']
        if plan.get('mode')!='versioned-handover' or role not in ('manager','web') or not re.fullmatch('[a-z-]{1,48}',phase):
            raise ValueError('Invalid metadata diagnostic binding')
        file=Path(plan['work'])/'recovery-plan.json'
        with file.open('rb') as stream:plan_raw=stream.read(8*1024*1024+1)
        if len(plan_raw)>8*1024*1024 or json.loads(plan_raw.decode('utf-8-sig'))!=plan:
            raise ValueError('Metadata diagnostic plan binding changed')
        raw=getattr(exc,'metadataRaw',raw)
        observed=None if raw is None else dict(rawHex=raw.hex(),sha256=hashlib.sha256(raw).hexdigest(),
            bytesRead=len(raw),readLimit=16385,complete=len(raw)<=16384)
        create(file.with_name('metadata-failure-'+role+'-'+phase+'.json'),dict(version=1,
            kind='handover-metadata-failure-v1',key=plan['key'],planSha256=hashlib.sha256(plan_raw).hexdigest(),role=role,
            phase=phase,expected=rec,observed=observed,primaryCause=dict(type=type(exc).__name__,message=str(exc)),
            at=now(),effectAuthority=False,noReplay=True))
    except Exception as diagnostic:
        exc.add_note('Metadata diagnostic unavailable: '+type(diagnostic).__name__)


def handover_metadata(cfg,role,rec,*,recovering=False,allow_timestamp=False,evidence=None):
    """Check one observed image; old plans without a sealed image remain SHA-strict."""
    raw=None
    try:
        file=Path(cfg['runtime'])/(role+'-process.json');raw,value=read_metadata_image(file)
        expected={'guardianPid':rec['guardian']['pid'],'guardianCreated':rec['guardian']['created'],
                  'pid':rec['child']['pid'],'role':role,'generation':rec['generation']}
        validate_handover_metadata_fields(value,expected,rec,raw,recovering=recovering,allow_timestamp=allow_timestamp)
    except (OSError,ValueError,UnicodeError,TypeError,KeyError,AttributeError,IdentityChanged) as exc:
        metadata_failure(evidence,role,rec,raw,exc)
        raise


def captured_metadata(plan,cfg,role,rec,*,phase='captured'):
    if plan.get('mode')=='legacy-handover':legacy_metadata(cfg,role,rec)
    elif plan.get('mode') in ('versioned-handover','provider-pause'):
        handover_metadata(cfg,role,rec,allow_timestamp=('metadataImage' in rec),
            evidence=dict(plan=plan,phase=phase))


def stop_receipt(plan,role):
    request=Path(plan['work'])/('stop-'+role+'-request.json');outcome=request.with_name('stop-'+role+'-outcome.json')
    if not request.exists():return {'state':'not_requested'}
    value=obj(request,16384)
    if value.get('key')!=plan['key'] or value.get('role')!=role or value.get('child')!=plan['roles'][role]['child'] or value.get('planSha256')!=digest(Path(plan['work'])/'recovery-plan.json'):
        raise ValueError('Stop claim changed; do not replay')
    if not outcome.exists():return {'state':'unknown','replayAllowed':False}
    result=obj(outcome,16384)
    if result.get('requestSha256')!=digest(request):raise ValueError('Stop receipt/claim mismatch')
    return result


def stop_legacy(file,sha,role):
    """One POST on a socket owned by the captured child; no retry on lost ACK."""
    return stop_handover_once(file,sha,role,'legacy-handover')


def stop_handover(file,sha,role):
    """Versioned service handover only; unknown claims never repeat a POST."""
    return stop_handover_once(file,sha,role,'versioned-handover')


def stop_handover_once(file,sha,role,mode):
    plan,cfg=load_plan(file,sha)
    if plan.get('mode')!=mode or role not in plan['roles']:raise ValueError('Not the requested handover mode/role')
    with locked(plan):
        current=state(plan)
        if current['state']!='armed' or time.time()>=current['deadline']:raise ValueError('Handover is not armed within its deadline')
        prior=stop_receipt(plan,role)
        if prior['state']!='not_requested':return prior
        rec=plan['roles'][role];captured_metadata(plan,cfg,role,rec,phase='before-stop-request')
        if not exact(rec['guardian']) or not exact(rec['child']):raise IdentityChanged('Legacy service is no longer the captured generation')
        if parent_pid(rec['child'])!=rec['guardian']['pid']:raise IdentityChanged('Legacy process ownership changed')
        request=Path(plan['work'])/('stop-'+role+'-request.json')
        create(request,dict(key=plan['key'],role=role,child=rec['child'],planSha256=sha,requestedAt=now()))
        result=dict(state='unknown',replayAllowed=False,requestSha256=digest(request))
        body=None
        connection=http.client.HTTPConnection('127.0.0.1',cfg['managerPort'] if role=='manager' else cfg['port'],timeout=3)
        try:
            connection.connect()
            if loopback_peer_pid(connection.sock)!=rec['child']['pid'] or not exact(rec['child']):raise IdentityChanged('Connected shutdown endpoint is not the captured service')
            if mode=='versioned-handover':
                captured_metadata(plan,cfg,role,rec,phase='before-stop-post')
                if not exact(rec['guardian']) or parent_pid(rec['child'])!=rec['guardian']['pid']:
                    raise IdentityChanged('Versioned service ownership changed before stop')
            connection.request('POST','/internal/shutdown',body='{}',headers={'Content-Type':'application/json','Connection':'close'})
            response=connection.getresponse();body=response.read(4097)
            result['httpStatus']=response.status
            if response.status in (400,401,403,405,409,422):result['state']='rejected'
            elif response.status==200 and len(body)<=4096:
                value=json.loads(body)
                if isinstance(value,dict) and value.get('ok') is True and value.get('pid',rec['child']['pid'])==rec['child']['pid']:
                    result.update(state='accepted',acceptedAt=now())
        except (OSError,ValueError,IdentityChanged,http.client.HTTPException) as exc:
            result['error']=str(exc)
        finally:connection.close()
        if body is not None and result['state']!='accepted':
            captured=body[:4097]
            result['responseEvidence']=dict(version=1,key=plan['key'],role=role,
                phase='stop-response',category=('http_rejected' if result['state']=='rejected' else 'http_unconfirmed'),
                requestSha256=result['requestSha256'],httpStatus=result['httpStatus'],
                bodyEncoding='base64',bodyBase64=base64.b64encode(captured).decode('ascii'),
                bodySha256=hashlib.sha256(captured).hexdigest(),bodyReadBytes=len(body),
                bodyStoredBytes=len(captured),bodyReadLimit=4097,bodyMayBeTruncated=(len(body)>=4097))
        create(request.with_name('stop-'+role+'-outcome.json'),result)
        return result


def load_plan(file,sha):
    file=Path(file).resolve()
    if digest(file)!=sha:raise ValueError('Recovery plan seal changed')
    plan=obj(file,8*1024*1024)
    handover=validate_plan_fields(plan,file)
    cfg=obj(plan['config'])
    if digest(plan['config'])!=plan['configSha256']:raise ValueError('Owner configuration changed; preserved')
    if str(trusted_source(cfg))!=plan['source'] or str(Path(cfg['assets']).resolve())!=plan['assets']:
        raise ValueError('Source or assets root changed')
    for record in plan['files']:file_paths(plan,record)
    protected_files(cfg,Path(plan['source']),plan['roles'],{Path(r['path']) for r in plan['files']},plan.get('protected'))
    controller_seal(cfg,Path(plan['source']),plan['controller']['path'],plan['controller']['sha256'])
    if plan.get('mode') in ('versioned-handover','provider-pause') and digest(Path(plan['controller']['path'])/'maintenance_recovery.py')!=digest(__file__):
        raise ValueError('Versioned handover requires this reviewed recovery controller')
    if handover:handover_selection(plan,cfg)
    if plan.get('mode')=='provider-pause':pause_binding(plan,cfg,execution=False)
    return plan,cfg


def prepare(spec_file,*,legacy=False,handover=False,pause=False):
    if pause:
        if legacy or handover:raise ValueError("Choose one maintenance mode")
        handover=True
    if legacy and handover:raise ValueError('Choose one explicit handover mode')
    spec=obj(spec_file,8*1024*1024);cfg_file=Path(spec['config']).resolve();cfg=obj(cfg_file)
    work=Path(spec['work']).resolve();work.mkdir(parents=True,exist_ok=True)
    plan_file=work/'recovery-plan.json'
    if plan_file.exists() or (work/'images').exists():raise ValueError('Plan already prepared; inspect existing intent')
    source=trusted_source(cfg);assets=Path(cfg['assets']).resolve()
    if any(under(work,p) for p in (source,assets)):raise ValueError('Recovery images must be outside published roots')
    seconds=spec['deadlineSeconds'];roles=spec['roles']
    if type(seconds) is not int or not 1<=seconds<=5400:raise ValueError('Invalid deadline')
    if not isinstance(roles,list) or not roles or len(roles)!=len(set(roles)) or set(roles)-{'manager','web'}:raise ValueError('Invalid roles')
    # Keep the other live service available. An interrupted multi-role stop
    # cannot be made atomic against legacy services which lack stop receipts.
    if (legacy or handover) and not pause and len(roles)!=1:raise ValueError('Handover is one service at a time')
    if not re.fullmatch(r'[A-Za-z0-9.-]{4,80}',spec['key']):raise ValueError('Invalid recovery key')
    if spec.get('rollbackCompatible') is not True:raise ValueError('Rollback compatibility must be reviewed')
    captured={}
    provider_roles=obj(spec['provider']['plan'])['roles'] if pause else {}
    for role in roles:
        metadata=Path(cfg['runtime'])/(role+'-process.json')
        if handover and not pause:raw,meta=read_metadata_image(metadata)
        else:meta=obj(metadata,16384)
        if legacy:
            if set(meta)!={'guardianPid','pid','role'} or meta['role']!=role:raise ValueError('Exact legacy metadata shape required; preserve unknown fields')
            guardian=identity(meta['guardianPid']);child=identity(meta['pid'])
            python={str(Path(cfg['python']).resolve()).lower(),str(Path(cfg['python']).with_name('pythonw.exe').resolve()).lower()}
            if not guardian or not child or guardian['exe'].lower() not in python or child['exe'].lower()!=str(Path(cfg['node']).resolve()).lower():raise IdentityChanged('Legacy executables do not match reviewed configuration')
            if parent_pid(child)!=guardian['pid'] or int(child['created'])<int(guardian['created']):raise IdentityChanged('Legacy process tree differs')
            captured[role]={'guardian':guardian,'child':child,'metadataSha256':digest(metadata)}
            continue
        if meta.get('role')!=role or not meta.get('generation'):raise ValueError('Versioned guardian metadata required')
        guardian=identity(meta['guardianPid'])
        if not guardian or guardian['created']!=meta['guardianCreated']:raise ValueError('Guardian generation changed')
        child=identity(meta['pid'])
        if not child:raise ValueError('Service is not live')
        captured[role]={'guardian':guardian,'child':child,'generation':meta['generation']}
        if handover:
            python={str(Path(cfg['python']).resolve()).lower(),str(Path(cfg['python']).with_name('pythonw.exe').resolve()).lower()}
            if guardian['exe'].lower() not in python or child['exe'].lower()!=str(Path(cfg['node']).resolve()).lower():raise IdentityChanged('Versioned handover executable changed')
            if parent_pid(child)!=guardian['pid'] or int(child['created'])<int(guardian['created']):raise IdentityChanged('Versioned handover ownership changed')
            if not pause:
                captured[role].update(metadataSha256=hashlib.sha256(raw).hexdigest(),metadataImage=raw.decode('utf-8'))
            else:captured[role]['metadataSha256']=digest(metadata)
            if pause and 'metadataImage' in provider_roles[role]:
                bound=provider_roles[role]
                if set(bound)!={'guardian','child','generation','metadataSha256','metadataImage'} or any(bound[k]!=captured[role][k] for k in ('guardian','child','generation')):
                    raise IdentityChanged('Captured pause role identity changed')
                captured[role]=dict(bound)
            handover_metadata(cfg,role,captured[role],allow_timestamp=('metadataImage' in captured[role]))
    files=[];targets=set();total=0
    if not isinstance(spec['files'],list) or not (len(spec['files'])==0 if legacy or handover else 1<=len(spec['files'])<=512):raise ValueError('Invalid files')
    # Preflight all paths before writing any backup. Managed data/config is excluded.
    for item in spec['files']:
        target=Path(item['path']).absolute();candidate=Path(item['candidate']).resolve()
        if target.resolve()!=target or not any(under(target,p) for p in (source,assets)):raise ValueError('Invalid target boundary')
        if target in targets or target.is_dir() or candidate.is_dir():raise ValueError('Invalid publication file')
        if any(under(target,Path(cfg[k]).resolve()) for k in ('runtime','work','projects','userRoot','kit')):raise ValueError('Data files cannot be rolled back')
        targets.add(target);total+=target.stat().st_size+candidate.stat().st_size
        if total>256*1024*1024:raise ValueError('Recovery images exceed budget')
        files.append((target,candidate))
    protected=spec.get('protected')
    protected_files(cfg,source,roles,targets,protected)
    controller=controller_seal(cfg,source,spec['controller'])
    if handover and digest(Path(controller['path'])/'maintenance_recovery.py')!=digest(__file__):
        raise ValueError('Versioned handover requires this reviewed recovery controller')
    selection=None
    if legacy or handover:
        bindings=bounded_selection_files(Path(cfg['runtime'])/'task-generations/bindings')
        if not bindings:raise ValueError('An independently selected recovery generation is required before handover')
        selection=dict(generation=spec['generation'],binding=str(bindings[-1].resolve()),sha256=digest(bindings[-1]))
        handover_selection(dict(selection=selection,roles=captured,config=str(cfg_file),source=str(source),controller=controller),cfg)
        for role,rec in captured.items():
            if legacy:legacy_metadata(cfg,role,rec)
            else:handover_metadata(cfg,role,rec,allow_timestamp=('metadataImage' in rec))
    (work/'images').mkdir()
    records=[]
    for index,(target,candidate) in enumerate(files):
        before=work/'images'/f'{index}.before';after=work/'images'/f'{index}.after'
        for src,dst in ((target,before),(candidate,after)):
            with src.open('rb') as a,dst.open('xb') as b:shutil.copyfileobj(a,b,65536);b.flush();os.fsync(b.fileno())
        if digest(target)!=digest(before) or digest(candidate)!=digest(after):raise ValueError('Source changed during preparation')
        records.append(dict(path=str(target),before=str(before),beforeSha256=digest(before),after=str(after),afterSha256=digest(after)))
    plan=dict(version=1,key=spec['key'],config=str(cfg_file),configSha256=digest(cfg_file),source=str(source),assets=str(assets),
        work=str(work),deadlineSeconds=seconds,rollbackCompatible=True,roles=captured,files=records,protected=protected,controller=controller,preparedAt=now())
    if legacy:plan.update(mode='legacy-handover',selection=selection)
    elif handover:plan.update(mode='versioned-handover',selection=selection)
    if pause:
        provider=spec['provider'];p=obj(provider['plan'])
        if set(roles)!={'manager','web'} or captured!=p['roles']:raise ValueError('Exact captured provider roles required')
        plan.update(mode='provider-pause',provider=provider,providerPayloadSha=spec['providerPayloadSha'],applicationPlanSha=digest(work/'application-plan.json'),originalDeadline=p['deadline'],servicesRecovery='closed-data-readers-v1')
        pause_binding(plan,cfg,execution=False)
    create(plan_file,plan)
    create(statefile(plan),dict(state='prepared',key=plan['key'],updatedAt=now()))
    return dict(plan=str(plan_file),sha256=digest(plan_file))


def arm(file,sha,launch_file):
    plan,cfg=load_plan(file,sha)
    if plan.get('mode')=='provider-pause':raise ValueError('Use the bound provider arm_pause route')
    launch=obj(launch_file)
    if launch['key']!=plan['key'] or str(Path(launch['work']).resolve())!=plan['work']:raise ValueError('Launch/plan mismatch')
    if launch.get('recoveryPlanSha256')!=sha:raise ValueError('Launch did not authorize this plan')
    claim=obj(Path(plan['work'])/'maintenance-execution.json')
    owner={'pid':claim['wrapperPid'],'created':claim['wrapperCreated'],'exe':claim['wrapperExe']}
    if not exact(owner):raise ValueError('Maintenance owner is not live')
    with locked(plan):
        if state(plan)['state']!='prepared':raise ValueError('Recovery already armed; do not repeat')
        for rec in plan['files']:
            if digest(rec['path'])!=rec['beforeSha256']:raise ValueError('Owner source changed before arm')
        for role,rec in plan['roles'].items():
            captured_metadata(plan,cfg,role,rec,phase='before-arm')
            if not exact(rec['guardian']) or not exact(rec['child']):raise ValueError('Captured generation is no longer live')
        status(plan,dict(state='armed',key=plan['key'],owner=owner,deadline=time.time()+plan['deadlineSeconds']))
        create(pointer(cfg),dict(version=1,key=plan['key'],plan=str(Path(file).resolve()),sha256=sha))
    return dict(state='armed',key=plan['key'])


def replace_known(target,expected,image,desired,journal):
    return guarded_replace(target,expected,image,desired,journal)


def publish(file,sha):
    plan,cfg=load_plan(file,sha)
    if plan.get('mode')=='provider-pause':raise ValueError('Use the bound provider restart route')
    with locked(plan):
        current=state(plan)
        if current['state']!='armed' or time.time()>=current['deadline']:raise ValueError('Recovery intent is not publishable')
        for rec in plan['roles'].values():
            if exact(rec['guardian']) or exact(rec['child']):raise ValueError('Services must stop before publishing')
        for rec in plan['files']:
            if digest(rec['path'])!=rec['beforeSha256'] or digest(rec['after'])!=rec['afterSha256']:raise ValueError('Publication preflight changed')
        for rec in plan['files']:
            target,_,after=file_paths(plan,rec)
            replace_known(target,rec['beforeSha256'],after,rec['afterSha256'],Path(plan['work'])/'file-operations')
        status(plan,dict(current,state='published',publishedAt=now()))
    return dict(state='published',key=plan['key'])


def retire(plan,cfg,final):
    status(plan,final)
    file=Path(plan['work'])/'recovery-plan.json'
    if not remove_handover_pointer(cfg,file,digest(file),plan['key']):raise ValueError('Active intent changed')


def remove_handover_pointer(cfg,file,sha,key):
    """Delete only the same held pointer object; a late owner replacement wins."""
    p=pointer(cfg)
    try:
        with p.open('rb') as stream:raw=stream.read(16385)
    except FileNotFoundError:return False
    if len(raw)>16384:raise ValueError('Recovery pointer exceeds limit')
    value=json.loads(raw.decode('utf-8-sig'))
    if value.get('key')!=key or value.get('sha256')!=sha or Path(value.get('plan','')).resolve()!=Path(file).resolve():return False
    try:
        with exclusive(p) as (k,h):
            if digest_handle(k,h)!=hashlib.sha256(raw).hexdigest():return False
            discard_handle(k,h)
    except FileNotFoundError:return False
    return True


def retire_unissued(file,sha,failure_proof):
    """Retire a positively finished action-free handover, preserving receipts."""
    plan,cfg=load_plan(file,sha);work=Path(plan['work'])
    if not is_handover(plan) or plan['files']:raise ValueError('Unissued retirement requires a handover plan')
    proof_file=Path(failure_proof['path']).resolve()
    if not under(proof_file,work) or digest(proof_file)!=failure_proof['sha256']:raise ValueError('Unissued proof changed')
    proof=obj(proof_file,16384)
    if proof.get('state')!='failed_before_stop' or proof.get('key')!=plan['key'] or proof.get('planSha256')!=sha:
        raise ValueError('Unissued proof does not bind this plan')
    receipt_file=work/'maintenance-result.json';ref=proof['maintenanceReceipt']
    if Path(ref['path']).resolve()!=receipt_file or digest(receipt_file)!=ref['sha256']:raise ValueError('Failed maintenance receipt changed')
    lease=Lease(work/'maintenance-owner.lock')
    try:
      with locked(plan):
        current=state(plan);p=pointer(cfg)
        def own_pointer():
            if not p.exists():return False
            value=obj(p,16384)
            return value.get('key')==plan['key'] and value.get('sha256')==sha and Path(value.get('plan','')).resolve()==Path(file).resolve()
        if current['state']=='aborted_before_stop':
            if current.get('unissuedProof')!=failure_proof:raise ValueError('Retirement proof differs')
            remove_handover_pointer(cfg,file,sha,plan['key'])
            return dict(state='aborted_before_stop',key=plan['key'],alreadyRetired=True)
        if current['state'] not in ('armed','blocked') or not own_pointer():raise ValueError('No exact unissued recovery pointer')
        if list(work.glob('stop-*-request.json')) or list(work.glob('stop-*-outcome.json')):
            raise ValueError('A stop may have been issued; do not retire')
        if (work/'replacement-start-claim.json').exists() or (work/'replacement-start-result.json').exists() or (work/'file-operations').exists():
            raise ValueError('A service/publication action may have been issued')
        receipt=obj(receipt_file);claim=obj(work/'maintenance-execution.json')
        if receipt.get('state')!='failed' or not receipt.get('completedAt'):raise ValueError('Maintenance failure is not finished')
        wrapper=dict(pid=receipt['wrapperPid'],created=receipt['wrapperCreated'],exe=receipt['wrapperExe'])
        if any(receipt.get(k)!=claim.get(k) for k in ('wrapperPid','wrapperCreated','wrapperExe')) or wrapper!=current['owner']:
            raise ValueError('Failure process does not own this plan')
        if Path(wrapper['exe']).resolve()!=Path(cfg['powershell']).resolve():raise ValueError('Unexpected maintenance wrapper')
        def exited(expected):
            try:return not exact(expected)
            except IdentityChanged:return True
        if not exited(wrapper):raise ValueError('Maintenance wrapper is still alive')
        if 'pid' in receipt:
            child=dict(pid=receipt['pid'],created=receipt['processCreated'],exe=cfg['python'])
            if not exited(child):raise ValueError('Maintenance worker is still alive')
        for role,rec in plan['roles'].items():
            captured_metadata(plan,cfg,role,rec)
            if not exact(rec['guardian']) or not exact(rec['child']) or parent_pid(rec['child'])!=rec['guardian']['pid']:
                raise IdentityChanged('Original service generation changed')
            if plan.get('mode')=='versioned-handover' and stopping(cfg['runtime'],role,rec['child']['pid'],rec['generation']):
                raise ValueError('Original service has a stop marker')
            if not healthy(cfg,role,rec['child']['pid'],1):raise ValueError('Original service is not healthy')
        if not own_pointer():raise ValueError('Recovery pointer changed during retirement')
        status(plan,dict(current,state='aborted_before_stop',unissuedProof=failure_proof,retiredAt=now()))
        remove_handover_pointer(cfg,file,sha,plan['key'])
        return dict(state='aborted_before_stop',key=plan['key'],alreadyRetired=False)
    finally:lease.close()


def replacement_healthy(cfg,role,previous):
    meta=obj(Path(cfg['runtime'])/(role+'-process.json'),16384)
    guardian=identity(meta.get('guardianPid'));child=identity(meta.get('pid'))
    python={cfg['python'].lower(),str(Path(cfg['python']).with_name('pythonw.exe')).lower()}
    return bool(guardian and child and meta.get('role')==role and meta.get('state')=='healthy' and
        meta.get('generation') and meta['generation']!=previous.get('generation') and
        (guardian['pid'],guardian['created'])!=(previous['guardian']['pid'],previous['guardian']['created']) and
        guardian['created']==meta.get('guardianCreated') and guardian['exe'].lower() in python and
        child['exe'].lower()==cfg['node'].lower() and int(child['created'])>=int(guardian['created']) and
        healthy(cfg,role,child['pid'],1))


def reconcile(config,allowed):
    cfg=obj(config);p=pointer(cfg)
    if not p.exists():return dict(state='none',holdRoles=[],startRoles=[])
    ref=obj(p,16384)
    # An unreadable/changed seal or config cannot authorize mutation or a new key.
    plan,cfg=load_plan(ref['plan'],ref['sha256']);current=state(plan);roles=list(plan['roles'])
    result=dict(key=plan['key'],holdRoles=roles,startRoles=[],state=current['state'])
    if ref['key']!=plan['key'] or str(Path(config).resolve())!=plan['config']:raise ValueError('Active plan/config mismatch')
    if current['state'] in ('completed','recovered','aborted_before_stop'):
        # Receipt publication and pointer removal can be separated by a crash.
        with locked(plan):
            remove_handover_pointer(cfg,ref['plan'],ref['sha256'],plan['key'])
        return dict(result,holdRoles=[])
    if plan.get('mode')=='provider-pause':return reconcile_pause(plan,cfg,current,allowed)
    if current['state']=='blocked':return result
    if current['state']=='installed_unconfirmed':return dict(result,holdRoles=[])
    if set(roles)-set(allowed):return dict(result,state='owner_task_changed')
    if time.time()<current['deadline']:return dict(result,state='waiting_deadline')
    # Killing the exact wrapper closes its job before recovery touches any files.
    if exact(current['owner']):exact(current['owner'],stop=True)
    worker_lease=Lease(Path(plan['work'])/'maintenance-owner.lock')
    try:
      with locked(plan):
        current=state(plan)
        if current['state'] in ('blocked','completed','recovered','aborted_before_stop'):return dict(result,state=current['state'])
        try:
            reconcile_files(Path(plan['work'])/'file-operations',{r['path']:[r['beforeSha256'],r['afterSha256']] for r in plan['files']})
            if current['state']=='published' or (is_handover(plan) and current['state']!='awaiting_start'):
                # The worker's outcome is still unknown. Observe a live replacement,
                # do not kill it or replay actions that might already have succeeded.
                if all(replacement_healthy(cfg,r,plan['roles'][r]) for r in roles):
                    if any(digest(f['path'])!=f['afterSha256'] for f in plan['files']):raise ValueError('Published files changed')
                    status(plan,dict(current,state='installed_unconfirmed',observedHealthyAt=now()))
                    return dict(result,state='installed_unconfirmed',holdRoles=[])
            if current['state']=='awaiting_start':
                pending=[];all_healthy=True
                for role in roles:
                    meta=obj(Path(cfg['runtime'])/(role+'-process.json'),16384)
                    running=identity(meta['guardianPid'])
                    if running:
                        if running['created']!=meta.get('guardianCreated'):raise IdentityChanged('Unrecognized replacement guardian')
                        if running['exe'].lower() not in (cfg['python'].lower(),str(Path(cfg['python']).with_name('pythonw.exe')).lower()):raise IdentityChanged('Replacement executable changed')
                        if meta.get('state') not in ('healthy','starting') or not healthy(cfg,role,meta.get('pid'),1):all_healthy=False
                    else:pending.append(role);all_healthy=False
                if all_healthy:
                    if any(digest(r['path'])!=r['beforeSha256'] for r in plan['files']):raise ValueError('Restored files changed')
                    retire(plan,cfg,dict(current,state='recovered',recoveredAt=now()))
                    return dict(result,state='recovered',holdRoles=[],startRoles=[])
                return dict(result,state='awaiting_start',startRoles=pending)
            # Validate all recovery bytes and ownership before terminating any service.
            for rec in plan['files']:
                target,before,_=file_paths(plan,rec)
                if digest(target) not in (rec['beforeSha256'],rec['afterSha256']):raise ValueError('Owner source edit preserved')
                if digest(before)!=rec['beforeSha256']:raise ValueError('Rollback image changed')
            adopted=set()
            for role,rec in plan['roles'].items():
                if plan.get('mode')=='versioned-handover':
                    if replacement_healthy(cfg,role,rec):adopted.add(role);continue
                    handover_metadata(cfg,role,rec,recovering=True,allow_timestamp=('metadataImage' in rec),
                        evidence=dict(plan=plan,phase='before-recovery'))
                    receipt=stop_receipt(plan,role)
                    # Marker first, then exact old child liveness: a guardian
                    # cannot retry that child after observing its stop marker.
                    marked=stopping(cfg['runtime'],role,rec['child']['pid'],rec['generation'])
                    guardian_alive=exact(rec['guardian']);child_alive=exact(rec['child'])
                    if receipt['state']=='not_requested':raise ValueError('No stop request belongs to this handover')
                    if child_alive and receipt['state']!='accepted' and not marked:
                        raise ValueError('Stop is unconfirmed; live versioned service preserved')
                    if child_alive and (not guardian_alive or parent_pid(rec['child'])!=rec['guardian']['pid']):
                        raise IdentityChanged('Versioned process ownership changed')
                    if guardian_alive and (not marked or not child_alive):
                        # No guardian kill after an unobserved child exit: it
                        # could be creating a retry child. Preserve it and wait.
                        if child_alive and receipt['state']=='accepted':exact(rec['child'],stop=True)
                        return dict(result,state='waiting_original_guardian_exit',holdRoles=roles,startRoles=[])
                    continue
                if plan.get('mode')=='legacy-handover':
                    if replacement_healthy(cfg,role,rec):adopted.add(role);continue
                    legacy_metadata(cfg,role,rec)
                    guardian_alive=exact(rec['guardian']);child_alive=exact(rec['child'])
                    receipt=stop_receipt(plan,role)
                    if child_alive and receipt['state']!='accepted':raise ValueError('Stop is unconfirmed or refused; live legacy service preserved')
                    if receipt['state']=='not_requested':raise ValueError('No stop request belongs to this handover')
                    if child_alive and (not guardian_alive or parent_pid(rec['child'])!=rec['guardian']['pid']):raise IdentityChanged('Legacy process tree changed')
                    continue
                meta=obj(Path(cfg['runtime'])/(role+'-process.json'),16384)
                if meta['guardianPid']!=rec['guardian']['pid'] or meta.get('guardianCreated')!=rec['guardian']['created']:
                    raise IdentityChanged('New service generation preserved')
                if exact(rec['guardian']) and exact(rec['child']) and not stopping(cfg['runtime'],role,rec['child']['pid'],rec['generation']):
                    raise ValueError('Stop was not accepted; live service preserved')
            for role,rec in plan['roles'].items():
                if role in adopted:continue
                if exact(rec['guardian']):exact(rec['guardian'],stop=True)
                deadline=time.monotonic()+5
                while exact(rec['child']):
                    if time.monotonic()>=deadline:raise TimeoutError('Owned service child did not exit')
                    time.sleep(.05)
            for rec in plan['files']:
                target,before,_=file_paths(plan,rec)
                if digest(target)==rec['afterSha256'] and rec['afterSha256']!=rec['beforeSha256']:
                    replace_known(target,rec['afterSha256'],before,rec['beforeSha256'],Path(plan['work'])/'file-operations')
            if any(digest(r['path'])!=r['beforeSha256'] for r in plan['files']):raise ValueError('Rollback verification failed')
            status(plan,dict(current,state='awaiting_start',rollbackVerifiedAt=now()))
            return dict(result,state='awaiting_start',startRoles=[role for role in roles if role not in adopted])
        except (ValueError,IdentityChanged) as exc:
            status(plan,dict(current,state='blocked',reason=str(exc)))
            return dict(result,state='blocked',reason=str(exc))
    finally:worker_lease.close()


class CompletionPending(ValueError):
    """A negative health observation before any completion mutation."""
    def __init__(self,observation):
        super().__init__('Replacement health is not ready; completion is unissued')
        self.observation=observation


def completion_role(cfg,role,previous):
    """Fresh strict identity, independent of a fallible HTTP health probe."""
    file=Path(cfg['runtime'])/(role+'-process.json');meta=obj(file,16384)
    guardian=identity(meta.get('guardianPid'));child=identity(meta.get('pid'))
    python={cfg['python'].lower(),str(Path(cfg['python']).with_name('pythonw.exe')).lower()}
    if (not guardian or not child or guardian['exe'].lower() not in python or
        child['exe'].lower()!=cfg['node'].lower() or int(child['created'])<int(guardian['created']) or
        parent_pid(child)!=guardian['pid'] or not meta.get('generation') or
        meta['generation']==previous.get('generation') or
        (guardian['pid'],guardian['created'])==(previous['guardian']['pid'],previous['guardian']['created'])):
        raise IdentityChanged('Completion replacement identity changed')
    rec=dict(guardian=guardian,child=child,generation=meta['generation'],metadataSha256=digest(file))
    handover_metadata(cfg,role,rec)
    if stopping(cfg['runtime'],role,child['pid'],rec['generation']):raise IdentityChanged('Completion replacement is stopping')
    return {key:rec[key] for key in ('guardian','child','generation')}


def completion_observation(file,sha,plan,cfg,current,owner,previous):
    if plan.get('mode')!='versioned-handover':raise ValueError('Strict completion requires a versioned handover')
    claim=obj(Path(plan['work'])/'maintenance-execution.json')
    claimed_owner=dict(pid=claim['wrapperPid'],created=claim['wrapperCreated'],exe=claim['wrapperExe'])
    if (current.get('key')!=plan['key'] or current.get('owner')!=owner or
        claimed_owner!=owner or Path(owner['exe']).resolve()!=Path(cfg['powershell']).resolve() or not exact(owner)):
        raise IdentityChanged('Completion maintenance owner changed')
    if time.time()>=current['deadline']:raise TimeoutError('Original completion deadline expired')
    pointer_file=pointer(cfg)
    expected=dict(version=1,key=plan['key'],plan=str(Path(file).resolve()),sha256=sha)
    if obj(pointer_file,16384)!=expected:raise ValueError('Completion pointer changed')
    value=dict(stateSha256=digest(statefile(plan)),pointerSha256=digest(pointer_file),
               roles={role:completion_role(cfg,role,rec) for role,rec in plan['roles'].items()})
    if previous is not None and value!=previous:raise IdentityChanged('Completion observation changed')
    return value


def complete(file,sha,*,expected_owner=None,observation=None):
    if observation is not None and expected_owner is None:raise ValueError('Completion observation requires its owner')
    plan,cfg=load_plan(file,sha)
    if plan.get('mode')=='provider-pause':raise ValueError('Use the bound provider restart route')
    with locked(plan):
        current=state(plan)
        if current['state']!='published':raise ValueError('Intent has no confirmed publication')
        if any(digest(r['path'])!=r['afterSha256'] for r in plan['files']):raise ValueError('Published release incomplete')
        if expected_owner is not None:
            observed=completion_observation(file,sha,plan,cfg,current,expected_owner,observation)
            ready=all(healthy(cfg,role,rec['child']['pid'],1) for role,rec in observed['roles'].items())
            # A negative probe cannot hide a concurrent owner/identity/seal change.
            fresh,fresh_cfg=load_plan(file,sha)
            completion_observation(file,sha,fresh,fresh_cfg,state(fresh),expected_owner,observed)
            if not ready:raise CompletionPending(observed)
            try:retire(plan,cfg,dict(current,state='completed',completedAt=now()))
            except Exception as exc:
                # A lost result after the first status/pointer mutation is unknown.
                # Even an exception of the pending type here must never be retried.
                raise ValueError('Completion mutation is unconfirmed; no retry') from exc
            return dict(state='completed',key=plan['key'])
        for role in plan['roles']:
            if is_handover(plan) and not replacement_healthy(cfg,role,plan['roles'][role]):raise ValueError('Replacement identity is not confirmed')
            meta=obj(Path(cfg['runtime'])/(role+'-process.json'),16384)
            if not healthy(cfg,role,meta.get('pid'),1):raise ValueError('Replacement is not healthy')
        retire(plan,cfg,dict(current,state='completed',completedAt=now()))
    return dict(state='completed',key=plan['key'])


def pause_binding(plan,cfg,execution=True):
    """Exact provider contract; no archive discovery or assertion-only recovery."""
    if plan.get('servicesRecovery') not in (None,'closed-data-readers-v1'):raise ValueError('Unknown pause services recovery contract')
    ref=plan['provider'];work=Path(plan['work'])
    if set(ref)!={'plan','sha256','package'} or Path(ref['plan']).resolve()!=work/'provider-plan.json' or digest(ref['plan'])!=ref['sha256']:raise ValueError('Pause provider binding changed')
    p=obj(ref['plan']);root=Path(ref['package']).resolve()
    import math
    at=p['admission']['at'];end=p['deadline']
    if (type(at) not in (int,float) or type(end) not in (int,float) or not math.isfinite(at) or not math.isfinite(end) or
        not at<end<=at+300 or digest(p['admission']['path'])!=p['admission']['sha256']):raise ValueError('Original pause admission changed')
    if (p['key']!=plan['key'] or p['work']!=plan['work'] or p['config']!=plan['config'] or p['configSha']!=plan['configSha256'] or p['roles']!=plan['roles'] or
        p['deadline']!=plan['originalDeadline'] or p.get('restartAndReindexAuthorized') is not True):raise ValueError('Pause identity/deadline differs')
    if p['selection']!={'generation':plan['selection']['generation'],'controller':plan['controller']['path'],'bindingSha':plan['selection']['sha256']}:raise ValueError('Pause selection differs')
    for name,seal in (('input-pins.json',p['sourcePinsSha']),('resources.json',p['resourcesSha']),('payload-pins.json',plan['providerPayloadSha'])):
        if digest(root/name)!=seal:raise ValueError('Pause provider seal changed')
    for file,seal in obj(root/'input-pins.json').items():
        if digest(file)!=seal:raise ValueError('Pause input changed')
    payload=obj(root/'payload-pins.json')
    if not {'provider.py','services.py','held_guard.py'}<=set(payload):raise ValueError('Incomplete pause provider seal')
    for name,seal in payload.items():
        if Path(name).name!=name or digest(root/name)!=seal:raise ValueError('Pause payload changed')
    app=work/'application-plan.json'
    if digest(app)!=plan['applicationPlanSha']:raise ValueError('Pause application seal changed')
    a=obj(app)
    if a.get('version')!=2 or a.get('supervised') is not True or any(a[k]!=p[k] for k in ('key','work','config','configSha')):raise ValueError('Pause application identity changed')
    if not execution:return p,a,None,root
    if obj(work/'execution-claim.json')['planSha']!=plan['applicationPlanSha']:raise ValueError('Pause application claim changed')
    w=obj(work/'worker-process.json');pc=obj(work/'provider-claim.json')
    if (w['workerSha']!=a['workerSha'] or obj(work/'worker-claim.json')['workerSha']!=a['workerSha'] or digest(a['worker'])!=a['workerSha'] or
        pc.get('noReplay') is not True or pc['process']!=w['process'] or pc['planSha']!=ref['sha256']):raise ValueError('Pause worker identity changed')
    if digest(p['owner']['path'])!=p['owner']['sha256']:raise ValueError('Pause owner baseline changed')
    return p,a,w['process'],root


def pause_owner(plan,cfg):
    # Reuse the provider's exact owner/policy/currentExecution/Stop/pending guard,
    # without re-minting its expired application clock or replaying its worker.
    import importlib.util,sqlite3
    from contextlib import closing
    p,a,worker,root=pause_binding(plan,cfg)
    spec=importlib.util.spec_from_file_location('pause_held_guard',root/'held_guard.py')
    guard=importlib.util.module_from_spec(spec);spec.loader.exec_module(guard)
    with closing(sqlite3.connect(Path(cfg.get('databasePath') or Path(cfg['runtime'])/'workspace.sqlite').as_uri()+'?mode=ro',uri=True,timeout=0)) as db:
        db.execute('PRAGMA query_only=ON');db.execute('BEGIN');guard.check(a,obj(p['owner']['path']),db)
    return worker


def pause_pointer(plan,cfg):
    ref=obj(pointer(cfg),16384)
    if ref!={'version':1,'key':plan['key'],'plan':str(Path(plan['work'])/'recovery-plan.json'),'sha256':digest(Path(plan['work'])/'recovery-plan.json')}:raise ValueError('Foreign recovery pointer preserved')


def arm_pause(file,sha):
    """Called once under the provider's existing service-recovery lease, before Stop."""
    plan,cfg=load_plan(file,sha)
    if plan.get('mode')!='provider-pause':raise ValueError('Not a provider pause')
    worker=pause_owner(plan,cfg)
    if worker!=identity(os.getpid()) or time.time()>=plan['originalDeadline']:raise ValueError('Pause owner/deadline changed')
    with locked(plan):
        if state(plan)['state']!='prepared':raise ValueError('Pause already spent')
        for role,rec in plan['roles'].items():
            handover_metadata(cfg,role,rec,allow_timestamp=True)
            if not exact(rec['guardian']) or not exact(rec['child']) or parent_pid(rec['child'])!=rec['guardian']['pid']:raise IdentityChanged('Pause role changed')
        status(plan,dict(state='armed',key=plan['key'],owner=worker,deadline=plan['originalDeadline']))
        create(pointer(cfg),dict(version=1,key=plan['key'],plan=str(Path(file).resolve()),sha256=sha))


def pause_effect_free(plan):
    # The pinned provider creates data/ before any native/SQL write. Require
    # worker death + leases before relying on absence. Never infer from exit0.
    work=Path(plan['work'])
    names=('data','readers.json','provider-proof.json','application-worker-result.json','rollback-boundary-closed.json','restart-manager.json','restart-web.json')
    if any(os.path.lexists(work/n) for n in names):raise ValueError('Provider data/restart may have begun; inspect only')


def pause_start_claimed(plan,role):
    # Both the worker and recovery dispatcher own one-shot Start claims.
    for prefix in ('restart-','recovery-start-'):
        try:(Path(plan['work'])/(prefix+role+'.json')).lstat()
        except FileNotFoundError:continue
        else:return True
    return False


def pause_data_facts(plan,cfg):
    """Positive closed boundary, bound to a NEW sealed plan and pinned producer."""
    if plan.get('servicesRecovery')!='closed-data-readers-v1':raise ValueError('No post-data recovery authority in this plan')
    p,a,worker,root=pause_binding(plan,cfg);work=Path(plan['work'])
    applied=obj(work/'data/applied.json');readers=obj(work/'readers.json')
    expected=dict(state='data_applied',servicesRestarted=False,readersReloaded=False,reindexExecuted=False,oldRollbackExpiresOnRestart=True)
    if applied!=expected or any(readers.get(k) is not True for k in ('verified','freshProcess','readOnly')) or not isinstance(readers.get('results'),list) or not readers['results']:
        raise ValueError('Data/readers are not positively complete')
    if any(os.path.lexists(work/n) for n in ('data/rollback-claim.json','data/rolled-back.json')):raise ValueError('Rollback outcome requires inspection')
    return dict(kind='provider-post-data-services-v1',key=plan['key'],worker=worker,
        providerPlanSha=plan['provider']['sha256'],applicationPlanSha=plan['applicationPlanSha'],
        recoveryPlanSha=digest(work/'recovery-plan.json'),providerPayloadSha=plan['providerPayloadSha'],
        originalDeadline=plan['originalDeadline'],stage='data_readers_closed',closed=['sqlite','native','entity'],
        evidence={n:digest(work/n) for n in ('data/applied.json','readers.json')})


def pause_data_closed(file,sha):
    # Called by the pinned provider only AFTER its SQL/native/entity scopes exit,
    # while both service leases are held. Death releases all remaining OS leases.
    plan,cfg=load_plan(file,sha);pause_pointer(plan,cfg);worker=pause_owner(plan,cfg)
    if worker!=identity(os.getpid()) or time.time()>=plan['originalDeadline']:raise ValueError('Data boundary owner/deadline changed')
    with locked(plan):
        current=state(plan)
        if current['state']!='armed' or current['owner']!=worker or not pause_unclaimed(plan):raise ValueError('Data boundary already advanced')
        facts=pause_data_facts(plan,cfg)
        # No clock refresh. A late check fails before publishing recovery proof.
        if pause_owner(plan,cfg)!=worker or time.time()>=plan['originalDeadline']:raise ValueError('Data boundary owner/deadline changed')
        create(Path(plan['work'])/'rollback-boundary-closed.json',facts)


def pause_services_eligible(plan,cfg):
    file=Path(plan['work'])/'rollback-boundary-closed.json'
    if not os.path.lexists(file):
        pause_effect_free(plan);return False
    if obj(file)!=pause_data_facts(plan,cfg):raise ValueError('Closed data boundary changed')
    return True


def pause_candidates(plan,cfg,post_data=False):
    pending=[];work=Path(plan['work'])
    for role in ('web','manager'):
        rec=plan['roles'][role]
        if post_data:
            receipt=obj(work/('stop-'+role+'.json'))
            if receipt!={'state':'accepted','role':role,'child':rec['child'],'noReplay':True}:raise ValueError('No exact accepted provider Stop')
        claimed=pause_start_claimed(plan,role)
        if replacement_healthy(cfg,role,rec):
            if post_data:
                if not claimed:raise ValueError('Replacement has no bound Start claim')
                completion_role(cfg,role,rec)  # exact generation/executable/parent/stop identity
            continue
        if claimed:
            pending.append(role);continue  # issued/unknown: observation only
        handover_metadata(cfg,role,rec,recovering=True,allow_timestamp=True)
        live_child=exact(rec['child']);live_guardian=exact(rec['guardian'])
        if live_child or live_guardian:
            if not post_data and live_child and live_guardian and parent_pid(rec['child'])==rec['guardian']['pid'] and healthy(cfg,role,rec['child']['pid'],1):continue
            raise ValueError('Original role still exiting or unknown; preserve it')
        receipt=obj(work/('stop-'+role+'.json'))
        if receipt!={'state':'accepted','role':role,'child':rec['child'],'noReplay':True}:raise ValueError('No exact accepted provider Stop')
        if not stopping(cfg['runtime'],role,rec['child']['pid'],rec['generation']):raise ValueError('Stop marker changed; preserve manual/unknown stop')
        pending.append(role)
    return pending


def pause_unclaimed(plan):
    # Access denied/unknown directory is not evidence of absent Start claims.
    return not any(pause_start_claimed(plan,r) for r in ('web','manager'))


def reconcile_pause(plan,cfg,current,allowed):
    roles=list(plan['roles']);result=dict(key=plan['key'],holdRoles=roles,startRoles=[],state=current['state'],replayAllowed=False)
    if set(roles)-set(allowed):return dict(result,state='owner_task_changed')
    # Historical blocked states, including unexplained WinError5, stay blocked.
    if current['state']=='blocked':return dict(result,reason=current.get('reason','inspect_required'),diagnostic=current.get('diagnostic'))
    if time.time()<current['deadline']:return dict(result,state='waiting_deadline')
    operation='recovery_lease'
    try:
        with locked(plan):
            operation='state_read';current=state(plan)
            if current['state']=='blocked':return dict(result,state='blocked',reason=current.get('reason','inspect_required'))
            operation='pointer';pause_pointer(plan,cfg)
            operation='binding';_,_,worker,_=pause_binding(plan,cfg)
            if worker!=current['owner']:raise ValueError('Pause worker changed')
            operation='worker_exit'
            if exact(worker):return dict(result,state='waiting_provider_exit')
            operation='owner';pause_owner(plan,cfg)
            operation='effects';post_data=pause_services_eligible(plan,cfg)
            operation='candidates';pending=pause_candidates(plan,cfg,post_data)
            if not pending:
                operation='owner';pause_owner(plan,cfg)
                operation='effects';pause_services_eligible(plan,cfg)
                operation='retire'
                retire(plan,cfg,dict(current,state='recovered',recoveredAt=now(),servicesOnly=True,dataReplayed=False))
                return dict(result,state='recovered',holdRoles=[])
            pending=[r for r in pending if not pause_start_claimed(plan,r)]
            if not pending:return dict(result,state='start_outcome_unknown',reason='Start claimed; inspect health, never replay')
            operation='owner';pause_owner(plan,cfg)
            leases=[]
            try:
                operation='candidates';pending=[r for r in pause_candidates(plan,cfg,post_data) if not pause_start_claimed(plan,r)]
                operation='role_lease'
                for role in pending:leases.append(Lease(Path(cfg['runtime'])/(role+'.lock')))
                operation='owner';pause_owner(plan,cfg)
                operation='effects'
                if pause_services_eligible(plan,cfg)!=post_data:raise ValueError('Pause data boundary changed')
                operation='candidates'
                if pending!=[r for r in pause_candidates(plan,cfg,post_data) if not pause_start_claimed(plan,r)]:raise ValueError('Pause role set changed')
            finally:
                for lease in reversed(leases):lease.close()
            operation='state_write';status(plan,dict(current,state='awaiting_start',servicesOnly=True))
            return dict(result,state='awaiting_start',startRoles=pending[:1],claimRequired=True)
    except (LeaseBusyError,OSError,ValueError,KeyError,TypeError) as exc:
        diagnostic=pause_error(operation,exc)
        # Only positive sharing/lock conflicts in read-only observation, or an
        # explicitly busy existing lease, before ANY Start claim. Next tick
        # re-runs all full guards; no new timer or service action is issued here.
        readonly=operation in ('state_read','pointer','binding','candidates','owner')
        transient=(isinstance(exc,LeaseBusyError) and operation in ('recovery_lease','role_lease')) or (readonly and isinstance(exc,OSError) and getattr(exc,'winerror',None) in (32,33))
        try:retry=bool(transient and pause_unclaimed(plan))
        except OSError as proof_error:
            retry=False;diagnostic['absenceProofError']=pause_error('start_claim_absence',proof_error)
        reason=type(exc).__name__+': '+str(exc);next_state='observation_retry' if retry else 'blocked'
        value=dict(current,state=next_state,reason=reason,diagnostic=diagnostic,observationRetryAllowed=retry)
        if operation=='recovery_lease':return dict(result,state='lease_busy',diagnostic=diagnostic,observationRetryAllowed=retry)
        try:
            with locked(plan):
                if state(plan)!=current:return dict(result,state='observation_changed',diagnostic=diagnostic)
                status(plan,value)
        except (LeaseBusyError,OSError) as persistence:
            diagnostic['persistenceError']=pause_error('diagnostic_write',persistence)
        return dict(result,state=next_state,reason=reason,diagnostic=diagnostic,observationRetryAllowed=retry)



def claim_pause_start(config,role):
    """One create-only request before Scheduler Start, within the same tick lease."""
    cfg=obj(config);ref=obj(pointer(cfg));plan,cfg=load_plan(ref['plan'],ref['sha256'])
    if plan.get('mode')!='provider-pause' or role not in plan['roles']:raise ValueError('Not a pause role')
    with locked(plan):
        current=state(plan);pause_pointer(plan,cfg)
        if current['state']!='awaiting_start':raise ValueError('Pause not ready for service start')
        worker=pause_owner(plan,cfg)
        if worker!=current['owner']:raise ValueError('Pause worker changed')
        if exact(worker):raise ValueError('Provider still alive')
        post_data=pause_services_eligible(plan,cfg)
        if pause_start_claimed(plan,role):raise ValueError('Start already claimed; never replay')
        lease=Lease(Path(cfg['runtime'])/(role+'.lock'))
        try:
            if [r for r in pause_candidates(plan,cfg,post_data) if not pause_start_claimed(plan,r)][:1]!=[role]:raise ValueError('Role no longer first eligible start')
            pause_owner(plan,cfg)
            create(Path(plan['work'])/('recovery-start-'+role+'.json'),dict(state='unknown',role=role,planSha=ref['sha256'],noReplay=True,at=now()))
        finally:lease.close()
    return dict(startAllowed=True,role=role,key=plan['key'])


def pause_worker_restart(file,sha,completed=False):
    # Only the admitted live worker may release holds after its data/readers stage.
    plan,cfg=load_plan(file,sha);pause_pointer(plan,cfg);worker=pause_owner(plan,cfg)
    if worker!=identity(os.getpid()) or time.time()>=plan['originalDeadline']:raise ValueError('Worker restart boundary changed')
    with locked(plan):
        current=state(plan)
        if current['owner']!=worker or current['state'] not in ('armed','published'):raise ValueError('Worker pause state changed')
        if completed:
            if not all(replacement_healthy(cfg,r,rec) for r,rec in plan['roles'].items()):raise ValueError('Replacement not healthy')
            retire(plan,cfg,dict(current,state='completed',servicesOnly=True))
        else:status(plan,dict(current,state='published',servicesOnly=True))


def main():
    parser=argparse.ArgumentParser();parser.add_argument('action',choices=['prepare','prepare-legacy','prepare-handover','prepare-pause','claim-pause-start','stop-legacy','stop-handover','arm','publish','reconcile','complete'])
    parser.add_argument('--spec');parser.add_argument('--plan');parser.add_argument('--sha');parser.add_argument('--launch');parser.add_argument('--config');parser.add_argument('--allowed',default='');parser.add_argument('--role')
    a=parser.parse_args()
    if a.action=='prepare-pause':return prepare(a.spec,pause=True)
    if a.action=='claim-pause-start':return claim_pause_start(a.config,a.role)
    if a.action=='prepare':return prepare(a.spec)
    if a.action=='prepare-legacy':return prepare(a.spec,legacy=True)
    if a.action=='prepare-handover':return prepare(a.spec,handover=True)
    if a.action=='stop-legacy':return stop_legacy(a.plan,a.sha,a.role)
    if a.action=='stop-handover':return stop_handover(a.plan,a.sha,a.role)
    if a.action=='arm':return arm(a.plan,a.sha,a.launch)
    if a.action=='publish':return publish(a.plan,a.sha)
    if a.action=='complete':return complete(a.plan,a.sha)
    return reconcile(a.config,a.allowed.split(',') if a.allowed else [])


if __name__=='__main__':
    try:print(json.dumps(main(),ensure_ascii=False))
    except (LeaseBusyError,OSError,ValueError,KeyError,IdentityChanged) as exc:
        location=[f'{f.name}:{f.lineno}' for f in traceback.extract_tb(exc.__traceback__)]
        print(json.dumps(dict(state='unknown',error=str(exc),location=location,holdRoles=['manager','web'],startRoles=[]),ensure_ascii=False));sys.exit(1)
