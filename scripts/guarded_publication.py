"""Windows replacement without overwriting a concurrently changed pathname.

Lock and hash the same file object. Rename that object aside, then install with
ReplaceIfExists=False. A durable record permits undo of the missing-path window;
it never permits overwriting a new owner file. Backups stay with this intent.
"""
import ctypes,hashlib,json,os,uuid
from ctypes import wintypes as w
from pathlib import Path
from contextlib import contextmanager


class PublicationConflict(ValueError):pass


def kernel():
    k=ctypes.WinDLL('kernel32',use_last_error=True)
    k.CreateFileW.argtypes=[w.LPCWSTR,w.DWORD,w.DWORD,w.LPVOID,w.DWORD,w.DWORD,w.HANDLE];k.CreateFileW.restype=w.HANDLE
    k.CloseHandle.argtypes=[w.HANDLE]
    k.ReadFile.argtypes=[w.HANDLE,w.LPVOID,w.DWORD,ctypes.POINTER(w.DWORD),w.LPVOID]
    k.WriteFile.argtypes=[w.HANDLE,w.LPCVOID,w.DWORD,ctypes.POINTER(w.DWORD),w.LPVOID]
    k.FlushFileBuffers.argtypes=[w.HANDLE]
    k.SetFilePointerEx.argtypes=[w.HANDLE,ctypes.c_int64,ctypes.POINTER(ctypes.c_int64),w.DWORD]
    k.GetFileInformationByHandle.argtypes=[w.HANDLE,w.LPVOID]
    k.SetFileInformationByHandle.argtypes=[w.HANDLE,ctypes.c_int,w.LPVOID,w.DWORD]
    return k


@contextmanager
def exclusive(path,create=False):
    k=kernel();h=k.CreateFileW(str(path),0xC0010000 if create else 0x80010000,0,None,1 if create else 3,0x00200000,None)
    if h==ctypes.c_void_p(-1).value:raise ctypes.WinError(ctypes.get_last_error())
    try:yield k,h
    finally:k.CloseHandle(h)


def fingerprint(k,h):
    class Info(ctypes.Structure):
        _fields_=[('attrs',w.DWORD),('created',w.FILETIME),('access',w.FILETIME),('write',w.FILETIME),
                  ('volume',w.DWORD),('high',w.DWORD),('low',w.DWORD),('links',w.DWORD),('id_high',w.DWORD),('id_low',w.DWORD)]
    data=Info()
    if not k.GetFileInformationByHandle(h,ctypes.byref(data)):raise ctypes.WinError(ctypes.get_last_error())
    if data.attrs & (0x10|0x400):raise PublicationConflict('Directory/reparse target is not a publication file')
    return f'{data.volume:x}:{data.id_high:x}:{data.id_low:x}:{data.created.dwHighDateTime:x}:{data.created.dwLowDateTime:x}'


def digest_handle(k,h):
    if not k.SetFilePointerEx(h,0,None,0):raise ctypes.WinError(ctypes.get_last_error())
    result=hashlib.sha256();buf=ctypes.create_string_buffer(65536);count=w.DWORD()
    while True:
        if not k.ReadFile(h,buf,len(buf),ctypes.byref(count),None):raise ctypes.WinError(ctypes.get_last_error())
        if not count.value:return result.hexdigest()
        result.update(buf.raw[:count.value])


def rename_handle(k,h,target):
    name=str(Path(target).absolute())
    units=len(name.encode('utf-16-le'))//2
    class Rename(ctypes.Structure):
        _fields_=[('flags',w.DWORD),('root',w.HANDLE),('size',w.DWORD),('name',w.WCHAR*(units+1))]
    data=Rename();data.flags=0;data.root=None;data.size=len(name.encode('utf-16-le'));data.name=name
    if not k.SetFileInformationByHandle(h,3,ctypes.byref(data),ctypes.sizeof(data)):raise ctypes.WinError(ctypes.get_last_error())


def discard_handle(k,h):
    # This exact file was created and held with share=0 for its entire lifetime.
    flag=w.BOOL(True)
    if not k.SetFileInformationByHandle(h,4,ctypes.byref(flag),ctypes.sizeof(flag)):raise ctypes.WinError(ctypes.get_last_error())


