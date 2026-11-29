---
name: verify-backpack-grid
description: Verify backpack_grid dashboard and safety behavior against synthetic fixtures and mocked boundaries in isolated state. Use for project feature verification, not production acceptance or live trading.
---

# Verify backpack_grid

## Safety and scope

Use synthetic data and a disposable state directory. Never call a real exchange, trading write API, logged-in Backpack browser session, cloud write endpoint, upload/deploy script, launchd task, or production orchestrator. `DRYRUN=1` is not an isolation boundary: do not run `run_round.sh`, `act.mjs`, `observe.mjs`, `upload_dashboard.sh`, or deployment scripts against the real environment. No credentials, repo `.env`, real `config.json`, or real `state/` may enter a fixture. Do not treat a simulated stop/create action as a real execution or as production acceptance. This skill does not authorize deployment.

The dashboard is a user-facing read surface; the decision and execution paths have mock-based tests. Read [the feature map](features/README.md) and cover every relevant listed entry point. The dashboard's synthetic warning and recovery snapshots have a browser journey; decision and recovery actions use simulated acceptance tests, not a full user-level trading journey. Report unverified paths explicitly. Before running any changed test/helper or production entry, inspect its current source and subprocess/network/file effects. Node's `tests/no_network.cjs` guard is useful but does not block Python, shell, native programs, browser traffic, or every Node network mechanism; it is not an OS firewall. Do not run a path if its external effects cannot be shown to be mocked or confined. The main checkout is live: never write its scripts, configs or state as part of verification.

## Dashboard warning acceptance

Inspect `scripts/dashboard-warnings.cjs`, `scripts/dashboard-warnings-browser.js`, `scripts/dashboard_data.cjs`, its dependencies and `cloudflare/dashboard.html` for changes and unexpected external effects. The fixture generates six synthetic snapshots using an isolated state directory, then serves the unchanged dashboard template and snapshots on a loopback-only, read-only server with a restrictive CSP. It never opens a real exchange session or a cloud endpoint.

```bash
VERIFY_WARNING_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/backpack-grid-warnings.XXXXXX")
node .agents/skills/verify-backpack-grid/scripts/dashboard-warnings.cjs "$VERIFY_WARNING_ROOT/run" > "$VERIFY_WARNING_ROOT/server.log" 2>&1 &
VERIFY_WARNING_PID=$!
```

Wait for `run/ready.json` or a process failure. Verify the PID and loopback URL, `/health` returns six cases, and POST to `/api/like` returns 405. Read the ego-browser skill and run `ego-browser skill`, then `ego-browser nodejs < "$VERIFY_WARNING_ROOT/run/browser-check.js"`. It prints the task `SPACE_ID`, checks three warning snapshots and three recovered snapshots, and saves screenshots, browser snapshots and `browser-results.json`. In a separate final ego-browser invocation, finish that task space with `task.finish({keep:[]})`, including on failure. Stop only the known helper PID, wait for it, check the path in `scratch-path.txt` no longer exists, and preserve the evidence. Inspect `requests.log` and verify only expected local fixture requests occurred. The restore is represented by loading a separate synthetic recovered snapshot; it does not prove automatic live-state recovery or authorize changing real pending/risk state. See [dashboard](features/dashboard.md).

## Risk and recovery acceptance

On macOS, run the isolated harness below from the repository root. It writes only temporary fixture data and evidence. It requires Node >=22, `/usr/bin/sandbox-exec`, and the project-required Python interpreter. Inspect the helper and selected tests before use. It copies `scripts/`, `tests/`, `config.example.json`, and the dashboard and likes sources into a fresh scratch checkout; uses the example as its synthetic config; scrubs the environment; and prevents network and writes outside scratch in the OS sandbox. Before running tests, it probes network denial against a reachable loopback listener and verifies a write outside scratch is refused. A failed probe stops execution; never fall back to an unrestricted run.

```bash
VERIFY_PROOF_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/backpack-grid-safety-proof.XXXXXX")
/Users/nick/.browser-use-env/bin/python3 .agents/skills/verify-backpack-grid/scripts/verify_safety.py "$VERIFY_PROOF_ROOT/run" --scenario all
```

`--scenario risk` or `--scenario pending` runs one group. Risk runs `safety_acceptance.cjs` and `acceptance.cjs`; pending runs `pending_create_recovery.cjs`. Check `result.json`, both probe logs, and each selected suite log; every suite must exit 0 and scratch must be removed. Preserve all evidence in `VERIFY_PROOF_ROOT`. This helper mocks the process-start lookup in its isolated `execution_lease.cjs` copy because sandboxed `/bin/ps` is unavailable. All exchange calls are test mocks; no real execution, user-facing browser recovery journey, or production acceptance is established. See [risk](features/risk.md) and [pending](features/pending.md) for assertions and boundaries.

## Execution lease acceptance

