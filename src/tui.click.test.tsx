// spec: openspec/specs/cost-display/spec.md
import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { createStore, produce } from "solid-js/store";
import plugin, { CacheHitStatus, CostSidebar } from "./tui";
import type { Summary } from "./types";

const SUMMARY: Summary = {
  revision: 1,
  totalMicros: 12_340_000,
  agents: [{ agent: "build", micros: 12_340_000 }],
  models: [{ model: "claude-sonnet-4-5", micros: 12_340_000 }],
  providers: [{ provider: "anthropic", micros: 12_340_000 }],
  complete: true,
};

interface Setup {
  readonly open?: boolean;
  readonly width?: number;
  readonly summary?: () => Promise<Summary>;
  /** The summary's `cacheRatio`; omitted from the summary when undefined (older server). */
  readonly ratio?: number | null | undefined;
}

function context(
  { open = true, summary, ratio }: Setup,
  saves: unknown[],
) {
  const [view, setView] = createStore({ open });
  const color = (base: string) => ({ base });
  return {
    client: {
      rpc: () => ({
        summary:
          summary ??
          (async () =>
            ratio === undefined ? SUMMARY : { ...SUMMARY, cacheRatio: ratio }),
        events: { on: () => () => {} },
      }),
    },
    storage: {
      store: () => [
        view,
        async (mutate: (draft: { open: boolean }) => void) => {
          setView(produce(mutate));
          saves.push({ ...view });
        },
      ],
    },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        feedback: { error: color("#ff0000") },
        action: { primary: color("#00aaff") },
      },
    },
  } as never;
}

async function render(setup: Setup = {}) {
  const { width = 40 } = setup;
  const saves: unknown[] = [];
  const t = await testRender(
    () => (
      <CostSidebar context={context(setup, saves)} />
    ),
    { width, height: 8 },
  );
  const frame = async (): Promise<string[]> => {
    await Bun.sleep(20);
    await t.renderOnce();
    return t.captureCharFrame().split("\n");
  };
  await frame();
  return { t, frame, saves };
}

/** Column of the first character of `word` on the toggle row. */
const col = (rows: string[], word: string): number => rows[1]!.indexOf(word);

describe("sidebar tabs", () => {
  test("Clicking the toggle shows models", async () => {
    const { t, frame } = await render();
    const rows = await frame();
    await t.mockMouse.click(col(rows, "Models"), 1);
    const after = await frame();
    expect(after[1]!.trim()).toBe("View  Agents  [Models]  Providers");
    expect(after[2]).toContain("claude-sonnet-4-5");
    t.renderer.destroy();
  });

  test("Breakdown choice does not leak into other state", async () => {
    const { t, frame, saves } = await render();
    const rows = await frame();
    await t.mockMouse.click(col(rows, "Models"), 1);
    expect((await frame())[0]).toContain("▼");
    expect(saves).toEqual([]);
    t.renderer.destroy();
  });

  test("Clicking the Providers tab shows providers", async () => {
    const { t, frame } = await render();
    const rows = await frame();
    await t.mockMouse.click(col(rows, "Providers"), 1);
    const after = await frame();
    expect(after[1]!.trim()).toBe("View  Agents  Models  [Providers]");
    expect(after[2]).toContain("anthropic");
    t.renderer.destroy();
  });

  test("Clicks outside the tabs do nothing", async () => {
    const { t, frame, saves } = await render();
    const rows = await frame();
    const agents = col(rows, "[Agents]");
    await t.mockMouse.click(col(rows, "View"), 1);
    await t.mockMouse.click(agents + 3, 1);
    await t.mockMouse.click(agents + "[Agents]".length, 1);
    await t.mockMouse.click(38, 1);
    const after = await frame();
    expect(after[0]).toContain("▼");
    expect(after[1]!.trim()).toBe("View  [Agents]  Models  Providers");
    expect(saves).toEqual([]);
    t.renderer.destroy();
  });

  test("Toggle is absent when not ready or wrapped", async () => {
    const pending = () => new Promise<Summary>(() => {});
    const failing = () => Promise.reject(new Error("rpc down"));
    for (const setup of [
      { summary: pending },
      { summary: failing },
      { open: false },
    ]) {
      const { t, frame } = await render(setup);
      expect((await frame()).join("\n")).not.toContain("View");
      t.renderer.destroy();
    }
  });
});

interface Walkable {
  getChildren?(): Walkable[];
  plainText?: string;
  selectable?: boolean;
}

/** Selectable flag of every text renderable, keyed by its plain text. */
function selectableByText(root: Walkable): Map<string, boolean> {
  const found = new Map<string, boolean>();
  const visit = (node: Walkable): void => {
    if (typeof node.plainText === "string" && node.plainText !== "")
      found.set(node.plainText, node.selectable ?? true);
    for (const child of node.getChildren?.() ?? []) visit(child);
  };
  visit(root);
  return found;
}

describe("sidebar chrome", () => {
  test("Chrome is not selectable", async () => {
    const { t, frame } = await render();
    const rows = await frame();
    const flags = selectableByText(t.renderer.root as unknown as Walkable);
    for (const chrome of [
      "▼",
      "This month: ",
      "View",
      "[Agents]",
      "Models",
      "Providers",
    ])
      expect([chrome, flags.get(chrome)]).toEqual([chrome, false]);
    for (const content of ["$12.34", "build"])
      expect([content, flags.get(content)]).toEqual([content, true]);
    expect(rows[0]!.trimEnd()).toBe("▼ This month: $12.34");
    t.renderer.destroy();
  });

  test("Header layout holds in a narrow sidebar", async () => {
    const { t, frame } = await render({ width: 22 });
    expect((await frame())[0]!.trimEnd()).toBe("▼ This month: $12.34");
    t.renderer.destroy();
  });

  test("Controls still work", async () => {
    const { t, frame } = await render();
    const rows = await frame();
    await t.mockMouse.click(col(rows, "Providers"), 1);
    expect((await frame())[1]!.trim()).toBe(
      "View  Agents  Models  [Providers]",
    );
    await t.mockMouse.click(0, 0);
    expect((await frame())[1] ?? "").not.toContain("View");
    t.renderer.destroy();
  });
});

