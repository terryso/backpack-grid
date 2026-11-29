# Pending action recovery

## Sub-features

- Known-unsent create can be cleared locally without a simulated exchange write.
- Issued or uncertain create remains held for review and is not blindly replayed.
- Fresh independent risk exits and position replacement are handled without reusing stale stops.

## How to get to it (user POV)

An operator sees dashboard warnings after an uncertain action and may need to review it. Never induce or clear a real uncertain transaction for verification.

## Driving it with mocked fixtures

Follow **Risk and recovery acceptance** in the skill with `--scenario pending`. `pending_create_recovery.cjs` runs real decision/executor logic in synthetic state with a mock browser and mock exchange endpoints. Confirm both OS probes, `pending_create_recovery` exit 0, `scratch_removed: true`, and named PASS cases in `pending_create_recovery.log`: known-unsent cleanup makes no exchange writes; issued/unknown outcomes stay blocked across rounds; changed intent is not removed by a stale plan; independent fresh risk is allowed; a stop is not replayed against a replacement position. Retain logs, result and probe output.

## Gotchas

Mock stop/create requests are not exchange transactions. The process-start lookup in the copied execution lease is mocked; use the separate execution-lease check for real local processes. The dashboard's synthetic pending warning snapshots are covered by the dashboard warning journey, but this test does not establish a real end-to-end recovery. Real pending states require human review; do not alter them in this skill.
