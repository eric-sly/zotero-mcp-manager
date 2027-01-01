/**
 * 2.3b Obsidian / PaperVault export and 2.3e durable idempotent export jobs.
 *
 * Read side (read-only, available while writes are disabled):
 *   papervault actions: vaults, preview, status, results, jobs
 * Write side (default hidden, requires the write preference):
 *   papervault_export actions: execute, resume
 *
 * Safety model:
 * - The vault root comes only from a plugin preference managed outside MCP
 *   (fixed key paperVault.vaults.v1). MCP parameters select a configured
 *   vault name, never a filesystem path.
 * - Preview never creates directories or files. Execute writes atomically
 *   through a temporary file in the same directory and verifies by read-back.
 * - Existing files that are unknown or modified outside the exporter are
 *   never overwritten: they are reported as conflicts with their bytes intact.
 * - Export jobs, manifests and idempotency records live in one fixed
 *   non-whitelisted plugin preference key.
 */

import {
  assertStrictObject,
  boundedInt,
  canonicalJson,
  ensureItemLoaded,
  getAllActiveItems,
  hasOwn,
  jsonDigest,
  parseKeyList,
  randomHex,
  researchFail,
  resolveResearchLibrary,
  sha256Hex,
} from "./researchSupport";

type Json = Record<string, any>;

export const PAPERVAULT_PREF_KEY =
  "extensions.zotero.zotero-mcp-manager.paperVault.vaults.v1";
export const PAPERVAULT_STATE_KEY =
  "extensions.zotero.zotero-mcp-manager.paperVault.state.v1";

const EXPORT_SUBDIR = "ZoteroManager";
const MAX_VAULTS = 8;
const MAX_JOBS = 20;
const MAX_STATE_CHARS = 1_500_000;
const MAX_FILES_PER_VAULT = 2000;
const MAX_ANNOTATION_TEXT = 2_000_000;

