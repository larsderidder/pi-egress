import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type TLiteral } from "typebox";
import { loadConfig, parseSelection, type EgressSelection } from "./src/config.ts";
import { EgressController } from "./src/egress.ts";

const RELOAD_SELECTION = Symbol.for("pi-egress.reload-selection");
interface ReloadGlobals {
  [RELOAD_SELECTION]?: EgressSelection;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "Could not change network egress";
}

/** Parses request and model selectors, rejecting duplicate or unknown arguments. */
function commandSelection(args: string, names: Set<string>): Partial<EgressSelection> | undefined {
  const words = args.toLowerCase().split(/\s+/);
  if (words.length === 1) {
    const requestProfile = parseSelection(words[0], names);
    if (requestProfile) {
      return { requestProfile };
    }
    return undefined;
  }
  if (words.length !== 2 && words.length !== 4) {
    return undefined;
  }
  const selection: Partial<EgressSelection> = {};
  for (let index = 0; index < words.length; index += 2) {
    const profile = parseSelection(words[index + 1], names);
    if (!profile) {
      return undefined;
    }
    if (words[index] === "requests" && selection.requestProfile === undefined) {
      selection.requestProfile = profile;
    } else if (words[index] === "models" && selection.modelProfile === undefined) {
      selection.modelProfile = profile;
    } else {
      return undefined;
    }
  }
  return selection;
}

/** Registers Pi's UI and lifecycle hooks; routing resources belong to the session. */
export default async function egressExtension(pi: ExtensionAPI): Promise<void> {
  const config = await loadConfig();
  const controller = new EgressController(config);
  const names = new Set(config.profiles.map((profile) => profile.name));
  const profiles = ["auto", "direct", ...names];
  const usage = `/egress requests <profile> [models <profile>] | /egress models <profile> | /egress status; profiles: ${profiles.join(", ")}`;
  const globals = globalThis as typeof globalThis & ReloadGlobals;

  function updateStatus(ctx: ExtensionContext): void {
    ctx.ui.setStatus("egress", controller.statusLabel);
  }

  function details() {
    return {
      requested: controller.selection, effective: controller.effective, effectiveModelRoute: controller.effectiveModelRoute,
      requestChain: controller.requestChain, lastRequestHop: controller.lastRequestHop,
    };
  }

  pi.registerCommand("egress", {
    description: `Show or change request and model egress: ${usage}`,
    handler: async (args, ctx) => {
      const value = args.trim();
      if (!value || value === "status") {
        ctx.ui.notify(controller.status, "info");
        updateStatus(ctx);
        return;
      }
      const selection = commandSelection(value, names);
      if (!selection) {
        ctx.ui.notify(`Usage: ${usage}`, "error");
        return;
      }
      try {
        ctx.ui.notify(await controller.select(selection), "info");
        updateStatus(ctx);
      } catch (error) {
        ctx.ui.notify(errorMessage(error), "error");
      }
    },
  });

  const literals: TLiteral<string>[] = profiles.map((profile) => Type.Literal(profile));
  pi.registerTool({
    name: "set_egress",
    label: "Set egress",
    description: "Select Pi's request and model proxy profiles independently. Supply requestProfile, modelProfile, or both. Omitted selectors keep their current value. Profiles are defined in the egress config file; direct restores inherited settings, including an enabled legacy model proxy.",
    executionMode: "sequential",
    parameters: Type.Object({
      requestProfile: Type.Optional(Type.Union(literals)),
      modelProfile: Type.Optional(Type.Union(literals)),
      reason: Type.Optional(Type.String({ description: "Why this route is needed" })),
    }, { additionalProperties: false, anyOf: [{ required: ["requestProfile"] }, { required: ["modelProfile"] }] }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        let text = await controller.select(params, signal);
        if (params.reason) {
          text += `\nReason: ${params.reason}`;
        }
        updateStatus(ctx);
        return { content: [{ type: "text", text }], details: details() };
      } catch (error) {
        return {
          content: [{ type: "text", text: errorMessage(error) }],
          details: details(),
          isError: true,
        };
      }
    },
  });

  pi.on("session_start", async (event, ctx) => {
    let selection: EgressSelection | undefined;
    const previous = globals[RELOAD_SELECTION];
    if (event.reason === "reload" && previous) {
      // Invalid saved names must not silently reroute through a different profile.
      selection = previous;
    }
    delete globals[RELOAD_SELECTION];
    try {
      await controller.start(selection);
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
      globals[RELOAD_SELECTION] = controller.selection;
    } else {
      delete globals[RELOAD_SELECTION];
    }
    await controller.dispose();
  });
}
