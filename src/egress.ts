import { debuglog } from "node:util";
import { getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from "undici";
import { modeLabel, parseMode, type EgressConfig, type ParsedMode } from "./config.ts";
import { ProxyEnvironment } from "./environment.ts";
import { EgressDispatcher, resolveEffectiveMode, targetHostname, type RoutingState } from "./routing.ts";

const debug = debuglog("pi-egress");

/** Owns one session's proxy agents, routing state, and environment changes. */
export class EgressController {
  private readonly config: EgressConfig;
  private readonly state: RoutingState;
  private readonly wrapper: EgressDispatcher;
  private environment?: ProxyEnvironment;
  private readonly shutdown = new AbortController();
  private disposal?: Promise<void>;
  private readonly names: Set<string>;
  private pending: Promise<void> = Promise.resolve();
  private started = false;
  private disposed = false;
  private initializationError?: Error;

  constructor(config: EgressConfig) {
    this.config = config;
    this.names = new Set(config.profiles.map((profile) => profile.name));
    this.state = {
      requested: config.defaultMode,
      effective: "blocked",
      directDispatcher: getGlobalDispatcher(),
      profileDispatchers: new Map(),
    };
    this.wrapper = new EgressDispatcher(this.state);
  }

  get mode(): string {
    return modeLabel(this.state.requested);
  }

  get effectiveMode(): string {
    return this.state.effective;
  }

  get status(): string {
    let modelRoute = "";
    if (this.state.requested.routed !== "direct" && !this.state.requested.full) {
      let route = "direct";
      if (this.state.modelProxyDispatcher) {
        route = "model proxy";
      }
      modelRoute = `; model backends: ${route}`;
    }
    let text = `egress: ${this.effectiveMode} (requested: ${this.mode}${modelRoute})`;
    if (this.config.configError) {
      text += `; config: ${this.config.configError}`;
    }
    return text;
  }

  get statusLabel(): string {
    if (this.state.requested.full) {
      return `${this.effectiveMode}-full`;
    }
    return this.effectiveMode;
  }

  /** Installs the blocked route before probing, so failed startup cannot leak public requests. */
  async start(mode = modeLabel(this.config.defaultMode)): Promise<void> {
    if (this.started || this.disposed) {
      throw new Error("Egress session cannot be started again");
    }
    const requested = parseMode(mode, this.names);
    if (!requested) {
      throw new Error("Unknown egress mode");
    }
    // Other extension factories can change the process environment and dispatcher before startup.
    this.environment = new ProxyEnvironment();
    this.state.directDispatcher = getGlobalDispatcher();
    this.state.requested = requested;
    this.started = true;
    setGlobalDispatcher(this.wrapper);
    try {
      for (const profile of this.config.profiles) {
        this.state.profileDispatchers.set(profile.name, new ProxyAgent({ uri: profile.url, proxyTunnel: profile.proxyTunnel }));
      }
      const modelProxy = this.config.modelProxy;
      if (modelProxy && process.env[modelProxy.activateEnv] === "1") {
        const value = this.environment.read(modelProxy.urlEnv);
        if (!value) {
          throw new Error("Missing model proxy URL");
        }
        const url = new URL(value);
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          throw new Error("Invalid model proxy protocol");
        }
        this.state.modelProxyDispatcher = new ProxyAgent({ uri: url.toString(), proxyTunnel: true });
        debug("model proxy enabled");
      }
    } catch {
      // Undici and URL errors can embed credentials from the proxy URI.
      debug("proxy initialization failed; public requests remain blocked");
      this.initializationError = new Error("Could not initialize egress proxy agents; check proxy configuration");
      throw this.initializationError;
    }
    debug("session started profiles=%d configFallback=%s", this.config.profiles.length, Boolean(this.config.configError));
    await this.select(mode);
  }

  /** Serializes route changes and commits state only after the selected proxy is reachable. */
  select(value: string, signal?: AbortSignal): Promise<string> {
    const requested = parseMode(value, this.names);
    if (!requested) {
      return Promise.reject(new Error("Unknown egress mode"));
    }
    return this.updateRoute(requested, signal);
  }

  /** Refreshes the route that is current when earlier selections have finished. */
  async refresh(): Promise<void> {
    await this.updateRoute();
  }

  /** Without an explicit selection, only auto mode needs another reachability probe. */
  private updateRoute(requested?: ParsedMode, signal?: AbortSignal): Promise<string> {
    if (this.initializationError) {
      return Promise.reject(this.initializationError);
    }
    let cancellation = this.shutdown.signal;
    if (signal) {
      cancellation = AbortSignal.any([signal, this.shutdown.signal]);
    }
    const selection = this.pending.then(async () => {
      if (!this.started || this.disposed) {
        throw new Error("Egress session is not active");
      }
      cancellation.throwIfAborted();
      const next = requested ?? this.state.requested;
      if (requested || next.routed === "auto") {
        const effective = await resolveEffectiveMode(next, this.config, cancellation);
        // A shutdown or cancelled tool must not commit a route after its probe finishes.
        cancellation.throwIfAborted();
        this.state.requested = next;
        this.state.effective = effective;
      }
      this.applyEnvironment();
      debug("selected requested=%s effective=%s", this.mode, this.effectiveMode);
      return this.status;
    });
    // A rejected selection must not poison subsequent commands or shutdown.
    this.pending = selection.then(() => undefined, () => undefined);
    return selection;
  }

  /** Identifies model traffic by its configured endpoint, not whichever fetch happens next. */
  beforeModelRequest(baseUrl: string | undefined): void {
    if (!this.started || this.disposed || !this.environment) {
      return;
    }
    this.state.modelHostname = targetHostname(baseUrl);
    if (!this.state.requested.full && this.state.requested.routed !== "direct") {
      this.environment.restore();
      return;
    }
    this.applyEnvironment();
  }

  /** Reapplies tool routing after a provider finishes or aborts. */
  afterModelRequest(): void {
    this.applyEnvironment();
  }

  private applyEnvironment(): void {
    if (!this.started || this.disposed || !this.environment) {
      return;
    }
    const profile = this.config.profiles.find((candidate) => candidate.name === this.state.effective);
    if (profile) {
      this.environment.apply(profile.url, this.config.noProxy);
    } else {
      this.environment.restore();
    }
  }

  /** Releases only session-owned agents and restores the dispatcher borrowed from Pi. */
  dispose(): Promise<void> {
    if (this.disposal) {
      return this.disposal;
    }
    this.disposed = true;
    this.shutdown.abort(new Error("Egress session is not active"));
    debug("session stopping");
    this.disposal = this.releaseResources();
    return this.disposal;
  }

  private async releaseResources(): Promise<void> {
    await this.pending;
    if (getGlobalDispatcher() === this.wrapper) {
      setGlobalDispatcher(this.state.directDispatcher);
    }
    this.environment?.restore();
    const agents = [...this.state.profileDispatchers.values()];
    if (this.state.modelProxyDispatcher) {
      agents.push(this.state.modelProxyDispatcher);
    }
    const results = await Promise.allSettled(agents.map((agent) => agent.destroy()));
    if (results.some((result) => result.status === "rejected")) {
      debug("proxy cleanup failed");
    }
    this.state.profileDispatchers.clear();
    this.state.modelProxyDispatcher = undefined;
    debug("session stopped agents=%d", agents.length);
  }
}
