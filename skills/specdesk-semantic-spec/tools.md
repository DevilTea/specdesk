# Tools and working in a change set

The tool descriptions give the exact inputs. This file says which tool to use when.

## 1. Tools by group

| Group | Tools |
| --- | --- |
| Identity and scope | `get_identity` |
| Change sets | `list_change_sets`, `get_change_set`, `open_change_set`, `retarget_change_set`, `sync_change_set`, `get_change_set_conflicts`, `accept_target_version`, `list_change_set_backups`, `restore_change_set_backup` |
| Change set lifecycle | `rename_change_set`, `mark_change_set_ready`, `cancel_merge_wait`, `abandon_change_set` |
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

A tool that is not listed for you needs a permission your token lacks, or a module the Workspace has not enabled. A listed write tool can still refuse content outside your token's categories.

No tool approves, merges, resolves or dismisses a review thread, confirms Impact, accepts evidence or records a waiver. People do those in the Workbench. When someone there asked the server to merge once the checks are done (`mergeWait` in `get_change_set`), `cancel_merge_wait` stops it, unless an earlier push is still unresolved (`mergePending`): that one may turn out to have merged. No tool starts one.

## 2. Which version a tool works on

- Tools that read content take `at`: `{ "branch": "main" }` (merged content, as of the service's last fetch) or `{ "changeSetId": … }`. There is no default. Reading a branch needs no change set.
- Tools about a change set take a top-level `changeSetId`: `validate_change_set`, `get_changes`, `get_impact`, `get_impact_confirmations`, the change set tools and every write.
- `get_workspace_settings` takes an optional `branch`; `get_change_set_workspace_settings` takes `changeSetId`.
- Review threads belong to no version: `get_review_thread` takes only `threadId`.
- `expectedRevisions` in a write are the revisions you read. One read on `main` is valid in a change set synced to the same commit that has not changed that resource.
- `get_spec_materials` needs `scope`: the ID of one Feature, Rule, Scenario or Lifecycle.
- It takes `materials` to return only some kinds, such as `["rules", "scenarios"]` for a review. Leave it out for everything.

## 3. Check Impact first

1. Before you change something others use, call `get_impact` with `refs`: it answers who refers to it now.
2. Decide the scope with that list: change them in the same change set, or leave them to be confirmed.
3. After writing, `get_changes` lists what changed and `get_impact` without `refs` who is affected. For a Lifecycle or a decision table it also says whether the behaviour differs. That never makes the list shorter.
4. Affected nodes that you do not change need confirmation by the people who own them: `get_impact_confirmations` shows the state, `open_impact_thread` opens the thread.

Changing only `derivedFrom`, `notes` or the order affects nobody. Anything else does, also a rename or a change of wording. You cannot declare "no effect".

## 4. Topics and review threads

**Topics** hold what is not a requirement yet: sources, sketches, discussion, alternatives.

- Read the topics of the area first. When a requirement comes from one, put its ID in `derivedFrom`.
- A topic is not authority: nothing in it binds an implementer until it is a Rule. An open question about it goes on a review thread, not into its text.
- A topic is lost when its change set is abandoned. When several change sets need it, merge it first in a change set of its own.

**Review threads** hold questions, findings and decisions.

- When the requirement leaves a question open, write what you can, then `open_review_thread` on the node with the question, the options and the one you would pick.
- `list_mention_targets` says whom to ask; `list_inbox` what waits for you.
- Answer with `reply_review_thread`, then `mark_review_thread_ready`. Closing is a person's decision. An open blocking thread blocks the merge (`review.open_blocking_thread`).

## 5. Chapters and order

- Group Features into chapters in product-flow order. `op: "chapters"` writes the whole list: keep each existing `id`, leave it out for a new one, and pass `chapters.revision` from `get_semantic_outline` as `expectedRevision`.
- A Feature's `chapter` and `place`, and a Rule's `parent` and `place`, are given on create and changed with `move`. Never write `rank`.
- To add a chapter and move a Feature into it, put both in one batch and use the chapter's alias.
- Chapters are display only: no Impact.
