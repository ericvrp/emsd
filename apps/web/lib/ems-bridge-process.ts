import { spawn } from "node:child_process";

const BRIDGE_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

interface BridgeProcessResult {
  stderr: string;
  stdout: string;
}

type BridgeProcessError = Error & Partial<BridgeProcessResult>;

export class BridgeProcessLimitError extends Error {}

export function runBridgeProcess(
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    forwardStderr: boolean;
    timeoutMs: number;
  },
): Promise<BridgeProcessResult> {
  return new Promise((resolve, reject) => {
    // The Bun script and LAN fallback can spawn further processes.
    const useProcessGroup = process.platform !== "win32";
    const child = spawn("bun", args, {
      cwd: options.cwd,
      env: options.env,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const output = () => ({
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    });
    const finishWithError = (error: BridgeProcessError) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(Object.assign(error, output()));
    };

    const abort = (message: string) => {
      if (settled) return;
      finishWithError(new BridgeProcessLimitError(message));

      if (useProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const deadline = setTimeout(() => {
      abort(`EMS process timed out after ${options.timeoutMs / 1000}s.`);
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > BRIDGE_MAX_BUFFER_BYTES) {
        abort("Bridge stdout exceeded max buffer.");
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > BRIDGE_MAX_BUFFER_BYTES) {
        abort("Bridge stderr exceeded max buffer.");
        return;
      }
      stderrChunks.push(chunk);
      if (options.forwardStderr) process.stderr.write(chunk);
    });

    child.once("error", finishWithError);
    child.once("close", (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        const reason = signal
          ? `Bridge process exited from signal ${signal}.`
          : `Bridge process exited with code ${code ?? "unknown"}.`;
        finishWithError(new Error(reason));
        return;
      }
      settled = true;
      clearTimeout(deadline);
      resolve(output());
    });
  });
}
