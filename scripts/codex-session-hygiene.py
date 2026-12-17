#!/usr/bin/env python3
"""
Safe, fail-closed Codex session hygiene (Part A) and idle .jsonl -> .jsonl.zst compression (Part B).

G159 R1 hardened guarantees:
- Strict workspace.sqlite schema validation (G159-A01): refuses empty/foreign DBs and malformed HNS rows.
- Full binding protection across ALL engines (G159-A02): protects current (profile, nativeId),
  canonicalBinding's own (arr[2], arr[1]), savedSessionsByEngine.codex, and nativeHistoryProfiles.
- HNS protection enforced BEFORE any classification, including archived_sessions, old_profile_copy,
  and dead leftovers (G159-A03).
- Exact unknownSourceFullyCovered parity with src/backup-local-native.ts (G159-AB01), clamping
  archive/snapshot coverage by cursor.offset and supporting profile_switched chains.
- Single-read tar.zst archival with full member SHA-256 + MANIFEST.json content read-back
  verification and full zstd EOF drain before removal (G159-A04).
- Complete busy propagation across all pairs touched by a conversation, including
  message_streaming_drafts and all unsettled statuses / completionPending (G159-B03).
- Full decodedIdentity proof verification (exact snapshot SHA-256, overlapping segment SHA-256s,
  anchors, trailing newline) against the decompressed .zst stream before publication (G159-B02).
- Respects readableNativeFile view caps (default <= 256 MiB raw, <= 64 MiB compressed) so
  chat-progress never loses native viewing on huge sessions (G159-B04).
- Zero-window race protection (G159-B01): coordinates with running Cohavero manager via
  loopback POST /internal/maintenance/hygiene-lock AND on Windows holds an exclusive
  CreateFileW(dwShareMode=0) handle across final stat verification, publication, and atomic
  SetFileInformationByHandle(FileDispositionInfo) deletion so no concurrent writer can append
  a byte between verification and removal.
"""

import argparse
import ctypes
import datetime
import glob
import hashlib
import io
import json
import os
import re
import socket
import sqlite3
import sys
import tarfile
import time
import urllib.error
import urllib.request
import uuid
from collections import defaultdict
from compression import zstd as pyzstd
from pathlib import Path

UUID_RE = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.I)
FULL_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
SOURCE_MUTATION_UNKNOWN_CODES = {
    "source_truncated",
    "source_truncated_before_cutoff",
    "source_truncated_during_read",
    "source_prefix_or_boundary_mismatch",
    "source_tail_boundary_mismatch",
    "source_changed_during_tail",
    "source_replaced",
    "cursor_not_at_complete_record_boundary",
}
BUSY_CHAT_STATUSES = {"running", "queued", "reconciling"}
UNSETTLED_MSG_STATUSES = {
    "queued",
    "sending",
    "running",
    "accepted",
    "steering",
    "steered",
    "steer_uncertain",
}
DEFAULT_MAX_COMPRESS_RAW_BYTES = 256 * 1024 * 1024
DEFAULT_MAX_COMPRESS_ZST_BYTES = 64 * 1024 * 1024


def norm_path(p: str) -> str:
    return os.path.normcase(os.path.abspath(p))


def same_file_dev(a, b) -> bool:
    sa, sb = str(a if a is not None else ""), str(b if b is not None else "")
    if not sa or not sb:
        return False
    if sa == sb:
        return True
    if sys.platform == "win32" and sa.isdigit() and sb.isdigit():
        ba, bb = int(sa), int(sb)
        max_u32 = 0xFFFFFFFF
        if (ba > max_u32) != (bb > max_u32):
            return (ba & max_u32) == (bb & max_u32)
    return False


def same_physical_identity(a: dict, b: dict) -> bool:
    if not isinstance(a, dict) or not isinstance(b, dict):
        return False
    return (
        same_file_dev(a.get("dev"), b.get("dev"))
        and str(a.get("ino", "")) == str(b.get("ino", ""))
        and str(a.get("birthtimeNs", "")) == str(b.get("birthtimeNs", ""))
    )


def read_first_line_json(fp: str):
    try:
        if fp.endswith(".zst"):
            with open(fp, "rb") as f:
                dec = pyzstd.ZstdDecompressor()
                buf = b""
                while b"\n" not in buf and len(buf) < 131072:
                    chunk = f.read(16384)
                    if not chunk:
                        break
                    buf += dec.decompress(chunk)
                line = buf.split(b"\n", 1)[0].decode("utf-8", "replace").lstrip("\ufeff")
        else:
            with open(fp, "rb") as f:
                line = f.readline(131072).decode("utf-8", "replace").lstrip("\ufeff")
        return json.loads(line)
    except Exception:
        return None


def table_exists(db: sqlite3.Connection, name: str) -> bool:
    row = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()
    return row is not None


class _Win32FileTime(ctypes.Structure):
    _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]


class _Win32ByHandleFileInfo(ctypes.Structure):
    _fields_ = [
        ("dwFileAttributes", ctypes.c_uint32),
        ("ftCreationTime", _Win32FileTime),
        ("ftLastAccessTime", _Win32FileTime),
        ("ftLastWriteTime", _Win32FileTime),
        ("dwVolumeSerialNumber", ctypes.c_uint32),
        ("nFileSizeHigh", ctypes.c_uint32),
        ("nFileSizeLow", ctypes.c_uint32),
        ("nNumberOfLinks", ctypes.c_uint32),
        ("nFileIndexHigh", ctypes.c_uint32),
        ("nFileIndexLow", ctypes.c_uint32),
    ]


class _Win32ExclusiveFileLock:
    """
    On Windows, opens a file with dwShareMode=0 (FILE_SHARE_NONE) and GENERIC_READ|DELETE.
    While held, NO other process can open the file for reading, writing, or appending.
    Exposes handle-bound identity (`GetFileInformationByHandle`) and SHA-256 (`ReadFile`)
    so verification and atomic deletion (`FileDispositionInfo`) operate on the EXACT SAME
    open file object with a zero-nanosecond replacement window (G159-B01 & G159-R2-01).
    """

    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    GENERIC_READ = 0x80000000
    DELETE = 0x00010000
    OPEN_EXISTING = 3
    FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
    FILE_ATTRIBUTE_DIRECTORY = 0x10
    FILE_ATTRIBUTE_REPARSE_POINT = 0x400
    FILE_BEGIN = 0
    FileDispositionInfo = 4
    _EPOCH_DIFF_100NS = 116444736000000000

    def __init__(self, file_path: str):
        self.file_path = file_path
        self.handle = None
        self.posix_fd = None

    def acquire(self) -> bool:
        if sys.platform != "win32":
            try:
                flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                self.posix_fd = os.open(self.file_path, flags)
                return True
            except OSError:
                self.posix_fd = None
                return False
        k32 = ctypes.windll.kernel32
        k32.CreateFileW.argtypes = [
            ctypes.c_wchar_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
        ]
        k32.CreateFileW.restype = ctypes.c_void_p
        extended = self.file_path
        if not extended.startswith("\\\\?\\"):
            extended = "\\\\?\\" + os.path.abspath(extended)
        h = k32.CreateFileW(
            extended,
            self.GENERIC_READ | self.DELETE,
            0,  # FILE_SHARE_NONE: fails immediately if ANY process has file open!
            None,
            self.OPEN_EXISTING,
            self.FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
        if h is None or h == self.INVALID_HANDLE_VALUE:
            return False
        self.handle = h
        return True

    def get_handle_info(self):
        """Returns regular-file identity & size/mtime directly from the locked handle, or None if invalid/symlink."""
        if sys.platform != "win32":
            if self.posix_fd is None:
                return None
            st = os.fstat(self.posix_fd)
            import stat as stat_mod
            if not stat_mod.S_ISREG(st.st_mode):
                return None
            return {
                "dev": st.st_dev,
                "ino": st.st_ino,
                "size": st.st_size,
                "mtime_ns": st.st_mtime_ns,
            }
        if not self.handle:
            return None
        info = _Win32ByHandleFileInfo()
        k32 = ctypes.windll.kernel32
        k32.GetFileInformationByHandle.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        k32.GetFileInformationByHandle.restype = ctypes.c_int
        if not k32.GetFileInformationByHandle(self.handle, ctypes.byref(info)):
            return None
        if info.dwFileAttributes & (self.FILE_ATTRIBUTE_DIRECTORY | self.FILE_ATTRIBUTE_REPARSE_POINT):
            return None
        ft = (info.ftLastWriteTime.dwHighDateTime << 32) | info.ftLastWriteTime.dwLowDateTime
        mtime_ns = (ft - self._EPOCH_DIFF_100NS) * 100
        return {
            "dev": info.dwVolumeSerialNumber,
            "ino": (info.nFileIndexHigh << 32) | info.nFileIndexLow,
            "size": (info.nFileSizeHigh << 32) | info.nFileSizeLow,
            "mtime_ns": mtime_ns,
        }

    def compute_handle_sha256(self):
        """Rewinds and hashes ALL bytes directly from the locked exclusive handle (G159-R2-01)."""
        h = hashlib.sha256()
        total = 0
        if sys.platform != "win32":
            if self.posix_fd is None:
                raise RuntimeError("POSIX fd not acquired")
            os.lseek(self.posix_fd, 0, os.SEEK_SET)
            while True:
                chunk = os.read(self.posix_fd, 1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
                total += len(chunk)
            return total, h.hexdigest()
        if not self.handle:
            raise RuntimeError("Exclusive handle not acquired")
        k32 = ctypes.windll.kernel32
        k32.SetFilePointerEx.argtypes = [ctypes.c_void_p, ctypes.c_int64, ctypes.c_void_p, ctypes.c_uint32]
        k32.SetFilePointerEx.restype = ctypes.c_int
        if not k32.SetFilePointerEx(self.handle, 0, None, self.FILE_BEGIN):
            raise OSError(f"SetFilePointerEx failed for {self.file_path}")
        k32.ReadFile.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(ctypes.c_uint32),
            ctypes.c_void_p,
        ]
        k32.ReadFile.restype = ctypes.c_int
        buf_size = 1024 * 1024
        buf = ctypes.create_string_buffer(buf_size)
        nread = ctypes.c_uint32(0)
        while True:
            ok = k32.ReadFile(self.handle, buf, buf_size, ctypes.byref(nread), None)
            if not ok:
                raise OSError(f"ReadFile failed on exclusive handle for {self.file_path}")
            got = nread.value
            if got == 0:
                break
            h.update(buf.raw[:got])
            total += got
        return total, h.hexdigest()

    def mark_delete_on_close(self) -> None:
        if sys.platform != "win32":
            if self.posix_fd is None:
                raise RuntimeError("POSIX fd not acquired")
            st_fd = os.fstat(self.posix_fd)
            st_path = os.lstat(self.file_path)
            if st_fd.st_dev != st_path.st_dev or st_fd.st_ino != st_path.st_ino:
                raise OSError(f"Path replaced before unlink: {self.file_path}")
            os.unlink(self.file_path)
            return
        if not self.handle:
            raise RuntimeError("Exclusive handle not acquired")

        class _FILE_DISPOSITION_INFO(ctypes.Structure):
            _fields_ = [("DeleteFile", ctypes.c_ubyte)]

        k32 = ctypes.windll.kernel32
        k32.SetFileInformationByHandle.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_uint32,
        ]
        k32.SetFileInformationByHandle.restype = ctypes.c_int
        info = _FILE_DISPOSITION_INFO(1)
        ok = k32.SetFileInformationByHandle(
            self.handle,
            self.FileDispositionInfo,
            ctypes.byref(info),
            ctypes.sizeof(info),
        )
        if not ok:
            err = ctypes.get_last_error()
            raise OSError(f"SetFileInformationByHandle(FileDispositionInfo) failed for {self.file_path} (err={err})")

    def close(self) -> None:
        if sys.platform != "win32":
            if self.posix_fd is not None:
                try:
                    os.close(self.posix_fd)
                except OSError:
                    pass
                self.posix_fd = None
            return
        if self.handle:
            k32 = ctypes.windll.kernel32
            k32.CloseHandle.argtypes = [ctypes.c_void_p]
            k32.CloseHandle.restype = ctypes.c_int
            k32.CloseHandle(self.handle)
            self.handle = None


