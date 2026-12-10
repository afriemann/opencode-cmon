## Context

Per-session cache hit ratio shown in the sidebar header and the prompt footer. Existing feed logic (`createCostFeed`) is month-scoped, with `changed` refresh and a 60 s safety net.

## Decisions

1. **Shared fetch (a).** A feed per slot is rejected: both slots would issue duplicate `cacheHit` calls per refresh. Instead one `createCacheHitFeed(client, sessionID)` is shared, keyed by session, and both slots read it. It refetches on `changed` and the 60 s interval, like `createCostFeed`. _(Requirement area: cache hit RPC.)_

2. **Session changes and races (b).** The fetch effect tracks `sessionID()`; a monotonically increasing request token discards any response that is not the latest. On a session change the value resets to absent, then loads. During a same-session refresh the last value stays visible, so the figure never flickers. _(Sidebar header, prompt footer indicator.)_

3. **Failure handling (c).** Any RPC rejection (including an older server lacking `cacheHit`) yields the absent state, silently. No error retry timer; recovery happens on the next `changed` event or the 60 s tick. No `Error` text, unlike the cost amount. _(Failure handling.)_

4. **Rounding (d).** Display `Math.round(ratio * 100)` as an integer with `%`, clamped so a non-zero ratio below 0.5% shows `<1%` and a ratio below 1 but at or above 99.5% shows `99%`; only exactly 0 shows `0%` and exactly 1 shows `100%`. Format `cache 87%`. _(Cache hit RPC returns the raw ratio; formatting is TUI-side, in the sidebar header and footer requirements.)_

5. **Footer modes and narrow widths (e).** The footer claim renders in `normal` and `shell` modes alike, only when `sessionID` is set and a ratio exists; `showDetails` does not change it. The text is single-line with `truncate`, so it clips instead of wrapping. In the sidebar header the cost amount has priority: the ` · cache N%` suffix is the first part truncated, and the glyph and `This month` label stay. _(Prompt footer indicator, sidebar header.)_

## Design-to-spec mapping

- Decision 1 and the SQL aggregate: cache hit RPC.
- Decisions 2 and 4: sidebar header, prompt footer indicator.
- Decision 5: prompt footer indicator, sidebar header.
- Decision 3: failure handling.
