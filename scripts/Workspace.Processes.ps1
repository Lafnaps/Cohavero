# Windows process identity and kill-on-close ownership. No PID-based termination.
if (-not ('Workspace.ProcessJob' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
namespace Workspace {
  public sealed class ProcessJob : IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct Basic {
      public long ProcessTime, JobTime; public uint Flags;
      public UIntPtr Min, Max; public uint Active; public UIntPtr Affinity;
      public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
      public Basic Basic; public ulong RO, WO, OO, RB, WB, OB;
      public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref Limits l, uint n);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    IntPtr handle;
    public ProcessJob() {
      handle=CreateJobObject(IntPtr.Zero,null);
      if(handle==IntPtr.Zero) throw new Win32Exception();
      var limits=new Limits(); limits.Basic.Flags=0x2000;
      if(!SetInformationJobObject(handle,9,ref limits,(uint)Marshal.SizeOf<Limits>())) {
        int error=Marshal.GetLastWin32Error(); Dispose(); throw new Win32Exception(error);
      }
    }
    public void Assign(Process process) {
      if(!AssignProcessToJobObject(handle,process.Handle)) throw new Win32Exception();
    }
    public void Dispose() {
      if(handle!=IntPtr.Zero) { CloseHandle(handle); handle=IntPtr.Zero; }
    }
  }
}
'@
}
