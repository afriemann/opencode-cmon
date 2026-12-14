# Proposal

## Why

Steps routed through the litellm gateway to GitHub Copilot are recorded by opencode at cost 0 because the custom provider declares no price, so cmon totals understate spend.

## What Changes

- Price rows with provider litellm and model id prefix github_copilot/ at read time from the github-copilot catalog entry of the stripped id, with the existing tier selection and Claude cache-write add-on
- Leave other litellm rows (self-hosted or unknown models) at their recorded cost
- Include the derived cost in totals, per-agent, per-model and per-provider breakdowns and in cost_report, cost_hotspots and cache_breaks, keeping the recorded provider and model keys

## Capabilities

### New Capabilities
- `gateway-pricing`: Read-time pricing of litellm gateway rows for GitHub Copilot models

### Modified Capabilities

## Impact

src/pricing.ts (alias resolution and derived cost), src/store.ts (summary candidate query), src/summary.ts, src/analysis.ts, src/cache-breaks.ts and their tests. No schema change.

## Product intent

Actor: a developer using opencode through the litellm gateway. Job: reliably see what Copilot-backed usage costs. Must keep: github-copilot totals unchanged, self-hosted models at 0. Trust model: local read-only pricing from the opencode catalog.
