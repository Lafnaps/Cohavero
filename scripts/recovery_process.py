"""Open an exact Windows process generation; never terminate by PID alone."""
import ctypes
from ctypes import wintypes as w
from contextlib import contextmanager
import os
import socket
import struct


class IdentityChanged(RuntimeError):
    pass


def kernel():
    k=ctypes.WinDLL('kernel32',use_last_error=True)
    k.OpenProcess.argtypes=[w.DWORD,w.BOOL,w.DWORD];k.OpenProcess.restype=w.HANDLE
    k.CloseHandle.argtypes=[w.HANDLE]
    k.GetProcessTimes.argtypes=[w.HANDLE]+[ctypes.POINTER(w.FILETIME)]*4
    k.QueryFullProcessImageNameW.argtypes=[w.HANDLE,w.DWORD,w.LPWSTR,ctypes.POINTER(w.DWORD)]
    k.WaitForSingleObject.argtypes=[w.HANDLE,w.DWORD]
    k.TerminateProcess.argtypes=[w.HANDLE,w.UINT]
    return k


def describe(k,handle,pid):
    times=[w.FILETIME() for _ in range(4)]
    if not k.GetProcessTimes(handle,*(ctypes.byref(t) for t in times)):raise ctypes.WinError(ctypes.get_last_error())
    size=w.DWORD(32768);exe=ctypes.create_unicode_buffer(size.value)
    if not k.QueryFullProcessImageNameW(handle,0,exe,ctypes.byref(size)):raise ctypes.WinError(ctypes.get_last_error())
    return {'pid':pid,'created':str((times[0].dwHighDateTime<<32)|times[0].dwLowDateTime),'exe':exe.value}


@contextmanager
def opened(pid,terminate=False):
    if type(pid) is not int or pid<=0:raise ValueError('Invalid process identity')
    k=kernel();handle=k.OpenProcess(0x101000|(1 if terminate else 0),False,pid)
    if not handle:
        error=ctypes.get_last_error()
        if error==87:yield k,None;return
        raise ctypes.WinError(error)
    try:
        if k.WaitForSingleObject(handle,0)==0:yield k,None
        else:yield k,handle
    finally:k.CloseHandle(handle)


def identity(pid):
    with opened(pid) as (k,h):
        if not h:return None
        try:return describe(k,h,pid)
        except OSError:
            # A job-killed process can lose its image before its handle is signalled.
            # Confirm exit on this handle; never treat arbitrary access denial as death.
            if k.WaitForSingleObject(h,1000)==0:return None
            raise


def exact(expected,stop=False):
    with opened(expected['pid'],stop) as (k,h):
        if not h:return False
        try:actual=describe(k,h,expected['pid'])
        except OSError:
            if k.WaitForSingleObject(h,1000)==0:return False
            raise
        if actual['created']!=expected['created'] or os.path.normcase(actual['exe'])!=os.path.normcase(expected['exe']):
            raise IdentityChanged('Process generation or executable changed')
        if stop:
            if expected['pid']==os.getpid():raise RuntimeError('Refusing self termination')
            if not k.TerminateProcess(h,124):
                error=ctypes.get_last_error()
                if k.WaitForSingleObject(h,0)!=0:raise OSError(error,f'TerminateProcess({expected["pid"]}) failed')
            if k.WaitForSingleObject(h,5000)!=0:raise TimeoutError('Owned process did not exit')
        return True


def parent_pid(expected):
    """Parent of the same opened process generation, not a fresh PID lookup."""
    class Basic(ctypes.Structure):
        _fields_=[('exitStatus',w.LONG),('peb',ctypes.c_void_p),('affinity',ctypes.c_size_t),
                  ('priority',w.LONG),('pid',ctypes.c_size_t),('parent',ctypes.c_size_t)]
    with opened(expected['pid']) as (k,h):
        if not h:raise IdentityChanged('Expected process has exited')
        value=describe(k,h,expected['pid'])
        if value!=expected:raise IdentityChanged('Process changed while checking its parent')
        query=ctypes.WinDLL('ntdll').NtQueryInformationProcess
        query.argtypes=[w.HANDLE,w.ULONG,ctypes.c_void_p,w.ULONG,ctypes.POINTER(w.ULONG)]
        query.restype=w.LONG
        result=Basic();size=w.ULONG()
        code=query(h,0,ctypes.byref(result),ctypes.sizeof(result),ctypes.byref(size))
        if code<0:raise OSError(f'Cannot verify process parent: NTSTATUS {code & 0xffffffff:08x}')
        if result.pid!=expected['pid']:raise IdentityChanged('Unexpected process parent response')
        return int(result.parent)


def loopback_peer_pid(stream):
    """Owner of this established IPv4 loopback connection's server endpoint.

    Checking the connected four-tuple prevents a shutdown request from following
    a port rebind to another process. The same connection is used for the POST.
    """
    local=stream.getsockname();peer=stream.getpeername()
    if local[0]!='127.0.0.1' or peer[0]!='127.0.0.1':raise ValueError('Only IPv4 loopback handover is allowed')
    class Row(ctypes.Structure):
        _fields_=[(name,w.DWORD) for name in ('state','localAddress','localPort','remoteAddress','remotePort','pid')]
    query=ctypes.WinDLL('iphlpapi').GetExtendedTcpTable
    query.argtypes=[ctypes.c_void_p,ctypes.POINTER(w.DWORD),w.BOOL,w.ULONG,ctypes.c_int,w.ULONG]
    query.restype=w.DWORD
    size=w.DWORD();code=query(None,ctypes.byref(size),False,socket.AF_INET,5,0)
    for _ in range(3):
        if code not in (0,122) or not 4<=size.value<=4*1024*1024:raise OSError(code,'Cannot verify loopback process owner')
        buffer=ctypes.create_string_buffer(size.value)
        code=query(buffer,ctypes.byref(size),False,socket.AF_INET,5,0)
        if code!=122:break
    if code:raise OSError(code,'Cannot read loopback process owners')
    count=w.DWORD.from_buffer_copy(buffer.raw[:4]).value
    if 4+count*ctypes.sizeof(Row)>len(buffer):raise ValueError('Incomplete TCP owner table')
    found=[]
    for i in range(count):
        row=Row.from_buffer_copy(buffer,4+i*ctypes.sizeof(Row))
        address=lambda n:socket.inet_ntoa(struct.pack('<I',n))
        if (address(row.localAddress),socket.ntohs(row.localPort & 65535))==peer and (address(row.remoteAddress),socket.ntohs(row.remotePort & 65535))==local:
            found.append(int(row.pid))
    if len(found)!=1:raise IdentityChanged('Connected service owner is unknown')
    return found[0]