class _HashingStreamReader:
    """Reads an open file stream once while simultaneously computing its exact SHA-256."""

    def __init__(self, fobj):
        self._f = fobj
        self.hasher = hashlib.sha256()
        self.bytes_read = 0

    def read(self, size: int = -1) -> bytes:
        data = self._f.read(size)
        if data:
            self.hasher.update(data)
            self.bytes_read += len(data)
        return data

    def digest(self) -> str:
        return self.hasher.hexdigest()


class ManagerLockClient:
    """Loopback coordinator for Cohavero manager /internal/maintenance/hygiene-lock (G159-R2-06 & R2-09)."""

    LOCK_SAFETY_MARGIN_MS = 5000.0

    def __init__(self, cfg: dict, manager_url_override: str = "", offline: bool = False):
        self.offline = offline
        self.test_mode = bool(cfg.get("testMode"))
        self.meta_dirs = []
        runtime_dir = cfg.get("runtime") or ""
        if runtime_dir:
            self.meta_dirs.append(runtime_dir)
        db_path = cfg.get("databasePath") or ""
        if db_path:
            db_parent = os.path.dirname(os.path.abspath(db_path))
            inferred_runtime = os.path.abspath(os.path.join(db_parent, "..", "runtime"))
            if inferred_runtime not in self.meta_dirs:
                self.meta_dirs.append(inferred_runtime)
            if db_parent not in self.meta_dirs:
                self.meta_dirs.append(db_parent)

        self.probe_url = manager_url_override.rstrip("/") if manager_url_override else ""
        if not self.probe_url:
            port = cfg.get("managerPort")
            if isinstance(port, int) and port > 0:
                self.probe_url = f"http://127.0.0.1:{port}"
        if not self.probe_url:
            meta_port = self._read_meta_port()
            if meta_port:
                self.probe_url = f"http://127.0.0.1:{meta_port}"
        if not self.probe_url and not self.test_mode:
            # Default Cohavero manager port when omitted in non-test configs
            self.probe_url = "http://127.0.0.1:47831"

        self.base_url = "" if self.offline else self.probe_url
        self.manager_alive = False

    def _iter_meta_paths(self):
        for d in self.meta_dirs:
            yield os.path.join(d, "manager-process.json")

    def _read_meta_port(self):
        for meta_path in self._iter_meta_paths():
            if not os.path.exists(meta_path):
                continue
            try:
                meta = json.loads(Path(meta_path).read_text(encoding="utf-8-sig"))
                port = int(meta.get("port") or meta.get("managerPort") or 0)
                if port > 0:
                    return port
            except Exception:
                continue
        return None

    def _http_json(self, method: str, path_suffix: str, payload=None, timeout: float = 10.0, url_base: str = ""):
        base = url_base or self.base_url
        url = base + path_suffix
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(
            url,
            data=data,
            method=method,
            headers={"Content-Type": "application/json"} if data is not None else {},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", "replace")
                return resp.status, json.loads(body) if body else {}
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace")
            try:
                parsed = json.loads(body) if body else {}
            except Exception:
                parsed = {"error": body}
            return e.code, parsed

    def _pid_is_alive(self, pid: int) -> bool:
        if pid <= 0:
            return False
        if sys.platform == "win32":
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            k32 = ctypes.windll.kernel32
            h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not h:
                return False
            try:
                code = ctypes.c_uint32(0)
                if k32.GetExitCodeProcess(h, ctypes.byref(code)):
                    return code.value == STILL_ACTIVE
                return False
            finally:
                k32.CloseHandle(h)
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    def _manager_pid_alive_from_meta(self) -> bool:
        for meta_path in self._iter_meta_paths():
            if not os.path.exists(meta_path):
                continue
            try:
                meta = json.loads(Path(meta_path).read_text(encoding="utf-8-sig"))
                pid = int(meta.get("pid") or 0)
                if self._pid_is_alive(pid):
                    return True
            except Exception:
                continue
        return False

    def _probe_health(self, url_base: str, timeout: float = 2.0):
        if not url_base:
            return None
        try:
            status, body = self._http_json("GET", "/api/health", timeout=timeout, url_base=url_base)
            return status, body
        except Exception:
            return None

    def _detect_live_manager_reason(self):
        """Checks BOTH manager-process.json PID and loopback health port, even in --offline mode (G159-R2-09)."""
        if self._manager_pid_alive_from_meta():
            return "live manager PID found in manager-process.json"
        probe_target = self.probe_url
        if not probe_target:
            meta_port = self._read_meta_port()
            if meta_port:
                probe_target = f"http://127.0.0.1:{meta_port}"
        if probe_target:
            res = self._probe_health(probe_target, timeout=2.0)
            if res is not None and 200 <= res[0] < 600:
                return f"live manager responded HTTP {res[0]} on {probe_target}"
        return None

    def detect(self, require_lock: bool) -> None:
        if self.offline:
            if require_lock:
                raise RuntimeError("Manager lock required, but --offline was passed")
            # G159-R2-09: NEVER allow --offline --apply while a live manager PID or loopback port is active!
            live_reason = self._detect_live_manager_reason()
            if live_reason:
                raise RuntimeError(
                    f"Refusing --offline --apply while Cohavero manager is active ({live_reason})"
                )
            self.manager_alive = False
            return

        if self.probe_url:
            res = self._probe_health(self.probe_url, timeout=3.0)
            if res is not None and res[0] == 200 and res[1].get("ok"):
                self.base_url = self.probe_url
                self.manager_alive = True
                return
            if res is not None and 200 <= res[0] < 600:
                raise RuntimeError(
                    f"Cohavero manager responded HTTP {res[0]} on {self.probe_url}/api/health without ok=true; refusing uncoordinated modification"
                )

        if require_lock or self._manager_pid_alive_from_meta():
            raise RuntimeError(
                f"Cohavero manager appears active or --require-manager-lock was set, but {self.probe_url or 'loopback port'}/api/health is unreachable; refusing uncoordinated modification"
            )
        self.manager_alive = False

    def assert_still_offline(self) -> None:
        """Re-checks before every autonomous mutation that no manager started mid-run (G159-R2-09)."""
        if self.manager_alive:
            return
        live_reason = self._detect_live_manager_reason()
        if live_reason:
            raise RuntimeError(
                f"Cohavero manager became active during autonomous maintenance ({live_reason}); aborting further mutations"
            )

    def has_ttl_headroom(self, expires_at_ms, margin_ms: float = None) -> bool:
        if not self.manager_alive:
            return True
        if not isinstance(expires_at_ms, (int, float)):
            return False
        margin = self.LOCK_SAFETY_MARGIN_MS if margin_ms is None else margin_ms
        return (time.time() * 1000.0) < (float(expires_at_ms) - margin)

    def verify_lock(self, token: str, expires_at_ms=None) -> bool:
        """Confirms active manager lock ownership + TTL headroom (G159-R2-06), or offline safety."""
        if not self.manager_alive:
            self.assert_still_offline()
            return True
        if not self.has_ttl_headroom(expires_at_ms):
            return False
        try:
            status, body = self._http_json(
                "POST",
                "/internal/maintenance/hygiene-lock",
                {"action": "verify", "token": token},
                timeout=10.0,
            )
            if status != 200 or not body.get("held"):
                return False
            rem = body.get("remainingMs")
            if isinstance(rem, (int, float)) and rem < self.LOCK_SAFETY_MARGIN_MS:
                return False
            return True
        except Exception:
            return False

    def acquire_compress(self, token: str, profile: str, session_id: str, ttl_seconds: int = 120):
        if not self.manager_alive:
            self.assert_still_offline()
            return True, {"offline": True}
        status, body = self._http_json(
            "POST",
            "/internal/maintenance/hygiene-lock",
            {
                "action": "acquire",
                "mode": "compress",
                "token": token,
                "profile": profile,
                "sessionId": session_id,
                "ttlSeconds": ttl_seconds,
            },
            timeout=30.0,
        )
        return status == 200 and bool(body.get("ok")), body

    def acquire_archive_prune(self, token: str, candidates: list, ttl_seconds: int = 90):
        if not self.manager_alive:
            self.assert_still_offline()
            return True, {"offline": True, "approvedPaths": [c["filePath"] for c in candidates], "rejectedPaths": []}
        status, body = self._http_json(
            "POST",
            "/internal/maintenance/hygiene-lock",
            {
                "action": "acquire",
                "mode": "archive_prune",
                "token": token,
                "candidates": candidates,
                "ttlSeconds": ttl_seconds,
            },
            timeout=30.0,
        )
        return status == 200 and bool(body.get("ok")), body

    def retire_sealed_hns(
        self,
        token: str,
        profile: str,
        session_id: str,
        archive_file: str,
        sha256: str,
        logical_bytes: int,
    ):
        if not self.manager_alive:
            return False, {"error": "retire_sealed_hns requires a live manager"}
        status, body = self._http_json(
            "POST",
            "/internal/maintenance/hygiene-lock",
            {
                "action": "retire_sealed_hns",
                "token": token,
                "profile": profile,
                "sessionId": session_id,
                "archiveFile": archive_file,
                "sha256": sha256,
                "bytes": logical_bytes,
            },
            timeout=30.0,
        )
        return status == 200 and bool(body.get("ok")), body

    def release(self, token: str) -> None:
        if not self.manager_alive:
            return
        try:
            self._http_json(
                "POST",
                "/internal/maintenance/hygiene-lock",
                {"action": "release", "token": token},
                timeout=10.0,
            )
        except Exception:
            pass


def parse_verified_append_artifact(row, append_prefix: str, source_id: str, physical: dict, allowed_coverages: set):
    ns, kind, meta_str = row
    if kind != "native_original" or not isinstance(ns, str) or not ns.startswith(append_prefix):
        return None
    try:
        meta = json.loads(meta_str)
    except Exception:
        return None
    outer_cov = meta.get("coverage")
    a = meta.get("nativeAppend")
    if not isinstance(a, dict) or a.get("bindingId") != source_id:
        return None
    inner_cov = a.get("coverage")
    if outer_cov is None and inner_cov is None:
        return None
    if outer_cov is not None and (not isinstance(outer_cov, str) or outer_cov not in allowed_coverages):
        return None
    if inner_cov is not None and (not isinstance(inner_cov, str) or inner_cov not in allowed_coverages):
        return None
    if outer_cov is not None and inner_cov is not None and outer_cov != inner_cov:
        return None
    if not same_physical_identity(a.get("sourceIdentity"), physical):
        return None
    start_off = a.get("sourceStartOffset")
    end_off = a.get("sourceEndOffset")
    if not isinstance(start_off, int) or not isinstance(end_off, int) or start_off < 0 or end_off <= start_off:
        return None
    seg_bytes = end_off - start_off
    sha = a.get("sha256")
    if a.get("bytes") != seg_bytes or not isinstance(sha, str) or not HEX64_RE.match(sha):
        return None
    storage = a.get("storage")
    if isinstance(storage, dict):
        if storage.get("logicalBytes") != seg_bytes or storage.get("logicalSha256") != sha:
            return None
    return {"offset": start_off, "end": end_off, "bytes": seg_bytes, "sha256": sha}


def hns_requirement_anchors(r: dict) -> list:
    cur = r.get("cursor") or {}
    raw_anchors = [cur.get("header"), cur.get("boundary")]
    for rng in r.get("ranges") or []:
        if isinstance(rng, dict) and rng.get("boundary"):
            raw_anchors.append(rng["boundary"])
    anchors = []
    for a in raw_anchors:
        if not a:
            continue
        if (
            not isinstance(a, dict)
            or not isinstance(a.get("offset"), int)
            or a["offset"] < 0
            or not isinstance(a.get("bytes"), int)
            or a["bytes"] < 1
            or a["bytes"] > 4096
            or not isinstance(a.get("sha256"), str)
            or not HEX64_RE.match(a["sha256"])
        ):
            raise RuntimeError(f"Malformed HNS anchor in source {r.get('id')}")
        anchors.append({"offset": a["offset"], "bytes": a["bytes"], "sha256": a["sha256"]})
    return anchors


def hns_requirement_min_bytes(r: dict, anchors: list) -> int:
    offsets = []
    cur = r.get("cursor") or {}
    if isinstance(cur.get("offset"), int):
        offsets.append(cur["offset"])
    for rng in r.get("ranges") or []:
        if isinstance(rng, dict) and isinstance(rng.get("end"), int):
            offsets.append(rng["end"])
    obs = r.get("observation") or {}
    for k in ("bytes", "maxBytes"):
        if isinstance(obs.get(k), int):
            offsets.append(obs[k])
    boot = r.get("bootstrap") or {}
    if isinstance(boot.get("cutoff"), int):
        offsets.append(boot["cutoff"])
    for a in anchors:
        offsets.append(a["offset"] + a["bytes"])
    if not offsets or any(x < 0 for x in offsets):
        raise RuntimeError(f"Invalid HNS byte bound in source {r.get('id')}")
    return max(offsets)


def unknown_source_fully_covered(
    db: sqlite3.Connection,
    r: dict,
    file_path: str,
    physical: dict,
    required_bytes: int,
    by_id: dict,
) -> bool:
    """Exact mirror of src/backup-local-native.ts unknownSourceFullyCovered (G159-AB01)."""
    cur_off_raw = (r.get("cursor") or {}).get("offset")
    cursor_offset = cur_off_raw if isinstance(cur_off_raw, int) and cur_off_raw >= 0 else 0
    intervals = []
    gen = r.get("generation") or r.get("seedHash")
    has_archives = table_exists(db, "history_native_archives")
    has_artifacts = table_exists(db, "history_artifacts")

    if r.get("id") and gen and has_archives:
        arow = db.execute(
            "SELECT confirmed_bytes FROM history_native_archives WHERE source_id=? AND generation=?",
            (r["id"], gen),
        ).fetchone()
        if arow and isinstance(arow[0], int) and arow[0] >= 0:
            intervals.append((0, min(cursor_offset, arow[0])))

    if has_artifacts and r.get("snapshotArtifact"):
        sa = r["snapshotArtifact"]
        srow = db.execute(
            "SELECT kind, metadata_json FROM history_artifacts WHERE namespace=? AND id=?",
            (sa.get("namespace"), sa.get("id")),
        ).fetchone()
        if srow and srow[0] == "native_original":
            try:
                meta = json.loads(srow[1])
                s = meta.get("nativeSnapshot") or {}
                if (
                    s.get("engine") == (r.get("identity") or {}).get("engine")
                    and s.get("profile") == (r.get("identity") or {}).get("profile")
                    and s.get("sessionId") == (r.get("identity") or {}).get("sessionId")
                    and isinstance(s.get("sourcePath"), str)
                    and norm_path(s["sourcePath"]) == norm_path(file_path)
                    and isinstance(s.get("sourceBytes"), int)
                    and s["sourceBytes"] >= 0
                ):
                    intervals.append((0, min(cursor_offset, s["sourceBytes"])))
            except Exception:
                pass

    if has_artifacts and isinstance(r.get("id"), str) and r["id"]:
        prefix = f"native:append-bytes:{r['id']}:"
        rows = db.execute(
            "SELECT namespace, kind, metadata_json FROM history_artifacts WHERE namespace>=? AND namespace<?",
            (prefix, prefix + "\uffff"),
        ).fetchall()
        for row in rows:
            parsed = parse_verified_append_artifact(row, prefix, r["id"], physical, {"observed_append", "retained_range"})
            if parsed:
                intervals.append((parsed["offset"], parsed["end"]))

    # Mirror profile_switched predecessor inheritance chain from backup-local-native.ts:115-135
    if (
        has_archives
        and has_artifacts
        and r.get("supersededBy")
        and (r.get("unknown") or {}).get("code") == "profile_switched"
    ):
        cur_node = r
        seen = {str(r.get("id") or "")}
        while cur_node.get("supersededBy") and str(cur_node["supersededBy"]) not in seen:
            nxt = by_id.get(str(cur_node["supersededBy"]))
            if not nxt or not nxt.get("snapshotArtifact"):
                break
            seen.add(str(nxt.get("id") or ""))
            sa = nxt["snapshotArtifact"]
            srow = db.execute(
                "SELECT kind, metadata_json FROM history_artifacts WHERE namespace=? AND id=?",
                (sa.get("namespace"), sa.get("id")),
            ).fetchone()
            snap = None
            if srow and srow[0] == "native_original":
                try:
                    snap = json.loads(srow[1]).get("nativeSnapshot")
                except Exception:
                    snap = None
            if not isinstance(snap, dict) or snap.get("inheritedFromSourceId") != cur_node.get("id"):
                break
            nxt_gen = nxt.get("generation") or nxt.get("seedHash")
            if nxt.get("id") and nxt_gen:
                narow = db.execute(
                    "SELECT confirmed_bytes FROM history_native_archives WHERE source_id=? AND generation=?",
                    (nxt["id"], nxt_gen),
                ).fetchone()
                if narow and isinstance(narow[0], int) and narow[0] >= 0:
                    intervals.append((0, min(cursor_offset, narow[0])))
            if (nxt.get("unknown") or {}).get("code") != "profile_switched":
                break
            cur_node = nxt

    if not intervals:
        return False
    intervals.sort()
    covered = 0
    for start, end in intervals:
        if start > covered:
            break
        if end > covered:
            covered = end
    return covered >= required_bytes


def build_hns_zst_proof(
    db: sqlite3.Connection,
    r: dict,
    file_path: str,
    physical: dict,
    min_bytes: int,
    anchors: list,
    disk_file_size: int,
):
    """
    Exact mirror of src/backup-local-native.ts snapshotIdentity / snapshotSegments + decodedIdentity.
    Returns a full proof descriptor dict (with expected SHA-256s + anchors) or None if unprovable (G159-B02).
    """
    sa = r.get("snapshotArtifact")
    if not sa or not table_exists(db, "history_artifacts"):
        return None
    srow = db.execute(
        "SELECT kind, metadata_json FROM history_artifacts WHERE namespace=? AND id=?",
        (sa.get("namespace"), sa.get("id")),
    ).fetchone()
    if not srow or srow[0] != "native_original":
        return None
    try:
        meta = json.loads(srow[1])
    except Exception:
        return None
    s = meta.get("nativeSnapshot") or {}
    storage = s.get("storage")
    ident = r.get("identity") or {}
    cov = meta.get("coverage")
    if cov not in ("exact_copied_file", "confirmed_archive_prefix"):
        return None
    if (
        s.get("engine") != ident.get("engine")
        or s.get("profile") != ident.get("profile")
        or s.get("sessionId") != ident.get("sessionId")
        or not isinstance(s.get("sourcePath"), str)
        or norm_path(s["sourcePath"]) != norm_path(file_path)
        or not isinstance(s.get("sourceBytes"), int)
        or s["sourceBytes"] <= 0
        or not isinstance(s.get("sha256"), str)
        or not HEX64_RE.match(s["sha256"])
    ):
        return None
    if isinstance(storage, dict):
        if storage.get("logicalBytes") != s["sourceBytes"] or storage.get("logicalSha256") != s["sha256"]:
            return None

    if cov == "exact_copied_file" and s["sourceBytes"] >= min_bytes:
        if disk_file_size != s["sourceBytes"]:
            return None
        return {
            "kind": "exact",
            "expectedBytes": s["sourceBytes"],
            "expectedSha256": s["sha256"],
            "anchors": anchors,
        }

    chain = [{"offset": 0, "bytes": s["sourceBytes"], "sha256": s["sha256"]}]
    covered = s["sourceBytes"]
    if covered < min_bytes and isinstance(r.get("id"), str) and r["id"]:
        prefix = f"native:append-bytes:{r['id']}:"
        rows = db.execute(
            "SELECT namespace, kind, metadata_json FROM history_artifacts WHERE namespace>=? AND namespace<?",
            (prefix, prefix + "\uffff"),
        ).fetchall()
        cands = []
        for row in rows:
            parsed = parse_verified_append_artifact(row, prefix, r["id"], physical, {"observed_append"})
            if parsed:
                cands.append(parsed)
        cands.sort(key=lambda x: (x["offset"], -x["end"]))
        idx = 0
        while covered < min_bytes:
            best = None
            while idx < len(cands) and cands[idx]["offset"] <= covered:
                cand = cands[idx]
                idx += 1
                if cand["end"] > covered and (best is None or cand["end"] > best["end"]):
                    best = cand
            if best is None:
                break
            chain.append({"offset": best["offset"], "bytes": best["bytes"], "sha256": best["sha256"]})
            covered = best["end"]

    if covered < min_bytes or disk_file_size < covered:
        return None
    if disk_file_size > covered:
        try:
            with open(file_path, "rb") as f:
                f.seek(-1, os.SEEK_END)
                if f.read(1) != b"\n":
                    return None
        except OSError:
            return None

    return {
        "kind": "segments",
        "coveredBytes": covered,
        "segments": chain,
        "anchors": anchors,
    }


CHARTER_FM_RE = re.compile(r"^\ufeff?---\s*\r?\n([\s\S]*?)\r?\n---")
CHARTER_KV_RE = re.compile(r"^([a-z_]+):\s*(.*?)\s*$", re.I)


def load_vault_charter_protected_pairs(projects_root: str | None) -> set[tuple[str, str]]:
    """
    G162: Protect Codex sessions still referenced by non-archived Vault entity charters
    (<projects_root>/<Project>/Entities/*.md), even if no web conversation currently exists
    in workspace.sqlite (e.g. an entity whose charter binds codex_session_id + codex_home_profile).
    """
    protected: set[tuple[str, str]] = set()
    if not isinstance(projects_root, str) or not projects_root.strip():
        return protected
    root = projects_root.strip()
    if not os.path.isdir(root) or os.path.islink(root):
        return protected
    try:
        proj_entries = list(os.scandir(root))
    except OSError:
        return protected
    for proj in proj_entries:
        if proj.name.startswith("_") or proj.is_symlink() or not proj.is_dir(follow_symlinks=False):
            continue
        ent_dir = os.path.join(proj.path, "Entities")
        if not os.path.isdir(ent_dir) or os.path.islink(ent_dir):
            continue
        try:
            ent_entries = list(os.scandir(ent_dir))
        except OSError:
            continue
        for ent in ent_entries:
            if not ent.name.endswith(".md") or ent.is_symlink() or not ent.is_file(follow_symlinks=False):
                continue
            try:
                with open(ent.path, "r", encoding="utf-8") as fh:
                    text = fh.read(65536)
            except OSError:
                continue
            m_fm = CHARTER_FM_RE.match(text)
            if not m_fm:
                continue
            h: dict[str, str] = {}
            for line in re.split(r"\r?\n", m_fm.group(1)):
                m_kv = CHARTER_KV_RE.match(line)
                if m_kv:
                    val = m_kv.group(2)
                    if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                        val = val[1:-1]
                    h[m_kv.group(1)] = val
            if not h.get("entity") or not h.get("workdir"):
                continue
            if (h.get("archived") or h.get("status") or "").strip().lower() in ("true", "archived"):
                continue
            legacy = (h.get("engine") or "claude").strip().lower() == "codex"
            sid = (h.get("codex_session_id") or (h.get("session_id") if legacy else "") or "").strip().lower()
            prof = (h.get("codex_home_profile") or (h.get("home_profile") if legacy else "") or ".codex").strip()
            if sid and FULL_UUID_RE.match(sid) and prof:
                protected.add((prof, sid))
    return protected


def load_db_state(db_path: str, projects_root: str | None = None):
    if not os.path.isfile(db_path):
        raise RuntimeError(f"workspace.sqlite not found: {db_path}")
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True, timeout=30.0)
    try:
        qc = db.execute("PRAGMA quick_check").fetchone()[0]
        if qc != "ok":
            raise RuntimeError(f"PRAGMA quick_check failed: {qc}")

        # G159-A01: Fail closed on foreign/empty SQLite database lacking core Cohavero schema!
        if not table_exists(db, "conversations"):
            raise RuntimeError("Invalid workspace.sqlite schema: missing required table 'conversations'")
        if not (table_exists(db, "events") or table_exists(db, "message_journal")):
            raise RuntimeError("Invalid workspace.sqlite schema: missing required 'events'/'message_journal' tables")

        active_prof_nids = set()     # (profile, sid) bound to ANY chat (current, canonicalBinding, savedSessionsByEngine.codex)
        compress_eligible_pairs = set()  # (profile, sid) eligible for Part B idle compression
        busy_prof_nids = set()       # (profile, sid) touched by ANY busy/unsettled chat
        active_nids = set()
        conv_pairs = defaultdict(set)  # cid -> set of (profile, sid)

        for cid, dstr in db.execute("SELECT id, data FROM conversations").fetchall():
            try:
                c = json.loads(dstr)
            except Exception as e:
                raise RuntimeError(f"Corrupt conversation row {cid}: {e}") from e
            if not isinstance(c, dict):
                raise RuntimeError(f"Invalid conversation JSON object for {cid}")

            eng = c.get("engine")
            prof = c.get("profile") or ""
            nid = (c.get("nativeId") or "").lower()

            # G159-A02: Collect ALL Codex bindings across ALL engines (current, canonicalBinding, savedSessionsByEngine.codex, nativeHistoryProfiles)!
            if eng == "codex" and nid and FULL_UUID_RE.match(nid):
                active_nids.add(nid)
                if prof:
                    pair = (prof, nid)
                    active_prof_nids.add(pair)
                    compress_eligible_pairs.add(pair)
                    conv_pairs[cid].add(pair)
                for hp in c.get("nativeHistoryProfiles") or []:
                    if isinstance(hp, str) and hp.startswith(".codex"):
                        pair = (hp, nid)
                        active_prof_nids.add(pair)
                        conv_pairs[cid].add(pair)

            # Independently parse canonicalBinding even when nativeId is empty or differs from arr[1]!
            cb = c.get("canonicalBinding")
            if isinstance(cb, str) and cb.strip():
                try:
                    arr = json.loads(cb)
                except Exception:
                    arr = None
                if (
                    isinstance(arr, list)
                    and len(arr) >= 3
                    and isinstance(arr[1], str)
                    and FULL_UUID_RE.match(arr[1])
                    and isinstance(arr[2], str)
                    and arr[2].startswith(".codex")
                ):
                    cb_pair = (arr[2], arr[1].lower())
                    active_prof_nids.add(cb_pair)
                    active_nids.add(arr[1].lower())
                    conv_pairs[cid].add(cb_pair)
                    if eng == "codex":
                        compress_eligible_pairs.add(cb_pair)

            # Independently protect savedSessionsByEngine.codex AND its historical profiles (G159-R2-13)
            saved_map = c.get("savedSessionsByEngine")
            if isinstance(saved_map, dict):
                saved_codex = saved_map.get("codex")
                if isinstance(saved_codex, dict):
                    s_prof = saved_codex.get("profile")
                    s_nid = saved_codex.get("nativeId")
                    if isinstance(s_nid, str) and FULL_UUID_RE.match(s_nid):
                        s_nid_low = s_nid.lower()
                        codex_hist_profiles = set()
                        if isinstance(s_prof, str) and s_prof.startswith(".codex"):
                            codex_hist_profiles.add(s_prof)
                        for hp in saved_codex.get("historyProfiles") or []:
                            if isinstance(hp, str) and hp.startswith(".codex"):
                                codex_hist_profiles.add(hp)
                        # Backward compatibility for chats switched before historyProfiles persistence
                        for hp in c.get("nativeHistoryProfiles") or []:
                            if isinstance(hp, str) and hp.startswith(".codex"):
                                codex_hist_profiles.add(hp)
                        for hp in codex_hist_profiles:
                            s_pair = (hp, s_nid_low)
                            active_prof_nids.add(s_pair)
                            active_nids.add(s_nid_low)
                            conv_pairs[cid].add(s_pair)

            # Check chat-level busy state and propagate to ALL pairs of this conversation (G159-B03)
            st = c.get("status")
            ce = c.get("currentExecution") or {}
            aa = c.get("activeAudit") or {}
            if (
                st in BUSY_CHAT_STATUSES
                or ce.get("phase") == "running"
                or aa.get("status") in ("running", "stopping")
            ):
                for p in conv_pairs[cid]:
                    busy_prof_nids.add(p)

        # G159-B03: Check ALL unsettled message_journal + message_streaming_drafts rows matching Store semantics!
        if table_exists(db, "message_journal"):
            has_drafts = table_exists(db, "message_streaming_drafts")
            if has_drafts:
                sql = (
                    "SELECT m.conversation_id, coalesce(d.data_json, m.data) "
                    "FROM message_journal m LEFT JOIN message_streaming_drafts d ON d.id = m.id"
                )
            else:
                sql = "SELECT conversation_id, data FROM message_journal"
            for cid, dstr in db.execute(sql).fetchall():
                if cid not in conv_pairs:
                    continue
                try:
                    m = json.loads(dstr)
                except Exception:
                    # Fail-closed: treat unreadable message metadata as busy
                    for p in conv_pairs[cid]:
                        busy_prof_nids.add(p)
                    continue
                m_status = str(m.get("status") or "")
                if m_status in UNSETTLED_MSG_STATUSES or bool(m.get("completionPending")):
                    for p in conv_pairs[cid]:
                        busy_prof_nids.add(p)

        # Also check audit_runs table directly (Store's activeAudit may be hydrated dynamically)
        if table_exists(db, "audit_runs"):
            for (cid,) in db.execute(
                "SELECT DISTINCT conversation_id FROM audit_runs WHERE status IN ('running','stopping')"
            ).fetchall():
                for p in conv_pairs.get(cid, ()):
                    busy_prof_nids.add(p)

        # G159-A01, A03, AB01, B02, R2-15 & G160: Load ALL harness_native_sources fail-closed!
        hns_protected_pairs = set()
        hns_protected_paths = set()
        hns_sealed_retirable_pairs = set()
        hns_sealed_retirable_paths = set()
        zst_proofs_by_key = defaultdict(list)   # (prof, sid, norm_raw_file) -> list of proof dicts (or None if failed)
        zst_proofs_by_path = defaultdict(list)  # norm_raw_file -> list of proof dicts (or None if failed)

        def _validate_safe_relative_path(base_dir: str, rel_path: str) -> str:
            if not isinstance(base_dir, str) or not os.path.isabs(base_dir):
                raise RuntimeError(f"Invalid approvedRoot base directory: {base_dir!r}")
            if not isinstance(rel_path, str) or not rel_path.strip():
                raise RuntimeError(f"Empty relativePath in harness_native_sources")
            if os.path.isabs(rel_path) or re.match(r"^[a-zA-Z]:", rel_path) or rel_path.startswith("\\\\"):
                raise RuntimeError(f"Absolute or drive-qualified relativePath rejected: {rel_path!r}")
            parts = re.split(r"[\\/]+", rel_path)
            if any(part == ".." for part in parts):
                raise RuntimeError(f"Path traversal component '..' in relativePath rejected: {rel_path!r}")
            abs_base = os.path.abspath(base_dir)
            abs_target = os.path.abspath(os.path.join(abs_base, rel_path))
            try:
                common = os.path.commonpath([abs_base, abs_target])
            except ValueError as e:
                raise RuntimeError(f"relativePath escapes approvedRoot: {rel_path!r}") from e
            if norm_path(common) != norm_path(abs_base) or norm_path(abs_target) == norm_path(abs_base):
                raise RuntimeError(f"relativePath escapes approvedRoot: {rel_path!r}")
            return abs_target

        if table_exists(db, "harness_native_sources"):
            if not table_exists(db, "harness_store_meta"):
                raise RuntimeError("harness_native_sources exists but harness_store_meta is missing")
            roots_row = db.execute(
                "SELECT value FROM harness_store_meta WHERE key='native_source_roots'"
            ).fetchone()
            if not roots_row:
                raise RuntimeError("harness_native_sources exists but native_source_roots metadata is missing")
            roots = json.loads(roots_row[0])
            if not isinstance(roots, dict) or roots.get("version") != 1 or not isinstance(roots.get("approvedRoots"), dict):
                raise RuntimeError("Invalid native_source_roots metadata")
            approved = roots["approvedRoots"]

            local_host = socket.gethostname().lower()
            # G159-R2-15: Read index columns alongside data and validate consistency BEFORE filtering!
            raw_rows = db.execute(
                "SELECT id, engine, profile, session_id, data FROM harness_native_sources"
            ).fetchall()
            parsed_rows = []
            for col_id, col_engine, col_profile, col_sid, dstr in raw_rows:
                try:
                    r = json.loads(dstr)
                except Exception as e:
                    raise RuntimeError(f"Unreadable harness_native_sources JSON row {col_id}: {e}") from e
                if not isinstance(r, dict):
                    raise RuntimeError(f"Invalid harness_native_sources row {col_id} (not an object)")
                ident = r.get("identity")
                if not isinstance(ident, dict):
                    raise RuntimeError(f"Missing identity object in harness_native_sources row {col_id}")
                if (
                    ident.get("engine") != col_engine
                    or ident.get("profile") != col_profile
                    or ident.get("sessionId") != col_sid
                    or not col_engine
                    or not col_profile
                    or not col_sid
                ):
                    raise RuntimeError(
                        f"harness_native_sources column/identity mismatch for row {col_id}"
                    )
                if r.get("id") and r.get("id") != col_id:
                    raise RuntimeError(f"harness_native_sources id mismatch for row {col_id}")
                parsed_rows.append(r)

            by_id = {str(r.get("id") or ""): r for r in parsed_rows}
            has_hna = table_exists(db, "history_native_archives") and table_exists(db, "history_native_archive_appends")
            pair_non_covered_rows = defaultdict(list)  # (prof, sid) -> list of (r, fpath, min_bytes, disk_sz)

            for r in parsed_rows:
                host_id = r.get("hostId")
                if host_id and str(host_id).lower() != local_host:
                    continue
                ident = r["identity"]
                if ident.get("engine") != "codex":
                    continue
                prof = str(ident["profile"])
                sid = str(ident["sessionId"]).lower()

                base = approved.get(r.get("rootId"))
                rel = r.get("relativePath")
                fpath = _validate_safe_relative_path(base, rel)
                physical = r.get("fileIdentity")
                if not isinstance(physical, dict) or not all(isinstance(physical.get(k), str) and physical.get(k) for k in ("dev", "ino", "birthtimeNs")):
                    raise RuntimeError(f"Missing fileIdentity in harness_native_sources row {r.get('id')}")

                anchors = hns_requirement_anchors(r)
                min_bytes = hns_requirement_min_bytes(r, anchors)

                # Exact backup-local-native.ts:169 check (G159-AB01)
                if r.get("status") == "unknown" and unknown_source_fully_covered(db, r, fpath, physical, min_bytes, by_id):
                    continue

                # Every non-covered HNS row is strictly protected from Part A deletion/archival (G159-A03)!
                hns_protected_pairs.add((prof, sid))
                hns_protected_paths.add(norm_path(fpath))
                if fpath.endswith(".jsonl"):
                    hns_protected_paths.add(norm_path(fpath + ".zst"))

                # Build full cryptographic backup proof for Part B compression (G159-B02)
                key = (prof, sid, norm_path(fpath))
                try:
                    disk_sz = os.lstat(fpath).st_size if os.path.exists(fpath) and not os.path.islink(fpath) else -1
                except OSError:
                    disk_sz = -1
                pair_non_covered_rows[(prof, sid)].append((r, fpath, min_bytes, disk_sz))
                proof = build_hns_zst_proof(db, r, fpath, physical, min_bytes, anchors, disk_sz) if disk_sz >= 0 else None
                zst_proofs_by_key[key].append(proof)
                zst_proofs_by_path[norm_path(fpath)].append(proof)

            # G160: Identify unbound Codex HNS pairs whose EVERY non-covered local generation is already
            # durably sealed (sealed=1, valid SHA-256, zero pending appends, physical archive present) and
            # covers the entire on-disk .jsonl. Only eligible for live-manager coordinated retirement!
            if has_hna:
                for (prof, sid), row_entries in pair_non_covered_rows.items():
                    if (prof, sid) in active_prof_nids or (prof, sid) in busy_prof_nids:
                        continue
                    all_ok = True
                    pair_paths = set()
                    for r, fpath, min_bytes, disk_sz in row_entries:
                        if r.get("status") == "unknown" or r.get("unknown") is not None:
                            all_ok = False
                            break
                        cursor_off = (r.get("cursor") or {}).get("offset")
                        if not isinstance(cursor_off, int) or cursor_off <= 0:
                            all_ok = False
                            break
                        boot = r.get("bootstrap")
                        if isinstance(boot, dict) and boot.get("phase") != "complete":
                            cutoff = boot.get("cutoff")
                            if not isinstance(cutoff, int) or cursor_off < cutoff:
                                all_ok = False
                                break
                        gen = r.get("generation") or r.get("seedHash")
                        if not gen or not r.get("id"):
                            all_ok = False
                            break
                        arow = db.execute(
                            "SELECT archive_id, file, confirmed_bytes, sealed, sha256 FROM history_native_archives WHERE source_id=? AND generation=?",
                            (r["id"], gen),
                        ).fetchone()
                        if not arow:
                            all_ok = False
                            break
                        aid, afile, conf_bytes, sealed_flag, asha = arow
                        if (
                            sealed_flag != 1
                            or not isinstance(asha, str)
                            or not HEX64_RE.match(asha)
                            or not isinstance(conf_bytes, int)
                            or conf_bytes <= 0
                            or conf_bytes < min_bytes
                            or conf_bytes < cursor_off
                        ):
                            all_ok = False
                            break
                        if not fpath.endswith(".jsonl") or disk_sz <= 0 or disk_sz > conf_bytes:
                            all_ok = False
                            break
                        pend = db.execute(
                            "SELECT 1 FROM history_native_archive_appends WHERE archive_id=? AND state<>'committed' LIMIT 1",
                            (aid,),
                        ).fetchone()
                        if pend:
                            all_ok = False
                            break
                        if not isinstance(afile, str) or not os.path.isfile(afile) or os.path.islink(afile):
                            all_ok = False
                            break
                        pair_paths.add(norm_path(fpath))
                    if all_ok and pair_paths:
                        hns_sealed_retirable_pairs.add((prof, sid))
                        hns_sealed_retirable_paths.update(pair_paths)

        charter_protected_pairs = load_vault_charter_protected_pairs(projects_root)
        for c_prof, c_sid in charter_protected_pairs:
            active_prof_nids.add((c_prof, c_sid))
            active_nids.add(c_sid)

        return {
            "quick_check": qc,
            "active_prof_nids": active_prof_nids,
            "charter_protected_pairs": charter_protected_pairs,
            "compress_eligible_pairs": compress_eligible_pairs,
            "busy_prof_nids": busy_prof_nids,
            "active_nids": active_nids,
            "hns_protected_pairs": hns_protected_pairs,
            "hns_protected_paths": hns_protected_paths,
            "hns_sealed_retirable_pairs": hns_sealed_retirable_pairs,
            "hns_sealed_retirable_paths": hns_sealed_retirable_paths,
            "zst_proofs_by_key": zst_proofs_by_key,
            "zst_proofs_by_path": zst_proofs_by_path,
        }
    finally:
        db.close()


