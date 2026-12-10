## MODIFIED Requirements

### Requirement: Cost block is collapsed by default

The TUI SHALL render in `sidebar.content` and `home.footer.status` a block that is wrapped by default and shows only "This month: $X.XX" (plus the month's cache hit ratio in the sidebar header when one exists), with the glyph `▶` when wrapped and `▼` when opened.

#### Scenario: Default wrapped sidebar

- **GIVEN** no cache hit ratio is available for the month
- **WHEN** the sidebar renders for the first time
- **THEN** it shows `▶ This month: $12.34` and no agent lines

#### Scenario: Footer uses the same glyphs

- **WHEN** the footer renders wrapped and then opened
- **THEN** it starts with `▶` when wrapped and `▼` when opened
