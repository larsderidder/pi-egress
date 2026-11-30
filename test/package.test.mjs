import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const piCli = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

/** Runs package commands without inheriting model credentials or Pi settings. */
function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${command} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test("npm tarball installs and loads as a Pi package", { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "egress-package-"));
  let child;
  let lines;
  t.after(async () => {
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "close");
        child.stdin.end();
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      lines?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    // Reuse npm ci's cached tarballs, but never the user's npm configuration.
    npm_config_cache: join(process.env.HOME, ".npm"),
    npm_config_userconfig: join(directory, "npmrc"),
    npm_config_globalconfig: join(directory, "global-npmrc"),
    PI_CODING_AGENT_DIR: join(directory, "agent"),
    PI_EGRESS_CONFIG: join(directory, "config.json"),
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    TERM: "dumb",
  };
  await writeFile(env.PI_EGRESS_CONFIG, JSON.stringify({ defaultRequestProfile: "direct", defaultModelProfile: "direct", profiles: [] }));

  // This test is part of prepack, so packing here must skip lifecycle scripts.
  const [archive] = JSON.parse(run("npm", [
    "pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", directory,
  ], root, env));
  assert.deepEqual(archive.files.map((file) => {
    return file.path;
  }).sort(), [
    "LICENSE", "README.md", "config.example.json", "index.ts", "package.json",
    "src/config.ts", "src/dispatcher.ts", "src/egress.ts", "src/environment.ts", "src/fallback.ts", "src/routing.ts",
  ]);

  const consumer = join(directory, "consumer");
  const sourceLock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const tarball = `file:${join(directory, archive.filename)}`;
  const dependencies = { "pi-egress": tarball };
  const packages = { "": { dependencies } };
  // npm ci caches locked tarballs, but a fresh cache need not contain registry metadata.
  for (const [path, entry] of Object.entries(sourceLock.packages)) {
    if (path && !entry.dev) {
      packages[path] = entry;
    }
  }
  packages["node_modules/pi-egress"] = {
    version: manifest.version,
    resolved: tarball,
    integrity: archive.integrity,
    dependencies: manifest.dependencies,
    peerDependencies: manifest.peerDependencies,
    engines: manifest.engines,
  };
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), JSON.stringify({ private: true, dependencies }));
  await writeFile(join(consumer, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, requires: true, packages }));
  // Match Pi's omitted peer installation, then verify its actual loader below.
  run("npm", [
    "ci", "--prefix", consumer, "--omit=dev", "--legacy-peer-deps",
    "--ignore-scripts", "--offline", "--no-audit", "--no-fund",
  ], directory, env);
  const installed = join(consumer, "node_modules/pi-egress");
  await access(join(consumer, "node_modules/undici/package.json"));
  await assert.rejects(access(join(consumer, "node_modules/typebox")), { code: "ENOENT" });
  await assert.rejects(access(join(consumer, "node_modules/@earendil-works/pi-coding-agent")), { code: "ENOENT" });

  run(process.execPath, [piCli, "install", installed], directory, env);
  const settings = JSON.parse(await readFile(join(env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"));
  assert.deepEqual(settings.packages.map((source) => {
    return resolve(env.PI_CODING_AGENT_DIR, source);
  }), [installed]);

  child = spawn(process.execPath, [
    piCli, "--mode", "rpc", "--offline", "--no-session", "--no-mcp", "--no-skills",
    "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
  ], { cwd: directory, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let failure;
  const events = [];
  const pending = new Map();
  function fail(error) {
    failure = error;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  }
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.on("error", fail);
  child.on("exit", (code, signal) => {
    fail(new Error(`Pi exited (${code ?? signal}): ${stderr}`));
  });
  child.stdin.on("error", fail);
  lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      fail(new Error(`Invalid RPC output: ${line}`));
      return;
    }
    if (message.type === "agent_start") {
      child.kill("SIGKILL");
      fail(new Error("Package test unexpectedly started an agent run"));
      return;
    }
    events.push(message);
    const request = pending.get(message.id);
    if (message.type === "response" && request) {
      clearTimeout(request.timer);
      pending.delete(message.id);
      request.resolve(message);
    }
  });

  let sequence = 0;
  async function request(type, data = {}) {
    if (failure) {
      throw failure;
    }
    const id = String(++sequence);
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${type} timed out: ${stderr}`));
      }, 30_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, type, ...data })}\n`);
    });
    assert.equal(response.success, true, JSON.stringify(response));
    return response;
  }

  const commands = await request("get_commands");
  const egress = commands.data.commands.filter((command) => {
    return command.name === "egress";
  });
  assert.equal(egress.length, 1, JSON.stringify(commands));
  assert.equal(egress[0].sourceInfo.path, join(installed, "index.ts"));

  // Confirm the command exists before submitting a prompt, so it cannot fall through to a model.
  const result = await request("prompt", { message: "/egress direct" });
  assert.equal(result.data.disposition, "handled");
  assert.ok(events.some((event) => {
    return event.type === "extension_ui_request" && event.method === "notify"
      && event.message.includes("egress: requests: direct (requested: direct); models: direct (requested: direct)");
  }), JSON.stringify(events));
  assert.doesNotMatch(stderr, /Failed to load extension|Extension error/i);
});