export const VAULT_COLOR_MAP: Record<string, string> = {
  yellow: "#ffd400",
  red: "#ff6666",
  green: "#5fb236",
  blue: "#2ea8e5",
  purple: "#a28ae5",
  magenta: "#e56eee",
  orange: "#f19837",
  gray: "#aaaaaa",
};
const COLOR_BY_HEX: Record<string, string> = Object.fromEntries(
  Object.entries(VAULT_COLOR_MAP).map(([name, hex]) => [hex, name]),
);
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/;
const ANNOTATION_TYPES = ["highlight", "underline", "note", "text", "image", "ink", "strikeout"];
const VAULT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;
const DIGEST_PATTERN = /^[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------
// Filesystem abstraction (global IOUtils in Zotero; mocked in offline tests)
// ---------------------------------------------------------------------------

function io(): any {
  const api = (globalThis as any).IOUtils;
  if (!api || typeof api !== "object") {
    researchFail("native_api_unavailable", "IOUtils is unavailable");
  }
  for (const name of ["exists", "stat", "read", "write", "makeDirectory", "move", "remove"]) {
    if (typeof api[name] !== "function") {
      researchFail("native_api_unavailable", "Required IOUtils API is unavailable");
    }
  }
  return api;
}

function pathSep(root: string): string {
  return root.includes("\\") ? "\\" : "/";
}

const VAULT_ROOT_IDENTITY_VERSION = 2;
const RESERVED_DOS_NAME_PATTERN = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

function normalizeRoot(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (!raw || raw.length > 512) return null;
  // Never rewrite leading/trailing whitespace into another path.
  if (raw !== raw.trim()) return null;
  const value = raw;
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  // Reject UNC, Win32 device/namespace paths, NT object paths, and URI schemes.
  if (/^[\\/]{2}/.test(value)) return null;
  if (/^\\\?\?\\/.test(value)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:[\\/]/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return null;
  const hasWinDrive = /^[A-Za-z]:[\\/]/.test(value);
  const absolute = hasWinDrive || (value.startsWith("/") && value.length > 1);
  if (!absolute) return null;
  // Reject bare drive roots (e.g. C:\ or C:/) or bare /.
  if (hasWinDrive && /^[A-Za-z]:[\\/]*$/.test(value)) return null;
  if (!hasWinDrive && /^\/+$/.test(value)) return null;
  // Reject colons outside the Windows drive prefix (e.g. NTFS alternate data streams).
  if ((hasWinDrive ? value.slice(2) : value).includes(":")) return null;
  const sep = pathSep(value);
  const parts = value.split(/[\\/]/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === ".." || part === ".") return null;
    if (i === 0 && hasWinDrive && /^[A-Za-z]:$/.test(part)) continue;
    if (part === "" && i === parts.length - 1) continue;
    if (part === "" && i > 0) return null;
    if (/[. ]$/.test(part)) return null;
    if (hasWinDrive && RESERVED_DOS_NAME_PATTERN.test(part)) return null;
  }
  if (sep === "/" && !hasWinDrive && !value.startsWith("/")) return null;
  const trimmed = value.replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  return sep === "\\" ? trimmed.replace(/\//g, "\\") : trimmed.replace(/\\/g, "/");
}

function computeLegacyV1Digest(root: string): string {
  // Legacy 2.3.3 string normalization kept read-only solely to classify old v1 records.
  const slashes = root.normalize("NFC").replace(/\\/g, "/").replace(/\/+$/, "");
  let key = slashes || "/";
  if (/^[A-Za-z]:$/.test(slashes)) key = slashes.toLowerCase() + "/";
  else if (/^[A-Za-z]:\//.test(slashes)) key = slashes.toLowerCase();
  return sha256Hex(
    new TextEncoder().encode(`papervault-root-v1:${key}`),
  );
}

type PathProbe = {
  exists: boolean;
  type: string | null;
  size: number | null;
  reparsePoint: boolean;
  entityId: string | null;
  finalPath: string | null;
};

type Win32KernelApi = {
  ctypes: any;
  CreateFileW: any;
  GetFileInformationByHandle: any;
  GetFinalPathNameByHandleW: any;
  ReadFile: any;
  WriteFile: any;
  SetFilePointerEx: any;
  SetFileInformationByHandle: any;
  CloseHandle: any;
  BY_HANDLE_FILE_INFORMATION: any;
};

const WIN32_GENERIC_READ = 0x80000000;
const WIN32_GENERIC_WRITE = 0x40000000;
const WIN32_DELETE = 0x00010000;
const WIN32_FILE_LIST_DIRECTORY = 0x0001;
const WIN32_FILE_READ_ATTRIBUTES = 0x0080;
const WIN32_FILE_SHARE_READ = 0x01;
const WIN32_FILE_SHARE_WRITE = 0x02;
const WIN32_FILE_SHARE_DELETE = 0x04;
const WIN32_CREATE_NEW = 1;
const WIN32_OPEN_EXISTING = 3;
const WIN32_FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const WIN32_FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const WIN32_FILE_ATTRIBUTE_DIRECTORY = 0x0010;
const WIN32_FILE_ATTRIBUTE_REPARSE_POINT = 0x0400;
const WIN32_FILE_INFO_RENAME = 3;
const WIN32_FILE_INFO_DISPOSITION = 4;
const WIN32_FILE_INFO_RENAME_EX = 22;
const WIN32_RENAME_EX_REPLACE_POSIX = 0x03;

const WIN32_ERR_INVALID_FUNCTION = 1;
const WIN32_ERR_FILE_NOT_FOUND = 2;
const WIN32_ERR_PATH_NOT_FOUND = 3;
const WIN32_ERR_ACCESS_DENIED = 5;
const WIN32_ERR_SHARING_VIOLATION = 32;
const WIN32_ERR_LOCK_VIOLATION = 33;
const WIN32_ERR_NOT_SUPPORTED = 50;
const WIN32_ERR_FILE_EXISTS = 80;
const WIN32_ERR_INVALID_PARAMETER = 87;
const WIN32_ERR_ALREADY_EXISTS = 183;
const WIN32_MAX_SAFE_READ_BYTES = 32 * 1024 * 1024;

let cachedWin32Kernel: Win32KernelApi | null = null;
let cachedWin32ModuleRef: any = null;

function getWin32Kernel(): Win32KernelApi | null {
  const z = (globalThis as any).Zotero;
  const cu = (globalThis as any).ChromeUtils;
  if (!z || z.isWin !== true || !cu || typeof cu.importESModule !== "function") {
    return null;
  }
  if (cachedWin32Kernel && cachedWin32ModuleRef === cu) return cachedWin32Kernel;
  try {
    const mod = cu.importESModule("resource://gre/modules/ctypes.sys.mjs");
    const ctypes = mod?.ctypes;
    if (!ctypes) {
      return null;
    }
    const kernel32 = ctypes.open("kernel32.dll");
    const BY_HANDLE_FILE_INFORMATION = new ctypes.StructType("BY_HANDLE_FILE_INFORMATION", [
      { dwFileAttributes: ctypes.uint32_t },
      { ftCreationLow: ctypes.uint32_t },
      { ftCreationHigh: ctypes.uint32_t },
      { ftLastAccessLow: ctypes.uint32_t },
      { ftLastAccessHigh: ctypes.uint32_t },
      { ftLastWriteLow: ctypes.uint32_t },
      { ftLastWriteHigh: ctypes.uint32_t },
      { dwVolumeSerialNumber: ctypes.uint32_t },
      { nFileSizeHigh: ctypes.uint32_t },
      { nFileSizeLow: ctypes.uint32_t },
      { nNumberOfLinks: ctypes.uint32_t },
      { nFileIndexHigh: ctypes.uint32_t },
      { nFileIndexLow: ctypes.uint32_t },
    ]);
    const CreateFileW = kernel32.declare(
      "CreateFileW",
      ctypes.winapi_abi,
      ctypes.voidptr_t,
      ctypes.char16_t.ptr,
      ctypes.uint32_t,
      ctypes.uint32_t,
      ctypes.voidptr_t,
      ctypes.uint32_t,
      ctypes.uint32_t,
      ctypes.voidptr_t,
    );
    const GetFileInformationByHandle = kernel32.declare(
      "GetFileInformationByHandle",
      ctypes.winapi_abi,
      ctypes.bool,
      ctypes.voidptr_t,
      BY_HANDLE_FILE_INFORMATION.ptr,
    );
    const GetFinalPathNameByHandleW = kernel32.declare(
      "GetFinalPathNameByHandleW",
      ctypes.winapi_abi,
      ctypes.uint32_t,
      ctypes.voidptr_t,
      ctypes.char16_t.ptr,
      ctypes.uint32_t,
      ctypes.uint32_t,
    );
    const ReadFile = kernel32.declare(
      "ReadFile",
      ctypes.winapi_abi,
      ctypes.bool,
      ctypes.voidptr_t,
      ctypes.uint8_t.ptr,
      ctypes.uint32_t,
      ctypes.uint32_t.ptr,
      ctypes.voidptr_t,
    );
    const WriteFile = kernel32.declare(
      "WriteFile",
      ctypes.winapi_abi,
      ctypes.bool,
      ctypes.voidptr_t,
      ctypes.uint8_t.ptr,
      ctypes.uint32_t,
      ctypes.uint32_t.ptr,
      ctypes.voidptr_t,
    );
    const SetFilePointerEx = kernel32.declare(
      "SetFilePointerEx",
      ctypes.winapi_abi,
      ctypes.bool,
      ctypes.voidptr_t,
      ctypes.int64_t,
      ctypes.int64_t.ptr,
      ctypes.uint32_t,
    );
    const SetFileInformationByHandle = kernel32.declare(
      "SetFileInformationByHandle",
      ctypes.winapi_abi,
      ctypes.bool,
      ctypes.voidptr_t,
      ctypes.uint32_t,
      ctypes.voidptr_t,
      ctypes.uint32_t,
    );
    const CloseHandle = kernel32.declare(
      "CloseHandle",
      ctypes.winapi_abi,
      ctypes.bool,
      ctypes.voidptr_t,
    );
    cachedWin32ModuleRef = cu;
    cachedWin32Kernel = {
      ctypes,
      CreateFileW,
      GetFileInformationByHandle,
      GetFinalPathNameByHandleW,
      ReadFile,
      WriteFile,
      SetFilePointerEx,
      SetFileInformationByHandle,
      CloseHandle,
      BY_HANDLE_FILE_INFORMATION,
    };
    return cachedWin32Kernel;
  } catch {
    return null;
  }
}

function isInvalidWin32Handle(k: Win32KernelApi, handle: any): boolean {
  return !handle || handle.isNull() || String(k.ctypes.cast(handle, k.ctypes.intptr_t).value) === "-1";
}

function closeWin32Handle(k: Win32KernelApi | null, handle: any): void {
  if (!k || isInvalidWin32Handle(k, handle)) return;
  try {
    k.CloseHandle(handle);
  } catch {
    // ignore double-close
  }
}

function toExtendedWinPath(rawPath: string): string {
  const slashes = rawPath.replace(/\//g, "\\");
  const trimmed = /^[A-Za-z]:\\?$/.test(slashes)
    ? slashes.slice(0, 2) + "\\"
    : slashes.replace(/\\+$/, "");
  return trimmed.startsWith("\\\\?\\") ? trimmed : "\\\\?\\" + trimmed;
}

function win32ProbeHandleInfo(k: Win32KernelApi, handle: any): PathProbe {
  const { ctypes } = k;
  const info = new k.BY_HANDLE_FILE_INFORMATION();
  if (!k.GetFileInformationByHandle(handle, info.address())) {
    researchFail("vault_root_invalid", "Vault path metadata cannot be read");
  }
  const attrs = Number(info.dwFileAttributes) >>> 0;
  const reparsePoint = (attrs & WIN32_FILE_ATTRIBUTE_REPARSE_POINT) !== 0;
  const isDir = (attrs & WIN32_FILE_ATTRIBUTE_DIRECTORY) !== 0;
  if (reparsePoint) {
    return {
      exists: true,
      type: "symbolic",
      size: null,
      reparsePoint: true,
      entityId: null,
      finalPath: null,
    };
  }
  const vol = Number(info.dwVolumeSerialNumber) >>> 0;
  const hi = Number(info.nFileIndexHigh) >>> 0;
  const lo = Number(info.nFileIndexLow) >>> 0;
  const hasFileIndex = hi !== 0 || lo !== 0;
  const entityId =
    vol !== 0 && hasFileIndex
      ? `win32:${vol.toString(16).padStart(8, "0")}:${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`
      : null;
  const size = isDir ? null : Number(info.nFileSizeHigh) * 0x100000000 + (Number(info.nFileSizeLow) >>> 0);
  // Resolve true on-disk UTF-16 path & OS canonical casing on a non-reparse handle.
  let bufLen = 1024;
  let outBuf = ctypes.char16_t.array(bufLen)();
  let finalLen = Number(k.GetFinalPathNameByHandleW(handle, outBuf, bufLen, 0));
  if (finalLen > bufLen) {
    bufLen = finalLen + 1;
    outBuf = ctypes.char16_t.array(bufLen)();
    finalLen = Number(k.GetFinalPathNameByHandleW(handle, outBuf, bufLen, 0));
  }
  if (finalLen <= 0 || finalLen >= bufLen) {
    researchFail("vault_root_invalid", "Vault path final name could not be resolved");
  }
  const rawFinal = String(outBuf.readString()).slice(0, finalLen);
  if (/^\\\\\?\\UNC\\/i.test(rawFinal)) {
    researchFail("vault_root_invalid", "Network/UNC paths are not allowed");
  }
  if (!rawFinal.startsWith("\\\\?\\")) {
    researchFail("vault_root_invalid", "Vault final path is not a local volume path");
  }
  const finalPath = rawFinal.slice(4);
  const trimmedFinal = /^[A-Za-z]:\\$/.test(finalPath)
    ? finalPath
    : finalPath.replace(/[\\/]+$/, "");
  return {
    exists: true,
    type: isDir ? "directory" : "regular",
    size,
    reparsePoint: false,
    entityId,
    finalPath: trimmedFinal,
  };
}

function win32ProbeNoFollow(rawPath: string): PathProbe {
  const k = getWin32Kernel();
  if (!k) {
    researchFail("native_api_unavailable", "Windows kernel filesystem probe is unavailable");
  }
  const { ctypes } = k;
  const extPath = toExtendedWinPath(rawPath);
  const pathBuf = ctypes.char16_t.array()(extPath);
  const SHARE_ALL = WIN32_FILE_SHARE_READ | WIN32_FILE_SHARE_WRITE | WIN32_FILE_SHARE_DELETE;

  const handle = k.CreateFileW(
    pathBuf,
    WIN32_FILE_READ_ATTRIBUTES,
    SHARE_ALL,
    null,
    WIN32_OPEN_EXISTING,
    WIN32_FILE_FLAG_BACKUP_SEMANTICS | WIN32_FILE_FLAG_OPEN_REPARSE_POINT,
    null,
  );
  if (isInvalidWin32Handle(k, handle)) {
    const err = Number(ctypes.winLastError ?? 0);
    if (err === WIN32_ERR_FILE_NOT_FOUND || err === WIN32_ERR_PATH_NOT_FOUND) {
      return {
        exists: false,
        type: null,
        size: null,
        reparsePoint: false,
        entityId: null,
        finalPath: null,
      };
    }
    researchFail("vault_root_invalid", "Vault path cannot be opened natively");
  }
  try {
    return win32ProbeHandleInfo(k, handle);
  } finally {
    closeWin32Handle(k, handle);
  }
}

function win32ReadHandleBytes(k: Win32KernelApi, handle: any, knownSize: number | null): Uint8Array | null {
  const { ctypes } = k;
  const newPos = ctypes.int64_t(0);
  if (!k.SetFilePointerEx(handle, 0, newPos.address(), 0)) {
    return null;
  }
  if (knownSize !== null && knownSize > WIN32_MAX_SAFE_READ_BYTES) {
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const chunkCap = 65536;
  const buf = ctypes.uint8_t.array(chunkCap)();
  const outRead = ctypes.uint32_t(0);
  for (;;) {
    outRead.value = 0;
    const ok = Boolean(k.ReadFile(handle, buf, chunkCap, outRead.address(), null));
    if (!ok) return null;
    const count = Number(outRead.value) >>> 0;
    if (count === 0) break;
    if (total + count > WIN32_MAX_SAFE_READ_BYTES) return null;
    const part = new Uint8Array(count);
    for (let i = 0; i < count; i++) part[i] = Number(buf[i]) & 0xff;
    chunks.push(part);
    total += count;
    if (count < chunkCap) break;
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}

function win32WriteHandleBytes(k: Win32KernelApi, handle: any, bytes: Uint8Array): boolean {
  const { ctypes } = k;
  const newPos = ctypes.int64_t(0);
  if (!k.SetFilePointerEx(handle, 0, newPos.address(), 0)) {
    return false;
  }
  let offset = 0;
  const outWritten = ctypes.uint32_t(0);
  while (offset < bytes.length) {
    const chunkLen = Math.min(65536, bytes.length - offset);
    const buf = ctypes.uint8_t.array(chunkLen)();
    for (let i = 0; i < chunkLen; i++) buf[i] = bytes[offset + i];
    outWritten.value = 0;
    const ok = Boolean(k.WriteFile(handle, buf, chunkLen, outWritten.address(), null));
    const written = Number(outWritten.value) >>> 0;
    if (!ok || written === 0) return false;
    offset += written;
  }
  return true;
}

function win32OpenLockedDirHandle(
  k: Win32KernelApi,
  rawPath: string,
): { ok: true; handle: any; probe: PathProbe } | { ok: false; code: string } {
  const { ctypes } = k;
  const extPath = toExtendedWinPath(rawPath);
  const pathBuf = ctypes.char16_t.array()(extPath);
  // Hold FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES sharing only READ | WRITE (omitting DELETE)
  // so the directory cannot be renamed or deleted externally while operations inside proceed.
  const handle = k.CreateFileW(
    pathBuf,
    (WIN32_FILE_LIST_DIRECTORY | WIN32_FILE_READ_ATTRIBUTES) >>> 0,
    (WIN32_FILE_SHARE_READ | WIN32_FILE_SHARE_WRITE) >>> 0,
    null,
    WIN32_OPEN_EXISTING,
    (WIN32_FILE_FLAG_BACKUP_SEMANTICS | WIN32_FILE_FLAG_OPEN_REPARSE_POINT) >>> 0,
    null,
  );
  if (isInvalidWin32Handle(k, handle)) {
    const err = Number(ctypes.winLastError ?? 0);
    if (err === WIN32_ERR_FILE_NOT_FOUND || err === WIN32_ERR_PATH_NOT_FOUND) {
      return { ok: false, code: "vault_not_found" };
    }
    return { ok: false, code: "vault_root_invalid" };
  }
  try {
    const probe = win32ProbeHandleInfo(k, handle);
    if (probe.reparsePoint || probe.type !== "directory") {
      closeWin32Handle(k, handle);
      return { ok: false, code: "vault_root_invalid" };
    }
    return { ok: true, handle, probe };
  } catch {
    closeWin32Handle(k, handle);
    return { ok: false, code: "vault_root_invalid" };
  }
}

function win32CreateExclusiveTemp(
  k: Win32KernelApi,
  tempPath: string,
): { status: "ok"; handle: any; probe: PathProbe } | { status: "exists" } | { status: "error"; code: string } {
  const { ctypes } = k;
  const extPath = toExtendedWinPath(tempPath);
  const pathBuf = ctypes.char16_t.array()(extPath);
  // CREATE_NEW + dwShareMode=0 prevents external read/write/delete/rename from creation until commit/dispose.
  const handle = k.CreateFileW(
    pathBuf,
    (WIN32_GENERIC_READ | WIN32_GENERIC_WRITE | WIN32_DELETE) >>> 0,
    0,
    null,
    WIN32_CREATE_NEW,
    WIN32_FILE_FLAG_OPEN_REPARSE_POINT >>> 0,
    null,
  );
  if (isInvalidWin32Handle(k, handle)) {
    const err = Number(ctypes.winLastError ?? 0);
    if (err === WIN32_ERR_FILE_EXISTS || err === WIN32_ERR_ALREADY_EXISTS) {
      return { status: "exists" };
    }
    if (err === WIN32_ERR_ACCESS_DENIED) return { status: "error", code: "permission_denied" };
    if (err === WIN32_ERR_SHARING_VIOLATION || err === WIN32_ERR_LOCK_VIOLATION) {
      return { status: "error", code: "target_locked" };
    }
    if (err === WIN32_ERR_FILE_NOT_FOUND || err === WIN32_ERR_PATH_NOT_FOUND) {
      return { status: "error", code: "not_found" };
    }
    return { status: "error", code: "write_failed" };
  }
  try {
    const probe = win32ProbeHandleInfo(k, handle);
    if (probe.reparsePoint || probe.type !== "regular") {
      closeWin32Handle(k, handle);
      return { status: "error", code: "temp_not_regular_file" };
    }
    return { status: "ok", handle, probe };
  } catch {
    closeWin32Handle(k, handle);
    return { status: "error", code: "vault_root_invalid" };
  }
}

function win32OpenTempExclusive(
  k: Win32KernelApi,
  tempPath: string,
): { status: "ok"; handle: any; probe: PathProbe } | { status: "absent" } | { status: "unreadable" } {
  const { ctypes } = k;
  const extPath = toExtendedWinPath(tempPath);
  const pathBuf = ctypes.char16_t.array()(extPath);
  const handle = k.CreateFileW(
    pathBuf,
    (WIN32_GENERIC_READ | WIN32_DELETE) >>> 0,
    0,
    null,
    WIN32_OPEN_EXISTING,
    (WIN32_FILE_FLAG_BACKUP_SEMANTICS | WIN32_FILE_FLAG_OPEN_REPARSE_POINT) >>> 0,
    null,
  );
  if (isInvalidWin32Handle(k, handle)) {
    const err = Number(ctypes.winLastError ?? 0);
    if (err === WIN32_ERR_FILE_NOT_FOUND || err === WIN32_ERR_PATH_NOT_FOUND) {
      return { status: "absent" };
    }
    return { status: "unreadable" };
  }
  try {
    const probe = win32ProbeHandleInfo(k, handle);
    return { status: "ok", handle, probe };
  } catch {
    closeWin32Handle(k, handle);
    return { status: "unreadable" };
  }
}

function win32OpenTargetReadLock(
  k: Win32KernelApi,
  targetPath: string,
): { status: "ok"; handle: any; probe: PathProbe } | { status: "absent" } | { status: "unreadable" } {
  const { ctypes } = k;
  const extPath = toExtendedWinPath(targetPath);
  const pathBuf = ctypes.char16_t.array()(extPath);
  // FILE_SHARE_READ blocks concurrent writers and deleters while tolerating benign read-only handles.
  const handle = k.CreateFileW(
    pathBuf,
    WIN32_GENERIC_READ >>> 0,
    WIN32_FILE_SHARE_READ >>> 0,
    null,
    WIN32_OPEN_EXISTING,
    (WIN32_FILE_FLAG_BACKUP_SEMANTICS | WIN32_FILE_FLAG_OPEN_REPARSE_POINT) >>> 0,
    null,
  );
  if (isInvalidWin32Handle(k, handle)) {
    const err = Number(ctypes.winLastError ?? 0);
    if (err === WIN32_ERR_FILE_NOT_FOUND || err === WIN32_ERR_PATH_NOT_FOUND) {
      return { status: "absent" };
    }
    if (
      err === WIN32_ERR_ACCESS_DENIED ||
      err === WIN32_ERR_SHARING_VIOLATION ||
      err === WIN32_ERR_LOCK_VIOLATION
    ) {
      return { status: "unreadable" };
    }
    return { status: "unreadable" };
  }
  try {
    const probe = win32ProbeHandleInfo(k, handle);
    return { status: "ok", handle, probe };
  } catch {
    closeWin32Handle(k, handle);
    return { status: "unreadable" };
  }
}

function win32DisposeLockedHandle(k: Win32KernelApi, handle: any): boolean {
  const { ctypes } = k;
  try {
    const FileDispositionInfo = new ctypes.StructType("FILE_DISPOSITION_INFO", [
      { DeleteFile: ctypes.uint8_t },
    ]);
    const info = new FileDispositionInfo();
    info.DeleteFile = 1;
    return Boolean(k.SetFileInformationByHandle(handle, WIN32_FILE_INFO_DISPOSITION, info.address(), FileDispositionInfo.size));
  } catch {
    return false;
  }
}

function win32RenameLockedHandle(
  k: Win32KernelApi,
  handle: any,
  destRawPath: string,
  replaceIfExists: boolean,
): { ok: true } | { ok: false; err: number } {
  const { ctypes } = k;
  const destExtPath = toExtendedWinPath(destRawPath);
  const charCount = destExtPath.length + 1;
  const FileRenameStruct = new ctypes.StructType("FILE_RENAME_INFO_DYN", [
    { Flags: ctypes.uint32_t },
    { RootDirectory: ctypes.voidptr_t },
    { FileNameLength: ctypes.uint32_t },
    { FileName: ctypes.uint16_t.array(charCount) },
  ]);
  const info = new FileRenameStruct();
  info.RootDirectory = ctypes.voidptr_t(0);
  info.FileNameLength = destExtPath.length * 2;
  for (let i = 0; i < destExtPath.length; i++) {
    info.FileName[i] = destExtPath.charCodeAt(i);
  }
  info.FileName[destExtPath.length] = 0;

  if (replaceIfExists) {
    info.Flags = WIN32_RENAME_EX_REPLACE_POSIX;
    if (k.SetFileInformationByHandle(handle, WIN32_FILE_INFO_RENAME_EX, info.address(), FileRenameStruct.size)) {
      return { ok: true };
    }
    const exErr = Number(ctypes.winLastError ?? 0);
    if (
      exErr !== WIN32_ERR_INVALID_PARAMETER &&
      exErr !== WIN32_ERR_NOT_SUPPORTED &&
      exErr !== WIN32_ERR_INVALID_FUNCTION
    ) {
      return { ok: false, err: exErr };
    }
  }
  info.Flags = replaceIfExists ? 1 : 0;
  if (k.SetFileInformationByHandle(handle, WIN32_FILE_INFO_RENAME, info.address(), FileRenameStruct.size)) {
    return { ok: true };
  }
  return { ok: false, err: Number(ctypes.winLastError ?? 0) };
}

function isSameWinDirParent(fileFinalPath: string | null, dirFinalPath: string | null): boolean {
  if (!fileFinalPath || !dirFinalPath) return true;
  const idx = fileFinalPath.lastIndexOf("\\");
  if (idx < 0) return false;
  return fileFinalPath.slice(0, idx) === dirFinalPath;
}

function isDirectChildOfFinalPath(fileFinalPath: string | null, dirFinalPath: string | null): boolean {
  if (typeof fileFinalPath !== "string" || fileFinalPath.length === 0) return false;
  if (typeof dirFinalPath !== "string" || dirFinalPath.length === 0) return false;
  const file = fileFinalPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const dir = dirFinalPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!file || !dir) return false;
  const idx = file.lastIndexOf("/");
  if (idx < 0) return false;
  let parent = file.slice(0, idx);
  if (/^[A-Za-z]:$/.test(parent)) parent += "/";
  return parent.replace(/\/+$/, "") === dir;
}

type FallbackProof = {
  rootEntityId: string;
  subdirEntityId: string;
  rootFinalPath: string;
  subdirFinalPath: string;
  targetExists: boolean;
  targetEntityId: string | null;
  targetFinalPath: string | null;
};

type FallbackProofExpectation = "absent" | "present" | "any";

function hasStrongEntityId(st: PathProbe): boolean {
  return typeof st.entityId === "string" && st.entityId.length > 0;
}

function hasStrongFinalPath(st: PathProbe): boolean {
  return typeof st.finalPath === "string" && st.finalPath.length > 0;
}

/**
 * Strict fallback proof for hosts without native directory handles.
 * Every stage must provide concrete non-empty entity ids and final paths; two missing
 * values, text-path equality, content equality or fabricated fields never prove identity.
 */
async function captureFallbackPostWriteProof(
  z: any,
  vault: VaultConfig,
  expectedIdentity: VaultTargetIdentity,
  job: Json,
  dir: string,
  target: string,
  expectTarget: FallbackProofExpectation = "present",
  strictTarget = true,
): Promise<{ ok: true; proof: FallbackProof } | { ok: false; reason: string; conflict?: boolean; capability?: boolean }> {
  try {
    const vaults = loadVaultConfig(z);
    const currentVault = vaults.find((row) => row.name === vault.name) ?? null;
    if (!currentVault) return { ok: false, reason: "vault_not_found" };
    if (currentVault.root !== vault.root) return { ok: false, reason: "vault_root_changed" };
  } catch {
    // Let assertCurrentVaultMatches classify configuration errors.
  }
  const capabilityIssue = await fallbackCapabilityProblem(
    z,
    vault,
    expectedIdentity,
    (job.vaultRuntime ?? null) as VaultRuntimeBinding | null,
  );
  if (capabilityIssue) {
    return { ok: false, reason: capabilityIssue, capability: capabilityIssue === "entity_identity_unavailable" };
  }
  try {
    await assertCurrentVaultMatches(z, vault.name, expectedIdentity, job.vaultRuntime ?? null, false);
  } catch (err) {
    const code = err instanceof Error && (err as any).code ? String((err as any).code) : "vault_root_changed";
    return {
      ok: false,
      reason: ["vault_root_changed", "vault_root_invalid", "vault_not_found"].includes(code)
        ? code
        : "vault_root_changed",
    };
  }
  try {
    await assertNoSymlinkComponents(vault.root);
    await assertNoSymlinkComponents(dir);
  } catch (err) {
    const code = err instanceof Error && (err as any).code ? String((err as any).code) : "vault_root_invalid";
    return { ok: false, reason: code === "vault_root_changed" ? "vault_root_changed" : "vault_root_invalid" };
  }
  let rootSt: PathProbe;
  let dirSt: PathProbe;
  let targetSt: PathProbe;
  try {
    rootSt = await probePathIdentity(vault.root);
    dirSt = await probePathIdentity(dir);
  } catch {
    return { ok: false, reason: "vault_root_invalid" };
  }
  try {
    targetSt = await probePathIdentity(target);
  } catch {
    return { ok: false, reason: "entity_identity_unavailable", capability: true };
  }
  if (
    !rootSt.exists ||
    rootSt.reparsePoint ||
    rootSt.type !== "directory" ||
    !dirSt.exists ||
    dirSt.reparsePoint ||
    dirSt.type !== "directory"
  ) {
    return { ok: false, reason: "vault_root_invalid" };
  }
  // Missing capability is a distinct class from "changed": never compare two nulls as equal.
  if (
    !hasStrongEntityId(rootSt) ||
    !hasStrongFinalPath(rootSt) ||
    !hasStrongEntityId(dirSt) ||
    !hasStrongFinalPath(dirSt)
  ) {
    return { ok: false, reason: "entity_identity_unavailable", capability: true };
  }
  const runtime = (job.vaultRuntime ?? null) as VaultRuntimeBinding | null;
  if (runtime) {
    if (!runtime.rootEntityId || !runtime.subdirEntityId) {
      return { ok: false, reason: "entity_identity_unavailable", capability: true };
    }
    if (rootSt.entityId !== runtime.rootEntityId || dirSt.entityId !== runtime.subdirEntityId) {
      return { ok: false, reason: "vault_root_changed" };
    }
  }
  if (expectedIdentity.rootExisted) {
    if (!expectedIdentity.rootEntityId) {
      return { ok: false, reason: "entity_identity_unavailable", capability: true };
    }
    if (rootSt.entityId !== expectedIdentity.rootEntityId) {
      return { ok: false, reason: "vault_root_changed" };
    }
  }
  if (expectedIdentity.subdirExisted) {
    if (!expectedIdentity.subdirEntityId) {
      return { ok: false, reason: "entity_identity_unavailable", capability: true };
    }
    if (dirSt.entityId !== expectedIdentity.subdirEntityId) {
      return { ok: false, reason: "vault_root_changed" };
    }
  }
  if (!isDirectChildOfFinalPath(dirSt.finalPath, rootSt.finalPath)) {
    return { ok: false, reason: "vault_root_changed" };
  }
  if (targetSt.exists && strictTarget) {
    if (targetSt.reparsePoint || targetSt.type === "symbolic" || targetSt.type !== "regular") {
      return {
        ok: false,
        reason: expectTarget === "absent" ? "target_not_regular_file" : "target_not_regular_file",
        conflict: true,
      };
    }
    if (!hasStrongEntityId(targetSt) || !hasStrongFinalPath(targetSt)) {
      return { ok: false, reason: "entity_identity_unavailable", capability: true };
    }
    if (!isDirectChildOfFinalPath(targetSt.finalPath, dirSt.finalPath)) {
      return { ok: false, reason: "vault_root_changed" };
    }
  }
  if (expectTarget === "present" && !targetSt.exists) {
    return { ok: false, reason: "readback_mismatch" };
  }
  if (expectTarget === "absent" && targetSt.exists) {
    return { ok: false, reason: "target_appeared_before_write", conflict: true };
  }
  return {
    ok: true,
    proof: {
      rootEntityId: rootSt.entityId as string,
      subdirEntityId: dirSt.entityId as string,
      rootFinalPath: rootSt.finalPath as string,
      subdirFinalPath: dirSt.finalPath as string,
      targetExists: targetSt.exists,
      targetEntityId: strictTarget ? (targetSt.entityId as string | null) : (targetSt.entityId as string | null) ?? null,
      targetFinalPath: strictTarget ? (targetSt.finalPath as string | null) : (targetSt.finalPath as string | null) ?? null,
    },
  };
}

function sameFallbackDirProof(a: FallbackProof, b: FallbackProof): boolean {
  return (
    a.rootEntityId === b.rootEntityId &&
    a.subdirEntityId === b.subdirEntityId &&
    a.rootFinalPath === b.rootFinalPath &&
    a.subdirFinalPath === b.subdirFinalPath
  );
}

function sameFallbackTargetProof(a: FallbackProof, b: FallbackProof): boolean {
  return (
    a.targetExists === b.targetExists &&
    a.targetEntityId === b.targetEntityId &&
    a.targetFinalPath === b.targetFinalPath
  );
}

async function verifyFallbackTarget(
  z: any,
  vault: VaultConfig,
  expectedIdentity: VaultTargetIdentity,
  job: Json,
  dir: string,
  target: string,
  expectedSha: string,
  api: any,
  baseline: FallbackProof | null,
): Promise<
  | { ok: true; proof: FallbackProof; bytes: Uint8Array }
  | { ok: false; status: "conflict" | "failed"; reason: string }
> {
  const before = await captureFallbackPostWriteProof(z, vault, expectedIdentity, job, dir, target, "present", true);
  if (!before.ok) {
    return {
      ok: false,
      status: before.conflict ? "conflict" : "failed",
      reason: before.reason,
    };
  }
  if (baseline) {
    if (!sameFallbackDirProof(before.proof, baseline)) {
      return { ok: false, status: "failed", reason: "vault_root_changed" };
    }
    if (!sameFallbackTargetProof(before.proof, baseline)) {
      return { ok: false, status: "conflict", reason: "target_replaced_before_write" };
    }
  }
  let rawBytes: Uint8Array | null = null;
  try {
    rawBytes = toBytes(await api.read(target));
  } catch {
    rawBytes = null;
  }
  if (!rawBytes || sha256Hex(rawBytes) !== expectedSha) {
    return { ok: false, status: "failed", reason: "readback_mismatch" };
  }
  const after = await captureFallbackPostWriteProof(z, vault, expectedIdentity, job, dir, target, "present", true);
  if (!after.ok) {
    return {
      ok: false,
      status: after.conflict || after.reason === "target_not_regular_file" ? "conflict" : "failed",
      reason: after.reason === "target_not_regular_file" ? "target_replaced_before_write" : after.reason,
    };
  }
  if (!sameFallbackDirProof(after.proof, before.proof)) {
    return { ok: false, status: "failed", reason: "vault_root_changed" };
  }
  if (!sameFallbackTargetProof(after.proof, before.proof)) {
    return { ok: false, status: "conflict", reason: "target_replaced_before_write" };
  }
  if (baseline && (!sameFallbackDirProof(after.proof, baseline) || !sameFallbackTargetProof(after.proof, baseline))) {
    return {
      ok: false,
      status: sameFallbackDirProof(after.proof, baseline) ? "conflict" : "failed",
      reason: sameFallbackDirProof(after.proof, baseline) ? "target_replaced_before_write" : "vault_root_changed",
    };
  }
  if (after.proof.targetEntityId === null || after.proof.targetFinalPath === null) {
    return { ok: false, status: "failed", reason: "entity_identity_unavailable" };
  }
  // Final read bracketed by identity/path proofs. This catches same-entity content changes
  // that occurred during the first read; changes after the final proof remain unobservable
  // without a kernel handle and are reported as a boundary rather than claimed impossible.
  let finalBytes: Uint8Array | null = null;
  try {
    finalBytes = toBytes(await api.read(target));
  } catch {
    finalBytes = null;
  }
  if (!finalBytes || sha256Hex(finalBytes) !== expectedSha) {
    return { ok: false, status: "failed", reason: "readback_mismatch" };
  }
  const finalProof = await captureFallbackPostWriteProof(z, vault, expectedIdentity, job, dir, target, "present", true);
  if (!finalProof.ok) {
    return {
      ok: false,
      status: finalProof.conflict || finalProof.reason === "target_not_regular_file" ? "conflict" : "failed",
      reason: finalProof.reason === "target_not_regular_file" ? "target_replaced_before_write" : finalProof.reason,
    };
  }
  if (!sameFallbackDirProof(finalProof.proof, before.proof)) {
    return { ok: false, status: "failed", reason: "vault_root_changed" };
  }
  if (!sameFallbackTargetProof(finalProof.proof, before.proof)) {
    return { ok: false, status: "conflict", reason: "target_replaced_before_write" };
  }
  if (baseline && (!sameFallbackDirProof(finalProof.proof, baseline) || !sameFallbackTargetProof(finalProof.proof, baseline))) {
    return {
      ok: false,
      status: sameFallbackDirProof(finalProof.proof, baseline) ? "conflict" : "failed",
      reason: sameFallbackDirProof(finalProof.proof, baseline) ? "target_replaced_before_write" : "vault_root_changed",
    };
  }
  return { ok: true, proof: finalProof.proof, bytes: finalBytes };
}

function joinPath(root: string, rel: string): string {
  const sep = pathSep(root);
  return root.replace(/[\\/]+$/, "") + sep + rel.split("/").join(sep);
}

function dirnameOf(root: string, rel: string): string {
  const index = rel.lastIndexOf("/");
  const sep = pathSep(root);
  const base = root.replace(/[\\/]+$/, "");
  if (index < 0) return base;
  return base + sep + rel.slice(0, index).split("/").join(sep);
}

function basenameOf(rel: string): string {
  const index = rel.lastIndexOf("/");
  return index < 0 ? rel : rel.slice(index + 1);
}

async function statPath(path: string): Promise<PathProbe> {
  const api = io();
  try {
    const stat = await api.stat(path);
    if (!stat || typeof stat !== "object") {
      return { exists: false, type: null, size: null, reparsePoint: false, entityId: null, finalPath: null };
    }
    const rawType = typeof stat.type === "string" ? stat.type : null;
    const reparsePoint = Boolean(stat.reparsePoint) || rawType === "symbolic";
    const entityId =
      typeof stat.entityId === "string" && stat.entityId
        ? stat.entityId
        : Number.isInteger(stat.dev) && Number.isInteger(stat.ino)
          ? `posix:${stat.dev}:${stat.ino}`
          : null;
    const finalPath =
      typeof stat.finalPath === "string" && stat.finalPath
        ? stat.finalPath
        : typeof stat.canonicalPath === "string" && stat.canonicalPath
          ? stat.canonicalPath
          : null;
    return {
      exists: true,
      type: reparsePoint ? "symbolic" : rawType,
      size: typeof stat.size === "number" ? stat.size : null,
      reparsePoint,
      entityId,
      finalPath,
    };
  } catch (error) {
    const name = (error as any)?.name;
    if (name === "NotFoundError" || name === "FileNotFoundError") {
      return { exists: false, type: null, size: null, reparsePoint: false, entityId: null, finalPath: null };
    }
    throw error;
  }
}

async function probePathIdentity(targetPath: string): Promise<PathProbe> {
  const z = (globalThis as any).Zotero;
  if (z && z.isWin === true) {
    return win32ProbeNoFollow(targetPath);
  }
  const st = await statPath(targetPath);
  if (st.exists && !st.reparsePoint && z?.File && typeof z.File.pathToFile === "function") {
    try {
      const f = z.File.pathToFile(targetPath);
      if (f && typeof f.exists === "function" && f.exists()) {
        if (typeof f.isSymlink === "function" && f.isSymlink()) {
          return { ...st, type: "symbolic", reparsePoint: true, entityId: null, finalPath: null };
        }
        if (typeof f.target === "string" && typeof f.path === "string" && f.target !== f.path) {
          return { ...st, type: "symbolic", reparsePoint: true, entityId: null, finalPath: null };
        }
      }
    } catch {
      return { ...st, type: "symbolic", reparsePoint: true, entityId: null, finalPath: null };
    }
  }
  return st;
}

/** Rejects any existing symbolic link, junction, reparse point, or non-directory component on the way to `path`. */
async function assertNoSymlinkComponents(root: string): Promise<void> {
  const value = root.replace(/[\\/]+$/, "");
  const sep = pathSep(value);
  const drive = /^[A-Za-z]:/.exec(value);
  if (drive && (globalThis as any).Zotero?.isWin === true) {
    const driveRoot = drive[0] + "\\";
    const dst = await probePathIdentity(driveRoot);
    if (!dst.exists || dst.reparsePoint || dst.type !== "directory") {
      researchFail("vault_root_invalid", "Vault drive root is invalid or a reparse point");
    }
  }
  let prefix = drive ? drive[0] + sep : sep;
  const rest = value.slice(drive ? 2 : 0).split(/[\\/]+/).filter(Boolean);
  for (const part of rest) {
    prefix = prefix.endsWith(sep) ? prefix + part : prefix + sep + part;
    let st: PathProbe;
    try {
      st = await probePathIdentity(prefix);
    } catch {
      researchFail("vault_root_invalid", "Vault root path cannot be inspected");
    }
    if (!st.exists) break;
    if (st.reparsePoint || st.type === "symbolic" || st.type !== "directory") {
      researchFail("vault_root_invalid", "Vault path contains a symbolic link, junction, or non-directory");
    }
  }
}

type VaultConfig = { name: string; root: string };

function loadVaultConfig(z: any): VaultConfig[] {
  let raw: any;
  try {
    raw = z.Prefs.get(PAPERVAULT_PREF_KEY, true);
  } catch {
    researchFail("native_api_unavailable", "Preferences are unavailable");
  }
  if (raw === undefined || raw === null || raw === "") return [];
  if (typeof raw !== "string") {
    researchFail("vault_config_invalid", "Vault configuration is not a string");
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    researchFail("vault_config_invalid", "Vault configuration is not valid JSON");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray(parsed.vaults) ||
    parsed.vaults.length > MAX_VAULTS
  ) {
    researchFail("vault_config_invalid", "Vault configuration has an unexpected shape");
  }
  const out: VaultConfig[] = [];
  const names = new Set<string>();
  for (const row of parsed.vaults) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      researchFail("vault_config_invalid", "Vault entry is invalid");
    }
    if (typeof row.name !== "string" || !VAULT_NAME_PATTERN.test(row.name) || names.has(row.name)) {
      researchFail("vault_config_invalid", "Vault name is invalid or duplicated");
    }
    const root = normalizeRoot(row.root);
    if (!root) {
      researchFail("vault_config_invalid", "Vault root is not an allowed absolute local path");
    }
    names.add(row.name);
    out.push({ name: row.name, root });
  }
  return out;
}

function requireVault(z: any, name: unknown): VaultConfig {
  if (typeof name !== "string" || !VAULT_NAME_PATTERN.test(name)) {
    researchFail("invalid_request", "vault must be a configured vault name");
  }
  const vaults = loadVaultConfig(z);
  if (!vaults.length) {
    researchFail("vault_not_configured", "No PaperVault vault is configured");
  }
  const found = vaults.find((vault) => vault.name === name);
  if (!found) researchFail("vault_not_found", "Vault is not configured");
  return found;
}

// ---------------------------------------------------------------------------
// Durable state (single non-whitelisted plugin preference key)
// ---------------------------------------------------------------------------

type ExportState = {
  version: number;
  vaults: Record<string, { files: Record<string, Json> }>;
  jobs: Json[];
};

function loadState(z: any): ExportState {
  let raw: any;
  try {
    raw = z.Prefs.get(PAPERVAULT_STATE_KEY, true);
  } catch {
    researchFail("native_api_unavailable", "Preferences are unavailable");
  }
  if (raw === undefined || raw === null || raw === "") {
    return { version: 1, vaults: {}, jobs: [] };
  }
  if (typeof raw !== "string") {
    researchFail("store_corrupt", "PaperVault export store is corrupt");
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    researchFail("store_corrupt", "PaperVault export store is corrupt");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    !parsed.vaults ||
    typeof parsed.vaults !== "object" ||
    Array.isArray(parsed.vaults) ||
    !Array.isArray(parsed.jobs)
  ) {
    researchFail("store_corrupt", "PaperVault export store is corrupt");
  }
  for (const vault of Object.values(parsed.vaults) as any[]) {
    if (!vault || typeof vault !== "object" || !vault.files || typeof vault.files !== "object") {
      researchFail("store_corrupt", "PaperVault export store is corrupt");
    }
  }
  return parsed as ExportState;
}

const activeJobs = new Set<string>();
const activeTargetLocks = new Map<string, string>();

function targetLockKeysForFiles(vaultRootDigest: string, files: Array<{ relativePath?: string }>): string[] {
  const keys = new Set<string>();
  for (const row of files) {
    if (row && typeof row.relativePath === "string" && row.relativePath) {
      keys.add(`${vaultRootDigest}::${row.relativePath}`);
    }
  }
  return [...keys];
}

function acquireTargetLocks(vaultRootDigest: string, files: Array<{ relativePath?: string }>, jobId: string): string[] {
  const keys = targetLockKeysForFiles(vaultRootDigest, files);
  for (const key of keys) {
    const owner = activeTargetLocks.get(key);
    if (owner && owner !== jobId) {
      researchFail(
        "target_busy",
        "Target file is currently locked by another active PaperVault export operation",
        true,
        {
          requiresPreview: true,
          actionRequired: "preview",
        },
      );
    }
  }
  for (const key of keys) {
    activeTargetLocks.set(key, jobId);
  }
  return keys;
}

function releaseTargetLocks(keys: string[], jobId: string): void {
  for (const key of keys) {
    if (activeTargetLocks.get(key) === jobId) {
      activeTargetLocks.delete(key);
    }
  }
}

function syncJobToState(
  z: any,
  localState: ExportState,
  job: Json,
  manifestUpdate?: { vaultName: string; identity: VaultTargetIdentity; itemKey: string; entry: Json },
): void {
  let fresh: ExportState;
  try {
    fresh = loadState(z);
  } catch {
    saveState(z, localState);
    return;
  }
  const idx = fresh.jobs.findIndex((row) => row && row.jobId === job.jobId);
  if (idx >= 0) fresh.jobs[idx] = job;
  else fresh.jobs.push(job);
  if (manifestUpdate) {
    const slot = ensureVaultManifestSlot(fresh, manifestUpdate.vaultName, manifestUpdate.identity);
    slot.files[manifestUpdate.itemKey] = manifestUpdate.entry;
  }
  saveState(z, fresh);
  // Keep caller's localState reference coherent as well.
  const localIdx = localState.jobs.findIndex((row) => row && row.jobId === job.jobId);
  if (localIdx >= 0) localState.jobs[localIdx] = job;
  else localState.jobs.push(job);
}

function saveState(z: any, state: ExportState): void {
  // Mark stale in-progress jobs as interrupted (they are not running here).
  for (const job of state.jobs) {
    if (job.state === "in_progress" && !activeJobs.has(job.jobId)) {
      job.state = "interrupted";
      job.updatedAt = new Date().toISOString();
    }
  }
  if (state.jobs.length > MAX_JOBS) {
    state.jobs = state.jobs
      .slice()
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(-MAX_JOBS);
  }
  let serialized = JSON.stringify(state);
  if (serialized.length > MAX_STATE_CHARS) {
    // Prune oldest completed jobs until the state fits; never prune manifests.
    const completed = state.jobs
      .filter((job) => job.state === "completed" || job.state === "completed_with_errors")
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    while (serialized.length > MAX_STATE_CHARS && completed.length) {
      const oldest = completed.shift();
      if (!oldest) break;
      state.jobs = state.jobs.filter((job) => job.jobId !== oldest.jobId);
      serialized = JSON.stringify(state);
    }
  }
  if (serialized.length > MAX_STATE_CHARS) {
    researchFail("store_capacity_exceeded", "PaperVault export store capacity exceeded");
  }
  try {
    z.Prefs.set(PAPERVAULT_STATE_KEY, serialized, true);
  } catch {
    researchFail("write_failed", "PaperVault export store could not be saved");
  }
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function fenceFor(text: string): string {
  let longest = 0;
  const runs = text.match(/`+/g);
  if (runs) for (const run of runs) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function safeSlug(title: string): string {
  const cleaned = title
    .normalize("NFC")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  const codePoints = Array.from(cleaned);
  let slug = codePoints.slice(0, 60).join("");
  slug = slug.replace(/[. ]+$/g, "").trim();
  if (!slug || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(slug)) slug = "untitled";
  return slug;
}

function annotationColorName(color: string): string {
  const lower = String(color ?? "").toLowerCase();
  if (!HEX_COLOR_PATTERN.test(lower)) return "unknown";
  return COLOR_BY_HEX[lower] ?? "custom";
}

function annotationLinkPage(annotation: any): number {
  try {
    const sortIndex = String(annotation.annotationSortIndex ?? "");
    const prefix = Number(sortIndex.split("|")[0]);
    if (Number.isInteger(prefix) && prefix >= 0) return prefix + 1;
  } catch {
    // ignore
  }
  const label = parseInt(String(annotation.annotationPageLabel ?? ""), 10);
  return Number.isFinite(label) && label > 0 ? label : 1;
}

function pageSortKey(annotation: any): number {
  try {
    const prefix = Number(String(annotation.annotationSortIndex ?? "").split("|")[0]);
    if (Number.isInteger(prefix) && prefix >= 0) return prefix;
  } catch {
    // ignore
  }
  const label = parseInt(String(annotation.annotationPageLabel ?? ""), 10);
  return Number.isFinite(label) && label > 0 ? label - 1 : 1_000_000;
}

function normalizeColorFilter(colors: unknown): { names: string[]; hexes: string[] } | null {
  if (colors === undefined) return null;
  if (!Array.isArray(colors) || colors.length < 1 || colors.length > 8) {
    researchFail("invalid_request", "colors must be 1-8 color names or hex values");
  }
  const hexes: string[] = [];
  const names: string[] = [];
  for (const raw of colors) {
    if (typeof raw !== "string") researchFail("invalid_request", "colors must be strings");
    const value = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VAULT_COLOR_MAP, value)) {
      hexes.push(VAULT_COLOR_MAP[value]);
      names.push(value);
    } else if (HEX_COLOR_PATTERN.test(value)) {
      hexes.push(value);
      names.push(COLOR_BY_HEX[value] ?? value);
    } else {
      researchFail("invalid_request", "Unsupported annotation color");
    }
  }
  return { names, hexes: [...new Set(hexes)].sort() };
}

function normalizeTypeFilter(types: unknown): string[] {
  if (types === undefined) return ["highlight"];
  if (!Array.isArray(types) || types.length < 1 || types.length > 5) {
    researchFail("invalid_request", "annotationTypes must be 1-5 type names");
  }
  const out: string[] = [];
  for (const raw of types) {
    if (typeof raw !== "string" || !ANNOTATION_TYPES.includes(raw)) {
      researchFail("invalid_request", "Unsupported annotation type");
    }
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

function readAnnotation(annotation: any): Json {
  const tags: string[] = [];
  try {
    const rawTags = typeof annotation.getTags === "function" ? annotation.getTags() : [];
    if (Array.isArray(rawTags)) {
      for (const row of rawTags) {
        if (row && typeof row.tag === "string") tags.push(row.tag);
      }
    }
  } catch {
    // ignore tag read failure; tags stay empty
  }
  tags.sort();
  return {
    key: String(annotation.key),
    type: String(annotation.annotationType ?? ""),
    text: typeof annotation.annotationText === "string" ? annotation.annotationText : "",
    comment: typeof annotation.annotationComment === "string" ? annotation.annotationComment : "",
    color: String(annotation.annotationColor ?? "").toLowerCase(),
    pageLabel: String(annotation.annotationPageLabel ?? ""),
    sortIndex: String(annotation.annotationSortIndex ?? ""),
    pageSort: pageSortKey(annotation),
    linkPage: annotationLinkPage(annotation),
    tags,
  };
}

function sortAnnotations(rows: Array<{ attachmentKey: string; annotation: Json }>) {
  return rows.sort((a, b) => {
    if (a.attachmentKey !== b.attachmentKey) return a.attachmentKey < b.attachmentKey ? -1 : 1;
    if (a.annotation.pageSort !== b.annotation.pageSort) {
      return a.annotation.pageSort - b.annotation.pageSort;
    }
    if (a.annotation.sortIndex !== b.annotation.sortIndex) {
      return a.annotation.sortIndex < b.annotation.sortIndex ? -1 : 1;
    }
    return a.annotation.key < b.annotation.key ? -1 : a.annotation.key > b.annotation.key ? 1 : 0;
  });
}

function creatorNames(item: any): string[] {
  try {
    const creators = typeof item.getCreators === "function" ? item.getCreators() : [];
    if (!Array.isArray(creators)) return [];
    const out: string[] = [];
    for (const creator of creators) {
      if (!creator || typeof creator !== "object") continue;
      const first = typeof creator.firstName === "string" ? creator.firstName.trim() : "";
      const last = typeof creator.lastName === "string" ? creator.lastName.trim() : "";
      const name = typeof creator.name === "string" ? creator.name.trim() : "";
      const display = last || first ? [last, first].filter(Boolean).join(", ") : name;
      if (display) out.push(display);
    }
    return out;
  } catch {
    return [];
  }
}

type RenderInput = {
  item: any;
  annotations: Array<{ attachmentKey: string; annotation: Json }>;
  colors: string[] | null;
  types: string[];
  librarySegment?: string;
};

export function renderPaperVaultDocument(input: RenderInput): string {
  const { item, annotations, colors, types } = input;
  const field = (name: string): string => {
    try {
      const value = item.getField(name);
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  };
  const title = field("title");
  const authors = creatorNames(item);
  const yearMatch = /(1[5-9]\d\d|20\d\d|21\d\d)/.exec(field("date"));
  const year = yearMatch ? yearMatch[1] : "";
  const libSegment = String(input.librarySegment || "library/items");
  const lines: string[] = [];
  lines.push("---");
  lines.push("zotero_manager_export: papervault-v1");
  lines.push(`zotero_library_id: ${item.libraryID}`);
  lines.push(`zotero_item_key: ${yamlString(String(item.key))}`);
  lines.push(`title: ${yamlString(title)}`);
  lines.push(
    "authors: [" + authors.map((name) => yamlString(name)).join(", ") + "]",
  );
  lines.push(`year: ${yamlString(year)}`);
  lines.push(`item_type: ${yamlString(String(item.itemType ?? ""))}`);
  lines.push(
    `color_filter: [${(colors ?? []).map((c) => yamlString(c)).join(", ")}]`,
  );
  lines.push(
    `annotation_types: [${types.map((t) => yamlString(t)).join(", ")}]`,
  );
  lines.push(`annotation_count: ${annotations.length}`);
  lines.push("---");
  lines.push("");
  lines.push(`# ${title || "Untitled"}`);
  lines.push("");
  lines.push("## 文献信息");
  lines.push("");
  lines.push(`- 题名：${title || "（无题名）"}`);
  lines.push(`- 作者：${authors.length ? authors.join("；") : "（无作者）"}`);
  lines.push(`- 年份：${year || "（无年份）"}`);
  const publication =
    field("publicationTitle") || field("proceedingsTitle") || field("bookTitle") || field("publisher");
  if (publication) lines.push(`- 出处：${publication}`);
  if (field("DOI")) lines.push(`- DOI：${field("DOI")}`);
  if (field("url")) lines.push(`- URL：${field("url")}`);
  lines.push(`- 条目类型：${item.itemType ?? ""}`);
  lines.push(
    `- 文献链接：[在 Zotero 中打开该文献](zotero://select/${libSegment}/${item.key})`,
  );
  const itemTags: string[] = [];
  try {
    const rawTags = typeof item.getTags === "function" ? item.getTags() : [];
    if (Array.isArray(rawTags)) {
      for (const row of rawTags) if (row && typeof row.tag === "string") itemTags.push(row.tag);
    }
  } catch {
    // ignore
  }
  itemTags.sort();
  lines.push(`- 文献标签：${itemTags.length ? itemTags.join("、") : "（无）"}`);
  lines.push("");
  lines.push(`## 批注（共 ${annotations.length} 条）`);
  lines.push("");
  if (!annotations.length) {
    lines.push("（没有符合筛选条件的批注）");
    lines.push("");
  }
  let index = 0;
  for (const { attachmentKey, annotation } of annotations) {
    index++;
    const colorName = annotationColorName(annotation.color);
    const pageLabel = annotation.pageLabel || String(annotation.linkPage);
    lines.push(
      `### 批注 ${index} · ${annotation.type} · 第 ${pageLabel} 页 · ${colorName}（${annotation.color || "无颜色"}）`,
    );
    lines.push("");
    lines.push(`- 批注 Key：\`${annotation.key}\``);
    lines.push(`- 颜色：${colorName}（${annotation.color || "unknown"}）`);
    lines.push(`- 页码：${pageLabel}`);
    lines.push(`- 位置：${annotation.sortIndex || "（无）"}`);
    lines.push(`- 标签：${annotation.tags.length ? annotation.tags.join("、") : "（无）"}`);
    lines.push(`- 附件 Key：\`${attachmentKey}\``);
    lines.push(
      `- 批注定位链接：[打开 PDF 第 ${annotation.linkPage} 页并选中该批注](zotero://open-pdf/${libSegment}/${attachmentKey}?page=${annotation.linkPage}&annotation=${annotation.key})`,
    );
    lines.push("");
    lines.push("**原文**");
    lines.push("");
    const textFence = fenceFor(annotation.text);
    lines.push(textFence + "text");
    lines.push(annotation.text);
    lines.push(textFence);
    lines.push("");
    lines.push("**评论**");
    lines.push("");
    const commentFence = fenceFor(annotation.comment);
    lines.push(commentFence + "text");
    lines.push(annotation.comment);
    lines.push(commentFence);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Source assembly
// ---------------------------------------------------------------------------

type SourceDoc = {
  itemKey: string;
  title: string;
  content: string;
  digest: string;
  bytes: number;
  annotationCount: number;
  attachmentKeys: string[];
};

function zoteroLibraryUriSegment(z: any, libraryID: number): string {
  try {
    const userID = z?.Libraries?.userLibraryID;
    if (typeof userID === "number" && libraryID === userID) {
      return "library/items";
    }
    if (z?.Libraries && typeof z.Libraries.get === "function") {
      const lib = z.Libraries.get(libraryID);
      if (lib && lib.libraryType === "group" && Number.isInteger(lib.groupID) && lib.groupID > 0) {
        return `groups/${lib.groupID}/items`;
      }
    }
    if (z?.Groups && typeof z.Groups.getGroupIDFromLibraryID === "function") {
      const gid = z.Groups.getGroupIDFromLibraryID(libraryID);
      if (typeof gid === "number" && Number.isInteger(gid) && gid > 0) {
        return `groups/${gid}/items`;
      }
    }
  } catch {
    // fall back to user library segment
  }
  return "library/items";
}

async function buildSourceDocs(
  z: any,
  libraryID: number,
  itemKeys: string[],
  colorFilter: { names: string[]; hexes: string[] } | null,
  types: string[],
): Promise<{ docs: SourceDoc[]; unavailable: Json[] }> {
  const libSegment = zoteroLibraryUriSegment(z, libraryID);
  const byKey = new Map<string, any>();
  const childrenByParent = new Map<number, any[]>();
  const canUseDirectLookup =
    typeof z.Search === "function" &&
    itemKeys.length > 0 &&
    itemKeys.length <= 250 &&
    typeof z.Items?.getByLibraryAndKeyAsync === "function";
  if (canUseDirectLookup) {
    const resolved = await Promise.all(
      itemKeys.map(async (key) => {
        try {
          return await z.Items.getByLibraryAndKeyAsync(libraryID, key);
        } catch {
          return null;
        }
      }),
    );
    const attIds: number[] = [];
    for (const item of resolved) {
      if (!item || item.deleted) continue;
      byKey.set(item.key, item);
      if (typeof item.getAttachments === "function") {
        const ids = item.getAttachments();
        if (Array.isArray(ids)) {
          for (const aid of ids) {
            if (typeof aid === "number") attIds.push(aid);
          }
        }
      }
    }
    if (attIds.length > 0) {
      const uniqueAttIds = Array.from(new Set(attIds));
      const fetchedAtts: any[] = [];
      if (typeof z.Items?.getAsync === "function") {
        for (let i = 0; i < uniqueAttIds.length; i += 250) {
          const chunk = await z.Items.getAsync(uniqueAttIds.slice(i, i + 250));
          if (Array.isArray(chunk)) fetchedAtts.push(...chunk);
        }
      } else if (typeof z.Items?.get === "function") {
        const chunk = z.Items.get(uniqueAttIds);
        if (Array.isArray(chunk)) fetchedAtts.push(...chunk);
      }
      for (const att of fetchedAtts) {
        if (!att || att.deleted || !att.parentID) continue;
        const list = childrenByParent.get(att.parentID) ?? [];
        list.push(att);
        childrenByParent.set(att.parentID, list);
      }
    }
  } else {
    const active = await getAllActiveItems(z, libraryID);
    for (const item of active) {
      byKey.set(item.key, item);
      if (item.parentID) {
        const list = childrenByParent.get(item.parentID) ?? [];
        list.push(item);
        childrenByParent.set(item.parentID, list);
      }
    }
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  const docs: SourceDoc[] = [];
  const unavailable: Json[] = [];
  for (const key of itemKeys) {
    const item = byKey.get(key);
    if (!item || !(typeof item.isRegularItem === "function" && item.isRegularItem())) {
      let reason = "not_regular_item";
      if (!item) {
        reason = "not_found_or_trashed";
        try {
          const raw = await z.Items.getByLibraryAndKeyAsync(libraryID, key);
          if (raw && raw.deleted) reason = "in_trash";
        } catch {
          reason = "lookup_failed";
        }
      }
      unavailable.push({ itemKey: key, reason });
      continue;
    }
    await ensureItemLoaded(item);
    const children = childrenByParent.get(item.id) ?? [];
    for (const child of children) {
      await ensureItemLoaded(child);
    }
    const pdfs = children.filter((child) => {
      if (!(typeof child.isAttachment === "function" && child.isAttachment())) return false;
      try {
        if (typeof child.isPDFAttachment === "function" && child.isPDFAttachment()) return true;
      } catch {
        // ignore
      }
      return /\.pdf$/i.test(String(child.attachmentFilename ?? ""));
    });
    const collected: Array<{ attachmentKey: string; annotation: Json }> = [];
    for (const pdf of pdfs) {
      let annotations: any[] = [];
      try {
        annotations = typeof pdf.getAnnotations === "function" ? pdf.getAnnotations() : [];
      } catch {
        annotations = [];
      }
      if (!Array.isArray(annotations)) annotations = [];
      for (const annotation of annotations) {
        if (!annotation || typeof annotation.isAnnotation === "function" && !annotation.isAnnotation()) {
          continue;
        }
        await ensureItemLoaded(annotation);
        if (typeof annotation.key !== "string" || !annotation.key) continue;
        const row = readAnnotation(annotation);
        if (!types.includes(row.type)) continue;
        if (colorFilter && !colorFilter.hexes.includes(row.color)) continue;
        collected.push({ attachmentKey: pdf.key, annotation: row });
      }
    }
    sortAnnotations(collected);
    const content = renderPaperVaultDocument({
      item,
      annotations: collected,
      colors: colorFilter ? colorFilter.names.slice().sort() : null,
      types,
      librarySegment: libSegment,
    });
    let title = "";
    try {
      title = String(item.getField("title") ?? "");
    } catch {
      title = "";
    }
    const encoded = new TextEncoder().encode(content);
    docs.push({
      itemKey: key,
      title,
      content,
      digest: sha256Hex(encoded),
      bytes: encoded.length,
      annotationCount: collected.length,
      attachmentKeys: pdfs.map((pdf) => pdf.key),
    });
  }
  return { docs, unavailable };
}

// ---------------------------------------------------------------------------
// Plan / preview
// ---------------------------------------------------------------------------

type ExistingProbe =
  | { exists: false }
  | {
      exists: true;
      type: string;
      reparsePoint: boolean;
      entityId: string | null;
      sha256: string | null;
      bytes: number | null;
      content: string | null;
    };

function toBytes(value: any): Uint8Array | null {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (typeof value === "object" && typeof value.length === "number") {
    try {
      return Uint8Array.from(value);
    } catch {
      return null;
    }
  }
  return null;
}

async function readExistingFile(path: string): Promise<ExistingProbe> {
  const k = getWin32Kernel();
  if (k) {
    const opened = win32OpenTargetReadLock(k, path);
    if (opened.status === "absent") return { exists: false };
    if (opened.status === "unreadable") {
      return {
        exists: true,
        type: "unreadable",
        reparsePoint: false,
        entityId: null,
        sha256: null,
        bytes: null,
        content: null,
      };
    }
    try {
      const st = opened.probe;
      if (st.reparsePoint || st.type === "symbolic") {
        return {
          exists: true,
          type: "symbolic",
          reparsePoint: true,
          entityId: null,
          sha256: null,
          bytes: null,
          content: null,
        };
      }
      if (st.type !== "regular") {
        return {
          exists: true,
          type: st.type ?? "other",
          reparsePoint: false,
          entityId: st.entityId,
          sha256: null,
          bytes: null,
          content: null,
        };
      }
      const bytes = win32ReadHandleBytes(k, opened.handle, st.size);
      if (!bytes) {
        return {
          exists: true,
          type: "unreadable",
          reparsePoint: false,
          entityId: st.entityId,
          sha256: null,
          bytes: null,
          content: null,
        };
      }
      return {
        exists: true,
        type: "regular",
        reparsePoint: false,
        entityId: st.entityId,
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
        content: new TextDecoder("utf-8").decode(bytes),
      };
    } finally {
      closeWin32Handle(k, opened.handle);
    }
  }
  const api = io();
  let st: PathProbe;
  try {
    st = await probePathIdentity(path);
  } catch {
    return {
      exists: true,
      type: "unreadable",
      reparsePoint: false,
      entityId: null,
      sha256: null,
      bytes: null,
      content: null,
    };
  }
  if (!st.exists) return { exists: false };
  if (st.reparsePoint || st.type === "symbolic") {
    return {
      exists: true,
      type: "symbolic",
      reparsePoint: true,
      entityId: null,
      sha256: null,
      bytes: null,
      content: null,
    };
  }
  if (st.type !== "regular") {
    return {
      exists: true,
      type: st.type ?? "other",
      reparsePoint: false,
      entityId: st.entityId,
      sha256: null,
      bytes: null,
      content: null,
    };
  }
  try {
    const bytes = toBytes(await api.read(path));
    if (!bytes || (st.size !== null && bytes.length !== st.size)) {
      return {
        exists: true,
        type: "unreadable",
        reparsePoint: false,
        entityId: st.entityId,
        sha256: null,
        bytes: null,
        content: null,
      };
    }
    return {
      exists: true,
      type: "regular",
      reparsePoint: false,
      entityId: st.entityId,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      content: new TextDecoder("utf-8").decode(bytes),
    };
  } catch {
    return {
      exists: true,
      type: "unreadable",
      reparsePoint: false,
      entityId: st.entityId,
      sha256: null,
      bytes: null,
      content: null,
    };
  }
}

function planPathFor(vault: VaultConfig, itemKey: string, title: string): string {
  return `${EXPORT_SUBDIR}/${itemKey} - ${safeSlug(title)}.md`;
}

type VaultTargetIdentity = {
  version: 2;
  exactPathKey: string;
  rootExisted: boolean;
  rootEntityId: string | null;
  parentEntityId: string | null;
  rootLeaf: string | null;
  subdirExisted: boolean;
  subdirEntityId: string | null;
  identityDigest: string;
};

type VaultRuntimeBinding = {
  exactPathKey: string;
  rootExisted: boolean;
  rootEntityId: string | null;
  subdirExisted: boolean;
  subdirEntityId: string | null;
};

function parentDirectoryOf(rawRoot: string): string {
  const sep = pathSep(rawRoot);
  const idx = rawRoot.lastIndexOf(sep);
  if (idx <= 0) return "/";
  if (idx === 2 && /^[A-Za-z]:/.test(rawRoot)) return rawRoot.slice(0, 3);
  return rawRoot.slice(0, idx);
}

function buildExactPathKey(normalizedRoot: string, probedFinalPath: string | null): string {
  if (probedFinalPath) {
    const trimmed = probedFinalPath.replace(/[\\/]+$/, "");
    if (/^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed.replace(/\//g, "\\");
    return trimmed || "/";
  }
  // Never call .normalize("NFC") or .toLowerCase() here.
  if (/^[A-Za-z]:[\\/]/.test(normalizedRoot)) {
    return normalizedRoot.replace(/\//g, "\\").replace(/\\+$/, "");
  }
  return normalizedRoot.replace(/\/+$/, "") || "/";
}

function computeV2IdentityDigest(id: Omit<VaultTargetIdentity, "identityDigest">): string {
  return sha256Hex(
    new TextEncoder().encode(
      `papervault-root-v${VAULT_ROOT_IDENTITY_VERSION}:` +
        canonicalJson({
          version: 2,
          exactPathKey: id.exactPathKey,
          rootExisted: id.rootExisted,
          rootEntityId: id.rootEntityId,
          parentEntityId: id.parentEntityId,
          rootLeaf: id.rootLeaf,
          subdirExisted: id.subdirExisted,
          subdirEntityId: id.subdirEntityId,
        }),
    ),
  );
}

function computeManifestBucketKey(
  vaultName: string,
  exactPathKey: string,
  rootEntityId: string | null,
): string {
  return sha256Hex(
    new TextEncoder().encode(
      "papervault-bucket-v2:" + canonicalJson({ vaultName, exactPathKey, rootEntityId }),
    ),
  );
}

function sameTargetIdentity(
  current: VaultTargetIdentity,
  expected: VaultTargetIdentity,
  runtime: VaultRuntimeBinding | null = null,
  allowDirCreateBeforeExecute = false,
): boolean {
  const expectedPathKey = runtime?.exactPathKey ?? expected.exactPathKey;
  if (current.exactPathKey !== expectedPathKey) return false;

  const expectedRootExisted = runtime ? runtime.rootExisted : expected.rootExisted;
  const expectedRootEntity = runtime ? runtime.rootEntityId : expected.rootEntityId;
  if (expectedRootExisted || expectedRootEntity) {
    if (!current.rootExisted) return false;
    if (expectedRootEntity && current.rootEntityId !== expectedRootEntity) return false;
    if (expected.parentEntityId && current.parentEntityId !== expected.parentEntityId) return false;
  } else {
    if (current.parentEntityId !== expected.parentEntityId) return false;
    if (!current.rootExisted) {
      if (current.rootLeaf !== expected.rootLeaf) return false;
    } else if (!allowDirCreateBeforeExecute) {
      return false;
    }
  }

  const expectedSubdirExisted = runtime ? runtime.subdirExisted : expected.subdirExisted;
  const expectedSubdirEntity = runtime ? runtime.subdirEntityId : expected.subdirEntityId;
  if (expectedSubdirExisted || expectedSubdirEntity) {
    if (!current.subdirExisted) return false;
    if (expectedSubdirEntity && current.subdirEntityId !== expectedSubdirEntity) return false;
  }

  return true;
}

async function validateVaultRoot(vault: VaultConfig): Promise<VaultTargetIdentity> {
  await assertNoSymlinkComponents(vault.root);
  let st: PathProbe;
  try {
    st = await probePathIdentity(vault.root);
  } catch (err) {
    if ((err as any)?.code === "vault_root_invalid") throw err;
    researchFail("vault_root_invalid", "Vault root cannot be inspected");
  }
  const parent = parentDirectoryOf(vault.root);
  if (parent === vault.root) researchFail("vault_root_invalid", "Vault root parent is invalid");
  let pst: PathProbe;
  try {
    pst = await probePathIdentity(parent);
    if (!pst.exists && !(globalThis as any).Zotero?.isWin && /^[A-Za-z]:[\\/]?$/.test(parent)) {
      const bare = parent.slice(0, 2);
      const slash = bare + "/";
      const alt = await probePathIdentity(slash);
      pst = alt.exists ? alt : await probePathIdentity(bare);
    }
  } catch (err) {
    if ((err as any)?.code === "vault_root_invalid") throw err;
    researchFail("vault_root_invalid", "Vault root parent cannot be inspected");
  }
  if (!pst.exists || pst.reparsePoint || pst.type !== "directory") {
    researchFail("vault_root_invalid", "Vault root parent directory does not exist");
  }

  if (st.exists) {
    if (st.reparsePoint || st.type !== "directory") {
      researchFail("vault_root_invalid", "Vault root is not a directory");
    }
    const subdirPath = joinPath(vault.root, EXPORT_SUBDIR);
    await assertNoSymlinkComponents(subdirPath);
    let subSt: PathProbe;
    try {
      subSt = await probePathIdentity(subdirPath);
    } catch (err) {
      if ((err as any)?.code === "vault_root_invalid") throw err;
      researchFail("vault_root_invalid", "Vault export subdirectory cannot be inspected");
    }
    if (subSt.exists && (subSt.reparsePoint || subSt.type !== "directory")) {
      researchFail("vault_root_invalid", "Vault export subdirectory is not a safe directory");
    }
    const exactPathKey = buildExactPathKey(vault.root, st.finalPath);
    const payload = {
      version: 2 as const,
      exactPathKey,
      rootExisted: true,
      rootEntityId: st.entityId,
      parentEntityId: pst.entityId,
      rootLeaf: null,
      subdirExisted: subSt.exists,
      subdirEntityId: subSt.exists ? subSt.entityId : null,
    };
    return { ...payload, identityDigest: computeV2IdentityDigest(payload) };
  }

  const parentCanonical = buildExactPathKey(parent, pst.finalPath);
  const sep = pathSep(vault.root);
  const leaf = basenameOf(vault.root.replace(/\\/g, "/"));
  const parentBase = parentCanonical === "/" ? "" : parentCanonical;
  const composed = /^[A-Za-z]:\\?$/.test(parentCanonical)
    ? parentCanonical.slice(0, 2) + "\\" + leaf
    : parentBase + (sep === "\\" ? "\\" : "/") + leaf;
  const exactPathKey = buildExactPathKey(composed, null);
  const payload = {
    version: 2 as const,
    exactPathKey,
    rootExisted: false,
    rootEntityId: null,
    parentEntityId: pst.entityId,
    rootLeaf: leaf,
    subdirExisted: false,
    subdirEntityId: null,
  };
  return { ...payload, identityDigest: computeV2IdentityDigest(payload) };
}

async function assertCurrentVaultMatches(
  z: any,
  vaultName: string,
  expectedIdentity: VaultTargetIdentity,
  expectedRuntime: VaultRuntimeBinding | null = null,
  allowDirCreateBeforeExecute = false,
): Promise<{ vault: VaultConfig; currentIdentity: VaultTargetIdentity }> {
  const vaults = loadVaultConfig(z);
  const vault = vaults.find((row) => row.name === vaultName) ?? null;
  if (!vault) {
    researchFail("vault_not_found", "Vault for this job is no longer configured", true, {
      requiresPreview: true,
      actionRequired: "preview",
    });
  }
  const currentIdentity = await validateVaultRoot(vault);
  if (!sameTargetIdentity(currentIdentity, expectedIdentity, expectedRuntime, allowDirCreateBeforeExecute)) {
    researchFail(
      "vault_root_changed",
      "Vault target directory changed since preview/creation; run preview again for the current directory",
      true,
      {
        requiresPreview: true,
        actionRequired: "preview",
        reason: "vault_root_changed",
      },
    );
  }
  return { vault, currentIdentity };
}

function resolveVaultManifestBucket(
  state: ExportState,
  vaultName: string,
  identity: VaultTargetIdentity,
): { bucketKey: string; files: Record<string, Json>; bucketDigest: string } {
  const bucketDigest = computeManifestBucketKey(
    vaultName,
    identity.exactPathKey,
    identity.rootEntityId,
  );
  for (const [key, rawEntry] of Object.entries(state.vaults)) {
    const entry = rawEntry as Json;
    if (!entry || typeof entry !== "object") continue;
    const entryName = typeof entry.vaultName === "string" ? entry.vaultName : key;
    if (
      entryName === vaultName &&
      entry.identityVersion === VAULT_ROOT_IDENTITY_VERSION &&
      entry.bucketDigest === bucketDigest
    ) {
      return { bucketKey: key, files: entry.files ?? {}, bucketDigest };
    }
  }
  const defaultSlot = state.vaults[vaultName] as Json | undefined;
  if (!defaultSlot) {
    return { bucketKey: vaultName, files: {}, bucketDigest };
  }
  const altKey = `${vaultName}@v2_${bucketDigest.slice(0, 16)}`;
  const altSlot = state.vaults[altKey] as Json | undefined;
  const matchedAlt =
    altSlot &&
    altSlot.identityVersion === VAULT_ROOT_IDENTITY_VERSION &&
    altSlot.bucketDigest === bucketDigest;
  return {
    bucketKey: altKey,
    files: matchedAlt ? altSlot.files ?? {} : {},
    bucketDigest,
  };
}

function ensureVaultManifestSlot(
  state: ExportState,
  vaultName: string,
  identity: VaultTargetIdentity,
): { files: Record<string, Json>; bucketDigest: string } {
  const { bucketKey, files, bucketDigest } = resolveVaultManifestBucket(state, vaultName, identity);
  const slot: Json = state.vaults[bucketKey] ?? { files };
  slot.vaultName = vaultName;
  slot.identityVersion = VAULT_ROOT_IDENTITY_VERSION;
  slot.bucketDigest = bucketDigest;
  slot.rootDigest = identity.identityDigest;
  slot.exactPathKey = identity.exactPathKey;
  slot.rootEntityId = identity.rootEntityId;
  slot.files = files;
  state.vaults[bucketKey] = slot as { files: Record<string, Json> };
  return { files: slot.files as Record<string, Json>, bucketDigest };
}

type PlanFile = {
  itemKey: string;
  relativePath: string;
  action: "create" | "update" | "no_change" | "conflict" | "recreate";
  conflictType: string | null;
  sourceDigest: string;
  content: string;
  bytes: number;
  annotationCount: number;
  existingSha256: string | null;
  existingEntityId: string | null;
  existingBytes: number | null;
  manifestSha256: string | null;
  manifestDigest: string | null;
  manifestEntityId?: string | null;
  expectedWrittenSha: string | null;
};

type Plan = {
  vault: VaultConfig;
  vaultRootDigest: string;
  vaultIdentity: VaultTargetIdentity;
  libraryID: number;
  itemKeys: string[];
  colors: string[] | null;
  hexes: string[] | null;
  types: string[];
  files: PlanFile[];
  unavailable: Json[];
  digest: string;
};

const MAX_DIFF_HUNKS = 20;
const MAX_HUNK_LINES = 8;
const MAX_LINE_PREVIEW = 200;

function computeSectionMap(lines: string[]): string[] {
  const sections: string[] = new Array(lines.length).fill("body");
  let current = "body";
  let inFrontmatter = false;
  let lastNonEmpty = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) lastNonEmpty = i;
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line === "---") {
      inFrontmatter = true;
      current = "frontmatter";
      sections[i] = current;
      continue;
    }
    if (inFrontmatter) {
      sections[i] = "frontmatter";
      if (line === "---") inFrontmatter = false;
      continue;
    }
    if (line.startsWith("## 文献信息")) {
      current = "metadata";
    } else if (line.startsWith("## 批注")) {
      current = "annotations_header";
    } else {
      const m = /^### 批注 \d+\b/.exec(line);
      if (m) {
        let annKey: string | null = null;
        for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
          const km = /^- 批注 Key：`([A-Z0-9]{8})`/.exec(lines[j]);
          if (km) {
            annKey = km[1];
            break;
          }
          if (lines[j].startsWith("### 批注 ")) break;
        }
        current = annKey ? `annotation:${annKey}` : "annotation";
      }
    }
    sections[i] = current;
  }
  void lastNonEmpty;
  return sections;
}

function capDiffLines(slice: string[]): { lines: string[]; truncated: boolean } {
  let truncated = slice.length > MAX_HUNK_LINES;
  const lines = slice.slice(0, MAX_HUNK_LINES).map((line) => {
    if (line.length > MAX_LINE_PREVIEW) {
      truncated = true;
      return line.slice(0, MAX_LINE_PREVIEW) + "...";
    }
    return line;
  });
  return { lines, truncated };
}

function buildLineOps(
  a: string[],
  b: string[],
): Array<{ kind: "eq" | "del" | "ins"; aIdx: number; bIdx: number }> {
  const n = a.length;
  const m = b.length;
  if (n * m > 250_000) {
    const ops: Array<{ kind: "eq" | "del" | "ins"; aIdx: number; bIdx: number }> = [];
    for (let i = 0; i < n; i++) ops.push({ kind: "del", aIdx: i, bIdx: 0 });
    for (let j = 0; j < m; j++) ops.push({ kind: "ins", aIdx: n, bIdx: j });
    return ops;
  }
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    const rowOffset = i * width;
    const nextOffset = (i + 1) * width;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[rowOffset + j] = 1 + dp[nextOffset + j + 1];
      } else {
        const down = dp[nextOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }
  const ops: Array<{ kind: "eq" | "del" | "ins"; aIdx: number; bIdx: number }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "eq", aIdx: i, bIdx: j });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ kind: "del", aIdx: i, bIdx: j });
      i++;
    } else {
      ops.push({ kind: "ins", aIdx: i, bIdx: j });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", aIdx: i, bIdx: j });
    i++;
  }
  while (j < m) {
    ops.push({ kind: "ins", aIdx: i, bIdx: j });
    j++;
  }
  return ops;
}

function diffSummary(existing: string | null, proposed: string): Json {
  if (existing === null) return { comparable: false };
  const lineEndingMismatch = existing.includes("\r\n") !== proposed.includes("\r\n");
  const a = existing.replace(/\r\n/g, "\n").split("\n");
  const b = proposed.replace(/\r\n/g, "\n").split("\n");
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const ops = buildLineOps(midA, midB);
  const sectionMap = computeSectionMap(b);

  type RawHunk = {
    existingStart: number;
    existingCount: number;
    proposedStart: number;
    proposedCount: number;
    existingSlice: string[];
    proposedSlice: string[];
  };
  const rawHunks: RawHunk[] = [];
  let cur: RawHunk | null = null;
  for (const op of ops) {
    if (op.kind === "eq") {
      if (cur) {
        rawHunks.push(cur);
        cur = null;
      }
      continue;
    }
    const aPos = prefix + op.aIdx + 1;
    const bPos = prefix + op.bIdx + 1;
    if (!cur) {
      cur = {
        existingStart: aPos,
        existingCount: 0,
        proposedStart: bPos,
        proposedCount: 0,
        existingSlice: [],
        proposedSlice: [],
      };
    }
    if (op.kind === "del") {
      cur.existingCount++;
      cur.existingSlice.push(a[prefix + op.aIdx]);
    } else {
      cur.proposedCount++;
      cur.proposedSlice.push(b[prefix + op.bIdx]);
    }
  }
  if (cur) rawHunks.push(cur);

  const affectedSections: string[] = [];
  const hunks: Json[] = [];
  for (let idx = 0; idx < rawHunks.length; idx++) {
    const rh = rawHunks[idx];
    const pIdx = Math.min(Math.max(rh.proposedStart - 1, 0), Math.max(b.length - 1, 0));
    let section = "body";
    if (rh.proposedCount === 0 && rh.proposedStart > b.length - 1 && b.length > 0) {
      section = "trailing";
    } else if (rh.proposedCount > 0 && rh.proposedStart >= b.length && rh.existingCount >= rh.proposedCount) {
      section = "trailing";
    } else if (sectionMap.length > 0) {
      section = sectionMap[pIdx] ?? "body";
    }
    if (!affectedSections.includes(section)) affectedSections.push(section);
    if (hunks.length < MAX_DIFF_HUNKS) {
      const ex = capDiffLines(rh.existingSlice);
      const pr = capDiffLines(rh.proposedSlice);
      hunks.push({
        existingStart: rh.existingStart,
        existingCount: rh.existingCount,
        proposedStart: rh.proposedStart,
        proposedCount: rh.proposedCount,
        section,
        existingLines: ex.lines,
        proposedLines: pr.lines,
        ...(ex.truncated ? { existingLinesTruncated: true } : {}),
        ...(pr.truncated ? { proposedLinesTruncated: true } : {}),
      });
    }
  }

  const firstDiff =
    rawHunks.length > 0
      ? prefix + 1
      : lineEndingMismatch
        ? 1
        : null;

  return {
    comparable: true,
    existingLines: a.length,
    proposedLines: b.length,
    firstDifferentLine: firstDiff,
    lineDelta: b.length - a.length,
    lineEndingMismatch,
    hunkCount: rawHunks.length,
    truncated: rawHunks.length > MAX_DIFF_HUNKS,
    affectedSections,
    hunks,
  };
}

async function fallbackCapabilityProblem(
  z: any,
  vault: VaultConfig,
  expectedIdentity: VaultTargetIdentity,
  runtime: VaultRuntimeBinding | null,
): Promise<string | null> {
  if (getWin32Kernel()) return null;
  let currentVault: VaultConfig | null = null;
  try {
    const vaults = loadVaultConfig(z);
    currentVault = vaults.find((row) => row.name === vault.name) ?? null;
  } catch {
    return null;
  }
  if (!currentVault || currentVault.root !== vault.root) return null;
  const rootExpected = runtime ? runtime.rootExisted : expectedIdentity.rootExisted;
  const subExpected = runtime ? runtime.subdirExisted : expectedIdentity.subdirExisted;
  let rootSt: PathProbe;
  try {
    rootSt = await probePathIdentity(vault.root);
  } catch {
    return null;
  }
  if (rootExpected && (!rootSt.exists || rootSt.reparsePoint || rootSt.type !== "directory")) {
    return null;
  }
  if (rootSt.exists) {
    if (!hasStrongEntityId(rootSt) || !hasStrongFinalPath(rootSt)) return "entity_identity_unavailable";
    let subSt: PathProbe;
    try {
      subSt = await probePathIdentity(joinPath(vault.root, EXPORT_SUBDIR));
    } catch {
      return null;
    }
    if (subExpected && (!subSt.exists || subSt.reparsePoint || subSt.type !== "directory")) {
      return null;
    }
    if (subSt.exists) {
      if (!hasStrongEntityId(subSt) || !hasStrongFinalPath(subSt)) return "entity_identity_unavailable";
      if (!isDirectChildOfFinalPath(subSt.finalPath, rootSt.finalPath)) return null;
    }
    return null;
  }
  let parentSt: PathProbe;
  try {
    parentSt = await probePathIdentity(parentDirectoryOf(vault.root));
  } catch {
    return null;
  }
  if (!parentSt.exists || parentSt.reparsePoint || parentSt.type !== "directory") return null;
  if (!hasStrongEntityId(parentSt) || !hasStrongFinalPath(parentSt)) return "entity_identity_unavailable";
  return null;
}

async function checkFallbackPreviewCapability(
  vault: VaultConfig,
): Promise<{ ok: true; reason: null } | { ok: false; reason: "entity_identity_unavailable" }> {
  if (getWin32Kernel()) return { ok: true, reason: null };
  try {
    const rootProbe = await probePathIdentity(vault.root);
    if (rootProbe.exists) {
      if (
        rootProbe.reparsePoint ||
        rootProbe.type !== "directory" ||
        !hasStrongEntityId(rootProbe) ||
        !hasStrongFinalPath(rootProbe)
      ) {
        return { ok: false, reason: "entity_identity_unavailable" };
      }
      const subProbe = await probePathIdentity(joinPath(vault.root, EXPORT_SUBDIR));
      if (
        subProbe.exists &&
        (subProbe.reparsePoint ||
          subProbe.type !== "directory" ||
          !hasStrongEntityId(subProbe) ||
          !hasStrongFinalPath(subProbe) ||
          !isDirectChildOfFinalPath(subProbe.finalPath, rootProbe.finalPath))
      ) {
        return { ok: false, reason: "entity_identity_unavailable" };
      }
      return { ok: true, reason: null };
    }
    const parentProbe = await probePathIdentity(parentDirectoryOf(vault.root));
    if (
      !parentProbe.exists ||
      parentProbe.reparsePoint ||
      parentProbe.type !== "directory" ||
      !hasStrongEntityId(parentProbe) ||
      !hasStrongFinalPath(parentProbe)
    ) {
      return { ok: false, reason: "entity_identity_unavailable" };
    }
    return { ok: true, reason: null };
  } catch {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
}

async function computePlan(
  z: any,
  vault: VaultConfig,
  state: ExportState,
  libraryID: number,
  itemKeys: string[],
  colorFilter: { names: string[]; hexes: string[] } | null,
  types: string[],
): Promise<Plan> {
  const vaultIdentity = await validateVaultRoot(vault);
  const rootDigest = vaultIdentity.identityDigest;
  const fallbackCapability = await checkFallbackPreviewCapability(vault);
  const { docs, unavailable } = await buildSourceDocs(
    z,
    libraryID,
    itemKeys,
    colorFilter,
    types,
  );
  const { files: manifest, bucketDigest } = resolveVaultManifestBucket(state, vault.name, vaultIdentity);
  const files: PlanFile[] = [];
  for (const doc of docs) {
    const rawManifest = manifest[`item:${doc.itemKey}`] ?? null;
    const manifestSubdirOk =
      !currentSubdirMismatch(rawManifest, vaultIdentity);
    const existingManifest =
      rawManifest &&
      rawManifest.identityVersion === VAULT_ROOT_IDENTITY_VERSION &&
      rawManifest.bucketDigest === bucketDigest &&
      manifestSubdirOk
        ? rawManifest
        : null;
    const relativePath =
      existingManifest && typeof existingManifest.relativePath === "string"
        ? existingManifest.relativePath
        : planPathFor(vault, doc.itemKey, doc.title);
    if (!relativePath.startsWith(EXPORT_SUBDIR + "/") || relativePath.includes("..")) {
      researchFail("store_corrupt", "PaperVault manifest path is invalid");
    }
    const target = joinPath(vault.root, relativePath);
    const existing = await readExistingFile(target);
    let action: PlanFile["action"];
    let conflictType: string | null = null;
    let manifestEntityId: string | null = null;
    const existingSha = existing.exists ? existing.sha256 : null;
    const manifestSha = existingManifest?.exportedSha256 ?? null;
    const manifestDigest = existingManifest?.sourceDigest ?? null;
    if (existing.exists && existing.type !== "regular") {
      action = "conflict";
      conflictType = "target_not_regular_file";
    } else if (existingManifest) {
      if (!existing.exists) {
        action = fallbackCapability.ok ? "create" : "conflict";
        conflictType = fallbackCapability.ok ? null : fallbackCapability.reason;
      } else if (!fallbackCapability.ok) {
        action = "conflict";
        conflictType = fallbackCapability.reason;
      } else {
        const ownership = evaluateManifestOwnership(
          existingManifest,
          vaultIdentity,
          existing,
          bucketDigest,
          { itemKey: doc.itemKey, relativePath },
        );
        if (!ownership.ok) {
          action = "conflict";
          conflictType = ownership.reason;
        } else {
          manifestEntityId = ownership.manifestEntityId;
          if (ownership.manifestDigest === doc.digest && ownership.baselineSha === doc.digest) {
            action = "no_change";
          } else if (!getWin32Kernel()) {
            action = "conflict";
            conflictType = "overwrite_requires_native_lock";
          } else {
            action = "update";
          }
        }
      }
    } else if (existing.exists) {
      action = "conflict";
      conflictType = "unknown_file";
    } else if (!fallbackCapability.ok) {
      action = "conflict";
      conflictType = fallbackCapability.reason;
    } else {
      action = "create";
    }
    files.push({
      itemKey: doc.itemKey,
      relativePath,
      action,
      conflictType,
      sourceDigest: doc.digest,
      content: doc.content,
      bytes: doc.bytes,
      annotationCount: doc.annotationCount,
      existingSha256: existingSha,
      existingEntityId: existing.exists ? existing.entityId : null,
      existingBytes: existing.exists ? existing.bytes : null,
      manifestSha256: manifestSha,
      manifestDigest,
      manifestEntityId,
      expectedWrittenSha: action === "create" || action === "update" ? doc.digest : null,
    });
  }
  const digest = jsonDigest({
    vault: vault.name,
    vaultRootDigest: rootDigest,
    libraryID,
    colors: colorFilter ? colorFilter.hexes : null,
    types,
    files: files.map((row) => ({
      itemKey: row.itemKey,
      relativePath: row.relativePath,
      action: row.action,
      conflictType: row.conflictType,
      sourceDigest: row.sourceDigest,
      existingSha256: row.existingSha256,
      existingEntityId: row.existingEntityId,
      manifestSha256: row.manifestSha256,
    })),
    unavailable,
  });
  return {
    vault,
    vaultRootDigest: rootDigest,
    vaultIdentity,
    libraryID,
    itemKeys,
    colors: colorFilter ? colorFilter.names.slice().sort() : null,
    hexes: colorFilter ? colorFilter.hexes : null,
    types,
    files,
    unavailable,
    digest,
  };
}

function currentSubdirMismatch(rawManifest: Json | null, identity: VaultTargetIdentity): boolean {
  if (!rawManifest) return false;
  if (
    identity.subdirExisted &&
    typeof rawManifest.subdirEntityId === "string" &&
    rawManifest.subdirEntityId &&
    identity.subdirEntityId &&
    rawManifest.subdirEntityId !== identity.subdirEntityId
  ) {
    return true;
  }
  return false;
}

type ManifestOwnershipResult =
  | { ok: true; manifestEntityId: string; baselineSha: string; manifestDigest: string }
  | { ok: false; reason: string };

function evaluateManifestOwnership(
  rawManifest: Json | null,
  identity: VaultTargetIdentity,
  existing: ExistingProbe,
  bucketDigest: string,
  expected?: { itemKey?: string; relativePath?: string },
): ManifestOwnershipResult {
  if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    return { ok: false, reason: "unknown_file" };
  }
  if (
    rawManifest.identityVersion !== VAULT_ROOT_IDENTITY_VERSION ||
    rawManifest.bucketDigest !== bucketDigest
  ) {
    return { ok: false, reason: "unknown_file" };
  }
  if (currentSubdirMismatch(rawManifest, identity)) {
    return { ok: false, reason: "vault_root_changed" };
  }
  if (expected?.itemKey && rawManifest.itemKey !== expected.itemKey) {
    return { ok: false, reason: "unknown_file" };
  }
  if (expected?.relativePath && rawManifest.relativePath !== expected.relativePath) {
    return { ok: false, reason: "unknown_file" };
  }
  if (!identity.rootExisted || !identity.subdirExisted) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  if (!identity.rootEntityId || !identity.subdirEntityId) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  const manifestRootEntity =
    typeof rawManifest.vaultRootEntityId === "string" && rawManifest.vaultRootEntityId
      ? rawManifest.vaultRootEntityId
      : null;
  const manifestSubdirEntity =
    typeof rawManifest.subdirEntityId === "string" && rawManifest.subdirEntityId
      ? rawManifest.subdirEntityId
      : null;
  if (!manifestRootEntity || !manifestSubdirEntity) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  if (
    manifestRootEntity !== identity.rootEntityId ||
    manifestSubdirEntity !== identity.subdirEntityId
  ) {
    return { ok: false, reason: "vault_root_changed" };
  }
  if (
    typeof rawManifest.vaultRootDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(rawManifest.vaultRootDigest)
  ) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  if (typeof rawManifest.vaultExactPathKey !== "string" || !rawManifest.vaultExactPathKey) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  if (rawManifest.vaultExactPathKey !== identity.exactPathKey) {
    return { ok: false, reason: "vault_root_changed" };
  }
  if (!existing.exists) {
    return { ok: false, reason: "unknown_file" };
  }
  if (existing.reparsePoint || existing.type !== "regular") {
    return { ok: false, reason: "target_not_regular_file" };
  }
  if (!existing.sha256 || !/^[0-9a-f]{64}$/.test(existing.sha256)) {
    return { ok: false, reason: "target_unverifiable_before_write" };
  }
  const manifestSha =
    typeof rawManifest.exportedSha256 === "string" && /^[0-9a-f]{64}$/.test(rawManifest.exportedSha256)
      ? rawManifest.exportedSha256
      : null;
  if (!manifestSha) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  if (existing.sha256 !== manifestSha) {
    return { ok: false, reason: "human_modified" };
  }
  const manifestEntity =
    typeof rawManifest.targetEntityId === "string" && rawManifest.targetEntityId
      ? rawManifest.targetEntityId
      : null;
  if (!manifestEntity || !existing.entityId) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  if (manifestEntity !== existing.entityId) {
    return { ok: false, reason: "target_replaced_before_write" };
  }
  const manifestDigest =
    typeof rawManifest.sourceDigest === "string" && /^[0-9a-f]{64}$/.test(rawManifest.sourceDigest)
      ? rawManifest.sourceDigest
      : null;
  if (!manifestDigest) {
    return { ok: false, reason: "entity_identity_unavailable" };
  }
  return {
    ok: true,
    manifestEntityId: manifestEntity,
    baselineSha: manifestSha,
    manifestDigest,
  };
}

function isHardOwnershipReason(reason: string): boolean {
  return [
    "target_replaced_before_write",
    "entity_identity_unavailable",
    "vault_root_changed",
    "vault_root_invalid",
    "target_not_regular_file",
    "unverified_existing_target",
    "unknown_file",
  ].includes(reason);
}

function planSummary(plan: Plan): Json {
  const counts: Record<string, number> = {
    create: 0,
    update: 0,
    no_change: 0,
    conflict: 0,
  };
  for (const file of plan.files) counts[file.action] = (counts[file.action] ?? 0) + 1;
  return {
    vault: plan.vault.name,
    libraryID: plan.libraryID,
    itemKeys: plan.itemKeys,
    colorFilter: plan.colors,
    annotationTypes: plan.types,
    fileCount: plan.files.length,
    counts,
    unavailableCount: plan.unavailable.length,
    unavailable: plan.unavailable,
    files: plan.files.map((file) => ({
      itemKey: file.itemKey,
      relativePath: file.relativePath,
      action: file.action,
      conflictType: file.conflictType,
      sourceDigest: file.sourceDigest,
      bytes: file.bytes,
      annotationCount: file.annotationCount,
      existingSha256: file.existingSha256,
      manifestSha256: file.manifestSha256,
      conflict: file.action === "conflict"
        ? {
            type: file.conflictType,
            existingSha256: file.existingSha256,
            manifestSha256: file.manifestSha256,
            proposedSha256: file.sourceDigest,
            existingBytes: file.existingBytes,
            proposedBytes: file.bytes,
            diff: diffSummary(file.content, file.content),
          }
        : null,
    })),
    conflicts: plan.files
      .filter((file) => file.action === "conflict")
      .map((file) => ({
        itemKey: file.itemKey,
        relativePath: file.relativePath,
        type: file.conflictType,
        existingSha256: file.existingSha256,
        manifestSha256: file.manifestSha256,
        proposedSha256: file.sourceDigest,
      })),
  };
}

function enrichConflicts(plan: Plan, existingContents: Map<string, string | null>): Json {
  const summary = planSummary(plan);
  const diffByKey = new Map<string, Json>();
  for (const file of summary.files) {
    if (!file.conflict) continue;
    const existingText = existingContents.get(file.itemKey) ?? null;
    const planned = plan.files.find((row) => row.itemKey === file.itemKey);
    const diff = diffSummary(existingText, planned ? planned.content : "");
    file.conflict.diff = diff;
    diffByKey.set(file.itemKey, diff);
  }
  for (const conflict of summary.conflicts) {
    const diff = diffByKey.get(conflict.itemKey);
    if (diff) conflict.diff = diff;
  }
  if (
    plan.files.some(
      (file) => file.action === "conflict" && file.conflictType === "entity_identity_unavailable",
    )
  ) {
    summary.capability = {
      fallbackSafeCreate: false,
      reason: "entity_identity_unavailable",
      recoveryAction: "use_native_ntfs_handle_path_or_host_with_entity_identity_metadata_then_preview_again",
    };
  }
  return summary;
}

async function readConflictContents(z: any, plan: Plan): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  if (!plan.files.some((file) => file.action === "conflict")) return map;
  await assertCurrentVaultMatches(z, plan.vault.name, plan.vaultIdentity, null, true);
  for (const file of plan.files) {
    if (file.action !== "conflict") continue;
    const existing = await readExistingFile(joinPath(plan.vault.root, file.relativePath));
    map.set(file.itemKey, existing.exists ? existing.content : null);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Read handler: papervault
// ---------------------------------------------------------------------------

function requireDigestField(value: unknown, field: string): string {
  if (typeof value !== "string" || !DIGEST_PATTERN.test(value)) {
    researchFail("invalid_request", `${field} must be 32 lowercase hex characters`);
  }
  return value;
}

function parseExportFilter(args: Json): {
  itemKeys: string[];
  colorFilter: { names: string[]; hexes: string[] } | null;
  types: string[];
} {
  if (!hasOwn(args, "itemKeys")) {
    researchFail("invalid_request", "itemKeys is required");
  }
  const itemKeys = parseKeyList(args.itemKeys, "itemKeys", 1, 50);
  const colorFilter = normalizeColorFilter(args.colors);
  const types = normalizeTypeFilter(args.annotationTypes);
  return { itemKeys, colorFilter, types };
}

function validateStoredV2Identity(job: Json): { identity: VaultTargetIdentity; runtime: VaultRuntimeBinding | null } | null {
  if (!hasOwn(job, "vaultIdentity")) return null;
  const raw = job.vaultIdentity;
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    raw.version !== VAULT_ROOT_IDENTITY_VERSION ||
    typeof raw.exactPathKey !== "string" ||
    !raw.exactPathKey ||
    typeof raw.rootExisted !== "boolean" ||
    typeof raw.subdirExisted !== "boolean" ||
    (raw.rootEntityId !== null && typeof raw.rootEntityId !== "string") ||
    (raw.parentEntityId !== null && typeof raw.parentEntityId !== "string") ||
    (raw.rootLeaf !== null && typeof raw.rootLeaf !== "string") ||
    (raw.subdirEntityId !== null && typeof raw.subdirEntityId !== "string") ||
    typeof raw.identityDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.identityDigest)
  ) {
    researchFail("store_corrupt", "Export job target identity metadata is corrupt; run preview again", true, {
      requiresPreview: true,
      actionRequired: "preview",
      jobId: String(job.jobId ?? ""),
    });
  }
  const recomputed = computeV2IdentityDigest({
    version: 2,
    exactPathKey: raw.exactPathKey,
    rootExisted: raw.rootExisted,
    rootEntityId: raw.rootEntityId,
    parentEntityId: raw.parentEntityId,
    rootLeaf: raw.rootLeaf,
    subdirExisted: raw.subdirExisted,
    subdirEntityId: raw.subdirEntityId,
  });
  if (recomputed !== raw.identityDigest || raw.identityDigest !== job.vaultRootDigest) {
    researchFail("store_corrupt", "Export job target identity digest mismatch; run preview again", true, {
      requiresPreview: true,
      actionRequired: "preview",
      jobId: String(job.jobId ?? ""),
    });
  }
  let runtime: VaultRuntimeBinding | null = null;
  if (hasOwn(job, "vaultRuntime") && job.vaultRuntime !== null && job.vaultRuntime !== undefined) {
    const rt = job.vaultRuntime;
    if (
      !rt ||
      typeof rt !== "object" ||
      Array.isArray(rt) ||
      typeof rt.exactPathKey !== "string" ||
      !rt.exactPathKey ||
      typeof rt.rootExisted !== "boolean" ||
      typeof rt.subdirExisted !== "boolean" ||
      (rt.rootEntityId !== null && typeof rt.rootEntityId !== "string") ||
      (rt.subdirEntityId !== null && typeof rt.subdirEntityId !== "string")
    ) {
      researchFail("store_corrupt", "Export job runtime identity is corrupt; run preview again", true, {
        requiresPreview: true,
        actionRequired: "preview",
        jobId: String(job.jobId ?? ""),
      });
    }
    runtime = {
      exactPathKey: rt.exactPathKey,
      rootExisted: rt.rootExisted,
      rootEntityId: rt.rootEntityId,
      subdirExisted: rt.subdirExisted,
      subdirEntityId: rt.subdirEntityId,
    };
  }
  return { identity: raw as VaultTargetIdentity, runtime };
}

async function computeTargetRelationAsync(
  job: Json,
  currentVaults: VaultConfig[] | null,
  configInvalid = false,
): Promise<{ targetRelation: string; targetMatchesCurrent: boolean }> {
  if (configInvalid || !currentVaults) {
    return { targetRelation: "vault_config_invalid", targetMatchesCurrent: false };
  }
  const configured = currentVaults.find((v) => v.name === job.vault) ?? null;
  if (!configured) {
    return { targetRelation: "vault_removed", targetMatchesCurrent: false };
  }
  if (!hasOwn(job, "vaultRootDigest")) {
    return { targetRelation: "legacy_unverified", targetMatchesCurrent: false };
  }
  if (typeof job.vaultRootDigest !== "string" || !/^[0-9a-f]{64}$/.test(job.vaultRootDigest)) {
    return { targetRelation: "store_corrupt", targetMatchesCurrent: false };
  }
  if (!hasOwn(job, "vaultIdentity")) {
    const legacyV1Matches = computeLegacyV1Digest(configured.root) === job.vaultRootDigest;
    return {
      targetRelation: legacyV1Matches ? "legacy_v1_unverified" : "vault_root_changed",
      targetMatchesCurrent: false,
    };
  }
  let parsed: { identity: VaultTargetIdentity; runtime: VaultRuntimeBinding | null } | null = null;
  try {
    parsed = validateStoredV2Identity(job);
  } catch {
    return { targetRelation: "store_corrupt", targetMatchesCurrent: false };
  }
  if (!parsed) {
    return { targetRelation: "store_corrupt", targetMatchesCurrent: false };
  }
  let currentIdentity: VaultTargetIdentity;
  try {
    currentIdentity = await validateVaultRoot(configured);
  } catch {
    return { targetRelation: "vault_root_invalid", targetMatchesCurrent: false };
  }
  const matches = sameTargetIdentity(currentIdentity, parsed.identity, parsed.runtime, false);
  return {
    targetRelation: matches ? "matches_current" : "vault_root_changed",
    targetMatchesCurrent: matches,
  };
}

function tryLoadVaultConfig(z: any): { vaults: VaultConfig[] | null; configInvalid: boolean } {
  try {
    return { vaults: loadVaultConfig(z), configInvalid: false };
  } catch {
    return { vaults: null, configInvalid: true };
  }
}

async function jobSummary(
  job: Json,
  includeFiles: boolean,
  vaultCtx?: { vaults: VaultConfig[] | null; configInvalid: boolean },
): Promise<Json> {
  const counts = { verified: 0, skipped: 0, conflict: 0, failed: 0, pending: 0 };
  for (const file of job.files ?? []) {
    const status = file.status;
    if (hasOwn(counts, status)) counts[status as keyof typeof counts]++;
    else counts.pending++;
  }
  const relation = vaultCtx
    ? await computeTargetRelationAsync(job, vaultCtx.vaults, vaultCtx.configInvalid)
    : undefined;
  const requiresPreview =
    Boolean(job.stopReason) ||
    (relation ? !relation.targetMatchesCurrent : false) ||
    (job.files ?? []).some((file: Json) => Boolean(file?.requiresPreview));
  const out: Json = {
    jobId: job.jobId,
    vault: job.vault,
    libraryID: job.libraryID,
    state: job.state,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    planDigest: job.planDigest,
    idempotencyKey: job.idempotencyKey ?? null,
    targetCount: (job.files ?? []).length,
    counts,
    total: (job.files ?? []).length,
    changed: counts.verified > 0,
    readback: true,
    ...(relation ?? {}),
    ...(job.stoppedEarly ? { stoppedEarly: true, stopReason: job.stopReason } : {}),
    ...(requiresPreview ? { requiresPreview: true, actionRequired: "preview" } : {}),
    ...(Array.isArray(job.preservedTemps) && job.preservedTemps.length > 0
      ? {
          hasLeftoverTemp: true,
          leftoverTempCount: job.preservedTemps.length,
          preservedTemps: job.preservedTemps.slice(),
        }
      : { leftoverTempCount: 0 }),
  };
  if (includeFiles) {
    out.files = (job.files ?? []).slice();
  }
  return out;
}

function findJob(state: ExportState, jobId: string): Json | null {
  return state.jobs.find((job) => job.jobId === jobId) ?? null;
}

export async function handlePaperVault(input: unknown): Promise<Json> {
  const args = assertStrictObject(input, [
    "action",
    "vault",
    "libraryID",
    "libraryRef",
    "itemKeys",
    "colors",
    "annotationTypes",
    "jobId",
    "offset",
    "limit",
  ]);
  const action = (args.action ?? "vaults") as string;
  if (!["vaults", "preview", "status", "results", "jobs"].includes(action)) {
    researchFail("invalid_request", "action must be vaults, preview, status, results or jobs");
  }
  const z = (globalThis as any).Zotero;
  if (action === "vaults") {
    for (const key of Object.keys(args)) {
      if (key !== "action") researchFail("invalid_request", "vaults accepts no other parameters");
    }
    const vaults = loadVaultConfig(z);
    const rows: Json[] = [];
    for (const vault of vaults) {
      let exists = false;
      let isSafeDir = false;
      try {
        await assertNoSymlinkComponents(vault.root);
        const st = await probePathIdentity(vault.root);
        exists = st.exists;
        isSafeDir = st.exists && !st.reparsePoint && st.type === "directory";
      } catch {
        exists = false;
        isSafeDir = false;
      }
      rows.push({
        name: vault.name,
        configured: true,
        rootExists: exists,
        rootIsDirectory: isSafeDir,
      });
    }
    return {
      success: true,
      readOnly: true,
      executed: false,
      networkUsed: false,
      action: "vaults",
      vaults: rows,
      configuredCount: rows.length,
    };
  }
  if (action === "jobs") {
    for (const key of Object.keys(args)) {
      if (key !== "action") researchFail("invalid_request", "jobs accepts no other parameters");
    }
    const state = loadState(z);
    const vaultCtx = tryLoadVaultConfig(z);
    const sortedJobs = state.jobs
      .slice()
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const jobs: Json[] = [];
    for (const job of sortedJobs) {
      jobs.push(await jobSummary(job, false, vaultCtx));
    }
    return {
      success: true,
      readOnly: true,
      executed: false,
      networkUsed: false,
      action: "jobs",
      jobCount: jobs.length,
      jobs,
    };
  }
  if (action === "status" || action === "results") {
    if (!hasOwn(args, "jobId")) researchFail("invalid_request", "jobId is required");
    if (typeof args.jobId !== "string" || !/^[0-9a-f]{16}$/.test(args.jobId)) {
      researchFail("invalid_request", "jobId must be 16 lowercase hex characters");
    }
    const extraKeys = Object.keys(args).filter((key) => !["action", "jobId", "offset", "limit"].includes(key));
    if (extraKeys.length) researchFail("invalid_request", "Unsupported property");
    const state = loadState(z);
    const job = findJob(state, args.jobId);
    if (!job) researchFail("job_not_found", "Export job was not found");
    const vaultCtx = tryLoadVaultConfig(z);
    if (action === "status") {
      if (hasOwn(args, "offset") || hasOwn(args, "limit")) {
        researchFail("invalid_request", "offset/limit apply only to results");
      }
      return {
        success: true,
        readOnly: true,
        executed: false,
        networkUsed: false,
        action: "status",
        job: await jobSummary(job, false, vaultCtx),
      };
    }
    const limit = boundedInt(args.limit, "limit", 1, 200, 50);
    const offset = boundedInt(args.offset, "offset", 0, 1_000_000, 0);
    const allFiles: Json[] = job.files ?? [];
    const page = allFiles.slice(offset, offset + limit);
    return {
      success: true,
      readOnly: true,
      executed: false,
      networkUsed: false,
      action: "results",
      job: await jobSummary(job, false, vaultCtx),
      pagination: {
        offset,
        limit,
        total: allFiles.length,
        nextOffset: offset + page.length < allFiles.length ? offset + page.length : null,
      },
      files: page,
    };
  }
  // preview
  const extra = Object.keys(args).filter(
    (key) =>
      !["action", "vault", "libraryID", "libraryRef", "itemKeys", "colors", "annotationTypes"].includes(key),
  );
  if (extra.length) researchFail("invalid_request", "Unsupported property");
  const libraryID = resolveResearchLibrary(args);
  const vault = requireVault(z, args.vault);
  const filter = parseExportFilter(args);
  const state = loadState(z);
  const plan = await computePlan(
    z,
    vault,
    state,
    libraryID,
    filter.itemKeys,
    filter.colorFilter,
    filter.types,
  );
  const conflictsText = await readConflictContents(z, plan);
  return {
    success: true,
    readOnly: true,
    executed: false,
    networkUsed: false,
    action: "preview",
    mode: "preview",
    vault: vault.name,
    libraryID,
    previewDigest: plan.digest,
    wouldChange: plan.files.some((file) => file.action === "create" || file.action === "update"),
    ...enrichConflicts(plan, conflictsText),
  };
}

// ---------------------------------------------------------------------------
// Write handler: papervault_export
// ---------------------------------------------------------------------------

function errorCode(error: unknown): string {
  const name = (error as any)?.name;
  if (typeof name === "string" && /^[A-Za-z]+$/.test(name)) {
    if (["NotAllowedError", "SecurityError"].includes(name)) return "permission_denied";
    if (["NotFoundError", "FileNotFoundError"].includes(name)) return "not_found";
    if (name === "NoModificationAllowedError") {
      // Gecko IOUtils mode:"create" throws NoModificationAllowedError with
      // NS_ERROR_FILE_ALREADY_EXISTS (0x80520007) when the exclusive target already exists.
      // Only that exact native result code maps to target_exists; other
      // NoModificationAllowedError results remain target_locked/permission failures.
      const nativeResult = Number((error as any)?.result);
      if (nativeResult === 0x80520007) return "target_exists";
      return "target_locked";
    }
    if (name === "InvalidModificationError") {
      return "target_locked";
    }
    if (name === "NoSpaceError" || name === "QuotaExceededError") return "no_space";
    if (name === "NoOverwriteError" || name === "AlreadyExistsError") return "target_exists";
  }
  return "write_failed";
}

type TempFileRecord = {
  version: 1;
  path: string;
  relativeName: string;
  jobId: string;
  itemKey: string;
  vault: string;
  vaultRootDigest: string;
  exactPathKey: string;
  rootEntityId: string | null;
  subdirEntityId: string | null;
  tempEntityId: string | null;
  tempFinalPath: string | null;
  expectedSha256: string;
  bytes: number;
  createdAt: string;
  state: "writing" | "written" | "moved" | "preserved_foreign" | "preserved_unverified" | "cleanup_failed";
};

function recordPreservedTemp(
  job: Json,
  file: Json | null,
  itemKey: string,
  tempPathOrRel: string,
  reason: string,
  expectedSha256: string | null,
): void {
  const norm = String(tempPathOrRel ?? "").replace(/\\/g, "/");
  const leaf = basenameOf(norm);
  const relPath = EXPORT_SUBDIR + "/" + (leaf || "unknown.tmp");
  if (!Array.isArray(job.preservedTemps)) job.preservedTemps = [];
  if (!job.preservedTemps.some((row: Json) => row.relativePath === relPath && row.reason === reason)) {
    job.preservedTemps.push({
      itemKey,
      relativePath: relPath,
      reason,
      expectedSha256,
      recordedAt: new Date().toISOString(),
    });
  }
  if (file) {
    file.leftoverTemp = true;
    file.tempPreservedReason = reason;
  }
}

async function verifyTargetBeforeWrite(
  target: string,
  action: string,
  expectedSha: string | null,
  expectedEntityId: string | null,
): Promise<{
  ok: true;
  current: ExistingProbe;
} | {
  ok: false;
  status: "conflict" | "failed";
  reason: string;
  existingSha256: string | null;
}> {
  const current = await readExistingFile(target);
  const currentSha = current.exists ? current.sha256 : null;
  if (action === "create") {
    if (current.exists) {
      if (current.type === "unreadable") {
        return {
          ok: false,
          status: "failed",
          reason: "target_unverifiable_before_write",
          existingSha256: null,
        };
      }
      return {
        ok: false,
        status: "conflict",
        reason:
          current.reparsePoint || current.type !== "regular"
            ? "target_not_regular_file"
            : "target_appeared_before_write",
        existingSha256: currentSha,
      };
    }
    return { ok: true, current };
  }
  // action === "update"
  if (!expectedSha || !/^[0-9a-f]{64}$/.test(expectedSha)) {
    return {
      ok: false,
      status: "failed",
      reason: "target_unverifiable_before_write",
      existingSha256: null,
    };
  }
  if (!expectedEntityId) {
    return {
      ok: false,
      status: "conflict",
      reason: "entity_identity_unavailable",
      existingSha256: null,
    };
  }
  if (!current.exists) {
    return {
      ok: false,
      status: "conflict",
      reason: "target_removed_before_write",
      existingSha256: null,
    };
  }
  if (current.reparsePoint || (current.type !== "regular" && current.type !== "unreadable")) {
    return {
      ok: false,
      status: "conflict",
      reason: "target_not_regular_file",
      existingSha256: null,
    };
  }
  if (current.type === "unreadable" || !current.sha256) {
    return {
      ok: false,
      status: "failed",
      reason: "target_unverifiable_before_write",
      existingSha256: null,
    };
  }
  if (!current.entityId) {
    return {
      ok: false,
      status: "conflict",
      reason: "entity_identity_unavailable",
      existingSha256: current.sha256,
    };
  }
  if (current.entityId !== expectedEntityId) {
    return {
      ok: false,
      status: "conflict",
      reason: current.sha256 !== expectedSha ? "target_changed_before_write" : "target_replaced_before_write",
      existingSha256: current.sha256,
    };
  }
  if (current.sha256 !== expectedSha) {
    return {
      ok: false,
      status: "conflict",
      reason: "target_changed_before_write",
      existingSha256: current.sha256,
    };
  }
  return { ok: true, current };
}

function isValidTempFileRecord(raw: unknown, job: Json, vaultName: string): raw is TempFileRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Json;
  return (
    r.version === 1 &&
    typeof r.path === "string" &&
    r.path.length > 0 &&
    typeof r.relativeName === "string" &&
    r.jobId === job.jobId &&
    typeof r.itemKey === "string" &&
    r.vault === vaultName &&
    typeof r.vaultRootDigest === "string" &&
    r.vaultRootDigest === job.vaultRootDigest &&
    typeof r.exactPathKey === "string" &&
    r.exactPathKey.length > 0 &&
    (r.rootEntityId === null || typeof r.rootEntityId === "string") &&
    (r.subdirEntityId === null || typeof r.subdirEntityId === "string") &&
    (r.tempEntityId === null || typeof r.tempEntityId === "string") &&
    (r.tempFinalPath === null || typeof r.tempFinalPath === "string") &&
    typeof r.expectedSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(r.expectedSha256)
  );
}

