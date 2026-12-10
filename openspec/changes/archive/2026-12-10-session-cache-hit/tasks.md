## 1. Server

- [x] 1.1 Add `Store.sessionCacheTokens` as one SQL aggregate over the session's rows (scenarios: Ratio of a session, Sub-agent sessions are excluded, Compaction rows and unknown tokens)
- [x] 1.2 Add the `cacheHit` method to `CostRpc` in `src/rpc.ts` and register it in `src/index.ts` (scenarios: No cache tokens gives null, Unknown session gives null)

## 2. TUI

- [x] 2.1 Add the percentage formatter (scenarios: Ordinary ratio, Tiny non-zero ratio, Almost-perfect ratio, Exact extremes)
- [x] 2.2 Add the shared per-session cache hit feed with request tokens (scenarios: Refreshes on change, Value stays during a refresh, Session change clears the value, Stale response is ignored, Both slots share one request, Older server without the method, Recovers on the next refresh)
- [x] 2.3 Show the ratio in the sidebar header (scenarios: Header with a ratio, Header without a ratio, Opened block keeps the ratio, Narrow width truncates the ratio first, Default wrapped sidebar)
- [x] 2.4 Claim `prompt.footer.status` (scenarios: Shown beside the prompt, Shown in shell mode, Absent without a session or ratio, Home footer is unchanged)

## 3. Docs

- [x] 3.1 Mention the cache hit indicator in `README.md`
