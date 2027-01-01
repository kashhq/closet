# SSO

How closet signs people in through an OIDC identity provider (the household's single sign-on),
how to turn it on and operate it, and what to do when it fails. The rules each mechanism holds,
with their code, are the area doc [`src/web/sso/AGENTS.md`](../src/web/sso/AGENTS.md); this page
is the operator's view. A deployment's own hosts, provider and people live in that deployment's
infrastructure repo, never here.

**Federated login, local sessions.** closet sends the person to the provider, checks the ID token
it returns, then starts its own session exactly as a password sign-in does. closet never accepts
the provider's tokens anywhere: `/mcp` keeps its agent tokens and `/api/v1` its device tokens.
SSO is **on exactly when `SSO_ISSUER`, `SSO_CLIENT_ID` and `SSO_CLIENT_SECRET` are set**.

## How a sign-in works

1. The login page offers "Sign in with SSO" first (a plain link) and "Use password instead" as a
   closed `<details>` beneath it. The provider is never named.
2. `GET /auth/sso/start?returnTo=<page>` runs only on `SITE_URL`'s host (a start on the HTTP twin
   moves there first). It discovers the provider (at every sign-in, never at boot, so a provider
   that is down never stops closet booting), makes a state, a nonce and a PKCE verifier, and keeps
   them in the transaction cookie `sso_tx_<state prefix>`: signed, httpOnly, `SameSite=Lax`,
   `Path=/auth/sso/callback`, 10 minutes. It redirects with code + PKCE S256,
   `client_secret_basic` and scope `openid`.
3. The provider signs the person in and returns to `<SITE_URL origin>/auth/sso/callback`.
4. `openid-client` exchanges the code and checks the ID token's signature, `iss`, `aud`, `exp`,
   `iat` and nonce; closet checks `azp` when present. The transaction cookie is cleared whatever
   the outcome.
5. The identity `(issuer, sub)` must be linked to an account. If it is, a fresh session token
   (rotation, marked `sso`) is set and the browser lands on its page. If not, the login page says
   so (`?sso=unknown_identity`). Nobody is created by signing in, and nothing is matched by email.

Signing out ends closet's session only, never the provider's.

## Identities and linking

- An identity is `(issuer, subject)`, unique, and an account holds one per issuer. `subject` is
  the provider's opaque identifier for the person.
- Link with the CLI: `npm run user:sso -- link <email> <subject>` (accounts are addressed by
  email).
- Or a signed-in person opens `/auth/sso/link` (nothing links to it). It asks for the current
  closet password (closet's own step-up rule: a link adds a way in), then a fresh sign-in at the
  provider, and links only an account with no identity at that issuer yet. Changing one is the
  CLI's `unlink` then `link`.
- Unlinking bumps the session version and ends the account's device tokens and pushes, in one
  transaction.

## Step-ups

The link above re-authenticates at the provider with `prompt=login` and `max_age=1`
(`STEP_UP_PARAMS`, `src/web/sso/idp.ts`), and the callback requires the same session and
`auth_time` at or after the start less 5 s (a missing `auth_time` is refused). **Never
`max_age=0`**: Authelia 4.39 treats it as "login required" even straight after its own re-auth,
so the round trip loops (Troubleshooting). Every other credential route keeps asking for the
current password (`src/web/auth/AGENTS.md`). MCP consent at the provider and a credential epoch
are proposed (#1484), not merged.

## Sessions

Every session, SSO or password, ends 30 days after its `iat` and is never extended; tokens from
before the cap are capped by their `iat`. **An expired session is not an ended one**: when only
its life ran out, nothing is cleared. An SSO-opened one is sent to `/auth/sso/start?returnTo=<page>`
(a full navigation), where the provider's own session usually answers without a prompt and the
device lands on its page as the same account, caches and outbox intact. A password-opened one goes
to the login page, which says "Signed out".

## Break-glass

When the provider is down or lost, on the host:

```sh
docker exec closet npm run --silent user:break-glass -- <email>   # make break-glass ACCOUNT=<email> in a checkout
```

It prints `<SITE_URL>/auth/break-glass/closet_bg_<code>`, good once for 10 minutes by the
database's clock, whether SSO is on, off or the provider is down. The GET shows one button (a
link preview never spends it); the POST spends it in one statement and signs in. Only its sha256
is stored; the path is a `secretPath` and the code is never logged. It changes no version or
epoch. Test it before any password login is removed.

## PWA

- The service worker never handles `/auth/sso/*` or `/auth/break-glass*`.
- The login page stays the worker's on purpose (it is `no-store`, and a signed-out login page is
  how the worker learns a session ended).
