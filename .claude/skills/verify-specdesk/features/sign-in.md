# Accounts and sign-in

A platform administrator creates an account and hands over a one-time link. The person sets a password with it and signs in.

## Sub-features

- One-time setup link: shown once, refused after use, secret removed from the address bar
- Signing in, and the refusal of a wrong password
- Empty project list for someone in no project
- Signing out

## How to get to it (user POV)

- Administrator: sidebar, Platform administration, Accounts (`/admin/accounts`), create an account, copy the link.
- New person: open the link (`/setup-password#…`), set the password, sign in at `/login`.
- Sign out: account chip in the top bar. Any page opened signed out redirects to `/login?next=…`.

## Driving it with Playwright

`drive sign-in`. Main hooks: `[data-account-create]`, `[data-account-username]`, `[data-secret-value]`, `[data-setup-new-password]`, `[data-setup-confirm-password]`, `[data-login-identifier]`, `[data-login-password]`, test id `account-chip`.

Proof: `[data-projects-empty]` after signing in, `GET /api/session` names the new account, the used link shows `[data-setup-error]`, and `GET /api/session` is 401 after signing out.

Not driven: the `next` redirect, password reset and deactivation.

## Gotchas

- The submit button stays disabled until both fields are filled.
- Failed sign-ins are rate limited per account and address. Do not loop on a wrong password.
