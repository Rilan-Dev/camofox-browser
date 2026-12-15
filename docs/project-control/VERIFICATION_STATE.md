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
