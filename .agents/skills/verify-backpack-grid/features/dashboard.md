# Dashboard snapshot and preview

## Sub-features

- Synthetic equity, grid and position snapshot rendering.
- Status and unknown-data messages.
- Risk pause, unknown create and stop-review warnings, plus their disappearance in recovered synthetic snapshots.
- Activity, history and direction panels; these require dedicated fixtures for specific claims.

## How to get to it (user POV)

Open the dashboard. For verification, use only the loopback preview provided by the skill's fixture helper, never the deployed dashboard or a logged-in exchange tab.

## Driving it with ego-browser

Follow Launch and Doctor in the skill, then open its returned URL with ego-browser. Wait for `#content` to show `1,000.00`; save the full-page semantic snapshot and screenshot. Assert the rendered headings show `网格（0）` and `持仓（0）`, and compare the saved `dashboard.json` fields `equity`, `dataValid`, `identityValid`, `grids`, and `positions` to the rendered results. Save the generation log and local URL, then clean up while preserving the evidence.

For warning/recovery coverage, follow **Dashboard warning acceptance** in the skill. Assert `风控熔断已锁`, `建格结果未知 1 · 需人工核对` with a visible `TEST-PERP` banner, and `停格结果待核对 1` on their corresponding snapshots. Each matching recovered snapshot must remove the warning and display `风控正常`; the create banner must also be hidden. Retain six generated input/snapshot pairs, screenshots, semantic snapshots, browser results and request log. The recovery snapshots are separate synthetic inputs, not a live state transition.

## Gotchas

The template says 实盘 even though the fixture is synthetic. Missing history, direction and risk-write fixture data can trigger warnings; they do not prove an actual system incident. Likes, external links, live endpoints and publishing are outside this fixture. Do not test a trading action through the page.
