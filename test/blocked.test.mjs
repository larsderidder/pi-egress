import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { loadConfig, parseConfig } from "../src/config.ts";
import { EgressController } from "../src/egress.ts";

const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"];

async function fixture(t, inherited = {}, raw) {
  const original = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]));
  const previousDispatcher = getGlobalDispatcher();
  for (const key of proxyKeys) {
    delete process.env[key];
  }
  Object.assign(process.env, inherited);
  const directory = await mkdtemp(join(tmpdir(), "egress-blocked-"));
  const path = join(directory, "config.json");
  let originRequests = 0;
  const server = http.createServer((_req, res) => {
    originRequests += 1;
    res.end("origin");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  let config;
  if (raw) {
    config = parseConfig(raw, "test");
  } else {
    await writeFile(path, JSON.stringify({
      profiles: [{ name: "global", url: "http://127.0.0.1:0" }],
      defaultRequestProfile: "global", requestFallbacks: { global: ["protn"] },
    }));
    config = await loadConfig(path);
  }
  const controller = new EgressController(config);
  t.after(async () => {
    await controller.dispose();
    setGlobalDispatcher(previousDispatcher);
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await controller.start();
  return { controller, port, originRequests: () => originRequests };
}

async function childStatus(port, hostname = "public.invalid") {
  // Even a broken bypass cannot issue public DNS or reach anything outside this fixture.
  const { stdout } = await promisify(execFile)("curl", [
    "--silent", "--show-error", "--max-time", "3", "--output", "/dev/null", "--write-out", "%{http_code}",
    "--resolve", `${hostname}:${port}:127.0.0.1`, `http://${hostname}:${port}/child`,
  ]);
  return stdout;
}

function proxyGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { path: "http://public.invalid/blocked" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
  });
}

test("invalid policy denies a proxy-aware child with no inherited proxies while preserving private bypass", async (t) => {
  const state = await fixture(t);
  assert.deepEqual(state.controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });
  const denyUrl = process.env.HTTP_PROXY;
  assert.ok(denyUrl, "blocked requests need a real deny listener");
  assert.equal(await childStatus(state.port), "502");
  assert.equal(state.originRequests(), 0);
  assert.throws(() => getGlobalDispatcher().dispatch({ origin: "http://public.invalid", method: "GET", path: "/" }, {}), /blocked/);
  assert.equal(await childStatus(state.port, "localhost"), "200");
  assert.equal(state.originRequests(), 1);
  await state.controller.select({ requestProfile: "direct", modelProfile: "direct" });
  assert.equal(process.env.HTTP_PROXY, undefined);
  assert.equal(await childStatus(state.port), "200");
  assert.equal(state.originRequests(), 2);
  await state.controller.dispose();
  await assert.rejects(proxyGet(denyUrl), /ECONNREFUSED/);
});

test("blocked routing removes inherited wildcard and public bypasses instead of restoring an inherited proxy", async (t) => {
  let inheritedRequests = 0;
  const proxy = http.createServer((_req, res) => {
    inheritedRequests += 1;
    res.end("inherited proxy");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  });
  const inheritedUrl = `http://127.0.0.1:${proxy.address().port}`;
  const inherited = {
    HTTP_PROXY: inheritedUrl, HTTPS_PROXY: inheritedUrl,
    NO_PROXY: "*,public.invalid", no_proxy: "public.invalid,other-public.invalid",
  };
  const state = await fixture(t, inherited);
  const denyUrl = process.env.HTTP_PROXY;
  assert.notEqual(denyUrl, inherited.HTTP_PROXY);
  assert.ok(!process.env.NO_PROXY.split(",").includes("*"));
  assert.ok(!process.env.no_proxy.split(",").includes("public.invalid"));
  assert.equal(await childStatus(state.port), "502");
  assert.equal(state.originRequests(), 0);
  state.controller.beforeModelRequest("http://model.invalid");
  assert.equal(process.env.HTTP_PROXY, denyUrl);
  assert.equal(await childStatus(state.port), "502");
  state.controller.afterModelRequest();
  assert.equal(process.env.HTTP_PROXY, denyUrl);
  assert.equal(inheritedRequests, 0);
  await state.controller.select({ requestProfile: "direct", modelProfile: "direct" });
  for (const [key, value] of Object.entries(inherited)) {
    assert.equal(process.env[key], value);
  }
  assert.equal(await childStatus(state.port), "200");
  assert.equal(state.originRequests(), 1);
  await state.controller.dispose();
  for (const [key, value] of Object.entries(inherited)) {
    assert.equal(process.env[key], value);
  }
});

test("a blocked model uses deny environment then restores the selected request environment", async (t) => {
  const state = await fixture(t, {}, {
    profiles: [{ name: "global", url: "http://127.0.0.1:0" }],
    defaultRequestProfile: "global", defaultModelProfile: "auto", requestFallbacks: { global: ["direct"] },
    noProxy: ["*", "public.invalid"],
  });
  const requestUrl = process.env.HTTP_PROXY;
  state.controller.beforeModelRequest("http://model.invalid");
  const denyUrl = process.env.HTTP_PROXY;
  assert.notEqual(denyUrl, requestUrl);
  assert.ok(!process.env.NO_PROXY.split(",").includes("*"));
  assert.equal(await childStatus(state.port), "502");
  assert.equal(state.originRequests(), 0);
  state.controller.afterModelRequest();
  assert.equal(process.env.HTTP_PROXY, requestUrl);
  assert.equal(process.env.NO_PROXY, undefined, "a selected direct tail restores inherited settings");
  const client = net.connect(Number(new URL(denyUrl).port), "127.0.0.1");
  client.on("error", () => {
    // Disposing a listener with an incomplete HTTP header may reset this client.
  });
  await once(client, "connect");
  client.write("GET ");
  const closed = new Promise((resolve) => client.once("close", resolve));
  await state.controller.dispose();
  await closed;
  await assert.rejects(proxyGet(denyUrl), /ECONNREFUSED/);
  assert.equal(process.env.NO_PROXY, undefined);
});
