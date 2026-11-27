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
}

export interface ParsedMode {
  routed: string;
  full: boolean;
}

export interface EgressConfig {
  profiles: Profile[];
  noProxy: string[];
  modelProxy?: { activateEnv: string; urlEnv: string };
  defaultMode: ParsedMode;
  configError?: string;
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
    throw new Error(`${source}: profile names must match ${PROFILE_NAME_PATTERN} and cannot be reserved modes`);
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
  };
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
  let mode = "auto";
  if (root.defaultMode !== undefined) {
    if (typeof root.defaultMode !== "string") {
      throw new Error(`${source}: defaultMode must be a string`);
    }
    mode = root.defaultMode;
  }
  const defaultMode = parseMode(mode, names);
  if (!defaultMode) {
    throw new Error(`${source}: defaultMode must name a configured profile or built-in mode`);
  }
  return { profiles, noProxy, modelProxy, defaultMode };
}

/** Accepts built-in modes and the full/light variants of configured profile names. */
export function parseMode(value: string, profileNames: Set<string>): ParsedMode | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "direct") {
    return { routed: "direct", full: false };
  }
  if (normalized === "auto" || normalized === "light") {
    return { routed: "auto", full: false };
  }
  if (normalized === "full") {
    return { routed: "auto", full: true };
  }
  let name = normalized;
  let full = false;
  if (name.endsWith("-full")) {
    name = name.slice(0, -5);
    full = true;
  } else if (name.endsWith("-light")) {
    name = name.slice(0, -6);
  }
  if (!profileNames.has(name)) {
    return undefined;
  }
  return { routed: name, full };
}

/** Formats a requested mode using a value that can be selected again. */
export function modeLabel(mode: ParsedMode): string {
  if (mode.full && mode.routed === "auto") {
    return "full";
  }
  if (mode.full) {
    return `${mode.routed}-full`;
  }
  return mode.routed;
}

/** Missing or invalid config retains the extension's direct-only fallback. */
export async function loadConfig(path = configFilePath()): Promise<EgressConfig> {
  let configError: string;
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
    if (error instanceof Error && "code" in error) {
      configError = `${path}: config could not be read; only direct mode is available`;
    } else if (error instanceof Error) {
      configError = error.message;
    } else {
      configError = `${path}: config could not be loaded`;
    }
  }
  return { profiles: [], noProxy: [...DEFAULT_NO_PROXY], defaultMode: { routed: "direct", full: false }, configError };
}
