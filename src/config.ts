import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_CONNECT_TIMEOUT_MS = 750;
const RESERVED_NAMES = new Set(["auto", "direct", "full", "light", "blocked"]);
const PROFILE_NAME_PATTERN = /^[a-z0-9_]+$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const DEFAULT_NO_PROXY = [
  "localhost", "127.0.0.1", "::1", ".local", ".ts.net",
  "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
];

export interface Profile {
  name: string;
  label: string;
  url: string;
  host: string;
  port: number;
  proxyTunnel: boolean;
  connectTimeoutMs: number;
  fallbackConnectStatuses?: number[];
}

export interface EgressSelection {
  requestProfile: string;
  modelProfile: string;
}

export interface EgressConfig {
  profiles: Profile[];
  noProxy: string[];
  modelProxy?: { activateEnv: string; urlEnv: string };
  defaultRequestProfile: string;
  defaultModelProfile: string;
  configError?: string;
  requestFallbacks?: Record<string, string[]>;
  fallbackConnectTimeoutMs?: number;
}

/** Resolves the shared config path independently of Pi's installation directory. */
export function configFilePath(): string {
  const override = process.env.PI_EGRESS_CONFIG;
  if (override) {
    return override;
  }
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(root, "pi-egress", "config.json");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function connectTimeout(value: unknown, fallback: number, source: string): number {
  if (value === undefined) {
    return fallback;
  }
  // Node clamps overflowing timer delays to 1 ms rather than rejecting them.
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new Error(`${source}: connectTimeoutMs must be an integer between 1 and 2147483647`);
  }
  return value;
}

