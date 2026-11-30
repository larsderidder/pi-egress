import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, parseConfig, parseSelection } from "../src/config.ts";
import { EgressController } from "../src/egress.ts";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import egressExtension from "../index.ts";

const profile = { name: "vpn", url: "http://127.0.0.1:8080" };

test("config normalizes profiles and inherits the connection timeout", () => {
  const config = parseConfig({
    connectTimeoutMs: 1200,
    profiles: [{ ...profile, name: " VPN " }, { name: "cloud", url: "https://[::1]", connectTimeoutMs: 200 }],
    defaultRequestProfile: "vpn",
    defaultModelProfile: "cloud",
  }, "test");
  assert.equal(config.profiles[0].name, "vpn");
  assert.equal(config.profiles[0].connectTimeoutMs, 1200);
  assert.equal(config.profiles[1].connectTimeoutMs, 200);
  assert.equal(config.profiles[1].host, "::1");
  assert.equal(config.profiles[1].port, 443);
  assert.equal(config.defaultRequestProfile, "vpn");
  assert.equal(config.defaultModelProfile, "cloud");
});

test("config rejects ambiguous names and malformed optional settings", () => {
  for (const raw of [
    { profiles: [{ ...profile, name: "auto" }] },
    { profiles: [profile, profile] },
    { profiles: [profile], connectTimeoutMs: true },
    { profiles: [profile], connectTimeoutMs: 2 ** 31 },
    { profiles: [{ ...profile, proxyTunnel: "false" }] },
    { profiles: [profile], modelProxy: null },
    { profiles: [profile], modelProxy: { activateEnv: "FLAG", urlEnv: "not a variable" } },
  ]) {
    assert.throws(() => parseConfig(raw, "test"));
  }
});

test("proxy validation errors omit URL credentials", () => {
  const password = "synthetic-proxy-password";
  for (const url of [`socks5://user:${password}@localhost`, `http://user:${password}@`]) {
    assert.throws(() => parseConfig({ profiles: [{ ...profile, url }] }, "test"), (error) => {
      assert.doesNotMatch(error.message, new RegExp(password));
      return true;
    });
  }
});

test("selectors accept only configured names, auto, and direct", () => {
  const names = new Set(["vpn"]);
  for (const value of ["direct", "auto", "vpn"]) {
    assert.equal(parseSelection(value, names), value);
  }
  for (const value of ["unknown", "full", "normal", "vpn-full", "vpn-light", "light", null, 1]) {
    assert.equal(parseSelection(value, names), undefined);
  }
});

test("defaults are independent and explicit selectors never fall back to legacy modes", () => {
  const defaults = parseConfig({ profiles: [profile] }, "test");
  assert.equal(defaults.defaultRequestProfile, "auto");
  assert.equal(defaults.defaultModelProfile, "direct");
  assert.equal(defaults.requestFallbacks, undefined);
  assert.equal(defaults.fallbackConnectTimeoutMs, 15000);
  assert.equal(defaults.profiles[0].connectTimeoutMs, 750);
  for (const key of ["defaultRequestProfile", "defaultModelProfile"]) {
    for (const value of ["missing", "vpn-full", "full", null, 1]) {
      assert.throws(() => parseConfig({ profiles: [profile], [key]: value, defaultMode: "direct" }, "test"));
    }
  }
  const explicit = parseConfig({ profiles: [profile], defaultModelProfile: "vpn", defaultMode: "direct" }, "test");
  assert.equal(explicit.defaultRequestProfile, "auto");
  assert.equal(explicit.defaultModelProfile, "vpn");
});

test("old defaults migrate only when both new defaults are absent", () => {
  for (const [defaultMode, requests, models] of [
    ["auto", "auto", "direct"], ["direct", "direct", "direct"],
    ["vpn", "vpn", "direct"], ["vpn-full", "vpn", "vpn"], ["full", "auto", "auto"],
    ["light", "auto", "direct"], ["vpn-light", "vpn", "direct"],
  ]) {
    const config = parseConfig({ profiles: [profile], defaultMode }, "test");
    assert.equal(config.defaultRequestProfile, requests);
    assert.equal(config.defaultModelProfile, models);
  }
  for (const defaultMode of ["missing-full", "direct-full", "auto-full", "direct-light"]) {
    assert.throws(() => parseConfig({ profiles: [profile], defaultMode }, "test"));
  }
});

