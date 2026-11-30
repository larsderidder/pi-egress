import { createServer, type Server } from "node:http";
import { debuglog } from "node:util";
import { getGlobalDispatcher, ProxyAgent } from "undici";
import { parseSelection, type EgressConfig, type EgressSelection } from "./config.ts";
import { DispatcherLease } from "./dispatcher.ts";
import type { ProxyEnvironment } from "./environment.ts";
import { RequestFallback } from "./fallback.ts";
import { EgressDispatcher, endpointAvailable, resolveEffectiveProfile, targetHostname, type RoutingState } from "./routing.ts";

const debug = debuglog("pi-egress");

/** Owns one session's proxy agents, routing state, and environment changes. */
export class EgressController {
  private readonly config: EgressConfig;
  private readonly state: RoutingState;
  private readonly wrapper: EgressDispatcher;
  private environment?: ProxyEnvironment;
  private lease?: DispatcherLease;
  private modelEnvironment = false;
  private readonly shutdown = new AbortController();
  private disposal?: Promise<void>;
  private readonly names: Set<string>;
  private pending: Promise<void> = Promise.resolve();
  private started = false;
  private disposed = false;
  private initializationError?: Error;
  private readonly fallbacks = new Map<string, RequestFallback>();
  private requestEnvironment = "blocked";
  private denyServer?: Server;
  private denyStart?: Promise<void>;
  private denyUrl = "";

