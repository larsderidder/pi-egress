# pi-egress

Select proxy profiles independently for Pi's requests and model calls using `/egress` or `set_egress`. Routing covers the global undici dispatcher, including Node's `fetch`, and subprocesses that honor proxy environment variables.

## Install

Requires Node.js 22.19.0 or newer and [Pi](https://pi.dev).

```bash
pi install npm:pi-egress
```

Create `~/.config/pi-egress/config.json` from [config.example.json](config.example.json), pointing its profiles at running HTTP/HTTPS proxies. The extension connects to existing proxies; it does not start them. Restart Pi or run `/reload` to load the configuration.

Use one installation method: remove any existing symlink or explicit extension path before enabling the npm package to avoid duplicate registrations.

## Select routes

Each selector accepts `auto`, `direct`, or a configured profile name:

```text
/egress status
/egress requests vpn
/egress models cloud
/egress requests vpn models direct
```

`/egress <profile>` changes requests only. The `set_egress` tool accepts `requestProfile`, `modelProfile`, or both, plus an optional `reason`:

```json
{"requestProfile": "vpn", "modelProfile": "cloud"}
```

Omitted selectors keep their current value. Changes to both selectors are atomic; an unreachable named profile or cancellation leaves both previous routes intact. Status shows the requested and effective routes for each selector.

Selections apply to the current session. `/reload` retains both selections; a new session uses `defaultRequestProfile` and `defaultModelProfile` from configuration, which default to `auto` and `direct` respectively.

## Routing

`auto` tries profiles in configuration order and picks the first reachable endpoint, independently for each selector. It probes again before each agent run; if none is reachable, that route blocks public requests through the dispatcher. An unreachable named selection reports an error.

Model traffic is identified by the hostname of the active model's endpoint. Private-host bypass takes precedence over both routes: loopback, RFC 1918, link-local, CGNAT, `.localhost`, `.local`, and `.ts.net` destinations stay on Pi's inherited dispatcher. Private IP matching covers literal addresses; public hostnames follow their selected route.

Proxy environment variables normally follow the request route; `direct` restores the settings inherited at startup. Before a model request they follow the model route, then return to the request route when the assistant response ends or the agent stops. Subprocess routing depends on the child's support for `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, and their lowercase variants.

For existing setups, `modelProxy` can supply an inherited model proxy when its `activateEnv` variable equals `1`; `urlEnv` names the variable containing the proxy URL. It applies when the model selector is `direct`, and status labels it `inherited model proxy`. A named model profile overrides it.

## Configuration

`PI_EGRESS_CONFIG` overrides the configuration path; otherwise the extension uses `pi-egress/config.json` under the XDG config home, normally `~/.config`.

See [config.example.json](config.example.json) for profile definitions and [src/config.ts](src/config.ts) for validation, timeout settings, and default subprocess bypass entries. A missing or invalid file falls back to direct routing for both selectors and reports the configuration problem in status.

## Debugging

Start Pi with `NODE_DEBUG=pi-egress pi`. Diagnostics go to stderr and record route changes, proxy probe outcomes, request routing, and cleanup, without URLs or request contents.

## Development

```bash
npm ci
npm run check
npm test
npm pack
```

`npm pack` checks types and runs tests before creating the tarball. The package ships TypeScript modules, which Pi loads directly, and declares undici as a runtime dependency. Pi supplies the host API and TypeBox.

The package installation test uses temporary Pi configuration and exercises `/egress` through RPC without calling a model. Run it separately with `npm run test:package`.
