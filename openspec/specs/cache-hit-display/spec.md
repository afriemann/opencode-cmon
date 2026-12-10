# cache-hit-display Specification

## Purpose

Shows the prompt-cache hit ratio continuously in the TUI, for the month in the sidebar and for the current session in the prompt footer, so cache efficiency is visible without asking an agent to run a report.

## Requirements

### Requirement: Cache hit ratio is served over RPC per session

The plugin SHALL expose `cacheHit({sessionID})` returning `{ratio}`, the session's cache-read tokens divided by the sum of its input, cache-read and cache-write tokens over all rows recorded for exactly that session, or `null` when its cache-read plus cache-write tokens are zero or it has no rows.

#### Scenario: Ratio of a session

- **GIVEN** a session with 100 input, 300 cache-read and 100 cache-write tokens over two rows
- **WHEN** `cacheHit` is requested for it
- **THEN** the ratio is 0.6

#### Scenario: No cache tokens gives null

- **GIVEN** a session whose rows have input tokens but no cache-read or cache-write tokens
- **WHEN** `cacheHit` is requested for it
- **THEN** the ratio is null

#### Scenario: Unknown session gives null

- **WHEN** `cacheHit` is requested for a session with no rows
- **THEN** the ratio is null

#### Scenario: Sub-agent sessions are excluded

- **GIVEN** a session and a child session with different cache tokens
- **WHEN** `cacheHit` is requested for the parent
- **THEN** the ratio uses only the parent's rows

#### Scenario: Compaction rows and unknown tokens

- **GIVEN** a session with a compaction row and a row whose token counts are unknown
- **WHEN** `cacheHit` is requested for it
- **THEN** the compaction row's tokens count and the unknown-token row adds nothing

### Requirement: Cache hit percentage never overstates an extreme

The TUI SHALL format a cache hit ratio as an integer percentage rounded to the nearest whole number, except that a non-zero ratio below 0.5% is shown as `<1%` and a ratio from 99.5% up to but excluding 100% is shown as `99%`, so `0%` and `100%` appear only for exactly 0 and exactly 1.

#### Scenario: Ordinary ratio

- **WHEN** the ratio is 0.874
- **THEN** it is shown as `87%`

#### Scenario: Tiny non-zero ratio

- **WHEN** the ratio is 0.003
- **THEN** it is shown as `<1%`

#### Scenario: Almost-perfect ratio

- **WHEN** the ratio is 0.997
- **THEN** it is shown as `99%`

#### Scenario: Exact extremes

- **WHEN** the ratio is exactly 0 or exactly 1
- **THEN** it is shown as `0%` or `100%`

### Requirement: Prompt footer shows the session cache hit ratio

The TUI SHALL claim `prompt.footer.status` and show `cache N% ·` on one clipped line when the prompt has a session and its ratio is not null, in normal and shell mode alike, so the separator joins the ratio to the value that follows it.

#### Scenario: Shown beside the prompt

- **GIVEN** a prompt for a session with ratio 0.87
- **WHEN** the prompt footer renders
- **THEN** it shows `cache 87% ·`

#### Scenario: Shown in shell mode

- **GIVEN** the prompt is in shell mode
- **WHEN** the prompt footer renders
- **THEN** it shows the ratio and separator as in normal mode

#### Scenario: Absent without a session or ratio

- **WHEN** the prompt has no session, or the ratio is null or not yet loaded
- **THEN** the prompt footer shows no `cache` text and no `·`

#### Scenario: Home footer is unchanged

- **WHEN** the home footer renders
- **THEN** it shows no cache hit ratio

### Requirement: Cache hit failures stay silent

The TUI SHALL show no cache hit text and no error in the prompt footer, SHALL NOT start an error-retry timer, and SHALL leave the cost amount unaffected when `cacheHit` rejects, including on a server without the method; the ratio SHALL return on the next refresh that succeeds.

#### Scenario: Older server without the method

- **GIVEN** `cacheHit` rejects
- **WHEN** the sidebar and prompt footer render
- **THEN** no `cache` text or `Error` is shown in the prompt footer and the month's cost is shown as before

