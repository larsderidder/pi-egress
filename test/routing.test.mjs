import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Dispatcher } from "undici";
import { EgressDispatcher, endpointAvailable, isPrivateHostname, resolveEffectiveMode } from "../src/routing.ts";

class RecordingDispatcher extends Dispatcher {
  requests = [];

  dispatch(options) {
    this.requests.push(options.origin);
    return true;
  }
}

test("private host matching covers mapped IPv4 and IPv6 link-local boundaries", () => {
  for (const host of [
    "localhost.", "service.local", "host.ts.net", "127.0.0.2", "100.64.0.1", "192.168.1.2",
    "::1", "[fd12::1]", "febf::1", "::ffff:192.168.1.2", "::ffff:c0a8:102",
  ]) {
    assert.equal(isPrivateHostname(host), true, host);
  }
  for (const host of ["localhost.example.com", "example.com", "100.128.0.1", "172.32.0.1", "fec0::1", "2001:4860::1"]) {
    assert.equal(isPrivateHostname(host), false, host);
  }
});

test("model routing uses its endpoint and cannot consume an unrelated request", () => {
  const direct = new RecordingDispatcher();
  const proxy = new RecordingDispatcher();
  const modelProxy = new RecordingDispatcher();
  const state = {
    requested: { routed: "vpn", full: false },
    effective: "vpn",
    directDispatcher: direct,
    modelProxyDispatcher: modelProxy,
    profileDispatchers: new Map([["vpn", proxy]]),
    modelHostname: "model.invalid",
  };
  const router = new EgressDispatcher(state);
  const send = (origin) => router.dispatch({ origin, path: "/", method: "GET" }, {});
  send("https://tools.invalid");
  send("https://model.invalid");
  send("http://127.0.0.1");
  assert.deepEqual(proxy.requests, ["https://tools.invalid"]);
  assert.deepEqual(modelProxy.requests, ["https://model.invalid"]);
  assert.deepEqual(direct.requests, ["http://127.0.0.1"]);

  state.requested.full = true;
  send("https://model.invalid");
  assert.equal(proxy.requests.at(-1), "https://model.invalid");
  send("http://[::ffff:192.168.1.2]");
  assert.equal(direct.requests.at(-1), "http://[::ffff:192.168.1.2]");

  state.effective = "blocked";
  assert.throws(() => send("https://tools.invalid"), /egress is blocked/);
  state.requested.full = false;
  send("https://model.invalid");
  assert.equal(modelProxy.requests.length, 2);
  send("http://localhost");
  assert.equal(direct.requests.at(-1), "http://localhost");
});

test("wrapper close and destroy support both Undici calling conventions", async () => {
  const router = new EgressDispatcher({
    requested: { routed: "direct", full: false },
    effective: "direct",
    directDispatcher: new RecordingDispatcher(),
    profileDispatchers: new Map(),
  });
  await router.close();
  await router.destroy();
  await new Promise((resolve) => router.close(resolve));
  await new Promise((resolve) => router.destroy(resolve));
  await new Promise((resolve) => router.destroy(null, resolve));
});

test("cancelled probes release abort listeners and stop auto fallback", async () => {
  const profile = { name: "vpn", label: "VPN", host: "127.0.0.1", port: 0, connectTimeoutMs: 60_000 };
  const cancellation = new AbortController();
  const pending = endpointAvailable(profile, cancellation.signal);
  assert.equal(getEventListeners(cancellation.signal, "abort").length, 1);
  cancellation.abort(new Error("session stopped"));
  assert.equal(await pending, false);
  assert.equal(getEventListeners(cancellation.signal, "abort").length, 0);
  assert.equal(await endpointAvailable(profile, cancellation.signal), false);
  await assert.rejects(resolveEffectiveMode({ routed: "auto", full: false }, { profiles: [profile] }, cancellation.signal), /session stopped/);
});

test("probe deadline expires independently of socket activity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cancellation = new AbortController();
  const pending = endpointAvailable({ name: "vpn", host: "127.0.0.1", port: 0, connectTimeoutMs: 750 }, cancellation.signal);
  t.mock.timers.tick(750);
  assert.equal(await pending, false);
  assert.equal(getEventListeners(cancellation.signal, "abort").length, 0);
});