async function verifyTempOwnershipAndRemove(
  z: any,
  vault: VaultConfig,
  expectedIdentity: VaultTargetIdentity,
  job: Json,
  file: Json | null,
  tempRecord: TempFileRecord | null,
  legacyPath: string | null,
  heldWin32?: { k: Win32KernelApi; handle: any; rootHandle?: any; dirHandle?: any } | null,
): Promise<{ cleaned: boolean; reason?: string }> {
  const api = io();
  const targetPath = tempRecord ? tempRecord.path : legacyPath;
  const fallbackItemKey = tempRecord?.itemKey ?? String(file?.itemKey ?? "");
  const fallbackSha = tempRecord?.expectedSha256 ?? null;
  if (!targetPath) return { cleaned: true };

  // Never delete a legacy/unauthenticated temp file that lacks structured ownership metadata.
  if (!tempRecord || !isValidTempFileRecord(tempRecord, job, vault.name)) {
    try {
      const currentVault = await assertCurrentVaultMatches(
        z,
        vault.name,
        expectedIdentity,
        job.vaultRuntime ?? null,
        false,
      );
      if (isOwnedJobTempPath(vault, currentVault.currentIdentity, job, targetPath)) {
        const st = await probePathIdentity(targetPath);
        if (!st.exists) return { cleaned: true };
      }
    } catch {
      // ignore probe errors; fall through to conservative preservation
    }
    recordPreservedTemp(job, file, fallbackItemKey, targetPath, "temp_identity_missing", fallbackSha);
    return { cleaned: false, reason: "temp_identity_missing" };
  }

  // Verify vault, parent root, and ZoteroManager subdirectory entities right now.
  let freshIdentity: VaultTargetIdentity;
  const dir = joinPath(vault.root, EXPORT_SUBDIR);
  try {
    const res = await assertCurrentVaultMatches(
      z,
      vault.name,
      expectedIdentity,
      job.vaultRuntime ?? null,
      false,
    );
    freshIdentity = res.currentIdentity;
    await assertNoSymlinkComponents(dir);
  } catch (err) {
    const code = err instanceof Error && (err as any).code ? String((err as any).code) : "vault_root_changed";
    tempRecord.state = "preserved_foreign";
    recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, code, tempRecord.expectedSha256);
    return { cleaned: false, reason: code };
  }

  if (
    freshIdentity.exactPathKey !== tempRecord.exactPathKey ||
    !freshIdentity.subdirExisted ||
    (tempRecord.rootEntityId !== null && freshIdentity.rootEntityId !== tempRecord.rootEntityId) ||
    (tempRecord.subdirEntityId !== null && freshIdentity.subdirEntityId !== tempRecord.subdirEntityId) ||
    !isOwnedJobTempPath(vault, freshIdentity, job, tempRecord.path)
  ) {
    tempRecord.state = "preserved_foreign";
    recordPreservedTemp(
      job,
      file,
      tempRecord.itemKey,
      tempRecord.path,
      "vault_root_changed",
      tempRecord.expectedSha256,
    );
    return { cleaned: false, reason: "vault_root_changed" };
  }

  const k = getWin32Kernel();
  const hasExclusiveWritingHandle = Boolean(
    k && tempRecord.state === "writing" && heldWin32?.handle && !isInvalidWin32Handle(k, heldWin32.handle),
  );
  if (tempRecord.state !== "written" && !hasExclusiveWritingHandle) {
    tempRecord.state = "preserved_unverified";
    recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_write_unconfirmed", tempRecord.expectedSha256);
    return { cleaned: false, reason: "temp_write_unconfirmed" };
  }

  // Windows native locked-handle path: verify & dispose on an exclusively locked handle (dwShareMode=0)
  // so no external process can swap the file between readback verification and disposition/delete.
  if (k) {
    let ownedRootHandle: any = heldWin32?.rootHandle ?? null;
    let ownedDirHandle: any = heldWin32?.dirHandle ?? null;
    let ownedTempHandle: any = heldWin32?.handle ?? null;
    const mustCloseRoot = !ownedRootHandle;
    const mustCloseDir = !ownedDirHandle;
    const mustCloseTemp = !ownedTempHandle;
    try {
      if (!ownedRootHandle) {
        const openedRoot = win32OpenLockedDirHandle(k, vault.root);
        if (!openedRoot.ok) {
          tempRecord.state = "preserved_foreign";
          recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, openedRoot.code, tempRecord.expectedSha256);
          return { cleaned: false, reason: openedRoot.code };
        }
        ownedRootHandle = openedRoot.handle;
      }
      if (!ownedDirHandle) {
        const openedDir = win32OpenLockedDirHandle(k, dir);
        if (!openedDir.ok) {
          tempRecord.state = "preserved_foreign";
          recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, openedDir.code, tempRecord.expectedSha256);
          return { cleaned: false, reason: openedDir.code };
        }
        ownedDirHandle = openedDir.handle;
      }
      let rootProbeNow: PathProbe;
      let dirProbeNow: PathProbe;
      try {
        rootProbeNow = win32ProbeHandleInfo(k, ownedRootHandle);
        dirProbeNow = win32ProbeHandleInfo(k, ownedDirHandle);
      } catch {
        tempRecord.state = "preserved_foreign";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "vault_root_invalid", tempRecord.expectedSha256);
        return { cleaned: false, reason: "vault_root_invalid" };
      }
      if (
        rootProbeNow.reparsePoint ||
        rootProbeNow.type !== "directory" ||
        dirProbeNow.reparsePoint ||
        dirProbeNow.type !== "directory" ||
        (tempRecord.rootEntityId !== null && rootProbeNow.entityId !== tempRecord.rootEntityId) ||
        (tempRecord.subdirEntityId !== null && dirProbeNow.entityId !== tempRecord.subdirEntityId)
      ) {
        tempRecord.state = "preserved_foreign";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "vault_root_changed", tempRecord.expectedSha256);
        return { cleaned: false, reason: "vault_root_changed" };
      }

      if (!ownedTempHandle || isInvalidWin32Handle(k, ownedTempHandle)) {
        const openedTmp = win32OpenTempExclusive(k, tempRecord.path);
        if (openedTmp.status === "absent") return { cleaned: true };
        if (openedTmp.status === "unreadable") {
          tempRecord.state = "preserved_unverified";
          recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_unreadable", tempRecord.expectedSha256);
          return { cleaned: false, reason: "temp_unreadable" };
        }
        ownedTempHandle = openedTmp.handle;
      }

      let st: PathProbe;
      try {
        st = win32ProbeHandleInfo(k, ownedTempHandle);
      } catch {
        tempRecord.state = "preserved_unverified";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_probe_failed", tempRecord.expectedSha256);
        return { cleaned: false, reason: "temp_probe_failed" };
      }
      if (st.reparsePoint || st.type !== "regular") {
        tempRecord.state = "preserved_foreign";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_not_regular_file", tempRecord.expectedSha256);
        return { cleaned: false, reason: "temp_not_regular_file" };
      }
      if (tempRecord.tempEntityId === null || st.entityId === null) {
        tempRecord.state = "preserved_unverified";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_identity_missing", tempRecord.expectedSha256);
        return { cleaned: false, reason: "temp_identity_missing" };
      }
      if (st.entityId !== tempRecord.tempEntityId) {
        tempRecord.state = "preserved_foreign";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_entity_changed", tempRecord.expectedSha256);
        return { cleaned: false, reason: "temp_entity_changed" };
      }
      if (
        (tempRecord.tempFinalPath && st.finalPath && st.finalPath !== tempRecord.tempFinalPath) ||
        !isSameWinDirParent(st.finalPath, dirProbeNow.finalPath)
      ) {
        tempRecord.state = "preserved_foreign";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_path_mismatch", tempRecord.expectedSha256);
        return { cleaned: false, reason: "temp_path_mismatch" };
      }
      if (!hasExclusiveWritingHandle) {
        const bytes = win32ReadHandleBytes(k, ownedTempHandle, st.size);
        if (!bytes) {
          tempRecord.state = "preserved_unverified";
          recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_unreadable", tempRecord.expectedSha256);
          return { cleaned: false, reason: "temp_unreadable" };
        }
        if (sha256Hex(bytes) !== tempRecord.expectedSha256) {
          tempRecord.state = "preserved_foreign";
          recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "temp_content_changed", tempRecord.expectedSha256);
          return { cleaned: false, reason: "temp_content_changed" };
        }
      }
      if (!win32DisposeLockedHandle(k, ownedTempHandle)) {
        tempRecord.state = "cleanup_failed";
        recordPreservedTemp(job, file, tempRecord.itemKey, tempRecord.path, "cleanup_failed", tempRecord.expectedSha256);
        return { cleaned: false, reason: "cleanup_failed" };
      }
      if (mustCloseTemp) {
        closeWin32Handle(k, ownedTempHandle);
        ownedTempHandle = null;
      }
      return { cleaned: true };
    } finally {
      if (mustCloseTemp && ownedTempHandle) closeWin32Handle(k, ownedTempHandle);
      if (mustCloseDir && ownedDirHandle) closeWin32Handle(k, ownedDirHandle);
      if (mustCloseRoot && ownedRootHandle) closeWin32Handle(k, ownedRootHandle);
    }
  }

  // Non-Windows / IOUtils fallback path cannot hold an exclusive handle across readback and
  // unlink, so temp files are never deleted via unguarded IOUtils.remove (prevents TOCTOU loss).
  tempRecord.state = "preserved_unverified";
  recordPreservedTemp(
    job,
    file,
    tempRecord.itemKey,
    tempRecord.path,
    "temp_unlink_requires_native_lock",
    tempRecord.expectedSha256,
  );
  return { cleaned: false, reason: "temp_unlink_requires_native_lock" };
}