test("missing config keeps direct install defaults while malformed existing config fails closed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "egress-config-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, "config.json");
  const missing = await loadConfig(path);
  assert.equal(missing.defaultRequestProfile, "direct");
  assert.equal(missing.defaultModelProfile, "direct");
  assert.match(missing.configError, /not found.*direct/);
  await writeFile(path, '{"url":"synthetic-proxy-password", invalid}');
  const malformed = await loadConfig(path);
  assert.equal(malformed.defaultRequestProfile, "auto");
  assert.equal(malformed.defaultModelProfile, "auto");
  assert.match(malformed.configError, /not valid JSON/);
  assert.doesNotMatch(malformed.configError, /synthetic-proxy-password/);
});


test("request fallback chains are flat, validated and separate from model selection", () => {
  const profiles = [profile, { name: "cloud", url: "http://127.0.0.1:8081" }];
  const config = parseConfig({ profiles, requestFallbacks: { vpn: ["cloud", "direct"] } }, "test");
  assert.deepEqual(config.requestFallbacks, { vpn: ["cloud", "direct"] });
  assert.equal(config.fallbackConnectTimeoutMs, 15000);
  assert.equal(config.defaultModelProfile, "direct");
  for (const requestFallbacks of [
    null, [], { auto: ["vpn"] }, { direct: ["vpn"] }, { missing: ["vpn"] },
    { vpn: [] }, { vpn: "cloud" }, { vpn: [null] }, { vpn: ["missing"] },
    { vpn: ["auto"] }, { vpn: ["vpn"] }, { vpn: ["cloud", "cloud"] },
    { vpn: ["direct", "cloud"] },
  ]) {
    assert.throws(() => parseConfig({ profiles, requestFallbacks }, "test"), /requestFallbacks/);
  }
  for (const fallbackConnectTimeoutMs of [0, -1, 1.5, true, 300001]) {
    assert.throws(() => parseConfig({ profiles, fallbackConnectTimeoutMs }, "test"), /fallbackConnectTimeoutMs/);
  }
  assert.throws(() => parseConfig({
    profiles: [{ ...profile, proxyTunnel: false }], requestFallbacks: { vpn: ["direct"] },
  }, "test"), /proxyTunnel/);
  assert.throws(() => parseConfig({
    profiles: [profile, { ...profiles[1], proxyTunnel: false }], requestFallbacks: { vpn: ["cloud"] },
  }, "test"), /proxyTunnel/);
  assert.equal(parseConfig({ profiles: [{ ...profile, proxyTunnel: false }] }, "test").profiles[0].proxyTunnel, false);
  const independent = { vpn: ["cloud"], cloud: ["vpn"] };
  assert.deepEqual(parseConfig({ profiles, requestFallbacks: independent }, "test").requestFallbacks, independent);
});


test("example config selects global to proton to direct without changing model routing", async () => {
  const text = await readFile(new URL("../config.example.json", import.meta.url), "utf8");
  const config = parseConfig(JSON.parse(text), "config.example.json");
  assert.equal(config.defaultRequestProfile, "global");
  assert.deepEqual(config.requestFallbacks, { global: ["proton", "direct"] });
  assert.equal(config.defaultModelProfile, "direct");
  assert.equal(config.fallbackConnectTimeoutMs, 15000);
  assert.ok(config.profiles.every((candidate) => candidate.proxyTunnel));
  assert.deepEqual(config.profiles[0].fallbackConnectStatuses, [409, 502, 503, 504]);
});


