export interface DaemonOptions {
  verbose: boolean;
  shadowEconomics: boolean;
}

export function formatDaemonHelpText(command = "daemon"): string {
  return [
    "Usage:",
    `  ${command} [--verbose] [--shadow-economics]`,
    "",
    "Options:",
    "  --shadow-economics   Compatibility flag; shadow collection is on by default",
    "  --verbose, -v        Emit strategy decision logs during polling",
    "  --help, -h           Show daemon option help",
  ].join("\n");
}

export function parseDaemonOptions(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): DaemonOptions | null {
  const options: DaemonOptions = {
    verbose: isEnabled(env.EMSD_VERBOSE),
    shadowEconomics: true,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h" || arg === "help") {
      return null;
    }

    if (arg === "--verbose" || arg === "-v") {
      options.verbose = true;
      continue;
    }

    if (arg === "--shadow-economics") {
      options.shadowEconomics = true;
      continue;
    }

    throw new Error(`Unknown daemon option: ${arg}`);
  }

  return options;
}

function isEnabled(value: string | undefined): boolean {
  if (!value) {
    return false;
  }

  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}
