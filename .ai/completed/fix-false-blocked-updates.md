# Fix false "blocked" results in the outdated-package scan
**Status:** DONE
Started: 2026-12-08

## Steps
- [x] Write failing TypeScript and MSTest tests, record the red run
- [x] Core: expose `Tfms` per CPM version line
- [x] Host: per-target graph and per-row constraint collection
- [x] Host: blocked reason lists only violated constraints
- [x] Host: framework-aware batch preflight
- [x] `npm run quality` passes (except the pre-existing dependency audit, see Notes)
- [x] Review, replay against I-Synergy.Framework (read-only)
- [x] CHANGELOG, session context, commit

## Notes
- Quality gate: 7 of 8 steps pass. "Dependency audit" fails (16 advisories: cross-spawn, glob, minimatch); this change touches no package file, so it is pre-existing. The audit failure is left as a follow-up.
- Red run: 7 TS tests failed before the fix (EF Relational, DI multi-target, unconditional Pkcs, blocked reason, same-framework pin, preflight net10 vs net11, preflight condition rows); MSTest did not compile (CS1061, no `Tfms`). The 3 "still blocked" TS tests passed before the fix, as planned.
- Replay against I-Synergy.Framework (read-only, scratchpad scripts): real target shapes parse (RID and platform keys, aliases, direct sections); no net10 row there gets a parent that would block.
- Review round: fixed cross-framework consumers being dropped, preflight grouping per framework, and `Scope: unconditional` frameworks. Final: 591 TS and 408 C# tests pass.