test("invalid existing policies and unreadable config block both public routes until explicit direct selection", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "egress-invalid-"));
  const path = join(directory, "config.json");
  const inherited = getGlobalDispatcher();
  let directCalls = 0;
  t.mock.method(inherited, "dispatch", () => {
    directCalls += 1;
    throw new Error("inherited dispatch must not run for invalid config");
  });
  t.after(async () => {
    setGlobalDispatcher(inherited);
    await rm(directory, { recursive: true, force: true });
  });
  const profiles = [
    { name: "global", url: "http://127.0.0.1:8080" },
    { name: "proton", url: "http://127.0.0.1:8081" },
  ];
  for (const contents of [
    JSON.stringify({ profiles, defaultRequestProfile: "global", requestFallbacks: { global: ["protn"] } }),
    JSON.stringify({ profiles, defaultRequestProfile: "unknown" }),
    "{malformed fixture JSON",
  ]) {
    await writeFile(path, contents);
    const config = await loadConfig(path);
    assert.equal(config.defaultRequestProfile, "auto");
    assert.equal(config.defaultModelProfile, "auto");
    const controller = new EgressController(config);
    try {
      await controller.start();
      assert.deepEqual(controller.effective, { requestProfile: "blocked", modelProfile: "blocked" });
      assert.match(controller.status, /config:/);
      assert.doesNotMatch(controller.status, /Unknown egress profile|malformed fixture JSON/);
      assert.throws(() => getGlobalDispatcher().dispatch({ origin: "http://public.invalid", method: "POST", path: "/" }, {}), /blocked/);
      controller.beforeModelRequest("http://model.invalid");
      assert.throws(() => getGlobalDispatcher().dispatch({ origin: "http://model.invalid", method: "POST", path: "/" }, {}), /blocked/);
      await controller.select({ requestProfile: "direct", modelProfile: "direct" });
      assert.deepEqual(controller.effective, { requestProfile: "direct", modelProfile: "direct" });
    } finally {
      await controller.dispose();
    }
  }
  assert.equal(directCalls, 0);
  const unreadable = await loadConfig(directory);
  assert.equal(unreadable.defaultRequestProfile, "auto");
  assert.equal(unreadable.defaultModelProfile, "auto");
  assert.match(unreadable.configError, /could not be read.*blocked/);
});


test("profile-specific fallback CONNECT statuses permit only explicit setup failures", () => {
  const statuses = [409, 502, 503, 504];
  const config = parseConfig({ profiles: [{ ...profile, fallbackConnectStatuses: statuses }] }, "test");
  assert.deepEqual(config.profiles[0].fallbackConnectStatuses, statuses);
  assert.equal(parseConfig({ profiles: [profile] }, "test").profiles[0].fallbackConnectStatuses, undefined);
  for (const fallbackConnectStatuses of [
    null, [], "409", ["409"], [409, 409], [200], [400], [401], [403], [407], [429], [500], [501], [505], [599],
  ]) {
    assert.throws(() => parseConfig({ profiles: [{ ...profile, fallbackConnectStatuses }] }, "test"), /fallbackConnectStatuses/);
  }
});


test("extension startup reports invalid policy as a config warning while both public routes stay blocked", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "egress-startup-invalid-"));
  const path = join(directory, "config.json");
  const previousPath = process.env.PI_EGRESS_CONFIG;
  const previousDispatcher = getGlobalDispatcher();
  const handlers = new Map();
  const notifications = [];
  let status;
  t.after(async () => {
    await handlers.get("session_shutdown")?.({ reason: "quit" });
    setGlobalDispatcher(previousDispatcher);
    if (previousPath === undefined) {
      delete process.env.PI_EGRESS_CONFIG;
    } else {
      process.env.PI_EGRESS_CONFIG = previousPath;
    }
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(path, JSON.stringify({
    profiles: [{ name: "global", url: "http://127.0.0.1:8080" }],
    defaultRequestProfile: "global", requestFallbacks: { global: ["protn"] },
  }));
  process.env.PI_EGRESS_CONFIG = path;
  await egressExtension({
    on(name, handler) {
      handlers.set(name, handler);
    },
    registerTool() {
      // Startup must not invoke any tools or models.
    },
    registerCommand() {
      // This test only starts and shuts down the session.
    },
  });
  await handlers.get("session_start")({ reason: "startup" }, { ui: {
    notify(message, level) {
      notifications.push({ message, level });
    },
    setStatus(_name, value) {
      status = value;
    },
  } });
  assert.equal(status, "requests: blocked; models: blocked");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].message, /requestFallbacks/);
  assert.doesNotMatch(notifications[0].message, /Unknown egress profile/);
  assert.throws(() => getGlobalDispatcher().dispatch({ origin: "http://public.invalid", method: "POST", path: "/" }, {}), /blocked/);
});