#### Scenario: Recovers on the next refresh

- **GIVEN** a failed request followed by a successful one
- **WHEN** the next `changed` event or 60-second tick refreshes
- **THEN** the ratio is shown

### Requirement: Summary carries the month cache hit ratio

The plugin SHALL include in the `summary` result `cacheRatio`, the cache-read tokens divided by the sum of input, cache-read and cache-write tokens over every row, sub-agent and compaction rows included, whose creation time lies in the requested range, or `null` when their cache-read plus cache-write tokens are zero or there are no rows.

#### Scenario: Month ratio over all sessions

- **GIVEN** a session and a child session with 100 input, 300 cache-read and 100 cache-write tokens in total over the requested range
- **WHEN** `summary` is requested for that range
- **THEN** `cacheRatio` is 0.6

#### Scenario: Rows outside the range are excluded

- **GIVEN** a row with cache tokens created before the requested range
- **WHEN** `summary` is requested
- **THEN** that row does not affect `cacheRatio`

#### Scenario: No cache tokens in the month gives null

- **GIVEN** rows in the range with input tokens but no cache-read or cache-write tokens, or no rows at all
- **WHEN** `summary` is requested
- **THEN** `cacheRatio` is null

### Requirement: Sidebar header shows the month cache hit ratio

The sidebar block SHALL show `· cache N%` after the month's cost in its header, wrapped and opened, using the `cacheRatio` of the summary it shows for the month, regardless of the session, and SHALL truncate that suffix before the glyph, the `This month` label or the amount.

#### Scenario: Header with a ratio

- **GIVEN** the summary's `cacheRatio` is 0.87
- **WHEN** the sidebar renders wrapped
- **THEN** the header reads `▶ This month: $12.34 · cache 87%`

#### Scenario: Header without a ratio

- **GIVEN** the summary's `cacheRatio` is null or absent, as from an older server
- **WHEN** the sidebar renders
- **THEN** the header shows no `cache` text and no error

#### Scenario: Ratio does not depend on the session

- **GIVEN** the sidebar belongs to a session whose own ratio differs from the summary's `cacheRatio`
- **WHEN** the sidebar renders
- **THEN** the header shows the summary's `cacheRatio`

#### Scenario: Opened block keeps the ratio

- **WHEN** the block is opened
- **THEN** the header still shows the ratio

#### Scenario: Incomplete summary keeps the ratio exact

- **GIVEN** a summary with `complete` false and `cacheRatio` 0.87
- **WHEN** the sidebar renders
- **THEN** the amount is prefixed with `~` and the ratio is shown as `cache 87%` without a prefix

#### Scenario: Summary failure shows no ratio

- **GIVEN** the summary request fails
- **WHEN** the sidebar renders
- **THEN** it shows `Error` and no `cache` text

#### Scenario: Narrow width truncates the ratio first

- **GIVEN** a header wider than the sidebar
- **WHEN** the sidebar renders
- **THEN** the cache suffix is cut before the glyph, label or amount

### Requirement: Footer cache hit ratio stays current without flicker

The TUI SHALL refresh the prompt footer's session ratio on every `changed` event and at least every 60 seconds, SHALL keep the last value visible while refreshing the same session, SHALL clear it when the session changes, and SHALL ignore a response that is not for the latest request.

#### Scenario: Refreshes on change

- **WHEN** a `changed` event arrives
- **THEN** the shown ratio is re-requested and updated

#### Scenario: Value stays during a refresh

- **GIVEN** a shown ratio and a refresh in flight for the same session
- **WHEN** the refresh has not yet answered
- **THEN** the previous value is still shown

#### Scenario: Session change clears the value

- **GIVEN** a shown ratio for one session
- **WHEN** the prompt switches to another session
- **THEN** the old ratio is not shown for the new session

#### Scenario: Stale response is ignored

- **GIVEN** a request for session A still pending after the view moved to session B
- **WHEN** A's response arrives after B's
- **THEN** B's value is shown
