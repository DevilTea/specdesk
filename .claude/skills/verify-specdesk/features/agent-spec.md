# An Agent writes a spec, a person reads it

Agents write spec content over MCP with a project token. People read it in the Workbench, before the merge through the change set's preview.

## Sub-features

- Creating an Agent token, shown once
- MCP writes: `open_change_set`, `write_semantic_nodes`
- Spec preview of an open change set: outline, Rule, decision table

## How to get to it (user POV)

- Token: the project's My tokens tab (`/projects/<slug>/tokens`).
- Agent: MCP endpoint `/projects/<slug>/mcp` with the token as Bearer.
- Reading: Change sets tab, the change set, Preview spec. Merged content is in the Spec tab (`/projects/<slug>/spec`).

## Driving it with Playwright

`drive agent-spec`. The Agent side uses `connectMcp` from `tests/support/acceptance-server.ts`. Main hooks: `[data-token-create]`, `[data-permission="semantic.write"]`, `[data-token-submit]`, `[data-secret-value]`, `[data-change-set-spec-preview]`, `[data-spec-outline-rule="<id>"]`, `[data-spec-node-id="<id>"]`, `[data-spec-reading-full]`, `[data-spec-decision-table]`.

Proof: the reloaded token page no longer contains the secret, both MCP calls succeed with it, and the Rule opened from the outline shows the Agent's statement and both rows of its decision table.

Not driven: reading the merged spec, the traceability matrix, other node kinds.

## Gotchas

- A token can carry only permissions its owner has. The project creator lacks `semantic.write` until they take a role such as PM on the Members page.
- A token without any permission checked is read-only.
- In Reading mode the table is behind Show details (`[data-spec-reading-full]`).