def walk_no_symlinks(root: str):
    if not os.path.exists(root) or os.path.islink(root) or not os.path.isdir(root):
        return
    stack = [root]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(entry.path)
                    elif entry.is_file(follow_symlinks=False):
                        yield entry.path, entry.name, entry.stat(follow_symlinks=False)
        except OSError:
            continue


def verify_zst_stream_and_proofs(tmp_zst: str, expected_raw_bytes: int, expected_raw_sha: str, proofs: list) -> bool:
    """
    Decompresses tmp_zst to EOF and verifies:
      1) Full decoded length and SHA-256 match the raw .jsonl;
      2) Every HNS proof's anchors, exact snapshot SHA-256, or segment chain SHA-256s + trailing LF match
         (exact mirror of src/backup-local-native.ts decodedIdentity, G159-B02).
    """
    active_proofs = []
    for p in proofs:
        anchors = [
            {
                "offset": a["offset"],
                "end": a["offset"] + a["bytes"],
                "sha256": a["sha256"],
                "hasher": hashlib.sha256(),
            }
            for a in p["anchors"]
        ]
        if p["kind"] == "exact":
            active_proofs.append({
                "kind": "exact",
                "expectedBytes": p["expectedBytes"],
                "expectedSha256": p["expectedSha256"],
                "anchors": anchors,
            })
        else:
            active_proofs.append({
                "kind": "segments",
                "coveredBytes": p["coveredBytes"],
                "segments": p["segments"],
                "segIdx": 0,
                "activeSegs": [],
                "segFailed": False,
                "anchors": anchors,
            })

    dec_hash = hashlib.sha256()
    dec_bytes = 0
    last_byte = -1
    with pyzstd.open(tmp_zst, mode="rb") as zf:
        while True:
            chunk = zf.read(1024 * 1024)
            if not chunk:
                break
            start = dec_bytes
            dec_bytes += len(chunk)
            last_byte = chunk[-1]
            dec_hash.update(chunk)
            for pr in active_proofs:
                for a in pr["anchors"]:
                    lo = max(start, a["offset"])
                    hi = min(dec_bytes, a["end"])
                    if lo < hi:
                        a["hasher"].update(chunk[lo - start : hi - start])
                if pr["kind"] == "segments" and not pr["segFailed"]:
                    segs = pr["segments"]
                    while pr["segIdx"] < len(segs) and segs[pr["segIdx"]]["offset"] < dec_bytes:
                        seg = segs[pr["segIdx"]]
                        pr["segIdx"] += 1
                        pr["activeSegs"].append({
                            "offset": seg["offset"],
                            "end": seg["offset"] + seg["bytes"],
                            "sha256": seg["sha256"],
                            "hasher": hashlib.sha256(),
                        })
                    for i in range(len(pr["activeSegs"]) - 1, -1, -1):
                        aseg = pr["activeSegs"][i]
                        lo = max(start, aseg["offset"])
                        hi = min(dec_bytes, aseg["end"])
                        if lo < hi:
                            aseg["hasher"].update(chunk[lo - start : hi - start])
                        if hi == aseg["end"]:
                            if aseg["hasher"].digest().hex() != aseg["sha256"]:
                                pr["segFailed"] = True
                            pr["activeSegs"].pop(i)

    if dec_bytes != expected_raw_bytes or dec_hash.hexdigest() != expected_raw_sha:
        return False

    for pr in active_proofs:
        if any(a["hasher"].hexdigest() != a["sha256"] for a in pr["anchors"]):
            return False
        if pr["kind"] == "exact":
            if dec_bytes != pr["expectedBytes"] or dec_hash.hexdigest() != pr["expectedSha256"]:
                return False
        else:
            if (
                pr["segFailed"]
                or pr["segIdx"] != len(pr["segments"])
                or len(pr["activeSegs"]) > 0
                or dec_bytes < pr["coveredBytes"]
                or (dec_bytes > pr["coveredBytes"] and last_byte != 10)
            ):
                return False
    return True


