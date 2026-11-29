import { debuglog } from "node:util";
import { getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from "undici";
import { parseSelection, type EgressConfig, type EgressSelection } from "./config.ts";
import { ProxyEnvironment } from "./environment.ts";
import { EgressDispatcher, resolveEffectiveProfile, targetHostname, type RoutingState } from "./routing.ts";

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
      requested: { requestProfile: config.defaultRequestProfile, modelProfile: config.defaultModelProfile },
      effective: { requestProfile: "blocked", modelProfile: "blocked" },
      directDispatcher: getGlobalDispatcher(),
      profileDispatchers: new Map(),
    };
    this.wrapper = new EgressDispatcher(this.state);
  }

  get selection(): EgressSelection {
    return { ...this.state.requested };
  }

  get effective(): EgressSelection {
    return { ...this.state.effective };
  }

  get effectiveModelRoute(): string {
    if (this.state.effective.modelProfile === "direct" && this.state.modelProxyDispatcher) {
      return "inherited model proxy";
    }
    return this.state.effective.modelProfile;
  }

  get status(): string {
    const requested = this.state.requested;
    let text = `egress: requests: ${this.state.effective.requestProfile} (requested: ${requested.requestProfile}); models: ${this.effectiveModelRoute} (requested: ${requested.modelProfile})`;
    if (this.config.configError) {
      text += `; config: ${this.config.configError}`;
    }
    return text;
  }

  get statusLabel(): string {
    return `requests: ${this.state.effective.requestProfile}; models: ${this.effectiveModelRoute}`;
  }

  /** Installs the blocked route before probing, so failed startup cannot leak public requests. */
  async start(selection: EgressSelection = this.selection): Promise<void> {
    if (this.started || this.disposed) {
      throw new Error("Egress session cannot be started again");
    }
    const requested = { ...selection };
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
    await this.select(requested);
  }

  /** Validates selectors without accepting legacy compound names or empty changes. */
  private validateSelection(update: Partial<EgressSelection>): Partial<EgressSelection> {
    const next: Partial<EgressSelection> = {};
    for (const key of ["requestProfile", "modelProfile"] as const) {
      if (update[key] !== undefined) {
        const profile = parseSelection(update[key], this.names);
        if (!profile) {
          throw new Error("Unknown egress profile");
        }
        next[key] = profile;
      }
    }
    if (next.requestProfile === undefined && next.modelProfile === undefined) {
      throw new Error("Select at least one of requestProfile or modelProfile");
    }
    return next;
  }

  /** Serializes partial changes and commits both routes only after successful resolution. */
  async select(update: Partial<EgressSelection>, signal?: AbortSignal): Promise<string> {
    return this.updateRoute(this.validateSelection(update), signal);
  }

  /** Refreshes the route that is current when earlier selections have finished. */
  async refresh(): Promise<void> {
    await this.updateRoute();
  }

  /** Resolves changed, auto, and previously blocked routes before committing either selection. */
  private updateRoute(update?: Partial<EgressSelection>, signal?: AbortSignal): Promise<string> {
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
      // Merge here, not at call time: earlier queued partial updates may change either route.
      const next = { ...this.state.requested, ...update };
      const effective = { ...this.state.effective };
      for (const key of ["requestProfile", "modelProfile"] as const) {
        if (update?.[key] !== undefined || next[key] === "auto" || effective[key] === "blocked") {
          effective[key] = await resolveEffectiveProfile(next[key], this.config, cancellation);
        }
      }
      // A failed or cancelled probe must not commit either half of a selection.
      cancellation.throwIfAborted();
      this.state.requested = next;
      this.state.effective = effective;
      this.applyEnvironment(effective.requestProfile);
      debug("selected requests=%s models=%s", next.requestProfile, next.modelProfile);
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
    this.applyEnvironment(this.state.effective.modelProfile);
  }

  /** Reapplies tool routing after a provider finishes or aborts. */
  afterModelRequest(): void {
    this.applyEnvironment(this.state.effective.requestProfile);
  }

  private applyEnvironment(route: string): void {
    if (!this.started || this.disposed || !this.environment) {
      return;
    }
    const profile = this.config.profiles.find((candidate) => candidate.name === route);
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
