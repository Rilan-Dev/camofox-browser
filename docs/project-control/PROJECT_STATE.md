# Project State

**Project:** CamoFox standalone browser engine
**Repository:** Rilan-Dev/camofox-browser
**Branch:** Development
**Phase:** ENGINE-R1 — source recovery
**Lifecycle:** BLOCKED for release; known-path static recovery VERIFIED
**Observed:** 2026-12-16

Standalone Development 3193eec717a8703a02bbc89dedfd906d8eff087d; Manager integration repository Rilan-Dev/camofox-manager at 2a58e590. Production stack uses /docker/camofox-manager, not standalone checkout. Master remains unchanged and contains known flagged paths.

Static candidate tree 4988496917ea76b749688108f3da28d41e7907b0: 242 tracked files PASS; six synthetic static gate tests PASS. No engine build or runtime test from this standalone candidate. Master history preserved.

Next: [NEXT_ACTION.md](NEXT_ACTION.md).

## Reconciliation checkpoint — 2026-12-16
2026-12-16: reconciled download lifecycle and pinned browser archive digest fixes from Manager 1d92542 (PRs #181/#185). Standalone package and package-lock blobs exactly match Manager. Kept standalone server and Dockerfile contexts; applied only relevant changes. Candidate be1ab565, exact tree 5d31f85d, release-integrity gate 263 files PASS, node --check server.js PASS, 13/13 tests PASS (6 integrity, 3 archive, 4 download). BridgeHead cmxpabg9x00wnpy0b2ytqmiyv exit 0. Copied manual real download and noVNC test fixtures; not independently run in standalone runtime yet. Remaining workflow/runtime differences, trusted standalone build and host incident #169 still require review. No live account data, production profile or persistent volumes touched.
Next: review remaining per-file differences and release workflow before standalone build.

## Effective environment-ignore recovery checkpoint — 2026-12-16
2026-12-16 — issue #169 effective environment-ignore remediation. Standalone staged source 67d3baf passed 264 tracked files and 10/10 security regressions (BridgeHead cmxpai5lg00yvpy0bt5xat9vs exit 0). Original checker failed 3/4 new tests. Check uses synthetic pathnames and does not inspect private environment file contents. This is a narrow static policy improvement, not secret scanning or credential rotation. Fresh Manager inspection still found two flagged running app blobs; main still has 11 flagged paths (4 main-only/132 Development-only commits before this PR). SELinux enforcing, auditd/firewalld active; no host or volume clearance established. Existing NEXT_ACTION recovery conditions unchanged. No production mutations or workspace provisioning.
