"""Small, owned staging paths and checked extraction for backup/restore."""
import json
import ntpath
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import uuid


def linked(path):
    return path.is_symlink() or path.is_junction()


class ScratchPath:
    """Cleanup capability for one newly created path, never an arbitrary parent."""
    def __init__(self,path,parent):
        self.path=Path(os.path.abspath(path));self.parent=Path(os.path.abspath(parent))
        if self.path.parent!=self.parent or linked(self.path) or linked(self.parent):
            raise ValueError('Scratch path escaped or is linked')
        self.real_parent=self.parent.resolve(strict=True)
        if self.path.resolve(strict=True).parent!=self.real_parent:
            raise ValueError('Scratch path escaped')
        current=self.path.lstat();parent_stat=self.parent.stat()
        self.identity=(current.st_dev,current.st_ino)
        self.parent_identity=(parent_stat.st_dev,parent_stat.st_ino)

    def check(self):
        current=self.path.lstat();parent_stat=self.parent.stat()
        if linked(self.path) or linked(self.parent) or self.parent.resolve()!=self.real_parent or \
            self.path.resolve().parent!=self.real_parent or \
            (current.st_dev,current.st_ino)!=self.identity or \
            (parent_stat.st_dev,parent_stat.st_ino)!=self.parent_identity:
            raise ValueError('Scratch cleanup target changed')

    def remove(self):
        try:self.path.lstat()
        except FileNotFoundError:return
        self.check()
        if self.path.is_dir():shutil.rmtree(self.path)
        else:self.path.unlink()


def cleanup(*owned):
    errors=[]
    for item in owned:
        if item is None:continue
        try:item.remove()
        except Exception as error:errors.append(error)
    if errors:raise ExceptionGroup('Backup scratch cleanup failed',errors)


def atomic_json(path,value):
    path=Path(path);temporary=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp')
    if linked(path.parent):raise ValueError('Receipt parent is linked')
    with temporary.open('x',encoding='utf-8') as stream:
        owned=ScratchPath(temporary,path.parent)
        try:
            json.dump(value,stream,indent=2);stream.flush();os.fsync(stream.fileno())
        except BaseException:
            stream.close();owned.remove();raise
    try:os.replace(temporary,path)
    finally:owned.remove()


def publish_file(temporary,destination):
    # Both paths are on the same volume. Never replace an older accepted copy.
    if os.name=='nt':os.rename(temporary,destination)
    else:
        os.link(temporary,destination)
        os.unlink(temporary)


def extract_checked(archive,destination):
    destination=Path(destination).resolve(strict=True);seen=set();files=set();directories=set()
    for member in archive.infolist():
        name=member.filename.rstrip('/')
        parts=name.split('/');relative=PurePosixPath(name)
        if not name or '\\' in name or relative.is_absolute() or any(p in ('','.', '..') for p in parts) or \
            any(':' in p or p.endswith((' ','.')) or ntpath.isreserved(p) for p in parts):
            raise ValueError('Unsafe ZIP path')
        key=name.casefold()
        if key in seen:raise ValueError('Duplicate ZIP destination')
        seen.add(key)
        kind=stat.S_IFMT(member.external_attr>>16)
        if kind not in (0,stat.S_IFREG,stat.S_IFDIR):raise ValueError('Linked or special ZIP member')
        if not (destination/name).resolve().is_relative_to(destination):raise ValueError('Unsafe ZIP path')
        ancestors={str(p).casefold() for p in relative.parents if str(p)!='.'}
        if key in files or ancestors & files or (not member.is_dir() and key in directories):
            raise ValueError('Conflicting ZIP destination')
        directories.update(ancestors)
        if member.is_dir():directories.add(key)
        else:files.add(key)
    archive.extractall(destination)