  constructor(config: EgressConfig) {
    this.config = config;
    this.names = new Set(config.profiles.map((profile) => profile.name));
    this.state = {
      requested: { requestProfile: config.defaultRequestProfile, modelProfile: config.defaultModelProfile },
      effective: { requestProfile: "blocked", modelProfile: "blocked" },
      directDispatcher: getGlobalDispatcher(),
      profileDispatchers: new Map(),
      requestDispatchers: new Map(),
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
    if (this.requestChain) {
      text += `; request chain: ${this.requestChain.join(" -> ")}; last connection hop: ${this.lastRequestHop ?? "none"}`;
    }
    if (this.config.configError) {
      text += `; config: ${this.config.configError}`;
    }
    return text;
  }

  get statusLabel(): string {
    return `requests: ${this.state.effective.requestProfile}; models: ${this.effectiveModelRoute}`;
  }

  get requestChain(): string[] | undefined {
    const primary = this.state.effective.requestProfile;
    const tail = this.requestTail(primary);
    if (tail) {
      return [primary, ...tail];
    }
    return undefined;
  }

  private requestTail(primary: string): string[] | undefined {
    const policies = this.config.requestFallbacks;
    if (policies && Object.hasOwn(policies, primary)) {
      return policies[primary];
    }
    return undefined;
  }

  get lastRequestHop(): string | undefined {
    return this.fallbacks.get(this.state.effective.requestProfile)?.lastHop;
  }

  /** Installs the blocked route before probing, so failed startup cannot leak public requests. */
  async start(selection: EgressSelection = this.selection): Promise<void> {
    if (this.started || this.disposed) {
      throw new Error("Egress session cannot be started again");
    }
    // Other extension factories can change the process environment and dispatcher before startup.
    this.lease = new DispatcherLease(this.wrapper, async () => {
      await this.denyStart;
      if (!this.lease?.active) {
        return;
      }
      if (this.modelEnvironment) {
        this.applyEnvironment(this.state.effective.modelProfile, false);
      } else {
        this.applyEnvironment(this.state.effective.requestProfile);
      }
    });
    this.environment = this.lease.environment;
    this.state.directDispatcher = this.lease.directDispatcher;
    this.state.requested = { ...selection };
    this.started = true;
    this.lease.activate();
    try {
      this.denyStart = this.startDenyProxy();
      await this.denyStart;
      this.shutdown.signal.throwIfAborted();
      this.applyEnvironment("blocked");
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
      }
    } catch {
      this.shutdown.signal.throwIfAborted();
      // Undici and URL errors can embed credentials from the proxy URI.
      this.initializationError = new Error("Could not initialize egress proxy agents; check proxy configuration");
      throw this.initializationError;
    }
    debug("session started profiles=%d configFallback=%s", this.config.profiles.length, Boolean(this.config.configError));
    await this.select(selection);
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

  /** Pi can replace the global dispatcher after reload; keep the original direct route. */
  private restoreDispatcher(): void {
    if (this.started && !this.disposed) {
      this.lease?.activate();
    }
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
      this.restoreDispatcher();
      // Merge here, not at call time: earlier queued partial updates may change either route.
      const next = { ...this.state.requested, ...update };
      const effective = { ...this.state.effective };
      for (const key of ["requestProfile", "modelProfile"] as const) {
        if (update?.[key] !== undefined || next[key] === "auto" || effective[key] === "blocked") {
          if (key === "requestProfile" && this.requestTail(next[key])) {
            effective[key] = next[key];
          } else {
            effective[key] = await resolveEffectiveProfile(next[key], this.config, cancellation);
          }
        }
      }
      let requestEnvironment = effective.requestProfile;
      const tail = this.requestTail(effective.requestProfile);
      if (tail) {
        const primary = effective.requestProfile;
        let fallback = this.fallbacks.get(primary);
        if (!fallback) {
          const hops = [primary, ...tail].map((name) => {
            if (name === "direct") {
              return "direct" as const;
            }
            return this.config.profiles.find((profile) => profile.name === name)!;
          });
          fallback = new RequestFallback(hops, this.config.fallbackConnectTimeoutMs ?? 15000);
          this.fallbacks.set(primary, fallback);
          this.state.requestDispatchers!.set(primary, fallback.dispatcher);
        }
        requestEnvironment = fallback.lastHop ?? "blocked";
        if (!fallback.lastHop) {
          for (const name of [primary, ...tail]) {
            const profile = this.config.profiles.find((candidate) => candidate.name === name);
            if (name === "direct" || (profile && await endpointAvailable(profile, cancellation))) {
              requestEnvironment = name;
              break;
            }
          }
        }
      }
      cancellation.throwIfAborted();
      this.restoreDispatcher();
      this.state.requested = next;
      this.state.effective = effective;
      this.requestEnvironment = requestEnvironment;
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
    this.restoreDispatcher();
    this.applyEnvironment(this.state.effective.modelProfile, false);
  }

  /** Reapplies tool routing after a provider finishes or aborts. */
  afterModelRequest(): void {
    this.restoreDispatcher();
    this.applyEnvironment(this.state.effective.requestProfile);
  }

  private applyEnvironment(route: string, requests = true): void {
    if (!this.started || this.disposed || !this.environment) {
      return;
    }
    this.modelEnvironment = !requests;
    if (requests && this.requestTail(route)) {
      route = this.lastRequestHop ?? this.requestEnvironment;
    }
    if (route === "blocked") {
      this.environment.applyBlocked(this.denyUrl);
      return;
    }
    const profile = this.config.profiles.find((candidate) => candidate.name === route);
    if (profile) {
      this.environment.apply(profile.url, this.config.noProxy);
    } else {
      this.environment.restore();
    }
  }

  /** A reject-only listener keeps proxy-aware children blocked without forwarding anything. */
  private async startDenyProxy(): Promise<void> {
    const server = createServer((_req, res) => {
      res.writeHead(502, { connection: "close", "content-length": "0" });
      res.end();
    });
    this.denyServer = server;
    server.maxConnections = 128;
    server.on("connect", (_req, socket) => {
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not initialize blocked egress");
    }
    this.denyUrl = `http://127.0.0.1:${address.port}`;
  }

  /** Releases only session-owned agents and restores the dispatcher borrowed from Pi. */
  dispose(): Promise<void> {
    if (this.disposal) {
      return this.disposal;
    }
    if (this.lease?.active && this.denyUrl) {
      this.environment?.applyBlocked(this.denyUrl);
    }
    this.disposed = true;
    this.shutdown.abort(new Error("Egress session is not active"));
    this.disposal = this.releaseResources();
    return this.disposal;
  }

  private async releaseResources(): Promise<void> {
    await this.lease?.release();
    await this.pending;
    await this.denyStart?.catch(() => undefined);
    if (this.denyServer) {
      const server = this.denyServer;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    const count = this.state.profileDispatchers.size + this.fallbacks.size;
    const closing = [...this.fallbacks.values()].map((fallback) => fallback.close());
    for (const agent of this.state.profileDispatchers.values()) {
      closing.push(agent.destroy());
    }
    if (this.state.modelProxyDispatcher) {
      closing.push(this.state.modelProxyDispatcher.destroy());
    }
    await Promise.allSettled(closing);
    this.state.profileDispatchers.clear();
    this.state.requestDispatchers?.clear();
    this.fallbacks.clear();
    this.state.modelProxyDispatcher = undefined;
    debug("session stopped agents=%d", count);
  }
}