async function writeOneFile(
  z: any,
  state: ExportState,
  vault: VaultConfig,
  expectedIdentity: VaultTargetIdentity,
  job: Json,
  file: Json,
  planFile: PlanFile,
): Promise<{ stoppedReason?: string }> {
  const api = io();
  const runtimeBefore: VaultRuntimeBinding | null = job.vaultRuntime ?? null;
  const capIssueBefore = await fallbackCapabilityProblem(z, vault, expectedIdentity, runtimeBefore);
  if (capIssueBefore) {
    file.status = "failed";
    file.reason = capIssueBefore;
    file.requiresPreview = true;
    file.written = false;
    file.readbackVerified = false;
    return { stoppedReason: capIssueBefore };
  }
  await assertCurrentVaultMatches(
    z,
    vault.name,
    expectedIdentity,
    runtimeBefore,
    runtimeBefore === null,
  );
  const target = joinPath(vault.root, planFile.relativePath);
  const dir = dirnameOf(vault.root, planFile.relativePath);
  try {
    await assertNoSymlinkComponents(dir);
  } catch (linkErr) {
    const code = linkErr instanceof Error && (linkErr as any).code ? String((linkErr as any).code) : "vault_root_invalid";
    file.status = "failed";
    file.reason = code;
    file.requiresPreview = true;
    return { stoppedReason: code };
  }
  if (planFile.action === "update") {
    const manifestEntityForUpdate = planFile.manifestEntityId ?? null;
    const approvedEntityForUpdate = planFile.existingEntityId ?? null;
    if (!getWin32Kernel()) {
      file.status = "conflict";
      file.reason = "overwrite_requires_native_lock";
      file.requiresPreview = true;
      file.written = false;
      file.readbackVerified = false;
      return {};
    }
    if (!manifestEntityForUpdate || !approvedEntityForUpdate) {
      file.status = "conflict";
      file.reason = "entity_identity_unavailable";
      file.requiresPreview = true;
      file.written = false;
      file.readbackVerified = false;
      return { stoppedReason: "entity_identity_unavailable" };
    }
    if (manifestEntityForUpdate !== approvedEntityForUpdate) {
      file.status = "conflict";
      file.reason = "target_replaced_before_write";
      file.requiresPreview = true;
      file.written = false;
      file.readbackVerified = false;
      return { stoppedReason: "target_replaced_before_write" };
    }
  }
  // 1. Pre-write check: target state must still match the user-approved preview baseline.
  const preCheck = await verifyTargetBeforeWrite(
    target,
    planFile.action,
    planFile.existingSha256,
    planFile.existingEntityId,
  );
  if (!preCheck.ok) {
    file.status = preCheck.status;
    file.reason = preCheck.reason;
    file.existingSha256 = preCheck.existingSha256;
    file.requiresPreview = true;
    file.written = false;
    file.readbackVerified = false;
    return isHardOwnershipReason(preCheck.reason) ? { stoppedReason: preCheck.reason } : {};
  }
  const approvedTargetEntityId =
    planFile.action === "update"
      ? planFile.existingEntityId
      : planFile.existingEntityId ?? (preCheck.current.exists ? preCheck.current.entityId : null);

  // 2. Ensure directories (only inside the configured vault).
  const capIssueBeforeDir = await fallbackCapabilityProblem(z, vault, expectedIdentity, job.vaultRuntime ?? null);
  if (capIssueBeforeDir) {
    file.status = "failed";
    file.reason = capIssueBeforeDir;
    file.requiresPreview = true;
    file.written = false;
    file.readbackVerified = false;
    return { stoppedReason: capIssueBeforeDir };
  }
  try {
    await api.makeDirectory(vault.root, { ignoreExisting: true, createAncestors: false });
    await api.makeDirectory(dir, { ignoreExisting: true, createAncestors: true });
  } catch {
    file.status = "failed";
    file.reason = "directory_create_failed";
    return {};
  }
  // Re-check that neither the root nor the subdirectory became a link/junction, and verify/latch entities.
  const capIssueAfterDir = await fallbackCapabilityProblem(z, vault, expectedIdentity, job.vaultRuntime ?? null);
  if (capIssueAfterDir) {
    file.status = "failed";
    file.reason = capIssueAfterDir;
    file.requiresPreview = true;
    file.written = false;
    file.readbackVerified = false;
    return { stoppedReason: capIssueAfterDir };
  }
  let postDirIdentity: VaultTargetIdentity;
  try {
    await assertNoSymlinkComponents(dir);
    postDirIdentity = await validateVaultRoot(vault);
    if (!sameTargetIdentity(postDirIdentity, expectedIdentity, job.vaultRuntime ?? null, true)) {
      file.status = "failed";
      file.reason = "vault_root_changed";
      file.requiresPreview = true;
      return { stoppedReason: "vault_root_changed" };
    }
    if (!job.vaultRuntime) {
      job.vaultRuntime = {
        exactPathKey: postDirIdentity.exactPathKey,
        rootExisted: postDirIdentity.rootExisted,
        rootEntityId: postDirIdentity.rootEntityId,
        subdirExisted: postDirIdentity.subdirExisted,
        subdirEntityId: postDirIdentity.subdirEntityId,
      };
      syncJobToState(z, state, job);
    }
  } catch (err) {
    if ((err as any)?.code === "vault_root_invalid") {
      file.status = "failed";
      file.reason = "vault_root_invalid";
      file.requiresPreview = true;
      return { stoppedReason: "vault_root_invalid" };
    }
    file.status = "failed";
    file.reason = "directory_invalid";
    return {};
  }

  const k = getWin32Kernel();
  let hRoot: any = null;
  let hDir: any = null;
  let hTemp: any = null;

  file.status = "pending";
  file.reason = null;
  let writeError: unknown = null;
  let stoppedReason: string | undefined;
  let commitAttempted = false;
  let preMoveConflict: {
    status: "conflict" | "failed";
    reason: string;
    existingSha256: string | null;
  } | null = null;
  let tempPath = "";
  let tempRecord: TempFileRecord | null = null;

  try {
    if (k) {
      const openedRoot = win32OpenLockedDirHandle(k, vault.root);
      if (!openedRoot.ok) {
        file.status = "failed";
        file.reason = openedRoot.code;
        file.requiresPreview = true;
        return { stoppedReason: openedRoot.code };
      }
      hRoot = openedRoot.handle;
      const openedDir = win32OpenLockedDirHandle(k, dir);
      if (!openedDir.ok) {
        file.status = "failed";
        file.reason = openedDir.code;
        file.requiresPreview = true;
        return { stoppedReason: openedDir.code };
      }
      hDir = openedDir.handle;
      if (
        (postDirIdentity.rootEntityId && openedRoot.probe.entityId !== postDirIdentity.rootEntityId) ||
        (postDirIdentity.subdirEntityId && openedDir.probe.entityId !== postDirIdentity.subdirEntityId) ||
        !isSameWinDirParent(openedDir.probe.finalPath, openedRoot.probe.finalPath)
      ) {
        file.status = "failed";
        file.reason = "vault_root_changed";
        file.requiresPreview = true;
        return { stoppedReason: "vault_root_changed" };
      }
    }

    if (planFile.action === "update" && (!k || !approvedTargetEntityId)) {
      const latestTarget = await readExistingFile(target);
      closeWin32Handle(k, hDir);
      closeWin32Handle(k, hRoot);
      hDir = null;
      hRoot = null;
      file.status = "conflict";
      file.reason = !k ? "overwrite_requires_native_lock" : "entity_identity_unavailable";
      file.existingSha256 = latestTarget.exists ? latestTarget.sha256 : planFile.existingSha256 ?? null;
      file.requiresPreview = true;
      file.written = false;
      file.readbackVerified = false;
      return {};
    }

    const encodedBytes = new TextEncoder().encode(planFile.content);
    if (k) {
      // 3. Create temp file exclusively (never overwriting pre-existing objects) and record full ownership.
      let tempName = "." + basenameOf(planFile.relativePath) + "." + job.jobId + "." + randomHex(4) + ".tmp";
      tempPath = dir + pathSep(vault.root) + tempName;
      tempRecord = {
        version: 1,
        path: tempPath,
        relativeName: tempName,
        jobId: job.jobId,
        itemKey: planFile.itemKey,
        vault: vault.name,
        vaultRootDigest: expectedIdentity.identityDigest,
        exactPathKey: postDirIdentity.exactPathKey,
        rootEntityId: postDirIdentity.rootEntityId,
        subdirEntityId: postDirIdentity.subdirEntityId,
        tempEntityId: null,
        tempFinalPath: null,
        expectedSha256: planFile.sourceDigest,
        bytes: planFile.bytes,
        createdAt: new Date().toISOString(),
        state: "writing",
      };
      job.activeTemp = tempRecord;
      job.activeTempPath = tempPath;
      syncJobToState(z, state, job);

      // Win32 Native Handle Engine: create exclusively with dwShareMode=0 and hold lock through commit or dispose.
      let created = win32CreateExclusiveTemp(k, tempPath);
      if (created.status === "exists") {
        tempName = "." + basenameOf(planFile.relativePath) + "." + job.jobId + "." + randomHex(4) + ".tmp";
        tempPath = dir + pathSep(vault.root) + tempName;
        tempRecord.path = tempPath;
        tempRecord.relativeName = tempName;
        syncJobToState(z, state, job);
        created = win32CreateExclusiveTemp(k, tempPath);
      }
      if (created.status === "exists") {
        file.status = "failed";
        file.reason = "temp_create_conflict";
        recordPreservedTemp(job, file, planFile.itemKey, tempPath, "temp_create_conflict", null);
        job.activeTemp = null;
        job.activeTempPath = null;
        return {};
      }
      if (created.status === "error") {
        if (created.code === "temp_not_regular_file") {
          throw Object.assign(new Error("temp symlink or non-regular"), { name: "TempVerifyError", tempReason: "temp_not_regular_file" });
        }
        throw Object.assign(new Error(created.code), { name: created.code });
      }
      hTemp = created.handle;
      const dirInfo = win32ProbeHandleInfo(k, hDir);
      if (!isSameWinDirParent(created.probe.finalPath, dirInfo.finalPath)) {
        stoppedReason = "vault_root_invalid";
        researchFail("vault_root_invalid", "Temp file resolved outside verified export directory");
      }
      tempRecord.tempEntityId = created.probe.entityId;
      tempRecord.tempFinalPath = created.probe.finalPath;
      if (!win32WriteHandleBytes(k, hTemp, encodedBytes)) {
        throw Object.assign(new Error("win32 temp write failed"), { name: "NoModificationAllowedError" });
      }
      const handleRead = win32ReadHandleBytes(k, hTemp, encodedBytes.length);
      if (!handleRead || sha256Hex(handleRead) !== planFile.sourceDigest) {
        throw Object.assign(new Error("temp verification failed"), { name: "TempVerifyError", tempReason: "temp_content_changed" });
      }
      tempRecord.state = "written";
      syncJobToState(z, state, job);

      // Re-verify vault & handles before target check and synchronous handle-based commit.
      try {
        await assertCurrentVaultMatches(z, vault.name, expectedIdentity, job.vaultRuntime ?? null, false);
        await assertNoSymlinkComponents(dir);
      } catch (rootErr) {
        stoppedReason = rootErr instanceof Error && (rootErr as any).code ? String((rootErr as any).code) : "vault_root_changed";
        throw rootErr;
      }

      const rootNow = win32ProbeHandleInfo(k, hRoot);
      const dirNow = win32ProbeHandleInfo(k, hDir);
      const tmpNow = win32ProbeHandleInfo(k, hTemp);
      if (
        rootNow.reparsePoint ||
        rootNow.type !== "directory" ||
        dirNow.reparsePoint ||
        dirNow.type !== "directory" ||
        (postDirIdentity.rootEntityId && rootNow.entityId !== postDirIdentity.rootEntityId) ||
        (postDirIdentity.subdirEntityId && dirNow.entityId !== postDirIdentity.subdirEntityId)
      ) {
        stoppedReason = "vault_root_changed";
        researchFail("vault_root_changed", "Vault directory changed before commit");
      }
      if (
        tmpNow.reparsePoint ||
        tmpNow.type !== "regular" ||
        (tempRecord.tempEntityId !== null && tmpNow.entityId !== tempRecord.tempEntityId)
      ) {
        throw Object.assign(new Error("temp entity invalid"), { name: "TempVerifyError", tempReason: "temp_entity_changed" });
      }
      const tmpVerifyBytes = win32ReadHandleBytes(k, hTemp, encodedBytes.length);
      if (!tmpVerifyBytes || sha256Hex(tmpVerifyBytes) !== planFile.sourceDigest) {
        throw Object.assign(new Error("temp verification failed"), { name: "TempVerifyError", tempReason: "temp_content_changed" });
      }

      if (planFile.action === "create") {
        const probeTarget = win32ProbeNoFollow(target);
        if (probeTarget.exists) {
          preMoveConflict = {
            status: "conflict",
            reason:
              probeTarget.reparsePoint || probeTarget.type !== "regular"
                ? "target_not_regular_file"
                : "target_appeared_before_write",
            existingSha256: null,
          };
        } else {
          commitAttempted = true;
          const rn = win32RenameLockedHandle(k, hTemp, target, false);
          if (rn.ok) {
            tempRecord.state = "moved";
            closeWin32Handle(k, hTemp);
            hTemp = null;
          } else if (rn.err === WIN32_ERR_FILE_EXISTS || rn.err === WIN32_ERR_ALREADY_EXISTS) {
            commitAttempted = false;
            const latestTarget = await readExistingFile(target);
            const nonRegularTarget = latestTarget.exists && (latestTarget.reparsePoint || latestTarget.type !== "regular");
            preMoveConflict = {
              status: "conflict",
              reason: nonRegularTarget ? "target_not_regular_file" : "target_appeared_before_write",
              existingSha256: latestTarget.exists ? latestTarget.sha256 : null,
            };
          } else {
            throw Object.assign(new Error("win32 rename failed"), {
              name: rn.err === WIN32_ERR_ACCESS_DENIED ? "NotAllowedError" : "NoModificationAllowedError",
            });
          }
        }
      } else {
        // action === "update": lock target with FILE_SHARE_READ, inspect identity + SHA-256 on that handle,
        // close hTarget and IMMEDIATELY rename hTemp via SetFileInformationByHandle synchronously.
        const lockedTarget = win32OpenTargetReadLock(k, target);
        if (lockedTarget.status === "absent") {
          preMoveConflict = { status: "conflict", reason: "target_removed_before_write", existingSha256: null };
        } else if (lockedTarget.status === "unreadable") {
          preMoveConflict = { status: "failed", reason: "target_unverifiable_before_write", existingSha256: null };
        } else {
          let targetReadyForReplace = false;
          let targetBytes: Uint8Array | null = null;
          try {
            const tp = lockedTarget.probe;
            if (tp.reparsePoint || tp.type !== "regular") {
              preMoveConflict = { status: "conflict", reason: "target_not_regular_file", existingSha256: null };
            } else if (!isSameWinDirParent(tp.finalPath, dirNow.finalPath)) {
              stoppedReason = "vault_root_invalid";
              researchFail("vault_root_invalid", "Target resolved outside verified export directory");
            } else {
              targetBytes = win32ReadHandleBytes(k, lockedTarget.handle, tp.size);
              if (!targetBytes || !planFile.existingSha256) {
                preMoveConflict = { status: "failed", reason: "target_unverifiable_before_write", existingSha256: null };
              } else {
                const actualSha = sha256Hex(targetBytes);
                const historicalEntityId = planFile.manifestEntityId ?? null;
                if (
                  !historicalEntityId ||
                  !approvedTargetEntityId ||
                  approvedTargetEntityId !== historicalEntityId ||
                  !tp.entityId
                ) {
                  preMoveConflict = {
                    status: "conflict",
                    reason: "entity_identity_unavailable",
                    existingSha256: actualSha,
                  };
                } else if (tp.entityId !== historicalEntityId) {
                  preMoveConflict = {
                    status: "conflict",
                    reason: actualSha !== planFile.existingSha256 ? "target_changed_before_write" : "target_replaced_before_write",
                    existingSha256: actualSha,
                  };
                } else if (actualSha !== planFile.existingSha256) {
                  preMoveConflict = {
                    status: "conflict",
                    reason: "target_changed_before_write",
                    existingSha256: actualSha,
                  };
                } else {
                  targetReadyForReplace = true;
                }
              }
            }
          } finally {
            closeWin32Handle(k, lockedTarget.handle);
          }
          if (targetReadyForReplace) {
            commitAttempted = true;
            const rn = win32RenameLockedHandle(k, hTemp, target, true);
            if (rn.ok) {
              tempRecord.state = "moved";
              closeWin32Handle(k, hTemp);
              hTemp = null;
            } else {
              throw Object.assign(new Error("win32 rename replace failed"), {
                name: rn.err === WIN32_ERR_ACCESS_DENIED ? "NotAllowedError" : "NoModificationAllowedError",
              });
            }
          }
        }
      }
    } else {
      // Never promote a mutable path without a native handle. The only permitted
      // fallback is exclusive creation from the bytes confirmed by the user.
      if (planFile.action !== "create" || sha256Hex(encodedBytes) !== planFile.sourceDigest) {
        file.status = "failed";
        file.reason = "source_changed_requires_preview";
        file.requiresPreview = true;
        return {};
      }
      const capIssueBeforeCommit = await fallbackCapabilityProblem(
        z,
        vault,
        expectedIdentity,
        job.vaultRuntime ?? null,
      );
      if (capIssueBeforeCommit) {
        file.status = "failed";
        file.reason = capIssueBeforeCommit;
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        return { stoppedReason: capIssueBeforeCommit };
      }
      await assertCurrentVaultMatches(z, vault.name, expectedIdentity, job.vaultRuntime ?? null, false);
      await assertNoSymlinkComponents(dir);
      const preProof = await captureFallbackPostWriteProof(
        z,
        vault,
        expectedIdentity,
        job,
        dir,
        target,
        "absent",
        true,
      );
      if (!preProof.ok) {
        if (preProof.conflict) {
          let conflictSha: string | null = null;
          try {
            const existingNow = await readExistingFile(target);
            conflictSha = existingNow.exists ? existingNow.sha256 ?? null : null;
          } catch {
            conflictSha = null;
          }
          file.status = "conflict";
          file.reason = preProof.reason;
          file.existingSha256 = conflictSha;
          file.requiresPreview = true;
          file.written = false;
          file.readbackVerified = false;
          return {};
        }
        file.status = "failed";
        file.reason = preProof.reason;
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        return { stoppedReason: preProof.reason };
      }
      commitAttempted = true;
      await api.write(target, encodedBytes, { mode: "create" });
    }
  } catch (error) {
    writeError = error;
  }

  // Fallback (no native handle) has no kernel directory binding around the write syscall.
  // Re-prove the configured vault, directory chain, identities and target location AFTER the
  // write returns and BEFORE read-back / verified / manifest commit. Any mismatch stops the
  // job without claiming ownership of a disputed file, deleting it or advancing the manifest.
  let fallbackProof: FallbackProof | null = null;
  if (!k && commitAttempted && !stoppedReason) {
    const postProof = await captureFallbackPostWriteProof(
      z,
      vault,
      expectedIdentity,
      job,
      dir,
      target,
      writeError === null ? "present" : "any",
      writeError === null,
    );
    if (!postProof.ok) {
      stoppedReason = postProof.reason;
    } else {
      fallbackProof = postProof.proof;
    }
  }

  // Safely clean up temp file ONLY if ownership, directory entity, file entity, and SHA-256 all verify; otherwise preserve.
  try {
    if (tempRecord && tempRecord.state !== "moved") {
      const heldWin32 = k && hTemp ? { k, handle: hTemp, rootHandle: hRoot, dirHandle: hDir } : null;
      const cleanRes = await verifyTempOwnershipAndRemove(
        z,
        vault,
        expectedIdentity,
        job,
        file,
        tempRecord,
        tempPath,
        heldWin32,
      );
      if (
        !stoppedReason &&
        !cleanRes.cleaned &&
        (cleanRes.reason === "vault_root_changed" ||
          cleanRes.reason === "vault_root_invalid" ||
          cleanRes.reason === "vault_not_found")
      ) {
        stoppedReason = cleanRes.reason;
      }
    }
  } finally {
    closeWin32Handle(k, hTemp);
    closeWin32Handle(k, hDir);
    closeWin32Handle(k, hRoot);
    hTemp = null;
    hDir = null;
    hRoot = null;
  }
  job.activeTemp = null;
  job.activeTempPath = null;

  if (preMoveConflict) {
    file.status = preMoveConflict.status;
    file.reason = preMoveConflict.reason;
    file.existingSha256 = preMoveConflict.existingSha256;
    file.requiresPreview = true;
    file.written = false;
    file.readbackVerified = false;
    return isHardOwnershipReason(preMoveConflict.reason)
      ? { stoppedReason: preMoveConflict.reason }
      : {};
  }
  if (stoppedReason) {
    file.status = "failed";
    file.reason = stoppedReason;
    file.requiresPreview = true;
    file.written = false;
    file.readbackVerified = false;
    return { stoppedReason };
  }
  if (!commitAttempted) {
    file.status = "failed";
    if ((writeError as any)?.name === "NoOverwriteError") {
      file.reason = "temp_create_conflict";
    } else if ((writeError as any)?.name === "TempVerifyError") {
      file.reason = typeof (writeError as any)?.tempReason === "string"
        ? (writeError as any).tempReason
        : "temp_verification_failed";
      file.requiresPreview = true;
    } else {
      file.reason = writeError ? errorCode(writeError) : "write_failed";
    }
    file.written = false;
    file.readbackVerified = false;
    return {};
  }

  // 4. Independent read-back decides the outcome (covers "write succeeded but response lost",
  // while never misclassifying NoOverwriteError / target_exists from a concurrent create race as success).
  let readback: ExistingProbe;
  const isOverwriteRace = Boolean(
    writeError &&
      ((writeError as any)?.name === "NoOverwriteError" ||
        errorCode(writeError) === "target_exists"),
  );
  if (!k && commitAttempted && writeError === null) {
    // Fallback path has no kernel directory binding. Require strict identity/path proof
    // before the byte read, during the read, and after it, all anchored to the post-write proof.
    if (!fallbackProof) {
      file.status = "failed";
      file.reason = "entity_identity_unavailable";
      file.requiresPreview = true;
      file.written = false;
      file.readbackVerified = false;
      return { stoppedReason: "entity_identity_unavailable" };
    }
    const verified = await verifyFallbackTarget(
      z,
      vault,
      expectedIdentity,
      job,
      dir,
      target,
      planFile.sourceDigest,
      api,
      fallbackProof,
    );
    if (!verified.ok) {
      let conflictSha: string | null = null;
      if (verified.status === "conflict") {
        try {
          const existingNow = await readExistingFile(target);
          conflictSha = existingNow.exists ? existingNow.sha256 ?? null : null;
        } catch {
          conflictSha = null;
        }
      }
      file.status = verified.status;
      file.reason = verified.reason;
      file.existingSha256 = conflictSha;
      file.requiresPreview = true;
      file.written = false;
      file.readbackVerified = false;
      return { stoppedReason: verified.reason };
    }
    readback = {
      exists: true,
      type: "regular",
      reparsePoint: false,
      entityId: verified.proof.targetEntityId,
      sha256: sha256Hex(verified.bytes),
      bytes: verified.bytes.length,
      content: new TextDecoder("utf-8").decode(verified.bytes),
    };
  } else {
    try {
      readback = await readExistingFile(target);
    } catch {
      readback = { exists: false };
    }
  }
  if ((k || !writeError) && !isOverwriteRace && readback.exists && readback.type === "regular" && readback.sha256 === planFile.sourceDigest) {
    file.status = "verified";
    file.reason = null;
    file.written = true;
    file.readbackVerified = true;
    file.sha256 = planFile.sourceDigest;
    file.bytes = planFile.bytes;
    file.existingSha256 = planFile.sourceDigest;
    file.writtenEntityId = readback.entityId ?? null;
    const vaultState = ensureVaultManifestSlot(state, vault.name, postDirIdentity);
    if (Object.keys(vaultState.files).length >= MAX_FILES_PER_VAULT && !vaultState.files[`item:${planFile.itemKey}`]) {
      file.status = "failed";
      file.reason = "vault_manifest_capacity_exceeded";
      return {};
    }
    const manifestEntry = {
      itemKey: planFile.itemKey,
      relativePath: planFile.relativePath,
      identityVersion: VAULT_ROOT_IDENTITY_VERSION,
      bucketDigest: vaultState.bucketDigest,
      vaultRootDigest: expectedIdentity.identityDigest,
      vaultExactPathKey: postDirIdentity.exactPathKey,
      vaultRootEntityId: postDirIdentity.rootEntityId,
      subdirEntityId: postDirIdentity.subdirEntityId,
      targetEntityId: readback.entityId ?? null,
      exportedSha256: planFile.sourceDigest,
      sourceDigest: planFile.sourceDigest,
      bytes: planFile.bytes,
      annotationCount: planFile.annotationCount,
      exportedAt: new Date().toISOString(),
      jobId: job.jobId,
    };
    vaultState.files[`item:${planFile.itemKey}`] = manifestEntry;
    syncJobToState(z, state, job, {
      vaultName: vault.name,
      identity: postDirIdentity,
      itemKey: `item:${planFile.itemKey}`,
      entry: manifestEntry,
    });
    return {};
  }
  file.status = "failed";
  file.written = false;
  file.readbackVerified = false;
  if (writeError) {
    const code = errorCode(writeError);
    file.reason = code === "target_exists" ? "target_appeared_before_write" : code;
    if (!k) file.requiresPreview = true;
    if (file.reason === "target_appeared_before_write") {
      if (readback.exists) file.status = "conflict";
      file.existingSha256 = readback.exists ? readback.sha256 : null;
      file.requiresPreview = true;
    }
  } else {
    file.reason = "readback_mismatch";
  }
  return {};
}

