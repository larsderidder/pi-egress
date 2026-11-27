import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type TLiteral } from "typebox";
import { loadConfig, parseMode } from "./src/config.ts";
import { EgressController } from "./src/egress.ts";

const RELOAD_MODE = Symbol.for("pi-egress.reload-mode");
interface ReloadGlobals {
  [RELOAD_MODE]?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "Could not change network egress";
}

/** Registers Pi's UI and lifecycle hooks; routing resources belong to the session. */
export default async function egressExtension(pi: ExtensionAPI): Promise<void> {
  const config = await loadConfig();
  const controller = new EgressController(config);
  const names = new Set(config.profiles.map((profile) => profile.name));
  const modes = ["auto", "direct", "full", ...config.profiles.flatMap((profile) => [profile.name, `${profile.name}-full`])];
  const usage = `/egress [${modes.join("|")}]`;
  const globals = globalThis as typeof globalThis & ReloadGlobals;

  function updateStatus(ctx: ExtensionContext): void {
    ctx.ui.setStatus("egress", controller.statusLabel);
  }

  pi.registerCommand("egress", {
    description: `Show or change network egress: ${usage}`,
    handler: async (args, ctx) => {
      const value = args.trim();
      if (!value || value === "status") {
        ctx.ui.notify(controller.status, "info");
        updateStatus(ctx);
        return;
      }
      if (!parseMode(value, names)) {
        ctx.ui.notify(`Usage: ${usage}`, "error");
        return;
      }
      try {
        ctx.ui.notify(await controller.select(value), "info");
        updateStatus(ctx);
      } catch (error) {
        ctx.ui.notify(errorMessage(error), "error");
      }
    },
  });

  const literals: TLiteral<string>[] = modes.map((mode) => Type.Literal(mode));
  pi.registerTool({
    name: "set_egress",
    label: "Set egress",
    description: "Select Pi's network egress. Normal proxy modes keep model backends direct; full modes proxy model traffic too. Proxy profiles are defined in the egress config file.",
    executionMode: "sequential",
    parameters: Type.Object({
      mode: Type.Union(literals),
      reason: Type.Optional(Type.String({ description: "Why this route is needed" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        let text = await controller.select(params.mode, signal);
        if (params.reason) {
          text += `\nReason: ${params.reason}`;
        }
        updateStatus(ctx);
        return {
          content: [{ type: "text", text }],
          details: { requestedMode: controller.mode, effectiveMode: controller.effectiveMode },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: errorMessage(error) }],
          details: { requestedMode: controller.mode, effectiveMode: controller.effectiveMode },
          isError: true,
        };
      }
    },
  });

  pi.on("session_start", async (event, ctx) => {
    let mode: string | undefined;
    if (event.reason === "reload" && globals[RELOAD_MODE] && parseMode(globals[RELOAD_MODE], names)) {
      mode = globals[RELOAD_MODE];
    }
    delete globals[RELOAD_MODE];
    try {
      await controller.start(mode);
      if (config.configError) {
        ctx.ui.notify(config.configError, "warning");
      }
    } catch (error) {
      ctx.ui.notify(errorMessage(error), "error");
    }
    updateStatus(ctx);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    await controller.refresh();
    updateStatus(ctx);
  });

  pi.on("before_provider_request", (_event, ctx) => {
    controller.beforeModelRequest(ctx.model?.baseUrl);
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") {
      controller.afterModelRequest();
    }
  });

  pi.on("agent_end", () => {
    controller.afterModelRequest();
  });

  pi.on("session_shutdown", async (event) => {
    if (event.reason === "reload") {
      globals[RELOAD_MODE] = controller.mode;
    } else {
      delete globals[RELOAD_MODE];
    }
    await controller.dispose();
  });
}
