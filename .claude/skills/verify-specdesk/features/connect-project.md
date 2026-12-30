# Connecting a project to a Git repository

A project's content lives in a Git repository that the server clones. Creating a project leads straight into the connection setup (called G0 in the docs).

## Sub-features

- Creating a project with a slug and starting roles
- Remote URL, credential, read and write verification, clone
- A repository without a Workspace: the overview offers to initialize it

## How to get to it (user POV)

Projects (`/`), Create project (`/new-project`), then the Connection page (`/projects/<slug>/setup`) opens by itself. Only platform administrators can create projects by default.

## Driving it with Playwright

`drive connect-project`. Other journeys get here with `connectProject` from `scripts/project-steps.ts`. Main hooks: `[data-project-create]`, `[data-new-project-name]`, `[data-new-project-slug]`, `[data-new-project-submit]`, `[data-g0-remote-url]`, `[data-g0-remote-submit]`, `[data-g0-credential-submit]`, `[data-g0-verify-submit]`, `[data-g0-clone-submit]`.

Proof: the browser lands on `/projects/<slug>` with `[data-project-initialize-submit]`, `<data directory>/projects/<id>/clone` is a Git clone whose `origin/main` equals the remote's `main`, and the project list shows the project with a state.

Not driven: SSH keys, HTTPS tokens, host key confirmation, a project assigned to another account.

## Gotchas

- The remote must have at least one commit.
- Two projects cannot use the same remote. Create a bare repository per journey (`createBareRepository`).
- The project form only offers the administration and settings roles. Add others, such as PM, on the Members page.