async function executeJob(z: any, state: ExportState, plan: Plan, idempotencyKey: string | null): Promise<Json> {
  const jobId = randomHex(8);
  const now = new Date().toISOString();
  const files: Json[] = plan.files.map((file) => ({
    itemKey: file.itemKey,
    relativePath: file.relativePath,
    action: file.action,
    status:
      file.action === "conflict" ? "conflict" : file.action === "no_change" ? "skipped" : "pending",
    reason: file.action === "conflict" ? file.conflictType : null,
    sourceDigest: file.sourceDigest,
    sha256: null as string | null,
    existingSha256: file.existingSha256,
    existingEntityId: file.existingEntityId,
    manifestSha256: file.manifestSha256,
    bytes: file.bytes,
    annotationCount: file.annotationCount,
    written: false,
    readbackVerified: false,
  }));
  const job: Json = {
    jobId,
    vault: plan.vault.name,
    vaultRootDigest: plan.vaultRootDigest,
    vaultIdentity: plan.vaultIdentity,
    vaultRuntime: null,
    libraryID: plan.libraryID,
    itemKeys: plan.itemKeys,
    colors: plan.colors,
    colorHexes: plan.hexes,
    annotationTypes: plan.types,
    planDigest: plan.digest,
    idempotencyKey,
    state: "in_progress",
    createdAt: now,
    updatedAt: now,
    files,
    unavailable: plan.unavailable,
  };
  const lockedKeys = acquireTargetLocks(plan.vaultRootDigest, plan.files, jobId);
  const conflictDiffs = new Map<string, Json>();
  activeJobs.add(jobId);
  try {
    for (const planFile of plan.files) {
      if (planFile.action === "conflict") {
        const existing = await readExistingFile(joinPath(plan.vault.root, planFile.relativePath));
        conflictDiffs.set(
          planFile.itemKey,
          diffSummary(existing.exists ? existing.content : null, planFile.content),
        );
      }
    }
    state.jobs.push(job);
    syncJobToState(z, state, job);
    let stoppedReason: string | null = null;
    for (let i = 0; i < plan.files.length; i++) {
      const planFile = plan.files[i];
      const file = files[i];
      if (file.status !== "pending") continue;
      const outerCapIssue = await fallbackCapabilityProblem(
        z,
        plan.vault,
        plan.vaultIdentity,
        job.vaultRuntime ?? null,
      );
      if (outerCapIssue) {
        file.status = "failed";
        file.reason = outerCapIssue;
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        stoppedReason = outerCapIssue;
        for (let j = i + 1; j < files.length; j++) {
          if (files[j].status === "pending") {
            files[j].reason = outerCapIssue;
            files[j].requiresPreview = true;
          }
        }
        break;
      }
      try {
        await assertCurrentVaultMatches(
          z,
          plan.vault.name,
          plan.vaultIdentity,
          job.vaultRuntime ?? null,
          !job.vaultRuntime,
        );
      } catch (err) {
        stoppedReason = err instanceof Error && (err as any).code ? String((err as any).code) : "vault_root_changed";
        for (let j = i; j < files.length; j++) {
          if (files[j].status === "pending") {
            files[j].reason = stoppedReason;
            files[j].requiresPreview = true;
          }
        }
        break;
      }
      try {
        const res = await writeOneFile(z, state, plan.vault, plan.vaultIdentity, job, file, planFile);
        if (res.stoppedReason) {
          stoppedReason = res.stoppedReason;
          for (let j = i + 1; j < files.length; j++) {
            if (files[j].status === "pending") {
              files[j].reason = stoppedReason;
              files[j].requiresPreview = true;
            }
          }
          break;
        }
      } catch (error) {
        file.status = "failed";
        file.reason = error instanceof Error && (error as any).code ? String((error as any).code) : "write_failed";
        if (["vault_root_changed", "vault_not_found", "vault_root_invalid"].includes(file.reason)) {
          stoppedReason = file.reason;
          file.requiresPreview = true;
          for (let j = i + 1; j < files.length; j++) {
            if (files[j].status === "pending") {
              files[j].reason = stoppedReason;
              files[j].requiresPreview = true;
            }
          }
          break;
        }
      }
      if (file.status === "conflict" && !conflictDiffs.has(file.itemKey)) {
        const existing = await readExistingFile(joinPath(plan.vault.root, planFile.relativePath));
        conflictDiffs.set(
          file.itemKey,
          diffSummary(existing.exists ? existing.content : null, planFile.content),
        );
      }
      job.updatedAt = new Date().toISOString();
      syncJobToState(z, state, job);
    }
    const hasFailed = files.some((file) => file.status === "failed");
    const hasPending = files.some((file) => file.status === "pending");
    if (stoppedReason) {
      job.stoppedEarly = true;
      job.stopReason = stoppedReason;
    }
    job.state = hasFailed || hasPending || Boolean(stoppedReason) ? "completed_with_errors" : "completed";
    job.updatedAt = new Date().toISOString();
    delete job.activeTemp;
    delete job.activeTempPath;
    syncJobToState(z, state, job);
  } finally {
    releaseTargetLocks(lockedKeys, jobId);
    activeJobs.delete(jobId);
  }
  const summary = await jobSummary(job, true, tryLoadVaultConfig(z));
  if (conflictDiffs.size > 0 && Array.isArray(summary.files)) {
    for (const file of summary.files) {
      if (file.status === "conflict" && conflictDiffs.has(file.itemKey)) {
        file.diff = conflictDiffs.get(file.itemKey);
      }
    }
  }
  return summary;
}

