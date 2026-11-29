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

test("concurrent partial selections and refresh preserve both selectors", async (t) => {
  const profile = await proxyProfile(t);
  const controller = controllerFor(t, { profiles: [profile] });
  await controller.start();
  assert.deepEqual(controller.selection, { requestProfile: "auto", modelProfile: "direct" });

  await Promise.all([
    controller.select({ requestProfile: "direct" }),
    controller.select({ modelProfile: "vpn" }),
    controller.refresh(),
  ]);
  assert.deepEqual(controller.selection, { requestProfile: "direct", modelProfile: "vpn" });
  assert.deepEqual(controller.effective, { requestProfile: "direct", modelProfile: "vpn" });

  await controller.select({ requestProfile: "vpn" });
  assert.deepEqual(controller.selection, { requestProfile: "vpn", modelProfile: "vpn" });
  await controller.select({ modelProfile: "direct" });
  assert.deepEqual(controller.selection, { requestProfile: "vpn", modelProfile: "direct" });
});

test("shutdown cancels a pending startup probe and shares its completion", async (t) => {
  const profile = await proxyProfile(t);
  const previous = getGlobalDispatcher();
  const originalProxy = process.env.HTTPS_PROXY;
  const controller = controllerFor(t, { profiles: [profile] });
  const starting = controller.start();
  assert.throws(() => getGlobalDispatcher().dispatch({ origin: "https://public.invalid", path: "/", method: "GET" }, {}), /egress is blocked/);
  const rejected = assert.rejects(starting, /not active/);
  // Let the queued selection open its socket, but do not wait for TCP to connect.
  await Promise.resolve();
  const disposal = controller.dispose();
  const repeated = controller.dispose();
  await Promise.all([disposal, repeated, rejected]);
  assert.equal(repeated, disposal);
  assert.deepEqual(controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });
  assert.equal(getGlobalDispatcher(), previous);
  assert.equal(process.env.HTTPS_PROXY, originalProxy);
  await assert.rejects(controller.select({ requestProfile: "direct" }), /not active/);
});

test("dispatcher and environment are borrowed at startup, not factory creation", async (t) => {
  const previous = getGlobalDispatcher();
  const originalProxy = process.env.HTTPS_PROXY;
  const borrowed = new Agent();
  const destroyed = t.mock.method(borrowed, "destroy");
  const controller = controllerFor(t, { defaultRequestProfile: "direct", profiles: [] });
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
    defaultRequestProfile: "direct",
    profiles: [{ name: "vpn", label: "VPN gateway", url: "http://127.0.0.1:0" }],
  });
  await assert.rejects(controller.start({ requestProfile: "vpn", modelProfile: "vpn" }), /VPN gateway.*unavailable/);
  assert.deepEqual(controller.selection, { requestProfile: "vpn", modelProfile: "vpn" });
  assert.deepEqual(controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });
  await controller.select({ requestProfile: "direct", modelProfile: "direct" });
  await assert.rejects(controller.select({ requestProfile: "auto", modelProfile: "vpn" }), /VPN gateway.*unavailable/);
  assert.deepEqual(controller.selection, { requestProfile: "direct", modelProfile: "direct" });
  assert.deepEqual(controller.effective, { requestProfile: "direct", modelProfile: "direct" });
});


for (const [failedSelector, otherSelector] of [
  ["requestProfile", "modelProfile"], ["modelProfile", "requestProfile"],
]) {
  test(`partial ${failedSelector} recovery resolves both routes after failed startup`, async (t) => {
    const controller = controllerFor(t, {
      profiles: [{ name: "offline", url: "http://127.0.0.1:0" }],
    });
    const requested = { requestProfile: "direct", modelProfile: "direct", [failedSelector]: "offline" };
    await assert.rejects(controller.start(requested), /unavailable/);
    assert.deepEqual(controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });

    const cancellation = new AbortController();
    cancellation.abort(new Error("recovery cancelled"));
    await assert.rejects(controller.select({ [failedSelector]: "direct" }, cancellation.signal), /recovery cancelled/);
    assert.deepEqual(controller.selection, requested);
    assert.deepEqual(controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });

    await controller.select({ [failedSelector]: "direct" });
    assert.deepEqual(controller.selection, { requestProfile: "direct", modelProfile: "direct" });
    assert.deepEqual(controller.effective, { requestProfile: "direct", modelProfile: "direct" });
  });

  test(`blocked unchanged ${failedSelector} cannot be bypassed by a partial update`, async (t) => {
    const profile = await proxyProfile(t);
    const controller = controllerFor(t, {
      profiles: [profile, { name: "offline", url: "http://127.0.0.1:0" }],
    });
    const requested = { requestProfile: "direct", modelProfile: "direct", [failedSelector]: "offline" };
    await assert.rejects(controller.start(requested), /unavailable/);
    await assert.rejects(controller.select({ [otherSelector]: "vpn" }), /unavailable/);
    assert.deepEqual(controller.selection, requested);
    assert.deepEqual(controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });
  });
}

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
  await assert.rejects(controller.select({ requestProfile: "direct" }), /Could not initialize/);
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
  const controller = controllerFor(t, { defaultRequestProfile: "direct", profiles: [profile] });
  await controller.start();
  const cancellation = new AbortController();
  const selection = controller.select({ requestProfile: "auto", modelProfile: "vpn" }, cancellation.signal);
  const rejected = assert.rejects(selection, /selection cancelled/);
  await Promise.resolve();
  cancellation.abort(new Error("selection cancelled"));
  await rejected;
  assert.deepEqual(controller.selection, { requestProfile: "direct", modelProfile: "direct" });
  assert.deepEqual(controller.effective, { requestProfile: "direct", modelProfile: "direct" });
  await controller.select({ modelProfile: "vpn" });
  assert.deepEqual(controller.selection, { requestProfile: "direct", modelProfile: "vpn" });
});


