## 1. Month ratio in the summary

- [x] 1.1 Add `cacheRatio` to `Store.summaryInputs`, the `summary` RPC schema, `Summary` type and handler (scenarios "Month ratio over all sessions", "Rows outside the range are excluded", "No cache tokens in the month gives null")

## 2. Sidebar

- [x] 2.1 Read the ratio from the summary state in `CostSidebar` and drop its hub use (scenarios "Header with a ratio", "Header without a ratio", "Ratio does not depend on the session", "Incomplete summary keeps the ratio exact", "Summary failure shows no ratio")

## 3. Footer

- [x] 3.1 Render `cache N% ·` in `CacheHitStatus` (scenarios "Shown beside the prompt", "Absent without a session or ratio")

## 4. Docs

- [x] 4.1 Update the cache indicator sentence in `README.md`
