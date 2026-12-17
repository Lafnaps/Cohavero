# Small durable local records; never truncate an existing intent to claim it.
function Write-WorkspaceBytes {
  param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)][AllowEmptyCollection()][byte[]]$Bytes,[switch]$CreateNew)
  $target=[IO.Path]::GetFullPath($Path)
  $temp=if($CreateNew){$target}else{$target+'.'+[guid]::NewGuid().ToString('N')+'.next'}
  $owned=$false
  try {
    $stream=[IO.File]::Open($temp,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
    $owned=$true
    try {
      $stream.Write($Bytes,0,$Bytes.Length);$stream.Flush($true)
    } finally {$stream.Dispose()}
    if(-not $CreateNew){[IO.File]::Move($temp,$target,$true);$owned=$false}
  } finally {
    # An incomplete exclusive intent is evidence of an unknown outcome. Keep it.
    if($owned -and -not $CreateNew){[IO.File]::Delete($temp)}
  }
}
if (-not ('CohaveroLockNativeV5' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public static class CohaveroLockNativeV5 {
    private const uint GENERIC_READ = 0x80000000;
    private const uint DELETE_ACCESS = 0x00010000;
    private const uint FILE_SHARE_NONE = 0;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    private const int FILE_DISPOSITION_INFO = 4;

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME { public uint dwLowDateTime; public uint dwHighDateTime; }

    [StructLayout(LayoutKind.Sequential)]
    private struct BY_HANDLE_FILE_INFORMATION {
        public uint FileAttributes;
        public FILETIME CreationTime;
        public FILETIME LastAccessTime;
        public FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILE_DISPOSITION_INFO_STRUCT {
        [MarshalAs(UnmanagedType.U1)]
        public bool DeleteFile;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string lpFileName, uint dwDesiredAccess, uint dwShareMode,
        IntPtr lpSecurityAttributes, uint dwCreationDisposition,
        uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION info);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(SafeFileHandle hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle hFile, int fileInfoClass, ref FILE_DISPOSITION_INFO_STRUCT fileInfo, uint bufferSize);

    private static string ToLongPath(string fullPath) {
        if (fullPath.StartsWith(@"\\?\")) return fullPath;
        if (fullPath.StartsWith(@"\\")) return @"\\?\UNC\" + fullPath.Substring(2);
        return @"\\?\" + fullPath;
    }

    private static string NormalizePath(string p) {
        if (string.IsNullOrEmpty(p)) return "";
        if (p.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) p = @"\\" + p.Substring(8);
        else if (p.StartsWith(@"\\?\")) p = p.Substring(4);
        return Path.GetFullPath(p).TrimEnd('\\', '/');
    }

    private static string NormalizeSql(string sql) {
        if (string.IsNullOrEmpty(sql)) return "";
        string s = sql.Trim();
        s = Regex.Replace(s, @";+\s*$", "");
        s = Regex.Replace(s, @"\s+", " ");
        s = Regex.Replace(s, @"\s*([(),=])\s*", "$1");
        return s.ToLowerInvariant();
    }

    private static ushort ReadU16BE(byte[] d, int o) { return (ushort)((d[o] << 8) | d[o + 1]); }
    private static uint ReadU32BE(byte[] d, int o) { return ((uint)d[o] << 24) | ((uint)d[o + 1] << 16) | ((uint)d[o + 2] << 8) | d[o + 3]; }

    private static bool ReadVarint(byte[] d, ref int pos, int end, out long value) {
        value = 0;
        for (int i = 0; i < 9; i++) {
            if (pos >= end) return false;
            byte b = d[pos++];
            if (i == 8) { value = (value << 8) | b; return true; }
            value = (value << 7) | (uint)(b & 0x7F);
            if ((b & 0x80) == 0) return true;
        }
        return false;
    }

    private static bool ReadLeafTableCell(byte[] data, int pageSize, int usableSize, int dbPages, int pageOffset, int cellOffset, out long rowid, out object[] values) {
        rowid = 0; values = null;
        int pageEnd = pageOffset + usableSize;
        int pos = pageOffset + cellOffset;
        if (pos < pageOffset || pos >= pageEnd) return false;
        long payloadSizeLong;
        if (!ReadVarint(data, ref pos, pageEnd, out payloadSizeLong) || payloadSizeLong < 0 || payloadSizeLong > 1048576) return false;
        if (!ReadVarint(data, ref pos, pageEnd, out rowid)) return false;
        int P = (int)payloadSizeLong;
        int U = usableSize;
        int X = U - 35;
        int localLen;
        if (P <= X) {
            localLen = P;
        } else {
            int M = ((U - 12) * 32 / 255) - 23;
            int K = M + ((P - M) % (U - 4));
            localLen = (K <= X) ? K : M;
        }
        if (localLen < 0 || pos + localLen > pageEnd) return false;
        byte[] payload = new byte[P];
        Buffer.BlockCopy(data, pos, payload, 0, localLen);
        int copied = localLen;
        if (copied < P) {
            if (pos + localLen + 4 > pageEnd) return false;
            uint nextPage = ReadU32BE(data, pos + localLen);
            var visited = new HashSet<uint>();
            while (copied < P) {
                if (nextPage < 1 || nextPage > (uint)dbPages || !visited.Add(nextPage)) return false;
                int ovOff = (int)(nextPage - 1) * pageSize;
                if (ovOff + usableSize > data.Length) return false;
                nextPage = ReadU32BE(data, ovOff);
                int chunk = Math.Min(P - copied, usableSize - 4);
                Buffer.BlockCopy(data, ovOff + 4, payload, copied, chunk);
                copied += chunk;
            }
        }
        int hPos = 0;
        long headerSizeLong;
        if (!ReadVarint(payload, ref hPos, P, out headerSizeLong) || headerSizeLong < hPos || headerSizeLong > P) return false;
        int headerEnd = (int)headerSizeLong;
        var serialTypes = new List<long>();
        while (hPos < headerEnd) {
            long st;
            if (!ReadVarint(payload, ref hPos, headerEnd, out st) || st < 0) return false;
            serialTypes.Add(st);
        }
        if (hPos != headerEnd) return false;
        int bPos = headerEnd;
        values = new object[serialTypes.Count];
        for (int i = 0; i < serialTypes.Count; i++) {
            long st = serialTypes[i];
            if (st == 0) { values[i] = null; }
            else if (st == 8) { values[i] = 0L; }
            else if (st == 9) { values[i] = 1L; }
            else if (st >= 1 && st <= 6) {
                int len = (st == 5) ? 6 : (st == 6 ? 8 : (int)st);
                if (bPos + len > P) return false;
                long v = (payload[bPos] & 0x80) != 0 ? -1L : 0L;
                for (int k = 0; k < len; k++) v = (v << 8) | payload[bPos + k];
                values[i] = v;
                bPos += len;
            } else if (st == 7) {
                if (bPos + 8 > P) return false;
                values[i] = 0.0;
                bPos += 8;
            } else if (st >= 12 && (st % 2 == 0)) {
                int len = (int)((st - 12) / 2);
                if (bPos + len > P) return false;
                byte[] blob = new byte[len];
                Buffer.BlockCopy(payload, bPos, blob, 0, len);
                values[i] = blob;
                bPos += len;
            } else if (st >= 13 && (st % 2 == 1)) {
                int len = (int)((st - 13) / 2);
                if (bPos + len > P) return false;
                values[i] = Encoding.UTF8.GetString(payload, bPos, len);
                bPos += len;
            } else {
                return false;
            }
        }
        return bPos <= P;
    }

    public static bool VerifyOwnedSqliteLockBytes(byte[] data, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath, out int outPageSize, out int outDbPages) {
        outPageSize = 0; outDbPages = 0;
        if (data == null || data.Length < 100 || data.Length > 262144) return false;
        byte[] magic = Encoding.ASCII.GetBytes("SQLite format 3\0");
        for (int i = 0; i < 16; i++) if (data[i] != magic[i]) return false;
        int pageSize = ReadU16BE(data, 16);
        if (pageSize == 1) pageSize = 65536;
        if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) != 0 || (data.Length % pageSize) != 0) return false;
        if (data[18] != 1 || data[19] != 1) return false;
        int reserved = data[20];
        int usableSize = pageSize - reserved;
        if (usableSize < 480) return false;
        int dbPages = data.Length / pageSize;
        uint hdrPages = ReadU32BE(data, 28);
        if (hdrPages != 0 && hdrPages != (uint)dbPages) return false;
        if (ReadU32BE(data, 56) != 1) return false;
        if (ReadU32BE(data, 68) != expectedAppId) return false;

        if (data[100] != 0x0D) return false;
        int masterCells = ReadU16BE(data, 103);
        if (108 + masterCells * 2 > usableSize) return false;
        string foundType = null;
        string foundName = null;
        string foundSql = null;
        long foundRootPage = 0;
        int userObjectCount = 0;
        for (int i = 0; i < masterCells; i++) {
            int cellPtr = ReadU16BE(data, 108 + i * 2);
            long rowid; object[] vals;
            if (!ReadLeafTableCell(data, pageSize, usableSize, dbPages, 0, cellPtr, out rowid, out vals)) return false;
            if (vals == null || vals.Length < 5) return false;
            string objType = vals[0] as string;
            string objName = vals[1] as string;
            if (objType == null || objName == null) return false;
            if (objName.StartsWith("sqlite_", StringComparison.OrdinalIgnoreCase)) continue;
            userObjectCount++;
            foundType = objType;
            foundName = objName;
            foundSql = vals[4] as string;
            if (!(vals[3] is long)) return false;
            foundRootPage = (long)vals[3];
        }
        string expectedSql = NormalizeSql("CREATE TABLE " + expectedTable + "(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT");
        if (userObjectCount != 1 || foundType != "table" || foundName != expectedTable) return false;
        if (NormalizeSql(foundSql) != expectedSql) return false;
        if (foundRootPage < 2 || foundRootPage > dbPages) return false;

        int tblOff = (int)(foundRootPage - 1) * pageSize;
        if (data[tblOff] != 0x0D) return false;
        int tblCells = ReadU16BE(data, tblOff + 3);
        if (tblCells != 1) return false;
        int tblCellPtr = ReadU16BE(data, tblOff + 8);
        long lockRowId; object[] lockVals;
        if (!ReadLeafTableCell(data, pageSize, usableSize, dbPages, tblOff, tblCellPtr, out lockRowId, out lockVals)) return false;
        if (lockRowId != 1 || lockVals == null || lockVals.Length != 5) return false;
        if (lockVals[0] != null && (!(lockVals[0] is long) || (long)lockVals[0] != 1L)) return false;
        string role = lockVals[1] as string;
        string targetPath = lockVals[2] as string;
        if (!string.Equals(role, expectedRole, StringComparison.Ordinal)) return false;
        if (string.IsNullOrEmpty(targetPath)) return false;
        string normActual, normExpected;
        try {
            normActual = NormalizePath(targetPath);
            normExpected = NormalizePath(expectedTargetFullPath);
        } catch { return false; }
        if (!string.Equals(normActual, normExpected, StringComparison.OrdinalIgnoreCase)) return false;
        outPageSize = pageSize;
        outDbPages = dbPages;
        return true;
    }

    private static bool IsMatchingRollbackJournal(byte[] jData, int lockPageSize, int lockDbPages, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath) {
        if (jData == null || jData.Length < 512 || jData.Length > 262144) return false;
        if (lockDbPages < 2 || lockDbPages > 16) return false;
        byte[] jMagic = new byte[] { 0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7 };
        bool isActive = true;
        bool first28Zero = true;
        for (int i = 0; i < 8; i++) {
            if (jData[i] != jMagic[i]) isActive = false;
        }
        for (int i = 0; i < 28; i++) {
            if (jData[i] != 0) first28Zero = false;
        }
        if (!isActive && !first28Zero) return false;

        int recSize = lockPageSize + 8;
        int sectorSize = 0;
        if (isActive) {
            uint jDbPages = ReadU32BE(jData, 16);
            uint jSectorSize = ReadU32BE(jData, 20);
            uint jPageSize = ReadU32BE(jData, 24);
            if (jPageSize != (uint)lockPageSize) return false;
            if (jSectorSize < 512 || jSectorSize > 65536 || (jSectorSize & (jSectorSize - 1)) != 0) return false;
            if (jDbPages != 0 && jDbPages != (uint)lockDbPages) return false;
            if (jData.Length < (int)jSectorSize || ((jData.Length - (int)jSectorSize) % recSize) != 0) return false;
            sectorSize = (int)jSectorSize;
        } else {
            for (int cand = 512; cand <= 65536; cand <<= 1) {
                if (jData.Length > cand && ((jData.Length - cand) % recSize) == 0) {
                    bool sectorAllZero = true;
                    for (int k = 0; k < cand; k++) {
                        if (jData[k] != 0) { sectorAllZero = false; break; }
                    }
                    if (sectorAllZero) { sectorSize = cand; break; }
                }
            }
            if (sectorSize == 0) return false;
        }

        int recCount = (jData.Length - sectorSize) / recSize;
        if (recCount < 2 || recCount > lockDbPages * 2) return false;
        byte[] journalOnlyDb = new byte[lockDbPages * lockPageSize];
        var seenPages = new HashSet<uint>();
        for (int r = 0; r < recCount; r++) {
            int recOff = sectorSize + r * recSize;
            uint pgno = ReadU32BE(jData, recOff);
            if (pgno < 1 || pgno > (uint)lockDbPages) return false;
            if (seenPages.Add(pgno)) {
                Buffer.BlockCopy(jData, recOff + 4, journalOnlyDb, (int)(pgno - 1) * lockPageSize, lockPageSize);
            }
        }
        if (!seenPages.Contains(1u)) return false;
        int jPgSize, jDbPgs;
        if (!VerifyOwnedSqliteLockBytes(journalOnlyDb, expectedAppId, expectedTable, expectedRole, expectedTargetFullPath, out jPgSize, out jDbPgs)) {
            return false;
        }
        return jPgSize == lockPageSize && jDbPgs == lockDbPages;
    }

    private static SafeFileHandle TryOpenMatchingJournalForDelete(string journalPath, int lockPageSize, int lockDbPages, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath, Func<IntPtr, bool> journalMetaGate, out int journalStatus) {
        journalStatus = 0;
        var jh = CreateFileW(ToLongPath(journalPath), GENERIC_READ | DELETE_ACCESS, FILE_SHARE_NONE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (jh.IsInvalid) {
            int err = Marshal.GetLastWin32Error();
            jh.Dispose();
            if (err == 2 || err == 3) { journalStatus = 0; return null; }
            journalStatus = 2;
            return null;
        }
        try {
            BY_HANDLE_FILE_INFORMATION jinfo;
            if ((journalMetaGate != null && !journalMetaGate(jh.DangerousGetHandle())) || !GetFileInformationByHandle(jh, out jinfo)) {
                jh.Dispose();
                journalStatus = 2;
                return null;
            }
            if ((jinfo.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) { jh.Dispose(); journalStatus = 3; return null; }
            long jSize = ((long)jinfo.FileSizeHigh << 32) | jinfo.FileSizeLow;
            if (jSize < 512 || jSize > 262144) { jh.Dispose(); journalStatus = 3; return null; }
            byte[] jData = new byte[(int)jSize];
            int off = 0;
            while (off < jData.Length) {
                byte[] chunk = new byte[Math.Min(65536, jData.Length - off)];
                uint nRead;
                if (!ReadFile(jh, chunk, (uint)chunk.Length, out nRead, IntPtr.Zero) || nRead == 0) { jh.Dispose(); journalStatus = 2; return null; }
                Buffer.BlockCopy(chunk, 0, jData, off, (int)nRead);
                off += (int)nRead;
            }
            if (!IsMatchingRollbackJournal(jData, lockPageSize, lockDbPages, expectedAppId, expectedTable, expectedRole, expectedTargetFullPath)) {
                jh.Dispose();
                journalStatus = 3;
                return null;
            }
            journalStatus = 1;
            return jh;
        } catch {
            jh.Dispose();
            journalStatus = 2;
            return null;
        }
    }

    public static int TryReclaimDeadSqliteLock(string lockPath, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath) {
        return TryReclaimDeadSqliteLockWithMetaGate(lockPath, expectedAppId, expectedTable, expectedRole, expectedTargetFullPath, null);
    }

    public static int TryReclaimDeadSqliteLockWithMetaGate(string lockPath, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath, Func<IntPtr, bool> journalMetaGate) {
        string fullLock = Path.GetFullPath(lockPath);
        string longLock = ToLongPath(fullLock);
        using (var handle = CreateFileW(longLock, GENERIC_READ | DELETE_ACCESS, FILE_SHARE_NONE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero)) {
            if (handle.IsInvalid) {
                int err = Marshal.GetLastWin32Error();
                if (err == 2 || err == 3) return 0;
                if (err == 32 || err == 33) return 2;
                return 2;
            }
            BY_HANDLE_FILE_INFORMATION info;
            if (!GetFileInformationByHandle(handle, out info)) return 2;
            if ((info.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) return 3;
            long size = ((long)info.FileSizeHigh << 32) | info.FileSizeLow;
            if (size < 100 || size > 262144) return 3;
            if (File.Exists(fullLock + "-wal") || File.Exists(fullLock + "-shm")) return 3;
            byte[] data = new byte[(int)size];
            int offset = 0;
            while (offset < data.Length) {
                byte[] chunk = new byte[Math.Min(65536, data.Length - offset)];
                uint nRead;
                if (!ReadFile(handle, chunk, (uint)chunk.Length, out nRead, IntPtr.Zero) || nRead == 0) return 2;
                Buffer.BlockCopy(chunk, 0, data, offset, (int)nRead);
                offset += (int)nRead;
            }
            int lockPageSize, lockDbPages;
            if (!VerifyOwnedSqliteLockBytes(data, expectedAppId, expectedTable, expectedRole, expectedTargetFullPath, out lockPageSize, out lockDbPages)) {
                return 3;
            }
            int jStatus;
            using (var jHandle = TryOpenMatchingJournalForDelete(fullLock + "-journal", lockPageSize, lockDbPages, expectedAppId, expectedTable, expectedRole, expectedTargetFullPath, journalMetaGate, out jStatus)) {
                if (jStatus == 2) {
                    return 2;
                }
                if (jStatus == 1 && jHandle != null) {
                    var jDisp = new FILE_DISPOSITION_INFO_STRUCT { DeleteFile = true };
                    if (!SetFileInformationByHandle(jHandle, FILE_DISPOSITION_INFO, ref jDisp, 1)) {
                        return 2;
                    }
                    var disp = new FILE_DISPOSITION_INFO_STRUCT { DeleteFile = true };
                    if (!SetFileInformationByHandle(handle, FILE_DISPOSITION_INFO, ref disp, 1)) {
                        var undo = new FILE_DISPOSITION_INFO_STRUCT { DeleteFile = false };
                        SetFileInformationByHandle(jHandle, FILE_DISPOSITION_INFO, ref undo, 1);
                        return 2;
                    }
                } else {
                    var disp = new FILE_DISPOSITION_INFO_STRUCT { DeleteFile = true };
                    if (!SetFileInformationByHandle(handle, FILE_DISPOSITION_INFO, ref disp, 1)) {
                        return 2;
                    }
                }
            }
        }
        return 1;
    }
}
'@
}
function Enter-WorkspaceConfigLock([string]$ConfigPath) {
  # Audit R8 P1-1, R9 P1-3, R10 P1-3, R11 P1-5/P2-1, R13 P2-2 & R14 P2-1: CreateNew + DeleteOnClose so foreign files at config.json.lock are NEVER deleted!
  $target=[IO.Path]::GetFullPath($ConfigPath)
  $lockPath="$target.lock"
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
  for($attempt=0;$attempt -lt 4;$attempt++){
    try {
      return [IO.FileStream]::new($lockPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None,1,[IO.FileOptions]::DeleteOnClose)
    } catch [IO.IOException] {
      if(-not [IO.File]::Exists($lockPath)){ continue }
    }
    $rc=[CohaveroLockNativeV5]::TryReclaimDeadSqliteLock($lockPath,[uint32]0x4348434C,'cohavero_config_lock_v1','cohavero-config-lock-v1',$target)
    if($rc -eq 0 -or $rc -eq 1){ continue }
    if($rc -eq 2){ throw "CONFIG_LOCK_BUSY: config.json is currently locked by another update ($lockPath)" }
    throw "CONFIG_LOCK_BUSY: foreign lock file present at $lockPath"
  }
  throw "CONFIG_LOCK_BUSY: could not acquire config lock at $lockPath"
}
function Assert-NoActiveWorkspaceConfigTransition([string]$TargetPath) {
  # Audit R9 P1-2 & R12 P1-3: Block writes ONLY during a genuine active/interrupted transition
  # (durable sentinel `$TargetPath.transition-in-progress.json`, or missing `config.json` beside capture file).
  if([IO.File]::Exists("$TargetPath.transition-in-progress.json")){
    throw "CONFIG_TRANSITION_IN_PROGRESS: active or interrupted handover/rollback transition exists for $TargetPath; resume transition before editing config.json"
  }
  if(-not [IO.File]::Exists($TargetPath)){
    $dir=[IO.Path]::GetDirectoryName($TargetPath)
    $base=[IO.Path]::GetFileName($TargetPath)
    if([IO.Directory]::Exists($dir)){
      $captures=@([IO.Directory]::GetFiles($dir,"$base.*-capture-*") | Where-Object { [IO.Path]::GetFileName($_) -match ('^(?i)' + [regex]::Escape($base) + '\.(handover|rollback)-capture-(?!.*\.staged$).+$') })
      if($captures.Count -gt 0){
        throw "CONFIG_TRANSITION_IN_PROGRESS: interrupted handover/rollback capture exists for $TargetPath; resume transition before editing config.json"
      }
    }
  }
}
function Assert-WorkspaceConfigWriteSafe([string]$ConfigPath,$Value,[string]$ExpectedSha256='') {
  $target=[IO.Path]::GetFullPath($ConfigPath)
  Assert-NoActiveWorkspaceConfigTransition $target
  if(-not [IO.File]::Exists($target)){
    if($ExpectedSha256){ throw "CONFIG_CAS_CONFLICT: config.json does not exist (expected $ExpectedSha256)" }
    return
  }
  # Audit R10 P1-1: Replacing an existing config.json MUST prove exact read version via -ExpectedSha256 (or use Update-WorkspaceConfig)!
  if([string]::IsNullOrWhiteSpace($ExpectedSha256)){
    throw "CONFIG_CAS_CONFLICT: replacing existing config.json requires -ExpectedSha256 matching the read version (or use Update-WorkspaceConfig for single-field updates)"
  }
  $liveBytes=[IO.File]::ReadAllBytes($target)
  $liveSha=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($liveBytes)).ToLowerInvariant()
  if($liveSha -cne $ExpectedSha256.ToLowerInvariant()){
    throw "CONFIG_CAS_CONFLICT: config.json changed since read (expected $ExpectedSha256, actual $liveSha)"
  }
}
function Write-WorkspaceJson {
  param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)]$Value,[switch]$CreateNew,[string]$ExpectedSha256='',[scriptblock]$Precondition=$null)
  $target=[IO.Path]::GetFullPath($Path)
  $cfgLease=$null
  try {
    if([IO.Path]::GetFileName($target) -ieq 'config.json'){
      # Audit R8 P1-1, R9 P1-1/P1-2/P1-3, R10 P1-1/P1-2/P1-3 & R12 P1-3: Safe config.json lock + strict CAS/transition guard + optional atomic precondition
      $cfgLease=Enter-WorkspaceConfigLock $target
      Assert-WorkspaceConfigWriteSafe -ConfigPath $target -Value $Value -ExpectedSha256 $ExpectedSha256
      if($Precondition){ & $Precondition }
    }
    $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($Value|ConvertTo-Json -Depth 20)+"`n")
    Write-WorkspaceBytes -Path $Path -Bytes $bytes -CreateNew:$CreateNew
  } finally { if($cfgLease){ $cfgLease.Dispose() } }
}
function Update-WorkspaceConfig {
  param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)][scriptblock]$Updater,[string]$ExpectedSha256='')
  $target=[IO.Path]::GetFullPath($Path)
  $cfgLease=Enter-WorkspaceConfigLock $target
  try {
    Assert-NoActiveWorkspaceConfigTransition $target
    if(-not [IO.File]::Exists($target)){
      throw "CONFIG_MISSING: config.json does not exist at $target"
    }
    $liveBytes=[IO.File]::ReadAllBytes($target)
    $liveSha=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($liveBytes)).ToLowerInvariant()
    if($ExpectedSha256 -and ($liveSha -cne $ExpectedSha256.ToLowerInvariant())){
      throw "CONFIG_CAS_CONFLICT: config.json changed since read (expected $ExpectedSha256, actual $liveSha)"
    }
    $liveObj=[Text.Encoding]::UTF8.GetString($liveBytes) | ConvertFrom-Json -AsHashtable
    $nextObj=& $Updater $liveObj
    if($null -eq $nextObj){ $nextObj=$liveObj }
    $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($nextObj|ConvertTo-Json -Depth 20)+"`n")
    Write-WorkspaceBytes -Path $target -Bytes $bytes
    return $nextObj
  } finally { if($cfgLease){ $cfgLease.Dispose() } }
}