def compress_idle_jsonl(
    fp: str,
    pname: str,
    uid: str,
    scan_stat: os.stat_result,
    proofs: list,
    db_path: str,
    max_zst_bytes: int,
    lock_client: ManagerLockClient,
    projects_root: str | None = None,
) -> dict:
    dest = fp + ".zst"
    if os.path.exists(dest):
        return {"status": "skipped_dest_exists", "file": fp}

    before_stat = os.lstat(fp)
    if before_stat.st_size != scan_stat.st_size or before_stat.st_mtime_ns != scan_stat.st_mtime_ns:
        return {"status": "skipped_changed_concurrently", "file": fp}

    hdr = read_first_line_json(fp)
    if not isinstance(hdr, dict) or hdr.get("type") != "session_meta" or str((hdr.get("payload") or {}).get("id", "")).lower() != uid:
        return {"status": "skipped_invalid_header", "file": fp}

    tmp = f"{dest}.hygiene-tmp-{uuid.uuid4().hex[:10]}"
    raw_hash = hashlib.sha256()
    raw_bytes = 0
    lock_token = f"hyg-cmp-{uuid.uuid4().hex[:12]}"
    manager_locked = False
    win_lock = _Win32ExclusiveFileLock(fp)

    try:
        # 1. Stream-compress to temp file while hashing raw bytes
        with open(fp, "rb") as src, pyzstd.open(tmp, mode="wb", level=3) as dst:
            while True:
                chunk = src.read(1024 * 1024)
                if not chunk:
                    break
                raw_hash.update(chunk)
                raw_bytes += len(chunk)
                dst.write(chunk)

        if raw_bytes != before_stat.st_size:
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_size_changed", "file": fp}

        zst_size = os.lstat(tmp).st_size
        if zst_size >= raw_bytes:
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_no_savings", "file": fp, "rawBytes": raw_bytes, "zstBytes": zst_size}

        # G159-B04: Enforce readableNativeFile compressed view cap (64 MiB default)
        if max_zst_bytes > 0 and zst_size > max_zst_bytes:
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_exceeds_view_zst_cap", "file": fp, "rawBytes": raw_bytes, "zstBytes": zst_size}

        # 2. Full read-back decompression + cryptographic verification of ALL HNS anchors/snapshots/segments (G159-B02)
        if not verify_zst_stream_and_proofs(tmp, raw_bytes, raw_hash.hexdigest(), proofs):
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_backup_proof_mismatch", "file": fp}

        os.utime(tmp, ns=(before_stat.st_atime_ns, before_stat.st_mtime_ns))

        # 3. G159-B01: Acquire manager changing lock (if manager is live) BEFORE final verification & publication!
        ok_lock, lock_body = lock_client.acquire_compress(lock_token, pname, uid)
        if not ok_lock:
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_manager_lock_busy", "file": fp, "detail": lock_body}
        manager_locked = True
        lock_expires_at = lock_body.get("expiresAt")

        # Re-read fresh workspace.sqlite under the manager lock to verify chat is STILL idle & bound
        fresh_state = load_db_state(db_path, projects_root)
        if (pname, uid) not in fresh_state["compress_eligible_pairs"] or (pname, uid) in fresh_state["busy_prof_nids"]:
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_became_busy_or_unbound", "file": fp}

        # G159-R2-05: Re-fetch FRESH HNS proofs under lock; abort on None or re-verify tmp .zst if proofs changed!
        nfp = norm_path(fp)
        fresh_key_proofs = list(fresh_state["zst_proofs_by_key"].get((pname, uid, nfp), []))
        fresh_path_proofs = list(fresh_state["zst_proofs_by_path"].get(nfp, []))
        # Merge path-level proofs not already identical to key-level proofs
        fresh_proofs = list(fresh_key_proofs)
        for pr in fresh_path_proofs:
            if pr not in fresh_proofs:
                fresh_proofs.append(pr)
        if any(pr is None for pr in fresh_proofs):
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_missing_snapshot_proof", "file": fp}
        if fresh_proofs != proofs:
            if not verify_zst_stream_and_proofs(tmp, raw_bytes, raw_hash.hexdigest(), fresh_proofs):
                os.unlink(tmp)
                tmp = None
                return {"status": "skipped_backup_proof_mismatch", "file": fp}

        # G159-R2-06 & R2-09: Confirm active lock ownership + TTL headroom (or still offline) right before publish!
        if not lock_client.verify_lock(lock_token, lock_expires_at):
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_lock_expired", "file": fp}

        # 4. Acquire exclusive Win32 FILE_SHARE_NONE handle: fails immediately if ANY external writer has fp open!
        if not win_lock.acquire():
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_external_writer_open", "file": fp}

        # Final identity & stat check directly on the locked exclusive handle (zero-nanosecond race window!)
        h_info = win_lock.get_handle_info()
        if (
            not h_info
            or h_info["size"] != before_stat.st_size
            or h_info["mtime_ns"] != before_stat.st_mtime_ns
            or not same_file_dev(h_info["dev"], before_stat.st_dev)
            or int(h_info["ino"]) != int(before_stat.st_ino)
        ):
            win_lock.close()
            os.unlink(tmp)
            tmp = None
            return {"status": "skipped_changed_concurrently", "file": fp}

        # Exclusive atomic publication of .zst + atomic delete-on-close of raw .jsonl under the exclusive handle!
        os.link(tmp, dest)
        os.unlink(tmp)
        tmp = None

        if os.lstat(dest).st_size != zst_size:
            raise RuntimeError(f"Published zst size mismatch for {dest}")

        win_lock.mark_delete_on_close()
        win_lock.close()

        return {
            "status": "compressed",
            "file": fp,
            "dest": dest,
            "rawBytes": raw_bytes,
            "zstBytes": zst_size,
            "savedBytes": raw_bytes - zst_size,
            "sha256": raw_hash.hexdigest(),
        }
    except Exception:
        win_lock.close()
        if tmp and os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
        raise
    finally:
        win_lock.close()
        if manager_locked:
            lock_client.release(lock_token)


