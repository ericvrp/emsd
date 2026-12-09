import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

const RETAINED_MONTHS = 16;
const PAGE_SIZE = 4096;
const MAX_PAGES = 8192; // 32 MiB per UTC calendar month.

type ArchiveKind = "quarter" | "prices" | "weather";

export class ReplayArchive {
  private month: string | null = null;
  private db: Database | null = null;

  constructor(private readonly directory: string) {}

  record(
    kind: ArchiveKind,
    key: string,
    observedAt: Date,
    payload: unknown,
  ): void {
    const stamp = observedAt.toISOString();
    const db = this.openMonth(stamp.slice(0, 7));
    db.query(`
      INSERT INTO replay_events (kind, event_key, observed_at, payload)
      VALUES (?1, ?2, ?3, ?4) ON CONFLICT(kind, event_key) DO NOTHING
    `).run(kind, key, stamp, gzipSync(JSON.stringify(payload)));
  }

  close(): void {
    this.db?.close();
    this.db = null;
    this.month = null;
  }

  private openMonth(month: string): Database {
    if (this.db && this.month === month) return this.db;

    this.close();
    mkdirSync(this.directory, { recursive: true });
    const [year, monthNumber] = month.split("-").map(Number);
    const oldest = new Date(
      Date.UTC(year ?? 0, (monthNumber ?? 1) - RETAINED_MONTHS, 1),
    )
      .toISOString()
      .slice(0, 7);
    for (const name of readdirSync(this.directory)) {
      if (
        /^\d{4}-(0[1-9]|1[0-2])\.sqlite(?:-journal)?$/.test(name) &&
        name.slice(0, 7) < oldest
      ) {
        unlinkSync(join(this.directory, name));
      }
    }

    const db = new Database(join(this.directory, `${month}.sqlite`));
    try {
      db.exec(`
        PRAGMA page_size = ${PAGE_SIZE};
        PRAGMA max_page_count = ${MAX_PAGES};
        CREATE TABLE IF NOT EXISTS replay_events (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL,
          event_key TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          payload BLOB NOT NULL,
          UNIQUE(kind, event_key)
        );
      `);
    } catch (error) {
      db.close();
      throw error;
    }
    this.month = month;
    this.db = db;
    return db;
  }
}

/** Read one month without creating or migrating an archive. */
export function* readReplayMonth(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const events = db.query<
      {
        kind: ArchiveKind;
        event_key: string;
        observed_at: string;
        payload: Uint8Array;
      },
      []
    >(
      "SELECT kind, event_key, observed_at, payload FROM replay_events ORDER BY observed_at, id",
    );
    for (const event of events.iterate()) {
      yield {
        kind: event.kind,
        key: event.event_key,
        observedAt: event.observed_at,
        payload: JSON.parse(gunzipSync(event.payload).toString()) as unknown,
      };
    }
  } finally {
    db.close();
  }
}
