# Change sets: approve and merge

Content changes only through change sets. Someone marks one ready, members with the right roles approve the version shown, and a merge pushes one squash commit to the target branch.

## Sub-features

- Opening the initialization change set of a repository without a Workspace
- Draft, ready, approval rules met, merged
- Approval by a second member
- Merge to the remote with the approver in the commit trailer

## How to get to it (user POV)

- A project without a Workspace: Overview, initialize. It opens the change set.
- Otherwise: the project's Change sets tab (`/projects/<slug>/change-sets`), then a change set.

## Driving it with Playwright

`drive change-set`, with one browser profile per person. Main hooks: `[data-project-initialize-submit]`, `[data-change-set-ready]`, `[data-change-set-state="…"]`, `[data-approve]`, `[data-approval="<account id>"]`, `[data-change-set-merge]`, `[data-confirm-submit]`, `[data-change-set-merged]`.

Proof: the remote's `main` does not move before the merge. After it, `main` is the commit on screen, its only parent is the previous `main`, it contains `.specdesk/workspace.json`, and its `Specdesk-Approved-By` trailer has the reviewer's account id.

Not driven: conflicts, retargeting, abandoning, merging once checks are done, unknown merge results.

## Gotchas

- Reading mode hides met checklist items and the merged commit. Wait on `[data-change-set-state="approvals-met"]`, and switch with `[data-spec-mode="author"]` to read the commit.
- On an initialization change set, Reading mode keeps saying "Checking what is still missing…" and shows errors for review threads and impact, because the server refuses those reads until a Workspace exists. The merge still works.
- Any write makes earlier approvals void. Approve last.
- Role names are data in Chinese (專案管理, 專案設定), whatever the interface language.