def default_archive_dir(cfg: dict) -> str:
    archives_cfg = cfg.get("archivesPath")
    if isinstance(archives_cfg, str) and archives_cfg.strip():
        return str(Path(archives_cfg.strip()).resolve() / "codex-hygiene")
    paths_file = cfg.get("storagePathsFile")
    if isinstance(paths_file, str) and paths_file.strip():
        try:
            raw_paths = json.loads(Path(paths_file.strip()).read_text(encoding="utf-8"))
            archives_root = raw_paths.get("Archives") if isinstance(raw_paths, dict) else None
            if isinstance(archives_root, str) and archives_root.strip():
                candidate = Path(archives_root.strip()).resolve() / "Cohavero"
                if candidate.parent.exists():
                    return str(candidate)
        except Exception:
            pass
    db_path = Path(cfg["databasePath"]).resolve()
    return str(db_path.parent.parent / "archives" / "codex-hygiene")


def safe_exclusive_unlink(
    fp: str,
    expected_size: int,
    expected_mtime_ns: int,
    expected_dev=None,
    expected_ino=None,
    expected_sha256: str = None,
) -> bool:
    """
    Atomically verifies file identity (dev, ino, size, mtime_ns) AND (when provided)
    full SHA-256 directly through the locked exclusive handle before marking delete-on-close
    (G159-B01 & G159-R2-01).
    """
    win_lock = _Win32ExclusiveFileLock(fp)
    if not win_lock.acquire():
        return False
    try:
        info = win_lock.get_handle_info()
        if not info:
            return False
        if info["size"] != expected_size or info["mtime_ns"] != expected_mtime_ns:
            return False
        if expected_dev is not None and not same_file_dev(info["dev"], expected_dev):
            return False
        if expected_ino is not None and int(info["ino"]) != int(expected_ino):
            return False
        if expected_sha256 is not None:
            actual_bytes, actual_sha = win_lock.compute_handle_sha256()
            if actual_bytes != expected_size or actual_sha != expected_sha256:
                return False
        win_lock.mark_delete_on_close()
        return True
    finally:
        win_lock.close()