- Expect one sign-in per installed PWA per iPhone: each has its own cookie jar.

## Logging

The `Sso` logger: `SSO on: issuer …, client …, redirect URI …` or `SSO off` at boot; sign-in,
refusals (the error class and code, never the provider's message), link, unlink and break-glass
minted, used and refused. Each identity is logged as the issuer, an 8-character `sub` prefix and
the client id; never a whole subject or a code.

## Configuration

| Variable | Value |
| --- | --- |
| `SSO_ISSUER` | The provider's issuer, exactly (https) |
| `SSO_CLIENT_ID` | The client id registered at the provider (e.g. `closet`) |
| `SSO_CLIENT_SECRET` | The client secret. Use plain characters (letters and digits): `client_secret_basic` form-urlencodes it, which some providers do not decode |
| `SITE_URL` | Must be https; the redirect URI is `<SITE_URL origin>/auth/sso/callback` |

All three `SSO_` keys or none, with no empty value: `loadConfig` stops the boot naming the key.
A compose file should forward them valueless (`SSO_ISSUER:`) so an unset key stays absent rather
than empty. Off: no `/auth/sso/*` route (a 404), the login page is the password form, and the
30-day cap still applies.

**Register the client** at the provider: a confidential client, the exact redirect URI above
(https only), the authorization code grant with PKCE S256, `client_secret_basic`, scope `openid`,
no consent screen for the household's own app, and an access policy that admits the household.
The container must reach the issuer (check with
`docker exec closet wget -qO- <issuer>/.well-known/openid-configuration`).

## Operator commands

On the host, in the container (`docker exec closet npm run --silent ...`):

| Task | Command |
| --- | --- |
| Link | `user:sso -- link <email> <subject>` |
| Unlink (ends sessions and device tokens) | `user:sso -- unlink <email>` |
| List | `user:sso -- list` |
| Break-glass | `user:break-glass -- <email>` |
| Add an account | `user:add -- <email>` (`docker exec -it`: it asks for a password) |
| Set a password (locked out) | `user:set-password -- <email>` |

The subject is the provider's opaque identifier for the person (Authelia:
`authelia storage user identifiers export`).

**Add a person.** Create the account, then link their subject; an identity linked to no account
is refused and never creates one:

```
docker exec -it closet npm run --silent user:add -- partner@example.com
docker exec closet npm run --silent user:sso -- link partner@example.com <subject>
```

Or set `REGISTRATION=open` while they sign up with a password, then back to `closed`, redeploy,
and link. Signing up through SSO itself (`SSO_SIGNUP`, #1487) is proposed, not merged.

## Troubleshooting

A refusal lands on `/auth/login?sso=<code>`, worded there.

| Code or symptom | Meaning | What to do |
| --- | --- | --- |
| On linking: the provider asks for the password again, then shows "Failed to confirm your identity" and never returns | The step-up sent `max_age=0`, which Authelia 4.39.28 treats as "login required" even right after its own re-auth | `STEP_UP_PARAMS` sends `max_age=1` since #1488; never 0 |
| `unknown_identity` | The subject is linked to no account | `user:sso -- link` |
| `unavailable` | No route to the provider, a timeout or a 5xx (discovery runs at each start) | Reach the issuer from inside the container; DNS; is the provider up |
| `denied` | The provider sent an `error` back: cancelled, or the person is outside the client's policy | The person's groups at the provider |
| `failed` | Anything else: a token check, a wrong secret, an expired transaction (over 10 minutes) | The log line's class and code; `SSO_ISSUER` and `SSO_CLIENT_ID` must match exactly; compare the secret |
| No "Sign in with SSO" | SSO is off (a key unset), or the page is not on `SITE_URL`'s host | Set all three keys; use the https name |
| The boot stops naming an `SSO_` key | One or two of the three set, or one empty | All three or none |
| The token exchange is refused although the secret is right | The secret has characters the provider does not form-decode | Regenerate it alphanumeric |

## Password debt

The password login and registration stay beside SSO (rule 7 debt; [decisions](decisions.md)
2026-12-18). The password login goes in one self-contained, revertible PR, keeping the
password-hash column, after weeks of daily SSO use and a tested break-glass.
