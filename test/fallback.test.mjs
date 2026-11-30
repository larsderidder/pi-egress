import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import tls from "node:tls";
import { getGlobalDispatcher, request } from "undici";
import { parseConfig } from "../src/config.ts";
import { EgressController } from "../src/egress.ts";
import { RequestFallback } from "../src/fallback.ts";

async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {
      // Fixtures deliberately reject and reset connections.
    });
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

async function proxy(t, originPort, status = 200, server = http.createServer()) {
  const connects = [];
  server.on("connect", (req, client, head) => {
    connects.push({ authority: req.url, auth: req.headers["proxy-authorization"] });
    if (status === 0) {
      return;
    }
    if (status !== 200) {
      client.end(`HTTP/1.1 ${status} Unavailable\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const upstream = net.connect(originPort, "127.0.0.1");
    upstream.on("error", () => client.destroy());
    client.once("close", () => upstream.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) {
        upstream.write(head);
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });
  const port = await listen(t, server);
  let scheme = "http";
  if (server instanceof https.Server) {
    scheme = "https";
  }
  return { name: `proxy_${port}`, url: `${scheme}://127.0.0.1:${port}`, proxyTunnel: true, connects, server };
}

function fallback(t, hops, options) {
  const value = new RequestFallback(hops, 1000, options);
  t.after(() => value.close());
  return value;
}

function certificate(t) {
  const directory = mkdtempSync(join(tmpdir(), "egress-tls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=public.invalid",
    "-addext", "subjectAltName=DNS:public.invalid,IP:127.0.0.1"], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

test("connection setup falls back in order and consumes a streaming POST once", async (t) => {
  let received = "";
  let calls = 0;
  const port = await listen(t, http.createServer(async (req, res) => {
    calls += 1;
    for await (const chunk of req) {
      received += chunk;
    }
    res.end("ok");
  }));
  const primary = await proxy(t, port, 503);
  const secondary = await proxy(t, port);
  const chain = fallback(t, [primary, secondary, "direct"]);
  let yielded = 0;
  const upload = Readable.from((async function* () {
    for (const part of ["first", "second"]) {
      yielded += 1;
      yield part;
    }
  })());
  const response = await request(`http://public.invalid:${port}/upload`, {
    dispatcher: chain.dispatcher, method: "POST", body: upload,
  });
  assert.equal(await response.body.text(), "ok");
  assert.equal(received, "firstsecond");
  assert.equal(calls, 1);
  assert.equal(yielded, 2);
  assert.equal(primary.connects.length, 1);
  assert.equal(secondary.connects.length, 1);
  assert.equal(chain.lastHop, secondary.name);
});

test("explicit direct tail and per-profile CONNECT 409 opt-in work", async (t) => {
  const port = await listen(t, http.createServer((_req, res) => res.end("direct")));
  const primary = await proxy(t, port, 409);
  let directCalls = 0;
  const directConnect = () => {
    directCalls += 1;
    return net.connect(port, "127.0.0.1");
  };
  const strict = fallback(t, [primary, "direct"], { directConnect });
  await assert.rejects(request(`http://public.invalid:${port}`, { dispatcher: strict.dispatcher }));
  assert.equal(directCalls, 0);
  primary.fallbackConnectStatuses = [409, 502, 503, 504];
  const opted = fallback(t, [primary, "direct"], { directConnect });
  const response = await request(`http://public.invalid:${port}`, { dispatcher: opted.dispatcher });
  assert.equal(await response.body.text(), "direct");
  assert.equal(opted.lastHop, "direct");
  assert.equal(directCalls, 1);
});


for (const failure of ["refused", "timeout"]) {
  test(`${failure} proxy setup advances to the next hop`, async (t) => {
    const port = await listen(t, http.createServer((_req, res) => res.end("ok")));
    let primary = { name: "offline", url: "http://127.0.0.1:0", proxyTunnel: true };
    if (failure === "timeout") {
      primary = await proxy(t, port, 0);
    }
    const secondary = await proxy(t, port);
    const chain = new RequestFallback([primary, secondary], 50);
    t.after(() => chain.close());
    const response = await request(`http://public.invalid:${port}`, { dispatcher: chain.dispatcher });
    assert.equal(await response.body.text(), "ok");
    assert.equal(secondary.connects.length, 1);
    assert.equal(chain.lastHop, secondary.name);
  });
}

test("IPv6 target authorities stay bracketed on the proxy hop", async (t) => {
  const port = await listen(t, http.createServer((_req, res) => res.end("ok")));
  const primary = await proxy(t, port);
  const chain = fallback(t, [primary]);
  const response = await request(`http://[2001:db8::1]:${port}`, { dispatcher: chain.dispatcher });
  assert.equal(await response.body.text(), "ok");
  assert.equal(primary.connects[0].authority, `[2001:db8::1]:${port}`);
});

test("auth rejection stops the chain and proxy credentials never reach the origin", async (t) => {
  let originAuth;
  const port = await listen(t, http.createServer((req, res) => {
    originAuth = req.headers["proxy-authorization"];
    res.end("ok");
  }));
  const denied = await proxy(t, port, 407);
  const secondary = await proxy(t, port);
  const strict = fallback(t, [denied, secondary]);
  await assert.rejects(request(`http://public.invalid:${port}`, { dispatcher: strict.dispatcher }));
  assert.equal(secondary.connects.length, 0);
  secondary.url = secondary.url.replace("://", "://fixture:password@");
  const authenticated = fallback(t, [secondary]);
  const response = await request(`http://public.invalid:${port}`, { dispatcher: authenticated.dispatcher });
  await response.body.dump();
  assert.equal(secondary.connects[0].auth, `Basic ${Buffer.from("fixture:password").toString("base64")}`);
  assert.equal(originAuth, undefined);
});

test("origin status and disconnect after sending a POST never select another hop", async (t) => {
  let calls = 0;
  const port = await listen(t, http.createServer((req, res) => {
    calls += 1;
    req.resume();
    if (req.url === "/reset") {
      req.socket.destroy();
    } else {
      res.writeHead(409);
      res.end("conflict");
    }
  }));
  const primary = await proxy(t, port);
  const secondary = await proxy(t, port);
  const chain = fallback(t, [primary, secondary]);
  const response = await request(`http://public.invalid:${port}/status`, { dispatcher: chain.dispatcher });
  assert.equal(response.statusCode, 409);
  await response.body.dump();
  await assert.rejects(request(`http://public.invalid:${port}/reset`, {
    dispatcher: chain.dispatcher, method: "POST", body: "payload",
  }));
  assert.equal(calls, 2);
  assert.equal(secondary.connects.length, 0);
});

test("origin TLS and HTTPS proxy certificate validation remain enabled", async (t) => {
  const credentials = certificate(t);
  const originPort = await listen(t, https.createServer(credentials, (_req, res) => res.end("secure")));
  const primary = await proxy(t, originPort);
  const secondary = await proxy(t, originPort);
  const untrusted = fallback(t, [primary, secondary]);
  await assert.rejects(request(`https://public.invalid:${originPort}`, { dispatcher: untrusted.dispatcher }));
  assert.equal(secondary.connects.length, 0);

  const proxyTls = await proxy(t, originPort, 200, https.createServer(credentials));
  const untrustedProxy = fallback(t, [proxyTls, secondary]);
  await assert.rejects(request(`https://public.invalid:${originPort}`, { dispatcher: untrustedProxy.dispatcher }));
  assert.equal(proxyTls.connects.length, 0);
  assert.equal(secondary.connects.length, 0);

  const original = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...original, credentials.cert.toString()]);
  t.after(() => tls.setDefaultCACertificates(original));
  const trusted = fallback(t, [proxyTls]);
  const response = await request(`https://public.invalid:${originPort}`, { dispatcher: trusted.dispatcher });
  assert.equal(await response.body.text(), "secure");
});

test("shutdown cancels pending setup and close is idempotent", async (t) => {
  const hanging = await proxy(t, 1, 0);
  const chain = fallback(t, [hanging, "direct"]);
  const connecting = once(hanging.server, "connect");
  const pending = request("http://public.invalid/", { dispatcher: chain.dispatcher });
  const rejected = assert.rejects(pending);
  await connecting;
  const closed = chain.close();
  assert.equal(chain.close(), closed);
  await Promise.all([closed, rejected]);
  assert.equal(chain.lastHop, undefined);
});

test("controller keeps model routing separate and exports a normal proxy URL", async (t) => {
  const port = await listen(t, http.createServer((_req, res) => res.end("ok")));
  const first = { ...await proxy(t, port, 503), name: "global" };
  const second = { ...await proxy(t, port), name: "proton" };
  const controller = new EgressController(parseConfig({
    profiles: [first, second], defaultRequestProfile: "global", defaultModelProfile: "direct",
    requestFallbacks: { global: ["proton", "direct"] },
  }, "test"));
  t.after(() => controller.dispose());
  const inherited = process.env.HTTPS_PROXY;
  await controller.start();
  assert.equal(process.env.HTTPS_PROXY, `${first.url}/`);
  controller.beforeModelRequest("https://model.invalid");
  assert.equal(process.env.HTTPS_PROXY, inherited);
  controller.afterModelRequest();
  const response = await request(`http://public.invalid:${port}/`, { dispatcher: getGlobalDispatcher() });
  await response.body.dump();
  assert.equal(controller.lastRequestHop, "proton");
  controller.afterModelRequest();
  assert.equal(process.env.HTTPS_PROXY, `${second.url}/`);
  assert.equal(controller.effective.modelProfile, "direct");
});
