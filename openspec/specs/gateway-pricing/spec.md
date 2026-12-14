# gateway-pricing Specification

## Purpose

Defines how cmon prices steps that reach GitHub Copilot models through the litellm gateway, whose recorded cost is 0.

## Requirements

### Requirement: Gateway Copilot rows are priced from the github-copilot catalog

The plugin SHALL price a row with provider `litellm` and a model id starting with `github_copilot/` at read time from the `github-copilot` catalog entry of the model id without that prefix, when the recorded cost is 0.

#### Scenario: Claude row with cache writes

- **WHEN** a litellm/github_copilot/claude-sonnet-5.5 row has input, cache-read, cache-write, output and reasoning tokens and recorded cost 0
- **THEN** its cost is input, cache-read, output and reasoning tokens at the github-copilot/claude-sonnet-5.5 prices plus cache-write tokens at 1.25 times the input price

#### Scenario: Non-Claude row

- **WHEN** a litellm/github_copilot/gpt-6.1-sol row has recorded cost 0
- **THEN** its cost is its tokens at the github-copilot/gpt-6.1-sol prices of the selected tier, including cache-write tokens at the cache-write price

#### Scenario: Recorded cost is kept

- **WHEN** a gateway row already has a recorded cost above 0
- **THEN** the recorded cost is not replaced by a derived base cost

#### Scenario: Unknown catalog entry

- **WHEN** the stripped model id has no github-copilot catalog entry
- **THEN** the row keeps cost 0 and no error is raised

### Requirement: Other gateway rows are not priced

The plugin SHALL leave litellm rows whose model id does not start with `github_copilot/` at their recorded cost.

#### Scenario: Self-hosted model stays free

- **WHEN** a litellm/qwen4-35b-a3b row has recorded cost 0
- **THEN** its cost remains 0

### Requirement: Derived gateway cost is reported consistently

The plugin SHALL include the derived gateway cost in totals, per-agent, per-model and per-provider breakdowns and in cost_report, cost_hotspots and cache_breaks results under the recorded provider and model keys.

#### Scenario: Breakdown keys stay recorded

- **WHEN** a gateway row is priced from the github-copilot catalog
- **THEN** cost appears under provider litellm and model github_copilot/<id>, and totals equal the sum of the breakdowns
