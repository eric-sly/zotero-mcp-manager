/**
 * Read-only local library settings and preview-gated whitelist preference
 * writes (library_settings / write_library_settings, M12).
 *
 * Only the 14 evaluated plugin preferences in the fixed table below may be
 * read or changed. Native Zotero.Prefs get/set/clear are the sole preference
 * primitives; no direct preference file, database or network path is used.
 */

type Json = Record<string, any>;
type PreferenceValue = boolean | string | number;

export class LibrarySettingsError extends Error {
  readonly code: string;
  readonly details: Json;

  constructor(code: string, message: string, details: Json = {}) {
    super(message);
    this.name = "LibrarySettingsError";
    this.code = code;
    this.details = details;
  }
}

export function isLibrarySettingsError(
  error: unknown,
): error is LibrarySettingsError {
  return error instanceof LibrarySettingsError;
}

function fail(code: string, message: string, details: Json = {}): never {
  throw new LibrarySettingsError(code, message, details);
}

export const PLUGIN_PREFIX = "extensions.zotero.zotero-mcp-manager.";
const SYNC_AUTO_PREF = "extensions.zotero.sync.autoSync";
const SYNC_STORAGE_PREF = "extensions.zotero.sync.storage.enabled";
const SYNC_GROUP_STORAGE_PREF = "extensions.zotero.sync.storage.groups.enabled";
const DIGEST_PATTERN = /^[0-9a-f]{32}$/;

type PreferenceType = "boolean" | "enum" | "integer";

export interface PreferenceDefinition {
  key: string;
  type: PreferenceType;
  defaultValue: PreferenceValue;
  options?: readonly string[];
  minimum?: number;
  maximum?: number;
}

export const PREFERENCES: readonly PreferenceDefinition[] = [
  {
    key: "content.mode",
    type: "enum",
    defaultValue: "standard",
    options: ["minimal", "preview", "standard", "complete", "custom"],
  },
  { key: "ui.includeMetadata", type: "boolean", defaultValue: true },
  { key: "text.preserveFormatting", type: "boolean", defaultValue: true },
  { key: "text.preserveHeadings", type: "boolean", defaultValue: true },
  { key: "text.preserveLists", type: "boolean", defaultValue: true },
  { key: "text.preserveEmphasis", type: "boolean", defaultValue: false },
  {
    key: "custom.maxContentLength",
    type: "integer",
    defaultValue: 8000,
    minimum: 100,
    maximum: 50000,
  },
  {
    key: "custom.maxAttachments",
    type: "integer",
    defaultValue: 30,
    minimum: 1,
    maximum: 50,
  },
  {
    key: "custom.maxNotes",
    type: "integer",
    defaultValue: 50,
    minimum: 1,
    maximum: 100,
  },
  {
    key: "custom.keywordCount",
    type: "integer",
    defaultValue: 8,
    minimum: 1,
    maximum: 20,
  },
  {
    key: "custom.smartTruncateLength",
    type: "integer",
    defaultValue: 500,
    minimum: 50,
    maximum: 1000,
  },
  {
    key: "custom.searchItemLimit",
    type: "integer",
    defaultValue: 200,
    minimum: 10,
    maximum: 1000,
  },
  {
    key: "custom.maxAnnotationsPerRequest",
    type: "integer",
    defaultValue: 100,
    minimum: 10,
    maximum: 200,
  },
  { key: "custom.enableCompression", type: "boolean", defaultValue: true },
];

const PREFERENCE_BY_KEY = new Map(
  PREFERENCES.map((definition) => [definition.key, definition]),
);
const WRITE_TOP_KEYS = new Set(["action", "changes", "execute", "expectedDigest"]);

