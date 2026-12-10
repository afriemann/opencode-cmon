// spec: openspec/specs/cost-display/spec.md
import { afterEach, describe, expect, jest, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import plugin, {
  createCacheHitHub,
  formatCacheHit,
  type CacheHitRpcClient,
  breakdownLines,
  type Breakdown,
  toggleSegments,
  createCostFeed,
  createOpenState,
  footerLine,
  stallLine,
  stallToast,
  amount,
  glyph,
  type CostRpcClient,
  type FeedState,
} from "./tui";
import type { Summary } from "./types";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const SUMMARY: Summary = {
  revision: 1,
  totalMicros: 12_340_000,
  agents: [
    { agent: "build", micros: 8_100_000 },
    { agent: "explore", micros: 3_020_000 },
    { agent: "general", micros: 1_220_000 },
  ],
  models: [
    { model: "claude-sonnet-4-5", micros: 9_000_000 },
    { model: "gpt-5-mini", micros: 3_340_000 },
  ],
  providers: [
    { provider: "anthropic", micros: 9_000_000 },
    { provider: "openai", micros: 3_340_000 },
  ],
  complete: true,
};

function fakeClient(
  impl: (input: { from: number; to: number }) => Promise<Summary>,
) {
  const calls: Array<{ from: number; to: number }> = [];
  let handler: () => void = () => {};
  const client: CostRpcClient = {
    summary: async (input) => {
      calls.push(input);
      return impl(input);
    },
    events: { on: (_name, h) => ((handler = () => h({ data: {} })), () => {}) },
  };
  return { client, calls, emit: () => handler() };
}

afterEach(() => jest.useRealTimers());

describe("cost feed", () => {
  test("requests the local calendar month range", async () => {
    const { client, calls } = fakeClient(async () => SUMMARY);
    await createRoot(async (dispose) => {
      createCostFeed(client, () => new Date(2026, 2, 15, 12));
      await flush();
      dispose();
    });
    expect(calls[0]).toEqual({
      from: new Date(2026, 2, 1).getTime(),
      to: new Date(2026, 3, 1).getTime(),
    });
  });

  test("shows loading first, then the summary", async () => {
    const { client } = fakeClient(async () => SUMMARY);
    await createRoot(async (dispose) => {
      const feed = createCostFeed(client);
      expect(feed.state()).toEqual({ kind: "loading" });
      await flush();
      expect(feed.state()).toEqual({ kind: "ready", summary: SUMMARY });
      dispose();
    });
  });

  test("RPC failure", async () => {
    const { client } = fakeClient(async () => {
      throw new Error("down");
    });
    await createRoot(async (dispose) => {
      const feed = createCostFeed(client);
      await flush();
      expect(feed.state()).toEqual({ kind: "error" });
      expect(amount(feed.state())).toBe("Error");
      dispose();
    });
  });

  test("refreshes on changed and on the 60 second safety-net poll", async () => {
    jest.useFakeTimers();
    const { client, calls, emit } = fakeClient(async () => SUMMARY);
    await createRoot(async (dispose) => {
      createCostFeed(client);
      await flush();
      expect(calls.length).toBe(1);
      emit();
      await flush();
      expect(calls.length).toBe(2);
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(calls.length).toBe(3);
      dispose();
    });
  });

  test("Recovers after a transient failure", async () => {
    jest.useFakeTimers();
    let failing = true;
    const { client, calls } = fakeClient(async () => {
      if (failing) throw new Error("not registered yet");
      return SUMMARY;
    });
    await createRoot(async (dispose) => {
      const feed = createCostFeed(client);
      await flush();
      expect(feed.state()).toEqual({ kind: "error" });
      failing = false;
      jest.advanceTimersByTime(5_000);
      await flush();
      expect(calls.length).toBe(2);
      expect(feed.state()).toEqual({ kind: "ready", summary: SUMMARY });
      dispose();
    });
  });

  test("Keeps retrying while the RPC is down", async () => {
    jest.useFakeTimers();
    let pending = 0;
    let overlap = false;
    const { client, calls } = fakeClient(async () => {
      pending += 1;
      overlap ||= pending > 1;
      await Promise.resolve();
      pending -= 1;
      throw new Error("down");
    });
    await createRoot(async (dispose) => {
      createCostFeed(client);
      await flush();
      expect(calls.length).toBe(1);
      for (let n = 2; n <= 4; n += 1) {
        jest.advanceTimersByTime(5_000);
        await flush();
        expect(calls.length).toBe(n);
      }
      expect(overlap).toBe(false);
      dispose();
    });
  });

  test("No retry once ready", async () => {
    jest.useFakeTimers();
    let failing = true;
    const { client, calls } = fakeClient(async () => {
      if (failing) throw new Error("down");
      return SUMMARY;
    });
    await createRoot(async (dispose) => {
      createCostFeed(client);
      await flush();
      failing = false;
      jest.advanceTimersByTime(5_000);
      await flush();
      jest.advanceTimersByTime(30_000);
      await flush();
      expect(calls.length).toBe(2);
      dispose();
    });
  });

  test("No retry once torn down", async () => {
    jest.useFakeTimers();
    const { client, calls } = fakeClient(async () => {
      throw new Error("down");
    });
    await createRoot(async (dispose) => {
      createCostFeed(client);
      await flush();
      dispose();
    });
    jest.advanceTimersByTime(30_000);
    await flush();
    expect(calls.length).toBe(1);
  });

  test("No retry when torn down during a request", async () => {
    jest.useFakeTimers();
    let reject: (error: Error) => void = () => {};
    const { client, calls } = fakeClient(
      () => new Promise<Summary>((_, fail) => (reject = fail)),
    );
    await createRoot(async (dispose) => {
      createCostFeed(client);
      await flush();
      dispose();
    });
    reject(new Error("late failure"));
    await flush();
    jest.advanceTimersByTime(30_000);
    await flush();
    expect(calls.length).toBe(1);
  });
});

describe("cost text", () => {
  test("Default wrapped sidebar", () => {
    expect(glyph(false)).toBe("▶");
    expect(amount({ kind: "ready", summary: SUMMARY })).toBe("$12.34");
  });

  test("opened header uses the open glyph", () => {
    expect(glyph(true)).toBe("▼");
  });

  test("Loading and error placeholders", () => {
    expect(amount({ kind: "loading" })).toBe("…");
    expect(amount({ kind: "error" })).toBe("Error");
  });

  test("empty month shows zero dollars", () => {
    expect(
      amount({
        kind: "ready",
        summary: {
          revision: 0,
          totalMicros: 0,
          agents: [],
          models: [],
          complete: true,
          providers: [],
        },
      }),
    ).toBe("$0.00");
  });

  test("wrapped footer", () => {
    expect(footerLine({ kind: "ready", summary: SUMMARY }, false)).toBe(
      "▶ $12.34 this month",
    );
  });

  test("Opened footer stays one line", () => {
    expect(footerLine({ kind: "ready", summary: SUMMARY }, true)).toBe(
      "▼ $12.34 · build $8.10 · explore $3.02 · +1",
    );
  });

  test("opened footer without overflow has no +N", () => {
    const summary: Summary = {
      revision: 0,
      totalMicros: 100_000,
      agents: [{ agent: "build", micros: 100_000 }],
      models: [],
      complete: true,
      providers: [],
    };
    expect(footerLine({ kind: "ready", summary }, true)).toBe(
      "▼ $0.10 · build $0.10",
    );
  });
});

describe("opened block", () => {
  test("Opened sidebar", () => {
    expect(
      breakdownLines({ kind: "ready", summary: SUMMARY }, "agent"),
    ).toEqual([
      { label: "build", amount: "$8.10" },
      { label: "explore", amount: "$3.02" },
      { label: "general", amount: "$1.22" },
    ]);
    expect(breakdownLines({ kind: "loading" }, "agent")).toEqual([]);
  });

  test("Clicking the toggle shows models", () => {
    expect(
      breakdownLines({ kind: "ready", summary: SUMMARY }, "model"),
    ).toEqual([
      { label: "claude-sonnet-4-5", amount: "$9.00" },
      { label: "gpt-5-mini", amount: "$3.34" },
    ]);
    expect(breakdownLines({ kind: "error" }, "model")).toEqual([]);
  });

  test("Clicking the Providers tab shows providers", () => {
    expect(
      breakdownLines({ kind: "ready", summary: SUMMARY }, "provider"),
    ).toEqual([
      { label: "anthropic", amount: "$9.00" },
      { label: "openai", amount: "$3.34" },
    ]);
  });

  test("Summary from an older server", () => {
    const older = { ...SUMMARY, models: undefined, providers: undefined };
    const state = { kind: "ready", summary: older } as unknown as FeedState;
    expect(breakdownLines(state, "model")).toEqual([]);
    expect(breakdownLines(state, "provider")).toEqual([]);
  });

  test("Default breakdown is by agent", () => {
    const text = (mode: Breakdown) =>
      toggleSegments(mode)
        .map((s) => s.text)
        .join("  ");
    expect(text("agent")).toBe("View  [Agents]  Models  Providers");
    expect(text("model")).toBe("View  Agents  [Models]  Providers");
    expect(text("provider")).toBe("View  Agents  Models  [Providers]");
    expect(
      toggleSegments("model")
        .filter((s) => s.bold)
        .map((s) => s.text),
    ).toEqual(["[Models]"]);
  });

  test("Toggle applies everywhere", async () => {
    const saved: Array<{ open: boolean }> = [];
    const view = { open: false };
    const storage = {
      store: () =>
        [
          view,
          async (mutate: (draft: { open: boolean }) => void) => {
            mutate(view);
            saved.push({ ...view });
          },
        ] as const,
    };
    const sidebar = createOpenState(storage);
    const footer = createOpenState(storage);
    sidebar.toggle();
    await flush();
    expect(footer.view.open).toBe(true);
    expect(saved).toEqual([{ open: true }]);
  });
});

describe("footer and placement", () => {
  test("Footer uses the same glyphs", () => {
    const ready: FeedState = { kind: "ready", summary: SUMMARY };
    expect(footerLine(ready, false).startsWith("▶")).toBe(true);
    expect(footerLine(ready, true).startsWith("▼")).toBe(true);
  });

  test("Home footer is unchanged", () => {
    const ready: FeedState = { kind: "ready", summary: SUMMARY };
    expect(footerLine(ready, false)).toBe("▶ $12.34 this month");
    expect(footerLine(ready, true)).not.toContain("cache");
  });

  test("error is spelled out in the footer too", () => {
    expect(footerLine({ kind: "error" }, false)).toBe("▶ Error this month");
  });

  test("Sidebar claim is a prepend", () => {
    const claims: Array<Record<string, unknown>> = [];
    const context = {
      ui: {
        slot: (claim: Record<string, unknown>) => (
          claims.push(claim),
          async () => {}
        ),
      },
    };
    (plugin as unknown as { setup: (c: unknown) => unknown }).setup(context);
    const sidebar = claims.find((c) => c.prepend === "sidebar.content");
    expect(sidebar).toBeDefined();
    expect(claims.some((c) => c.append === "sidebar.content")).toBe(false);
  });

  describe("incomplete pricing", () => {
    const incomplete: FeedState = {
      kind: "ready",
      summary: { ...SUMMARY, complete: false },
    };

    test("Incomplete total is marked", () => {
      expect(amount(incomplete)).toBe("~$12.34");
      expect(footerLine(incomplete, false)).toBe("▶ ~$12.34 this month");
      expect(
        footerLine(incomplete, true).startsWith("▼ ~$12.34 · build $8.10"),
      ).toBe(true);
    });

    test("agent and model lines carry no marker", () => {
      for (const breakdown of ["agent", "model"] as const) {
        expect(
          breakdownLines(incomplete, breakdown).every(
            (line) => !line.amount.includes("~"),
          ),
        ).toBe(true);
      }
    });

    test("Complete total is unmarked", () => {
      expect(amount({ kind: "ready", summary: SUMMARY })).toBe("$12.34");
    });

    test("a summary without the field renders as before", () => {
      const older = { ...SUMMARY, complete: undefined } as unknown as Summary;
      expect(amount({ kind: "ready", summary: older })).toBe("$12.34");
    });
  });
});

describe("cache stall warnings", () => {
  const stalled = (steps: number): FeedState => ({
    kind: "ready",
    summary: {
      ...SUMMARY,
      stalls: [
        {
          sessionId: "s1",
          steps,
          wastedMicros: 165_000_000,
          startedAt: new Date(2026, 10, 9, 1, 46).getTime(),
        },
      ],
    },
  });

  test("Warning line for an ongoing stall", () => {
    expect(stallLine(stalled(496))).toBe(
      "⚠ cache stalled 496 steps, ~$165.00 wasted since 01:46",
    );
  });

  test("Warning line without stalls", () => {
    expect(stallLine({ kind: "ready", summary: SUMMARY })).toBeNull();
    expect(stallLine({ kind: "loading" })).toBeNull();
  });

  test("Toast on event", () => {
    expect(
      stallToast({ sessionID: "s1", steps: 5, wastedMicros: 2_500_000 }),
    ).toMatchObject({
      variant: "warning",
      sessionID: "s1",
      message: expect.stringContaining("cache stalled 5 steps, ~$2.50"),
    });
    expect(stallToast({})).toBeNull();
  });
});

describe("cache hit percentage", () => {
  test("Ordinary ratio", () => {
    expect(formatCacheHit(0.874)).toBe("87%");
  });

  test("Tiny non-zero ratio", () => {
    expect(formatCacheHit(0.003)).toBe("<1%");
  });

  test("Almost-perfect ratio", () => {
    expect(formatCacheHit(0.997)).toBe("99%");
  });

  test("Exact extremes", () => {
    expect([formatCacheHit(0), formatCacheHit(1)]).toEqual(["0%", "100%"]);
  });
});

function fakeCacheClient(impl: (sessionID: string) => Promise<unknown>) {
  const calls: string[] = [];
  const handlers = new Set<() => void>();
  const client: CacheHitRpcClient = {
    cacheHit: async ({ sessionID }) => {
      calls.push(sessionID);
      return impl(sessionID);
    },
    events: {
      on: (_name, handler) => {
        const wrapped = () => handler({ data: {} });
        handlers.add(wrapped);
        return () => void handlers.delete(wrapped);
      },
    },
  };
  return { client, calls, emit: () => handlers.forEach((h) => h()) };
}

const reply = (ratio: number | null) => Promise.resolve({ ratio });

describe("cache hit feed", () => {
  test("Refreshes on change", async () => {
    jest.useFakeTimers();
    let ratio = 0.5;
    const { client, calls, emit } = fakeCacheClient(() => reply(ratio));
    await createRoot(async (dispose) => {
      const shown = createCacheHitHub(() => client).ratio(() => "a");
      expect(shown()).toBeNull();
      await flush();
      expect(shown()).toBe(0.5);
      ratio = 0.6;
      emit();
      await flush();
      expect(shown()).toBe(0.6);
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(calls.length).toBe(3);
      dispose();
    });
  });

  test("Value stays during a refresh", async () => {
    let next: Promise<unknown> = reply(0.5);
    const { client, emit } = fakeCacheClient(() => next);
    await createRoot(async (dispose) => {
      const shown = createCacheHitHub(() => client).ratio(() => "a");
      await flush();
      next = new Promise(() => {});
      emit();
      await flush();
      expect(shown()).toBe(0.5);
      dispose();
    });
  });

  test("Session change clears the value", async () => {
    const { client } = fakeCacheClient((id) =>
      id === "a" ? reply(0.5) : new Promise(() => {}),
    );
    await createRoot(async (dispose) => {
      const [id, setId] = createSignal("a");
      const shown = createCacheHitHub(() => client).ratio(id);
      await flush();
      expect(shown()).toBe(0.5);
      setId("b");
      expect(shown()).toBeNull();
      dispose();
    });
  });

  test("Stale response is ignored", async () => {
    const resolvers = new Map<string, (value: unknown) => void>();
    const { client } = fakeCacheClient(
      (id) => new Promise((resolve) => resolvers.set(id, resolve)),
    );
    await createRoot(async (dispose) => {
      const [id, setId] = createSignal("a");
      const shown = createCacheHitHub(() => client).ratio(id);
      await flush();
      setId("b");
      await flush();
      resolvers.get("b")!({ ratio: 0.9 });
      await flush();
      resolvers.get("a")!({ ratio: 0.1 });
      await flush();
      expect(shown()).toBe(0.9);
      dispose();
    });
  });

  test("Both slots share one request", async () => {
    const { client, calls, emit } = fakeCacheClient(() => reply(0.5));
    await createRoot(async (dispose) => {
      const hub = createCacheHitHub(() => client);
      hub.ratio(() => "a");
      hub.ratio(() => "a");
      await flush();
      expect(calls).toEqual(["a"]);
      emit();
      await flush();
      expect(calls).toEqual(["a", "a"]);
      dispose();
    });
  });

  test("Older server without the method", async () => {
    jest.useFakeTimers();
    const { client, calls } = fakeCacheClient(() =>
      Promise.reject(new Error("no such method")),
    );
    await createRoot(async (dispose) => {
      const shown = createCacheHitHub(() => client).ratio(() => "a");
      await flush();
      jest.advanceTimersByTime(30_000);
      await flush();
      expect(shown()).toBeNull();
      expect(calls.length).toBe(1);
      dispose();
    });
  });

  test("Recovers on the next refresh", async () => {
    let fail = true;
    const { client, emit } = fakeCacheClient(() =>
      fail ? Promise.reject(new Error("down")) : reply(0.7),
    );
    await createRoot(async (dispose) => {
      const shown = createCacheHitHub(() => client).ratio(() => "a");
      await flush();
      expect(shown()).toBeNull();
      fail = false;
      emit();
      await flush();
      expect(shown()).toBe(0.7);
      dispose();
    });
  });
});
