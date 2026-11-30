const PROXY_KEYS = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
] as const;

type ProxyKey = typeof PROXY_KEYS[number];

const PRIVATE_NO_PROXY = [
  "localhost", ".localhost", "127.0.0.1", "127.0.0.0/8", "::1", ".local", ".ts.net",
  "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10",
  "fc00::/7", "fe80::/10",
];

/** Restores the inherited environment rather than values written by a previous route. */
export class ProxyEnvironment {
  private readonly original: Partial<Record<ProxyKey, string>> = {};

  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    for (const key of PROXY_KEYS) {
      const value = env[key];
      if (value !== undefined) {
        this.original[key] = value;
      }
    }
  }

  /** Uses the original proxy values even when this extension has changed the environment. */
  read(name: string): string | undefined {
    for (const key of [name, name.toLowerCase(), name.toUpperCase()]) {
      if (PROXY_KEYS.includes(key as ProxyKey)) {
        const value = this.original[key as ProxyKey];
        if (value) {
          return value;
        }
      } else if (this.env[key]) {
        return this.env[key];
      }
    }
    return undefined;
  }

  /** Sets the common proxy variables for children that support them. */
  apply(url: string, noProxy: string[], inheritBypass = true): void {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      this.env[key] = url;
    }
    let inherited = "";
    if (inheritBypass) {
      inherited = [this.original.NO_PROXY ?? "", this.original.no_proxy ?? ""].join(",");
    }
    const hosts = new Set([...inherited.split(","), ...noProxy].map((host) => host.trim()).filter(Boolean));
    this.env.NO_PROXY = [...hosts].join(",");
    this.env.no_proxy = this.env.NO_PROXY;
  }

  /** Blocked routes must not inherit public or wildcard bypasses, including configured ones. */
  applyBlocked(url: string): void {
    this.apply(url, PRIVATE_NO_PROXY, false);
  }

  /** Removes variables that were absent when the extension started. */
  restore(): void {
    for (const key of PROXY_KEYS) {
      const value = this.original[key];
      if (value === undefined) {
        delete this.env[key];
      } else {
        this.env[key] = value;
      }
    }
  }
}
