import assert from "node:assert/strict";
import test from "node:test";
import { ProxyEnvironment } from "../src/environment.ts";

test("proxy environment restores inherited values and removes new variables", () => {
  const env = { HTTPS_PROXY: "http://inherited.invalid", no_proxy: "localhost", OTHER: "unchanged" };
  const original = { ...env };
  const environment = new ProxyEnvironment(env);
  environment.apply("http://session.invalid", ["localhost", ".local"]);
  assert.equal(env.HTTPS_PROXY, "http://session.invalid");
  assert.equal(env.http_proxy, "http://session.invalid");
  assert.equal(env.NO_PROXY, "localhost,.local");
  assert.equal(environment.read("https_proxy"), "http://inherited.invalid");
  environment.restore();
  assert.deepEqual(env, original);
});

test("model proxy lookup supports custom variables and both cases", () => {
  const environment = new ProxyEnvironment({ custom_proxy: "http://model.invalid" });
  assert.equal(environment.read("CUSTOM_PROXY"), "http://model.invalid");
  assert.equal(environment.read("missing"), undefined);
});

test("proxy environment retains bypass hosts from both inherited variable cases", () => {
  const env = { NO_PROXY: "localhost, upper.invalid", no_proxy: "lower.invalid,localhost" };
  const original = { ...env };
  const environment = new ProxyEnvironment(env);
  environment.apply("http://session.invalid", [".local"]);
  assert.equal(env.NO_PROXY, "localhost,upper.invalid,lower.invalid,.local");
  assert.equal(env.no_proxy, env.NO_PROXY);
  environment.restore();
  assert.deepEqual(env, original);
});
