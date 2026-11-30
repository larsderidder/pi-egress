import http from "node:http";
import https from "node:https";
import net, { type Socket } from "node:net";
import tls from "node:tls";
import { Agent, type buildConnector } from "undici";
import type { Profile } from "./config.ts";

const TRANSPORT_ERRORS = new Set([
  "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
]);
const CONNECT_STATUSES = [502, 503, 504];
const MAX_HEAD_BYTES = 16_384;

class SetupError extends Error {
  readonly retryable: boolean;

  constructor(retryable: boolean) {
    super("Egress connection setup failed");
    this.retryable = retryable;
  }
}

/** Chooses a tunnel before Undici writes any origin request bytes. */
export class RequestFallback {
  readonly dispatcher: Agent;
  private readonly hops: Array<Profile | "direct">;
  private readonly timeoutMs: number;
  private readonly directConnect: (hostname: string, port: number) => Socket;
  private readonly pending = new Set<() => void>();
  private readonly sockets = new Set<Socket>();
  private closed = false;
  private closing?: Promise<void>;
  private selected?: string;

  constructor(hops: Array<Profile | "direct">, timeoutMs: number,
    options: { directConnect?: (hostname: string, port: number) => Socket } = {}) {
    if (!hops.length || hops.some((hop, index) => {
      if (hop === "direct") {
        return index !== hops.length - 1;
      }
      return !hop.proxyTunnel;
    }) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new SetupError(false);
    }
    this.hops = [...hops];
    this.timeoutMs = timeoutMs;
    this.directConnect = options.directConnect ?? ((hostname, port) => {
      return net.connect({ host: hostname, port });
    });
    this.dispatcher = new Agent({ connect: (target, callback) => {
      void this.open(target).then((socket) => {
        if (this.closed) {
          socket.destroy();
          callback(new SetupError(false), null);
          return;
        }
        callback(null, socket);
      }, () => {
        callback(new SetupError(false), null);
      });
    } });
  }

  get lastHop(): string | undefined {
    return this.selected;
  }

  private async open(target: buildConnector.Options): Promise<Socket> {
    for (const hop of this.hops) {
      if (this.closed) {
        throw new SetupError(false);
      }
      try {
        const socket = await this.attempt(hop, target);
        this.selected = "direct";
        if (hop !== "direct") {
          this.selected = hop.name;
        }
        return socket;
      } catch (error) {
        if (this.closed || !(error instanceof SetupError) || !error.retryable) {
          throw new SetupError(false);
        }
      }
    }
    throw new SetupError(false);
  }

  /** One deadline covers DNS, TCP, proxy CONNECT and origin TLS for this hop. */
  private attempt(hop: Profile | "direct", target: buildConnector.Options): Promise<Socket> {
    return new Promise((resolve, reject) => {
      let socket: Socket | undefined;
      let request: http.ClientRequest | undefined;
      let settled = false;
      let securing = false;
      let established = false;
      const finish = (error?: SetupError) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.pending.delete(abort);
        if (error || !socket || socket.destroyed) {
          request?.destroy();
          socket?.destroy();
          reject(error ?? new SetupError(false));
          return;
        }
        resolve(socket);
      };
      const abort = () => finish(new SetupError(false));
      const timer = setTimeout(() => finish(new SetupError(!securing)), this.timeoutMs);
      this.pending.add(abort);
      const fail = (error: NodeJS.ErrnoException) => {
        finish(new SetupError(!securing && TRANSPORT_ERRORS.has(error.code ?? "")));
      };
      const track = (pending: Socket) => {
        this.sockets.add(pending);
        pending.on("error", fail);
        pending.once("close", () => {
          this.sockets.delete(pending);
          if (!settled) {
            finish(new SetupError(!securing));
          }
        });
      };
      const hostname = target.hostname.replace(/^\[|\]$/g, "");
      let port = Number(target.port);
      if (!port) {
        port = 80;
        if (target.protocol === "https:") {
          port = 443;
        }
      }
      let authority = `${hostname}:${port}`;
      if (net.isIP(hostname) === 6) {
        authority = `[${hostname}]:${port}`;
      }
      const ready = () => {
        established = true;
        if (target.protocol !== "https:") {
          finish();
          return;
        }
        // Origin TLS failures are terminal even though no HTTP bytes have been sent.
        securing = true;
        let servername: string | undefined;
        if (!net.isIP(hostname)) {
          servername = hostname;
        }
        try {
          socket = tls.connect({ socket, host: hostname, servername, rejectUnauthorized: true,
            ALPNProtocols: ["http/1.1"], checkServerIdentity: (_name, cert) => {
              return tls.checkServerIdentity(hostname, cert);
            } });
          track(socket);
          socket.once("secureConnect", () => finish());
        } catch {
          finish(new SetupError(false));
        }
      };
      try {
        if (hop === "direct") {
          socket = this.directConnect(hostname, port);
          track(socket);
          socket.once("connect", ready);
          return;
        }
        const url = new URL(hop.url);
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          throw new SetupError(false);
        }
        const headers: Record<string, string> = { host: authority };
        if (url.username || url.password) {
          const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
          headers["proxy-authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
        }
        let makeRequest: typeof https.request = http.request;
        if (url.protocol === "https:") {
          makeRequest = https.request;
        }
        const proxyHostname = url.hostname.replace(/^\[|\]$/g, "");
        // HTTPS otherwise derives proxy SNI from the CONNECT Host (the origin).
        let servername = "";
        if (!net.isIP(proxyHostname)) {
          servername = proxyHostname;
        }
        request = makeRequest({ protocol: url.protocol, hostname: proxyHostname, port: url.port,
          method: "CONNECT", path: authority, headers, agent: false,
          maxHeaderSize: MAX_HEAD_BYTES, rejectUnauthorized: true, servername });
        request.once("socket", (pending) => {
          if (settled) {
            pending.destroy();
            return;
          }
          socket = pending;
          track(pending);
        });
        request.once("error", fail);
        request.once("close", () => {
          if (!established) {
            finish(new SetupError(true));
          }
        });
        const rejectStatus = (status: number | undefined) => {
          const statuses = hop.fallbackConnectStatuses ?? CONNECT_STATUSES;
          finish(new SetupError(status !== undefined && CONNECT_STATUSES.concat(409).includes(status)
            && statuses.includes(status)));
        };
        request.once("connect", (response, connected, head) => {
          if (settled) {
            connected.destroy();
            return;
          }
          socket = connected;
          if (response.statusCode !== 200) {
            rejectStatus(response.statusCode);
          } else if (head.length > MAX_HEAD_BYTES) {
            finish(new SetupError(false));
          } else {
            if (head.length) {
              connected.unshift(head);
            }
            ready();
          }
        });
        request.once("response", (response) => {
          response.destroy();
          rejectStatus(response.statusCode);
        });
        request.end();
      } catch {
        finish(new SetupError(false));
      }
    });
  }

  /** Aborts pending setup and destroys sockets already owned by Undici. */
  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      for (const abort of this.pending) {
        abort();
      }
      for (const socket of this.sockets) {
        socket.destroy();
      }
      this.closing = this.dispatcher.destroy();
    }
    return this.closing;
  }
}
