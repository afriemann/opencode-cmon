# Proposal

## Why

The sidebar header shows the month's spend, but its cache hit ratio covers only the current session. Two figures with different periods side by side are hard to read; the ratio should describe the same month as the spend. The prompt footer ratio stays per session, and its separation from the other footer values is unclear.

## Product intent

Actor: the TUI user, a trusted local single user. Job: see cost and prompt-cache efficiency at a glance. Must keep: the collapsible cost block, its breakdowns and the cache-stall warnings.

## What Changes

- The `summary` RPC result carries `cacheRatio`: the month's cache-read tokens divided by the sum of input, cache-read and cache-write tokens over every row in the requested range (sub-agents included, like the spend), or `null` when cache-read plus cache-write tokens are zero.
- The sidebar header shows that month ratio, e.g. `▶ This month: $12.34 · cache 87%`, from the summary the block already fetches. It no longer depends on the current session.
- The prompt footer keeps showing the current session's ratio and gains a ` ·` separator after it, so it reads `cache 96% · 116.3K (12%) · $6.83` beside opencode's other values.
- The `cacheHit` RPC and its session hub stay for the footer.
- The ratio is absent while loading, on summary failure, on an older server without `cacheRatio`, or when `null`.

## Capabilities

### Modified Capabilities

- `cache-hit-display`: the sidebar ratio becomes the month's; the footer gains the separator; the summary carries the month ratio.
- `cost-display`: the sidebar header scenario text refers to the month ratio.

## Impact

`src/store.ts`, `src/rpc.ts`, `src/types.ts`, `src/index.ts`, `src/tui.tsx`, their tests, `README.md`. No dependency or schema change; the existing `cost_entry` token columns are read.
