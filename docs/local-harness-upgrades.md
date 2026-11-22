# Preserving local Pi harness behavior

The Pi installation must use **one immutable, locally pinned `pi-subagents` commit**, not a development worktree or an uncustomized upstream release. The tracked port branch is the source of changes; the pinned directory is a deployed snapshot, not a place to edit.

The independent `~/.pi/agent/extensions/pi-harness-integrity.ts` extension checks `~/.pi/agent/pi-harness-lock.json` at session start. It warns in the UI and adds an agent-visible warning if the Pi settings package reference, pinned revision, or critical customized interfaces drift. The check must stay **outside** the `pi-subagents` package: otherwise an upstream replacement would remove the check along with the features it protects.

## Upgrading

1. Create a new isolated Git worktree from the target upstream commit. Reconcile custom mode, review and evidence-qualification workflows, Clef, and engineering policy into the candidate. Do not change the current installation yet.
2. Run `npm ci`, `npm run typecheck`, the focused orchestration/workflow tests, and `node --experimental-strip-types scripts/pi-harness-integrity.ts --candidate .`. The candidate check is a **presence check**, not evidence that the real coordinator/child path works; verify that path as appropriate before promotion.
3. Create a new clean, detached, commit-named directory under `~/.pi/agent/pinned/` and install its dependencies. Re-run the candidate check against that exact directory. Keep the previous pinned directory for rollback.
4. Back up `settings.json` and `pi-harness-lock.json`, then install the candidate and remove the former `pi-subagents` package. Update the lock to the exact settings source string and **full Git SHA**. Run `node --experimental-strip-types ~/.pi/agent/extensions/pi-harness-integrity.ts --installed` and verify `pi --offline --help` advertises `--orchestrate`.
5. On failure, restore both backed-up files. On success, restart Pi. Only then remove the temporary worktree; retain its committed branch and previous pinned installation until a subsequent upgrade is proven.

Do not run an upstream `pi install` or `pi update` for `pi-subagents` independently of this promotion procedure. The independent integrity extension will detect a mismatched installation but does **not** prevent an arbitrary administrator or package manager from changing settings. The underlying source should eventually be published in a maintained fork/branch for recovery beyond this machine.