Run the separate real-process test described in [execution lease](features/execution-lease.md). It uses the unmodified copied lease module, real `/bin/ps` and a disposable `/bin/sleep` holder; exchange writes are an in-memory mock. It checks a live holder, a wrong start time while the holder is live, and the actual exit of that holder. Node >=26 permission mode denies Node network access and restricts file access to the scratch directory, and the test probes the network denial. macOS sandbox-exec does not run `/bin/ps` on this host, so this test does **not** have OS-level network isolation: `--allow-child-process` permits native children, and the only children it intentionally invokes are the inspected system `/bin/ps` and `/bin/sleep`. Inspect the helper and copied module's subprocess and network effects before running; stop if they change. Never call the trading executor or a browser in this test.

```bash
VERIFY_LEASE_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/backpack-grid-lease-proof.XXXXXX")
/Users/nick/.browser-use-env/bin/python3 .agents/skills/verify-backpack-grid/scripts/verify_lease.py "$VERIFY_LEASE_ROOT/run"
```

Require exit 0, all three scenario markers and `node_network_denied`, `real_ps`, `real_process`, `scratch_removed` in `result.json`. Retain `lease.log` and `result.json`. A start-time mismatch simulates the defense against PID reuse; the test does not force or prove actual PID reuse.

## Launch

From the repository root, check Node >=22, and read `scripts/dashboard_data.cjs`, its local dependencies, `tests/no_network.cjs`, and [scripts/dashboard-fixture.cjs](scripts/dashboard-fixture.cjs) for safety and drift. The helper creates an empty temporary state directory, copies only `config.example.json` and the dashboard template, constructs synthetic state, and runs the real dashboard generator with `BG_ROOT` set to the temporary directory, a scrubbed environment, and Node's network guard. It starts a loopback-only, GET-only fixture server with a restrictive CSP and no exchange or cloud routes. Do not replace its endpoint with a live service.

```bash
VERIFY_EVIDENCE_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/backpack-grid-proof.XXXXXX")
VERIFY_EVIDENCE="$VERIFY_EVIDENCE_ROOT/run"
node .agents/skills/verify-backpack-grid/scripts/dashboard-fixture.cjs "$VERIFY_EVIDENCE" > "$VERIFY_EVIDENCE_ROOT/server.log" 2>&1 &
VERIFY_PID=$!
```

Wait for `$VERIFY_EVIDENCE/ready.json`, or stop on helper exit or timeout. Capture the URL from `ready.json`; do not assume a port. Keep the launching shell alive so its PID is known. On failure use the cleanup below and retain `server.log`.

## Doctor

Check the process you launched is alive (`kill -0 "$VERIFY_PID"`), and request only the `ready.json` URL plus `health` on the same `127.0.0.1` port. `/health` must return `fixture: true`, `dataValid: true`, and `equity: 1000`; verify that POST to `/api/like` returns 405. Confirm `generation.log` contains `exit=0`, the evidence files exist, and `ready.json` names the launched PID. If any check fails, stop; never substitute a live URL.

## Drive

Use ego-browser for all browser work, per project instructions: read its skill, run `ego-browser skill`, then open the loopback URL from `ready.json` in a new task space. Do not click external links or the like button. Wait until `#content` displays `1,000.00`, take a full-page snapshot and screenshot into `$VERIFY_EVIDENCE`, and verify the dashboard shows 0 grids and 0 positions. Save a snapshot with `page.snapshot({scope: 'full_page'})` and a screenshot with `page.screenshot({path: '<absolute evidence path>/dashboard.png'})`; browser scripts do not inherit shell variables, so insert the actual absolute paths and URL. Finish the task space with `task.finish({keep: []})`. Follow [dashboard](features/dashboard.md) for the proof and limitations. The template labels itself 实盘 even in this fixture: mark the evidence **synthetic**, never production.

## Evidence

Retain `ready.json`, `generation.log`, synthetic `dashboard.json`, `dashboard_preview.html`, browser snapshot and screenshot, plus `server.log`, under the unique `VERIFY_EVIDENCE_ROOT`. Evidence must show the fixture URL, input scenario, action, expected and observed output; it contains no real account data. Record failures rather than changing expected outcomes. UI and generator evidence does not establish exchange behavior, real execution, live data freshness, cloud publishing, or production readiness. A fake dashboard rendering is not proof of a trading action.

## Cleanup

Close only the task space created for this run. Send `kill -TERM "$VERIFY_PID"` only after checking it is the helper process you started, then `wait "$VERIFY_PID"`; its handler removes its own scratch directory. Never kill by process name or remove the evidence directory. Confirm the process/port is gone and evidence remains. If the helper crashed or was forcibly killed, inspect its output and remove only its known `bg-verify-*` scratch directory after confirming ownership and no active process; do not guess or glob-delete other directories.

## Helpers

`node .agents/skills/verify-backpack-grid/scripts/dashboard-fixture.cjs <new-evidence-directory>` runs the local fixture until SIGINT or SIGTERM. It refuses to overwrite an existing evidence directory. The server refuses all non-GET methods, and its `/health` is local test scaffolding, not a production endpoint. This helper is not a general egress firewall.
