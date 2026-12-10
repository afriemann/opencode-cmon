# Proposal

## Why

The prompt-cache hit rate decides most of a session's cost, but it is only visible by asking an agent to run `cost_report`. Users want to see it continuously for the session they are working in.

## Product intent

Actor: the TUI user, a trusted local single user. Job: see cost and prompt-cache efficiency of the current session at a glance. Must keep: the collapsible cost block, its breakdowns and the cache-stall warnings.

## What Changes

- New RPC method `cacheHit({sessionID})` returns the session's own cache hit ratio, `cacheRead / (input + cacheRead + cacheWrite)`, the same definition `cost_report` uses, or `null` when it is undefined.
- The sidebar header shows the ratio next to the month's cost, e.g. `▶ This month: $12.34 · cache 87%`, collapsed and opened.
- A new claim on `prompt.footer.status` shows `cache 87%` beside the prompt, so the figure stays visible when the sidebar is hidden.
- The home footer is unchanged: it has no session.
- Only the session's own steps count; sub-agent sessions are excluded.
- The indicator is absent while loading, on RPC failure, with no session, or when the ratio is `null`.

## Capabilities

### New Capabilities

- `cache-hit-display`: serving a session's cache hit ratio over RPC and showing it in the sidebar header and the prompt footer.

### Modified Capabilities

- `cost-display`: the sidebar header scenario of "Cost block is collapsed by default" now includes the ratio.

## Impact

`src/rpc.ts`, `src/store.ts`, `src/index.ts`, `src/tui.tsx`, their tests, `README.md`. No dependency or schema change; the existing `cost_entry` token columns are read.
