import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { parseConfig } from "../src/config.ts";
import { EgressController } from "../src/egress.ts";

/** Exercise public-host routing over loopback without relying on public DNS. */
async function fixture(t, legacy = false) {
  const previous = getGlobalDispatcher();
  const initialProxy = process.env.HTTPS_PROXY;
  const originalCapture = process.env.PI_EGRESS_TEST_CAPTURE;
  const originalCaptureUrl = process.env.PI_EGRESS_TEST_CAPTURE_URL;
  const inherited = new Agent({
    connect: {
      lookup(_host, options, callback) {
        if (options.all) {
          callback(null, [{ address: "127.0.0.1", family: 4 }]);
        } else {
          callback(null, "127.0.0.1", 4);
        }
      },
    },
  });
  let proxied = 0;
  const origin = createServer((_request, response) => {
    response.end("direct");
  });
  const proxy = createServer((_request, response) => {
    proxied++;
    response.end("proxied");
  });
  const tunnels = new Set();
  proxy.on("connect", (_request, socket) => {
    tunnels.add(socket);
    socket.on("close", () => tunnels.delete(socket));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.once("data", () => {
      proxied++;
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nproxied");
    });
  });
  const replacements = [];
  let controller;
  t.after(async () => {
    await controller?.dispose();
    setGlobalDispatcher(previous);
    await Promise.all([inherited.destroy(), ...replacements.map((agent) => agent.destroy())]);
    for (const socket of tunnels) {
      socket.destroy();
    }
    for (const [key, value] of [
      ["PI_EGRESS_TEST_CAPTURE", originalCapture],
      ["PI_EGRESS_TEST_CAPTURE_URL", originalCaptureUrl],
    ]) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    for (const server of [origin, proxy]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
  for (const server of [origin, proxy]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  setGlobalDispatcher(inherited);
  const config = {
    defaultRequestProfile: "vpn",
    defaultModelProfile: "direct",
    profiles: [{ name: "vpn", url: `http://127.0.0.1:${proxy.address().port}`, proxyTunnel: false }],
  };
  if (legacy) {
    process.env.PI_EGRESS_TEST_CAPTURE = "1";
    process.env.PI_EGRESS_TEST_CAPTURE_URL = config.profiles[0].url;
    config.modelProxy = { activateEnv: "PI_EGRESS_TEST_CAPTURE", urlEnv: "PI_EGRESS_TEST_CAPTURE_URL" };
  }
  controller = new EgressController(parseConfig(config, "test"));
  await controller.start();
  const router = getGlobalDispatcher();
  const modelUrl = `http://model.invalid:${origin.address().port}`;
  controller.beforeModelRequest(modelUrl);
  controller.afterModelRequest();
  return {
    controller,
    router,
    inherited,
    modelUrl,
    initialProxy,
    proxied() {
      return proxied;
    },
    replaceDispatcher() {
      // Pi reconfigures its dispatcher after extension startup during /reload.
      const replacement = new EnvHttpProxyAgent({ proxyTunnel: false });
      replacements.push(replacement);
      setGlobalDispatcher(replacement);
      return replacement;
    },
  };
}

for (const boundary of ["refresh", "selection", "model", "tools"]) {
  test(`${boundary} restores routing after Pi replaces the dispatcher during reload`, async (t) => {
    const state = await fixture(t);
    const replacement = state.replaceDispatcher();
    if (boundary === "refresh") {
      await state.controller.refresh();
    } else if (boundary === "selection") {
      await state.controller.select({ modelProfile: "direct" });
    } else if (boundary === "model") {
      state.controller.beforeModelRequest(state.modelUrl);
    } else {
      state.controller.afterModelRequest();
    }
    assert.ok(getGlobalDispatcher() === state.router, "the egress dispatcher must be active");
    state.controller.beforeModelRequest(state.modelUrl);
    assert.equal(await (await fetch(state.modelUrl)).text(), "direct");
    state.controller.afterModelRequest();
    assert.equal(await (await fetch("http://tools.invalid/check")).text(), "proxied");
    assert.equal(state.proxied(), 1, "model traffic must not use the request proxy");
    assert.equal(replacement.destroyed, false, "a replaced host dispatcher is not owned by egress");
    await state.controller.dispose();
    assert.ok(getGlobalDispatcher() === state.inherited, "direct must keep its original startup dispatcher");
    assert.equal(state.inherited.destroyed, false);
  });
}

test("a destroyed replacement is not adopted as the direct route", async (t) => {
  const state = await fixture(t);
  const replacement = state.replaceDispatcher();
  await replacement.destroy();
  state.controller.beforeModelRequest(state.modelUrl);
  assert.equal(await (await fetch(state.modelUrl)).text(), "direct");
  assert.ok(getGlobalDispatcher() === state.router);
});

test("disposed controllers cannot reclaim a replacement session's dispatcher", async (t) => {
  const state = await fixture(t);
  await state.controller.dispose();
  const replacement = state.replaceDispatcher();
  state.controller.beforeModelRequest(state.modelUrl);
  state.controller.afterModelRequest();
  await assert.rejects(state.controller.refresh(), /not active/);
  assert.ok(getGlobalDispatcher() === replacement);
});

for (const legacy of [false, true]) {
  for (const firstDisposed of ["parent", "child"]) {
    test(`overlapping controllers (model proxy: ${legacy}) preserve live routes when ${firstDisposed} shuts down first`, async (t) => {
      const state = await fixture(t, legacy);
      if (legacy) {
        state.controller.beforeModelRequest(state.modelUrl);
        assert.equal(await (await fetch(state.modelUrl)).text(), "proxied");
        state.controller.afterModelRequest();
      }
      const child = new EgressController(parseConfig({ defaultRequestProfile: "direct", profiles: [] }, "test"));
      t.after(() => child.dispose());
      await child.start();
      child.beforeModelRequest(state.modelUrl);
      const childRouter = getGlobalDispatcher();
      if (firstDisposed === "parent") {
        await state.controller.dispose();
        assert.ok(getGlobalDispatcher() === childRouter);
        assert.equal(await (await fetch(state.modelUrl)).text(), "direct");
        child.afterModelRequest();
        assert.equal(
          process.env.HTTPS_PROXY,
          state.initialProxy,
          "inactive shutdown cannot restore its environment over the child",
        );
        await child.dispose();
        assert.ok(
          getGlobalDispatcher() === state.inherited,
          "the final owner restores the host, not a disposed wrapper",
        );
      } else {
        await child.dispose();
        assert.ok(getGlobalDispatcher() === state.router);
        assert.equal(await (await fetch("http://tools.invalid/check")).text(), "proxied");
        state.controller.beforeModelRequest(state.modelUrl);
        let expected = "direct";
        if (legacy) {
          expected = "proxied";
        }
        assert.equal(await (await fetch(state.modelUrl)).text(), expected);
      }
    });
  }
}

test("handoff waits for the next owner's deny listener without clearing proxy variables", async (t) => {
  const previous = getGlobalDispatcher();
  const originalProxy = process.env.HTTPS_PROXY;
  const starting = new EgressController(parseConfig({ profiles: [] }, "test"));
  const active = new EgressController(parseConfig({ defaultRequestProfile: "direct", profiles: [] }, "test"));
  let ready;
  const gate = new Promise((resolve) => {
    ready = resolve;
  });
  const startDenyProxy = starting.startDenyProxy.bind(starting);
  t.mock.method(starting, "startDenyProxy", async () => {
    await gate;
    await startDenyProxy();
  });
  t.after(async () => {
    ready();
    await active.dispose();
    await starting.dispose();
    setGlobalDispatcher(previous);
  });
  const startup = starting.start();
  await active.start();
  const disposing = active.dispose();
  const blockedProxy = process.env.HTTPS_PROXY;
  assert.ok(blockedProxy, "outgoing listener keeps proxy-aware children blocked during handoff");
  assert.notEqual(blockedProxy, originalProxy);
  ready();
  await Promise.all([startup, disposing]);
  assert.ok(process.env.HTTPS_PROXY);
  assert.equal(starting.effective.requestProfile, "blocked");
  assert.equal((await fetch(process.env.HTTPS_PROXY)).status, 502);
});

test("a late shutdown cannot restore environment over a new group of sessions", async (t) => {
  const previous = getGlobalDispatcher();
  const starting = new EgressController(parseConfig({ profiles: [] }, "test"));
  const active = new EgressController(parseConfig({ defaultRequestProfile: "direct", profiles: [] }, "test"));
  let ready;
  const gate = new Promise((resolve) => {
    ready = resolve;
  });
  const startDenyProxy = starting.startDenyProxy.bind(starting);
  t.mock.method(starting, "startDenyProxy", async () => {
    await gate;
    await startDenyProxy();
  });
  const proxy = createServer((_request, response) => {
    response.end();
  });
  let replacement;
  t.after(async () => {
    ready();
    await active.dispose();
    await starting.dispose();
    await replacement?.dispose();
    setGlobalDispatcher(previous);
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const startup = assert.rejects(starting.start(), /not active/);
  await active.start();
  const activeShutdown = active.dispose();
  const startingShutdown = starting.dispose();
  replacement = new EgressController(
    parseConfig(
      {
        profiles: [{ name: "vpn", url: `http://127.0.0.1:${proxy.address().port}` }],
      },
      "test",
    ),
  );
  await replacement.start();
  const replacementRouter = getGlobalDispatcher();
  const replacementProxy = process.env.HTTPS_PROXY;
  ready();
  await Promise.all([startup, activeShutdown, startingShutdown]);
  assert.ok(getGlobalDispatcher() === replacementRouter);
  assert.equal(process.env.HTTPS_PROXY, replacementProxy);
});