test("two named routes use their own environments and commit failures atomically", async (t) => {
  const requests = { ...await proxyProfile(t), name: "requests_exit" };
  const models = { ...await proxyProfile(t), name: "models_exit" };
  const originalProxy = process.env.HTTPS_PROXY;
  const controller = controllerFor(t, {
    defaultRequestProfile: "direct",
    profiles: [requests, models, { name: "offline", url: "http://127.0.0.1:0" }],
  });
  await controller.start();
  await controller.select({ requestProfile: "requests_exit", modelProfile: "models_exit" });
  assert.equal(process.env.HTTPS_PROXY, `${requests.url}/`);
  controller.beforeModelRequest("https://model.invalid");
  assert.equal(process.env.HTTPS_PROXY, `${models.url}/`);
  controller.afterModelRequest();
  assert.equal(process.env.HTTPS_PROXY, `${requests.url}/`);

  await assert.rejects(controller.select({ requestProfile: "direct", modelProfile: "offline" }), /unavailable/);
  assert.deepEqual(controller.selection, { requestProfile: "requests_exit", modelProfile: "models_exit" });
  assert.deepEqual(controller.effective, controller.selection);
  assert.equal(process.env.HTTPS_PROXY, `${requests.url}/`);

  const cancellation = new AbortController();
  const selection = controller.select({ requestProfile: "direct", modelProfile: "models_exit" }, cancellation.signal);
  const rejected = assert.rejects(selection, /cancelled/);
  await Promise.resolve();
  await Promise.resolve();
  cancellation.abort(new Error("cancelled"));
  await rejected;
  assert.deepEqual(controller.effective, { requestProfile: "requests_exit", modelProfile: "models_exit" });
  assert.deepEqual(controller.selection, controller.effective);
  assert.equal(process.env.HTTPS_PROXY, `${requests.url}/`);

  await controller.select({ requestProfile: "direct" });
  controller.beforeModelRequest("https://model.invalid");
  assert.equal(process.env.HTTPS_PROXY, `${models.url}/`);
  controller.afterModelRequest();
  assert.equal(process.env.HTTPS_PROXY, originalProxy);
  await controller.select({ requestProfile: "requests_exit", modelProfile: "direct" });
  controller.beforeModelRequest("https://model.invalid");
  assert.equal(process.env.HTTPS_PROXY, originalProxy);
  controller.afterModelRequest();
  assert.equal(process.env.HTTPS_PROXY, `${requests.url}/`);
});

test("auto fails closed and resolves independently for requests and models", async (t) => {
  const reachable = await proxyProfile(t);
  const controller = controllerFor(t, {
    defaultRequestProfile: "direct",
    defaultModelProfile: "auto",
    profiles: [{ name: "offline", url: "http://127.0.0.1:0" }, reachable],
  });
  await controller.start();
  assert.deepEqual(controller.effective, { requestProfile: "direct", modelProfile: "vpn" });
  await controller.select({ requestProfile: "auto", modelProfile: "direct" });
  assert.deepEqual(controller.effective, { requestProfile: "vpn", modelProfile: "direct" });
  await controller.dispose();

  const unavailable = controllerFor(t, {
    profiles: [{ name: "offline", url: "http://127.0.0.1:0" }],
    defaultModelProfile: "auto",
  });
  await unavailable.start();
  assert.deepEqual(unavailable.effective, { requestProfile: "blocked", modelProfile: "blocked" });
  await unavailable.select({ requestProfile: "direct" });
  assert.deepEqual(unavailable.effective, { requestProfile: "direct", modelProfile: "blocked" });
});

test("legacy model proxy is reported and explicit named model selection overrides it", async (t) => {
  const profile = await proxyProfile(t);
  const flag = "PI_EGRESS_TEST_MODEL_PROXY";
  const proxyVariable = "PI_EGRESS_TEST_MODEL_URL";
  const previousFlag = process.env[flag];
  const previousUrl = process.env[proxyVariable];
  process.env[flag] = "1";
  process.env[proxyVariable] = "http://127.0.0.1:1234";
  t.after(() => {
    for (const [name, value] of [[flag, previousFlag], [proxyVariable, previousUrl]]) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
  const controller = controllerFor(t, {
    defaultRequestProfile: "direct",
    profiles: [profile],
    modelProxy: { activateEnv: flag, urlEnv: proxyVariable },
  });
  await controller.start();
  assert.match(controller.status, /models: inherited model proxy \(requested: direct\)/);
  const calls = [];
  t.mock.method(ProxyAgent.prototype, "dispatch", function () {
    calls.push(this);
    return true;
  });
  controller.beforeModelRequest("https://model.invalid");
  const sendModel = () => getGlobalDispatcher().dispatch({ origin: "https://model.invalid", path: "/", method: "GET" }, {});
  sendModel();
  const inherited = calls.at(-1);
  await controller.select({ modelProfile: "vpn" });
  assert.match(controller.status, /models: vpn \(requested: vpn\)/);
  sendModel();
  assert.notEqual(calls.at(-1), inherited);
  await controller.select({ modelProfile: "direct" });
  sendModel();
  assert.equal(calls.at(-1), inherited);
});

test("invalid startup selection stays blocked rather than falling back", async (t) => {
  const controller = controllerFor(t, { defaultRequestProfile: "direct", profiles: [] });
  await assert.rejects(controller.start({ requestProfile: "removed", modelProfile: "direct" }), /Unknown/);
  assert.deepEqual(controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });
  assert.throws(() => getGlobalDispatcher().dispatch({ origin: "https://public.invalid", path: "/", method: "GET" }, {}), /egress is blocked/);
});
