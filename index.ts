import { readFile } from "node:fs/promises";
import { connect, isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Type } from "typebox";
import {
  ProxyAgent,
  getGlobalDispatcher,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici";

const STATE_SYMBOL = Symbol.for("pi-egress.state");
const WRAPPER_SYMBOL = Symbol.for("pi-egress.wrapper");
const CONFIG_ENV = "PI_EGRESS_CONFIG";
const PROFILE_NAME_PATTERN = /^[a-z0-9_]+$/;
const DEFAULT_CONNECT_TIMEOUT_MS = 750;

const DEFAULT_NO_PROXY = [
  "localhost",
  "127.0.0.1",
  "::1",
  ".local",
  ".ts.net",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
];

const ENVIRONMENT_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

/** A validated proxy profile from the config file. */
interface Profile {
  name: string;
  label: string;
  url: string;
  host: string;
  port: number;
  proxyTunnel: boolean;
  connectTimeoutMs: number;
}

/** Optional routing for model backends through a pre-existing environment proxy. */
interface ModelProxy {
  activateEnv: string;
  urlEnv: string;
}

/** A mode requested by the user or config: a route plus whether model traffic is proxied too. */
interface ParsedMode {
  routed: string;
  full: boolean;
}

/** Fully validated config as used by the extension. */
interface EgressConfig {
  profiles: Profile[];
  noProxy: string[];
  connectTimeoutMs: number;
  modelProxy?: ModelProxy;
  defaultMode: ParsedMode;
  configError?: string;
}

interface EnvironmentSnapshot {
  HTTP_PROXY?: string;
  HTTPS_PROXY?: string;
  ALL_PROXY?: string;
  NO_PROXY?: string;
  http_proxy?: string;
  https_proxy?: string;
  all_proxy?: string;
  no_proxy?: string;
}

interface EgressState {
  config: EgressConfig;
  requested: ParsedMode;
  effective: string;
  directDispatcher: Dispatcher;
  profileDispatchers: Map<string, ProxyAgent>;
  modelProxyDispatcher?: Dispatcher;
  environment: EnvironmentSnapshot;
  modelRequestPending: boolean;
  modelHostnames: Set<string>;
  wrapper?: Dispatcher;
}

interface ManagedDispatcher extends Dispatcher {
  [WRAPPER_SYMBOL]?: Dispatcher;
}

interface GlobalWithEgressState {
  [STATE_SYMBOL]?: EgressState;
}

/**
 * Returns the config file path: the PI_EGRESS_CONFIG environment variable if
 * set, otherwise `pi-egress/config.json` under the XDG config home.
 */
export function configFilePath(): string {
  const override = process.env[CONFIG_ENV];
  if (override) {
    return override;
  }
  const xdgRoot = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(xdgRoot, "pi-egress", "config.json");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function positiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

/**
 * Parses and validates a raw config document. Throws an Error with a clear
 * message when the document is invalid.
 */
export function parseConfig(raw: unknown, source: string): EgressConfig {
  const root = asRecord(raw);
  if (!root) {
    throw new Error(`${source}: config must be a JSON object`);
  }

  const connectTimeoutMs = positiveInt(root.connectTimeoutMs) ?? DEFAULT_CONNECT_TIMEOUT_MS;

  let noProxy = DEFAULT_NO_PROXY;
  if (root.noProxy !== undefined) {
    if (!Array.isArray(root.noProxy) || root.noProxy.some((item) => typeof item !== "string")) {
      throw new Error(`${source}: noProxy must be an array of strings`);
    }
    noProxy = root.noProxy.filter((item) => item.trim() !== "").map((item) => item.trim());
  }

  if (root.profiles === undefined) {
    throw new Error(`${source}: profiles is required`);
  }
  if (!Array.isArray(root.profiles)) {
    throw new Error(`${source}: profiles must be an array`);
  }

  const profiles: Profile[] = [];
  const names = new Set<string>();
  for (const entry of root.profiles) {
    const record = asRecord(entry);
    if (!record) {
      throw new Error(`${source}: each profile must be an object`);
    }

    const name = typeof record.name === "string" ? record.name.trim().toLowerCase() : "";
    if (!PROFILE_NAME_PATTERN.test(name)) {
      throw new Error(`${source}: profile name must match ${PROFILE_NAME_PATTERN.toString()}`);
    }
    if (names.has(name)) {
      throw new Error(`${source}: duplicate profile name "${name}"`);
    }
    names.add(name);

    let label = name;
    if (typeof record.label === "string" && record.label.trim() !== "") {
      label = record.label.trim();
    }

    if (typeof record.url !== "string" || record.url.trim() === "") {
      throw new Error(`${source}: profile "${name}" is missing url`);
    }
    let url: URL;
    try {
      url = new URL(record.url.trim());
    } catch {
      throw new Error(`${source}: profile "${name}" has an invalid url: ${record.url}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`${source}: profile "${name}" url must use http or https: ${record.url}`);
    }
    let port = positiveInt(url.port);
    if (port === undefined) {
      if (url.protocol === "https:") {
        port = 443;
      } else {
        port = 80;
      }
    }

    let proxyTunnel = true;
    if (record.proxyTunnel !== undefined && typeof record.proxyTunnel === "boolean") {
      proxyTunnel = record.proxyTunnel;
    }

    profiles.push({
      name,
      label,
      url: url.toString(),
      host: url.hostname,
      port,
      proxyTunnel,
      connectTimeoutMs: positiveInt(record.connectTimeoutMs) ?? connectTimeoutMs,
    });
  }

  let modelProxy: ModelProxy | undefined;
  const rawModelProxy = asRecord(root.modelProxy);
  if (rawModelProxy !== undefined) {
    const activateEnv = typeof rawModelProxy.activateEnv === "string" ? rawModelProxy.activateEnv.trim() : "";
    const urlEnv = typeof rawModelProxy.urlEnv === "string" ? rawModelProxy.urlEnv.trim() : "";
    if (activateEnv === "" || urlEnv === "") {
      throw new Error(`${source}: modelProxy requires non-empty activateEnv and urlEnv`);
    }
    modelProxy = { activateEnv, urlEnv };
  }

  let defaultMode: ParsedMode = { routed: "auto", full: false };
  if (root.defaultMode !== undefined) {
    if (typeof root.defaultMode !== "string") {
      throw new Error(`${source}: defaultMode must be a string`);
    }
    const parsed = parseMode(root.defaultMode, names);
    if (!parsed) {
      throw new Error(`${source}: invalid defaultMode "${root.defaultMode}"`);
    }
    defaultMode = parsed;
  }

  return { profiles, noProxy, connectTimeoutMs, modelProxy, defaultMode };
}

/**
 * Loads and validates the config file. When the file is missing or invalid,
 * returns a direct-only config with configError set, so the extension stays
 * usable instead of failing to load.
 */
export async function loadConfig(): Promise<EgressConfig> {
  const path = configFilePath();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return {
      profiles: [],
      noProxy: DEFAULT_NO_PROXY,
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      defaultMode: { routed: "direct", full: false },
      configError: `no config file at ${path}, only direct mode is available`,
    };
  }

  try {
    return parseConfig(JSON.parse(text), path);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      profiles: [],
      noProxy: DEFAULT_NO_PROXY,
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      defaultMode: { routed: "direct", full: false },
      configError: message,
    };
  }
}

/**
 * Parses a mode string against the configured profile names. Accepts
 * "direct", "auto", "full", a profile name, and "-full" / "-light"
 * suffixed variants ("light" is an alias for the non-full route).
 */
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

function modeLabel(requested: ParsedMode): string {
  if (requested.full) {
    return `${requested.routed}-full`;
  }
  return requested.routed;
}

function modelBackendsDirect(requested: ParsedMode): boolean {
  return requested.routed !== "direct" && !requested.full;
}

function profileNames(state: EgressState): Set<string> {
  return new Set(state.config.profiles.map((profile) => profile.name));
}

function findProfile(state: EgressState, name: string): Profile | undefined {
  return state.config.profiles.find((profile) => profile.name === name);
}

function snapshotEnvironment(): EnvironmentSnapshot {
  const snapshot: EnvironmentSnapshot = {};
  for (const key of ENVIRONMENT_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      snapshot[key] = value;
    }
  }
  return snapshot;
}

function restoreEnvironment(snapshot: EnvironmentSnapshot): void {
  for (const key of ENVIRONMENT_KEYS) {
    const value = snapshot[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function appendNoProxy(original: string | undefined, noProxy: string[]): string {
  const values = new Set<string>();
  if (original) {
    for (const value of original.split(",")) {
      const trimmed = value.trim();
      if (trimmed) {
        values.add(trimmed);
      }
    }
  }
  for (const value of noProxy) {
    values.add(value);
  }
  return [...values].join(",");
}

function applyProxyEnvironment(state: EgressState): void {
  if (state.effective === "direct" || state.effective === "blocked") {
    restoreEnvironment(state.environment);
    return;
  }

  const profile = findProfile(state, state.effective);
  if (!profile) {
    restoreEnvironment(state.environment);
    return;
  }

  process.env.HTTP_PROXY = profile.url;
  process.env.HTTPS_PROXY = profile.url;
  process.env.ALL_PROXY = profile.url;
  process.env.http_proxy = profile.url;
  process.env.https_proxy = profile.url;
  process.env.all_proxy = profile.url;

  const noProxy = appendNoProxy(state.environment.NO_PROXY ?? state.environment.no_proxy, state.config.noProxy);
  process.env.NO_PROXY = noProxy;
  process.env.no_proxy = noProxy;
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }

  const [first, second] = parts;
  if (first === 10 || first === 127) {
    return true;
  }
  if (first === 172 && second >= 16 && second <= 31) {
    return true;
  }
  if (first === 192 && second === 168) {
    return true;
  }
  if (first === 169 && second === 254) {
    return true;
  }
  if (first === 100 && second >= 64 && second <= 127) {
    return true;
  }
  return false;
}

/** Returns whether a hostname is local or private and must never be proxied. */
export function isPrivateHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  if (normalized.endsWith(".local") || normalized.endsWith(".ts.net")) {
    return true;
  }

  const addressType = isIP(normalized);
  if (addressType === 4) {
    return isPrivateIpv4(normalized);
  }
  if (addressType === 6) {
    return normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80:");
  }
  return false;
}

function targetHostname(options: Dispatcher.DispatchOptions): string | undefined {
  if (!options.origin) {
    return undefined;
  }
  try {
    return new URL(String(options.origin)).hostname;
  } catch {
    return undefined;
  }
}

function selectedDispatcher(state: EgressState, options: Dispatcher.DispatchOptions): Dispatcher | undefined {
  const hostname = targetHostname(options)?.toLowerCase();
  let modelDispatcher = state.modelProxyDispatcher ?? state.directDispatcher;
  if (hostname && isPrivateHostname(hostname)) {
    modelDispatcher = state.directDispatcher;
  }
  if (modelBackendsDirect(state.requested) && state.modelRequestPending) {
    state.modelRequestPending = false;
    if (hostname) {
      state.modelHostnames.add(hostname);
    }
    return modelDispatcher;
  }
  if (hostname && modelBackendsDirect(state.requested) && state.modelHostnames.has(hostname)) {
    return modelDispatcher;
  }
  if (hostname && isPrivateHostname(hostname)) {
    return state.directDispatcher;
  }
  if (state.effective === "direct") {
    return state.directDispatcher;
  }
  return state.profileDispatchers.get(state.effective);
}

function createWrapper(state: EgressState): Dispatcher {
  const wrapper = {
    dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
      const dispatcher = selectedDispatcher(state, options);
      if (!dispatcher) {
        throw new Error("Pi egress is blocked because no proxy is available");
      }
      return dispatcher.dispatch(options, handler);
    },
    close(): Promise<void> {
      return Promise.resolve();
    },
    destroy(): Promise<void> {
      return Promise.resolve();
    },
    [WRAPPER_SYMBOL]: state.directDispatcher,
  };
  return wrapper as unknown as Dispatcher;
}

function unwrapDispatcher(dispatcher: Dispatcher): Dispatcher {
  const managed = dispatcher as ManagedDispatcher;
  if (managed[WRAPPER_SYMBOL]) {
    return managed[WRAPPER_SYMBOL];
  }
  return dispatcher;
}

function createProfileDispatchers(config: EgressConfig): Map<string, ProxyAgent> {
  const dispatchers = new Map<string, ProxyAgent>();
  for (const profile of config.profiles) {
    dispatchers.set(profile.name, new ProxyAgent({ uri: profile.url, proxyTunnel: profile.proxyTunnel }));
  }
  return dispatchers;
}

function ensureModelProxyDispatcher(state: EgressState): void {
  if (state.modelProxyDispatcher || !state.config.modelProxy) {
    return;
  }
  if (process.env[state.config.modelProxy.activateEnv] !== "1") {
    return;
  }
  const environment = state.environment as Record<string, string | undefined>;
  const proxyUrl = environment[state.config.modelProxy.urlEnv] ?? environment[state.config.modelProxy.urlEnv.toUpperCase()];
  if (proxyUrl) {
    state.modelProxyDispatcher = new ProxyAgent({ uri: proxyUrl, proxyTunnel: true });
  }
}

/**
 * Returns the process-wide egress state, creating it on first load and
 * refreshing it on /reload. The environment snapshot is taken only on first
 * creation so the extension never captures proxy variables it set itself.
 */
function getState(config: EgressConfig): EgressState {
  const globals = globalThis as GlobalWithEgressState;
  const existingState = globals[STATE_SYMBOL];
  if (existingState) {
    existingState.config = config;
    existingState.profileDispatchers = createProfileDispatchers(config);
    existingState.modelRequestPending ??= false;
    existingState.modelHostnames ??= new Set<string>();
    ensureModelProxyDispatcher(existingState);
    // Rebuild the wrapper on /reload so it uses this module's routing logic.
    existingState.wrapper = undefined;
    return existingState;
  }

  const state: EgressState = {
    config,
    requested: config.defaultMode,
    effective: "blocked",
    directDispatcher: unwrapDispatcher(getGlobalDispatcher()),
    profileDispatchers: createProfileDispatchers(config),
    environment: snapshotEnvironment(),
    modelRequestPending: false,
    modelHostnames: new Set<string>(),
  };
  ensureModelProxyDispatcher(state);
  globals[STATE_SYMBOL] = state;
  return state;
}

function ensureDispatcher(state: EgressState): void {
  const current = getGlobalDispatcher();
  if (current === state.wrapper) {
    return;
  }

  const directDispatcher = unwrapDispatcher(current);
  state.directDispatcher = directDispatcher;
  state.wrapper = createWrapper(state);
  setGlobalDispatcher(state.wrapper);
}

function endpointAvailable(profile: Profile): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: profile.host, port: profile.port });
    const finish = (available: boolean) => {
      socket.destroy();
      resolve(available);
    };
    socket.setTimeout(profile.connectTimeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * Resolves a requested mode to an effective route: "direct", a profile name,
 * or "blocked" when auto found no reachable profile. Throws when a named
 * profile is unknown or unreachable.
 */
export async function resolveEffectiveMode(requested: ParsedMode, config: EgressConfig): Promise<string> {
  if (requested.routed === "direct") {
    return "direct";
  }
  if (requested.routed === "auto") {
    for (const profile of config.profiles) {
      if (await endpointAvailable(profile)) {
        return profile.name;
      }
    }
    return "blocked";
  }

  const profile = config.profiles.find((candidate) => candidate.name === requested.routed);
  if (!profile) {
    throw new Error(`Unknown egress profile: ${requested.routed}`);
  }
  if (await endpointAvailable(profile)) {
    return profile.name;
  }
  throw new Error(`${profile.label} proxy is unavailable on ${profile.host}:${profile.port}`);
}

function statusText(state: EgressState): string {
  let modelRoute = "";
  if (modelBackendsDirect(state.requested)) {
    let route = "direct";
    if (state.modelProxyDispatcher) {
      route = "model proxy";
    }
    modelRoute = `; model backends: ${route}`;
  }
  let text = `egress: ${state.effective} (requested: ${modeLabel(state.requested)}${modelRoute})`;
  if (state.config.configError) {
    text += `; config: ${state.config.configError}`;
  }
  return text;
}

function updateUi(state: EgressState, ctx: ExtensionContext): void {
  let label = state.effective;
  if (state.requested.full) {
    label = `${state.effective}-full`;
  }
  ctx.ui.setStatus("egress", label);
}

async function selectMode(state: EgressState, requested: ParsedMode, ctx?: ExtensionContext): Promise<string> {
  const effective = await resolveEffectiveMode(requested, state.config);
  state.requested = requested;
  state.effective = effective;
  ensureDispatcher(state);
  applyProxyEnvironment(state);
  if (ctx) {
    updateUi(state, ctx);
  }
  return statusText(state);
}

export default async function egressExtension(pi: ExtensionAPI): Promise<void> {
  const config = await loadConfig();
  const state = getState(config);
  await selectMode(state, state.requested);

  const usage = [
    "auto",
    "direct",
    "full",
    ...state.config.profiles.flatMap((profile) => [profile.name, `${profile.name}-full`]),
  ].join("|");

  pi.registerCommand("egress", {
    description: `Show or change network egress: /egress [${usage}]`,
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed || trimmed === "status") {
        ctx.ui.notify(statusText(state), "info");
        updateUi(state, ctx);
        return;
      }

      const mode = parseMode(trimmed, profileNames(state));
      if (!mode) {
        ctx.ui.notify(`Usage: /egress [${usage}]`, "error");
        return;
      }

      try {
        const status = await selectMode(state, mode, ctx);
        ctx.ui.notify(status, "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(message, "error");
      }
    },
  });

  const modeLiterals: TSchema[] = [
    Type.Literal("auto"),
    Type.Literal("direct"),
    Type.Literal("full"),
  ];
  for (const profile of state.config.profiles) {
    modeLiterals.push(Type.Literal(profile.name));
    modeLiterals.push(Type.Literal(`${profile.name}-full`));
  }

  pi.registerTool({
    name: "set_egress",
    label: "Set egress",
    description:
      "Select Pi's network egress. Normal proxy modes keep model backends direct; full modes proxy model traffic too. Proxy profiles are defined in the egress config file.",
    parameters: Type.Object({
      mode: Type.Union(modeLiterals),
      reason: Type.Optional(Type.String({ description: "Why this route is needed" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const status = await selectMode(state, params.mode, ctx);
        let text = status;
        if (params.reason) {
          text += `\nReason: ${params.reason}`;
        }
        return {
          content: [{ type: "text", text }],
          details: { requestedMode: modeLabel(state.requested), effectiveMode: state.effective },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: message }],
          details: { requestedMode: modeLabel(state.requested), effectiveMode: state.effective },
          isError: true,
        };
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    await selectMode(state, state.requested, ctx);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (state.requested.routed === "auto") {
      await selectMode(state, state.requested, ctx);
      return;
    }
    ensureDispatcher(state);
    applyProxyEnvironment(state);
    updateUi(state, ctx);
  });

  pi.on("before_provider_request", () => {
    const direct = modelBackendsDirect(state.requested);
    state.modelRequestPending = direct;
    if (direct) {
      restoreEnvironment(state.environment);
      return;
    }
    applyProxyEnvironment(state);
  });

  pi.on("message_end", () => {
    state.modelRequestPending = false;
    applyProxyEnvironment(state);
  });

  pi.on("agent_end", () => {
    state.modelRequestPending = false;
    applyProxyEnvironment(state);
  });
}