function parseProfile(value: unknown, timeout: number, source: string): Profile {
  const record = asRecord(value);
  if (!record) {
    throw new Error(`${source}: each profile must be an object`);
  }
  let name = "";
  if (typeof record.name === "string") {
    name = record.name.trim().toLowerCase();
  }
  if (!PROFILE_NAME_PATTERN.test(name) || RESERVED_NAMES.has(name)) {
    throw new Error(`${source}: profile names must match ${PROFILE_NAME_PATTERN} and cannot be reserved names`);
  }
  if (typeof record.url !== "string" || !record.url.trim()) {
    throw new Error(`${source}: profile "${name}" is missing url`);
  }
  let url: URL;
  try {
    url = new URL(record.url.trim());
  } catch {
    // URLs may contain proxy credentials. Never include the input or parser error.
    throw new Error(`${source}: profile "${name}" has an invalid url`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${source}: profile "${name}" url must use http or https`);
  }
  if (record.proxyTunnel !== undefined && typeof record.proxyTunnel !== "boolean") {
    throw new Error(`${source}: profile "${name}" proxyTunnel must be a boolean`);
  }
  let fallbackConnectStatuses: number[] | undefined;
  if (record.fallbackConnectStatuses !== undefined) {
    const statuses = record.fallbackConnectStatuses;
    const allowed = new Set([409, 502, 503, 504]);
    if (!Array.isArray(statuses) || statuses.length === 0 || statuses.length > allowed.size
      || statuses.some((status) => !allowed.has(status)) || new Set(statuses).size !== statuses.length) {
      throw new Error(`${source}: profile "${name}" fallbackConnectStatuses must be a nonempty unique subset of 409, 502, 503, 504`);
    }
    fallbackConnectStatuses = [...statuses];
  }
  let label = name;
  if (typeof record.label === "string" && record.label.trim()) {
    label = record.label.trim();
  }
  let port = 80;
  if (url.protocol === "https:") {
    port = 443;
  }
  if (url.port) {
    port = Number(url.port);
  }
  return {
    name,
    label,
    url: url.toString(),
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port,
    proxyTunnel: record.proxyTunnel ?? true,
    connectTimeoutMs: connectTimeout(record.connectTimeoutMs, timeout, source),
    fallbackConnectStatuses,
  };
}

/** Validates each primary's explicit, non-recursive fallback order. */
function requestFallbacks(value: unknown, profiles: Profile[], source: string): Record<string, string[]> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = asRecord(value);
  if (!record) {
    throw new Error(`${source}: requestFallbacks must be an object`);
  }
  const names = new Set(profiles.map((profile) => profile.name));
  const chains: Record<string, string[]> = Object.create(null);
  for (const [primary, tail] of Object.entries(record)) {
    if (!names.has(primary) || !Array.isArray(tail) || tail.length === 0 || tail.length > profiles.length) {
      throw new Error(`${source}: requestFallbacks requires configured primary names and nonempty ordered arrays`);
    }
    const seen = new Set([primary]);
    for (const [index, name] of tail.entries()) {
      if (typeof name !== "string" || (!names.has(name) && name !== "direct") || seen.has(name)
        || (name === "direct" && index !== tail.length - 1)) {
        throw new Error(`${source}: requestFallbacks contains an unknown, repeated, or nonterminal direct route`);
      }
      seen.add(name);
    }
    for (const profile of profiles) {
      if (seen.has(profile.name) && !profile.proxyTunnel) {
        throw new Error(`${source}: requestFallbacks requires proxyTunnel: true for every chain profile`);
      }
    }
    chains[primary] = [...tail];
  }
  return { ...chains };
}

/** Validates configuration without echoing proxy URLs or malformed JSON contents. */
export function parseConfig(raw: unknown, source: string): EgressConfig {
  const root = asRecord(raw);
  if (!root || !Array.isArray(root.profiles)) {
    throw new Error(`${source}: config must be an object with a profiles array`);
  }
  const timeout = connectTimeout(root.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, source);
  const profiles = root.profiles.map((profile) => parseProfile(profile, timeout, source));
  const names = new Set(profiles.map((profile) => profile.name));
  if (names.size !== profiles.length) {
    throw new Error(`${source}: profile names must be unique`);
  }
  const fallbacks = requestFallbacks(root.requestFallbacks, profiles, source);
  let fallbackConnectTimeoutMs = 15000;
  if (root.fallbackConnectTimeoutMs !== undefined) {
    const value = root.fallbackConnectTimeoutMs;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 300000) {
      throw new Error(`${source}: fallbackConnectTimeoutMs must be an integer between 1 and 300000`);
    }
    fallbackConnectTimeoutMs = value;
  }
  let noProxy = [...DEFAULT_NO_PROXY];
  if (root.noProxy !== undefined) {
    if (!Array.isArray(root.noProxy) || root.noProxy.some((host) => typeof host !== "string")) {
      throw new Error(`${source}: noProxy must be an array of strings`);
    }
    noProxy = root.noProxy.map((host: string) => host.trim()).filter(Boolean);
  }
  let modelProxy: EgressConfig["modelProxy"];
  if (root.modelProxy !== undefined) {
    const record = asRecord(root.modelProxy);
    if (!record || typeof record.activateEnv !== "string" || typeof record.urlEnv !== "string"
      || !ENV_NAME_PATTERN.test(record.activateEnv) || !ENV_NAME_PATTERN.test(record.urlEnv)) {
      throw new Error(`${source}: modelProxy requires valid activateEnv and urlEnv variable names`);
    }
    modelProxy = { activateEnv: record.activateEnv, urlEnv: record.urlEnv };
  }
  let requestProfile: unknown = "auto";
  let modelProfile: unknown = "direct";
  if (root.defaultRequestProfile === undefined && root.defaultModelProfile === undefined && root.defaultMode !== undefined) {
    const legacy = migrateDefault(root.defaultMode, names);
    if (!legacy) {
      throw new Error(`${source}: invalid legacy defaultMode`);
    }
    requestProfile = legacy.requestProfile;
    modelProfile = legacy.modelProfile;
  } else {
    // Explicit defaults must validate, including null and non-string values.
    if (root.defaultRequestProfile !== undefined) {
      requestProfile = root.defaultRequestProfile;
    }
    if (root.defaultModelProfile !== undefined) {
      modelProfile = root.defaultModelProfile;
    }
  }
  const defaultRequestProfile = parseSelection(requestProfile, names);
  const defaultModelProfile = parseSelection(modelProfile, names);
  if (!defaultRequestProfile || !defaultModelProfile) {
    throw new Error(`${source}: defaultRequestProfile and defaultModelProfile must name a configured profile, auto, or direct`);
  }
  return { profiles, noProxy, modelProxy, defaultRequestProfile, defaultModelProfile, requestFallbacks: fallbacks, fallbackConnectTimeoutMs };
}

/** Accepts one configured profile or a built-in selection, without compound variants. */
export function parseSelection(value: unknown, profileNames: Set<string>): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "direct" || normalized === "auto" || profileNames.has(normalized)) {
    return normalized;
  }
  return undefined;
}

/** Reads old configuration defaults without exposing legacy variants in the public API. */
function migrateDefault(value: unknown, names: Set<string>): EgressSelection | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  let name = value.trim().toLowerCase();
  let modelProfile = "direct";
  if (name === "full") {
    name = "auto";
    modelProfile = "auto";
  } else if (name === "light") {
    name = "auto";
  } else if (name.endsWith("-full")) {
    name = name.slice(0, -5);
    if (!names.has(name)) {
      return undefined;
    }
    modelProfile = name;
  } else if (name.endsWith("-light")) {
    name = name.slice(0, -6);
    if (!names.has(name)) {
      return undefined;
    }
  }
  const requestProfile = parseSelection(name, names);
  if (!requestProfile || !parseSelection(modelProfile, names)) {
    return undefined;
  }
  return { requestProfile, modelProfile };
}

/** Missing config permits direct installation; rejected or unreadable existing policy fails closed. */
export async function loadConfig(path = configFilePath()): Promise<EgressConfig> {
  let configError: string;
  let defaultProfile = "auto";
  try {
    const text = await readFile(path, "utf8");
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`${path}: config is not valid JSON`);
    }
    return parseConfig(raw, path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      defaultProfile = "direct";
      configError = `${path}: config not found; only direct routing is available`;
    } else if (error instanceof Error && "code" in error) {
      configError = `${path}: config could not be read; public request and model routing is blocked`;
    } else if (error instanceof Error) {
      configError = `${error.message}; public request and model routing is blocked`;
    } else {
      configError = `${path}: config could not be loaded; public request and model routing is blocked`;
    }
  }
  return { profiles: [], noProxy: [...DEFAULT_NO_PROXY], defaultRequestProfile: defaultProfile, defaultModelProfile: defaultProfile, configError };
}
