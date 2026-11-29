import { Command } from "commander";
import type { LegacyCodexRecoveryResult } from "@getpaseo/server/daemon-recovery";
import { withOutput, type CommandOptions, type SingleResult } from "../../output/index.js";
import { addJsonOption, addLocalDaemonOptions } from "../../utils/command-options.js";

interface RecoveryOptions extends CommandOptions {
  codexHome?: string;
  threadId?: string;
  apply?: boolean;
}

async function runRecovery(
  agentId: string,
  options: RecoveryOptions,
  _command: Command,
): Promise<SingleResult<LegacyCodexRecoveryResult>> {
  if (options.daemonTarget.kind !== "instance")
    throw new Error("Recovery requires a local daemon home");
  if (!options.codexHome) throw new Error("Recovery requires the original Codex account home");
  const { recoverLegacyCodexHandle } = await import("@getpaseo/server/daemon-recovery");
  const result = await recoverLegacyCodexHandle({
    home: options.daemonTarget.home,
    codexHome: options.codexHome,
    agentId,
    threadId: options.threadId,
    apply: options.apply === true,
  });
  return {
    type: "single",
    data: result,
    schema: {
      idField: "action",
      columns: [],
      renderHuman: () => {
        if (result.action === "repaired") return "Recovered the original Codex handle.";
        if (result.action === "already-repaired")
          return "The original Codex handle is already saved.";
        return `Verified native thread ${result.threadId}. After stopping the daemon, use --apply --thread-id ${result.threadId} to save the repair.`;
      },
    },
  };
}

export function daemonRecoverCodexCommand(): Command {
  return addJsonOption(
    addLocalDaemonOptions(
      new Command("recover-codex-handle")
        .description("Preview or recover a missing Codex handle in a local daemon")
        .argument("<agent-id>", "Existing Paseo agent UUID")
        .option("--thread-id <id>", "Original native thread UUID returned by preview")
        .requiredOption("--codex-home <path>", "Verified original native Codex account home")
        .option("--apply", "Persist the verified binding"),
    ),
  ).action(withOutput(runRecovery));
}
