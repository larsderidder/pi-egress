import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import egressExtension from "../index.ts";

test("extension routes real requests and releases session resources", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "egress-test-"));
  const originalConfig = process.env.PI_EGRESS_CONFIG;
  const originalProxy = process.env.HTTPS_PROXY;
  const originalDispatcher = getGlobalDispatcher();
  const events = new Map();
  const commands = new Map();
  const statuses = new Map();
  const notifications = [];
  const context = {
    ui: {
      setStatus(name, value) {
        statuses.set(name, value);
      },
      notify(message, level) {
        notifications.push({ message, level });
      },
    },
  };
  let tool;
  const api = {
    registerCommand(name, command) {
      commands.set(name, command);
    },
    registerTool(definition) {
      tool = definition;
    },
    on(name, handler) {
      events.set(name, handler);
    },
  };
  const requests = [];
  const proxy = createServer((request, response) => {
    requests.push(request.url);
    response.end("proxied");
  });
  const local = createServer((_request, response) => {
    response.end("local");
  });
  t.after(async () => {
    try {
      await events.get("session_shutdown")?.({ reason: "quit" });
      assert.equal(getGlobalDispatcher(), originalDispatcher);
      assert.equal(process.env.HTTPS_PROXY, originalProxy);
    } finally {
      setGlobalDispatcher(originalDispatcher);
      if (originalConfig === undefined) {
        delete process.env.PI_EGRESS_CONFIG;
      } else {
        process.env.PI_EGRESS_CONFIG = originalConfig;
      }
      for (const server of [proxy, local]) {
        server.closeAllConnections();
        if (server.listening) {
          await new Promise((resolve) => server.close(resolve));
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}/`;
  const localUrl = `http://127.0.0.1:${local.address().port}/`;
  const configPath = join(directory, "config.json");
  await writeFile(configPath, JSON.stringify({
    defaultMode: "direct",
    profiles: [{ name: "vpn", url: proxyUrl, proxyTunnel: false }],
  }));
  process.env.PI_EGRESS_CONFIG = configPath;
  await egressExtension(api);
  assert.equal(getGlobalDispatcher(), originalDispatcher, "factory must not alter routing");
  assert.equal(tool.executionMode, "sequential");
  await events.get("session_start")({ reason: "startup" }, context);

  for (const mode of ["vpn", "vpn-full", "auto", "full"]) {
    const result = await tool.execute("test", { mode }, undefined, undefined, context);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.details.effectiveMode, "vpn");
    assert.equal(result.details.requestedMode, mode);
    assert.equal(process.env.HTTPS_PROXY, proxyUrl);
    assert.equal(await (await fetch("http://public.invalid/check")).text(), "proxied");
  }
  assert.equal(requests.length, 4);
  assert.equal(await (await fetch(localUrl)).text(), "local");
  assert.equal(requests.length, 4, "private requests must bypass the proxy, including full mode");

  const dispatcher = getGlobalDispatcher();
  const invalid = await tool.execute("test", { mode: "unknown" }, undefined, undefined, context);
  assert.equal(invalid.isError, true);
  assert.equal(getGlobalDispatcher(), dispatcher);
  assert.equal(process.env.HTTPS_PROXY, proxyUrl);
  assert.equal(invalid.details.effectiveMode, "vpn");

  const cancellation = new AbortController();
  cancellation.abort(new Error("selection cancelled"));
  const cancelled = await tool.execute("test", { mode: "direct" }, cancellation.signal, undefined, context);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content[0].text, /selection cancelled/);
  assert.equal(cancelled.details.effectiveMode, "vpn");
  assert.equal(process.env.HTTPS_PROXY, proxyUrl);

  await commands.get("egress").handler("vpn", context);
  events.get("before_provider_request")({}, { model: { baseUrl: "https://model.invalid" } });
  assert.equal(process.env.HTTPS_PROXY, originalProxy);
  events.get("message_end")({ message: { role: "user" } });
  assert.equal(process.env.HTTPS_PROXY, originalProxy);
  events.get("message_end")({ message: { role: "assistant" } });
  assert.equal(process.env.HTTPS_PROXY, proxyUrl);

  await events.get("session_shutdown")({ reason: "reload" });
  assert.equal(getGlobalDispatcher(), originalDispatcher);
  await egressExtension(api);
  await events.get("session_start")({ reason: "reload" }, context);
  await commands.get("egress").handler("status", context);
  assert.match(notifications.at(-1).message, /requested: vpn;/);
  assert.equal(statuses.get("egress"), "vpn");
  assert.equal(await (await fetch("http://public.invalid/reloaded")).text(), "proxied");

  await commands.get("egress").handler("direct", context);
  assert.equal(process.env.HTTPS_PROXY, originalProxy);
  assert.equal(statuses.get("egress"), "direct");
});
