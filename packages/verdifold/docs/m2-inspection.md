# M2 — structural inspection

Status: accepted on 2026-12-06 (Asia/Taipei); implementation verified.

The synchronous `inspectDefinition(input: unknown)` validates JSON shape, graph topology, lexical resolution, call argument keys, expression/predicate domain compatibility and result shape. It returns one of:

- `structurally-valid`: diagnostics, three static graph projections and unresolved narrowing obligations; not semantic validity.
- `invalid`: structural diagnostics; projections/obligations available if schema shape was recognized. Missing references are diagnosed instead of fabricating graph vertices.
- `incomplete`: inspection resource limit; no validity assertion.

All declared definitions, nodes, bindings and assertions are checked, even when not demanded in execution. Control-flow edges are distinguished by source path. Dependency edges point from consumer to dependency; definition calls resolve lexically at declaration site. Constraints may call pure decisions or local bindings based on local inputs; result references are restricted to assertion expressions and guards, including nested projections. Record equality is not supported by the scalar predicate vocabulary.

Narrowing obligations represent broader numeric/enum domains that cannot be accepted solely from type shape. Disjoint enum values remain same-kind compatibility, not automatic structural errors; downstream verification checks path-sensitive membership. A record narrowing obligation identifies the expression and the field. Both arguments and returned values are checked. At M2 no solver or public validated runtime handle existed; M3 added internal execution and M4 established mandatory verification.

Internal resolution uses an owned frozen JSON snapshot, per-declaration scopes and per-expression resolved call targets/types. Bindings are inferred in dependency order; all three cycle checks are iterative DFS. Shape inspection uses the accepted frozen JSON Schema with an interpreter limited to its used keywords; Ajv is solely a development oracle. Snapshot and shape inspection use bounded depth/work limits; exhaustion is not proof of invalidity. Non-JSON values, getters, sparse arrays and cycles in supplied data are rejected. Arbitrary hostile Proxy trap execution is not a supported safety boundary.

M3 uses the internal resolved structure. M4 discharges input, call, output and integrality/membership obligations. Public execution requires mandatory semantic verification.
