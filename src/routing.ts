import { BlockList, connect, isIP } from "node:net";
import { debuglog } from "node:util";
import { Dispatcher } from "undici";
import type { EgressConfig, EgressSelection, Profile } from "./config.ts";

const debug = debuglog("pi-egress");
const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ["10.0.0.0", 8], ["127.0.0.0", 8], ["172.16.0.0", 12],
  ["192.168.0.0", 16], ["169.254.0.0", 16], ["100.64.0.0", 10],
] as const) {
  privateAddresses.addSubnet(address, prefix, "ipv4");
}
privateAddresses.addAddress("::1", "ipv6");
privateAddresses.addSubnet("fc00::", 7, "ipv6");
privateAddresses.addSubnet("fe80::", 10, "ipv6");

export interface RoutingState {
  requested: EgressSelection;
  effective: EgressSelection;
  directDispatcher: Dispatcher;
  profileDispatchers: Map<string, Dispatcher>;
  modelProxyDispatcher?: Dispatcher;
  modelHostname?: string;
  requestDispatchers?: Map<string, Dispatcher>;
}

/** Includes IPv4-mapped IPv6 addresses and the full IPv6 link-local range. */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".ts.net")) {
    return true;
  }
  if (isIP(host) === 4) {
    return privateAddresses.check(host, "ipv4");
  }
  if (isIP(host) === 6) {
    return privateAddresses.check(host, "ipv6");
  }
  return false;
}

/** Returns a normalized hostname without logging the URL, which may contain credentials. */
export function targetHostname(origin: string | URL | undefined): string | undefined {
  if (!origin) {
    return undefined;
  }
  try {
    return new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

/** Delegates requests without taking ownership of the underlying dispatchers. */
export class EgressDispatcher extends Dispatcher {
  private readonly state: RoutingState;

  constructor(state: RoutingState) {
    super();
    this.state = state;
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const state = this.state;
    const host = targetHostname(options.origin);
    let dispatcher: Dispatcher | undefined;
    if (host && isPrivateHostname(host)) {
      dispatcher = state.directDispatcher;
      debug("request route=local");
    } else {
      let profile = state.effective.requestProfile;
      const isModel = host && host === state.modelHostname;
      if (isModel) {
        profile = state.effective.modelProfile;
      }
      if (profile === "direct") {
        dispatcher = state.directDispatcher;
        if (isModel && state.modelProxyDispatcher) {
          dispatcher = state.modelProxyDispatcher;
        }
      } else {
        dispatcher = state.profileDispatchers.get(profile);
        if (!isModel && state.requestDispatchers?.has(profile)) {
          dispatcher = state.requestDispatchers.get(profile);
        }
      }
      debug("request route=%s model=%s", profile, Boolean(isModel));
    }
    if (!dispatcher) {
      throw new Error("Pi egress is blocked because no proxy is available");
    }
    return dispatcher.dispatch(options, handler);
  }

  override close(): Promise<void>;
  override close(callback: () => void): void;
  override close(callback?: () => void): Promise<void> | void {
    // The session controller closes only the agents it created, never Pi's dispatcher.
    if (callback) {
      queueMicrotask(callback);
      return;
    }
    return Promise.resolve();
  }

  override destroy(): Promise<void>;
  override destroy(error: Error | null): Promise<void>;
  override destroy(callback: () => void): void;
  override destroy(error: Error | null, callback: () => void): void;
  override destroy(errorOrCallback?: Error | null | (() => void), callback?: () => void): Promise<void> | void {
    if (typeof errorOrCallback === "function") {
      return this.close(errorOrCallback);
    }
    if (callback) {
      return this.close(callback);
    }
    return this.close();
  }
}

/** Uses a wall-clock deadline so DNS lookup time is included in the probe timeout. */
export function endpointAvailable(profile: Profile, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const socket = connect({ host: profile.host, port: profile.port });
    let settled = false;
    const finish = (available: boolean, code: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      signal?.removeEventListener("abort", abort);
      debug("probe profile=%s outcome=%s", profile.name, code);
      resolve(available);
    };
    const abort = () => finish(false, "aborted");
    const timer = setTimeout(() => finish(false, "timeout"), profile.connectTimeoutMs);
    socket.once("connect", () => finish(true, "connected"));
    socket.once("error", () => finish(false, "connection-error"));
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Auto fails closed; a failed explicit selection leaves the previous route intact. */
export async function resolveEffectiveProfile(requested: string, config: EgressConfig, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (requested === "direct") {
    return "direct";
  }
  if (requested === "auto") {
    for (const profile of config.profiles) {
      const available = await endpointAvailable(profile, signal);
      signal?.throwIfAborted();
      if (available) {
        return profile.name;
      }
    }
    return "blocked";
  }
  const profile = config.profiles.find((candidate) => candidate.name === requested);
  if (!profile) {
    throw new Error("Unknown egress profile");
  }
  const available = await endpointAvailable(profile, signal);
  signal?.throwIfAborted();
  if (!available) {
    throw new Error(`${profile.label} proxy is unavailable`);
  }
  return profile.name;
}
