# specdesk

The `specdesk` package is the single-package home for the specdesk local-first UI/UX specification, preview, and review workbench.

The package provides a Nuxt SPA and a unified Nitro server. `specdesk dev` starts the platform: projects are created on it, and each project connects its spec repository (G0), which the server clones into its data directory itself; it never serves a local checkout (D25). A project's Workspace is created through its initialization change set (D214).

## Requirements

- Node.js 24.11 or later in the Node 24 line
- pnpm 10.34.4

To run the platform in a container instead, see [deploy/README.md](deploy/README.md) (the `Dockerfile` and a compose example with a TLS reverse proxy).

## Development

```sh
pnpm install
export SPECDESK_SECRET_KEY="$(openssl rand -base64 32)"   # required in every mode; see Platform configuration
pnpm dev
```

For product use, start the platform, create a project and connect its repository:

```sh
specdesk account create alice --admin                       # the first platform administrator (a one-time setup link)
specdesk dev --project spec                                 # the platform; --project names the project of the routes not yet scoped per project
specdesk project create spec --name "Spec" --admin alice    # or in the Workbench
# then connect the repository (G0) in the Workbench or over HTTP: see "Connecting the repository (G0)"
```

**Creating the Workspace (D56, D214).** `specdesk init` was removed: the command now only prints where to go instead and exits with status 2. A repository without a Workspace connects too, and the project is then **uninitialized**: only the tools the initialization change set needs are open (Workspace configuration, change sets, approval and merge). Open a change set on the default branch and initialize the Workspace in it, then enable modules and add Partitions in the same change set if you like:

```sh
POST /api/projects/<slug>/change-sets                       {"title": "Initialize the Workspace"}
POST /api/projects/<slug>/change-sets/<id>/workspace        {"change": {"op": "initialize"}}
POST /api/projects/<slug>/change-sets/<id>/workspace        {"change": {"op": "enable_module", "module": "ui"}}
GET  /api/projects/<slug>/workspace                         # the settings merged on the default branch
```

Writing Workspace configuration needs `config.write`, and the request always lands in a change set. The other changes are `update` (branches, approvals, personal token policy, modules), `replace`, `disable_module`, `add_partition`, `rename_partition` and `remove_partition`. The initial settings use the repository's default branch for the long-lived branches, the change set targets, the default target and the archive branch. Only the core module is enabled, and there is one Partition named `default`. A Workspace keeps at least one Partition. Partition names are unique: the comparison applies NFKC normalization, treats runs of spaces as one and ignores case (D213). Merging the change set makes the project ready; a Workspace that reaches the default branch some other way is seen at the next fetch. A repository that already has a Workspace at the current `schemaVersion` is ready as soon as G0 completes.

**Git is required.** The server runs `git` (and `ssh` for SSH remotes) to connect, clone and fetch each project's repository. specdesk keeps no version history of its own: Git is the history. Discovery and every other command never need Git.

Every command that acts on a Workspace (the access commands) takes an optional `--workspace <dir>`: the Workspace root, or a directory whose `.specdesk/` holds one. Without it, the command uses the `.specdesk/` of the nearest directory, from the current one upward to your home directory, that has a `.specdesk/workspace.json`; outside your home directory it looks only in the current directory. When that is a Workspace from before `schemaVersion` 5, whose `.specdesk/` held only its metadata, its parent directory is the Workspace. The search refuses a `.specdesk/` that is a symbolic link, that another user owns or others can write, or that sits in a directory others can write (such as `/tmp`) and you do not own; pass `--workspace` to select such a Workspace explicitly. Where the platform has no user id (Windows), only these bounds and the symbolic link check apply.

## Platform configuration

The platform is configured with environment variables only (RFC 29 §4, D121). The server and `specdesk dev` read them once at startup and validate all of them before anything else happens. When any variable is missing or invalid, they print one error that lists every problem, and exit with status 2 without selecting a Workspace, locking or listening. Changing a setting needs a restart. A variable set to an empty string counts as unset.

**`SPECDESK_SECRET_KEY` is required in every mode**, local development and tests included (D190). specdesk never generates it, so the key never sits in the data directory next to the SQLite database. Generate one and keep it somewhere safe, apart from the backups of the data directory or database:

```sh
openssl rand -base64 32
# or, without OpenSSL:
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

The key is base64 (standard or URL-safe alphabet, padding optional) that decodes to at least 32 bytes, and it must contain both uppercase and lowercase letters. That last check catches common placeholder-style strings and hex strings that happen to fit the base64 alphabet, such as `your-secret-key-here-change-me-please-123456`; a randomly generated key fails it with a probability of about 4 in 10 billion. It is only a heuristic: a mixed-case passphrase can still pass, so always generate the key with `openssl rand -base64 32` (or the Node.js command above). specdesk derives independent subkeys from it with HKDF-SHA256: one signs sessions, one encrypts the Git credentials stored in the database, one fingerprints Git tokens and one signs change set backups (D210). **If you lose the key, the stored Git credentials cannot be decrypted** and every project's credential must be set again.

Secrets can be passed as files instead, for Docker secrets: set `<NAME>_FILE` to a path, and specdesk reads the file and removes one trailing newline. Setting both `<NAME>` and `<NAME>_FILE` is an error. This works for `SPECDESK_SECRET_KEY`, `SPECDESK_SECRET_KEY_PREVIOUS` and `SPECDESK_DATABASE_URL`. Secret values never appear in configuration errors, and the server's logs redact them where they appear verbatim. The read-only view of the effective settings shows a secret only as set or unset, and a database URL without its password and query string.

Child processes do not inherit the secrets: `specdesk dev` removes them from its own environment before it starts any helper process (such as esbuild) and passes them only to the server it starts, and the packaged server (outside `nuxt dev`) removes them from its own environment after reading them; besides, the server runs `git` with an environment built from scratch (see [Connecting the repository (G0)](#connecting-the-repository-g0)). This does not erase them from the operating system: on Linux, `/proc/<pid>/environ` of the server process still shows the environment it was started with, to the same user and to root, and on macOS the same user can see a process's initial environment with `ps -E`. To keep a secret out of the environment entirely, pass it with `<NAME>_FILE`.

A PostgreSQL password must percent-encode reserved characters such as `@`, `/`, `:`, `?` and `#` (for example `p%40ss` for `p@ss`); a URL with an unencoded `@` in its host, database name or query is refused, because the password would otherwise end up in the host or path.