type NormalizedColorFilter = { names: string[]; hexes: string[] } | null;

function isOwnedJobTempPath(
  vault: VaultConfig,
  identity: VaultTargetIdentity,
  job: Json,
  candidate: unknown,
): candidate is string {
  if (typeof candidate !== "string") return false;
  const candidateSlash = candidate.replace(/\\/g, "/");
  const baseKey = buildExactPathKey(vault.root, null).replace(/\\/g, "/").replace(/\/+$/, "");
  const identityKey = identity.exactPathKey.replace(/\\/g, "/").replace(/\/+$/, "");
  const prefixes = [baseKey + "/" + EXPORT_SUBDIR + "/"];
  if (identityKey !== baseKey) prefixes.push(identityKey + "/" + EXPORT_SUBDIR + "/");
  // When OS native FS proved equivalence (same entityId + finalPath), allow the resolved case spelling too.
  let tmpName: string | null = null;
  for (const prefix of prefixes) {
    if (candidateSlash.startsWith(prefix)) {
      tmpName = candidateSlash.slice(prefix.length);
      break;
    }
  }
  if (tmpName === null) {
    const winDrivePrefix = /^[A-Za-z]:\//.exec(identityKey);
    if (
      winDrivePrefix &&
      identity.rootEntityId &&
      candidateSlash.toLowerCase().startsWith((identityKey + "/" + EXPORT_SUBDIR + "/").toLowerCase())
    ) {
      tmpName = candidateSlash.slice((identityKey + "/" + EXPORT_SUBDIR + "/").length);
    }
  }
  if (!tmpName || tmpName.includes("/") || tmpName.includes("\\") || tmpName.includes("..")) {
    return false;
  }
  const jobId = String(job.jobId ?? "");
  if (!/^[0-9a-f]{16}$/.test(jobId)) return false;
  for (const file of job.files ?? []) {
    if (!file || typeof file.relativePath !== "string") continue;
    const prefix = "." + basenameOf(file.relativePath) + "." + jobId + ".";
    if (tmpName.startsWith(prefix)) {
      const tail = tmpName.slice(prefix.length);
      if (/^[0-9a-f]{8}\.tmp$/.test(tail)) return true;
    }
  }
  return false;
}