def run_hygiene(args):
    t0 = time.time()
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8-sig"))
    user_root = cfg.get("userRoot") or os.path.expanduser("~")
    db_path = cfg["databasePath"]
    archive_dir = args.archive_dir or default_archive_dir(cfg)
    keep_seconds = max(0, args.keep_days) * 86400.0
    now = time.time()

    lock_client = ManagerLockClient(cfg, manager_url_override=args.manager_url, offline=args.offline)
    if args.apply:
        lock_client.detect(require_lock=args.require_manager_lock)

    projects_root = cfg.get("projects")
    state = load_db_state(db_path, projects_root)
    active_prof_nids = state["active_prof_nids"]
    compress_eligible_pairs = state["compress_eligible_pairs"]
    busy_prof_nids = state["busy_prof_nids"]
    active_nids = state["active_nids"]
    hns_protected_pairs = state["hns_protected_pairs"]
    hns_protected_paths = state["hns_protected_paths"]
    hns_sealed_retirable_pairs = state["hns_sealed_retirable_pairs"]
    hns_sealed_retirable_paths = state["hns_sealed_retirable_paths"]
    zst_proofs_by_key = state["zst_proofs_by_key"]

    delete_candidates = []    # (fp, pname, uid, size, mtime_ns, dev, ino, cat)
    archive_candidates = []   # (fp, pname, uid, arcname, size, mtime_ns, cat)
    compress_candidates = []  # (fp, pname, uid, st, proofs)
    skipped_compress = defaultdict(int)

    for prof_dir in sorted(glob.glob(os.path.join(user_root, ".codex*"))):
        if os.path.islink(prof_dir) or not os.path.isdir(prof_dir):
            continue
        pname = os.path.basename(prof_dir)
        for sub in ("sessions", "archived_sessions"):
            root = os.path.join(prof_dir, sub)
            if not os.path.isdir(root) or os.path.islink(root):
                continue
            for fp, fn, st in walk_no_symlinks(root):
                age_sec = now - st.st_mtime
                if age_sec < keep_seconds:
                    continue
                arcname = os.path.relpath(fp, user_root).replace("\\", "/")
                norm_fp = norm_path(fp)
                m = UUID_RE.search(fn)
                uid = m.group(1).lower() if m else None

                # 1. Dead leftovers (.workspace-before-*, .old, .bak): NEVER live transcripts,
                #    but strictly enforce BOTH HNS path AND HNS (profile, session_id) pair protection (G159-A03 & R2-10)!
                if ".workspace-before-" in fn or fn.endswith(".old") or fn.endswith(".bak"):
                    if norm_fp not in hns_protected_paths and not (uid and (pname, uid) in hns_protected_pairs):
                        try:
                            st_dead = os.lstat(fp)
                        except OSError:
                            continue
                        delete_candidates.append(
                            (fp, pname, uid, st_dead.st_size, st_dead.st_mtime_ns, st_dead.st_dev, st_dead.st_ino, "dead_leftover")
                        )
                    continue

                if not (fn.endswith(".jsonl") or fn.endswith(".jsonl.zst")):
                    continue

                # 2. Active / protected conversation transcript -> NEVER Part A; evaluate for Part B compression!
                if uid and (pname, uid) in active_prof_nids:
                    if (
                        not args.no_compress
                        and (pname, uid) in compress_eligible_pairs
                        and sub == "sessions"
                        and fn.startswith("rollout-")
                        and fn.endswith(f"-{uid}.jsonl")
                    ):
                        if (pname, uid) in busy_prof_nids:
                            skipped_compress["busy_chat"] += 1
                        elif st.st_size < args.min_compress_bytes:
                            skipped_compress["below_min_bytes"] += 1
                        elif args.max_compress_bytes > 0 and st.st_size > args.max_compress_bytes:
                            skipped_compress["exceeds_view_cap"] += 1
                        elif os.path.exists(fp + ".zst"):
                            skipped_compress["sibling_zst_exists"] += 1
                        else:
                            key = (pname, uid, norm_fp)
                            proofs = zst_proofs_by_key.get(key, [])
                            if any(pr is None for pr in proofs):
                                skipped_compress["missing_snapshot_proof"] += 1
                            else:
                                compress_candidates.append((fp, pname, uid, st, proofs))
                    continue

                # 3. G159-A03 & G160: Strictly enforce HNS path & pair protection BEFORE ANY Part A classification.
                # Only unbound, fully-covered, sealed=1 HNS .jsonl files may be retired via the live manager!
                if norm_fp in hns_protected_paths or (uid and (pname, uid) in hns_protected_pairs):
                    if (
                        not args.no_archive
                        and not args.offline
                        and (not args.apply or lock_client.manager_alive)
                        and uid
                        and fn.endswith(".jsonl")
                        and (pname, uid) in hns_sealed_retirable_pairs
                        and norm_fp in hns_sealed_retirable_paths
                    ):
                        archive_candidates.append((fp, pname, uid, arcname, st.st_size, st.st_mtime_ns, "sealed_hns_unbound"))
                    continue

                # 4. Non-active files -> Part A archival candidates
                if args.no_archive:
                    continue
                if sub == "archived_sessions":
                    archive_candidates.append((fp, pname, uid, arcname, st.st_size, st.st_mtime_ns, "archived_sessions"))
                    continue
                if uid and uid in active_nids:
                    archive_candidates.append((fp, pname, uid, arcname, st.st_size, st.st_mtime_ns, "old_profile_copy"))
                    continue

                hdr = read_first_line_json(fp)
                p = (hdr or {}).get("payload")
                p = p if isinstance(p, dict) else {}
                src = p.get("source")
                cat = "subagent" if (isinstance(src, dict) and "subagent" in src) else "unrelated"
                archive_candidates.append((fp, pname, uid, arcname, st.st_size, st.st_mtime_ns, cat))

    result = {
        "mode": "Applied" if args.apply else "DryRun",
        "quickCheck": state["quick_check"],
        "keepDays": args.keep_days,
        "managerLockActive": lock_client.manager_alive,
        "partA": {
            "candidateDeadCount": len(delete_candidates),
            "candidateDeadBytes": sum(x[3] for x in delete_candidates),
            "candidateArchiveCount": len(archive_candidates),
            "candidateArchiveBytes": sum(x[4] for x in archive_candidates),
            "deletedDeadCount": 0,
            "deletedDeadBytes": 0,
            "archivedCount": 0,
            "archivedRawBytes": 0,
            "retiredSealedHnsCount": 0,
            "skippedUnlinkCount": 0,
            "archiveFile": None,
            "archiveBytes": 0,
            "prunedEmptyDirs": 0,
        },
        "partB": {
            "candidateCompressCount": len(compress_candidates),
            "candidateCompressBytes": sum(x[3].st_size for x in compress_candidates),
            "compressedCount": 0,
            "compressedRawBytes": 0,
            "compressedZstBytes": 0,
            "savedBytes": 0,
            "skippedReasons": dict(skipped_compress),
            "items": [],
        },
        "reclaimedBytes": 0,
        "errors": [],
    }

    if args.apply:
        # Execute Part A archival FIRST (single-read hashing + full SHA-256 & MANIFEST read-back verification, G159-A04)
        verified_archive_to_unlink = []
        if archive_candidates:
            os.makedirs(archive_dir, exist_ok=True)
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
            base_name = f"codex-sessions-hygiene-{stamp}-{uuid.uuid4().hex[:6]}"
            arch_final = os.path.join(archive_dir, base_name + ".tar.zst")
            arch_tmp = arch_final + ".tmp"
            manifest_path = os.path.join(archive_dir, base_name + ".manifest.json")
            manifest_entries = []
            expected_members = {}  # arcname -> (size, sha256)
            staged_candidates = []

            try:
                with pyzstd.open(arch_tmp, mode="wb", level=3) as zf:
                    with tarfile.open(fileobj=zf, mode="w|") as tf:
                        for fp, pname, uid, arcname, sz, mt_ns, cat in archive_candidates:
                            try:
                                st_before = os.lstat(fp)
                            except FileNotFoundError:
                                continue
                            if st_before.st_size != sz or st_before.st_mtime_ns != mt_ns:
                                continue
                            with open(fp, "rb") as fobj:
                                st_fd = os.fstat(fobj.fileno())
                                if (
                                    st_fd.st_size != sz
                                    or st_fd.st_mtime_ns != mt_ns
                                    or st_fd.st_ino != st_before.st_ino
                                    or not same_file_dev(st_fd.st_dev, st_before.st_dev)
                                ):
                                    continue
                                ti = tf.gettarinfo(fileobj=fobj, arcname=arcname)
                                ti.size = sz
                                reader = _HashingStreamReader(fobj)
                                tf.addfile(ti, reader)
                                digest = reader.digest()
                                if reader.bytes_read != sz:
                                    raise RuntimeError(f"File size changed while archiving {fp}")
                                st_fd_after = os.fstat(fobj.fileno())
                                if (
                                    st_fd_after.st_size != sz
                                    or st_fd_after.st_mtime_ns != mt_ns
                                    or st_fd_after.st_ino != st_fd.st_ino
                                ):
                                    continue
                            st_after = os.lstat(fp)
                            if (
                                st_after.st_size != sz
                                or st_after.st_mtime_ns != mt_ns
                                or st_after.st_ino != st_fd.st_ino
                                or not same_file_dev(st_after.st_dev, st_fd.st_dev)
                            ):
                                continue
                            manifest_entries.append({
                                "arcname": arcname,
                                "source": fp,
                                "bytes": sz,
                                "sha256": digest,
                                "category": cat,
                            })
                            expected_members[arcname] = (sz, digest)
                            staged_candidates.append((fp, pname, uid, sz, mt_ns, st_fd.st_dev, st_fd.st_ino, digest, cat))

                        if manifest_entries:
                            m_bytes = json.dumps({
                                "version": 1,
                                "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                                "archiveFile": arch_final,
                                "fileCount": len(manifest_entries),
                                "totalRawBytes": sum(e["bytes"] for e in manifest_entries),
                                "entries": manifest_entries,
                            }, indent=2, ensure_ascii=False).encode("utf-8")
                            ti = tarfile.TarInfo(name="MANIFEST.json")
                            ti.size = len(m_bytes)
                            ti.mtime = int(time.time())
                            tf.addfile(ti, io.BytesIO(m_bytes))

                if manifest_entries:
                    os.replace(arch_tmp, arch_final)
                    with open(manifest_path, "wb") as mf:
                        mf.write(m_bytes)

                    # G159-A04: Full read-back decompression verifying EVERY member's SHA-256 + exact MANIFEST.json bytes + zstd EOF!
                    seen = {}
                    manifest_matched = False
                    with pyzstd.open(arch_final, mode="rb") as zf:
                        with tarfile.open(fileobj=zf, mode="r|") as tf:
                            for member in tf:
                                fobj = tf.extractfile(member)
                                if fobj is None:
                                    raise RuntimeError(f"Unexpected non-regular archive member: {member.name}")
                                if member.name == "MANIFEST.json":
                                    actual_manifest = fobj.read()
                                    if actual_manifest != m_bytes:
                                        raise RuntimeError("Archive MANIFEST.json content mismatch")
                                    manifest_matched = True
                                    continue
                                h = hashlib.sha256()
                                actual_sz = 0
                                while True:
                                    chunk = fobj.read(1024 * 1024)
                                    if not chunk:
                                        break
                                    h.update(chunk)
                                    actual_sz += len(chunk)
                                if actual_sz != member.size:
                                    raise RuntimeError(f"Archive member size mismatch: {member.name}")
                                seen[member.name] = (actual_sz, h.hexdigest())
                        # Drain trailing zstd bytes to EOF
                        while zf.read(65536):
                            pass

                    if not manifest_matched or seen != expected_members:
                        raise RuntimeError("Archive read-back SHA-256 verification failed; originals preserved")

                    result["partA"]["archiveFile"] = arch_final
                    result["partA"]["archiveBytes"] = os.lstat(arch_final).st_size
                    verified_archive_to_unlink = staged_candidates
                else:
                    if os.path.exists(arch_tmp):
                        os.unlink(arch_tmp)
            except Exception as e:
                if os.path.exists(arch_tmp):
                    try:
                        os.unlink(arch_tmp)
                    except OSError:
                        pass
                result["errors"].append(f"archive: {e}")

        # G159-B01, R2-01, R2-06, R2-10: Coordinate Part A unlinks in bounded batches under manager
        # archive_prune barrier + TTL verification + fresh DB re-check + handle-bound identity/SHA-256!
        all_part_a_unlinks = [
            {
                "filePath": fp,
                "profile": pname,
                "sessionId": uid,
                "size": sz,
                "mtime_ns": mt_ns,
                "dev": dev,
                "ino": ino,
                "sha256": digest,
                "kind": "sealed_hns" if cat == "sealed_hns_unbound" else "archive",
            }
            for (fp, pname, uid, sz, mt_ns, dev, ino, digest, cat) in verified_archive_to_unlink
        ] + [
            {
                "filePath": fp,
                "profile": pname,
                "sessionId": uid,
                "size": sz,
                "mtime_ns": mt_ns,
                "dev": dev,
                "ino": ino,
                "sha256": None,
                "kind": "dead",
            }
            for (fp, pname, uid, sz, mt_ns, dev, ino, _) in delete_candidates
        ]

        batch_size = max(1, int(getattr(args, "unlink_batch_size", 50) or 50))
        for batch_start in range(0, len(all_part_a_unlinks), batch_size):
            batch = all_part_a_unlinks[batch_start : batch_start + batch_size]
            prune_token = f"hyg-prn-{uuid.uuid4().hex[:12]}"
            ok_prune, prune_body = lock_client.acquire_archive_prune(
                prune_token,
                [
                    {
                        "filePath": x["filePath"],
                        "profile": x["profile"],
                        "sessionId": x["sessionId"],
                        "kind": x["kind"],
                        **({"logicalBytes": x["size"]} if x["kind"] == "sealed_hns" else {}),
                    }
                    for x in batch
                ],
            )
            if not ok_prune:
                result["errors"].append(f"archive_prune lock rejected: {prune_body}")
                break
            lock_expires_at = prune_body.get("expiresAt")
            try:
                approved_norm = {norm_path(p) for p in (prune_body.get("approvedPaths") or [])}
                # Re-read fresh workspace.sqlite right under this batch's barrier!
                fresh_state = load_db_state(db_path, projects_root)
                lock_lost = False
                for idx_in_batch, item in enumerate(batch):
                    # G159-R2-06: Confirm active lock ownership + TTL headroom before every irreversible unlink!
                    if not lock_client.has_ttl_headroom(lock_expires_at) or (
                        idx_in_batch == 0
                        or idx_in_batch % 10 == 0
                        or not lock_client.has_ttl_headroom(lock_expires_at, margin_ms=15000.0)
                    ):
                        if not lock_client.verify_lock(prune_token, lock_expires_at):
                            result["errors"].append("archive_prune lock expired or lost before batch completion; stopping unlinks")
                            lock_lost = True
                            break
                    elif not lock_client.manager_alive:
                        lock_client.assert_still_offline()

                    fp = item["filePath"]
                    nfp = norm_path(fp)
                    pname = item["profile"]
                    uid = item["sessionId"]
                    if nfp not in approved_norm:
                        result["partA"]["skippedUnlinkCount"] += 1
                        continue
                    if item["kind"] == "sealed_hns":
                        if (
                            not lock_client.manager_alive
                            or not uid
                            or (pname, uid) in fresh_state["active_prof_nids"]
                            or (pname, uid) not in fresh_state["hns_sealed_retirable_pairs"]
                            or nfp not in fresh_state["hns_sealed_retirable_paths"]
                        ):
                            result["partA"]["skippedUnlinkCount"] += 1
                            continue
                        # G160: Hold exclusive handle & prove exact identity+SHA-256 BEFORE telling manager to retire HNS,
                        # then mark delete-on-close ONLY upon manager 200 ok=True (zero race window!).
                        win_lock = _Win32ExclusiveFileLock(fp)
                        if not win_lock.acquire():
                            result["partA"]["skippedUnlinkCount"] += 1
                            continue
                        try:
                            info = win_lock.get_handle_info()
                            if (
                                not info
                                or info["size"] != item["size"]
                                or info["mtime_ns"] != item["mtime_ns"]
                                or not same_file_dev(info["dev"], item["dev"])
                                or int(info["ino"]) != int(item["ino"])
                            ):
                                result["partA"]["skippedUnlinkCount"] += 1
                                continue
                            actual_bytes, actual_sha = win_lock.compute_handle_sha256()
                            if actual_bytes != item["size"] or actual_sha != item["sha256"]:
                                result["partA"]["skippedUnlinkCount"] += 1
                                continue
                            ok_retire, _retire_body = lock_client.retire_sealed_hns(
                                prune_token,
                                pname,
                                uid,
                                result["partA"]["archiveFile"] or "",
                                item["sha256"],
                                item["size"],
                            )
                            if not ok_retire:
                                result["partA"]["skippedUnlinkCount"] += 1
                                continue
                            win_lock.mark_delete_on_close()
                            result["partA"]["archivedCount"] += 1
                            result["partA"]["archivedRawBytes"] += item["size"]
                            result["partA"]["retiredSealedHnsCount"] += 1
                        except Exception as e:
                            result["errors"].append(f"retire_sealed_hns {fp}: {e}")
                        finally:
                            win_lock.close()
                        continue
                    # G159-R2-10: Enforce BOTH HNS path AND HNS (profile, session_id) pair for ALL items incl. dead!
                    if nfp in fresh_state["hns_protected_paths"] or (
                        uid and (pname, uid) in fresh_state["hns_protected_pairs"]
                    ):
                        result["partA"]["skippedUnlinkCount"] += 1
                        continue
                    if (
                        item["kind"] != "dead"
                        and uid
                        and (pname, uid) in fresh_state["active_prof_nids"]
                    ):
                        result["partA"]["skippedUnlinkCount"] += 1
                        continue
                    try:
                        if safe_exclusive_unlink(
                            fp,
                            item["size"],
                            item["mtime_ns"],
                            expected_dev=item["dev"],
                            expected_ino=item["ino"],
                            expected_sha256=item["sha256"],
                        ):
                            if item["kind"] == "archive":
                                result["partA"]["archivedCount"] += 1
                                result["partA"]["archivedRawBytes"] += item["size"]
                            else:
                                result["partA"]["deletedDeadCount"] += 1
                                result["partA"]["deletedDeadBytes"] += item["size"]
                        else:
                            result["partA"]["skippedUnlinkCount"] += 1
                    except Exception as e:
                        result["errors"].append(f"unlink {fp}: {e}")
                if lock_lost:
                    break
            finally:
                lock_client.release(prune_token)

        # Prune empty date subdirectories
        for prof_dir in sorted(glob.glob(os.path.join(user_root, ".codex*"))):
            if os.path.islink(prof_dir) or not os.path.isdir(prof_dir):
                continue
            for sub in ("sessions", "archived_sessions"):
                root = os.path.join(prof_dir, sub)
                if not os.path.isdir(root) or os.path.islink(root):
                    continue
                for dp, _, _ in os.walk(root, topdown=False):
                    if norm_path(dp) == norm_path(root):
                        continue
                    try:
                        if not os.listdir(dp):
                            os.rmdir(dp)
                            result["partA"]["prunedEmptyDirs"] += 1
                    except OSError:
                        pass

        # Execute Part B idle .jsonl -> .jsonl.zst compression (each file verified + manager-locked + Win32 exclusive)
        for fp, pname, uid, st, proofs in compress_candidates:
            try:
                outcome = compress_idle_jsonl(
                    fp,
                    pname,
                    uid,
                    st,
                    proofs,
                    db_path,
                    args.max_compress_zst_bytes,
                    lock_client,
                    projects_root,
                )
                result["partB"]["items"].append(outcome)
                if outcome["status"] == "compressed":
                    result["partB"]["compressedCount"] += 1
                    result["partB"]["compressedRawBytes"] += outcome["rawBytes"]
                    result["partB"]["compressedZstBytes"] += outcome["zstBytes"]
                    result["partB"]["savedBytes"] += outcome["savedBytes"]
                else:
                    result["partB"]["skippedReasons"][outcome["status"]] = (
                        result["partB"]["skippedReasons"].get(outcome["status"], 0) + 1
                    )
            except Exception as e:
                result["errors"].append(f"compress {fp}: {e}")

        result["reclaimedBytes"] = (
            result["partA"]["deletedDeadBytes"]
            + result["partA"]["archivedRawBytes"]
            + result["partB"]["savedBytes"]
        )

    result["elapsedSeconds"] = round(time.time() - t0, 2)
    print(json.dumps(result, ensure_ascii=False))
    if result["errors"]:
        sys.exit(1)