function isPlainObject(value: unknown): value is Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function sortUTF16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function safeRead(target: any, property: string): { ok: boolean; value: any } {
  try {
    return { ok: true, value: target[property] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function isCallableObject(value: unknown): boolean {
  return !!value && (typeof value === "object" || typeof value === "function");
}

function readZotero(): any {
  const z = (globalThis as any).Zotero;
  if (!isCallableObject(z)) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return z;
}

function readApiObject(z: any, property: string): any {
  const read = safeRead(z, property);
  if (!read.ok || !isCallableObject(read.value)) {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return read.value;
}

function requireFunction(target: any, property: string): (...args: any[]) => any {
  const read = safeRead(target, property);
  if (!read.ok || typeof read.value !== "function") {
    fail("native_api_unavailable", "Required native API is unavailable");
  }
  return read.value;
}

export function isValidPreferenceValue(
  definition: PreferenceDefinition,
  value: unknown,
): value is PreferenceValue {
  if (definition.type === "boolean") return typeof value === "boolean";
  if (definition.type === "enum") {
    return (
      typeof value === "string" &&
      Array.isArray(definition.options) &&
      definition.options.includes(value)
    );
  }
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    typeof definition.minimum === "number" &&
    typeof definition.maximum === "number" &&
    value >= definition.minimum &&
    value <= definition.maximum
  );
}

function cyrb128Text(input: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4]
    .map((value) => (value >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function canonicalize(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Json = {};
    for (const key of Object.keys(value).sort(sortUTF16)) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export interface PreferenceItem {
  key: string;
  type: PreferenceType;
  value: PreferenceValue;
  valid: boolean;
  isDefault: boolean;
}

export interface PreferenceState {
  items: PreferenceItem[];
  byKey: Map<string, PreferenceItem>;
  existed: Map<string, boolean>;
}

export function readPreferenceState(z: any): PreferenceState {
  const prefs = readApiObject(z, "Prefs");
  const getPref = requireFunction(prefs, "get");
  const items: PreferenceItem[] = [];
  const byKey = new Map<string, PreferenceItem>();
  const existed = new Map<string, boolean>();
  for (const definition of PREFERENCES) {
    const fullKey = PLUGIN_PREFIX + definition.key;
    let raw: any;
    try {
      raw = getPref.call(prefs, fullKey, true);
    } catch {
      fail("native_api_unavailable", "Native preference API is unavailable");
    }
    let item: PreferenceItem;
    if (raw === undefined) {
      item = {
        key: definition.key,
        type: definition.type,
        value: definition.defaultValue,
        valid: true,
        isDefault: true,
      };
      existed.set(definition.key, false);
    } else if (isValidPreferenceValue(definition, raw)) {
      item = {
        key: definition.key,
        type: definition.type,
        value: raw,
        valid: true,
        isDefault: false,
      };
      existed.set(definition.key, true);
    } else {
      item = {
        key: definition.key,
        type: definition.type,
        value: definition.defaultValue,
        valid: false,
        isDefault: false,
      };
      existed.set(definition.key, true);
    }
    items.push(item);
    byKey.set(definition.key, item);
  }
  return { items, byKey, existed };
}

function readSyncBoolean(z: any, fullKey: string): boolean {
  try {
    const prefs = (z as any).Prefs;
    if (!isCallableObject(prefs)) return false;
    const getPref = (prefs as any).get;
    if (typeof getPref !== "function") return false;
    const value = getPref.call(prefs, fullKey, true);
    return typeof value === "boolean" ? value : false;
  } catch {
    return false;
  }
}

function timestampToIso(value: any): string | null {
  try {
    let milliseconds: number | null = null;
    if (
      value !== null &&
      typeof value === "object" &&
      Object.prototype.toString.call(value) === "[object Date]" &&
      typeof value.getTime === "function"
    ) {
      milliseconds = value.getTime();
    } else if (typeof value === "number") {
      if (Number.isFinite(value) && value > 0) milliseconds = value;
    } else if (typeof value === "string") {
      if (value.trim().length === 0) return null;
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) milliseconds = parsed;
    }
    if (
      milliseconds === null ||
      !Number.isFinite(milliseconds) ||
      milliseconds <= 0
    ) {
      return null;
    }
    const date = new Date(milliseconds);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString();
  } catch {
    return null;
  }
}

function readSyncStatus(z: any): Json {
  let runner: any = null;
  let local: any = null;
  let getLastSyncTime: ((...args: any[]) => any) | null = null;
  const syncRead = safeRead(z, "Sync");
  const sync = syncRead.ok ? syncRead.value : null;
  if (isCallableObject(sync)) {
    const runnerRead = safeRead(sync, "Runner");
    if (runnerRead.ok && isCallableObject(runnerRead.value)) {
      runner = runnerRead.value;
    }
    const dataRead = safeRead(sync, "Data");
    if (dataRead.ok && isCallableObject(dataRead.value)) {
      const localRead = safeRead(dataRead.value, "Local");
      if (localRead.ok && isCallableObject(localRead.value)) {
        local = localRead.value;
        const getterRead = safeRead(local, "getLastSyncTime");
        if (getterRead.ok && typeof getterRead.value === "function") {
          getLastSyncTime = getterRead.value;
        }
      }
    }
  }
  const autoSync = readSyncBoolean(z, SYNC_AUTO_PREF);
  const storageEnabled = readSyncBoolean(z, SYNC_STORAGE_PREF);
  const groupStorageEnabled = readSyncBoolean(z, SYNC_GROUP_STORAGE_PREF);
  const available = !!runner && !!local && typeof getLastSyncTime === "function";
  if (!available) {
    return {
      available: false,
      configured: null,
      inProgress: null,
      lastSyncAt: null,
      autoSync,
      storageEnabled,
      groupStorageEnabled,
      status: "unknown",
    };
  }
  const enabledRead = safeRead(runner, "enabled");
  const configured =
    enabledRead.ok && typeof enabledRead.value === "boolean"
      ? enabledRead.value
      : null;
  const progressRead = safeRead(runner, "syncInProgress");
  const inProgress =
    progressRead.ok && typeof progressRead.value === "boolean"
      ? progressRead.value
      : null;
  let lastSyncAt: string | null = null;
  try {
    lastSyncAt = timestampToIso(
      (getLastSyncTime as (...args: any[]) => any).call(local),
    );
  } catch {
    lastSyncAt = null;
  }
  let status: "idle" | "syncing" | "disabled" | "unconfigured" | "unknown";
  if (configured === null || inProgress === null) status = "unknown";
  else if (configured === false) status = "unconfigured";
  else if (inProgress === true) status = "syncing";
  else status = "idle";
  return {
    available: true,
    configured,
    inProgress,
    lastSyncAt,
    autoSync,
    storageEnabled,
    groupStorageEnabled,
    status,
  };
}

export async function handleLibrarySettings(input: unknown): Promise<Json> {
  if (!isPlainObject(input) || Object.keys(input).length !== 0) {
    fail("invalid_request", "library_settings accepts an empty request object");
  }
  const z = readZotero();
  const state = readPreferenceState(z);
  const items = state.items;
  const digest = cyrb128Text(
    JSON.stringify(items.map((item) => [item.key, item.value, item.valid])),
  );
  const sync = readSyncStatus(z);
  return {
    success: true,
    readOnly: true,
    executed: false,
    mode: "settings",
    version: 1,
    sync,
    preferences: {
      count: items.length,
      items,
      digest,
    },
  };
}

export interface ParsedWriteLibrarySettingsRequest {
  action: "set";
  changes: Record<string, PreferenceValue>;
  execute: boolean;
  expectedDigest?: string;
}

export function parseWriteLibrarySettingsRequest(
  input: unknown,
): ParsedWriteLibrarySettingsRequest {
  if (!isPlainObject(input)) {
    fail("invalid_request", "write_library_settings expects a strict object");
  }
  for (const key of Object.keys(input)) {
    if (!WRITE_TOP_KEYS.has(key)) {
      fail("invalid_request", "write_library_settings contains an unsupported property");
    }
  }
  if (!hasOwn(input, "action") || input.action !== "set") {
    fail("invalid_request", "action must be set");
  }
  if (!hasOwn(input, "changes") || !isPlainObject(input.changes)) {
    fail("invalid_request", "changes must be a strict object");
  }
  const changeKeys = Object.keys(input.changes);
  if (changeKeys.length < 1 || changeKeys.length > PREFERENCES.length) {
    fail("invalid_request", "changes must contain one or more whitelisted preferences");
  }
  for (const key of changeKeys) {
    if (!PREFERENCE_BY_KEY.has(key)) {
      fail("forbidden_preference", "Preference is not permitted");
    }
  }
  const changes: Record<string, PreferenceValue> = {};
  for (const definition of PREFERENCES) {
    if (!hasOwn(input.changes, definition.key)) continue;
    const value = input.changes[definition.key];
    if (!isValidPreferenceValue(definition, value)) {
      fail("invalid_preference_value", "Preference value is not valid");
    }
    changes[definition.key] = value;
  }
  let execute = false;
  if (hasOwn(input, "execute")) {
    if (typeof input.execute !== "boolean") {
      fail("invalid_request", "execute must be a boolean");
    }
    execute = input.execute;
  }
  let expectedDigest: string | undefined;
  if (hasOwn(input, "expectedDigest")) {
    if (execute !== true) {
      fail("invalid_request", "expectedDigest requires execute true");
    }
    if (
      typeof input.expectedDigest !== "string" ||
      !DIGEST_PATTERN.test(input.expectedDigest)
    ) {
      fail("invalid_request", "expectedDigest must be a 32-character lowercase hexadecimal digest");
    }
    expectedDigest = input.expectedDigest;
  }
  if (execute === true && expectedDigest === undefined) {
    fail("preview_required", "Preview is required before execution");
  }
  return { action: "set", changes, execute, expectedDigest };
}

interface WritePlan {
  changedKeys: string[];
  before: Record<string, PreferenceValue>;
  after: Record<string, PreferenceValue>;
  wouldChange: boolean;
  previewDigest: string;
}

function buildWritePlan(
  parsed: ParsedWriteLibrarySettingsRequest,
  state: PreferenceState,
): WritePlan {
  const changedKeys: string[] = [];
  const before: Record<string, PreferenceValue> = {};
  const after: Record<string, PreferenceValue> = {};
  for (const definition of PREFERENCES) {
    if (!hasOwn(parsed.changes, definition.key)) continue;
    const current = state.byKey.get(definition.key);
    if (!current) continue;
    const requested = parsed.changes[definition.key];
    if (current.value !== requested) {
      changedKeys.push(definition.key);
      before[definition.key] = current.value;
      after[definition.key] = requested;
    }
  }
  const wouldChange = changedKeys.length > 0;
  const sortedChanges: Record<string, PreferenceValue> = {};
  for (const key of Object.keys(parsed.changes).sort(sortUTF16)) {
    sortedChanges[key] = parsed.changes[key];
  }
  const payload = {
    tool: "write_library_settings",
    action: "set",
    changes: sortedChanges,
    state: state.items.map((item) => [
      item.key,
      item.value,
      item.valid,
      item.isDefault,
    ]),
    changedKeys,
    wouldChange,
  };
  const previewDigest = cyrb128Text(JSON.stringify(canonicalize(payload)));
  return { changedKeys, before, after, wouldChange, previewDigest };
}

interface RecoveryState {
  attempted: boolean;
  recovered: boolean;
}

function recoverPreferences(
  plan: WritePlan,
  attemptedKeys: readonly string[],
  state: PreferenceState,
  prefsApi: any,
  getFn: (...args: any[]) => any,
  setFn: (...args: any[]) => any,
  clearFn: (...args: any[]) => any,
): RecoveryState {
  let allOperationsOk = true;
  for (const key of [...attemptedKeys].reverse()) {
    const fullKey = PLUGIN_PREFIX + key;
    try {
      if (state.existed.get(key) === true) {
        setFn.call(prefsApi, fullKey, plan.before[key], true);
      } else {
        clearFn.call(prefsApi, fullKey, true);
      }
    } catch {
      allOperationsOk = false;
    }
  }
  let confirmed = allOperationsOk;
  for (const key of attemptedKeys) {
    if (!confirmed) break;
    const fullKey = PLUGIN_PREFIX + key;
    let current: any;
    try {
      current = getFn.call(prefsApi, fullKey, true);
    } catch {
      confirmed = false;
      break;
    }
    if (state.existed.get(key) === true) {
      if (current !== plan.before[key]) confirmed = false;
    } else if (current !== undefined) {
      confirmed = false;
    }
  }
  return { attempted: true, recovered: confirmed };
}

export async function handleWriteLibrarySettings(input: unknown): Promise<Json> {
  const parsed = parseWriteLibrarySettingsRequest(input);
  const z = readZotero();
  const state = readPreferenceState(z);
  const plan = buildWritePlan(parsed, state);
  if (parsed.execute !== true) {
    return {
      success: true,
      readOnly: true,
      executed: false,
      mode: "preview",
      action: "set",
      previewDigest: plan.previewDigest,
      wouldChange: plan.wouldChange,
      changedKeys: plan.changedKeys,
      before: plan.before,
      after: plan.after,
      warnings: [],
    };
  }
  if (parsed.expectedDigest !== plan.previewDigest) {
    fail("preview_stale", "Preview digest is stale", {
      currentDigest: plan.previewDigest,
    });
  }
  if (!plan.wouldChange) {
    return {
      success: true,
      readOnly: false,
      executed: true,
      mode: "executed",
      action: "set",
      changed: false,
      wouldChange: false,
      verified: true,
      readback: true,
      changedKeys: [],
      before: {},
      after: {},
      recovery: { attempted: false, recovered: false },
      warnings: [],
    };
  }
  const prefsApi = readApiObject(z, "Prefs");
  const getFn = requireFunction(prefsApi, "get");
  const setFn = requireFunction(prefsApi, "set");
  const clearFn = requireFunction(prefsApi, "clear");

  const attemptedKeys: string[] = [];
  let setFailed = false;
  for (const key of plan.changedKeys) {
    attemptedKeys.push(key);
    try {
      setFn.call(prefsApi, PLUGIN_PREFIX + key, plan.after[key], true);
    } catch {
      setFailed = true;
      break;
    }
  }
  if (setFailed) {
    const recovery = recoverPreferences(
      plan,
      attemptedKeys,
      state,
      prefsApi,
      getFn,
      setFn,
      clearFn,
    );
    if (recovery.recovered) {
      fail("write_failed", "Preference write failed", { recovery });
    }
    fail("recovery_failed", "Preference recovery failed", { recovery });
  }
  let readbackMismatch = false;
  for (const key of plan.changedKeys) {
    let current: any;
    try {
      current = getFn.call(prefsApi, PLUGIN_PREFIX + key, true);
    } catch {
      readbackMismatch = true;
      break;
    }
    if (current !== plan.after[key]) {
      readbackMismatch = true;
      break;
    }
  }
  if (readbackMismatch) {
    const recovery = recoverPreferences(
      plan,
      plan.changedKeys,
      state,
      prefsApi,
      getFn,
      setFn,
      clearFn,
    );
    if (recovery.recovered) {
      fail("readback_mismatch", "Preference read-back did not match", {
        recovery,
      });
    }
    fail("recovery_failed", "Preference recovery failed", { recovery });
  }
  return {
    success: true,
    readOnly: false,
    executed: true,
    mode: "executed",
    action: "set",
    changed: true,
    wouldChange: true,
    verified: true,
    readback: true,
    changedKeys: plan.changedKeys,
    before: plan.before,
    after: plan.after,
    recovery: { attempted: false, recovered: false },
    warnings: [],
  };
}
