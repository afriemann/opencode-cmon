# Design

## Context

The sidebar header shows month spend from the `summary` RPC but a per-session cache ratio from `createCacheHitHub`. The periods differ. The ratio should share the spend's period, while the prompt footer stays per session.

## Decisions

1. **Month ratio rides on `summary`.** `summary` gains an optional `cacheRatio: number | null`, computed in `Store.summaryInputs` inside the same transaction as the other totals. It is one SQL SUM of input, cache-read and cache-write tokens over `created_at >= from AND created_at < to`, passed through the existing `cacheReadRatio`. It uses the spend's range (current local month) and counts all rows, including sub-agents and compaction. Token columns are written together (all null or all set), so a column-wise SUM equals `statsOf`'s null-as-zero rule used by `cost_report`. Rows with unknown tokens add nothing. This reuses one choke point, needs no new RPC or schema, and keeps ratio and spend consistent.
2. **Sidebar reads the summary state.** `CostSidebar` takes `cacheRatio` from `createCostFeed` and no longer uses the hub, so it follows the summary's refresh (changed event, 60 s tick, error retry). On summary error the block shows `Error` and no ratio. An absent field (older server) and `null` both mean no ratio, silently. The ratio is token-based, so it never gets a `~` prefix even when the summary is incomplete.
3. **Footer keeps the per-session path.** The `cacheHit` RPC and `createCacheHitHub` stay, used only by the footer (session scope, sub-agents excluded). The scopes differ (session vs month), so the sidebar keeps `This month:` in its header and the footer shows only `cache N%`.
4. **Footer separator.** `CacheHitStatus` renders `cache N% ·`. The plugin's text ends with a space and the middle dot opencode uses between its metadata values, giving `cache 96% · 116.3K (12%) · $6.83`. With no ratio nothing renders, so no orphan separator appears. Only the plugin's own string is specified; opencode's following value is outside its control.
5. **Formatting unchanged.** `<1%`, `99%` and exact 0/1 apply to both surfaces.

## Design-to-spec mapping

- Decision 1: summary carries month ratio.
- Decision 2: sidebar header month ratio and summary-failure behaviour.
- Decision 3: footer per-session requirements unchanged.
- Decision 4: footer separator.
- Decision 5: no spec requirement (existing formatting requirement).