describe("sidebar selection", () => {
  test("A drag across the block selects only the content", async () => {
    const { t, frame } = await render();
    await frame();
    await t.mockMouse.drag(6, 2, 0, 0);
    await frame();
    const selected = t.renderer.getSelection()?.getSelectedText() ?? "";
    expect(selected).toContain("build");
    expect(selected).not.toContain("This month");
    expect(selected).not.toContain("View");
    expect(selected).not.toContain("▼");
    t.renderer.destroy();
  });
});

describe("sidebar cache hit", () => {
  test("Header with a ratio", async () => {
    const { t, frame } = await render({ open: false, ratio: 0.87, width: 40 });
    expect((await frame())[0]!.trimEnd()).toBe(
      "▶ This month: $12.34 · cache 87%",
    );
    t.renderer.destroy();
  });

  test.each([
    ["null", null],
    ["absent", undefined],
  ])("Header without a ratio: %s", async (_label, ratio) => {
    const { t, frame } = await render({ ratio });
    const text = (await frame()).join("\n");
    expect(text).not.toContain("cache");
    expect(text).not.toContain("Error");
    t.renderer.destroy();
  });

  test("Ratio does not depend on the session", async () => {
    const claims: Array<{
      prepend?: string;
      render: (props: unknown) => never;
    }> = [];
    const base = context({ ratio: 0.87 }, []) as unknown as {
      client: { rpc: () => Record<string, unknown> };
    };
    const rpc = base.client.rpc();
    const fake = {
      ...base,
      client: {
        rpc: () => ({ ...rpc, cacheHit: async () => ({ ratio: 0.1 }) }),
      },
      ui: {
        slot: (claim: (typeof claims)[number]) => (
          claims.push(claim),
          async () => {}
        ),
      },
    };
    (plugin as unknown as { setup: (c: unknown) => unknown }).setup(fake);
    const claim = claims.find((c) => c.prepend === "sidebar.content")!;
    const t = await testRender(() => claim.render({ sessionID: "ses_1" }), {
      width: 40,
      height: 4,
    });
    await Bun.sleep(20);
    await t.renderOnce();
    const frame = t.captureCharFrame();
    t.renderer.destroy();
    expect(frame).toContain("cache 87%");
  });

  test("Opened block keeps the ratio", async () => {
    const { t, frame } = await render({ open: true, ratio: 0.87 });
    expect((await frame())[0]!.trimEnd()).toBe(
      "▼ This month: $12.34 · cache 87%",
    );
    t.renderer.destroy();
  });

  test("Incomplete summary keeps the ratio exact", async () => {
    const { t, frame } = await render({
      open: false,
      width: 40,
      summary: async () => ({ ...SUMMARY, complete: false, cacheRatio: 0.87 }),
    });
    expect((await frame())[0]!.trimEnd()).toBe(
      "▶ This month: ~$12.34 · cache 87%",
    );
    t.renderer.destroy();
  });

  test("Summary failure shows no ratio", async () => {
    const { t, frame } = await render({
      summary: async () => {
        throw new Error("rpc down");
      },
    });
    const text = (await frame()).join("\n");
    expect(text).toContain("Error");
    expect(text).not.toContain("cache");
    t.renderer.destroy();
  });

  test("Narrow width truncates the ratio first", async () => {
    const { t, frame } = await render({ open: false, ratio: 0.87, width: 24 });
    expect((await frame())[0]!).toStartWith("▶ This month: $12.34");
    t.renderer.destroy();
  });
});

describe("prompt footer cache hit", () => {
  async function renderStatus(ratio: number | null) {
    const t = await testRender(
      () => (
        <CacheHitStatus
          context={context({}, [])}
          ratio={() => ratio}
        />
      ),
      { width: 30, height: 2 },
    );
    await Bun.sleep(20);
    await t.renderOnce();
    const text = t.captureCharFrame();
    t.renderer.destroy();
    return text;
  }

  test("Shown beside the prompt", async () => {
    expect(await renderStatus(0.87)).toContain("cache 87% ·");
  });

  test("Shown in shell mode", async () => {
    const claims: Array<{
      append?: string;
      render: (props: unknown) => never;
    }> = [];
    const base = context({}, []) as unknown as Record<string, unknown>;
    const fake = {
      ...base,
      client: {
        rpc: () => ({
          cacheHit: async () => ({ ratio: 0.87 }),
          events: { on: () => () => {} },
        }),
      },
      ui: {
        slot: (claim: (typeof claims)[number]) => (
          claims.push(claim),
          async () => {}
        ),
      },
    };
    (plugin as unknown as { setup: (c: unknown) => unknown }).setup(fake);
    const claim = claims.find((c) => c.append === "prompt.footer.status")!;
    const t = await testRender(
      () =>
        claim.render({ sessionID: "ses_1", mode: "shell", showDetails: false }),
      { width: 30, height: 2 },
    );
    await Bun.sleep(20);
    await t.renderOnce();
    const frame = t.captureCharFrame();
    t.renderer.destroy();
    expect(frame).toContain("cache 87% ·");
  });

  test("Absent without a session or ratio", async () => {
    const text = await renderStatus(null);
    expect(text).not.toContain("cache");
    expect(text).not.toContain("·");
  });
});
