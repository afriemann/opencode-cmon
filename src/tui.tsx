import { Plugin } from "@opencode/plugin/tui";
import type { JSX } from "@opentui/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  type Accessor,
} from "solid-js";
import { formatUsd } from "./money.js";
import { CostRpc } from "./rpc.js";
import { localMonthRange } from "./time.js";
import type { Summary } from "./types.js";

export type FeedState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly summary: Summary };

export interface CacheStallEvent {
  readonly sessionID: string;
  readonly steps: number;
  readonly wastedMicros: number;
}

/** The slice of `context.client.rpc(CostRpc)` this module depends on; tests supply a fake. */
export interface CostRpcClient {
  summary(input: { from: number; to: number }): Promise<unknown>;
  events: {
    on(
      name: "changed" | "cacheStall",
      handler: (event: { data: unknown }) => void,
    ): () => void;
  };
}

/** Bounded reconciliation: catches cost written by other server processes and the month rollover. */
const SAFETY_NET_INTERVAL_MS = 60_000;
/** While in the error state, e.g. the server restarted and the RPC is not registered yet. */
const ERROR_RETRY_INTERVAL_MS = 5_000;
const FOOTER_AGENT_LIMIT = 2;
const LOADING = "…";
const FAILED = "Error";

export interface CostFeed {
  readonly state: Accessor<FeedState>;
}

/**
 * Fetches the current local month's summary, refreshing on `changed` and on a safety-net interval,
 * and retrying every few seconds while in the `error` state.
 * Never throws an RPC failure into the host; it becomes the `error` state.
 */
export function createCostFeed(
  client: CostRpcClient,
  now: () => Date = () => new Date(),
): CostFeed {
  const [state, setState] = createSignal<FeedState>({ kind: "loading" });

  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const cancelRetry = (): void => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const refresh = async (): Promise<void> => {
    const [from, to] = localMonthRange(now());
    try {
      const summary = (await client.summary({ from, to })) as Summary;
      cancelRetry();
      setState({ kind: "ready", summary });
    } catch {
      setState({ kind: "error" });
      if (!disposed)
        retryTimer ??= setTimeout(() => {
          retryTimer = undefined;
          void refresh();
        }, ERROR_RETRY_INTERVAL_MS);
    }
  };

  createEffect(() => {
    void refresh();
    onCleanup(client.events.on("changed", () => void refresh()));
    const timer = setInterval(() => void refresh(), SAFETY_NET_INTERVAL_MS);
    onCleanup(() => clearInterval(timer));
    onCleanup(() => {
      disposed = true;
      cancelRetry();
    });
  });

  return { state };
}

/** One-line warning for the first ongoing stall; null when the summary lists none. */
export function stallLine(state: FeedState): string | null {
  if (state.kind !== "ready") return null;
  const stall = state.summary.stalls?.[0];
  if (!stall) return null;
  const at = new Date(stall.startedAt);
  const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return `⚠ cache stalled ${stall.steps} steps, ~${formatUsd(stall.wastedMicros)} wasted since ${hhmm}`;
}

export function stallToast(data: unknown): {
  title: string;
  message: string;
  variant: "warning";
  sessionID?: string;
} | null {
  const e = data as Partial<CacheStallEvent> | null;
  if (
    !e ||
    typeof e.steps !== "number" ||
    typeof e.wastedMicros !== "number"
  )
    return null;
  return {
    title: "Prompt cache stalled",
    message: `cache stalled ${e.steps} steps, ~${formatUsd(e.wastedMicros)} wasted; start a fresh session or switch model`,
    variant: "warning",
    ...(typeof e.sessionID === "string" ? { sessionID: e.sessionID } : {}),
  };
}

export interface CacheHitRpcClient {
  cacheHit(input: { sessionID: string }): Promise<unknown>;
  events: {
    on(
      name: "changed",
      handler: (event: { data: unknown }) => void,
    ): () => void;
  };
}

export interface CacheHitHub {
  /** Reactive ratio of the session; null while unknown. Call inside a component. */
  ratio(sessionID: Accessor<string | undefined>): Accessor<number | null>;
}

/** Whole percent; `0%` and `100%` only for exact 0 and 1, so a rounded figure never hides a gap. */
export function formatCacheHit(ratio: number): string {
  if (ratio <= 0) return "0%";
  if (ratio >= 1) return "100%";
  const percent = Math.round(ratio * 100);
  if (percent < 1) return "<1%";
  return `${Math.min(percent, 99)}%`;
}

function ratioOf(reply: unknown): number | null {
  const ratio = (reply as { ratio?: unknown } | null)?.ratio;
  return typeof ratio === "number" ? ratio : null;
}

interface CacheHitEntry {
  readonly ratio: Accessor<number | null>;
  readonly setRatio: (ratio: number | null) => void;
  refs: number;
  /** Only the latest request of a session may write its value. */
  token: number;
}

