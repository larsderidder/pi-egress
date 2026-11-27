import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, modeLabel, parseConfig, parseMode } from "../src/config.ts";

const profile = { name: "vpn", url: "http://127.0.0.1:8080" };

test("config normalizes profiles and inherits the connection timeout", () => {
  const config = parseConfig({
    connectTimeoutMs: 1200,
    profiles: [{ ...profile, name: " VPN " }, { name: "cloud", url: "https://[::1]", connectTimeoutMs: 200 }],
    defaultMode: "vpn-full",
  }, "test");
  assert.equal(config.profiles[0].name, "vpn");
  assert.equal(config.profiles[0].connectTimeoutMs, 1200);
  assert.equal(config.profiles[1].connectTimeoutMs, 200);
  assert.equal(config.profiles[1].host, "::1");
  assert.equal(config.profiles[1].port, 443);
  assert.deepEqual(config.defaultMode, { routed: "vpn", full: true });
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

test("every mode label can be selected again, including auto with full routing", () => {
  const names = new Set(["vpn"]);
  for (const value of ["direct", "auto", "full", "vpn", "vpn-full", "vpn-light", "light"]) {
    const mode = parseMode(value, names);
    assert.ok(mode);
    assert.deepEqual(parseMode(modeLabel(mode), names), mode);
  }
  assert.equal(parseMode("unknown", names), undefined);
});

test("missing and malformed config fall back without exposing JSON contents", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "egress-config-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, "config.json");
  const missing = await loadConfig(path);
  assert.equal(missing.defaultMode.routed, "direct");
  assert.match(missing.configError, /could not be read/);
  await writeFile(path, '{"url":"synthetic-proxy-password", invalid}');
  const malformed = await loadConfig(path);
  assert.equal(malformed.defaultMode.routed, "direct");
  assert.match(malformed.configError, /not valid JSON/);
  assert.doesNotMatch(malformed.configError, /synthetic-proxy-password/);
});
