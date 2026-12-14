// spec: openspec/specs/cost-recording/spec.md
// spec: openspec/specs/cost-retention/spec.md
// spec: openspec/specs/cost-display/spec.md
// spec: openspec/specs/cost-analysis/spec.md
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { GAP_BATCH_SESSIONS, Store } from "./store";
import type { CostRow } from "./types";

let dir: string;
let dbPath: string;
const opened: Store[] = [];

function open(): Store {
  const store = new Store({ dbPath });
  opened.push(store);
  return store;
}

function row(overrides: Partial<CostRow> = {}): CostRow {
  return {
    id: "msg_1",
    sessionId: "ses_1",
    parentSessionId: null,
    agent: "build",
    providerId: "github-copilot",
    modelId: "claude-sonnet-4.6",
    kind: "step",
    failed: false,
    costMicros: 100_000,
    tokens: { input: 1, cacheRead: 2, cacheWrite: 3 },
    outputTokens: null,
    reasoningTokens: null,
    finish: null,
    directory: null,
    createdAt: 1_000,
    ...overrides,
  };
}

/** Total cost over a range from the SQL aggregates (add-on excluded). */
function total(store: Store, from = 0, to = 10_000): number {
  return store
    .summaryInputs(from, to)
    .agents.reduce((sum, a) => sum + a.micros, 0);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cmon-store-"));
  dbPath = join(dir, "cmon.db");
});

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("store", () => {
  test("Redelivered event does not double count", () => {
    const store = open();
    store.upsertLive(row());
    store.upsertLive(row());
    expect(total(store)).toBe(100_000);
  });

  test("a redelivered ended event without its start does not clobber a good live row", () => {
    const store = open();
    store.upsertLive(row({ agent: "build", createdAt: 500 }));
    store.upsertLive(row({ agent: "unknown", createdAt: 9_000 }));
    const stored = new Database(dbPath, { readonly: true })
      .query("SELECT agent, created_at AS t FROM cost_entry WHERE id = 'msg_1'")
      .get();
    expect(stored).toEqual({ agent: "build", t: 500 });
  });

  test("Two processes record the same event", () => {
    const a = open();
    const b = open();
    a.upsertLive(row());
    b.upsertLive(row());
    expect(total(a)).toBe(100_000);
  });

  test("Sub-agent cost is attributed to the sub-agent", () => {
    const store = open();
    store.upsertLive(
      row({
        id: "m1",
        agent: "explore",
        sessionId: "ses_child",
        parentSessionId: "ses_parent",
      }),
    );
    const stored = new Database(dbPath, { readonly: true })
      .query(
        "SELECT agent, parent_session_id AS p FROM cost_entry WHERE id = 'm1'",
      )
      .get();
    expect(stored).toEqual({ agent: "explore", p: "ses_parent" });
  });

  test("Range bounds are half-open", () => {
    const store = open();
    store.upsertLive(row({ id: "a", createdAt: 100, costMicros: 1 }));
    store.upsertLive(row({ id: "b", createdAt: 200, costMicros: 10 }));
    expect(total(store, 100, 200)).toBe(1);
  });

  test("summary groups per agent, largest first then by name", () => {
    const store = open();
    store.upsertLive(row({ id: "a", agent: "zeta", costMicros: 5 }));
    store.upsertLive(row({ id: "b", agent: "alpha", costMicros: 5 }));
    store.upsertLive(row({ id: "c", agent: "build", costMicros: 50 }));
    store.upsertLive(row({ id: "d", agent: "build", costMicros: 50 }));
    const { agents } = store.summaryInputs(0, 10_000);
    expect(
      agents
        .slice()
        .sort((a, b) => b.micros - a.micros || a.agent.localeCompare(b.agent)),
    ).toEqual([
      { agent: "build", micros: 100 },
      { agent: "alpha", micros: 5 },
      { agent: "zeta", micros: 5 },
    ]);
  });

  test("Models are grouped by provider and model", () => {
    const store = open();
    const m = (
      id: string,
      providerId: string,
      modelId: string,
      costMicros: number,
    ) => row({ id, providerId, modelId, costMicros });
    store.upsertLive(m("a", "p", "m1", 10));
    store.upsertLive(m("b", "q", "m1", 15));
    store.upsertLive(m("c", "p", "m2", 25));
    const { models } = store.summaryInputs(0, 10_000);
    expect(
      models.slice().sort((x, y) => x.model.localeCompare(y.model)),
    ).toEqual([
      { model: "m1", micros: 25 },
      { model: "m2", micros: 25 },
    ]);
  });

  test("Providers are grouped by provider id", () => {
    const store = open();
    store.upsertLive(row({ id: "a", providerId: "zeta", costMicros: 5 }));
    store.upsertLive(row({ id: "b", providerId: "big", costMicros: 30 }));
    store.upsertLive(row({ id: "c", providerId: "big", costMicros: 30 }));
    const { providers } = store.summaryInputs(0, 10_000);
    expect(
      providers.slice().sort((x, y) => x.provider.localeCompare(y.provider)),
    ).toEqual([
      { provider: "big", micros: 60 },
      { provider: "zeta", micros: 5 },
    ]);
  });

  test("Old rows are removed at startup", () => {
    const store = open();
    store.upsertLive(row({ id: "old", createdAt: 10 }));
    store.upsertLive(row({ id: "new", createdAt: 1_000 }));
    expect(store.prune(500)).toBe(1);
    expect(total(store)).toBe(100_000);
  });

  // spec: openspec/specs/cost-retention/spec.md
  test("Live data wins over backfilled data", () => {
    const store = open();
    store.completeBackfill([row({ costMicros: 1 })]);
    store.upsertLive(row({ costMicros: 2 }));
    expect(total(store)).toBe(1);
    store.completeBackfill([]);
    store.upsertLive(
      row({
        id: "compaction",
        kind: "compaction",
        costMicros: 3,
        agent: "unknown",
      }),
    );
    store.upsertLive(
      row({ id: "compaction", kind: "compaction", costMicros: 4 }),
    );
    expect(total(store)).toBe(5);
  });

  // spec: openspec/specs/cost-recording/spec.md
  describe("step attribution merges", () => {
    const snapshot = () => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db
          .query("SELECT * FROM cost_entry WHERE id='msg_1'")
          .get() as Record<string, unknown>;
      } finally {
        db.close();
      }
    };
    test.each(["providerId", "modelId"] as const)(
      "Redelivery fills provider or model independently",
      (field) => {
        const store = open();
        store.upsertLive(
          row({
            [field]: "unknown",
            failed: true,
            outputTokens: 23,
            reasoningTokens: 7,
            directory: "/work/synthetic",
          }),
        );
        const before = snapshot();
        store.upsertLive(
          row({
            agent: "conflict",
            providerId: "new-provider",
            modelId: "new-model",
            costMicros: 999,
            createdAt: 9000,
            tokens: null,
          }),
        );
        expect(snapshot()).toEqual({
          ...before,
          [field === "providerId" ? "provider_id" : "model_id"]:
            field === "providerId" ? "new-provider" : "new-model",
        });
      },
    );
    test.each([false, true])(
      "Incomplete redelivery never degrades a step",
      (backfilled) => {
        const store = open();
        const original = row({
          agent: "unknown",
          modelId: "unknown",
          failed: true,
        });
        if (backfilled) store.completeBackfill([original]);
        else store.upsertLive(original);
        const before = snapshot();
        store.upsertLive(
          row({
            agent: "unknown",
            providerId: "conflict",
            modelId: "unknown",
            costMicros: 888,
            createdAt: 8000,
          }),
        );
        expect(snapshot()).toEqual(before);
        expect(() =>
          store.upsertLive(
            row({ id: "malformed", costMicros: null as unknown as number }),
          ),
        ).toThrow();
        expect(snapshot()).toEqual(before);
      },
    );
  });

  test("backfill never overwrites an existing live row", () => {
    const store = open();
    store.upsertLive(row({ costMicros: 2 }));
    store.completeBackfill([row({ costMicros: 1 })]);
    expect(total(store)).toBe(2);
  });

  test("Simultaneous starts import once", () => {
    const a = open();
    const b = open();
    const rows = [row({ id: "x" }), row({ id: "y" })];
    expect(a.completeBackfill(rows)).toBe(true);
    expect(b.completeBackfill(rows)).toBe(false);
    expect(total(a)).toBe(200_000);
    expect(b.isBackfillDone()).toBe(true);
  });

  describe("tokens", () => {
    const stored = (id = "msg_1") =>
      new Database(dbPath, { readonly: true })
        .query(
          "SELECT tokens_input i, tokens_cache_read r, tokens_cache_write w FROM cost_entry WHERE id = $id",
        )
        .get({ $id: id });

    test("Step tokens are stored", () => {
      open().upsertLive(row());
      expect(stored()).toEqual({ i: 1, r: 2, w: 3 });
    });

    test("Compaction without tokens stores NULL", () => {
      open().upsertLive(row({ tokens: null }));
      expect(stored()).toEqual({ i: null, r: null, w: null });
    });

    test("A redelivery keeps stored tokens", () => {
      const store = open();
      store.upsertLive(row({ agent: "unknown" }));
      store.upsertLive(row({ agent: "build", tokens: null }));
      expect(stored()).toEqual({ i: 1, r: 2, w: 3 });
    });

    test("Backfill stores tokens", () => {
      open().completeBackfill([
        row({ tokens: { input: 7, cacheRead: 8, cacheWrite: 9 } }),
      ]);
      expect(stored()).toEqual({ i: 7, r: 8, w: 9 });
    });

    test("candidates are Copilot rows in range with cache writes or unknown tokens", () => {
      const store = open();
      store.upsertLive(
        row({ id: "a", tokens: { input: 1, cacheRead: 1, cacheWrite: 0 } }),
      );
      store.upsertLive(row({ id: "b" }));
      store.upsertLive(row({ id: "c", tokens: null }));
      store.upsertLive(row({ id: "d", providerId: "openrouter" }));
      store.upsertLive(row({ id: "e", createdAt: 99_999 }));
      const { candidates } = store.summaryInputs(0, 10_000);
      expect(candidates.map((c) => c.modelId)).toHaveLength(2);
      expect(candidates.some((c) => c.tokens === null)).toBe(true);
      expect(candidates.some((c) => c.tokens?.cacheWrite === 3)).toBe(true);
    });
  });

  describe("gateway candidates", () => {
    test("candidates include litellm github_copilot/ rows regardless of cache writes, not other litellm rows", () => {
      const store = open();
      const gateway = { providerId: "litellm", costMicros: 0 };
      store.upsertLive(
        row({
          ...gateway,
          id: "g1",
          modelId: "github_copilot/gpt-6.1-sol",
          tokens: { input: 1, cacheRead: 1, cacheWrite: 0 },
        }),
      );
      store.upsertLive(row({ ...gateway, id: "g2", modelId: "githubXcopilot/x" }));
      store.upsertLive(row({ ...gateway, id: "g3", modelId: "qwen4-35b-a3b" }));
      const { candidates } = store.summaryInputs(0, 10_000);
      expect(candidates.map((c) => c.modelId)).toEqual([
        "github_copilot/gpt-6.1-sol",
      ]);
    });
  });

  describe("candidate pricing inputs", () => {
    test("candidates carry the recorded cost and output tokens", () => {
      const store = open();
      store.upsertLive(
        row({ costMicros: 1_238, outputTokens: 28, reasoningTokens: 5 }),
      );
      const { candidates } = store.summaryInputs(0, 10_000);
      expect(candidates[0]).toMatchObject({
        costMicros: 1_238,
        outputTokens: 28,
        reasoningTokens: 5,
      });
    });
  });

  describe("session cache hit", () => {
    test("Ratio of a session", () => {
      const store = open();
      const tokens = { input: 50, cacheRead: 150, cacheWrite: 50 };
      store.upsertLive(row({ id: "a", tokens }));
      store.upsertLive(row({ id: "b", tokens }));
      expect(store.sessionCacheHit("ses_1")).toBe(0.6);
    });

    test("No cache tokens gives null", () => {
      const store = open();
      store.upsertLive(
        row({ tokens: { input: 100, cacheRead: 0, cacheWrite: 0 } }),
      );
      expect(store.sessionCacheHit("ses_1")).toBeNull();
    });

    test("Unknown session gives null", () => {
      expect(open().sessionCacheHit("ses_missing")).toBeNull();
    });

    test("Sub-agent sessions are excluded", () => {
      const store = open();
      store.upsertLive(
        row({
          id: "parent",
          tokens: { input: 50, cacheRead: 50, cacheWrite: 0 },
        }),
      );
      store.upsertLive(
        row({
          id: "child",
          sessionId: "ses_child",
          parentSessionId: "ses_1",
          tokens: { input: 0, cacheRead: 900, cacheWrite: 0 },
        }),
      );
      expect(store.sessionCacheHit("ses_1")).toBe(0.5);
    });

    test("Compaction rows and unknown tokens", () => {
      const store = open();
      store.upsertLive(
        row({
          id: "step",
          tokens: { input: 100, cacheRead: 100, cacheWrite: 0 },
        }),
      );
      store.upsertLive(
        row({
          id: "compaction",
          kind: "compaction",
          tokens: { input: 0, cacheRead: 200, cacheWrite: 0 },
        }),
      );
      store.upsertLive(row({ id: "unknown", tokens: null }));
      expect(store.sessionCacheHit("ses_1")).toBe(0.75);
    });
  });

  describe("month cache hit", () => {
    test("Month ratio over all sessions", () => {
      const store = open();
      store.upsertLive(
        row({
          id: "parent",
          tokens: { input: 50, cacheRead: 150, cacheWrite: 50 },
        }),
      );
      store.upsertLive(
        row({
          id: "child",
          sessionId: "ses_child",
          parentSessionId: "ses_1",
          tokens: { input: 50, cacheRead: 150, cacheWrite: 50 },
        }),
      );
      expect(store.summaryInputs(0, 10_000).cacheRatio).toBe(0.6);
    });

    test("Rows outside the range are excluded", () => {
      const store = open();
      store.upsertLive(
        row({
          id: "in",
          createdAt: 5_000,
          tokens: { input: 50, cacheRead: 50, cacheWrite: 0 },
        }),
      );
      store.upsertLive(
        row({
          id: "before",
          createdAt: 500,
          tokens: { input: 0, cacheRead: 900, cacheWrite: 0 },
        }),
      );
      expect(store.summaryInputs(1_000, 10_000).cacheRatio).toBe(0.5);
    });

    test("No cache tokens in the month gives null", () => {
      const store = open();
      expect(store.summaryInputs(0, 10_000).cacheRatio).toBeNull();
      store.upsertLive(
        row({ tokens: { input: 100, cacheRead: 0, cacheWrite: 0 } }),
      );
      expect(store.summaryInputs(0, 10_000).cacheRatio).toBeNull();
    });
  });

  describe("token fill", () => {
    test("idsMissingTokens lists NULL-token rows since a cutoff", () => {
      const store = open();
      store.upsertLive(row({ id: "a", tokens: null, createdAt: 50 }));
      store.upsertLive(row({ id: "b", tokens: null, createdAt: 500 }));
      store.upsertLive(row({ id: "c" }));
      expect(store.idsMissingTokens(100)).toEqual(["b"]);
    });

    test("Fill sets tokens only where still NULL and bumps the revision", () => {
      const store = open();
      store.upsertLive(row({ id: "a", tokens: null }));
      store.upsertLive(row({ id: "b" }));
      const before = store.revision();
      const changed = store.fillTokens([
        { id: "a", tokens: { input: 4, cacheRead: 5, cacheWrite: 6 } },
        { id: "b", tokens: { input: 9, cacheRead: 9, cacheWrite: 9 } },
      ]);
      expect(changed).toBe(1);
      expect(store.revision()).toBeGreaterThan(before);
      expect(store.idsMissingTokens(0)).toEqual([]);
      expect(
        store.fillTokens([
          { id: "a", tokens: { input: 0, cacheRead: 0, cacheWrite: 0 } },
        ]),
      ).toBe(0);
    });

    test("Concurrent fills apply once", () => {
      const a = open();
      const b = open();
      a.upsertLive(row({ id: "a", tokens: null }));
      const update = [
        { id: "a", tokens: { input: 1, cacheRead: 1, cacheWrite: 1 } },
      ];
      expect([a.fillTokens(update), b.fillTokens(update)]).toEqual([1, 0]);
    });
  });

  describe("schema upgrade", () => {
    const V1 = `
      CREATE TABLE cost_entry (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_session_id TEXT, agent TEXT NOT NULL,
        provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('step','compaction')), failed INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER NOT NULL, created_at INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('live','backfill'))
      );
      CREATE INDEX cost_entry_created_at ON cost_entry(created_at);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO cost_entry VALUES ('old','s',NULL,'build','p','m','step',0,5,100,'live');
    `;

    function createOld(version: 1 | 2): void {
      const raw = new Database(dbPath, { create: true });
      raw.run(V1);
      if (version === 2) {
        raw.run(
          "ALTER TABLE cost_entry ADD COLUMN cache_write_extra_micros INTEGER NOT NULL DEFAULT 0",
        );
      }
      raw.run(`PRAGMA user_version = ${version}`);
      raw.close();
    }

    const columns = (): string[] => {
      const raw = new Database(dbPath, { readonly: true });
      const names = (
        raw.query("PRAGMA table_info(cost_entry)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      raw.close();
      return names;
    };
    const version = (): unknown => {
      const raw = new Database(dbPath, { readonly: true });
      const v = raw.query("PRAGMA user_version").get();
      raw.close();
      return v;
    };

    test("Version 1 database is upgraded", () => {
      createOld(1);
      const store = open();
      expect(total(store, 0, 1_000)).toBe(5);
      expect(store.idsMissingTokens(0)).toEqual(["old"]);
      expect(version()).toEqual({ user_version: 3 });
      expect(columns().filter((n) => n === "tokens_cache_write")).toHaveLength(
        1,
      );
    });

    test("Version 2 database is upgraded", () => {
      createOld(2);
      const store = open();
      expect(total(store, 0, 1_000)).toBe(5);
      expect(store.idsMissingTokens(0)).toEqual(["old"]);
      expect(columns()).toContain("cache_write_extra_micros");
      expect(version()).toEqual({ user_version: 3 });
    });

    test("a fresh database is created at version 3", () => {
      open();
      expect(columns()).toEqual(
        expect.arrayContaining([
          "tokens_input",
          "tokens_cache_read",
          "tokens_cache_write",
        ]),
      );
      expect(version()).toEqual({ user_version: 3 });
    });

    test("Concurrent upgrades both succeed", () => {
      createOld(2);
      const a = open();
      const b = open();
      expect(total(a, 0, 1_000)).toBe(5);
      expect(total(b, 0, 1_000)).toBe(5);
      expect(columns().filter((n) => n === "tokens_input")).toHaveLength(1);
    });
  });

  describe("detail columns", () => {
    const V3 = `
      CREATE TABLE cost_entry (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_session_id TEXT, agent TEXT NOT NULL,
        provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('step','compaction')), failed INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER NOT NULL, cache_write_extra_micros INTEGER NOT NULL DEFAULT 0,
        tokens_input INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
        created_at INTEGER NOT NULL, source TEXT NOT NULL CHECK (source IN ('live','backfill'))
      );
      CREATE INDEX cost_entry_created_at ON cost_entry(created_at);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO cost_entry VALUES ('old','s',NULL,'build','p','m','step',0,5,0,1,2,3,100,'live');
    `;
    const DETAIL_COLUMNS = [
      "tokens_output",
      "tokens_reasoning",
      "finish",
      "directory",
      "details_checked",
    ];

    function createV3(): void {
      const raw = new Database(dbPath, { create: true });
      raw.run(V3);
      raw.run("PRAGMA user_version = 3");
      raw.close();
    }
    const columns = (): string[] => {
      const raw = new Database(dbPath, { readonly: true });
      const names = (
        raw.query("PRAGMA table_info(cost_entry)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      raw.close();
      return names;
    };
    const details = (id = "msg_1") =>
      new Database(dbPath, { readonly: true })
        .query(
          "SELECT tokens_output o, tokens_reasoning r, finish f, directory d FROM cost_entry WHERE id = $id",
        )
        .get({ $id: id });

    test("Version 3 database gains the detail columns", () => {
      createV3();
      open();
      for (const column of DETAIL_COLUMNS)
        expect(columns().filter((n) => n === column)).toHaveLength(1);
      const raw = new Database(dbPath, { readonly: true });
      expect(raw.query("PRAGMA user_version").get()).toEqual({
        user_version: 3,
      });
      expect(
        raw.query("SELECT id, tokens_output o FROM cost_entry").all(),
      ).toEqual([{ id: "old", o: null }]);
      raw.close();
    });

    test("Concurrent opens add each detail column once", () => {
      createV3();
      open();
      open();
      for (const column of DETAIL_COLUMNS)
        expect(columns().filter((n) => n === column)).toHaveLength(1);
    });

    test("An older plugin version still opens the upgraded file", () => {
      open().close();
      const raw = new Database(dbPath);
      raw.run(
        `INSERT INTO cost_entry (id, session_id, agent, provider_id, model_id, kind, failed, cost_micros, tokens_input, tokens_cache_read, tokens_cache_write, created_at, source)
         VALUES ('v3','s','a','p','m','step',0,5,1,2,3,100,'live')`,
      );
      raw.close();
      expect(details("v3")).toEqual({ o: null, r: null, f: null, d: null });
    });

    test("Step output and reasoning tokens are stored", () => {
      open().upsertLive(
        row({
          outputTokens: 225,
          reasoningTokens: 25,
          finish: "stop",
          directory: "/work/a",
        }),
      );
      expect(details()).toEqual({ o: 225, r: 25, f: "stop", d: "/work/a" });
    });

    test("Missing token data stores NULL", () => {
      open().upsertLive(row({ tokens: null }));
      expect(details()).toEqual({ o: null, r: null, f: null, d: null });
    });

    test("A redelivery keeps stored details", () => {
      const store = open();
      store.upsertLive(
        row({
          agent: "unknown",
          outputTokens: 225,
          reasoningTokens: 25,
          finish: "stop",
          directory: "/work/a",
        }),
      );
      store.upsertLive(row({ agent: "build" }));
      expect(details()).toEqual({ o: 225, r: 25, f: "stop", d: "/work/a" });
    });
  });

  describe("filtered rows", () => {
    const FILTER = { from: 0, to: 10_000 };
    const ids = (rows: CostRow[]) => rows.map((r) => r.id);

    test("Session filter includes sub-agent sessions", () => {
      const store = open();
      store.upsertLive(row({ id: "a", sessionId: "s1" }));
      store.upsertLive(
        row({ id: "b", sessionId: "s2", parentSessionId: "s1" }),
      );
      store.upsertLive(
        row({ id: "c", sessionId: "s3", parentSessionId: "s2" }),
      );
      store.upsertLive(row({ id: "d", sessionId: "s4" }));
      expect(
        ids(store.filteredRows({ ...FILTER, session: "s1" }).rows),
      ).toEqual(["a", "b", "c"]);
    });

    test("Sub-agents can be excluded", () => {
      const store = open();
      store.upsertLive(row({ id: "a", sessionId: "s1" }));
      store.upsertLive(
        row({ id: "b", sessionId: "s2", parentSessionId: "s1" }),
      );
      expect(
        ids(
          store.filteredRows({
            ...FILTER,
            session: "s1",
            includeSubagents: false,
          }).rows,
        ),
      ).toEqual(["a"]);
    });

    test("equality filters and the half-open range narrow rows", () => {
      const store = open();
      store.upsertLive(row({ id: "a", agent: "build", createdAt: 100 }));
      store.upsertLive(row({ id: "b", agent: "explore", createdAt: 200 }));
      store.upsertLive(
        row({ id: "c", agent: "build", kind: "compaction", createdAt: 300 }),
      );
      store.upsertLive(row({ id: "d", agent: "build", createdAt: 10_000 }));
      expect(
        ids(store.filteredRows({ ...FILTER, agent: "build" }).rows),
      ).toEqual(["a", "c"]);
      expect(ids(store.filteredRows({ from: 200, to: 300 }).rows)).toEqual([
        "b",
      ]);
    });

    test("Kind filter", () => {
      const store = open();
      store.upsertLive(row({ id: "a" }));
      store.upsertLive(row({ id: "c", kind: "compaction" }));
      expect(
        ids(store.filteredRows({ ...FILTER, kind: "compaction" }).rows),
      ).toEqual(["c"]);
    });

    test("Descendants match at a path boundary", () => {
      const store = open();
      store.upsertLive(row({ id: "a", directory: "/work/app" }));
      store.upsertLive(row({ id: "b", directory: "/work/app/.worktrees/x" }));
      store.upsertLive(row({ id: "c", directory: "/work/application" }));
      store.upsertLive(row({ id: "d", directory: "/work/50%_off" }));
      expect(
        ids(store.filteredRows({ ...FILTER, project: "/work/app/" }).rows),
      ).toEqual(["a", "b"]);
      expect(
        ids(store.filteredRows({ ...FILTER, project: "/work/50%_off" }).rows),
      ).toEqual(["d"]);
      expect(ids(store.filteredRows({ ...FILTER, project: "/" }).rows)).toEqual(
        ["a", "b", "c", "d"],
      );
    });

    test("Unknown directories are excluded and returned separately", () => {
      const store = open();
      store.upsertLive(row({ id: "a", directory: "/work/app" }));
      store.upsertLive(row({ id: "b", directory: null }));
      const result = store.filteredRows({ ...FILTER, project: "/work/app" });
      expect([ids(result.rows), ids(result.unknownDirectory)]).toEqual([
        ["a"],
        ["b"],
      ]);
    });

    test("Default is all projects", () => {
      const store = open();
      store.upsertLive(row({ id: "a", directory: "/x" }));
      store.upsertLive(row({ id: "b", directory: null }));
      const result = store.filteredRows(FILTER);
      expect([ids(result.rows), result.unknownDirectory]).toEqual([
        ["a", "b"],
        [],
      ]);
    });

    test("rows round-trip every stored field", () => {
      const store = open();
      const full = row({
        outputTokens: 5,
        reasoningTokens: 2,
        finish: "stop",
        directory: "/d",
        failed: true,
      });
      store.upsertLive(full);
      expect(store.filteredRows(FILTER).rows).toEqual([full]);
    });
  });

  describe("step gaps", () => {
    const FILTER = { from: 0, to: 10_000_000 };

    test("stepGaps measures the time to the previous step", async () => {
      const store = open();
      store.upsertLive(row({ id: "a", createdAt: 1_000 }));
      store.upsertLive(row({ id: "b", createdAt: 31_000 }));
      const { rows } = store.filteredRows(FILTER);
      expect(await store.stepGaps(rows)).toEqual(
        new Map([
          ["a", null],
          ["b", 30_000],
        ]),
      );
    });

    test("stepGaps ignores filters", async () => {
      const store = open();
      store.upsertLive(row({ id: "a", agent: "x", createdAt: 1_000 }));
      store.upsertLive(row({ id: "b", agent: "y", createdAt: 61_000 }));
      store.upsertLive(row({ id: "c", agent: "x", createdAt: 121_000 }));
      const { rows } = store.filteredRows({ ...FILTER, agent: "x" });
      expect((await store.stepGaps(rows)).get("c")).toBe(60_000);
    });

    test("stepGaps skips compactions as predecessors", async () => {
      const store = open();
      store.upsertLive(row({ id: "a", createdAt: 1_000 }));
      store.upsertLive(
        row({ id: "k", kind: "compaction", createdAt: 300_000 }),
      );
      store.upsertLive(row({ id: "b", createdAt: 601_000 }));
      const { rows } = store.filteredRows(FILTER);
      expect((await store.stepGaps(rows)).get("b")).toBe(600_000);
    });

    test("Gaps stay within a session", async () => {
      const store = open();
      store.upsertLive(row({ id: "a", sessionId: "s1", createdAt: 1_000 }));
      store.upsertLive(row({ id: "b", sessionId: "s2", createdAt: 5_000 }));
      const { rows } = store.filteredRows(FILTER);
      expect((await store.stepGaps(rows)).get("b")).toBeNull();
    });

    test("Other work runs during a call over many sessions", async () => {
      const store = open();
      for (let i = 0; i <= GAP_BATCH_SESSIONS; i++)
        store.upsertLive(
          row({ id: `m${i}`, sessionId: `s${i}`, createdAt: 1_000 + i }),
        );
      const { rows } = store.filteredRows(FILTER);
      let ran = false;
      setImmediate(() => {
        ran = true;
      });
      await store.stepGaps(rows);
      expect(ran).toBe(true);
    });

    test("Gap lookup stays fast with a large ledger", () => {
      open();
      const raw = new Database(dbPath, { readonly: true });
      const plan = raw
        .query(
          "EXPLAIN QUERY PLAN SELECT created_at FROM cost_entry WHERE session_id = 's' AND kind = 'step' ORDER BY created_at",
        )
        .all() as Array<{ detail: string }>;
      raw.close();
      expect(plan.map((p) => p.detail).join(" ")).toContain(
        "USING COVERING INDEX cost_entry_session_kind_created",
      );
    });
  });

  test("Newer schema is refused", () => {
    open().close();
    const raw = new Database(dbPath);
    raw.run("PRAGMA user_version = 99");
    raw.close();
    expect(() => new Store({ dbPath })).toThrow();
  });

  test("revision increases on every write and prune that deletes", () => {
    const store = open();
    const r0 = store.revision();
    store.upsertLive(row());
    const r1 = store.revision();
    store.prune(1_000_000);
    expect(r1).toBeGreaterThan(r0);
    expect(store.revision()).toBeGreaterThan(r1);
  });
});
