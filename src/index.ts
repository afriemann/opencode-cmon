import { Plugin } from "@opencode/plugin";
import { createCopilotUsageProbe } from "./copilot-usage-probe";
import {
  createAttributionDiagnostics,
  lookupAttribution,
  runAttributionFill,
  runBackfill,
  runDetailFill,
  runTokenFill,
} from "./backfill";
import { createPriceLookup } from "./pricing";
import { createRecorder, type CostEvent } from "./recorder";
import { CostRpc } from "./rpc";
import { createCostTools } from "./tools";
import { opencodeDataDir, Store } from "./store";
import { buildSummary } from "./summary";
import { createStallWatch, ongoingStalls, STALL_WINDOW_MS } from "./stall-watch";
import { retentionCutoff } from "./time";
import { join } from "node:path";

const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NOTIFY_DEBOUNCE_MS = 500;

function stringOption(
  options: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

function numberOption(
  options: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = options[key];
  return typeof value === "number" ? value : undefined;
}

export default Plugin.define({
  id: "opencode-cmon",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>;
    const log = (message: string) => {
      process.stderr.write(`[opencode-cmon] ${message}\n`);
    };

    let store: Store;
    try {
      const dbPath = stringOption(options, "dbPath");
      store = new Store(dbPath !== undefined ? { dbPath } : {});
    } catch (error) {
      // A broken ledger must not stop the opencode session from starting.
      log(`failed to open store, cost tracking disabled: ${String(error)}`);
      return;
    }

    const sourcePath =
      stringOption(options, "sourceDbPath") ??
      join(opencodeDataDir(), "opencode.db");
    const notifyDebounceMs =
      numberOption(options, "notifyDebounceMs") ?? DEFAULT_NOTIFY_DEBOUNCE_MS;

    // Every change notification goes through one trailing debounce, so bursts of writes or
    // catalog updates make the TUI refresh once.
    const registration: {
      current?: Awaited<ReturnType<typeof ctx.rpc.register<typeof CostRpc>>>;
    } = {};
    let notifyTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const scheduleNotify = (): void => {
      if (notifyTimer || disposed) return;
      notifyTimer = setTimeout(() => {
        notifyTimer = undefined;
        registration.current?.events
          .emit("changed", { revision: store.revision() })
          .catch((error: unknown) =>
            log(`failed to emit changed: ${String(error)}`),
          );
      }, notifyDebounceMs);
      notifyTimer.unref();
    };

    const lookup = createPriceLookup(
      () => ctx.model.list(),
      log,
      scheduleNotify,
    );
    lookup.refresh("updated");

    const cutoff = () => retentionCutoff(new Date());
    const attributionDiagnostics = createAttributionDiagnostics((line) => {
      process.stderr.write(`${line}\n`);
    });
    runBackfill(store, { sourcePath, cutoff: cutoff(), log });
    runTokenFill(store, { sourcePath, cutoff: cutoff(), log });
    runDetailFill(store, { sourcePath, cutoff: cutoff(), log });
    const repaired = runAttributionFill(
      store,
      { sourcePath, cutoff: cutoff() },
      attributionDiagnostics.startupFailure,
    );
    attributionDiagnostics.startupSummary(repaired);
    store.prune(cutoff());

    registration.current = await ctx.rpc.register(CostRpc, {
      cacheHit: async (input: unknown) => {
        const { sessionID } = input as { sessionID: string };
        return { ratio: store.sessionCacheHit(sessionID) };
      },
      summary: async (input: unknown) => {
        const { from, to } = input as { from: number; to: number };
        const inputs = store.summaryInputs(from, to);
        const built = buildSummary(inputs, inputs.candidates, lookup.table());
        if (built.unpriced.length > 0) lookup.refresh("miss");
        let stalls: ReturnType<typeof ongoingStalls> = [];
        try {
          stalls = ongoingStalls(
            store.filteredRows({
              from: Math.max(from, Date.now() - STALL_WINDOW_MS),
              to,
              kind: "step",
            }).rows,
            lookup.table(),
            Date.now(),
          );
        } catch (error) {
          log(`stall summary failed: ${String(error)}`);
        }
        return {
          stalls,
          revision: inputs.revision,
          totalMicros: built.totalMicros,
          agents: built.agents,
          models: built.models,
          providers: built.providers,
          complete: built.complete,
          cacheRatio: inputs.cacheRatio,
        };
      },
    });

    let closed = false;
    const costTools = createCostTools({
      store: () => {
        if (closed) throw new Error("cost tracking stopped");
        return store;
      },
      catalog: () => lookup.table(),
      onIncomplete: () => lookup.refresh("miss"),
      sessionDirectory: async (sessionID) => {
        const session = (await ctx.session.get({ sessionID })) as {
          location?: { directory?: string };
        };
        return session.location?.directory ?? null;
      },
      now: () => new Date(),
    });
    // The callback must not throw: the host replays it on every rebuild and a throw disables this
    // plugin's registrations. It only adds tool objects built once above.
    const toolRegistration = await ctx.tool.transform((editor) => {
      for (const tool of costTools) editor.add(tool);
    });

    const probe =
      options.copilotUsageProbe === true
        ? createCopilotUsageProbe((diagnostic) => {
            process.stderr.write(
              JSON.stringify({
                service: "opencode-cmon",
                level: "debug",
                message: "copilot usage observation",
                ...diagnostic,
              }) + "\n",
            );
          })
        : undefined;
    let probeRegistration: { dispose(): Promise<void> } | undefined;
    if (probe) {
      try {
        probeRegistration = await ctx.session.hook(
          "http.response",
          probe.observe,
          { providerID: "github-copilot" },
        );
      } catch {
        probe.dispose();
        try {
          process.stderr.write(
            '{"service":"opencode-cmon","level":"warn","message":"copilot usage probe inactive","reason":"hook-unavailable"}\n',
          );
        } catch {
          /* Diagnostics cannot disable cost tracking. */
        }
      }
    }

    const pruneTimer = setInterval(() => {
      try {
        if (store.prune(cutoff()) > 0) scheduleNotify();
      } catch (error) {
        log(`prune failed: ${String(error)}`);
      }
    }, PRUNE_INTERVAL_MS);
    pruneTimer.unref();

    const recorder = createRecorder({
      resolveAttribution: (id, sessionId) =>
        lookupAttribution(
          sourcePath,
          id,
          sessionId,
          attributionDiagnostics.live,
        ),
      resolveSession: async (sessionID) => {
        const session = (await ctx.session.get({ sessionID })) as {
          parentID?: string;
          location?: { directory?: string };
        };
        return {
          parentId: session.parentID ?? null,
          directory: session.location?.directory ?? null,
        };
      },
      now: Date.now,
    });

    const stallWatch = createStallWatch({
      sessionSteps: (sessionId, since) => store.sessionSteps(sessionId, since),
      catalog: () => lookup.table(),
      now: Date.now,
      announce: (alert) => {
        registration.current?.events
          .emit("cacheStall", {
            sessionID: alert.sessionId,
            modelId: alert.modelId,
            steps: alert.steps,
            wastedMicros: alert.wastedMicros,
            startedAt: alert.startedAt,
          })
          .catch((error: unknown) =>
            log(`failed to emit cacheStall: ${String(error)}`),
          );
      },
    });

    const abort = new AbortController();
    const loop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: abort.signal,
        })) {
          try {
            if (event.type === "model.updated") {
              lookup.refresh("updated");
              continue;
            }
            const row = await recorder.handle(event as CostEvent);
            if (row) {
              try {
                store.upsertLive(row);
              } catch (error) {
                if (row.kind === "step")
                  attributionDiagnostics.live("ledger-write");
                throw error;
              }
              scheduleNotify();
              try {
                stallWatch.observe(row);
              } catch (error) {
                log(`stall detection failed: ${String(error)}`);
              }
            }
          } catch (error) {
            try {
              log(`failed to record ${event.type}: ${String(error)}`);
            } catch {
              /* A failed diagnostic sink must not stop the event stream. */
            }
          }
        }
      } catch (error) {
        if (!abort.signal.aborted)
          log(`event subscription failed: ${String(error)}`);
      }
    })();

    return async () => {
      probe?.dispose();
      try {
        await probeRegistration?.dispose();
      } catch {
        // A failed host unregistration must not retain observer buffers or the ledger.
      }
      abort.abort();
      clearInterval(pruneTimer);
      await loop;
      // After the loop: a late event or catalog change must not re-arm the timer.
      disposed = true;
      clearTimeout(notifyTimer);
      try {
        await toolRegistration.dispose();
        await registration.current?.dispose();
      } finally {
        closed = true;
        store.close();
      }
    };
  },
});