function colorFilterFromHexes(hexes: string[] | null): NormalizedColorFilter {
  if (hexes === null) return null;
  const sortedHexes = [...new Set(hexes.map((h) => String(h).toLowerCase()))].sort();
  const names = sortedHexes.map((h) => COLOR_BY_HEX[h] ?? h);
  return { names, hexes: sortedHexes };
}

function computeJobPlanDigest(job: Json, colorHexes: string[] | null, types: string[]): string | null {
  if (
    typeof job.vault !== "string" ||
    !Number.isInteger(job.libraryID) ||
    job.libraryID < 1 ||
    !Array.isArray(job.files) ||
    !Array.isArray(job.unavailable)
  ) {
    return null;
  }
  const files = job.files.map((row: Json) => {
    const action = row?.action;
    const conflictType =
      action === "conflict"
        ? typeof row.conflictType === "string"
          ? row.conflictType
          : typeof row.reason === "string"
            ? row.reason
            : null
        : null;
    const existingSha256 =
      action === "create"
        ? null
        : action === "update" || action === "no_change"
          ? typeof row.manifestSha256 === "string"
            ? row.manifestSha256
            : null
          : typeof row.existingSha256 === "string"
            ? row.existingSha256
            : null;
    return {
      itemKey: row.itemKey,
      relativePath: row.relativePath,
      action,
      conflictType,
      sourceDigest: row.sourceDigest,
      existingSha256,
      ...(hasOwn(row, "existingEntityId") ? { existingEntityId: row.existingEntityId } : {}),
      manifestSha256: row.manifestSha256 ?? null,
    };
  });
  return jsonDigest({
    vault: job.vault,
    ...(hasOwn(job, "vaultRootDigest") ? { vaultRootDigest: job.vaultRootDigest } : {}),
    libraryID: job.libraryID,
    colors: colorHexes,
    types,
    files,
    unavailable: job.unavailable,
  });
}

function normalizeColorFilterStrict(raw: unknown): NormalizedColorFilter {
  if (raw === null) return null;
  if (!Array.isArray(raw)) throw new Error("invalid_colors");
  return normalizeColorFilter(raw);
}

function normalizeTypeFilterStrict(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error("invalid_types");
  return normalizeTypeFilter(raw);
}

function generateSubsets<T>(items: T[], minSize: number, maxSize: number): T[][] {
  const out: T[][] = [];
  const cap = Math.min(maxSize, items.length);
  function dfs(start: number, cur: T[]) {
    if (cur.length >= minSize) out.push(cur.slice());
    if (cur.length >= cap) return;
    for (let i = start; i < items.length; i++) {
      cur.push(items[i]);
      dfs(i + 1, cur);
      cur.pop();
    }
  }
  dfs(0, []);
  return out;
}

function permuteSmall(arr: string[]): string[][] {
  if (arr.length <= 1) return [arr.slice()];
  if (arr.length > 3) return [arr.slice(), arr.slice().reverse()];
  const out: string[][] = [];
  const used = new Array(arr.length).fill(false);
  const cur: string[] = [];
  function bt() {
    if (cur.length === arr.length) {
      out.push(cur.slice());
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      cur.push(arr[i]);
      bt();
      cur.pop();
      used[i] = false;
    }
  }
  bt();
  return out;
}

async function resolveLegacy230Filter(
  z: any,
  job: Json,
): Promise<{ colorFilter: NormalizedColorFilter; types: string[] } | null> {
  const observedHexesSet = new Set<string>();
  const observedTypesSet = new Set<string>();
  try {
    const active = await getAllActiveItems(z, job.libraryID);
    const byKey = new Map<string, any>();
    const childrenByParent = new Map<number, any[]>();
    for (const item of active) {
      byKey.set(item.key, item);
      if (item.parentID) {
        const list = childrenByParent.get(item.parentID) ?? [];
        list.push(item);
        childrenByParent.set(item.parentID, list);
      }
    }
    for (const file of job.files ?? []) {
      const parent = byKey.get(file.itemKey);
      if (!parent) continue;
      for (const child of childrenByParent.get(parent.id) ?? []) {
        if (!(typeof child.isAttachment === "function" && child.isAttachment())) continue;
        let anns: any[] = [];
        try {
          anns = typeof child.getAnnotations === "function" ? child.getAnnotations() : [];
        } catch {
          anns = [];
        }
        if (!Array.isArray(anns)) continue;
        for (const ann of anns) {
          if (!ann) continue;
          const t = String(ann.annotationType ?? "");
          if (ANNOTATION_TYPES.includes(t)) observedTypesSet.add(t);
          const c = String(ann.annotationColor ?? "").toLowerCase();
          if (HEX_COLOR_PATTERN.test(c)) observedHexesSet.add(c);
        }
      }
    }
  } catch {
    // ignore; fall back to standard vocabulary below
  }

  const obsHexes = [...observedHexesSet].sort();
  const obsTypes = [...observedTypesSet].filter((t) => ANNOTATION_TYPES.includes(t));

  // Build ordered candidate type arrays without duplicates
  const typeCandidates: string[][] = [];
  const seenTypeKeys = new Set<string>();
  const addTypeCandidate = (arr: string[]) => {
    const key = arr.join(",");
    if (!seenTypeKeys.has(key)) {
      seenTypeKeys.add(key);
      typeCandidates.push(arr);
    }
  };
  addTypeCandidate(["highlight"]);
  for (const t of obsTypes) addTypeCandidate([t]);
  for (const t of ANNOTATION_TYPES) addTypeCandidate([t]);
  for (const sub of generateSubsets(obsTypes, 2, Math.min(3, obsTypes.length))) {
    for (const perm of permuteSmall(sub)) addTypeCandidate(perm);
  }
  for (const pair of [
    ["highlight", "note"],
    ["note", "highlight"],
    ["highlight", "underline"],
    ["highlight", "note", "underline"],
  ]) {
    addTypeCandidate(pair);
  }

  // Tier 1 color candidates: null, observed singletons/subsets, standard singletons
  const tier1Colors: Array<string[] | null> = [];
  const seenColorKeys = new Set<string>();
  const addColorCandidate = (list: Array<string[] | null>, hexes: string[] | null) => {
    const normalized = hexes === null ? null : [...new Set(hexes)].sort();
    const key = normalized === null ? "NULL" : normalized.join(",");
    if (!seenColorKeys.has(key)) {
      seenColorKeys.add(key);
      list.push(normalized);
    }
  };
  addColorCandidate(tier1Colors, null);
  for (const h of obsHexes) addColorCandidate(tier1Colors, [h]);
  for (const h of Object.values(VAULT_COLOR_MAP)) addColorCandidate(tier1Colors, [h]);
  if (obsHexes.length <= 8) {
    for (const sub of generateSubsets(obsHexes, 2, obsHexes.length)) {
      addColorCandidate(tier1Colors, sub);
    }
  }

  const matches: Array<{ hexes: string[] | null; types: string[] }> = [];
  for (const types of typeCandidates) {
    for (const hexes of tier1Colors) {
      if (computeJobPlanDigest(job, hexes, types) === job.planDigest) {
        matches.push({ hexes, types });
        if (matches.length > 1) return null;
      }
    }
  }
  if (matches.length === 1) {
    return { colorFilter: colorFilterFromHexes(matches[0].hexes), types: matches[0].types };
  }

  // Tier 2: bounded standard color pairs
  const tier2Colors: Array<string[] | null> = [];
  for (const pair of generateSubsets(Object.values(VAULT_COLOR_MAP), 2, 2)) {
    addColorCandidate(tier2Colors, pair);
  }
  let checks = 0;
  for (const types of typeCandidates) {
    for (const hexes of tier2Colors) {
      if (++checks > 2500) break;
      if (computeJobPlanDigest(job, hexes, types) === job.planDigest) {
        matches.push({ hexes, types });
        if (matches.length > 1) return null;
      }
    }
    if (checks > 2500) break;
  }
  if (matches.length === 1) {
    return { colorFilter: colorFilterFromHexes(matches[0].hexes), types: matches[0].types };
  }
  return null;
}

type PreparedResume = {
  vault: VaultConfig;
  vaultIdentity: VaultTargetIdentity;
  currentIdentity: VaultTargetIdentity;
  filter: NormalizedColorFilter;
  types: string[];
  legacyReadbackOnly: boolean;
  isLegacy230: boolean;
};

async function verifyVaultRootForJob(
  z: any,
  job: Json,
): Promise<{ vault: VaultConfig; expectedIdentity: VaultTargetIdentity; currentIdentity: VaultTargetIdentity }> {
  if (!job || typeof job !== "object") {
    researchFail("store_corrupt", "Export job record is invalid", true, {
      requiresPreview: true,
      actionRequired: "preview",
    });
  }
  const jobId = String(job.jobId ?? "");
  const vaults = loadVaultConfig(z);
  const vault = vaults.find((row) => row.name === job.vault) ?? null;
  if (!vault) {
    researchFail("vault_not_found", "Vault for this job is no longer configured", true, {
      requiresPreview: true,
      actionRequired: "preview",
      jobId,
    });
  }
  const currentIdentity = await validateVaultRoot(vault);
  if (!hasOwn(job, "vaultRootDigest")) {
    researchFail(
      "vault_root_unverified",
      "Export job does not bind a verified target vault root directory; run preview again",
      true,
      {
        requiresPreview: true,
        actionRequired: "preview",
        jobId,
        reason: "missing_vault_root_digest",
      },
    );
  }
  if (typeof job.vaultRootDigest !== "string" || !/^[0-9a-f]{64}$/.test(job.vaultRootDigest)) {
    researchFail(
      "store_corrupt",
      "Export job root directory fingerprint is corrupt; run preview again",
      true,
      {
        requiresPreview: true,
        actionRequired: "preview",
        jobId,
        reason: "corrupt_vault_root_digest",
      },
    );
  }
  if (!hasOwn(job, "vaultIdentity")) {
    const legacyV1Matches = computeLegacyV1Digest(vault.root) === job.vaultRootDigest;
    if (!legacyV1Matches) {
      researchFail(
        "vault_root_changed",
        "Legacy job vault root directory changed; run preview again for the current directory",
        true,
        {
          requiresPreview: true,
          actionRequired: "preview",
          jobId,
          reason: "legacy_v1_root_changed",
        },
      );
    }
    researchFail(
      "vault_root_unverified",
      "Legacy v1 root fingerprint lacks exact Unicode, case, and filesystem entity binding; run preview again",
      true,
      {
        requiresPreview: true,
        actionRequired: "preview",
        jobId,
        reason: "legacy_v1_root_unverified",
      },
    );
  }
  const parsed = validateStoredV2Identity(job);
  if (!parsed) {
    researchFail("store_corrupt", "Export job identity metadata is missing", true, {
      requiresPreview: true,
      actionRequired: "preview",
      jobId,
    });
  }
  if (!sameTargetIdentity(currentIdentity, parsed.identity, parsed.runtime, false)) {
    researchFail(
      "vault_root_changed",
      "Vault target directory changed since this job was created; run preview again for the current directory",
      true,
      {
        requiresPreview: true,
        actionRequired: "preview",
        jobId,
        reason: "vault_root_changed",
      },
    );
  }
  return { vault, expectedIdentity: parsed.identity, currentIdentity };
}

