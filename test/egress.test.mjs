import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { Agent, getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from "undici";
import { parseConfig } from "../src/config.ts";
import { EgressController } from "../src/egress.ts";

function controllerFor(t, raw) {
  const previous = getGlobalDispatcher();
  const controller = new EgressController(parseConfig(raw, "test"));
  t.after(async () => {
    try {
      await controller.dispose();
    } finally {
      setGlobalDispatcher(previous);
    }
  });
  return controller;
}

async function proxyProfile(t) {
  // These tests probe TCP reachability only, without forwarding HTTP requests.
  const server = createServer((socket) => {
    socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  return { name: "vpn", url: `http://127.0.0.1:${server.address().port}` };
}

test("refresh observes queued selections instead of restoring a stale mode", async (t) => {
  const profile = await proxyProfile(t);
  const controller = controllerFor(t, { profiles: [profile] });
  await controller.start();
  assert.equal(controller.mode, "auto");

  await Promise.all([controller.select("direct"), controller.refresh()]);
  assert.equal(controller.mode, "direct");
  assert.equal(controller.effectiveMode, "direct");

  const selection = controller.select("auto");
  await controller.refresh();
  await selection;
  assert.equal(controller.mode, "auto");
  assert.equal(controller.effectiveMode, "vpn");
});

test("shutdown cancels a pending startup probe and shares its completion", async (t) => {
  const profile = await proxyProfile(t);
  const previous = getGlobalDispatcher();
  const originalProxy = process.env.HTTPS_PROXY;
  const controller = controllerFor(t, { profiles: [profile] });
  const starting = controller.start();
  const rejected = assert.rejects(starting, /not active/);
  // Let the queued selection open its socket, but do not wait for TCP to connect.
  await Promise.resolve();
  const disposal = controller.dispose();
  const repeated = controller.dispose();
  await Promise.all([disposal, repeated, rejected]);
  assert.equal(repeated, disposal);
  assert.equal(controller.effectiveMode, "blocked");
  assert.equal(getGlobalDispatcher(), previous);
  assert.equal(process.env.HTTPS_PROXY, originalProxy);
  await assert.rejects(controller.select("direct"), /not active/);
});

test("dispatcher and environment are borrowed at startup, not factory creation", async (t) => {
  const previous = getGlobalDispatcher();
  const originalProxy = process.env.HTTPS_PROXY;
  const borrowed = new Agent();
  const destroyed = t.mock.method(borrowed, "destroy");
  const controller = controllerFor(t, { defaultMode: "direct", profiles: [] });
  t.after(async () => {
    if (originalProxy === undefined) {
      delete process.env.HTTPS_PROXY;
    } else {
      process.env.HTTPS_PROXY = originalProxy;
    }
    setGlobalDispatcher(previous);
    await borrowed.destroy();
  });

  setGlobalDispatcher(borrowed);
  process.env.HTTPS_PROXY = "http://inherited.invalid";
  await controller.start();
  assert.equal(process.env.HTTPS_PROXY, "http://inherited.invalid");
  await controller.dispose();
  assert.equal(getGlobalDispatcher(), borrowed);
  assert.equal(process.env.HTTPS_PROXY, "http://inherited.invalid");
  assert.equal(destroyed.mock.callCount(), 0, "borrowed dispatchers must never be destroyed");
});

test("stale model hooks cannot overwrite a replacement session's environment", async (t) => {
  const profile = await proxyProfile(t);
  const old = controllerFor(t, { profiles: [profile] });
  await old.start();
  await old.dispose();
  const replacement = controllerFor(t, { profiles: [profile] });
  await replacement.start();
  const proxyUrl = process.env.HTTPS_PROXY;
  old.beforeModelRequest("https://model.invalid");
  old.afterModelRequest();
  assert.equal(process.env.HTTPS_PROXY, proxyUrl);
});

test("failed startup keeps the requested route and reports the profile label", async (t) => {
  const controller = controllerFor(t, {
    defaultMode: "direct",
    profiles: [{ name: "vpn", label: "VPN gateway", url: "http://127.0.0.1:0" }],
  });
  await assert.rejects(controller.start("vpn-full"), /VPN gateway.*unavailable/);
  assert.equal(controller.mode, "vpn-full");
  assert.equal(controller.effectiveMode, "blocked");
  await controller.select("direct");
  await assert.rejects(controller.select("vpn"), /VPN gateway.*unavailable/);
  assert.equal(controller.mode, "direct", "a failed command must preserve the previous route");
  await controller.select("direct");
});

test("initialization failure is sanitized and partial agents are released once", async (t) => {
  const flag = "PI_EGRESS_TEST_MODEL_PROXY";
  const original = process.env[flag];
  process.env[flag] = "1";
  t.after(() => {
    if (original === undefined) {
      delete process.env[flag];
    } else {
      process.env[flag] = original;
    }
  });
  const destroy = t.mock.method(ProxyAgent.prototype, "destroy");
  const controller = controllerFor(t, {
    profiles: [{ name: "vpn", url: "http://127.0.0.1:0" }],
    modelProxy: { activateEnv: flag, urlEnv: flag },
  });
  await assert.rejects(controller.start(), { message: "Could not initialize egress proxy agents; check proxy configuration" });
  assert.throws(() => getGlobalDispatcher().dispatch({ origin: "https://public.invalid", path: "/", method: "GET" }, {}), /egress is blocked/);
  await assert.rejects(controller.select("direct"), /Could not initialize/);
  const disposal = controller.dispose();
  assert.equal(controller.dispose(), disposal);
  await disposal;
  // Undici delegates its promise form to the callback form internally.
  const owned = destroy.mock.calls.filter((call) => {
    return call.arguments.length === 0;
  });
  assert.equal(owned.length, 1);
  assert.equal(owned[0].this.destroyed, true);
});

test("a cancelled selection preserves the current route and does not poison the queue", async (t) => {
  const profile = await proxyProfile(t);
  const controller = controllerFor(t, { defaultMode: "direct", profiles: [profile] });
  await controller.start();
  const cancellation = new AbortController();
  const selection = controller.select("vpn", cancellation.signal);
  const rejected = assert.rejects(selection, /selection cancelled/);
  await Promise.resolve();
  cancellation.abort(new Error("selection cancelled"));
  await rejected;
  assert.equal(controller.mode, "direct");
  assert.equal(controller.effectiveMode, "direct");
  await controller.select("vpn");
  assert.equal(controller.mode, "vpn");
});
