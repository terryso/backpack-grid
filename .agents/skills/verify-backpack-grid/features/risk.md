# Risk decisions and pauses

## Sub-features

- Drawdown triggers a persistent pause and plans a simulated risk exit; recovery must not silently clear the pause.
- Failed risk-state writes block new risk; write-ahead latch permits a later retry.
- Unknown market or account data and identity mismatch block unsafe simulated writes.

## How to get to it (user POV)

An operator sees risk and pause status on the dashboard; a scheduled cycle evaluates risk. Use only the isolated simulated acceptance harness, never the real scheduled cycle.

## Driving it with mocked fixtures

Follow **Risk and recovery acceptance** in the skill with `--scenario risk`. The disposable copy runs `safety_acceptance.cjs` and `acceptance.cjs`; their synthetic observations, decisions, mock executor responses, and scratch state exercise the production paths. Confirm exit 0 for both suites, both OS sandbox probes, and `scratch_removed: true` in `result.json`. In `acceptance.log` check the named assertions for healthy create positive control, writer failure blocks new risk, new trip persists, equity recovery does not clear the latch, and retry after recovery commits the failed trip. In `safety_acceptance.log` check identity mismatch and unknown data block writes, plus public market failure preserves the breaker and simulated exit. Retain logs, result and probe output.

## Gotchas

These are simulated exchange actions and local test state, not real orders or proof of a full operator workflow. The process-start lookup in the copied execution lease is mocked; true PID/start-time lease validation is not covered. If the source, mocks, sandbox probes or harness fail, report failure and stop; do not weaken the checks or run without sandboxing.