async function prepareResumeContext(z: any, job: Json): Promise<PreparedResume> {
  const { vault, expectedIdentity, currentIdentity } = await verifyVaultRootForJob(z, job);
  const jobId = String(job.jobId ?? "");

  if (
    !Number.isInteger(job.libraryID) ||
    job.libraryID < 1 ||
    typeof job.planDigest !== "string" ||
    !DIGEST_PATTERN.test(job.planDigest) ||
    !Array.isArray(job.files) ||
    !Array.isArray(job.unavailable)
  ) {
    researchFail("store_corrupt", "Export job metadata is corrupt; run preview again", true, {
      requiresPreview: true,
      actionRequired: "preview",
      jobId,
    });
  }

  let allPendingMatchedOnDisk = true;
  for (const file of job.files) {
    if (
      !file ||
      typeof file.itemKey !== "string" ||
      !file.itemKey ||
      typeof file.relativePath !== "string" ||
      !file.relativePath.startsWith(EXPORT_SUBDIR + "/") ||
      file.relativePath.includes("..") ||
      file.relativePath.includes("\\") ||
      !["create", "update", "no_change", "conflict", "recreate"].includes(String(file.action)) ||
      typeof file.sourceDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(file.sourceDigest)
    ) {
      researchFail("store_corrupt", "Export job file record is corrupt; run preview again", true, {
        requiresPreview: true,
        actionRequired: "preview",
        jobId,
      });
    }
    if (file.status === "verified" || file.status === "skipped" || file.status === "conflict") {
      continue;
    }
    const target = joinPath(vault.root, file.relativePath);
    const current = await readExistingFile(target);
    if (!(current.exists && current.type === "regular" && current.sha256 === file.sourceDigest)) {
      allPendingMatchedOnDisk = false;
    }
  }

  const hasColors = hasOwn(job, "colors");
  const hasTypes = hasOwn(job, "annotationTypes");
  if (hasColors !== hasTypes) {
    researchFail(
      "job_filter_corrupt",
      "Export job has partial filter metadata; run preview again before exporting",
      true,
      {
        requiresPreview: true,
        actionRequired: "preview",
        jobId,
        reason: "partial_filter_metadata",
      },
    );
  }

  if (hasColors && hasTypes) {
    let filter: NormalizedColorFilter;
    let types: string[];
    try {
      filter = normalizeColorFilterStrict(job.colors);
      types = normalizeTypeFilterStrict(job.annotationTypes);
    } catch {
      researchFail(
        "job_filter_corrupt",
        "Export job has corrupt filter metadata; run preview again before exporting",
        true,
        {
          requiresPreview: true,
          actionRequired: "preview",
          jobId,
          reason: "corrupt_filter_value",
        },
      );
    }
    if (hasOwn(job, "colorHexes")) {
      const expectedHexJson = canonicalJson(filter ? filter.hexes : null);
      const actualHexJson = canonicalJson(Array.isArray(job.colorHexes) ? job.colorHexes.slice().sort() : job.colorHexes === null ? null : "__invalid__");
      if (expectedHexJson !== actualHexJson) {
        researchFail(
          "job_filter_corrupt",
          "Export job color filter metadata is inconsistent; run preview again",
          true,
          {
            requiresPreview: true,
            actionRequired: "preview",
            jobId,
            reason: "corrupt_color_hexes",
          },
        );
      }
    }
    const verifiedDigest = computeJobPlanDigest(job, filter ? filter.hexes : null, types);
    if (verifiedDigest !== job.planDigest) {
      researchFail(
        "job_filter_corrupt",
        "Export job filter metadata does not match planDigest; run preview again",
        true,
        {
          requiresPreview: true,
          actionRequired: "preview",
          jobId,
          reason: "filter_digest_mismatch",
        },
      );
    }
    return { vault, vaultIdentity: expectedIdentity, currentIdentity, filter, types, legacyReadbackOnly: false, isLegacy230: false };
  }

  // Both colors and annotationTypes are absent (unpersisted filter job with verified root identity)
  if (allPendingMatchedOnDisk) {
    return {
      vault,
      vaultIdentity: expectedIdentity,
      currentIdentity,
      filter: null,
      types: [],
      legacyReadbackOnly: true,
      isLegacy230: true,
    };
  }

  const resolved = await resolveLegacy230Filter(z, job);
  if (!resolved) {
    researchFail(
      "resume_filter_unverified",
      "Job did not save original filter scope and cannot be cryptographically verified; run preview again",
      true,
      {
        requiresPreview: true,
        actionRequired: "preview",
        jobId,
        reason: "legacy_filter_unverifiable",
      },
    );
  }
  return {
    vault,
    vaultIdentity: expectedIdentity,
    currentIdentity,
    filter: resolved.colorFilter,
    types: resolved.types,
    legacyReadbackOnly: false,
    isLegacy230: true,
  };
}

async function resumeJob(z: any, state: ExportState, job: Json, preflight?: PreparedResume): Promise<Json> {
  if (activeJobs.has(job.jobId)) {
    researchFail("job_in_progress", "Export job is already running", true);
  }
  if (job.state === "completed" || job.state === "completed_with_errors") {
    await verifyVaultRootForJob(z, job);
    return await jobSummary(job, true, tryLoadVaultConfig(z));
  }
  const ctx = preflight ?? (await prepareResumeContext(z, job));
  const { vault, vaultIdentity, currentIdentity, filter, types, legacyReadbackOnly } = ctx;

  const lockedKeys = acquireTargetLocks(vaultIdentity.identityDigest, job.files ?? [], job.jobId);
  activeJobs.add(job.jobId);
  const conflictDiffs = new Map<string, Json>();
  try {
    if (job.activeTemp || job.activeTempPath) {
      const tempRec = isValidTempFileRecord(job.activeTemp, job, vault.name) ? job.activeTemp : null;
      const legacyTmp = typeof job.activeTempPath === "string" ? job.activeTempPath : null;
      await verifyTempOwnershipAndRemove(z, vault, vaultIdentity, job, null, tempRec, legacyTmp);
    }
    job.activeTemp = null;
    job.activeTempPath = null;
    job.state = "in_progress";
    job.updatedAt = new Date().toISOString();
    const { files: manifest, bucketDigest } = resolveVaultManifestBucket(state, vault.name, currentIdentity);
    let stoppedReason: string | null = null;
    const jobFiles = job.files ?? [];
    const pendingKeys = Array.from(
      new Set<string>(
        jobFiles
          .filter((f: Json) => f.status !== "verified" && f.status !== "skipped" && f.status !== "conflict" && typeof f.itemKey === "string")
          .map((f: Json) => String(f.itemKey)),
      ),
    );
    const docsByKey = new Map<string, SourceDoc>();
    if (!legacyReadbackOnly && pendingKeys.length > 0) {
      const rebuiltAll = await buildSourceDocs(z, job.libraryID, pendingKeys, filter, types);
      for (const d of rebuiltAll.docs) docsByKey.set(d.itemKey, d);
    }
    const win32Available = Boolean(getWin32Kernel());
    for (let i = 0; i < jobFiles.length; i++) {
      const file = jobFiles[i];
      if (file.status === "verified" || file.status === "skipped" || file.status === "conflict") continue;
      const outerCapIssue = await fallbackCapabilityProblem(
        z,
        vault,
        vaultIdentity,
        job.vaultRuntime ?? null,
      );
      if (outerCapIssue) {
        file.status = "failed";
        file.reason = outerCapIssue;
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        stoppedReason = outerCapIssue;
        for (let j = i + 1; j < jobFiles.length; j++) {
          if (jobFiles[j].status === "pending") {
            jobFiles[j].reason = outerCapIssue;
            jobFiles[j].requiresPreview = true;
          }
        }
        syncJobToState(z, state, job);
        break;
      }
      try {
        await assertCurrentVaultMatches(
          z,
          vault.name,
          vaultIdentity,
          job.vaultRuntime ?? null,
          !job.vaultRuntime,
        );
      } catch (err) {
        stoppedReason = err instanceof Error && (err as any).code ? String((err as any).code) : "vault_root_changed";
        for (let j = i; j < jobFiles.length; j++) {
          if (jobFiles[j].status === "pending") {
            jobFiles[j].reason = stoppedReason;
            jobFiles[j].requiresPreview = true;
          }
        }
        break;
      }
      const relPath = String(file.relativePath ?? "");
      if (!relPath.startsWith(EXPORT_SUBDIR + "/") || relPath.includes("..")) {
        file.status = "failed";
        file.reason = "manifest_path_invalid";
        continue;
      }
      const target = joinPath(vault.root, relPath);
      const current = await readExistingFile(target);
      const sourceDigest = String(file.sourceDigest ?? "");
      const currentSha = current.exists ? current.sha256 : null;
      const rawManifest = manifest[`item:${file.itemKey}`] ?? null;
      const manifestSubdirOk = !currentSubdirMismatch(rawManifest, currentIdentity);
      const manifestEntry =
        rawManifest &&
        rawManifest.identityVersion === VAULT_ROOT_IDENTITY_VERSION &&
        rawManifest.bucketDigest === bucketDigest &&
        manifestSubdirOk
          ? rawManifest
          : null;
      const expectedUpdateBaseline =
        typeof file.existingSha256 === "string" && /^[0-9a-f]{64}$/.test(file.existingSha256)
          ? file.existingSha256
          : null;
      const expectedUpdateEntityId =
        typeof file.existingEntityId === "string" && file.existingEntityId
          ? file.existingEntityId
          : null;
      const doc = docsByKey.get(file.itemKey);

      if (
        current.exists &&
        current.type === "regular" &&
        current.sha256 === sourceDigest &&
        file.requiresPreview === true
      ) {
        // Preserve the original disputed reason and stop subsequent writes.
        const reason =
          typeof file.reason === "string" && file.reason ? file.reason : "unresolved_disputed_file";
        file.status = "failed";
        file.reason = reason;
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        stoppedReason = reason;
        for (let j = i + 1; j < jobFiles.length; j++) {
          if (jobFiles[j].status === "pending") {
            jobFiles[j].reason = reason;
            jobFiles[j].requiresPreview = true;
          }
        }
        syncJobToState(z, state, job);
        break;
      }
      if (legacyReadbackOnly) {
        file.status = "failed";
        file.reason = "legacy_filter_unverifiable";
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        saveState(z, state);
        continue;
      }
      if (current.exists && current.type === "regular" && current.sha256 === sourceDigest) {
        // A non-verified task file has no trusted persisted proof that this task created or
        // replaced the target. Never backfill ownership from the bytes read during recovery.
        file.status = "conflict";
        file.reason = "unverified_existing_target";
        file.existingSha256 = currentSha;
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        stoppedReason = "unverified_existing_target";
        if (doc) conflictDiffs.set(file.itemKey, diffSummary(current.content, doc.content));
        for (let j = i + 1; j < jobFiles.length; j++) {
          if (jobFiles[j].status === "pending") {
            jobFiles[j].reason = "unverified_existing_target";
            jobFiles[j].requiresPreview = true;
          }
        }
        syncJobToState(z, state, job);
        break;
      }

      // Never auto-recreate a user-deleted update target!
      if (file.action === "update" && !current.exists) {
        file.status = "conflict";
        file.reason = "target_removed_before_write";
        file.existingSha256 = null;
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        syncJobToState(z, state, job);
        continue;
      }

      let updateOwnership: ManifestOwnershipResult | null = null;
      let updateRejectReason: string | null = null;
      if (file.action === "update" && current.exists) {
        updateOwnership = evaluateManifestOwnership(
          rawManifest,
          currentIdentity,
          current,
          bucketDigest,
          { itemKey: String(file.itemKey), relativePath: relPath },
        );
        if (!updateOwnership.ok) {
          updateRejectReason = updateOwnership.reason;
        } else if (!expectedUpdateBaseline || !expectedUpdateEntityId) {
          updateRejectReason = "entity_identity_unavailable";
        } else if (expectedUpdateEntityId !== updateOwnership.manifestEntityId) {
          updateRejectReason = "target_replaced_before_write";
        } else if (expectedUpdateBaseline !== updateOwnership.baselineSha) {
          updateRejectReason = "human_modified";
        } else if (currentSha !== updateOwnership.baselineSha) {
          updateRejectReason = "human_modified";
        } else if (current.entityId !== updateOwnership.manifestEntityId) {
          updateRejectReason = "target_replaced_before_write";
        }
      }
      const isApprovedUpdate =
        file.action === "update" &&
        current.exists &&
        updateOwnership !== null &&
        updateOwnership.ok &&
        updateRejectReason === null;

      if (file.action === "update" && current.exists && !isApprovedUpdate) {
        const reason = updateRejectReason ?? "human_modified";
        const failedUnverifiable = reason === "target_unverifiable_before_write";
        file.status = failedUnverifiable ? "failed" : "conflict";
        file.reason = reason;
        file.existingSha256 = currentSha;
        if (doc) conflictDiffs.set(file.itemKey, diffSummary(current.content, doc.content));
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        if (isHardOwnershipReason(reason)) {
          stoppedReason = reason;
          for (let j = i + 1; j < jobFiles.length; j++) {
            if (jobFiles[j].status === "pending") {
              jobFiles[j].reason = reason;
              jobFiles[j].requiresPreview = true;
            }
          }
          syncJobToState(z, state, job);
          break;
        }
        syncJobToState(z, state, job);
        continue;
      }

      if (current.exists && !isApprovedUpdate) {
        if (current.type === "unreadable" || !current.sha256) {
          file.status = "failed";
          file.reason = "target_unverifiable_before_write";
          file.existingSha256 = null;
        } else {
          file.status = "conflict";
          file.reason =
            current.reparsePoint || current.type !== "regular"
              ? "target_not_regular_file"
              : manifestEntry || file.action === "update"
                ? "human_modified"
                : "unknown_file";
          file.existingSha256 = currentSha;
          if (doc) conflictDiffs.set(file.itemKey, diffSummary(current.content, doc.content));
        }
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        const hardReason = typeof file.reason === "string" ? file.reason : "";
        if (isHardOwnershipReason(hardReason)) {
          stoppedReason = hardReason;
          for (let j = i + 1; j < jobFiles.length; j++) {
            if (jobFiles[j].status === "pending") {
              jobFiles[j].reason = hardReason;
              jobFiles[j].requiresPreview = true;
            }
          }
          syncJobToState(z, state, job);
          break;
        }
        syncJobToState(z, state, job);
        continue;
      }
      if (isApprovedUpdate && (!win32Available || !(expectedUpdateEntityId ?? current.entityId))) {
        file.status = "conflict";
        file.reason = !win32Available ? "overwrite_requires_native_lock" : "entity_identity_unavailable";
        file.existingSha256 = currentSha;
        if (doc) conflictDiffs.set(file.itemKey, diffSummary(current.exists ? current.content : null, doc.content));
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        syncJobToState(z, state, job);
        continue;
      }
      if (!doc) {
        file.status = "failed";
        file.reason = "source_unavailable";
        syncJobToState(z, state, job);
        continue;
      }
      if (doc.digest !== sourceDigest) {
        // Source changed since original preview: refuse unpreviewed write and preserve original sourceDigest.
        file.status = "failed";
        file.reason = "source_changed_requires_preview";
        file.requiresPreview = true;
        file.written = false;
        file.readbackVerified = false;
        syncJobToState(z, state, job);
        continue;
      }
      const planFile: PlanFile = {
        itemKey: file.itemKey,
        relativePath: relPath,
        action: isApprovedUpdate ? "update" : "create",
        conflictType: null,
        sourceDigest: doc.digest,
        content: doc.content,
        bytes: doc.bytes,
        annotationCount: doc.annotationCount,
        existingSha256: isApprovedUpdate ? expectedUpdateBaseline : null,
        existingEntityId: isApprovedUpdate ? expectedUpdateEntityId : null,
        existingBytes: current.exists ? current.bytes : null,
        manifestSha256:
          isApprovedUpdate && updateOwnership && updateOwnership.ok
            ? updateOwnership.baselineSha
            : manifestEntry?.exportedSha256 ?? null,
        manifestDigest:
          isApprovedUpdate && updateOwnership && updateOwnership.ok
            ? updateOwnership.manifestDigest
            : manifestEntry?.sourceDigest ?? null,
        manifestEntityId:
          isApprovedUpdate && updateOwnership && updateOwnership.ok
            ? updateOwnership.manifestEntityId
            : null,
        expectedWrittenSha: doc.digest,
      };
      file.bytes = doc.bytes;
      file.annotationCount = doc.annotationCount;
      try {
        const res = await writeOneFile(z, state, vault, vaultIdentity, job, file, planFile);
        if (res.stoppedReason) {
          stoppedReason = res.stoppedReason;
          for (let j = i + 1; j < jobFiles.length; j++) {
            if (jobFiles[j].status === "pending") {
              jobFiles[j].reason = stoppedReason;
              jobFiles[j].requiresPreview = true;
            }
          }
          break;
        }
      } catch (error) {
        file.status = "failed";
        file.reason = error instanceof Error && (error as any).code ? String((error as any).code) : "write_failed";
        if (["vault_root_changed", "vault_not_found", "vault_root_invalid"].includes(file.reason)) {
          stoppedReason = file.reason;
          file.requiresPreview = true;
          for (let j = i + 1; j < jobFiles.length; j++) {
            if (jobFiles[j].status === "pending") {
              jobFiles[j].reason = stoppedReason;
              jobFiles[j].requiresPreview = true;
            }
          }
          break;
        }
      }
      if (file.status === "conflict" && !conflictDiffs.has(file.itemKey)) {
        const after = await readExistingFile(target);
        conflictDiffs.set(file.itemKey, diffSummary(after.exists ? after.content : null, doc.content));
      }
      job.updatedAt = new Date().toISOString();
      syncJobToState(z, state, job);
    }
    const hasFailed = jobFiles.some((file: Json) => file.status === "failed");
    const hasPending = jobFiles.some((file: Json) => file.status === "pending");
    if (stoppedReason) {
      job.stoppedEarly = true;
      job.stopReason = stoppedReason;
    }
    job.state = hasFailed || hasPending || Boolean(stoppedReason) ? "completed_with_errors" : "completed";
    job.updatedAt = new Date().toISOString();
    delete job.activeTemp;
    delete job.activeTempPath;
    syncJobToState(z, state, job);
    const summary = await jobSummary(job, true, tryLoadVaultConfig(z));
    if (conflictDiffs.size > 0 && Array.isArray(summary.files)) {
      for (const file of summary.files) {
        if (file.status === "conflict" && conflictDiffs.has(file.itemKey)) {
          file.diff = conflictDiffs.get(file.itemKey);
        }
      }
    }
    return summary;
  } finally {
    releaseTargetLocks(lockedKeys, job.jobId);
    activeJobs.delete(job.jobId);
  }
}

export async function handlePaperVaultExport(input: unknown): Promise<Json> {
  const args = assertStrictObject(input, [
    "action",
    "vault",
    "libraryID",
    "libraryRef",
    "itemKeys",
    "colors",
    "annotationTypes",
    "expectedDigest",
    "idempotencyKey",
    "jobId",
  ]);
  const action = args.action;
  if (action !== "execute" && action !== "resume") {
    researchFail("invalid_request", "action must be execute or resume");
  }
  const z = (globalThis as any).Zotero;
  if (action === "resume") {
    for (const key of Object.keys(args)) {
      if (key !== "action" && key !== "jobId") researchFail("invalid_request", "Unsupported property");
    }
    if (typeof args.jobId !== "string" || !/^[0-9a-f]{16}$/.test(args.jobId)) {
      researchFail("invalid_request", "jobId must be 16 lowercase hex characters");
    }
    const state = loadState(z);
    const job = findJob(state, args.jobId);
    if (!job) researchFail("job_not_found", "Export job was not found");
    const previousState = job.state;
    const result = await resumeJob(z, state, job);
    return {
      ...result,
      success: true,
      readOnly: false,
      executed: previousState !== "completed" && previousState !== "completed_with_errors",
      changed: previousState === "completed" || previousState === "completed_with_errors" ? false : result.changed,
      mode: "resume",
      action: "resume",
      networkUsed: false,
      alreadyExists: previousState === "completed" || previousState === "completed_with_errors",
      job: result,
    };
  }
  if (!hasOwn(args, "expectedDigest")) {
    researchFail("preview_required", "expectedDigest from a fresh preview is required");
  }
  const expectedDigest = requireDigestField(args.expectedDigest, "expectedDigest");
  const extra = Object.keys(args).filter(
    (key) =>
      !["action", "vault", "libraryID", "libraryRef", "itemKeys", "colors", "annotationTypes", "expectedDigest", "idempotencyKey"].includes(key),
  );
  if (extra.length) researchFail("invalid_request", "Unsupported property");
  let idempotencyKey: string | null = null;
  if (hasOwn(args, "idempotencyKey")) {
    if (typeof args.idempotencyKey !== "string" || !IDEMPOTENCY_PATTERN.test(args.idempotencyKey)) {
      researchFail("invalid_request", "idempotencyKey must be 8-64 safe characters");
    }
    idempotencyKey = args.idempotencyKey;
  }
  const libraryID = resolveResearchLibrary(args);
  const vault = requireVault(z, args.vault);
  const filter = parseExportFilter(args);
  const state = loadState(z);

  if (idempotencyKey) {
    const existing = state.jobs.find(
      (job) => job.vault === vault.name && job.idempotencyKey === idempotencyKey,
    );
    if (existing) {
      if (activeJobs.has(existing.jobId)) {
        researchFail("job_in_progress", "Export job with this idempotencyKey is already running", true);
      }
      if (existing.planDigest !== expectedDigest || existing.libraryID !== libraryID) {
        researchFail("idempotency_conflict", "idempotencyKey was already used with different export parameters");
      }
      const existingKeys = Array.isArray(existing.itemKeys)
        ? existing.itemKeys
        : [
            ...(existing.files ?? []).map((f: Json) => f.itemKey),
            ...(existing.unavailable ?? []).map((u: Json) => u.itemKey),
          ];
      if (canonicalJson(existingKeys.slice().sort()) !== canonicalJson(filter.itemKeys.slice().sort())) {
        researchFail("idempotency_conflict", "idempotencyKey was already used with different itemKeys");
      }
      await verifyVaultRootForJob(z, existing);
      if (existing.state === "completed" || existing.state === "completed_with_errors") {
        const reqHex = filter.colorFilter ? filter.colorFilter.hexes : null;
        if (hasOwn(existing, "colors") && hasOwn(existing, "annotationTypes")) {
          let exHex: string[] | null = null;
          let exTypes: string[] = [];
          try {
            const ef = normalizeColorFilterStrict(existing.colors);
            exHex = ef ? ef.hexes : null;
            exTypes = normalizeTypeFilterStrict(existing.annotationTypes);
          } catch {
            researchFail("job_filter_corrupt", "Existing job has corrupt filter metadata", true, {
              requiresPreview: true,
              actionRequired: "preview",
              jobId: existing.jobId,
            });
          }
          if (canonicalJson(reqHex) !== canonicalJson(exHex) || canonicalJson(filter.types) !== canonicalJson(exTypes)) {
            researchFail("idempotency_conflict", "idempotencyKey cannot alter original filter parameters");
          }
        } else if (computeJobPlanDigest(existing, reqHex, filter.types) !== existing.planDigest) {
          researchFail("idempotency_conflict", "idempotencyKey cannot alter original filter parameters");
        }
        const summary = await jobSummary(existing, true, tryLoadVaultConfig(z));
        return {
          ...summary,
          success: true,
          readOnly: false,
          executed: false,
          changed: false,
          mode: "execute",
          action: "execute",
          alreadyExists: true,
          idempotentReplay: true,
          networkUsed: false,
          jobId: existing.jobId,
          job: summary,
        };
      }
      const ctx = await prepareResumeContext(z, existing);
      if (!ctx.legacyReadbackOnly) {
        const reqHex = filter.colorFilter ? filter.colorFilter.hexes : null;
        const exHex = ctx.filter ? ctx.filter.hexes : null;
        if (canonicalJson(reqHex) !== canonicalJson(exHex) || canonicalJson(filter.types) !== canonicalJson(ctx.types)) {
          researchFail("idempotency_conflict", "idempotencyKey retry cannot alter original filter parameters");
        }
      }
      const resumed = await resumeJob(z, state, existing, ctx);
      return {
        ...resumed,
        success: true,
        readOnly: false,
        executed: true,
        mode: "execute",
        action: "execute",
        alreadyExists: true,
        resumed: true,
        networkUsed: false,
        jobId: existing.jobId,
        job: resumed,
      };
    }
    const mismatched = state.jobs.find(
      (job) => job.vault === vault.name && job.idempotencyKey !== null && job.idempotencyKey !== idempotencyKey && job.planDigest === expectedDigest && job.state === "in_progress",
    );
    void mismatched;
  }

  const plan = await computePlan(
    z,
    vault,
    state,
    libraryID,
    filter.itemKeys,
    filter.colorFilter,
    filter.types,
  );
  if (plan.digest !== expectedDigest) {
    researchFail("preview_stale", "Preview digest does not match the current state", true, {
      currentDigest: plan.digest,
    });
  }
  const result = await executeJob(z, state, plan, idempotencyKey);
  return {
    ...result,
    success: true,
    readOnly: false,
    executed: true,
    mode: "execute",
    action: "execute",
    alreadyExists: false,
    networkUsed: false,
    jobId: result.jobId,
    job: result,
  };
}

export function paperVaultCanonical(value: unknown): string {
  return canonicalJson(value);
}

/** Read-only summary for research_status; never throws on absent config/store. */
export function describePaperVault(z: any): Json {
  let vaults: string[] = [];
  let configError: string | null = null;
  try {
    vaults = loadVaultConfig(z).map((vault) => vault.name);
  } catch {
    configError = "vault_config_invalid";
  }
  let jobs: Json[] = [];
  let storeError: string | null = null;
  try {
    const state = loadState(z);
    jobs = state.jobs
      .slice()
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 5)
      .map((job) => ({
        jobId: job.jobId,
        state: job.state,
        vault: job.vault,
        targetCount: (job.files ?? []).length,
        updatedAt: job.updatedAt,
      }));
  } catch {
    storeError = "store_corrupt";
  }
  return {
    configuredVaults: vaults,
    configuredCount: vaults.length,
    configError,
    storeError,
    recentJobs: jobs,
    prefKey: PAPERVAULT_PREF_KEY,
    stateKey: PAPERVAULT_STATE_KEY,
  };
}
