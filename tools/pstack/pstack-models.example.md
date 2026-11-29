# pstack model configuration. One line per role. Delete a line to fall back to the skill default.
# `inherit-parent` or `auto` as a value: the role runs on the parent chat model (omit the subagent `model` and spawn a general-purpose subagent). Alias entries in a panel list still count toward its fan-out.
# defaults: 3
# budget: medium (high)
# codex-effort: pinned
# Codex: model IDs and reasoning effort are separate spawn_agent parameters. Use the pinned efforts below, in list order.
# effort: high
feature, refactoring: gpt-6.1-terra
# effort: high
bug-fix: gpt-6.1-terra
# effort: high
perf-issue: gpt-6.1-terra
# effort: high
hillclimb: gpt-6.1-terra
# effort: high
judgment and prose: gpt-6.2-sol
# effort: medium, medium, high
arena runners: gpt-6.1-terra, gpt-6.2-sol, gpt-6.1-terra
# effort: medium
arena cross-judge pool: gpt-6.2-sol
# effort: medium
swarm workers: gpt-6.1-terra
# effort: medium, medium, high
interrogate reviewers: gpt-6.2-sol, gpt-6.1-terra, gpt-6.2-sol
