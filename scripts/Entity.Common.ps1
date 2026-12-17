#requires -Version 7.0
# Cohavero entity memory/binding primitives, bundled with the repository.
# Retains RUN v3 binding, locking and snapshot compatibility. Never copy credentials.
$script:EntityUtf8 = [Text.UTF8Encoding]::new($false)

function Assert-EntityName([string]$Name) {
    if (-not $Name -or $Name -notmatch '^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$' -or $Name.Contains('..')) { throw "Invalid entity/project name: $Name" }
}
function Get-ProfileEngine([string]$Name) {
    if ($Name -match '^\.(claude|codex)(?:-[A-Za-z0-9_-]+)?$') { return $Matches[1] }
    throw "Invalid account directory name: $Name"
}
function Get-EntityHeader([string]$Path) {
    $text = [IO.File]::ReadAllText($Path, $script:EntityUtf8)
    $match = [regex]::Match($text, '(?s)^\uFEFF?---[^\S\r\n]*\r?\n(.*?)\r?\n---(?:\r?\n|$)')
    if (-not $match.Success) { throw "Missing flat YAML header: $Path" }
    $header = @{}
    foreach ($line in ($match.Groups[1].Value -split '\r?\n')) {
        if ($line -match '^([A-Za-z_][A-Za-z_0-9]*):\s*(.*?)\s*$') {
            $value = $Matches[2]
            if ($value -match '^"(.*)"$' -or $value -match "^'(.*)'$") { $value = $Matches[1] }
            $header[$line.Substring(0, $line.IndexOf(':'))] = $value
        }
    }
    return $header
}
function Get-EntityHash([string]$Value) {
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Value.ToLowerInvariant()))).Substring(0, 24)
}
function Write-EntityText([string]$Path, [string]$Text) {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
    $tmp = "$Path.tmp-$([guid]::NewGuid().ToString('N'))"
    try { [IO.File]::WriteAllText($tmp, $Text, $script:EntityUtf8); [IO.File]::Move($tmp, $Path, $true) }
    finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }
}
# RUN_KIT_SAFE_LOCK_CONTRACT_V5
# BEGIN_COHAVERO_LOCK_NATIVE_V5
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
        if (data[18] != 1 || data[19] != 1) return false; // Legacy rollback journal format only (reject WAL & unknown)
        int reserved = data[20];
        int usableSize = pageSize - reserved;
        if (usableSize < 480) return false;
        int dbPages = data.Length / pageSize;
        uint hdrPages = ReadU32BE(data, 28);
        if (hdrPages != 0 && hdrPages != (uint)dbPages) return false;
        if (ReadU32BE(data, 56) != 1) return false; // UTF-8
        if (ReadU32BE(data, 68) != expectedAppId) return false;

        // Page 1: sqlite_master (must be single leaf table B-tree page 0x0D)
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
        // Audit R11 P1-5: Verify EXACT canonical schema (named columns, types, constraints, and column order), identical to Node!
        string expectedSql = NormalizeSql("CREATE TABLE " + expectedTable + "(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT");
        if (userObjectCount != 1 || foundType != "table" || foundName != expectedTable) return false;
        if (NormalizeSql(foundSql) != expectedSql) return false;
        if (foundRootPage < 2 || foundRootPage > dbPages) return false;

        // Table root page: must be leaf table B-tree 0x0D with exact 1 row (id=1, role, target_path, pid, acquired_at)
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

    // Audit R12 P2-1: Prove that the journal file ITSELF (built strictly from the journal's own pages,
    // with ZERO borrowing from the main lock file!) reconstructs a valid lock DB belonging to THIS EXACT
    // (expectedAppId, expectedTable, expectedRole, expectedTargetFullPath) instance! Any unrelated or
    // other-target SQLite journal (even with identical geometry/APP_ID/table) returns false and is preserved!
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
            // SQLite locking_mode=EXCLUSIVE + journal_mode=DELETE zeroes the entire first sector (e.g. 512..65536) on COMMIT.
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
            // In a rollback journal, the FIRST occurrence of a page number holds the pre-transaction page image.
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

    // Audit R13 P2-2 & R14 P2-1: Explicitly distinguish journal states:
    //   0 = Missing (ENOENT), 1 = OwnedMatched (returns exclusive handle), 2 = Busy/Indeterminate (keep main lock intact!), 3 = Foreign (proven non-matching -> preserve untouched!)
    private static SafeFileHandle TryOpenMatchingJournalForDelete(string journalPath, int lockPageSize, int lockDbPages, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath, Func<IntPtr, bool> journalMetaGate, out int journalStatus) {
        journalStatus = 0;
        var jh = CreateFileW(ToLongPath(journalPath), GENERIC_READ | DELETE_ACCESS, FILE_SHARE_NONE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (jh.IsInvalid) {
            int err = Marshal.GetLastWin32Error();
            jh.Dispose();
            if (err == 2 || err == 3) { journalStatus = 0; return null; }
            journalStatus = 2; // Sharing/lock violation or transient access failure -> journal busy, do NOT orphan it!
            return null;
        }
        try {
            BY_HANDLE_FILE_INFORMATION jinfo;
            if ((journalMetaGate != null && !journalMetaGate(jh.DangerousGetHandle())) || !GetFileInformationByHandle(jh, out jinfo)) {
                jh.Dispose();
                journalStatus = 2; // Audit R14 P2-1: indeterminate metadata failure -> Busy (preserve main lock + journal!)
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

    // Returns: 0 = Missing, 1 = Reclaimed (deleted exact open handle + bound journal!), 2 = Busy, 3 = Foreign (preserved untouched!)
    public static int TryReclaimDeadSqliteLock(string lockPath, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath) {
        return TryReclaimDeadSqliteLockWithMetaGate(lockPath, expectedAppId, expectedTable, expectedRole, expectedTargetFullPath, null);
    }

    public static int TryReclaimDeadSqliteLockWithMetaGate(string lockPath, uint expectedAppId, string expectedTable, string expectedRole, string expectedTargetFullPath, Func<IntPtr, bool> journalMetaGate) {
        string fullLock = Path.GetFullPath(lockPath);
        string longLock = ToLongPath(fullLock);
        using (var handle = CreateFileW(longLock, GENERIC_READ | DELETE_ACCESS, FILE_SHARE_NONE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero)) {
            if (handle.IsInvalid) {
                int err = Marshal.GetLastWin32Error();
                if (err == 2 || err == 3) return 0; // ENOENT
                if (err == 32 || err == 33) return 2; // SHARING/LOCK VIOLATION -> live holder!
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
                return 3; // Foreign -> handle closes WITHOUT deleting or modifying a single byte!
            }
            // Audit R11 P2-1, R12 P2-1, R13 P2-2 & R14 P2-1: Hold BOTH lock handle AND proven same-target SQLite rollback journal handle
            // simultaneously. If journal is temporarily busy or metadata fails (jStatus==2), return Busy WITHOUT deleting the main lock so retry cleans both!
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
# END_COHAVERO_LOCK_NATIVE_V5
function Enter-ConfigFileLock([string]$ConfigPath) {
    # Audit R8 P1-1, R9 P1-3, R10 P1-3, R11 P1-5/P2-1, R13 P2-2 & R14 P2-1: CreateNew + DeleteOnClose so foreign files at config.json.lock are NEVER deleted!
    $target = [IO.Path]::GetFullPath($ConfigPath)
    $lockPath = "$target.lock"
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    for ($attempt = 0; $attempt -lt 4; $attempt++) {
        try {
            return [IO.FileStream]::new($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
        } catch [IO.IOException] {
            if (-not [IO.File]::Exists($lockPath)) { continue }
        }
        $rc = [CohaveroLockNativeV5]::TryReclaimDeadSqliteLock($lockPath, [uint32]0x4348434C, 'cohavero_config_lock_v1', 'cohavero-config-lock-v1', $target)
        if ($rc -eq 0 -or $rc -eq 1) { continue }
        if ($rc -eq 2) { throw "CONFIG_LOCK_BUSY: config.json is currently locked by another process ($lockPath)" }
        throw "CONFIG_LOCK_BUSY: foreign lock file present at $lockPath"
    }
    throw "CONFIG_LOCK_BUSY: could not acquire config lock at $lockPath"
}
function Assert-NoActiveConfigTransition([string]$TargetPath) {
    # Audit R9 P1-2 & R12 P1-3: Block writes ONLY during a genuine active/interrupted transition
    # (durable sentinel `$TargetPath.transition-in-progress.json`, or missing `config.json` beside capture file).
    if ([IO.File]::Exists("$TargetPath.transition-in-progress.json")) {
        throw "CONFIG_TRANSITION_IN_PROGRESS: active or interrupted handover/rollback transition exists for $TargetPath; resume transition before editing config.json"
    }
    if (-not [IO.File]::Exists($TargetPath)) {
        $dir = [IO.Path]::GetDirectoryName($TargetPath)
        $base = [IO.Path]::GetFileName($TargetPath)
        if ([IO.Directory]::Exists($dir)) {
            $captures = @([IO.Directory]::GetFiles($dir, "$base.*-capture-*") | Where-Object { [IO.Path]::GetFileName($_) -match ('^(?i)' + [regex]::Escape($base) + '\.(handover|rollback)-capture-(?!.*\.staged$).+$') })
            if ($captures.Count -gt 0) {
                throw "CONFIG_TRANSITION_IN_PROGRESS: interrupted handover/rollback capture exists for $TargetPath; resume transition before editing config.json"
            }
        }
    }
}
function Assert-ConfigWriteSafe([string]$ConfigPath, $Value, [string]$ExpectedSha256 = '') {
    $target = [IO.Path]::GetFullPath($ConfigPath)
    Assert-NoActiveConfigTransition $target
    if (-not [IO.File]::Exists($target)) {
        if ($ExpectedSha256) {
            throw "CONFIG_CAS_CONFLICT: config.json does not exist (expected $ExpectedSha256)"
        }
        return
    }
    # Audit R10 P1-1: Replacing an existing config.json MUST prove exact read version via -ExpectedSha256 (or use Update-WorkspaceConfig)!
    if ([string]::IsNullOrWhiteSpace($ExpectedSha256)) {
        throw "CONFIG_CAS_CONFLICT: replacing existing config.json requires -ExpectedSha256 matching the read version (or use Update-WorkspaceConfig for single-field updates)"
    }
    $liveBytes = [IO.File]::ReadAllBytes($target)
    $liveSha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($liveBytes)).ToLowerInvariant()
    if ($liveSha -cne $ExpectedSha256.ToLowerInvariant()) {
        throw "CONFIG_CAS_CONFLICT: config.json changed since read (expected $ExpectedSha256, actual $liveSha)"
    }
}
function Write-EntityJson([string]$Path, $Value, [string]$ExpectedSha256 = '') {
    $lease = $null
    try {
        if ($Value -is [Collections.IDictionary] -and $Value.Version -eq 3 -and $Value.Engine -eq 'codex' -and $Value.RunId -and $Value.Charter -and (Test-EntitySamePath $Path $Value.RunFile)) {
            $lease = Enter-EntityLock "$($Value.Charter).run-lock"
        } elseif ([IO.Path]::GetFileName($Path) -ieq 'config.json') {
            # Audit R8 P1-1, R9 P1-1/P1-2/P1-3, R10 P1-1/P1-3 & R12 P1-3: Coordinate config.json via safe Enter-ConfigFileLock + strict CAS/transition guard
            $lease = Enter-ConfigFileLock $Path
            Assert-ConfigWriteSafe -ConfigPath $Path -Value $Value -ExpectedSha256 $ExpectedSha256
        }
        Write-EntityText $Path (($Value | ConvertTo-Json -Depth 12) + "`n")
    } finally { if ($lease) { $lease.Dispose() } }
}
function Update-WorkspaceConfig([string]$Path, [scriptblock]$Updater, [string]$ExpectedSha256 = '') {
    $target = [IO.Path]::GetFullPath($Path)
    $lease = Enter-ConfigFileLock $target
    try {
        Assert-NoActiveConfigTransition $target
        if (-not [IO.File]::Exists($target)) {
            throw "CONFIG_MISSING: config.json does not exist at $target"
        }
        $liveBytes = [IO.File]::ReadAllBytes($target)
        $liveSha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($liveBytes)).ToLowerInvariant()
        if ($ExpectedSha256 -and ($liveSha -cne $ExpectedSha256.ToLowerInvariant())) {
            throw "CONFIG_CAS_CONFLICT: config.json changed since read (expected $ExpectedSha256, actual $liveSha)"
        }
        $liveObj = [Text.Encoding]::UTF8.GetString($liveBytes) | ConvertFrom-Json -AsHashtable
        $nextObj = & $Updater $liveObj
        if ($null -eq $nextObj) { $nextObj = $liveObj }
        Write-EntityText $target (($nextObj | ConvertTo-Json -Depth 12) + "`n")
        return $nextObj
    } finally { if ($lease) { $lease.Dispose() } }
}
function Read-EntityJson([string]$Path) { return ([IO.File]::ReadAllText($Path) | ConvertFrom-Json -AsHashtable) }
# BEGIN_COHAVERO_ENTITY_LOCK_V5
function Enter-EntityLock([string]$Path) {
    # Audit R10 P1-4, R11 P1-1/P1-5/P2-1, R13 P2-1/P2-2 & R14 P2-1: Acquire new RUN/charter lock strictly via CreateNew + DeleteOnClose only.
    # Existing .run-lock is reclaimed ONLY after exact SQLite B-tree schema+named-columns+ownership + dead-holder proof on the exact open handle!
    $fullLock = [IO.Path]::GetFullPath($Path)
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($fullLock)) | Out-Null
    $isRunLock = $fullLock.EndsWith('.run-lock', [StringComparison]::OrdinalIgnoreCase)
    $expectedTarget = if ($isRunLock) { $fullLock.Substring(0, $fullLock.Length - 9) } else { '' }
    for ($attempt = 0; $attempt -lt 4; $attempt++) {
        try {
            return [IO.FileStream]::new($fullLock, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
        } catch [IO.IOException] {
            if (-not [IO.File]::Exists($fullLock)) { continue }
        }
        if (-not $isRunLock) {
            throw "RUN is already using this entity/state. Lock: $Path"
        }
        $rc = [CohaveroLockNativeV5]::TryReclaimDeadSqliteLock($fullLock, [uint32]0x4348524C, 'cohavero_charter_lock_v1', 'cohavero-charter-run-lock-v1', $expectedTarget)
        if ($rc -eq 0 -or $rc -eq 1) { continue }
        if ($rc -eq 2) { throw "RUN is already using this entity/state. Lock: $Path" }
        throw "RUN is already using this entity/state (foreign lock file present). Lock: $Path"
    }
    throw "RUN is already using this entity/state. Lock: $Path"
}
# END_COHAVERO_ENTITY_LOCK_V5
function Get-EntityMailboxLockPath($Spec) {
    # Opt-in, project-local coordination with a pilot dispatcher. Existing RUNs
    # also keep their ordinary active.lock. No sidecar means unchanged behaviour.
    $registration = Join-Path $Spec.ProjectDir 'RUN\mailbox-pilot.json'
    if (-not (Test-Path -LiteralPath $registration -PathType Leaf)) { return '' }
    $pilot = Read-EntityJson $registration
    if ($pilot.version -ne 1 -or -not $pilot.coordination_root -or -not $pilot.entities) { throw "Invalid mailbox registration: $registration" }
    if ($Spec.Entity -notin $pilot.entities) { return '' }
    if ([IO.Path]::IsPathRooted($pilot.coordination_root)) { throw 'Mailbox coordination root must be project-relative' }
    $prefix = [IO.Path]::GetFullPath($Spec.ProjectDir).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $root = [IO.Path]::GetFullPath((Join-Path $Spec.ProjectDir $pilot.coordination_root))
    if (-not $root.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Mailbox lock escapes the project' }
    for ($parent = $root; $parent -and $parent.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase); $parent = [IO.Path]::GetDirectoryName($parent)) {
        if ((Test-Path -LiteralPath $parent) -and ((Get-Item -LiteralPath $parent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Reparse point in mailbox lock path: $parent" }
    }
    return Join-Path $root "$($env:COMPUTERNAME)\$(Get-EntityHash $Spec.Charter).lock"
}
function Update-EntityHeader([string]$Path, [System.Collections.IDictionary]$Values, [hashtable]$Expected = @{}, [scriptblock]$Precondition = {}) {
    # Shared lock beside charter also protects writers on a shared filesystem. Re-read after locking.
    $lease = Enter-EntityLock "$Path.run-lock"
    try {
        $current = Get-EntityHeader $Path
        foreach ($key in $Expected.Keys) {
            if ([string]$current[$key] -cne [string]$Expected[$key]) { throw "Charter changed concurrently ($key); binding kept pending: $Path" }
        }
        & $Precondition
        $text = [IO.File]::ReadAllText($Path, $script:EntityUtf8)
        $match = [regex]::Match($text, '(?s)^\uFEFF?---[^\S\r\n]*\r?\n(.*?)\r?\n---(?:\r?\n|$)')
        $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
        $lines = [Collections.Generic.List[string]]::new()
        foreach ($line in ($match.Groups[1].Value -split '\r?\n')) { $lines.Add($line) }
        foreach ($key in $Values.Keys) {
            if ([string]$Values[$key] -match '[\r\n]') { throw "Multiline YAML scalar: $key" }
            $found = $false
            for ($i = 0; $i -lt $lines.Count; $i++) {
                if ($lines[$i] -match ('^' + [regex]::Escape($key) + ':')) { $lines[$i] = "${key}: $($Values[$key])"; $found = $true; break }
            }
            if (-not $found) { $lines.Add("${key}: $($Values[$key])") }
        }
        $updated = '---' + $nl + ($lines -join $nl) + $nl + '---' + $nl + $text.Substring($match.Length)
        if ($updated -cne $text) { Write-EntityText $Path $updated }
    } finally { $lease.Dispose() }
}
function Get-EngineSettings([hashtable]$Header, [string]$Engine) {
    $legacy = if ($Header.engine) { $Header.engine } else { 'claude' }
    $values = @{}
    foreach ($key in 'session_id', 'home_profile', 'model', 'extra_args', 'profile_filter') {
        $field = "${Engine}_$key"
        $values[$key] = if ($Header.ContainsKey($field)) { [string]($Header[$field] ?? '') } elseif ($Engine -eq $legacy) { [string]($Header[$key] ?? '') } else { '' }
    }
    if ($values.session_id -and $values.session_id -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw "Invalid $Engine session ID in charter" }
    if ($values.home_profile -and (Get-ProfileEngine $values.home_profile) -ne $Engine) { throw "Wrong $Engine home profile" }
    return $values
}
# RUN_KIT_ENTITY_ID_TRANSITION_V2
function Get-EntitySpecById([string]$VaultRoot, [string]$Project, [string]$EntityId) {
    Assert-EntityName $Project
    if (-not $EntityId -or $EntityId -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { return $null }
    $entitiesDir = Join-Path $VaultRoot "$Project\Entities"
    if (-not (Test-Path -LiteralPath $entitiesDir -PathType Container)) { return $null }
    $matches = @()
    foreach ($file in Get-ChildItem -LiteralPath $entitiesDir -File -Filter '*.md') {
        try {
            $hdr = Get-EntityHeader $file.FullName
            if ($hdr.entity_id -and $hdr.entity_id.Equals($EntityId, [StringComparison]::OrdinalIgnoreCase)) {
                $matches += [IO.Path]::GetFileNameWithoutExtension($file.Name)
            }
        } catch {}
    }
    if ($matches.Count -gt 1) { throw "Ambiguous entity_id $EntityId in project $Project" }
    if ($matches.Count -eq 1) { return Get-EntitySpec $VaultRoot $Project $matches[0] }
    return $null
}
function Get-EntitySpecByPreviousSlug([string]$VaultRoot, [string]$Project, [string]$OldSlug) {
    Assert-EntityName $Project; Assert-EntityName $OldSlug
    $entitiesDir = Join-Path $VaultRoot "$Project\Entities"
    if (-not (Test-Path -LiteralPath $entitiesDir -PathType Container)) { return $null }
    $matches = @()
    foreach ($file in Get-ChildItem -LiteralPath $entitiesDir -File -Filter '*.md') {
        try {
            $hdr = Get-EntityHeader $file.FullName
            if ($hdr.previous_entities) {
                $prevList = @($hdr.previous_entities -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
                if ($prevList | Where-Object { $_.Equals($OldSlug, [StringComparison]::OrdinalIgnoreCase) }) {
                    $matches += [IO.Path]::GetFileNameWithoutExtension($file.Name)
                }
            }
        } catch {}
    }
    if ($matches.Count -gt 1) { throw "Ambiguous previous_entities slug $OldSlug in project $Project" }
    if ($matches.Count -eq 1) { return Get-EntitySpec $VaultRoot $Project $matches[0] }
    return $null
}
function Get-EntitySpec([string]$VaultRoot, [string]$Project, [string]$Entity, [string]$EntityId = '') {
    Assert-EntityName $Project; Assert-EntityName $Entity
    $charter = [IO.Path]::GetFullPath((Join-Path $VaultRoot "$Project\Entities\$Entity.md"))
    if (-not (Test-Path -LiteralPath $charter -PathType Leaf)) {
        if ($EntityId) {
            $resolved = Get-EntitySpecById $VaultRoot $Project $EntityId
            if ($resolved) { return $resolved }
        }
        $byPrev = Get-EntitySpecByPreviousSlug $VaultRoot $Project $Entity
        if ($byPrev) { return $byPrev }
    }
    $h = Get-EntityHeader $charter
    if (-not $h.workdir) { throw "Charter lacks workdir: $charter" }
    $dir = Join-Path $VaultRoot $Project
    $slug = if ($h.memory_slug) { $h.memory_slug } else { $h.workdir -replace '[:\\/]', '-' }
    $trSlug = if ($h.transcript_slug) { $h.transcript_slug } else { $slug }
    foreach ($s in $slug, $trSlug) { if ($s -match '[\\/]' -or $s -in '.', '..') { throw 'Unsafe project slug' } }
    $kit = if ($h.memory_kit) { $h.memory_kit } elseif (@(Get-ChildItem (Join-Path $dir 'Entities') -File -Filter '*.md').Count -eq 1) { Join-Path $dir 'Memory' } else { Join-Path $dir "Entities\$Entity\memory" }
    $prevSlugs = if ($h.previous_entities) { @($h.previous_entities -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) } else { @() }
    $prevCharters = @($prevSlugs | ForEach-Object { [IO.Path]::GetFullPath((Join-Path $VaultRoot "$Project\Entities\$_.md")) })
    return @{ Entity = $Entity; EntityId = ($h.entity_id ?? ''); Project = $Project; Charter = $charter; PreviousEntities = $prevSlugs; PreviousCharters = $prevCharters; Header = $h; Workdir = $h.workdir; MemorySlug = $slug; TranscriptSlug = $trSlug; Kit = $kit; BackupRoot = $(if ($h.memory_backup) { $h.memory_backup } else { Join-Path $dir '_archive\memory-backup' }); Restore = $h.restore; ProjectDir = $dir; VaultRoot = $VaultRoot }
}
function Get-EntityMachine([string]$KitRoot, [string]$MachineFile) {
    # KitRoot is retained as a compatibility parameter, not an external code/config dependency.
    if ($MachineFile) { return Import-PowerShellDataFile $MachineFile }
    $userRoot = $script:WorkspaceUserRoot
    if (-not $userRoot -and $env:AW_CONFIG) {
        $configured = Read-EntityJson $env:AW_CONFIG
        $userRoot = $configured.userRoot
    }
    if (-not $userRoot) { $userRoot = [Environment]::GetFolderPath('UserProfile') }
    if (-not [IO.Path]::IsPathFullyQualified($userRoot)) { throw 'Profile userRoot must be an absolute path' }
    return @{UserRoot=[IO.Path]::GetFullPath($userRoot)}
}
function Resolve-EntityExe([string[]]$Candidates) {
    foreach ($candidate in $Candidates) {
        $command = Get-Command $candidate -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) { return $command.Source }
    }
    throw "CLI executable not found: $($Candidates -join ', ')"
}
function Get-NativeTranscript([string]$UserRoot, [string]$Profile, [string]$Slug, [string]$Id) {
    if (-not $Id) { return $null }
    if ((Get-ProfileEngine $Profile) -eq 'claude') {
        $path = Join-Path $UserRoot "$Profile\projects\$Slug\$Id.jsonl"
        if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
    } else {
        $root = Join-Path $UserRoot "$Profile\sessions"
        if (Test-Path -LiteralPath $root) {
            $files = @(Get-ChildItem -LiteralPath $root -Recurse -File -Filter "rollout-*-$Id.jsonl")
            if ($files.Count -gt 1) { throw "Ambiguous native session $Id in $Profile" }
            if ($files.Count) { return $files[0].FullName }
        }
    }
    return $null
}
function Copy-EntityTranscript([string]$Source, [string]$Destination) {
    # Read an append-only log with sharing, verify a stable snapshot, then replace atomically.
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination)) | Out-Null
    $tmp = "$Destination.tmp-$([guid]::NewGuid().ToString('N'))"
    try {
        $inputStream = [IO.File]::Open($Source, 'Open', 'Read', 'ReadWrite')
        try {
            $outputStream = [IO.File]::Create($tmp)
            try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
            $inputStream.Position = 0
            $sourceHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($inputStream))
        } finally { $inputStream.Dispose() }
        if ($sourceHash -ne (Get-FileHash -LiteralPath $tmp).Hash) { throw 'Native transcript changed during copy; retry when the source session is idle.' }
        [IO.File]::Move($tmp, $Destination, $true)
    } finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }
}
function Assert-EntityTree([string]$Root) {
    $path = [IO.Path]::GetFullPath($Root)
    for ($parent = $path; $parent; $parent = [IO.Path]::GetDirectoryName($parent)) {
        if (Test-Path -LiteralPath $parent) {
            if ((Get-Item -LiteralPath $parent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse point is not supported for RUN memory: $parent" }
        }
    }
    if (Test-Path -LiteralPath $path) {
        foreach ($item in Get-ChildItem -LiteralPath $path -Recurse -Force) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse point is not supported for RUN memory: $($item.FullName)" }
        }
    }
}
function Get-MemoryHashes([string]$Root) {
    Assert-EntityTree $Root
    $result = @{}
    if (Test-Path -LiteralPath $Root) {
        foreach ($file in Get-ChildItem -LiteralPath $Root -Recurse -File -Force) { $result[[IO.Path]::GetRelativePath($Root, $file.FullName)] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
    }
    return $result
}
function Copy-EntityTree([string]$Source, [string]$Destination) {
    Assert-EntityTree $Source; Assert-EntityTree $Destination
    if (-not (Test-Path -LiteralPath $Source)) { return }
    [IO.Directory]::CreateDirectory($Destination) | Out-Null
    foreach ($file in Get-ChildItem -LiteralPath $Source -Recurse -File -Force) {
        $dest = Join-Path $Destination ([IO.Path]::GetRelativePath($Source, $file.FullName))
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest)) | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $dest -Force
        if ((Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) { throw "Snapshot verification failed: $dest" }
    }
}
function Remove-EntityMemoryFile([string]$Root, [string]$Relative) {
    Assert-EntityTree $Root
    $fullRoot = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $full = [IO.Path]::GetFullPath((Join-Path $Root $Relative))
    if (-not $full.StartsWith($fullRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "Path escapes memory root: $full" }
    if (Test-Path -LiteralPath $full -PathType Leaf) { Remove-Item -LiteralPath $full -Force }
}
function New-EntitySnapshot($Spec, [string]$Profile, [string]$Label, [string]$ProfileMemory = '') {
    $path = Join-Path $Spec.BackupRoot "$($Spec.Entity)-$Profile-$(Get-Date -Format 'yyyyMMdd-HHmmss-fff')-$Label-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    [IO.Directory]::CreateDirectory($path) | Out-Null
    Copy-EntityTree $Spec.Kit (Join-Path $path 'kit')
    if ($ProfileMemory) { Copy-EntityTree $ProfileMemory (Join-Path $path 'profile-memory') }
    Copy-Item -LiteralPath $Spec.Charter -Destination (Join-Path $path 'charter.md')
    if ($Spec.Restore -and (Test-Path -LiteralPath $Spec.Restore -PathType Leaf)) { Copy-Item -LiteralPath $Spec.Restore -Destination (Join-Path $path 'restore.md') }
    return $path
}
function Sync-EntityMemory($Spec, $Run, [switch]$DryRun) {
    $source = $Run.ProfileMemory
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "Profile memory missing: $source" }
    if (-not $Run.ContainsKey('MemoryBaseline')) { throw 'Memory has no RUN v3 baseline. Start through RUN before saving; legacy memory has not been overwritten.' }
    $lease = $null
    if (-not $DryRun) { $lease = Enter-EntityLock "$($Spec.Kit).run-lock" }
    try {
        $base = $Run.MemoryBaseline; $ours = Get-MemoryHashes $source; $theirs = Get-MemoryHashes $Spec.Kit
        $changes = @(); $conflicts = @()
        foreach ($name in @(@($base.Keys) + @($ours.Keys) | Sort-Object -Unique)) {
            if ($ours[$name] -eq $base[$name]) { continue }
            if ($theirs[$name] -ne $base[$name] -and $theirs[$name] -ne $ours[$name]) { $conflicts += $name }
            else { $changes += $name }
        }
        if ($DryRun) { return @{ Changes = $changes; Conflicts = $conflicts } }
        $snapshot = New-EntitySnapshot $Spec $Run.Profile 'save' $source
        if ($conflicts.Count) { throw "Memory conflict; neither version changed. Files: $($conflicts -join ', '). Snapshot: $snapshot" }
        foreach ($name in $changes) {
            if ($ours.ContainsKey($name)) {
                $dest = Join-Path $Spec.Kit $name
                [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest)) | Out-Null
                Copy-Item -LiteralPath (Join-Path $source $name) -Destination $dest -Force
            } else { Remove-EntityMemoryFile $Spec.Kit $name }
        }
        # Keep the profile baseline: independent Vault edits stay authoritative on the next save too.
        $Run.MemoryBaseline = $ours
        Write-EntityJson $Run.RunFile $Run
        return @{ Changes = $changes; Conflicts = @(); Snapshot = $snapshot }
    } finally { if ($lease) { $lease.Dispose() } }
}
function Save-LegacyEntityMemory($Spec, [string]$ProfileMemory, [string]$Profile, [switch]$DryRun) {
    # An already open v2 session has no baseline. Preserve both copies and only import unambiguous additions.
    if (-not (Test-Path -LiteralPath $ProfileMemory)) { throw "Profile memory missing: $ProfileMemory" }
    $lease = $null
    if (-not $DryRun) { $lease = Enter-EntityLock "$($Spec.Kit).run-lock" }
    try {
        $ours = Get-MemoryHashes $ProfileMemory; $theirs = Get-MemoryHashes $Spec.Kit
        $conflicts = @($ours.Keys | Where-Object { $theirs.ContainsKey($_) -and $ours[$_] -ne $theirs[$_] })
        $additions = @($ours.Keys | Where-Object { -not $theirs.ContainsKey($_) })
        if ($DryRun) { return @{ Changes = $additions; Conflicts = $conflicts; Legacy = $true } }
        $snapshot = New-EntitySnapshot $Spec $Profile 'legacy-save' $ProfileMemory
        if ($conflicts.Count) { throw "Legacy memory needs reconciliation; neither version changed. Files: $($conflicts -join ', '). Snapshot: $snapshot. Use RUN v3 after reconciling the snapshot with Vault." }
        foreach ($name in $additions) {
            $dest = Join-Path $Spec.Kit $name
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest)) | Out-Null
            Copy-Item -LiteralPath (Join-Path $ProfileMemory $name) -Destination $dest
        }
        return @{ Changes = $additions; Snapshot = $snapshot; Legacy = $true }
    } finally { if ($lease) { $lease.Dispose() } }
}
function Initialize-EntityMemory($Spec, $Run) {
    $lease = Enter-EntityLock "$($Spec.Kit).run-lock"
    try {
        $snapshot = New-EntitySnapshot $Spec $Run.Profile 'start' $Run.ProfileMemory
        [IO.Directory]::CreateDirectory($Spec.Kit) | Out-Null
        if (-not (Test-Path -LiteralPath (Join-Path $Spec.Kit 'MEMORY.md'))) { Write-EntityText (Join-Path $Spec.Kit 'MEMORY.md') "# Memory - $($Spec.Entity)`n" }
        if ($Run.Engine -eq 'claude') {
            $before = Get-MemoryHashes $Run.ProfileMemory; $canonical = Get-MemoryHashes $Spec.Kit
            if ($Run.LegacySeed) { $Run.LegacyMemoryDifferences = @($before.Keys | Where-Object { $before[$_] -ne $canonical[$_] }) }
            Copy-EntityTree $Spec.Kit $Run.ProfileMemory
            foreach ($name in $before.Keys) { if (-not $canonical.ContainsKey($name)) { Remove-EntityMemoryFile $Run.ProfileMemory $name } }
            $Run.MemoryBaseline = Get-MemoryHashes $Run.ProfileMemory
        }
        $Run.StartSnapshot = $snapshot
        Write-EntityJson $Run.RunFile $Run
        Write-Host "  memory: Vault $($Spec.Kit); snapshot $snapshot"
    } finally { $lease.Dispose() }
}
function Get-EntityUtc($Value) {
    if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime }
    if ($Value -is [datetime]) {
        if ($Value.Kind -eq [DateTimeKind]::Unspecified) { throw 'Timestamp requires a timezone' }
        return $Value.ToUniversalTime()
    }
    if ($Value -isnot [string] -or $Value -notmatch '^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$') { throw 'Timestamp is not ISO with timezone' }
    return [DateTimeOffset]::Parse($Value, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
}
function Test-EntitySamePath([string]$A, [string]$B) {
    if (-not $A -or -not $B -or -not [IO.Path]::IsPathFullyQualified($A) -or -not [IO.Path]::IsPathFullyQualified($B)) { return $false }
    return [IO.Path]::GetFullPath($A).TrimEnd('\','/') -ieq [IO.Path]::GetFullPath($B).TrimEnd('\','/')
}
function Assert-EntityMetadataPath([string]$Path) {
    for ($p = [IO.Path]::GetFullPath($Path); $p; $p = [IO.Path]::GetDirectoryName($p)) {
        if ((Test-Path -LiteralPath $p) -and ((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Metadata path contains a reparse point' }
    }
}
function New-EntityBindingDecision($Run, [string]$Status, [string]$Reason, $Native = $null) {
    return [ordered]@{ Status=$Status; Reason=$Reason; Entity=$Run.Entity; RunId=$Run.RunId; Profile=$Run.Profile; SessionId=$Native.Id; Path=$Native.Path; IdentitySource=$Native.Source }
}
function New-EntityVerifiedBinding([hashtable]$Header, [string]$Engine, [string]$SessionId, [string]$Profile, [string]$Model) {
    $remote = $null
    if ($Header.ContainsKey('execution_host') -or $Header.ContainsKey('remote_option')) {
        $remote = [ordered]@{
            hostId   = [string]($Header['execution_host'] ?? '')
            optionId = [string]($Header['remote_option'] ?? '')
        }
    }
    return [ordered]@{
        Engine          = [string]$Engine
        Workdir         = [string]($Header['workdir'] ?? '')
        SessionId       = [string]$SessionId
        Profile         = [string]$Profile
        Model           = [string]($Model ?? '')
        RemoteExecution = $remote
    }
}
function Read-EntityRootHeader([string]$Path, $Run, [string[]]$Source) {
    Assert-EntityMetadataPath $Path
    $stream = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
    $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
    try {
        $line = $reader.ReadLine()
        if (-not $line -or $line.Length -gt 1048576) { return $null }
        try { $row = $line | ConvertFrom-Json -AsHashtable -ErrorAction Stop } catch { return $null }
    } finally { $reader.Dispose() }
    if ($row.type -ne 'session_meta' -or $row.payload -isnot [Collections.IDictionary]) { return $null }
    $meta = $row.payload
    if ($meta.id -isnot [string] -or $meta.id -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { return $null }
    if ([IO.Path]::GetFileName($Path) -notmatch ('^rollout-.+-' + [regex]::Escape($meta.id) + '\.jsonl$')) { return $null }
    if ($meta.source -isnot [string] -or $meta.source -cnotin $Source -or -not (Test-EntitySamePath $meta.cwd $Run.Workdir)) { return $null }
    if ($meta.session_id -and $meta.session_id -ne $meta.id) { return $null }
    foreach ($field in 'forked_from_id','parent_thread_id','parent_session_id') { if ($meta[$field]) { return $null } }
    return @{ Id=$meta.id; Path=$Path; Source=$meta.source }
}
function Get-EntityMailboxIdentity($Run) {
    # Operational records are evidence only when mutually consistent; never use
    # the current route to select an ID for an older RUN.
    $project = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($Run.Charter))
    if (-not (Test-EntitySamePath $Run.MailboxConfig (Join-Path $project 'RUN\mailbox.json'))) { throw 'MailboxConfigMismatch' }
    Assert-EntityMetadataPath $Run.MailboxConfig
    $config = Read-EntityJson $Run.MailboxConfig
    if ($config.version -ne 1 -or $config.enabled -ne $true -or $config.project -cne $Run.Project -or $config.host -ine $env:COMPUTERNAME -or $Run.Entity -cnotin $config.entities -or -not (Test-EntitySamePath $config.project_root $project)) { throw 'MailboxConfigMismatch' }
    if (-not $config.runtime -or [IO.Path]::IsPathRooted($config.runtime)) { throw 'MailboxRuntimeMismatch' }
    $runtime = [IO.Path]::GetFullPath((Join-Path $project $config.runtime))
    if (-not $runtime.StartsWith($project.TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'MailboxRuntimeMismatch' }
    Assert-EntityMetadataPath $runtime
    $logDir = Join-Path $runtime "runs\$($Run.RunId)"
    Assert-EntityMetadataPath $logDir
    $launch = Read-EntityJson (Join-Path $logDir 'launch.json')
    if ($launch.run_id -cne $Run.RunId -or $launch.entity -cne $Run.Entity -or $launch.profile -cne $Run.Profile -or [string]$launch.expected_thread -cne [string]$Run.ExpectedSessionId) { throw 'MailboxLaunchMismatch' }
    if ($launch.started -isnot [ValueType] -or -not [double]::IsFinite([double]$launch.started)) { throw 'MailboxLaunchTimeUnknown' }
    $started = Get-EntityUtc $Run.StartedUtc
    $epoch = [DateTimeOffset]::new($started).ToUnixTimeMilliseconds() / 1000.0
    if ([double]$launch.started -lt $epoch) { throw 'MailboxLaunchTimeMismatch' }
    # A newer launch in another profile/state directory also vetoes old binding.
    foreach ($directory in Get-ChildItem -LiteralPath (Join-Path $runtime 'runs') -Directory) {
        Assert-EntityMetadataPath $directory.FullName
        $file = Join-Path $directory.FullName 'launch.json'
        if (-not (Test-Path -LiteralPath $file)) { throw 'MailboxLaunchHistoryIncomplete' }
        $other = Read-EntityJson $file
        if ($other.entity -cne $Run.Entity) { continue }
        if ($other.run_id -cne $directory.Name -or -not $other.profile -or $other.started -isnot [ValueType] -or -not [double]::IsFinite([double]$other.started)) { throw 'MailboxLaunchHistoryUnknown' }
        if ($other.run_id -ne $Run.RunId -and [double]$other.started -ge [double]$launch.started) { throw 'NewerMailboxRun' }
    }
    $eventsPath = Join-Path $logDir 'mailbox-events.jsonl'
    Assert-EntityMetadataPath $eventsPath
    $events = @(foreach ($line in [IO.File]::ReadLines($eventsPath)) { if ($line.Trim()) { $line | ConvertFrom-Json -AsHashtable -ErrorAction Stop } })
    $registered = @($events | Where-Object event -EQ 'registered')
    if ($registered.Count -ne 1) { throw 'MailboxRegistrationAmbiguousOrMissing' }
    $reg = $registered[0]
    if ($reg.run_id -cne $Run.RunId -or $reg.entity -cne $Run.Entity -or $reg.thread_id -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw 'MailboxRegistrationMismatch' }
    if ($Run.ExpectedSessionId -and $reg.thread_id -cne $Run.ExpectedSessionId) { throw 'MailboxExpectedIdMismatch' }
    # A new root needs an explicit non-preview start. A resumed root is
    # already identified by Expected/Previous/charter ID; Engine logs null
    # when the optional resume ephemeral parameter was not supplied.
    $resume = [bool]$Run.ExpectedSessionId
    $first = $null; $registeredSeen = $false; $lastRootTime = [double]$launch.started
    foreach ($event in $events) {
        if ($event.event -eq 'registered') {
            if (-not $first -or $event.time -isnot [ValueType] -or -not [double]::IsFinite([double]$event.time) -or [double]$event.time -lt $lastRootTime) { throw 'MailboxEventTimeMismatch' }
            $registeredSeen = $true; $lastRootTime = [double]$event.time
            continue
        }
        if ($event.event -ne 'tui_thread') { continue }
        if ($event.thread_id -cne $reg.thread_id) {
            # Explicit previews of OTHER IDs do not register entity roots.
            if ($event.ephemeral -is [bool] -and $event.ephemeral) { continue }
            throw 'MailboxConflictingThread'
        }
        if ($event.time -isnot [ValueType] -or -not [double]::IsFinite([double]$event.time) -or [double]$event.time -lt $lastRootTime) { throw 'MailboxEventTimeMismatch' }
        $lastRootTime = [double]$event.time
        if ($event.method -notin 'thread/start','thread/resume') { throw 'MailboxRootStartUnknown' }
        $flagKnownFalse = $event.ephemeral -is [bool] -and -not $event.ephemeral
        $resumeFlagAbsent = $event.method -eq 'thread/resume' -and $null -eq $event.ephemeral
        if (-not ($flagKnownFalse -or $resumeFlagAbsent)) { throw 'MailboxRootStartUnknown' }
        if (-not $first) {
            $method = if ($resume) { 'thread/resume' } else { 'thread/start' }
            if ($event.method -ne $method) { throw 'MailboxLaunchMethodMismatch' }
            $first = $event
        } elseif (-not $registeredSeen -or $event.method -ne 'thread/resume') {
            throw 'MailboxConflictingRootEvent'
        }
    }
    if (-not $first -or -not $registeredSeen) { throw 'MailboxRootStartUnknown' }
    $routePath = Join-Path $runtime "routes\$($Run.Entity).json"
    Assert-EntityMetadataPath $routePath
    $route = Read-EntityJson $routePath
    if ($route.entity -cne $Run.Entity -or $route.run_id -cne $Run.RunId -or $route.profile -cne $Run.Profile -or $route.thread_id -cne $reg.thread_id) { throw 'MailboxRouteMismatchOrSuperseded' }
    return [string]$reg.thread_id
}
function Get-EntityNativeDecision($Run) {
    try {
        if ($Run.Engine -eq 'claude') {
            $path = Get-NativeTranscript $Run.UserRoot $Run.Profile $Run.TranscriptSlug $Run.ExpectedSessionId
            if ($path) { return New-EntityBindingDecision $Run 'Verified' 'ClaudeExpectedId' @{Id=$Run.ExpectedSessionId;Path=$path;Source='ClaudeExpectedId'} }
            return New-EntityBindingDecision $Run 'Pending' 'NativeFileMissing'
        }
        if ($Run.Engine -ne 'codex' -or (Get-ProfileEngine $Run.Profile) -ne 'codex') { throw 'EngineProfileMismatch' }
        $mailbox = [bool]($Run.MailboxNativeExe -or $Run.MailboxConfig)
        if ($mailbox -and -not ($Run.MailboxNativeExe -and $Run.MailboxConfig)) { throw 'MailboxConfigurationIncomplete' }
        if ($Run.ExpectedSessionId) {
            # Resume preserves the ORIGINAL header and may transfer a root
            # between selected accounts. Transport does not change its origin.
            $settings = Get-EngineSettings (Get-EntityHeader $Run.Charter) 'codex'
            if ($Run.PreviousSessionId -cne $Run.ExpectedSessionId -or $settings.session_id -cne $Run.ExpectedSessionId) { throw 'ResumeIdentityMismatch' }
        }
        $id = if ($mailbox) { Get-EntityMailboxIdentity $Run } else { $Run.ExpectedSessionId }
        $source = if ($Run.ExpectedSessionId) { @('cli','vscode') } elseif ($mailbox) { @('vscode') } else { @('cli') }
        $root = Join-Path $Run.UserRoot "$($Run.Profile)\sessions"
        Assert-EntityMetadataPath $root
        if (-not (Test-Path -LiteralPath $root)) { throw 'NativeFileMissing' }
        if ($id) {
            if ($id -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw 'NativeIdInvalid' }
            $files = @(Get-ChildItem -LiteralPath $root -Recurse -File -Filter "rollout-*-$id.jsonl")
            if ($files.Count -ne 1) { throw 'NativeFileMissingOrAmbiguous' }
            $native = Read-EntityRootHeader $files[0].FullName $Run $source
            if (-not $native -or $native.Id -cne $id) { throw 'RootHeaderMismatchOrUnknown' }
            $native.Source = if ($mailbox) { 'MailboxRunRegistration' } else { 'CodexExpectedId' }
            return New-EntityBindingDecision $Run 'Verified' $native.Source $native
        }
        # Legacy non-mailbox new Codex launch: retain marker evidence, but keep
        # the first header immutable. Never adopt later inherited metadata.
        if (-not $Run.Marker) { throw 'LaunchMarkerMissing' }
        $since = (Get-EntityUtc $Run.StartedUtc).AddSeconds(-5)
        $found = @()
        foreach ($file in @(Get-ChildItem -LiteralPath $root -Recurse -File -Filter 'rollout-*.jsonl' | Where-Object LastWriteTimeUtc -GE $since)) {
            $native = Read-EntityRootHeader $file.FullName $Run 'cli'
            if (-not $native) { continue }
            $stream = [IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite')
            $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
            try {
                $chars = 0; $markerFound = $false
                while (-not $reader.EndOfStream -and $chars -lt 8388608) {
                    $line = $reader.ReadLine(); $chars += $line.Length
                    try { $row = $line | ConvertFrom-Json -AsHashtable -ErrorAction Stop } catch { continue }
                    if ($row.type -eq 'response_item' -and $row.payload.role -eq 'user') {
                        foreach ($part in @($row.payload.content)) { if ($part.text -is [string] -and $part.text.Contains($Run.Marker)) { $markerFound = $true } }
                    }
                    if ($row.type -eq 'event_msg' -and $row.payload.type -eq 'user_message' -and $row.payload.message -is [string] -and $row.payload.message.Contains($Run.Marker)) { $markerFound = $true }
                    if ($markerFound) { $native.Source='CodexLaunchMarker'; $found += $native; break }
                }
            } finally { $reader.Dispose() }
        }
        if ($found.Count -gt 1) { throw 'NativeFileMissingOrAmbiguous' }
        if (-not $found.Count) { throw 'NativeRootUnverified' }
        return New-EntityBindingDecision $Run 'Verified' 'CodexLaunchMarker' $found[0]
    } catch {
        # Never expose malformed JSON, private contents or arbitrary exceptions.
        $reason = $_.Exception.Message
        if ($reason -notmatch '^[A-Za-z]{3,80}$') { $reason = 'EvidenceUnreadableOrUnknown' }
        return New-EntityBindingDecision $Run 'Pending' $reason
    }
}
function Find-EntitySession($Run) {
    $decision = Get-EntityNativeDecision $Run
    if ($decision.Status -eq 'Verified') { return @{Id=$decision.SessionId;Path=$decision.Path} }
    if ($decision.Reason -eq 'NativeFileMissingOrAmbiguous') { throw 'More than one or missing native file; binding remains pending.' }
    return $null
}
function Assert-EntityRunCurrent($Run) {
    if ($Run.Engine -ne 'codex') { return } # Independent Claude identity is unchanged.
    if ($Run.Version -ne 3 -or $Run.RunId -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' -or -not $Run.RunFile -or $Run.Bound -isnot [bool] -or $Run.NoTranscript -isnot [bool]) { throw 'RunMetadataUnknown' }
    Assert-EntityMetadataPath $Run.RunFile
    $project = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($Run.Charter))
    if ($Run.Project -cne [IO.Path]::GetFileName($project) -or -not (Test-EntitySamePath $Run.Charter (Join-Path $project "Entities\$($Run.Entity).md")) -or [IO.Path]::GetFileName($Run.RunFile) -notlike "*-$($Run.RunId).json") { throw 'RunEntityPathMismatch' }
    $disk = Read-EntityJson $Run.RunFile
    foreach ($field in 'RunId','Entity','Project','Engine','Profile','ExpectedSessionId','PreviousSessionId','SessionId','Bound','NoTranscript') {
        if ([string]$disk[$field] -cne [string]$Run[$field]) { throw 'RunRecordChanged' }
    }
    foreach ($field in 'RunFile','Charter','Workdir','UserRoot') { if (-not (Test-EntitySamePath $disk[$field] $Run[$field])) { throw 'RunRecordMismatch' } }
    foreach ($field in 'MailboxConfig','MailboxNativeExe') { if ([string]$disk[$field] -cne [string]$Run[$field]) { throw 'RunRecordChanged' } }
    $started = Get-EntityUtc $Run.StartedUtc
    if ($started -ne (Get-EntityUtc $disk.StartedUtc)) { throw 'RunRecordChanged' }
    foreach ($file in Get-ChildItem -LiteralPath ([IO.Path]::GetDirectoryName($Run.RunFile)) -File -Filter '*.json') {
        Assert-EntityMetadataPath $file.FullName
        $other = Read-EntityJson $file.FullName
        if (-not (Test-EntitySamePath $other.Charter $Run.Charter)) { continue }
        if ($other.Engine -notin 'claude','codex' -or $other.NoTranscript -isnot [bool]) { throw 'RunHistoryUnknown' }
        if ($other.Engine -ne $Run.Engine -or $other.NoTranscript) { continue }
        if ($other.Version -ne 3 -or $other.RunId -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw 'RunHistoryUnknown' }
        if ($other.RunId -eq $Run.RunId) { if (-not (Test-EntitySamePath $file.FullName $Run.RunFile)) { throw 'RunRecordAmbiguous' }; continue }
        if ((Get-EntityUtc $other.StartedUtc) -ge $started) { throw 'NewerOrSimultaneousRun' }
    }
}
function Get-EntityBindingDecision($Run) {
    if ($Run.NoTranscript -is [bool] -and $Run.NoTranscript) { return New-EntityBindingDecision $Run 'NotRequired' 'NoTranscript' }
    try {
        Assert-EntityRunCurrent $Run
        $h = Get-EntityHeader $Run.Charter
        if (-not (Test-EntitySamePath $h.workdir $Run.Workdir) -or $h.entity -cne $Run.Entity -or $h.project -cne $Run.Project) { throw 'CharterContextMismatch' }
        $current = Get-EngineSettings $h $Run.Engine
        $decision = Get-EntityNativeDecision $Run
        if ($decision.Status -ne 'Verified') { return $decision }
        if ($current.session_id -ne $Run.PreviousSessionId -and $current.session_id -ne $decision.SessionId) { throw 'CharterBindingChanged' }
        if ($Run.Bound -and ($Run.SessionId -ne $decision.SessionId -or $current.session_id -ne $decision.SessionId -or $current.home_profile -ne $Run.Profile)) { throw 'BoundRecordMismatch' }
        if ($Run.Bound) { $decision.Status='AlreadyBound' }
        $decision.VerifiedBinding = New-EntityVerifiedBinding $h $Run.Engine $decision.SessionId $Run.Profile ([string]($current.model ?? ''))
        return $decision
    } catch {
        $reason = $_.Exception.Message
        if ($reason -notmatch '^[A-Za-z]{3,80}$') { $reason='EvidenceUnreadableOrUnknown' }
        return New-EntityBindingDecision $Run 'Pending' $reason
    }
}
function Complete-EntityBinding($Run, [switch]$PassThru) {
    $decision = Get-EntityBindingDecision $Run
    if ($decision.Status -ne 'Verified') {
        if ($decision.Status -eq 'Pending') { Write-Warning "Native binding pending: $($decision.Reason)" }
        if ($PassThru) { $decision }
        return
    }
    $h = Get-EntityHeader $Run.Charter
    $fields = [ordered]@{ "$($Run.Engine)_session_id"=$decision.SessionId; "$($Run.Engine)_home_profile"=$Run.Profile; last_engine=$Run.Engine; last_profile=$Run.Profile }
    if (($h.engine ?? 'claude') -eq $Run.Engine) { $fields.session_id=$decision.SessionId; $fields.home_profile=$Run.Profile }
    $expected = @{}
    foreach ($key in @("$($Run.Engine)_session_id", "$($Run.Engine)_home_profile", 'session_id', 'home_profile', 'workdir', 'engine')) { $expected[$key]=$h[$key] }
    $verifiedRef = @{ Binding = $null }
    # RUN publication and this final recheck share the existing charter lock.
    # This also prevents a new profile's published RUN slipping between the
    # freshness check and the charter update. No operational metadata is edited.
    Update-EntityHeader $Run.Charter $fields $expected -Precondition {
        $again = Get-EntityBindingDecision $Run
        if ($again.Status -ne 'Verified' -or $again.SessionId -ne $decision.SessionId -or $again.Path -ne $decision.Path) { throw 'Binding evidence changed; binding remains pending.' }
        $verifiedRef.Binding = $again.VerifiedBinding
    }
    $Run.Bound=$true; $Run.SessionId=$decision.SessionId; $Run.Transcript=$decision.Path
    Write-EntityJson $Run.RunFile $Run
    $decision.Status='Bound'
    if ($verifiedRef.Binding) { $decision.VerifiedBinding = $verifiedRef.Binding }
    Write-Host "  bound: $($Run.Engine) $($decision.SessionId) on $($Run.Profile)"
    if ($PassThru) { $decision }
}

function Get-EntityBootstrap($Spec, $Run, [string]$KitRoot) {
    $activeMemory = if ($Run.Engine -eq 'claude') { $Run.ProfileMemory } else { $Spec.Kit }
    $save = Join-Path $PSScriptRoot 'Save-WorkspaceEntity.ps1'
    $legacyNote = if ($Run.LegacyMemoryDifferences.Count) { "First RUN v3 start: previous profile memory differed from the Vault. Its snapshot is at $($Run.StartSnapshot)\profile-memory; review $($Run.LegacyMemoryDifferences -join ', ') and merge any current unsaved facts into working memory, reconciled with the current Vault state." } else { '' }
    return @"
$($Run.Marker)
You are entity $($Spec.Entity) of project $($Spec.Project), running on engine $($Run.Engine) with profile $($Run.Profile).
Before continuing, read: charter $($Spec.Charter); handoff/state $($Spec.Restore); shared memory index $(Join-Path $Spec.Kit 'MEMORY.md') and relevant notes; $(Join-Path $Spec.ProjectDir 'Inbox.md'); project map $(Join-Path $Spec.VaultRoot 'PROJECT-MAP.md'). Also follow AGENTS.md/CLAUDE.md in the working directory. Vault state is more current than older chat context; verify files if anything conflicts. For another domain, read its handoff first and write new knowledge to its Inbox.
Shared memory: $($Spec.Kit). In this session, write memory to $activeMemory. For Claude this is a working copy; Save-Entity merges its changes into the Vault with conflict checks. For Codex this is the Vault directly.
$legacyNote
On save: update the project handoff by replacing sections (done, current task, pending actions/processes, next steps, blockers); update memory and the one-line index; send cross-domain notes to the relevant Inbox; then run:
& '$($save.Replace("'", "''"))' -Entity '$($Spec.Entity)' -Project '$($Spec.Project)' -VaultRoot '$($Spec.VaultRoot.Replace("'", "''"))' -RunFile '$($Run.RunFile.Replace("'", "''"))'
Save-Entity stores a snapshot and binds the verified native ID; the entity itself writes substantive state. Restore context first, then continue the owner's task. The RUN_KIT_LAUNCH marker is internal; do not copy it into memory.
"@
}