/**
 * One shared fetch per displayed session: the first subscriber starts the `changed` listener and the
 * safety-net poll, the last one stops them. A rejection (including an older server without the method)
 * clears the value without a retry timer; the next refresh recovers.
 */
export function createCacheHitHub(
  getClient: () => CacheHitRpcClient,
): CacheHitHub {
  const entries = new Map<string, CacheHitEntry>();
  let stop: (() => void) | undefined;

  const refresh = async (sessionID: string, entry: CacheHitEntry) => {
    const token = (entry.token += 1);
    let ratio: number | null = null;
    try {
      ratio = ratioOf(await getClient().cacheHit({ sessionID }));
    } catch {
      // Absent state by design: no error text and no retry for a secondary indicator.
    }
    if (token === entry.token) entry.setRatio(ratio);
  };
  const refreshAll = (): void => {
    for (const [sessionID, entry] of entries) void refresh(sessionID, entry);
  };

  const acquire = (sessionID: string): CacheHitEntry => {
    let entry = entries.get(sessionID);
    if (!entry) {
      const [ratio, setRatio] = createSignal<number | null>(null);
      entry = { ratio, setRatio, refs: 0, token: 0 };
      entries.set(sessionID, entry);
      void refresh(sessionID, entry);
    }
    entry.refs += 1;
    if (!stop) {
      const off = getClient().events.on("changed", refreshAll);
      const timer = setInterval(refreshAll, SAFETY_NET_INTERVAL_MS);
      stop = () => {
        off();
        clearInterval(timer);
      };
    }
    return entry;
  };

  const release = (sessionID: string, entry: CacheHitEntry): void => {
    entry.refs -= 1;
    if (entry.refs > 0) return;
    entry.token += 1;
    entries.delete(sessionID);
    if (entries.size === 0) {
      stop?.();
      stop = undefined;
    }
  };

  return {
    ratio(sessionID) {
      const current = createMemo(() => {
        const id = sessionID();
        if (!id) return undefined;
        const entry = acquire(id);
        onCleanup(() => release(id, entry));
        return entry;
      });
      return () => current()?.ratio() ?? null;
    },
  };
}

export function glyph(open: boolean): string {
  return open ? "▼" : "▶";
}

export function amount(state: FeedState): string {
  switch (state.kind) {
    case "loading":
      return LOADING;
    case "error":
      return FAILED;
    case "ready":
      // `~` marks a total that may be understated because some pricing is unknown.
      return `${state.summary.complete === false ? "~" : ""}${formatUsd(state.summary.totalMicros)}`;
  }
}

/** Single-line footer: never grows the footer, even when opened. */
export function footerLine(state: FeedState, open: boolean): string {
  if (!open) return `${glyph(open)} ${amount(state)} this month`;
  const parts = [`${glyph(open)} ${amount(state)}`];
  if (state.kind === "ready") {
    const { agents } = state.summary;
    for (const entry of agents.slice(0, FOOTER_AGENT_LIMIT)) {
      parts.push(`${entry.agent} ${formatUsd(entry.micros)}`);
    }
    if (agents.length > FOOTER_AGENT_LIMIT)
      parts.push(`+${agents.length - FOOTER_AGENT_LIMIT}`);
  }
  return parts.join(" · ");
}

export interface OpenStateStorage {
  store(
    key: string,
    options: { readonly initial: { open: boolean } },
  ): readonly [
    { open: boolean },
    (mutation: (draft: { open: boolean }) => void) => Promise<void>,
  ];
}

/** Same storage key in every slot: one persisted open/closed state shared everywhere. */
export function createOpenState(storage: OpenStateStorage) {
  const [view, updateView] = storage.store("view", {
    initial: { open: false },
  });
  const toggle = (): void => {
    void updateView((draft) => {
      draft.open = !draft.open;
    }).catch((error: unknown) =>
      console.error("Failed to persist cost block state", error),
    );
  };
  return { view, toggle };
}

export type Breakdown = "agent" | "model" | "provider";

export function breakdownLines(
  state: FeedState,
  breakdown: Breakdown,
): ReadonlyArray<{ label: string; amount: string }> {
  if (state.kind !== "ready") return [];
  const { summary } = state;
  // A server process still running an older plugin replies without `models`/`providers`.
  switch (breakdown) {
    case "agent":
      return summary.agents.map((e) => ({
        label: e.agent,
        amount: formatUsd(e.micros),
      }));
    case "model":
      return (summary.models ?? []).map((e) => ({
        label: e.model,
        amount: formatUsd(e.micros),
      }));
    case "provider":
      return (summary.providers ?? []).map((e) => ({
        label: e.provider,
        amount: formatUsd(e.micros),
      }));
  }
}

const BREAKDOWN_LABELS: ReadonlyArray<readonly [Breakdown, string]> = [
  ["agent", "Agents"],
  ["model", "Models"],
  ["provider", "Providers"],
];

