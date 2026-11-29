# Project pstack overrides

The project verification skill is tracked under `.agents/skills/verify-backpack-grid`. Other `.agents` content is locally installed tooling and remains ignored. The pstack changes made for this project are preserved here as a patch, not as a partial copy of pstack.

`codex-pinned-effort.patch` was made against `backnotprop/pstack` commit `942df8d2113ac7fb8197b0a648956b9e4165943a`. It updates the installed `poteto-mode`, `setup-pstack`, `arena`, `swarm` and `interrogate` skill instructions. Install the complete pstack at that revision before applying it. In the project root, inspect the patch and run:

```bash
git apply --check tools/pstack/codex-pinned-effort.patch
git apply tools/pstack/codex-pinned-effort.patch
```

If the check fails, stop and inspect installed versions and local edits. Do not force the patch or overwrite an existing installation. pstack upgrades may require a reviewed rebase of this patch. The changes are agent instructions, not a runtime enforcement mechanism.

`pstack-models.example.md` records the selected model/effort pairs without credentials or account data. Codex reads the actual settings from `~/.agents/pstack-models.md`; the example is not loaded automatically. Before using it on another machine, verify that its models and effort levels are available, inspect any existing settings, and copy the example only when appropriate. It must not overwrite another configuration without review. The cross-judge pool has no different-vendor model for an OpenAI parent.

From the project root, check the installed configuration with:

```bash
/Users/nick/.browser-use-env/bin/python3 tools/pstack/check_config.py
```

The command checks local structure and instruction markers. It does not verify model availability, actual runtime parameters, or agent compliance. `--config` and `--skills-dir` permit checking a separately prepared fixture. Use the project-required Python interpreter on this host.

Never commit `.env`, real `config.json`, `state/`, account snapshots, credentials, or verification evidence. Evidence belongs in a separate temporary directory and is not needed to restore these tools.