def copy_image(k,h,image):
    result=hashlib.sha256()
    with Path(image).open('rb') as src:
        for chunk in iter(lambda:src.read(65536),b''):
            position=0
            while position<len(chunk):
                count=w.DWORD();remaining=chunk[position:]
                if not k.WriteFile(h,remaining,len(remaining),ctypes.byref(count),None):raise ctypes.WinError(ctypes.get_last_error())
                if not 0<count.value<=len(remaining):raise OSError('Invalid publication write length')
                position+=count.value
            result.update(chunk)
    if not k.FlushFileBuffers(h):raise ctypes.WinError(ctypes.get_last_error())
    return result.hexdigest()


def record(path,value,new=False):
    temp=path if new else path.with_name(path.name+'.'+uuid.uuid4().hex+'.next')
    with temp.open('x',encoding='utf8') as f:json.dump(value,f);f.flush();os.fsync(f.fileno())
    if not new:os.replace(temp,path)


def read_record(path):
    with path.open('rb') as f:data=f.read(16385)
    if len(data)>16384:raise PublicationConflict('Publication journal exceeds limit')
    value=json.loads(data)
    if not isinstance(value,dict):raise PublicationConflict('Invalid publication journal')
    return value


def replace_known(target,expected,image,desired,journal,before_replace=None):
    target=Path(target).absolute();image=Path(image);journal=Path(journal)
    journal.mkdir(parents=True,exist_ok=True)
    token=uuid.uuid4().hex;temp=target.with_name('.workspace-'+token+'.new');backup=target.with_name('.workspace-'+token+'.old')
    file=journal/(token+'.json')
    # Candidate bytes are durable and verified before the public filename moves.
    with exclusive(temp,create=True) as (k,new):
        try:
            if copy_image(k,new,image)!=desired:raise PublicationConflict('Publication image changed')
            with exclusive(target) as (_,old):
                old_id=fingerprint(k,old);new_id=fingerprint(k,new)
                if digest_handle(k,new)!=desired:raise PublicationConflict('Prepared image changed')
                if digest_handle(k,old)!=expected:raise PublicationConflict('Owner source edit preserved')
                state=dict(version=1,state='prepared',target=str(target),expected=expected,desired=desired,
                           temporary=str(temp),backup=str(backup),oldId=old_id,newId=new_id)
                record(file,state,new=True)
                # Hashes AND durable journal fsync can outlast a Stop. Recheck
                # after both, immediately before the first rename. A refusal
                # retains prepared evidence with the original target untouched.
                if before_replace is not None:before_replace()
                rename_handle(k,old,backup)
                try:rename_handle(k,new,target)
                except OSError:
                    # Restore only into an empty pathname. A concurrent creator wins.
                    try:rename_handle(k,old,target)
                    except OSError:pass
                    raise
                record(file,dict(state,state='installed'))
        finally:
            if not file.exists():discard_handle(k,new)


def reconcile(journal,authorized):
    """Undo an interrupted move; never finish an unconfirmed publication."""
    journal=Path(journal)
    if not journal.exists():return []
    files=list(journal.glob('*.json'))
    if len(files)>2048:raise PublicationConflict('Publication journal count exceeds limit')
    results=[]
    for file in files:
        v=read_record(file)
        if v.get('version')!=1 or v.get('state') not in ('prepared','installed','restored','unchanged'):raise PublicationConflict('Unknown publication journal state')
        if v['state']!='prepared':continue
        target=Path(v['target']);token=file.stem
        if len(token)!=32 or any(c not in '0123456789abcdef' for c in token):raise PublicationConflict('Invalid publication token')
        if str(target) not in authorized or {v['expected'],v['desired']}-set(authorized[str(target)]):raise PublicationConflict('Publication journal is not authorized by the plan')
        backup=target.with_name('.workspace-'+token+'.old');temp=target.with_name('.workspace-'+token+'.new')
        if str(backup)!=v['backup'] or str(temp)!=v['temporary']:raise PublicationConflict('Publication journal path changed')
        if target.exists():
            with exclusive(target) as (k,h):
                file_id=fingerprint(k,h);sha=digest_handle(k,h)
                if file_id==v['oldId'] and sha==v['expected']:outcome='unchanged'
                elif file_id==v['newId'] and sha==v['desired']:outcome='installed'
                else:raise PublicationConflict('New owner file preserved after interrupted publication')
        else:
            with exclusive(backup) as (k,h):
                if fingerprint(k,h)!=v['oldId'] or digest_handle(k,h)!=v['expected']:raise PublicationConflict('Publication backup changed')
                # If an owner creates target after the exists() check, this fails.
                rename_handle(k,h,target)
            outcome='restored'
        record(file,dict(v,state=outcome));results.append(dict(target=str(target),state=outcome))
    return results