/** Toggle row pieces; the active tab is bracketed and bold so it reads without colour. */
export function toggleSegments(
  active: Breakdown,
): ReadonlyArray<{ text: string; bold: boolean; mode?: Breakdown }> {
  return [
    { text: "View", bold: false },
    ...BREAKDOWN_LABELS.map(([mode, label]) =>
      mode === active
        ? { text: `[${label}]`, bold: true, mode }
        : { text: label, bold: false, mode },
    ),
  ];
}

function useCostBlock(context: Plugin.Context) {
  const client = context.client.rpc(CostRpc);
  const feed = createCostFeed(client);
  createEffect(() => {
    onCleanup(
      client.events.on("cacheStall", (event) => {
        const toast = stallToast(event.data);
        if (toast) context.ui.toast.show(toast);
      }),
    );
  });
  return { feed, ...createOpenState(context.storage) };
}

/** The month's cache hit ratio; null while loading, on error, and on a server that does not send it. */
function monthCacheRatio(state: FeedState): number | null {
  return state.kind === "ready" ? (state.summary.cacheRatio ?? null) : null;
}

export function CostSidebar(props: {
  readonly context: Plugin.Context;
}): JSX.Element {
  const { feed, view, toggle } = useCostBlock(props.context);
  const theme = props.context.theme;
  const [breakdown, setBreakdown] = createSignal<Breakdown>("agent");
  return (
    <box>
      <box flexDirection="row" gap={1} onMouseDown={toggle}>
        <text fg={theme.text.base} selectable={false} flexShrink={0}>
          {glyph(view.open)}
        </text>
        <box flexDirection="row" flexShrink={0}>
          <text fg={theme.text.base} selectable={false}>
            <b>This month</b>
            {": "}
          </text>
          <text
            fg={
              feed.state().kind === "error"
                ? theme.text.feedback.error.base
                : theme.text.base
            }
          >
            {amount(feed.state())}
          </text>
        </box>
        <Show when={monthCacheRatio(feed.state()) !== null}>
          <text fg={theme.text.muted} flexShrink={1} minWidth={0} truncate>
            {`· cache ${formatCacheHit(monthCacheRatio(feed.state())!)}`}
          </text>
        </Show>
      </box>
      <Show when={stallLine(feed.state()) !== null}>
        <text fg={theme.text.feedback.error.base}>
          {stallLine(feed.state())}
        </text>
      </Show>
      <Show when={view.open}>
        <Show when={feed.state().kind === "ready"}>
          <box flexDirection="row" gap={2} paddingLeft={2}>
            <For each={toggleSegments(breakdown())}>
              {(segment) => (
                <text
                  fg={theme.text.action.primary.base}
                  selectable={false}
                  onMouseDown={() => {
                    if (segment.mode) setBreakdown(segment.mode);
                  }}
                >
                  {segment.bold ? <b>{segment.text}</b> : segment.text}
                </text>
              )}
            </For>
          </box>
        </Show>
        <For each={breakdownLines(feed.state(), breakdown())}>
          {(line) => (
            <box flexDirection="row" gap={1} paddingLeft={2}>
              <text fg={theme.text.muted} flexGrow={1} truncate>
                {line.label}
              </text>
              <text fg={theme.text.muted}>{line.amount}</text>
            </box>
          )}
        </For>
      </Show>
    </box>
  );
}

export function CacheHitStatus(props: {
  readonly context: Plugin.Context;
  readonly ratio: Accessor<number | null>;
}): JSX.Element {
  return (
    <Show when={props.ratio() !== null}>
      <box flexShrink={1} minWidth={0}>
        <text fg={props.context.theme.text.muted} truncate>
          {`cache ${formatCacheHit(props.ratio()!)} ·`}
        </text>
      </box>
    </Show>
  );
}

export function CostFooter(props: {
  readonly context: Plugin.Context;
}): JSX.Element {
  const { feed, view, toggle } = useCostBlock(props.context);
  return (
    <box onMouseDown={toggle}>
      <text
        fg={
          feed.state().kind === "error"
            ? props.context.theme.text.feedback.error.base
            : props.context.theme.text.muted
        }
        truncate
      >
        {footerLine(feed.state(), view.open)}
      </text>
    </box>
  );
}

export default Plugin.define({
  id: "opencode-cmon-tui",
  setup(context) {
    let client: CacheHitRpcClient | undefined;
    const cacheHits = createCacheHitHub(
      () => (client ??= context.client.rpc(CostRpc)),
    );
    const sidebar = context.ui.slot({
      prepend: "sidebar.content",
      render: () => <CostSidebar context={context} />,
    });
    const prompt = context.ui.slot({
      append: "prompt.footer.status",
      render: (props) => {
        // Created once per render: a call inside a JSX prop compiles to a getter that would
        // re-subscribe on every read.
        const ratio = cacheHits.ratio(() => props.sessionID);
        return <CacheHitStatus context={context} ratio={ratio} />;
      },
    });
    const footer = context.ui.slot({
      append: "home.footer.status",
      render: () => <CostFooter context={context} />,
    });
    return async () => {
      await sidebar();
      await prompt();
      await footer();
    };
  },
});
