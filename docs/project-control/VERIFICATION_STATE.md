# Verification State

### V-001 — static recovery
**Observed:** 2026-12-16
**Scope:** 3193eec717a8703a02bbc89dedfd906d8eff087d
**Result:** Static candidate tree 4988496917ea76b749688108f3da28d41e7907b0: 242 tracked files PASS; six synthetic static gate tests PASS. No engine build or runtime test from this standalone candidate. Master history preserved.
**Commands:** node scripts/release-integrity-gate.mjs; node --test tests/release-integrity-gate.test.mjs
**Evidence:** BridgeHead execution cmxp9nzjv00t3py0by5letp6e, exit 0.

### V-002 — build/runtime
NOT_RUN. No production clearance.

## Reconciliation checkpoint — 2026-12-16
2026-12-16: reconciled download lifecycle and pinned browser archive digest fixes from Manager 1d92542 (PRs #181/#185). Standalone package and package-lock blobs exactly match Manager. Kept standalone server and Dockerfile contexts; applied only relevant changes. Candidate be1ab565, exact tree 5d31f85d, release-integrity gate 263 files PASS, node --check server.js PASS, 13/13 tests PASS (6 integrity, 3 archive, 4 download). BridgeHead cmxpabg9x00wnpy0b2ytqmiyv exit 0. Copied manual real download and noVNC test fixtures; not independently run in standalone runtime yet. Remaining workflow/runtime differences, trusted standalone build and host incident #169 still require review. No live account data, production profile or persistent volumes touched.
Next: review remaining per-file differences and release workflow before standalone build.

## Effective environment-ignore recovery checkpoint — 2026-12-16
2026-12-16 — issue #169 effective environment-ignore remediation. Standalone staged source 67d3baf passed 264 tracked files and 10/10 security regressions (BridgeHead cmxpai5lg00yvpy0bt5xat9vs exit 0). Original checker failed 3/4 new tests. Check uses synthetic pathnames and does not inspect private environment file contents. This is a narrow static policy improvement, not secret scanning or credential rotation. Fresh Manager inspection still found two flagged running app blobs; main still has 11 flagged paths (4 main-only/132 Development-only commits before this PR). SELinux enforcing, auditd/firewalld active; no host or volume clearance established. Existing NEXT_ACTION recovery conditions unchanged. No production mutations or workspace provisioning.

## Release-chain and branch recovery checkpoint — 2026-12-16
Standalone PR #4 added five workflow source gates and CI archive checksum verification, and PR #5 reconciled remote master with Development at aa16c87. Previous verified gate: 266 tracked files and 25/25 regression tests passed in the existing directory (cmxpavlfp012mpy0b8gepx9v4). Both remote refs pointed at that exact tree; local master and ten unique commits remain preserved; its stale tracking ref was not force-updated. Manager PR #188 adds all-service release provenance and entrypoint verification, separate from standalone runtime. No standalone trusted build, production promotion, credential migration or external agent dispatch. Independent host/volume and credential disposition under Manager #169 remains the release dependency. Next: independently review build provenance and remaining source differences, and only then perform trusted release acceptance. Do not repeat completed branch recovery.

## Browser build-context checkpoint — 2026-12-16
Added a deny-by-default literal browser Docker context allowlist, 92 reviewed source paths. Both Dockerfiles' COPY inputs are covered; two targeted tests passed. Actual network-disabled scratch Docker fixture exported exactly 92 synthetic files and excluded all extra synthetic files, including nested untracked scripts and private-session/environment/profile fixtures (cmxpbdfb1016apy0bjezsg910, exit 0). No real private file copied into test context, no app image build or deployment. Manager browser context previously had 14987 Git-ignored paths and a tracked gmail-session.json path (metadata only; contents not inspected); no source reference found. Excluded from browser build context, retained history and working file pending owner/security review. This is context hygiene, not host or credential clearance. Current production app still contains known flagged artifacts. NEXT_ACTION remains independent incident containment/recovery and explicit workspace OAuth authorization; do not claim production completion.
