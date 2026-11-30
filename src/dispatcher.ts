import { type Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { ProxyEnvironment } from "./environment.ts";

const SHARED_ROUTING = Symbol.for("pi-egress.shared-routing");

interface RoutingOwner {
  dispatcher: Dispatcher;
  restoreEnvironment: () => void | Promise<void>;
}

interface SharedRouting {
  directDispatcher: Dispatcher;
  environment: ProxyEnvironment;
  owners: Set<RoutingOwner>;
}

interface RoutingGlobals {
  [SHARED_ROUTING]?: SharedRouting;
}

/** Share only the host's original route, never another session's owned proxy agents. */
export class DispatcherLease {
  private readonly shared: SharedRouting;
  private readonly owner: RoutingOwner;
  private released = false;
  private releasing?: Promise<void>;

  constructor(dispatcher: Dispatcher, restoreEnvironment: () => void | Promise<void>) {
    const globals = globalThis as typeof globalThis & RoutingGlobals;
    let shared = globals[SHARED_ROUTING];
    if (!shared) {
      shared = {
        directDispatcher: getGlobalDispatcher(),
        environment: new ProxyEnvironment(),
        owners: new Set(),
      };
      globals[SHARED_ROUTING] = shared;
    }
    this.shared = shared;
    this.owner = { dispatcher, restoreEnvironment };
    shared.owners.add(this.owner);
  }

  get directDispatcher(): Dispatcher {
    return this.shared.directDispatcher;
  }

  get environment(): ProxyEnvironment {
    return this.shared.environment;
  }

  get active(): boolean {
    return !this.released && getGlobalDispatcher() === this.owner.dispatcher;
  }

  /** Reclaim routing after Pi replaces its dispatcher, including after /reload. */
  activate(): void {
    if (this.released) {
      return;
    }
    this.shared.owners.delete(this.owner);
    this.shared.owners.add(this.owner);
    if (getGlobalDispatcher() !== this.owner.dispatcher) {
      setGlobalDispatcher(this.owner.dispatcher);
    }
  }

  /** Restore the last live owner or the host without closing borrowed dispatchers. */
  release(): Promise<void> {
    if (!this.releasing) {
      this.released = true;
      this.shared.owners.delete(this.owner);
      this.releasing = this.restore();
    }
    return this.releasing;
  }

  private async restore(): Promise<void> {
    if (getGlobalDispatcher() === this.owner.dispatcher) {
      const owners = [...this.shared.owners];
      const previous = owners.at(-1);
      if (previous) {
        setGlobalDispatcher(previous.dispatcher);
        try {
          await previous.restoreEnvironment();
        } catch {
          // Failed startup remains blocked; its own startup handler reports the error.
        }
      } else {
        setGlobalDispatcher(this.shared.directDispatcher);
      }
    }
    if (this.shared.owners.size === 0) {
      const globals = globalThis as typeof globalThis & RoutingGlobals;
      if (globals[SHARED_ROUTING] === this.shared) {
        this.shared.environment.restore();
        delete globals[SHARED_ROUTING];
      }
    }
  }
}