| Variable | Default | Accepted values |
| --- | --- | --- |
| `SPECDESK_HOME` | `~/.specdesk` | The data directory. A relative path is resolved against the current directory. |
| `SPECDESK_DATABASE_URL` (secret) | `sqlite://$SPECDESK_HOME/specdesk.sqlite` | `sqlite:///<absolute path>`, or `postgres://` / `postgresql://` with a host and a database name. See [Platform database](#platform-database). |
| `SPECDESK_LISTEN_HOST` | `127.0.0.1` | A loopback address (`127.0.0.1`, `::1`, `localhost`) or a wildcard address (`0.0.0.0`, `::`). A wildcard needs `SPECDESK_PUBLIC_URL` or `SPECDESK_ALLOWED_ORIGINS`. |
| `PORT` (or `NITRO_PORT`) | `3000` | An integer from 1 to 65535. |
| `SPECDESK_PUBLIC_URL` | unset | The origin people use to reach specdesk, such as `https://specdesk.corp.example`: `http://` or `https://`, a host and an optional port, no path. It is also an allowed origin. |
| `SPECDESK_ALLOWED_ORIGINS` | unset | More origins in the same form, separated by commas or spaces. |
| `SPECDESK_TRUST_PROXY` | `false` | `true` or `false`. Whether sign-in rate limiting takes the client address from `X-Forwarded-For` (see [Sign-in rate limiting](#sign-in-rate-limiting)). It changes nothing else. |
| `SPECDESK_ALLOW_LOCAL_REMOTES` | `false` | `true` or `false`. Whether a project may connect a repository by a local path or `file://` URL (D26), for trials and tests only; off by default, `specdesk dev` included. Even when on, paths inside `SPECDESK_HOME` are refused, but that check only guards against mistakes: a local remote assumes the host's filesystem is trusted (an outside repository can still reach into the data directory through alternates or symbolic-link refs), so do not turn this on for a team server. |
| `SPECDESK_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug` (`debug` logs the same as `info` for now). Security warnings at startup, such as a plain HTTP origin, are logged at `warn`. |
| `SPECDESK_SECRET_KEY` (secret) | none, required | Base64 that decodes to at least 32 bytes and contains uppercase and lowercase letters. |
| `SPECDESK_SECRET_KEY_PREVIOUS` (secret) | unset | Keys replaced by rotation, separated by commas or newlines, in the same format. |
| `SPECDESK_AUTH_PROVIDERS` | `local` | Sign-in providers, separated by commas. This version supports only `local` (username and password). |
| `SPECDESK_PROJECT_CREATORS` | `admins` | Who may create projects: `admins` (platform administrators) or `everyone` (every account). |
| `SPECDESK_TOKEN_MAX_LIFETIME_DAYS` | `365` | The longest lifetime of a token, in days: 1 to 3650. |
| `SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS` | `allow` | Whether personal tokens may carry the permissions that Agent tokens can never get (D85): `allow` or `deny`. A Workspace setting can also deny them; either one denying wins. |
| `SPECDESK_PASSWORD_MIN_LENGTH` | `12` | The shortest password: 8 to 128 characters. |
| `SPECDESK_SIGN_IN_MAX_ATTEMPTS` | `10` | Failed sign-in attempts allowed per window: 1 to 1000. |
| `SPECDESK_SIGN_IN_WINDOW_SECONDS` | `60` | The sign-in rate limit window, in seconds: 1 to 86400. |

The password length and the sign-in rate limit apply to platform accounts (see [Platform accounts and sign-in](#platform-accounts-and-sign-in)). Who may create projects applies to projects; the token lifetime and the personal-token policy apply to project tokens (see [Tokens](#tokens)), and both are checked on every request, so lowering them takes effect at once.

**Rotating the key.** Generate a new key, move the old one to `SPECDESK_SECRET_KEY_PREVIOUS` and restart:

```sh
SPECDESK_SECRET_KEY=<new key>
SPECDESK_SECRET_KEY_PREVIOUS=<old key>
```

- **Sessions** (platform sign-in) are signed with the current key only, so a rotation signs everyone out. Passwords are not affected: people sign in again.
- **Git credentials** (P0-09, not built yet) encrypted with a listed previous key will stay readable and can be re-encrypted with the current key; remove the old key from the list only after that.

So a rotation signs everyone out without losing the Git credentials.

### Platform database

specdesk keeps its platform data (accounts, projects, tokens and the operation log, as later work items add them) in one database, SQLite or PostgreSQL (D120). Without `SPECDESK_DATABASE_URL` it is the SQLite file `specdesk.sqlite` in the data directory; specdesk creates the directory (mode 0700) and the file (mode 0600) when they do not exist.

The server opens the database once at startup and brings its schema up to date before anything uses it. Each schema migration runs in its own transaction and is recorded in the `schema_migrations` table; a migration that fails is rolled back, leaves the database at the previous version and stops the server (exit status 2). Migrations only go forward: **a database that a newer specdesk has upgraded is refused** (exit status 2, `database.schema_newer`), so to go back to an older version, restore a backup taken before the upgrade. These migrations concern the platform database only; Workspace schema upgrades are separate (D62).

Until the database is open and migrated, `GET /api/health` answers 503 with `{"status":"starting","code":"database.starting"}` and `Retry-After: 1`; after that it answers 200 with `{"status":"ok"}`. Point container and load balancer health checks at it.

A migration step waits at most 30 seconds for a lock held by another PostgreSQL connection (such as a running `pg_dump`); after that the server stops (exit status 2) instead of hanging at startup. On SQLite the busy timeout plays this role.

SQLite runs with these settings, checked at every start:
- `journal_mode=WAL`, so the data directory must be on a local disk (WAL does not work on network file systems);
- `synchronous=FULL`, so a committed transaction survives a power loss;
- `foreign_keys=ON`;
- a busy timeout of 5 seconds: when another process holds the write lock, a write waits up to 5 seconds and then fails;
- transactions start with `BEGIN IMMEDIATE`, so a transaction holds the write lock from its start and does not fail halfway because another process wrote in between.

PostgreSQL connections come from a pool of at most 10 connections (30-second idle timeout, 10-second connection timeout, `application_name=specdesk`). TLS and other connection parameters come from the URL, for example `?sslmode=verify-full`. A connection that drops (a database restart, a terminated backend) is logged and discarded; the query using it fails, and the server keeps running. Errors and logs show the database only as the file path or as the URL without its password and query string.

### One instance per data directory and per database

Clones, worktrees and transaction logs stay on the local disk, so even with PostgreSQL only one specdesk instance may run at a time (D120). The server enforces this at startup with an instance guard in two parts, and refuses to start (exit status 2) with a message naming the instance that holds it:

- **The data directory** (D191). Before it opens the database, the server takes an exclusive operating-system file lock on `$SPECDESK_HOME/instance.lock` and keeps it while it runs. A second server on the same data directory is refused. The operating system drops the lock however the process ends, a crash or `SIGKILL` included, so a crash never leaves a lock behind; `instance.json` next to it only describes the current holder (process, host, start time). Keep the data directory on a local disk whose file system supports file locks.
- **The platform database** (D194). Before it runs the migrations, the server takes a lease in the `instance_lease` table: the lease lasts 60 seconds and the server renews it every 10 seconds. A server with another data directory that points at the same database is refused while the lease is valid, and takes the lease over once it has expired. **After a crash, a new server starts only once the old lease expires**, at most 60 seconds later. A running server that has not renewed its lease for 50 seconds, whether the database fails or stops answering, or that finds the lease taken over, stops at once (exit status 2), before another instance may take the lease. On PostgreSQL the lease uses its own connection with a query timeout and TCP keepalive. When startup fails after the lease was taken (a failed migration, a database a newer specdesk upgraded), the server releases the lease before it exits.

A clean shutdown (`SIGTERM`, `SIGINT`) releases both. When updating, stop the old instance before starting the new one; never overlap them (for example, use Kubernetes' `Recreate` strategy, not a rolling update). The access, account and project commands (`specdesk member`, `access`, `account`, `project`) do not take the guard and run while the server runs (D193). `nuxt dev` takes the guard too. When it reloads, the new worker waits for the old one to release the guard; stopping `nuxt dev` with Ctrl+C ends its workers without a clean shutdown, so the next `nuxt dev` waits for the old lease to expire. In both cases it waits at most 70 seconds, says what it is waiting for, and then refuses like any other server.

Inside the data directory each project has its own subdirectory, `projects/<project id>/`, for its clone (made by G0), its change-set worktrees and its transaction logs.

## Platform accounts and sign-in

People sign in to the Workbench with a **platform account**: an internal id, a username (lowercase letters, digits, `.`, `_` and `-`, up to 32 characters), a display name, an optional email, a platform administrator flag and a deactivated flag. Accounts live in the platform database, never in a Workspace or in Git. Agents do not get accounts; they use their owner's project tokens (see [Tokens](#tokens) and [Connect an agent](#connect-an-agent)).

**The first platform administrator is created with the CLI**, on the host, before or while the server runs:

```sh
specdesk account create alice --admin
```

It prints a **one-time setup link** (valid for 24 hours, `--expires <hours>` from 1 to 720). Send it privately: whoever opens it sets the account's password. The link names `--origin`, otherwise `SPECDESK_PUBLIC_URL`, otherwise the running server's loopback origin recorded in `instance.json`, otherwise `http://127.0.0.1:<PORT>`; the secret sits in the URL fragment, so it never reaches server logs. Platform administrators create the other accounts the same way, or on the Workbench (`POST /api/platform/accounts`), which names the origin it is open on.

The `specdesk account` commands read the same `SPECDESK_*` configuration as the server, `SPECDESK_SECRET_KEY` included, write the platform database directly and work while the server runs (D193). They never touch clones, worktrees or transaction logs. A change takes effect on the server's next request: a deactivated account's next request is refused, and its open live-update streams close within a heartbeat (20 seconds).

The CLI creates and migrates the platform database only when it is new (schema version 0), so the first administrator can be created before the server ever starts. It never upgrades an existing database: one at an older schema version than the CLI is refused with `database.schema_older` (start the matching server first; it upgrades the database when it starts), and one at a newer version with `database.schema_newer`. Read-only commands (`account list`, `account audit`, `member list`, the account lookup of `member add|set --account`) neither create nor migrate the database.

```sh
specdesk account create <username> [--admin] [--name <display name>] [--email <address>] [--origin <url>] [--expires <hours>]
specdesk account setup-link <username>     # a password reset: see below
specdesk account list
specdesk account set <username> [--admin | --no-admin] [--name <display name>] [--email <address> | --no-email]
specdesk account deactivate <username>
specdesk account restore <username>
specdesk account audit [--limit <n>]       # the platform audit log, newest first
```

- **Passwords** are hashed with argon2id (Node.js's built-in `crypto.argon2`: 19 MiB, 2 passes, parallelism 1, a 16-byte salt), stored with their parameters, after Unicode NFKC normalization. The shortest password is `SPECDESK_PASSWORD_MIN_LENGTH` (12 by default). An unknown username, a deactivated account, an account without a password and a wrong password all run the same argon2id work and get the same answer.
- **Forgot the password?** A platform administrator runs `specdesk account setup-link <username>` (or uses the Workbench). The new link replaces the previous one, the current password stops working and every session of the account ends; the platform audit log records who did it, since an administrator can take an account over this way (D187).
- **Deactivating** an account is a flag: its sessions and unused setup link end at once, and it cannot sign in. Restoring it brings no session back; the person signs in again with their password. Accounts are never deleted.
- **Sign-in** takes the username or the email and the password (`POST /api/auth/sign-in`). Only the `local` provider exists in this version (`SPECDESK_AUTH_PROVIDERS=local`); the provider interface has two kinds, username-and-password (local, later LDAP) and redirect (later OIDC), and external identities link to accounts by provider and subject, so adding a provider changes no account.
- **The platform audit log** records account creation, setup link regeneration, password setup, deactivation and restoration, administrator flag changes and profile changes, with who did them (an account, `cli:<OS user>`, or the holder of a setup link). It holds no password, token or hash. Sign-ins are not logged. See [Operation log and platform audit log](#operation-log-and-platform-audit-log).

### Sessions

A successful sign-in sets the `specdesk_session` cookie: `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` on an `https` origin. Its value carries the session id, its expiry and a random secret, signed with the session subkey of `SPECDESK_SECRET_KEY` (current key only). The server keeps each session's state in the platform database (only a hash of the secret), so signing out, deactivating the account, regenerating its setup link or setting a new password ends it at once. A session ends after 14 days without use or 30 days after sign-in. It serves the origin it was created on; a session created on a loopback URL serves every loopback URL.

State-changing requests authenticated with the cookie (`POST`, `PUT`, `PATCH`, `DELETE`) must carry an `Origin` equal to the origin the request's `Host` matched; browsers send it, and a request without it gets `403 request.origin_required`. Scripts authenticate with `Authorization: Bearer <token>` and need no `Origin`. The MCP endpoint (`/projects/<slug>/mcp`) never accepts the cookie.

### Sign-in rate limiting

Failed sign-ins are limited to `SPECDESK_SIGN_IN_MAX_ATTEMPTS` (10) per `SPECDESK_SIGN_IN_WINDOW_SECONDS` (60), counted separately for the client address (an IPv6 address counts by its /64) and for the account: the account the username or email names, so typing the username or the email counts the same, or the typed text when it names no account. Each attempt counts as a failure before the password is checked and is taken back when it succeeds, so requests sent at the same time cannot get past the limit. Because the username and the email share one count, someone who blocks a username can tell from another address whether an email belongs to the same account (it is refused with `429` too); this is accepted, since both counts would otherwise let a guesser double their attempts. Once a count is reached, sign-ins for that address or that account are refused with `429 auth.rate_limited` and `Retry-After` until the oldest failure leaves the window, without checking the password. Invalid setup links are limited the same way per client address, also counted before the link is looked up and taken back unless the link turns out not to exist. The counts live in memory and start over when the server restarts; at most 10,000 names are kept, and the oldest that are not currently blocked go first. At most half of libuv's thread pool (2 of the default 4) runs argon2id at once, so a burst of sign-ins queues instead of starving file and DNS work; when 64 password checks are already waiting, a further sign-in or password setup is refused with `503 auth.busy` and `Retry-After: 1` and does not count as a failure.

The client address is the connection's peer address, unless `SPECDESK_TRUST_PROXY=true`: then it is the rightmost address in `X-Forwarded-For`, which the reverse proxy appends (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). Turn it on only when every connection comes through that proxy (specdesk listens on loopback, or a firewall blocks its port); otherwise a client that connects directly can put any address there. Without it, every client behind one proxy shares one address count; the per-account count still applies.

### Projects, members and roles

A **project** is one spec repository and its Workspace (29 §1). It has an internal id (UUIDv7), a **slug** used in its endpoints (1 to 40 lowercase letters, digits and `-`, starting and ending with a letter or digit, unique, never changed, never shaped like a project id), a name and a state. Projects, their members and their roles live in the platform database, never in Git.

- **Creating a project** (29 §6): only platform administrators by default (`SPECDESK_PROJECT_CREATORS=admins`; `everyone` lets any active account). Every platform role template is copied into the project as a role, and the creator gets the 專案管理 (project administration) and 專案設定 (project settings) roles; the request can give them to other accounts instead, as long as someone active gets 專案管理. A new project is **being set up** until its repository is connected (G0, below).
- **Members**: an account is a member of a project with any number of roles; its permissions are the union of its roles' permission keys. Every member reads the whole project, comments and resolves their own threads (D122); those need no key. A deactivated account's memberships stop working and come back when it is restored.
- **Permission keys** (22 §1.1): `<category>.<write|approve|finalize>` for the categories `topic`, `semantic`, `sketch`, `ui`, `design-system`, `dictionary`, `api`, `test`, `fixture` and `config`, plus `changeset.merge`, `branch.merge`, `branch.create`, `release.tag`, `handoff.deliver` and `project.admin`. A role also carries guidance text for the member's Agents.
- **At least one project administrator**: a change to members or roles that would leave no active member holding `project.admin` is refused (`project.last_admin`). Deactivating that account is allowed; the project is then flagged **unmanaged**, and a platform administrator assigns someone.
- **Platform administrators** see no project content by being one, including the project's own operation log. They list every project with its state and administrators (a project whose deletion stopped halfway is listed as `deleting` and can be deleted again), add themselves or anyone as a project administrator (recorded in the platform audit log), archive, unarchive and delete projects. To anyone else who is not a member, a project answers `404 project.not_found`, as if it did not exist, and the platform administrators' project routes refuse everyone else before looking the project up, so slugs cannot be probed.
- **States** (29 §8): being set up, uninitialized, ready, credentials failed and archived; each opens only its interfaces (D197 settles the cells 29 §8 leaves open). An archived project only reads: writes answer `409 project.archived` and MCP lists only read tools; adding members, giving roles, issuing tokens and changing the repository connection are refused, while reducing access (removing a member, taking roles away, revoking tokens) still works, within the last-project-administrator rule. A write re-checks the project's state and the writer's membership right before it is applied, and archiving commits while no write is running, so no write lands once the archive is committed, even one whose request began earlier. Removing a member or taking a role away is not exclusive in this way: a write that already started may still land, and only writes that start afterwards are refused. **Archive** is by a project administrator or a platform administrator and can be undone. **Delete** is by a platform administrator, only for an archived project, after typing its name: its endpoints disappear, then its data directory and its rows in the platform database are deleted. The spec repository is never touched. Archive, unarchive and every other state change go to the project's operation log; archive, unarchive, the start of a deletion and the deletion also go to the platform audit log.

```sh
specdesk project create <slug> --name <name> --admin <username>[,...] [--settings <username>[,...]]
specdesk project list | specdesk project show <slug>
specdesk project admin add <slug> <username>     # a project administrator, recorded in the platform audit log
specdesk project member add <slug> <username> [--role PM,UX]
specdesk project member set <slug> <username> (--role <names> | --no-roles)
specdesk project member remove <slug> <username>
```

The `specdesk project` commands work like `specdesk account` (same configuration, the platform database, while the server runs). They manage the members and roles of any project: that is the host operator's privilege (29 §5, derived from D193), and every change is recorded with `cli:<OS user>` as the actor. Archiving and deleting happen on the Workbench (`POST /api/projects/<slug>/archive`, `POST /api/platform/projects/<slug>/delete`), since they wait for the server's merges and close the project's runtime first. The project routes are under `/api/projects` and `/api/platform/projects` and take a signed-in session only.

**The routes not yet scoped per project** (`/api/events`, `/api/access/*`, `/api/resources/*`, `/api/locks`, `/api/access-presets`; a later work item scopes them per project too. MCP is already per project, at `/projects/<slug>/mcp`) serve the project that `specdesk dev --project <slug>` names (the packaged server reads it from the internal variable `SPECDESK_DEV_PROJECT`). Without one, or for a project that does not exist, they answer `404 project.not_found`; for a project being set up, `409 project.not_configured`. When it starts, the server opens that project if it is connected, and prints how to assign a project administrator when nobody holds 專案管理, for example `specdesk project admin add <slug> <username>`. A signed-in account that is not a member of it can read its own session and sign out, nothing else. A member reads the Workspace; the roster still adds the keys of the human roster member linked to the account (`specdesk member add|set <nick> --account <username>`) for the routes that still use roster keys, such as the Access presets. Roster administration (the Members page: roster members and roster keys) also needs `project.admin` in the project, and the roster key `members.manage` counts only then. The writes these routes still have (the Access presets, roster administration) are also checked, right before they are applied, against the writer's current project permissions: for example the Access presets need `project.admin`. So for those writes a linked roster key can only narrow what a person may do, never widen it. The roster commands (`specdesk member`, `specdesk access copy`) follow the project's state: an archived project's roster takes no new member or key, while removing members and revoking keys still work. Deleting the project also deletes its clone, its roster and its tokens.

### Operation log and platform audit log

Events that produce no commit are kept in the platform database (22 §4, D72, D128); what produces a commit is recorded in its trailers. There are two levels in one table:

- **The platform audit log** (`GET /api/platform/audit`, `specdesk account audit`): accounts (created, setup link regenerated, password set, deactivated, restored, administrator flag, profile) and projects at the platform level (created, a project administrator assigned by a platform administrator, archived, unarchived, deletion started, deleted). Only active platform administrators read it over HTTP, with the cookie session on a loopback or `https` origin; like every `/api/platform/*` route it refuses a project token with `403 auth.scope_denied`, since a token belongs to one project. It holds no project's operation log and no token names. `specdesk account audit` shows an action taken through a token as `account:<id> via agent-token:<id>` or `via personal-token:<id>` (D129).
- **A project's operation log** (`GET /api/projects/<slug>/audit`): project created, members added, removed and given roles (including a project administrator assigned by a platform administrator, `details.adminAssignment`), members whose account was deactivated or restored, roles created, changed and deleted, tokens created, changed and revoked with their name at the time (`details.name`, and `details.previousName` on a rename; `details.reason` of a revocation: `owner`, `project_admin`, `cli`, `max_lifetime`, `member_removed`, `account_deactivated`), every state change (`details.from`, `details.to`; entering credentials failed carries the failure class in `details.failure`), the repository connection (configured, credential set, verified), a changed default branch seen by the periodic fetch, a clone made again, and the periodic fetch starting to fail (`project.fetch_failing` with the failure class) and recovering (`project.fetch_recovered`), once per change rather than on every retry. Every member reads it, with the session or with a token of that project, also while the project is archived; a token of another project gets `401`; anyone else, platform administrators who are not members included, gets `404`, and so does everyone once the project is being deleted (a token gets the same answer as for a project that does not exist). It is deleted with the project; the deletion itself stays in the platform audit log.

Both answer `{ events, nextCursor }`, newest first. Each event has `id`, `occurredAt`, `scope`, `projectId`, `action`, `target`, `details` and `actor`: `kind` (`account`, `cli`, `anonymous` for the holder of a setup link, or `system`), the account's `accountId`, `username` and `displayName`, and `token` when the account acted through a token: its `id` and `type` (`agent` or `personal`), plus, in a project's log only, its current `name` and its `recordedName` at the time of the event. Query parameters: `limit` (default 100; a number below 1 counts as 1, above 1000 as 1000, and anything that is not a number as the default), `cursor` (the previous page's `nextCursor`), `action` (event names, comma-separated), `actor` (an account id), `token` (a token id), `targetKind` and `targetId`, `since` and `until` (ISO 8601; `since` included, `until` excluded), and `project` (a project id, platform audit log only). Any other invalid parameter answers `400 audit.invalid_query`, an unknown cursor `400 audit.invalid_cursor`.

Not recorded: sign-ins, successful or failed (D195; failures are rate limited), sign-outs, platform settings (environment variables, 29 §4), and each retry of a failing fetch. Details never hold a password, token, private key, hash or Git credential, nor git's output (D205: a failure is recorded as its code and class, such as `repository.write_failed (auth)`); credentials typed into a name (a specdesk token, a private key, `user:password@` in a URL, a value after `Authorization:`, `password=`, `token=` or `access_token=`, a credential-shaped `Bearer` value, GitHub and GitLab token shapes) are masked as `<redacted>`, while ordinary words are kept. Nothing is pruned (D207): a project's log stays until the project is deleted, and the platform audit log stays.

### Connecting the repository (G0)

A project connects one spec repository (23 §2, D25, D117). Until then it is **being set up**: the Workbench shows only its setup and the routes not yet scoped per project answer `409 project.not_configured`. Only a member holding `project.admin` sets it up, never while the project is archived; members read it. The steps, which the Workbench wizard calls in order, take a signed-in session (`/api/projects/<slug>/repository…`):

1. `PUT /api/projects/<slug>/repository` with `remoteUrl` (an `ssh://` or `https://` URL, or a `git@host:org/repo.git` address, `git@[::1]:org/repo.git` too; a local repository's path or `file://` URL only with `SPECDESK_ALLOW_LOCAL_REMOTES=true`, for trials and tests on a trusted machine) and optionally `workspacePath` (the Workspace folder in the repository, `.specdesk` by default, D89), `knownHosts`, `defaultBranchOverride` and `fetchIntervalSeconds` (below). An `https://` URL with a user name or password (put the token and its user name in the credential instead), `http://`, `git://`, `<transport>::` helpers and paths with `.` or `..` segments are refused. Changing the remote URL during setup deletes the stored credential, so a token never goes to another host. A local path is resolved to its Git directory the way git finds one (`<path>/.git`, `<path>`, `<path>.git/.git`, `<path>.git`, and `gitdir:` files), symbolic links resolved, again at each use; a Git directory inside `SPECDESK_HOME` is refused (compared by path and by device and inode of every parent, so the macOS `/System/Volumes/Data` firmlink counts too), and `git` is given the resolved directory with `git-upload-pack --strict`. `/srv/repo` and `/srv/repo.git` naming the same repository are the same binding. This check guards against mistakes, not against a hostile filesystem (see `SPECDESK_ALLOW_LOCAL_REMOTES`). A backslash is refused in any remote URL other than a local path.
2. For an SSH remote, confirm the host key (D201): `POST /api/projects/<slug>/repository/host-keys/scan` connects and answers the host's key fingerprints (`SHA256:…`) without storing anything; compare them with the fingerprints the Git host publishes, then `POST /api/projects/<slug>/repository/host-keys/confirm` with `{ "fingerprints": [...] }`: the server connects again and stores only the keys whose fingerprints match. Pasting known_hosts lines as `knownHosts` in step 1 works too. Nothing is trusted on first use: without confirmed keys an SSH remote is refused before connecting.
3. `PUT /api/projects/<slug>/repository/credential` with one of:
   - `{ "kind": "ssh_generate" }` (recommended): the server generates an ed25519 key pair for the project and answers its **public key**, to register as a deploy key with write access (on GitHub also allowed to bypass the branch rules that protect the target branches, 23 §7.1);
   - `{ "kind": "ssh_import", "privateKey": "…" }`: an existing key without a passphrase; the answer carries a warning, since such a key may reach every repository its account can;
   - `{ "kind": "https_token", "token": "…", "username"?, "expiresAt"? }`: a GitHub fine-grained token or a GitLab project access token, with its expiry date;
   - `{ "kind": "none" }` for a local repository.
   The private key or token is encrypted in the platform database with a subkey of `SPECDESK_SECRET_KEY` (re-encrypted with the current key after a rotation); no response, log or audit entry carries it, only the public key or a fingerprint (for a token, an HMAC with another subkey, so it cannot be used to guess the token offline). If `SPECDESK_SECRET_KEY` is lost, set the credential again.
4. `POST /api/projects/<slug>/repository/verify`: `git ls-remote` checks reading and detects the default branch (the remote's `HEAD`, unless overridden); an **empty repository is refused** with `repository.empty`: create its first commit on the Git host, for example by adding a README (D175); pushing and deleting `refs/specdesk/setup-check` (or, when the host refuses such refs, a branch `specdesk/setup-check-<random>`, never force-pushed) checks writing and decides where change sets are backed up (D87). **Only a passed verification binds the repository** (D136): a repository cannot be bound by two projects that are not deleted, archived ones included; entering a URL does not hold it. Remote URLs are compared normalized (host in lowercase, `ssh.github.com` → `github.com` and `altssh.gitlab.com` → `gitlab.com`, no user, port, scheme or trailing `.git` and `/`, the path in lowercase), so `git@github.com:Org/Repo.git` and `https://github.com/org/repo` are the same repository.
5. `POST /api/projects/<slug>/repository/clone`: the binding is checked again, then the server clones the repository into `projects/<project id>/clone/`. G0 is complete: the project is **ready** when the default branch holds a Workspace, otherwise **uninitialized** (D181). The Workspace is read from Git objects: a manifest at another `schemaVersion`, a symbolic link in its path, or a manifest over 1 MiB is refused (`repository.workspace_unsupported`) and nothing is kept.

`GET /api/projects/<slug>/repository` shows the settings and the last periodic fetch; `specdesk project show <slug>` prints them too. The remote URL and the Workspace path cannot change after the clone: to use another repository, create a new project (D203). Known hosts, the default branch override, the fetch interval and the credential can change; verifying again after the clone never changes where change sets are backed up (the kind chosen at the clone stays). A verification during which the remote, the known hosts, the default branch override or the credential changed does not count.

**Failures carry only their category** (D205): a failed verify, clone or fetch answers `failure` (`auth`, `host_key`, `not_found`, `network`, `rejected`, `local` or `other`; a fetch also `credential`, `workspace` or `configuration`), never git's output. This reduces what the server tells about other hosts and ports; it does not remove it, since the category and the time a request takes still say something. git's output, with secrets redacted, goes only to the server log. The server may connect to any host and port the remote names; restricting them is in the backlog.

**No host credentials** (D171): the server runs `git` with an environment built from scratch (only the absolute entries of `PATH`, an empty `HOME`, no user or system Git configuration, no credential helpers, askpass or `ssh-agent`), allows only the transport the credential is for, answers a token only to the remote's own origin, and runs `ssh -F /dev/null` with only the project's key and its confirmed host keys. HTTP redirects are followed, so a renamed repository keeps working, but a redirect to another host never gets the token. The proxy and CA variables of the server's environment (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, in either case, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `GIT_SSL_CAINFO`, `GIT_SSL_CAPATH`) are passed to `git`: they are deployment settings, not host credentials. Its temporary files (keys included) live in `SPECDESK_HOME/tmp`; the server removes leftovers of a crash, and unfinished clones, when it starts.

**Periodic fetch** (23 §2): the server fetches every connected project that is not archived and whose credentials have not failed, every 5 minutes by default (D204); `fetchIntervalSeconds` sets a project's own interval, from 60 seconds to 24 hours, and `null` restores the default. Up to 4 projects are fetched at a time, so a slow fetch or clone does not hold up the others. It follows a change of the remote's default branch (D166), and checks the remote URL again each time: a local remote the platform no longer allows, or one inside `SPECDESK_HOME`, is not fetched (`configuration`). A fetch refused for authentication, a repository no longer found, a changed host key or a credential that cannot be decrypted marks the project **credentials failed** (29 §8, D202): writes, comments, approvals and merges pause, reading continues and periodic fetches stop. A failure caused by a credential the administrator has since replaced does not count. Network errors are only logged and retried. A project administrator sets a new credential or confirms the host key again and verifies, which clears the state and resumes fetching. When a connected project's clone is missing or has no usable `.git` (a lost or partly restored data directory, 23 §6), the next fetch clones it again; local problems such as a broken clone are not counted as failed credentials. If the new clone's Workspace cannot be opened (`workspace`), the server does not clone again until the default branch moves to another commit or an administrator changes the settings or verifies again. Deleting a project stops its fetches and waits for one in progress.

**Left by earlier versions:** `projects/local-…` directories and rosters of the checkouts `specdesk dev --workspace` used to serve are no longer used. The server lists them at startup and never deletes them; remove them when you no longer need them.

The roster is a transitional remainder: it issues and accepts no credential. Its Agent members, if an older roster has any, authenticate as nothing; agents use project tokens.

#### Change sets

Every change goes into a change set (23 §3, D21): a ref `refs/specdesk/change-sets/<id>` in the project's clone plus a worktree the server manages under `projects/<project id>/worktrees/<id>/`. The API is `/api/projects/<slug>/change-sets…` (session cookie or that project's token): open (`{ title, targetBranch? }`, any `<category>.write`), read, rename, mark ready, abandon (the creator or `changeset.merge`), sync, retarget, the conflicts with both versions and `…/conflicts/accept-target`, and the remote backups with restore. Content is written by the service (MCP tools come later): each write commits the Workspace folder only, raises the write sequence and records the writer per category, derived from the resources actually written. A failed write leaves nothing behind.

- **Sync** (D133, D176): after every fetch, a change set whose target moved is replayed onto the new target. A resource changed on both sides is a conflict; the worktree holds the target's version, the change set's own version stays in `refs/specdesk/conflicts/<id>/<n>/ours`. Rewriting the resource, or accepting the target's version, resolves it.
- **Backups** (D87): shortly after a change, the server pushes a backup commit, with the change set's metadata and unresolved conflicts in `Specdesk-*` trailers, to `refs/specdesk/change-sets/<id>` (or `specdesk/<id>` branches when the host refuses such refs). It never force-pushes: when the backup ref holds something that is not an ancestor of the new backup, the server leaves it alone, stops backing up that change set and shows `backup.divergedAt` and `backup.divergedCommit`; the creator or someone with `changeset.merge` decides to back up the current content over it with `POST …/change-sets/<id>/backup/overwrite`. That overwrites only the commit shown; if the remote changed again, the request fails with `change_set.backup_changed` and the new commit is shown for a fresh decision (D209). A foreign backup is never deleted, not even when the change set is abandoned. Each backup commit ends with a `Specdesk-Signature` trailer, an HMAC over its tree, parents and other trailers with a key derived from `SPECDESK_SECRET_KEY` (D210); the trailers include `Specdesk-Sequence`, the write sequence at backup time, so a re-pushed older backup of the server (a lower or equal sequence than the one recorded) counts as foreign and never rewinds the change set; signatures by keys in `SPECDESK_SECRET_KEY_PREVIOUS` are accepted too. The server remembers the last backup commit it pushed; a newer remote backup counts as the server's own only when its signature verifies (for example after the database and data directory were restored from an older backup), and then the change set is rebuilt from it, with the stale local data, including unresolved conflict refs, kept aside under `refs/specdesk/stale/…`. Descending from the server's backups is not enough: anyone who can push could add a commit on top. A person can still restore a backup whose signature does not verify (for example on a new platform with another key). `…/backup/overwrite` is refused with `change_set.backups_disabled` while backups are off. Listing backups reads at most the newest 100 refs; the rest are listed as `skipped` and can still be restored by ID. `PUT /api/projects/<slug>/repository` with `changeSetBackups: false` turns backups off.
- **A lost data directory** (23 §6): after the re-clone, open change sets are rebuilt from their backups, taking only changes inside the Workspace folder, back to draft with approvals invalidated. While the backups cannot be read, those change sets stay unavailable and the server retries after each fetch. A change set without any backup stays open with its title, creator and target, its content reset to the target's version and marked as lost (D208). A backup older than what the database knows marks the newer writes as lost; a backup the server never pushed is not adopted (it is flagged as diverged and the content is marked lost, for a person to decide). When the clone was broken but worktrees survived, they are moved to `projects/<project id>/salvage/` (never deleted, with their storage journals, which are recovered first) and their Workspace changes, taken against their own base, are replayed into the rebuilt change set. Uncommitted changes among them are only taken when the writer of the interrupted write may still write those categories; otherwise they stay in `salvage/` and the operation log records them (23 §5). A data directory older than the database never moves a change set back: its Git data is set aside and the change set is rebuilt from its backup. Git data of change sets the database does not know is moved aside too, not deleted. Restoring a backup whose creator is not a member of the project makes the person restoring it the creator. Restoring over local Git data of the same ID keeps that data aside instead of overwriting it.
- **Merging** (23 §5, 22 §3): `POST /api/projects/<slug>/change-sets/<id>/merge` with `{}`, from a session or a personal token with `changeset.merge`; Agent tokens are refused (`merge.agent_token`) and MCP has no merge tool. Merges to the same target branch run one at a time. The server fetches, syncs the change set onto the latest target, then checks the phase-0 restrictions and answers every unmet one at once as a diagnostic of `merge.restrictions` (`merge.claimed`, `merge.draft`, `merge.conflicts`, `merge.approvals`, `merge.direction`, `merge.invalid_result`, `merge.outside_workspace`, `merge.empty`, `merge.target_schema`, `merge.target_unreadable`). The whole result is validated, not only what the change set touched: the Workspace settings, and the Access presets file when it exists (a Workspace without one is valid: it is the transitional roster's file, and every member then shows as custom). It then squashes the change set into one commit on top of the target (D86), with `Specdesk-*` trailers naming the writers, the approvals still valid, the person who merged and the change set (D128, D129), authored and committed by the bot identity (`PUT /api/projects/<slug>/repository` with `botIdentity: { name, email }`; `null` restores the default `specdesk <specdesk@specdesk.invalid>`, D217; names Git would reject are refused), and ending with a `Specdesk-Signature` trailer, an HMAC with its own key derived from `SPECDESK_SECRET_KEY` (D216; previous keys verify too). It pushes it only while the target is still the commit it was built on. A non-fast-forward rejection (someone pushed meanwhile) is retried from the fetch, up to 3 attempts (`merge.target_moving`). A ref rejection (`! [remote rejected]`, so authentication succeeded) while the branch did not move is a permission or branch protection refusal: it is not retried, and `merge.push_rejected` carries the setup guidance. A rejection the host reports as temporary (for example a locked ref or an unpacker error) answers `merge.push_failed` and can be retried. These refusals are final only for the first push of a newly built commit. **The service's key or token must be allowed to push to the target branches, including past their branch protection (D24)**: on GitHub add the deploy key (write) to the bypass list of the ruleset; on GitLab allow the deploy key or project access token to push to the protected branch. A push refused for credentials marks the project credentials failed. Refusals are recorded in the operation log (`change_set.merge_refused`). The server records the squash commit and the commit it was built on before it pushes. When a crash, a broken connection or a timeout leaves the result unknown, the merge answers `merge.result_unknown`; writes, title changes, approvals and withdrawals are refused (`change_set.merge_pending`), and merging again (which needs `changeset.merge`) pushes the same commit under the same condition, logging the approvers and merger from its trailers plus who pressed. A refusal of that re-push keeps the record, since the earlier push may still be in progress. If the recorded commit is no longer in the local clone (for example after a re-clone), merging answers `merge.result_unknown` and builds no new commit. A fetch settles it from the remote: the recorded commit on the target (signature or not) marks it merged; the push only lands while the target is the commit it was built on, so a target anywhere else clears the record; a target still at that commit keeps it. The change set can be abandoned while the result is unknown (D219); if the merge turns out to have landed, it becomes merged and the operation log says so. At startup the server fetches every project with open change sets (or an unknown merge) before it decides that anything did not land, and at startup and after every fetch, any change set whose recorded commit or signed merge is on its target is marked merged, even when the database is older than the remote, so a merge is never pushed twice. Shutting down stops new merges and waits for the pushes in progress; a Git command that times out is killed with all its helper processes. A commit that only claims to be a change set's merge through its trailers, without a valid signature, does not close the change set: it is shown as `mergeClaimCommit` and blocks the merge (`merge.claimed`) until a person decides (D218): the creator or someone with `changeset.merge` looks at the commit and, if it is not the change set's merge, dismisses it with `POST …/change-sets/<id>/merge-claim/dismiss` and `{ commit }` (refused with `change_set.merge_claim_changed` when the claim is now another commit), or abandons the change set. A dismissed commit no longer blocks; a new unsigned claim does. After a merge, the clone's checkout follows the target (it follows the remote after every fetch, keeping local changes), the change set's backup and worktree are deleted, and merging the initialization change set makes the project ready. Archiving stops new merges (`merge.stopped`) and waits for the ones in progress (D185).
- **One platform per repository.** The rule that one repository binds one project (D136) holds within a platform. Two specdesk platforms connected to the same repository would push, restore and delete each other's backup refs; the trailers carry no platform identity, so the server cannot tell them apart. Do not connect one repository to two platforms.

#### Tokens

A token belongs to one project and one account (22 §1.2, D123). Members manage their own tokens in a project without the project administrator, while signed in to the Workbench: `GET`/`POST /api/projects/<slug>/tokens`, `PATCH` and `DELETE /api/projects/<slug>/tokens/<id>` (the token pages of the Workbench come later). Creating, changing and listing your own tokens take only the session cookie: a token cannot create, change or list tokens. A non-member gets the same `404 project.not_found` for an existing project as for a missing one, whatever the request carries. The token is shown once, in the response that creates it (`specdesk_tk_<id>_<secret>`); the database stores only its SHA-256, and lists show it masked (`specdesk_tk_<id>_********`). Creation, changes and revocation go to the project's operation log.

- **Two types, fixed at creation.** An **Agent token** (`"type": "agent"`) is for your MCP client and can never hold an approve or finalize key, `changeset.merge`, `branch.merge`, `branch.create`, `release.tag` or `project.admin`. It may represent only some of your roles (`"roleIds"`, D179). A **personal token** (`"type": "personal"`) acts as you and may carry those keys, but only when you select them, and only while neither `SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS=deny` nor the Workspace setting forbids it; turning the policy off takes those keys from existing tokens at once. The Workspace side is read from the project's default branch (D166). It counts as forbidding when the settings cannot be read, are not valid, or a ready project's default branch has lost its Workspace. Before the server has read the settings (just after it starts), it also counts as forbidding, and the server reads them in the background. When the Workspace policy changes, open event streams and edit leases are checked again at once. Turning the policy back on restores those keys on the tokens that selected them: the policy filters the permissions a token selected and never changes the selection (D198).
- **Selected permissions (D198).** Every token stores the permissions selected when it was created (`"permissions"`; without it, the part of your current permissions an Agent token may hold, never the keys above). Gaining a new role, or a permission added later to one of the token's roles, never grows a token. You can change a token's name, permissions and roles later with `PATCH` (`{ "name", "permissions", "roleIds" }`, `null` drops the role limit); anything added must be within your current permissions, and the type never changes.
- **Every request recomputes** the token's permissions: the selected permissions within your current roles (for a role-limited token, the roles you still hold), minus the keys the token type or the policy forbids. Losing a role takes effect at once.
- **Revocation is permanent.** You revoke your own tokens with the session cookie. A project administrator can revoke a member's token, but not create or change it (D200), with the session cookie or with a token of that project carrying `project.admin` (like the rest of the project API); a token without `project.admin` cannot revoke anything, not even itself. The host CLI lists and revokes (`specdesk project token list <slug> [--account <username>]`, `specdesk project token revoke <slug> <id>`) and issues none, since a token's writes count as its owner's. Removing a member or deactivating an account revokes that person's tokens in the same change; re-adding or restoring brings none back. Revoked tokens end their edit leases and open event streams at once on the server that revoked them; a revocation made by the CLI takes effect on the token's next request, and its open streams end at the next heartbeat.
- **Expiry is required** (`"expiresAt"` as an ISO 8601 date such as `2026-12-31`, or a date and time with `Z` or an offset; or `"expiresInDays"`), at most `SPECDESK_TOKEN_MAX_LIFETIME_DAYS` (365 by default). When the maximum is lowered, the server revokes the tokens whose lifetime exceeds it (D199): at startup, and when such a token is next used. Raising the maximum again brings none back. Listing tokens, on the API or with the CLI, never revokes: it shows such a token as `over_lifetime` (the CLI may read another maximum than the server).
- **Archived projects** issue no token and refuse any change that could widen a token: adding permissions, adding roles to a role-limited token, or dropping its role limit. Renaming, removing permissions or roles, limiting an unlimited Agent token to some of your roles, and revoking still work (D197). A token still reads an archived project.
- Before removing a member, a project administrator can list the member's active tokens: `GET /api/projects/<slug>/members/<accountId>/tokens` (session cookie, or a token carrying `project.admin`).
- **A token without a write permission only reads.** Renaming, marking ready and abandoning a change set have no permission key of their own (23 §3): through a token they need at least one `<category>.write` on that token, or `changeset.merge` for renaming and abandoning; a signed-in person needs neither (22 §1.2). This holds over the API and MCP alike.
- **Failed guesses get `429` after a limit.** Every request is verified first, so a valid token always passes. Only failed guesses count (a malformed, unknown or wrong token; a real token that is revoked or expired does not), per client address, with the sign-in limits (`SPECDESK_SIGN_IN_MAX_ATTEMPTS` per `SPECDESK_SIGN_IN_WINDOW_SECONDS`); past the limit, further failed guesses from that address get `429 auth.rate_limited` instead of `401` until the oldest failure leaves the window. This keeps noise down; it is not what protects a token: a token carries 256 random bits, so guessing one is infeasible either way.

Credentials per interface (D186): the Workbench uses the session cookie; `/api/*` takes a bearer token, or the session cookie with `Origin` on state-changing requests; `/projects/<slug>/mcp` takes only a bearer token of that project. `/api/projects/<slug>/*` (members, roles, archive, …) takes that project's bearer token too, judged by the token's current permissions, so a personal token carrying `project.admin` can manage members over the API; creating, changing and listing your own tokens, `/api/projects` and `/api/platform/*` take only the session cookie, and revoking with a token needs `project.admin`. The transitional roster management (`/api/access/members*`), the Access presets and forced lease release take only the session cookie as well: no token, personal or not, gets their keys.

**For the Workbench token pages (P0-18):** when a personal token selects permissions an Agent token can never hold, the Workbench must warn about the risk before creating or changing it (D198, 22 §1.2). The API itself only requires that such permissions be selected explicitly; it shows no warning.

## The Workbench

Sign in with your platform account. The sidebar holds **Overview**, which shows how to connect an agent through MCP, and **Workspace**, one quieter entry at its foot, which holds the **Access presets** page; **Members** (Owners, from the member menu at the top right) manages the roster and the members' platform account links. The sign-in page takes a username or email and a password; `/setup-password` opens a one-time setup link. `⌘K` / `Ctrl+K` searches and jumps, `?` lists the keyboard shortcuts, and Workbench preferences switch the UI language (English, 繁體中文) and theme.

The View, UX Flow, Review, Product Kit, Locale and Asset surfaces, the Preview, formal Evidence, Handoff export and requirement coverage were removed from version control at the start of phase 0 (D188); later phases rebuild them as the RFC in `docs/rfc/` describes.

## Server surfaces

Nitro serves `GET /api/health`, the Workspace manifest read `GET /api/resources/workspace/workspace`, the Access presets at `/api/access-presets`, sign-in and password setup under `/api/auth/*` (`GET providers`, `POST sign-in`, `POST setup-link`, `POST set-password`; no credential needed), platform administration under `/api/platform/*` (`GET`/`POST accounts`, `PATCH accounts/:id`, `POST accounts/:id/setup-link`, `GET audit`; a platform administrator's cookie session on a loopback or `https` origin), the session, edit leases and roster administration under `/api/session`, `/api/locks` and `/api/access/*`, the change-event stream `GET /api/events` (server-sent events), and MCP at `/projects/<slug>/mcp`, one endpoint per project (the old `/mcp` answers `404`). Every committed write, from HTTP or MCP, emits a content-free `resource.changed` / `resource.removed` event (`lock.changed` for edit leases, `access.changed` for the roster), so an open Workbench re-reads what changed without a reload; edits made to Workspace files outside specdesk are not detected.

MCP has the phase 0 tools listed under [Connect an agent](#connect-an-agent): identity, change sets and the Workspace configuration.

When the Workspace is momentarily busy (another specdesk operation holds the persistence lock past its wait budget), `/api/*` answers `503` with `Retry-After` and the retryable code `persistence.busy`; an MCP tool returns the same code as an error result. Nothing was read or written, so the same request can be retried. The Workbench retries reads once on its own.

### Members, roles and tokens

Every `/api/*` and MCP request needs a credential. Each Workspace has its own roster of members on this host, at `$SPECDESK_HOME/workspaces/<sha256(realpath)>/access.json` (`SPECDESK_HOME` defaults to `~/.specdesk`). The roster never lives in the Workspace or in Git, and it stores only hashes of secrets. A member has a nickname, a kind (`human` or `agent`, fixed at creation) and a set of permission keys, such as `views.write` or `members.manage`. The roster stores each member's keys, and a member's label names the built-in preset (Viewer, Reviewer, Editor or Owner) whose keys match, or Custom. Keys for people only, such as `reviews.resolve` and `members.manage`, are never stored on an Agent, and at least one human member always keeps `members.manage`. `specdesk member add` takes `--preset <name>` (Viewer, Reviewer, Editor or Owner), which copies that preset's keys, `--keys <k,…>` or `--all-keys`; `specdesk member set` takes `--preset`, `--grant <k,…>` and `--revoke <k,…>`. An Agent given a preset or `--all-keys` gets the keys without the ones for people only. A key this version does not know is refused.

Deciding a Decision needs the human-only key `decisions.decide`, which only the Owner preset has. Members store their keys in the roster, so an existing Owner does not gain it from this version, and `--preset owner` in an older Workspace uses that Workspace's old Owner preset: grant it with `specdesk member set <nick> --grant decisions.decide --workspace <dir>`.

People sign in with platform accounts and are members of the served project (see [Projects, members and roles](#projects-members-and-roles)). While no human member who holds `members.manage` is linked to an account, `specdesk dev` prints at every start how to create the first platform administrator and link it, for example `specdesk member add <nick> --account <username> --all-keys --workspace <dir>`. It no longer creates a member or a sign-in link by itself, and the invite links and roster sessions of earlier versions no longer sign anyone in.

Manage the roster with the CLI (each command selects the Workspace with `--workspace`, a project's being `$SPECDESK_HOME/projects/<project id>/clone/<Workspace path>`, and works while the server runs), or as the Owner on the Workbench **Members** page (on a loopback URL or an `https` origin, see Network access):

```sh
specdesk member add <nick> --preset Editor  # or --keys workspace.read,reviews.write, or --all-keys; --account <username>
specdesk member set <nick> --grant members.manage   # --preset, --grant, --revoke, --nickname, --account, --no-account
specdesk member list [--keys]              # ACCESS: the preset label or Custom; ACCOUNT: the linked account; KEYS: the key count
specdesk member remove <nick>
specdesk access copy --from <old-dir> --workspace <new-dir> [--replace]
```

specdesk reads one roster format, `version: 2`, whose members hold keys ([Discussion #231](https://github.com/DevilTea/uiux/discussions/231)). A roster at any other version, or one whose Token or session record carries a field from before Discussion #174 (`lan`, `listener`), is refused with `access.store_invalid` and is never rewritten.

`--account` and the ACCOUNT column read the platform database, so those commands need the same `SPECDESK_*` configuration as the server, `SPECDESK_SECRET_KEY` included. `specdesk invite`, `specdesk session` and `specdesk token` were removed; they exit with status 2 and name the command to use instead.

A moved or renamed Workspace, and every git worktree, starts with an empty roster. `specdesk access copy` carries members (with their account links) over once; tokens belong to projects and are not copied. The target must have no roster, and `--replace` discards the target's roster.

Each operation needs permission keys; a refusal is `403 auth.scope_denied` whose `requiredKeys` names the keys the request lacks.

#### Recovering a roster

When specdesk refuses a roster (`access.store_invalid`), the message names the file, `$SPECDESK_HOME/workspaces/<sha256 of the Workspace root's real path>/access.json`, and what is wrong with it. Stop every `specdesk dev` for that Workspace before you touch the file, and keep it mode 0600.

- **A hand-edited roster.** Fix what the message names. Each member's `keys` must be an array of distinct permission key names. An Agent must not hold `reviews.resolve`, `locks.force-release`, `presets.manage` or `members.manage`, so remove them or the member. When no human member linked to a platform account holds `members.manage` after your fix, the next `specdesk dev` prints how to link one. A member's `accountId`, when present, must be a full UUID on a human member, and no account may be linked twice.
- **A roster at another version** (a `version` other than 2): one above 2 was written by a newer specdesk, so use that specdesk. An older roster is not upgraded: move its directory aside and start again; the next `specdesk dev` creates an empty roster and prints how to link a manager.
- **A Token with `lan` or a session with `listener`.** These fields come from before Discussion #174. Delete the named field from the record, or revoke the session by removing its record.

### Connect an agent

Each project has its own MCP endpoint, `/projects/<slug>/mcp` (the slug, not the project ID). It always requires `Authorization: Bearer <token>` with a token of that project, loopback included, and never accepts the session cookie. Sign in to the Workbench as a member of the project and create an Agent token for each agent you run (see [Tokens](#tokens)), for example:

```sh
curl -sS -X POST http://127.0.0.1:3000/api/projects/<slug>/tokens \
  -H 'content-type: application/json' -H 'origin: http://127.0.0.1:3000' -H "cookie: specdesk_session=..." \
  -d '{"name":"Claude Code on my laptop","type":"agent","expiresInDays":90}'
export SPECDESK_MCP_TOKEN=specdesk_tk_...   # in your shell profile or a gitignored .envrc, never in Git
```

Then point the MCP client at the server. For Claude Code, this project-scope `.mcp.json` carries no secret and is safe to commit, because Claude Code expands `${SPECDESK_MCP_TOKEN}` from the environment:

```json
{
  "mcpServers": {
    "specdesk": {
      "type": "http",
      "url": "http://127.0.0.1:3000/projects/<slug>/mcp",
      "headers": {
        "Authorization": "Bearer ${SPECDESK_MCP_TOKEN}"
      }
    }
  }
}
```

The CLI equivalent is `claude mcp add --transport http specdesk http://127.0.0.1:3000/projects/<slug>/mcp --header "Authorization: Bearer $SPECDESK_MCP_TOKEN"`. With `--scope project`, single-quote the header so `${SPECDESK_MCP_TOKEN}` stays literal. MCP clients read their config at startup, so restart the agent session after changing it.

Without a valid token of that project the endpoint answers `401` with `WWW-Authenticate: Bearer realm="specdesk"` and a body that names the fix; an unknown project and another project's token get the same answer. A valid token on a project still being set up gets `409 project.not_configured`. specdesk advertises no OAuth metadata (`/.well-known/*` is a JSON `404`). The endpoint has no sessions (it serves `POST` only, one JSON-RPC message per request, at most 4 MiB): the token, its permissions, the project's state and its enabled modules are checked again on every call, so a revoked token fails on its next call.

The tools: `get_identity` (the token's owner, its roles and their authoring guidance, the permission keys in effect, the project's state and modules); the change set tools `list_change_sets`, `get_change_set`, `get_change_set_conflicts`, `open_change_set`, `rename_change_set`, `mark_change_set_ready`, `abandon_change_set`, `retarget_change_set`, `sync_change_set`, `accept_target_version`, `list_change_set_backups` and `restore_change_set_backup`; and the Workspace configuration tools `get_workspace_settings`, `get_change_set_workspace_settings` and `update_workspace_settings`. Every tool that writes or acts on a change set takes `changeSetId`; there is no default change set (D223). The list shows only what the token may use: no write tool without a write permission, only reading tools while the project is archived or its credentials failed, and no tool of a module that is not enabled. Approval, merge and branch merges are never offered over MCP; people do them in the Workbench, or with a personal token over the API. `get_change_set` and every write also report `overlaps`: other open change sets on the same target branch that change the same resources, a hint that never blocks.

Consider denying `specdesk member`, `access`, `account` and `project` in your agent's permission settings: shell access as the host user is Owner-equivalent, and `specdesk account` can create platform administrators.

### Workspace format

A Workspace records its format in `workspace.json` `schemaVersion`. This specdesk reads only the `schemaVersion` in `package.json` (`specdeskWorkspaceSchemaVersion`), which the initialization change set writes. There is no migration: no command, MCP tool or HTTP route upgrades a Workspace. G0 refuses to connect a repository whose Workspace is at any other `schemaVersion`, and every roster command refuses such a Workspace before touching it (exit status 2, `workspace.schema_unsupported`, naming the version found), and a Workspace whose manifest changes to another version under a running server cannot be changed. To start over, create a new project and initialize its Workspace through the initialization change set ([Discussion #231](https://github.com/DevilTea/uiux/discussions/231)).

### Network access

By default `specdesk dev` listens on loopback only: `127.0.0.1`, with the port taken from the standard Nitro `PORT` / `NITRO_PORT` variables (default `3000`). It accepts only the loopback host names, and it prints its loopback URL at startup. `--host` picks the bind address. It takes a loopback address (`127.0.0.1`, `::1` or `localhost`), or a wildcard address (`0.0.0.0` or `::`) that listens on every interface. A loopback `HOST` or `NITRO_HOST` still works when `--host` is absent; any other value makes `specdesk dev` refuse to start.

The same settings come from the platform configuration: `SPECDESK_LISTEN_HOST` is the bind address, and `SPECDESK_PUBLIC_URL` plus `SPECDESK_ALLOWED_ORIGINS` are the configured origins (see [Platform configuration](#platform-configuration)). They follow the same rules, apply to the packaged server run directly too (as in a container, which listens on `0.0.0.0`), and `--host` / `--origin` override them for one `specdesk dev`. Without `SPECDESK_LISTEN_HOST`, the packaged server run directly still listens on loopback only and refuses a non-loopback `HOST` or `NITRO_HOST`. On a Unix domain socket (`NITRO_UNIX_SOCKET`) specdesk binds no address and serves no configured origin, so the server refuses to start when `NITRO_UNIX_SOCKET` is combined with any of these three variables. The read-only view of the effective settings shows the bind address and origins actually in use, and where each came from: the environment, `--host` / `--origin`, a loopback `HOST` / `NITRO_HOST`, or the Unix socket.

Other machines reach the server only through origins you configure with `--origin`, which may repeat:

```sh
# Behind a reverse proxy on the same host: keep the loopback bind and list the public origin.
specdesk dev --project spec --origin https://specdesk.corp.example

# Directly on a LAN: listen on every interface and list the origin people type.
specdesk dev --project spec --host 0.0.0.0 --origin http://10.0.0.5:3000
```

An origin is `http://` or `https://`, a host and an optional `:<port>`, with no path: specdesk is served on a dedicated hostname, never under a path prefix. `specdesk dev` refuses to start in these cases:
- a wildcard bind without any `--origin`;
- an invalid origin;
- two origins that share a host and port;
- two origins on one host that both use their scheme's default port, such as `http://specdesk.corp` and `https://specdesk.corp`;
- an origin that is one of the loopback addresses it already serves.

At startup the server prints its loopback URL and each configured origin.

Every request, including `/projects/<slug>/mcp`, `/api/*` and Workbench assets, must name the server in its `Host` header. It can name a loopback host on the bound port (`127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`), or the host and port of a configured origin. A `Host` without a port matches the configured origin on that host that uses its scheme's default port. Any other `Host` gets `421`, which protects against DNS rebinding. A loopback `Host` is accepted only from a connection that comes from this machine. Two more checks protect against cross-site requests. State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) and every request to a project MCP endpoint (`/projects/<slug>/mcp`, any method) are refused with `403` when they carry an `Origin` other than the origin their `Host` matched, or a `Sec-Fetch-Site` other than `same-origin` / `none`. State-changing requests that carry a body must send `Content-Type: application/json` (otherwise `415`). Non-browser clients such as curl, scripts and MCP CLIs send no `Origin` and keep working on every accepted origin; they authenticate with `Authorization: Bearer <token>`. The server sends no CORS headers, and it serves pages with `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, so only the Workbench itself can frame them (as it does for `/preview`).

On a configured origin, members sign in and work as they do on loopback, with the same credentials and roles, with these differences:
- **Sessions.** A browser session belongs to the origin it signed in on, so each origin needs its own sign-in.
- **Cookies and links.** The session cookie carries `Secure` on an `https` origin. Setup links the Workbench creates name the origin it is open on.
- **One host, two schemes.** The cookie name is the same on every origin (`specdesk_session`), and a browser keeps one cookie per name and host whatever the scheme or port. After someone signs in on `https://specdesk.corp.example`, the browser holds a `Secure` cookie for that host and ignores the cookie that a sign-in on `http://specdesk.corp.example:8080` sets, so that origin keeps returning to the sign-in page. Give an `http` origin its own host name, or use only the `https` origin for people who use both.
- **Administration.** Managing roster members works only on a loopback URL or an `https` origin; elsewhere it is refused with `403 access.admin_origin_rejected`. Platform administration likewise (`403 platform.admin_origin_rejected`), since its answers carry setup links. The `specdesk member|account|project` commands on the host always work.

`specdesk account create` and `setup-link` without `--origin` name `SPECDESK_PUBLIC_URL`, or else the running server's loopback origin (from `instance.json`), or else the loopback origin on the configured port. Pass `--origin https://specdesk.corp.example` for a link that people on the network can open.

**Plain HTTP on a network.** specdesk itself serves plain HTTP only. It refuses `NITRO_SSL_CERT` / `NITRO_SSL_KEY`, and it never reads `X-Forwarded-Proto`, `X-Forwarded-Host` or other forwarding headers; the only exception is `X-Forwarded-For`, read for sign-in rate limiting when `SPECDESK_TRUST_PROXY=true`. An `https` origin is served by a front end that terminates TLS. On an `http` origin other than loopback, passwords, setup links, session cookies and Tokens cross the network in clear text, and anyone on that network can capture and reuse them. specdesk warns about each such origin at startup and on its sign-in page. Prefer an `https` origin behind a TLS-terminating reverse proxy; use a plain `http` LAN origin only on a network you trust.

**Reverse proxy.** The proxy must forward the client's `Host` unchanged, with its port, and must not buffer the response streams (MCP answers and `/api/events` can be server-sent events). For nginx:

```nginx
server {
    listen 443 ssl;
    server_name specdesk.corp.example;
    # ssl_certificate / ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;   # the client's Host, port included
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;   # read only with SPECDESK_TRUST_PROXY=true
        proxy_set_header Connection "";
        proxy_buffering off;                 # stream server-sent events as they are written
        proxy_cache off;
        proxy_read_timeout 1h;
    }
}
```

With a proxy on the same host, keep the default loopback bind: the proxy is then the only way in. A wildcard bind (`--host 0.0.0.0` or `::`) also serves the plain port to the network, so with only `https` origins `specdesk dev` prints a warning at startup; keep the loopback bind, or block the raw port with a firewall.

A proxy that rewrites `Host` to the loopback address makes its requests look local. State-changing requests then fail the `Origin` check, but reads and roster administration would be treated as local, so always forward `Host`. Failed sign-ins are rate-limited per connecting address unless `SPECDESK_TRUST_PROXY=true` (see [Sign-in rate limiting](#sign-in-rate-limiting)); without it, every client behind one proxy shares one address count.

## Checks

```sh
pnpm check
```

This runs ESLint, Nuxt typechecking, the production build with Vitest, and the two smoke scripts: `smoke:package` packs the npm artifact from source, installs that tarball into an isolated temporary project, starts the platform through `specdesk dev --project <slug>`, connects a project to a local bare repository without a Workspace through G0, creates the Workspace through the initialization change set (pushing its head to the bare repository until merge exists, P0-13) and exercises the live HTTP/MCP path; `smoke:server` runs the packaged server, creates a project through G0 against a local bare repository (including an empty repository and a bound repository refused) and checks authentication, the request gates and network access.

Vitest also drives the Workbench in Playwright Chromium for the browser suites (`tests/*-browser.test.ts`).

The platform database, instance guard and account tests (`tests/platform-database*.test.ts`, `tests/instance-guard*.test.ts`, `tests/platform-accounts*.test.ts`) run against SQLite in `pnpm check`. To run the same migrations and tests against PostgreSQL as well, point `SPECDESK_TEST_DATABASE_URL` at a database the tests may create schemas in (each test creates its own schema and drops it afterwards):

```sh
SPECDESK_TEST_DATABASE_URL=postgres://specdesk:<password>@127.0.0.1:5432/specdesk_test pnpm test:postgres
```

CI runs this against a PostgreSQL service container.

The container image (`Dockerfile`) and the compose example in `deploy/` need Docker, so they are not part of `pnpm check`. CI's `image` job builds the image and runs `node scripts/smoke-image.mjs image <image>` (configuration refusals, G0 to an approved initialization change set inside the container, the instance guard, a Recreate update and Git's ownership check) and `node scripts/smoke-image.mjs compose <image>` (the compose example with Caddy and PostgreSQL). Both need `specdesk.test` to resolve to `127.0.0.1`. Deployment itself is described in [deploy/README.md](deploy/README.md).

**Rule for database tests:** `pnpm test:postgres` runs only the files under its path filters (`tests/platform-database`, `tests/instance-guard`, `tests/platform-accounts`). A test file that can use PostgreSQL (it refers to `TEST_DATABASE_KINDS` or `TEST_DATABASE_URL`, or calls `createTestDatabase` with anything but `'sqlite'`) must be named under that filter, or the filter in `package.json` must be extended; `tests/database-test-coverage.test.ts` fails otherwise. A test that only needs a SQLite platform database, such as one that starts the server routes, may call `createTestDatabase('sqlite')` from anywhere.

Database code and queries follow the cross-dialect conventions at the top of `src/platform/database/connection.ts`: only `text`, `integer`, `bigint`, `double precision` and `bytea` columns; parameters only null, numbers, bigints, strings and binary values (SQLite refuses anything else); `sum()` cast to `bigint` and `avg()` cast to `double precision`.

## Domain contracts

The design authority is the RFC in `docs/rfc/` (decisions in `docs/rfc/decisions.md`), and the work items are in `docs/plan/`; see `AGENTS.md`. The `.spec/` and `.uiux/` this code was copied with (from uiux `1e82b6db`) are reference material only, kept out of version control in `.reference/` (D188).

In code, canonical Workspace resources and their validators live under `src/domain/`, and application revision envelopes are separate from persisted resources.
