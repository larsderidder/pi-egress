import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, parseConfig, parseSelection } from "../src/config.ts";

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

test("missing and malformed config fall back without exposing JSON contents", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "egress-config-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, "config.json");
  const missing = await loadConfig(path);
  assert.equal(missing.defaultRequestProfile, "direct");
  assert.equal(missing.defaultModelProfile, "direct");
  assert.match(missing.configError, /could not be read/);
  await writeFile(path, '{"url":"synthetic-proxy-password", invalid}');
  const malformed = await loadConfig(path);
  assert.equal(malformed.defaultRequestProfile, "direct");
  assert.equal(malformed.defaultModelProfile, "direct");
  assert.match(malformed.configError, /not valid JSON/);
  assert.doesNotMatch(malformed.configError, /synthetic-proxy-password/);
});
