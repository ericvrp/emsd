import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReplayMonth, ReplayArchive } from "./replay-archive";

test("the archive rolls by UTC month, expires whole months and keeps the first evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "emsd-replay-"));
  const archive = new ReplayArchive(dir);
  const old = new Date("2025-08-31T23:59:59Z");
  const kept = new Date("2025-09-01T00:00:00Z");
  const current = new Date("2026-12-01T00:00:00Z");
  try {
    archive.record("quarter", "old", old, { power: 42 });
    archive.record("quarter", "kept", kept, { power: 44 });
    archive.record("quarter", "kept", kept, { power: 99 });
    writeFileSync(join(dir, "note.txt"), "Keep unrelated files");
    archive.record("prices", "current", current, { prices: [0.2, 0.6] });
    archive.close();

    expect(readdirSync(dir).sort()).toEqual([
      "2025-09.sqlite",
      "2026-12.sqlite",
      "note.txt",
    ]);
    expect([...readReplayMonth(join(dir, "2025-09.sqlite"))]).toEqual([
      {
        kind: "quarter",
        key: "kept",
        observedAt: kept.toISOString(),
        payload: { power: 44 },
      },
    ]);
    expect([...readReplayMonth(join(dir, "2026-12.sqlite"))]).toEqual([
      {
        kind: "prices",
        key: "current",
        observedAt: current.toISOString(),
        payload: { prices: [0.2, 0.6] },
      },
    ]);
  } finally {
    archive.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
