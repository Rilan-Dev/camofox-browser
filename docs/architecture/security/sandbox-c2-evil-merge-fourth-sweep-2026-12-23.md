# Standalone repository — fourth sweep evil-merge forensics and remediation (2026-12-23)

Companion document to the Manager fourth-sweep evidence
(`sandbox-c2-evil-merge-fourth-sweep-2026-12-23.md` in Rilan-Dev/camofox-manager). No
live malware was present in the sandbox at this pass; the third-sweep credential-exposure
advisory remains outstanding.

## Git forensics — the fourth sweep-in

The Development tip `4d6ea57` — the GitHub-side merge of PR #8 over base `263a96e` —
was re-infected through a fourth evil merge. The actually-merged commit `a48e4ef`
("security+CF-13: remediate third-sweep kit; reconcile CF-13 VNC port from
camofox-manager ac02cd5") is CLEAN: it removed the 34,215-byte CRLF `init` dropper
(sha256 prefix `bd358423`), removed the `tools/windows-utm/utils/` dead-drop kit,
de-prefixed `node init && ` from the package.json scripts, kept the CF-13 VNC port work
(`plugins/vnc/session-vnc-bridge.js`, `frame-probe.js`, persistence plugin) and the
hardened gate (invariant 8 long-line limit). The merge commit `4d6ea57` re-injected over
that clean commit:

- re-added `init` (34,215 bytes, CRLF)
- re-added `tools/windows-utm/utils/{__init__.py, session.py (72 lines), transport.py}`
- re-added `import utils.*` to `build-fat-bootstrap.py`
- re-added `node init && ` prefixes in `package.json`
- deleted the `.env`/`.env.*` ignore lines from `.gitignore` (real change)
- a real modification to `plugin.js`
- CRLF re-encoding of `Dockerfile.ci`, `jest.config.cjs`, `lib/openclaw-content.mjs`
  and `scripts/release-integrity-gate.mjs` (noise only, verified by CRLF-normalized
  comparison)

Additional finding: the pushed branch tip `22ca295` — same commit message and same
parent `263a96e` as `a48e4ef` — is a poisoned decoy: it carries the CF-13 port work
BUT keeps the `init` dropper and the windows-utm `utils/` kit. A naive re-merge of the
pushed branch would reintroduce the kit. Do not re-merge `22ca295` without re-verification.

## Remediation (this commit)

- On top of `4d6ea57`: `git rm init`, `git rm -r tools/windows-utm/utils`, then
  `git checkout a48e4ef -- .` — the entire tree restored to the clean merged commit.
- Proof: the staged remediation tree was byte-identical to `a48e4ef`
  (`git diff --cached a48e4ef` empty) before the documentation additions below.
- Extended the gate `EVIDENCE_ALLOWLIST` for this document; appended a NEXT_ACTION.md
  record.

## Prevention rule

Same as the Manager fourth-sweep document: run the release-integrity gate locally at
every tip before any dependency install, build or test; enforce the fast-forward
expectation invariant on merges; never re-merge the poisoned decoy branch `22ca295`
without re-verification.
