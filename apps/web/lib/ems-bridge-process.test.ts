import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BridgeProcessLimitError,
  runBridgeProcess,
} from "./ems-bridge-process";

test("the EMS bridge times out even when a subprocess emitted partial output", async () => {
  const started = performance.now();
  const result = runBridgeProcess(
    ["-e", 'console.log("partial"); setInterval(() => {}, 50)'],
    { forwardStderr: false, timeoutMs: 200 },
  );
  await expect(result).rejects.toBeInstanceOf(BridgeProcessLimitError);
  await expect(result).rejects.toMatchObject({
    message: "EMS process timed out after 0.2s.",
    stdout: "partial\n",
  });
  expect(performance.now() - started).toBeLessThan(2000);
});

test.skipIf(process.platform === "win32")(
  "a timeout also terminates an EMS descendant on POSIX",
  async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "emsd-bridge-timeout-"));
    const marker = join(tempDir, "descendant-finished");
    const descendant = `setTimeout(() => Bun.write(${JSON.stringify(marker)}, "done"), 1000);`;
    const parent = `
    Bun.spawn([process.execPath, "-e", ${JSON.stringify(descendant)}], {
      stdout: "inherit", stderr: "inherit",
    });
    console.log("descendant started");
    setInterval(() => {}, 50);
  `;
    try {
      await expect(
        runBridgeProcess(["-e", parent], {
          forwardStderr: false,
          timeoutMs: 300,
        }),
      ).rejects.toMatchObject({
        message: "EMS process timed out after 0.3s.",
        stdout: "descendant started\n",
      });
      await Bun.sleep(1100);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

for (const stream of ["stdout", "stderr"] as const) {
  test(`the EMS bridge retains its 10 MiB ${stream} cap`, async () => {
    const result = runBridgeProcess(
      ["-e", `process.${stream}.write(Buffer.alloc(10 * 1024 * 1024 + 1))`],
      { forwardStderr: false, timeoutMs: 3000 },
    );
    await expect(result).rejects.toBeInstanceOf(BridgeProcessLimitError);
    await expect(result).rejects.toThrow(
      `Bridge ${stream} exceeded max buffer.`,
    );
  });
}

test("the EMS bridge returns complete output before the deadline", async () => {
  await expect(
    runBridgeProcess(
      ["-e", 'console.log("response"); console.error("diagnostic")'],
      { forwardStderr: false, timeoutMs: 2000 },
    ),
  ).resolves.toEqual({ stdout: "response\n", stderr: "diagnostic\n" });
});

test("ordinary EMS exits retain their response and diagnostic output", async () => {
  await expect(
    runBridgeProcess(
      [
        "-e",
        'console.log("api error"); console.error("diagnostic"); process.exit(1)',
      ],
      { forwardStderr: false, timeoutMs: 2000 },
    ),
  ).rejects.toMatchObject({
    message: "Bridge process exited with code 1.",
    stdout: "api error\n",
    stderr: "diagnostic\n",
  });
});
