# Feature map

Each file says what the feature is, how a user reaches it, how to drive it, and what end state proves it works.

| Feature | Journey | Proof |
| --- | --- | --- |
| [Accounts and sign-in](sign-in.md) | `sign-in` | The new person's server session, and 401 after signing out |
| [Connecting a project to a Git repository](connect-project.md) | `connect-project` | The server's clone has the remote's `main` |
| [Change sets: approve and merge](change-set.md) | `change-set` | The remote's `main` is the merged commit, naming the approver |
| [An Agent writes a spec, a person reads it](agent-spec.md) | `agent-spec` | The Rule written over MCP is on screen with its decision table |

Not mapped yet: review threads, impact confirmation, inbox, branches and backups, assets, topics, traceability matrix, handoff readiness, platform administration beyond creating an account. Their browser tests are in `tests/workbench-*-browser.test.ts`.
