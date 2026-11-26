# pi-egress

Pi extension that routes the agent's outbound network traffic through configurable proxy profiles, selected per session with the `/egress` command or the `set_egress` tool. Profiles are defined in a JSON config file, so any local SOCKS/HTTP proxy (VPN killswitch port, cloud exit node, corporate proxy) can be used without code changes.

## How it works

The extension installs a wrapper as the global undici dispatcher and routes each request:

- Requests to private or local hosts (loopback, RFC 1918, link-local, CGNAT, `.local`, `.ts.net`) always go direct.
- In normal modes, model backend traffic stays direct; tool and extension traffic goes through the selected proxy profile.
- In `-full` modes, model traffic goes through the proxy too.
- Proxy environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, plus lowercase variants) are set or restored to match the route, so subprocesses follow it as well.
- `auto` tries the profiles in the order they are listed and blocks egress if none is reachable. A named profile that is unreachable produces an error instead.

## Modes

| Mode | Meaning |
|------|---------|
| `direct` | No proxy |
| `auto` | First reachable profile in config order |
| `full` | `auto` with model traffic proxied too |
| `<profile>` | That specific profile |
| `<profile>-full` | That profile with model traffic proxied too |
| `<profile>-light` | Alias for `<profile>` |

## Config

The config file is resolved from the `PI_EGRESS_CONFIG` environment variable, or defaults to `pi-egress/config.json` under the XDG config home (`~/.config/pi-egress/config.json`).

See `config.example.json` for a working example.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `profiles` | array | required | Proxy profiles, tried in listed order for `auto` |
| `defaultMode` | string | `auto` | Mode applied at session start |
| `noProxy` | string[] | localhost, loopback, private ranges, CGNAT, `.local`, `.ts.net` | Hosts that must never be proxied, also exported through `NO_PROXY` |
| `connectTimeoutMs` | number | `750` | Default reachability check timeout |
| `modelProxy` | object | absent | Route model backends through a pre-existing proxy when `activateEnv` equals `1`; the proxy URL is read from the environment variable named by `urlEnv` (checked at both cases) |

Each profile:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | required | Profile identifier, must match `^[a-z0-9_]+$` (lowercase; used in modes) |
| `label` | string | `name` | Human-readable label used in status and error messages |
| `url` | string | required | Proxy URL, `http` or `https` |
| `proxyTunnel` | boolean | `true` | Passed to undici `ProxyAgent` |
| `connectTimeoutMs` | number | global value | Per-profile reachability check timeout |

A missing or invalid config file does not break the extension: it falls back to direct-only mode and reports the problem in `/egress` status.

## Setup

```
mkdir -p ~/.config/pi-egress
cp config.example.json ~/.config/pi-egress/config.json
npm install
npx tsc --noEmit
```

Pi auto-discovers extensions from `~/.pi/agent/extensions/*/package.json` with a `pi.extensions` field, so symlink this directory there (for example `~/.pi/agent/extensions/pi-egress`) and restart Pi or run `/reload`. Do not enable two egress extensions at once; the `/egress` command and the `set_egress` tool would collide.