def main():
    p = argparse.ArgumentParser(description="Safe Codex session hygiene (A) and idle zstd compression (B)")
    p.add_argument("--config", required=True, help="Path to Cohavero config.json")
    p.add_argument("--keep-days", type=int, default=7, help="Minimum age in days (default: 7)")
    p.add_argument("--min-compress-bytes", type=int, default=1024 * 1024, help="Min .jsonl size to compress (default: 1 MiB)")
    p.add_argument("--max-compress-bytes", type=int, default=DEFAULT_MAX_COMPRESS_RAW_BYTES, help="Max raw .jsonl size to compress for UI view compatibility (default: 256 MiB)")
    p.add_argument("--max-compress-zst-bytes", type=int, default=DEFAULT_MAX_COMPRESS_ZST_BYTES, help="Max compressed .zst size for UI view compatibility (default: 64 MiB)")
    p.add_argument("--archive-dir", default="", help="Override archive output directory")
    p.add_argument("--manager-url", default="", help="Override loopback manager base URL (e.g. http://127.0.0.1:47831)")
    p.add_argument("--offline", action="store_true", help="Do not contact manager loopback lock (offline/test use only)")
    p.add_argument("--require-manager-lock", action="store_true", help="Fail closed if manager loopback lock cannot be reached")
    p.add_argument("--no-archive", action="store_true", help="Skip Part A archival")
    p.add_argument("--no-compress", action="store_true", help="Skip Part B idle compression")
    p.add_argument("--unlink-batch-size", type=int, default=50, help="Max files unlinked per archive_prune lock batch (default: 50)")
    group = p.add_mutually_exclusive_group()
    group.add_argument("--dry-run", action="store_true", default=True, help="Report candidates without modifying disk")
    group.add_argument("--apply", action="store_true", help="Apply archival, cleanup, and compression")
    args = p.parse_args()
    run_hygiene(args)


if __name__ == "__main__":
    main()
