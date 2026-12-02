# Kept tests

Tests are governed: a test file stays only with evidence. (a) a real product bug it guarded (fixing commit), (b) it pins a security guard or destructive-operation block, (c) it pins an external contract other software depends on. One-time tests are discarded after use. Add a file here with its evidence or do not commit it.

| File | Class | Evidence |
| --- | --- | --- |
| src/rolodex-candidates.test.ts | a | candidate selection for rolodex-enrich default and --experience-only modes |
| src/rolodex-experience.test.ts | a | error page stored as experience snapshot made profiles skipped forever (2026-12-01 run, 10 of 21) |
| src/linkedin-whatsnew.test.ts | b | read-only guard: parsers must never produce click/accept actions; signed-out stops the pass |
| src/linkedin-pace.test.ts | a | 2026-12-02 LinkedIn signed account out after night runs; cap/lock/pace pin the operator rule |
