# Execution lease

## Sub-features

- A valid, currently owned execution lease allows the next simulated action.
- A start-time mismatch rejects the lease while the owner is still alive.
- An owner that actually exits cannot authorize another simulated action.

## How to get to it (user POV)

The execution lease guards planned actions during an inspection round. Test this boundary locally without running the scheduled inspection, browser, or exchange executor.

## Driving it with the real-process fixture

Follow **Execution lease acceptance** in the skill. The helper copies the unmodified production lease module and its local dependencies into a fresh isolated directory. It writes synthetic identity, plan, config and run context; the mock exchange merely appends to an in-memory array. It launches one real local holder, gets its real start time via `/bin/ps`, calls the actual lease validator and requires one mock write. It then puts a different start time in the synthetic context and requires rejection with no additional mock write. Finally it restores the real start time, terminates and waits for the holder, verifies `/bin/ps` cannot find that PID, and requires rejection with no additional mock write. Save `lease.log` and `result.json`.

## Gotchas

Node network access is denied and probed using Node 26 permissions; filesystem access is limited to the temporary directory. Native children are not OS-network-sandboxed, so inspect the code and ensure only `/bin/ps` and `/bin/sleep` are invoked. This does not test actual PID reuse, live order writes, browser integration, or production acceptance. Failure or unsupported permissions must stop the test, not trigger an unrestricted fallback.
