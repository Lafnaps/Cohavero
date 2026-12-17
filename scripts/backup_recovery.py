"""Recover only explicitly journaled scratch from a dead backup attempt.

Caller holds backup-process.lock. Unknown/legacy paths and final ZIPs are never
cleanup targets; a still-running exporter/publisher always wins over cleanup.
"""
import ctypes
import json
import os
from pathlib import Path
import uuid
from backup_storage import ScratchPath,atomic_json,linked

FORMAT='agent-workspace-backup-attempt-v1'

def alive(pid):
    if not isinstance(pid,int) or isinstance(pid,bool) or pid<1:return True
    if os.name!='nt':
        try:os.kill(pid,0);return True
        except ProcessLookupError:return False
        except PermissionError:return True
    from ctypes import wintypes as w
    k=ctypes.WinDLL('kernel32',use_last_error=True)
    k.OpenProcess.argtypes=[w.DWORD,w.BOOL,w.DWORD];k.OpenProcess.restype=w.HANDLE
    k.GetExitCodeProcess.argtypes=[w.HANDLE,ctypes.POINTER(w.DWORD)];k.CloseHandle.argtypes=[w.HANDLE]
    handle=k.OpenProcess(0x1000,False,pid)
    if not handle:return ctypes.get_last_error()!=87  # Access denied/unknown => preserve.
    try:
        code=w.DWORD()
        return not k.GetExitCodeProcess(handle,ctypes.byref(code)) or code.value==259
    finally:k.CloseHandle(handle)

def folder(cfg):
    directory=Path(cfg['runtime'])/'backup-attempts-v1'
    if linked(directory):raise ValueError('Linked backup attempt directory')
    directory.mkdir(parents=True,exist_ok=True)
    return directory

def identity(path):
    path=Path(os.path.abspath(path));st=path.lstat()
    return {'path':str(path),'dev':str(st.st_dev),'ino':str(st.st_ino),'identityFormat':'python-stat-v1'}

def claim(cfg,record,kind):
    row=record['resources'][kind];path=Path(os.path.abspath(row['path']))
    export_name=Path(record['resources']['export']['path']).name
    parents={'export':Path(cfg['work'])/'backup-exports','upload':Path(cfg['backupRoot']),'restore':Path(cfg['cache'])/'backup-restore'}
    parent=Path(os.path.abspath(parents[kind]));expected=export_name+('.upload' if kind=='upload' else '')
    if path.parent!=parent or path.name!=expected or linked(parent) or linked(path):raise ValueError('Recovery path escaped')
    if not path.exists():return None
    st=path.lstat()
    dev,ino=st.st_dev,st.st_ino
    if row.get('identityFormat')=='node-stat-v1' and os.name=='nt':
        # libuv exposes the 32-bit Windows volume serial / 64-bit file index;
        # Python 3.14 exposes the extended serial / file ID. Compare like widths.
        dev&=0xffffffff;ino&=0xffffffffffffffff
    elif row.get('identityFormat') not in ('node-stat-v1','python-stat-v1'):raise ValueError('Unknown recovery identity format')
    if str(dev)!=row['dev'] or str(ino)!=row['ino']:raise ValueError('Recovery identity changed')
    return ScratchPath(path,parent)

def recover(cfg):
    directory=folder(cfg);removed=[];retained=[]
    for file in directory.glob('*.json'):
        try:
            if linked(file) or file.stat().st_size>16384:continue
            record=json.loads(file.read_text(encoding='utf-8'))
            if not isinstance(record,dict):continue
            if record.get('format')!=FORMAT or str(uuid.UUID(file.stem))!=record.get('id'):continue
            if alive(record.get('publisherPid')) or (record.get('exporting',True) and alive(record.get('exporterPid'))):continue
            if set(record['resources'])-{'export','upload','restore'} or 'export' not in record['resources']:raise ValueError('Unknown recovery resource')
            # Validate all targets before deleting any, including replaced directories.
            owned=[claim(cfg,record,kind) for kind in ['restore','upload','export'] if kind in record['resources']]
            for resource in owned:
                if resource:resource.remove()
            file.unlink();removed.append(record['id'])
        except (OSError,ValueError,KeyError,TypeError) as error:retained.append({'id':file.stem,'reason':str(error)[:500]})
    return {'recovered':removed,'retained':retained}

class Attempt:
    def __init__(self,cfg,owner,root):
        self.cfg=cfg;self.file=folder(cfg)/(owner['id']+'.json')
        if linked(self.file):raise ValueError('Linked backup attempt file')
        if self.file.exists():
            record=json.loads(self.file.read_text(encoding='utf-8'))
            if record.get('format')!=FORMAT or record.get('id')!=owner['id'] or record.get('publisherPid')!=owner['pid'] or record.get('exporting',True):
                raise ValueError('Backup attempt binding mismatch')
            claim(cfg,record,'export')
            if Path(record['resources']['export']['path'])!=root:raise ValueError('Backup export binding mismatch')
            self.record=record
        else:
            # Compatible with an older manager: take ownership only after its
            # complete export response. Building old exports remain untracked.
            self.record={'format':FORMAT,'id':owner['id'],'publisherPid':owner['pid'],'exporterPid':None,'exporting':False,'resources':{'export':identity(root)}}
            with self.file.open('x',encoding='utf-8') as stream:json.dump(self.record,stream);stream.flush();os.fsync(stream.fileno())
    def add(self,kind,path):
        self.record['resources'][kind]=identity(path);atomic_json(self.file,self.record)
    def finish(self):
        # Failed cleanup leaves its ownership receipt for a later leased retry.
        if not any(os.path.lexists(row['path']) for row in self.record['resources'].values()):self.file.unlink(missing_ok=True)
