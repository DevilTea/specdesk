---
name: specdesk-semantic-spec
description: Use when authoring or reviewing specdesk semantic specs (Stories, Features, Rules, Scenarios, nouns, Lifecycles) through the specdesk MCP tools: turning requirements into Rules and anchors, choosing between a Rule, a decision table and a Lifecycle, writing Lifecycles, counters and structured content (typed nouns, units, formulas, Predicates, properties, decision tables, examples tables), checking Impact, and using topics and review threads.
---

# specdesk semantic spec

specdesk stores product requirements as semantic nodes. Structured content on a Rule or Scenario (formulas, Predicates, properties, decision tables, invariant anchors with a Predicate, examples tables) is machine-checked and is the authority; a Rule's statement is a summary of it (D261). These documents tell you how to write that content so the checks mean something, and how to review it.

## Which document to read

| Task | Read |
| --- | --- |
| Writing or changing nodes with `write_semantic_nodes` | [authoring.md](authoring.md) |
| Reviewing a change set, a handoff or someone else's spec | [review.md](review.md), after skimming authoring.md |

In authoring.md, sections 10 to 18 are the method (sentence patterns and anchors, the questions every requirement must answer, choosing a representation and when not to use a Lifecycle, where definitions go, Lifecycles, counts and time, temporary aliases, Impact, topics and review threads); sections 1 to 9 are structured content.

## The usual order of work

1. `get_identity`: what this token may write. Tools you cannot use are not listed, and neither are the tools of a module the Workspace has not enabled, so a tool you do not see is one you cannot use. A listed write tool can still refuse content outside the categories this token may write.
2. Read before writing: `get_semantic_outline`, `search_semantic_nodes`, `find_semantic_names`, the topics behind the area. Reading needs no change set: `at: { branch: "main" }` reads the merged spec (as of the service's last fetch), `at: { changeSetId }` reads a change set.
3. Every write names a change set: `open_change_set` or pick one from `list_change_sets`. There is no default change set.
4. Before changing something others use, `get_impact` with `refs`.
5. Write one coherent unit per `write_semantic_nodes` batch. Place each new Feature in a chapter and list its key Scenarios (authoring.md section 10). The response answers before proofs and samples are done: `checks` counts the claims the batch affects, in other Rules too, and while `checks.complete` is false `validation` is missing whatever they would find.
6. `validate_change_set` with `wait: true` until `checks.complete` is true, `get_changes`, `get_impact`; raise what you could not settle on review threads.
7. `mark_change_set_ready`. Approving and merging are done by people, not through these tools.

## Tools by group

The groups follow the specdesk tool catalogue (RFC 24 §1). The tool descriptions give the exact input shapes; these documents give the method. Where they differ, the tool description is the current contract: report the difference.

| Group | Tools |
| --- | --- |
| Identity and scope | `get_identity` |
| Change sets | `list_change_sets`, `get_change_set`, `open_change_set`, `retarget_change_set`, `sync_change_set`, `get_change_set_conflicts`, `accept_target_version`, `list_change_set_backups`, `restore_change_set_backup` |
| Change set lifecycle | `rename_change_set`, `mark_change_set_ready`, `abandon_change_set` |
| Semantic nodes: read | `get_semantic_outline`, `get_semantic_node`, `search_semantic_nodes`, `find_semantic_names` |
| Evidence coverage | `get_coverage` |
| Semantic nodes: write | `write_semantic_nodes` |
| Structured content: compute without writing | `evaluate_expressions` |
| Derived Scenarios | `get_derived_scenarios`, `replay_event_path` |
| Validate, diff and Impact | `validate_change_set`, `get_changes`, `get_impact` |
| Example data | `list_fixtures`, `get_fixture`, `create_fixture`, `update_fixture`, `delete_fixture`, `restore_fixture` |
| Topics | `list_topics`, `get_topic`, `create_topic`, `update_topic`, `delete_topic`, `restore_topic` |
| Review | `list_review_threads`, `get_review_thread`, `open_review_thread`, `reply_review_thread`, `mark_review_thread_ready`, `reopen_review_thread` |
| Impact confirmation and notifications | `get_impact_confirmations`, `open_impact_thread`, `list_mention_targets`, `list_inbox` |
| Workspace configuration | `get_workspace_settings`, `get_change_set_workspace_settings`, `update_workspace_settings` |
| Assets | `list_assets`, `get_asset`, `upload_asset`, `replace_asset`, `rename_asset`, `delete_asset`, `restore_asset` |
| Spec materials (version-pinned, for implementing, testing, reviewing or writing the spec) | `get_spec_materials` |

**Which version a tool works on.** Tools that read content name it with `at`: `{ branch }` (a long-lived branch such as main, as of the service's last fetch) or `{ changeSetId }`, with no default. These are the semantic node reads, `evaluate_expressions`, the derived Scenarios tools, `list_fixtures`, `get_fixture`, `list_topics`, `get_topic`, `list_assets`, `get_asset`, `get_coverage` and `get_spec_materials`. A revision read on main is the one a change set synced to the same commit holds when the change set has not changed that resource, so you can pass it as `expectedRevisions` there. Tools about a change set take a top-level `changeSetId`: the change set tools, `validate_change_set`, `get_changes`, `get_impact`, `get_impact_confirmations` and every write. A top-level `changeSetId` on a read tool is still accepted as `at: { changeSetId }` for now; write `at`, and never both. A branch that is not long-lived, or one the service has not fetched yet, is refused with `semantic.source_not_found` (`handoff.source_not_found` from `get_spec_materials`). A change set that does not exist or is closed is refused with `change_set.not_found` or `change_set.closed` by the content read tools, with `semantic.source_not_found` by `get_coverage`, and with `handoff.source_not_found` by `get_spec_materials`. The Workspace settings take neither `at` form: `get_workspace_settings` takes an optional top-level `branch` (the project's default branch when left out), and `get_change_set_workspace_settings` takes `changeSetId`. `get_spec_materials` takes an optional `materials` list (`rules`, `scenarios`, `lifecycles`, `definitions`, `decisions`, `fixtures`, `readiness`) to return only the kinds the work needs, for example `["rules", "scenarios"]` to review a Feature or `["definitions", "decisions"]` before editing a Rule; leave it out for everything. A field derived from a kind you did not pick (a Rule's `coverage` and `evidence` come from Scenarios, a Lifecycle's anchors from Rules) is still returned, but only goes stale when its source changes if you picked the source kind. Review threads and Decisions never make it stale, even with `decisions` picked. Review threads belong to no version (RFC 27 §1): `get_review_thread` takes only `threadId` and refuses `at` or `changeSetId`, and `changeSetId` on `list_review_threads` is a filter.

Not available as tools: approving, merging, resolving or dismissing a review thread, accepting a thread marked ready, confirming Impact, recording a waiver. People do these in the Workbench.
