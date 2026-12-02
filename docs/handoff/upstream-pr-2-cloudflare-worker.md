# Add a Cloudflare Workers deployment behind OAuth sign-in

Adds `worker/`: the same 29 tools as a remote MCP server on Cloudflare Workers, protected by OAuth sign-in. It can be added to Claude as a custom connector and used from web, desktop and mobile. It's an additional deployment option; the local server and the Lambda keep working as they do today.

**This builds on the security-hardening PR**, so until that one is merged this PR's diff includes its commits. The commits specific to this PR are the ones from "Decouple the shared tool handlers from Node-only modules" onward.

## How it works

```
MCP client ──OAuth 2.1──▶ Worker ──GitHub sign-in──▶ is it ALLOWED_GITHUB_ID?
                            │
                            └─ /mcp (bearer token issued by this Worker) ──▶ TeamSnap API
```

- `@cloudflare/workers-oauth-provider` is both the authorization server and the gate on `/mcp`. No request reaches a tool without a token this Worker issued.
- Sign-in finishes with GitHub (PKCE, no scopes requested). Only the account whose numeric id is `ALLOWED_GITHUB_ID` gets a grant, and the check is repeated on every `/mcp` request. The id is used, not the username, because a username can be renamed and re-registered by someone else.
- Each request gets its own TeamSnap client through `AsyncLocalStorage`, so overlapping requests never see each other's tokens. (The 60-second `idempotency_key` cache and the imported encryption key are per isolate.)
- Consent is shown before the GitHub redirect and bound to the browser by cookie.
- TeamSnap tokens are stored in Workers KV, encrypted with AES-256-GCM under a `TOKEN_ENCRYPTION_KEY` Worker secret, with the KV key name as additional authenticated data. There is no plaintext fallback.
- The TeamSnap and GitHub client secrets stay Worker secrets and are never written to KV.
- `/callback/teamsnap` accepts only a single-use, ten-minute state issued by the authenticated `teamsnap_auth` tool.
- Configuration fails closed: with a setting missing, an allowlist that isn't exactly one numeric id, or no valid encryption key, every request gets an error.
- Every page is served with a no-script, no-framing policy. The callback URLs carry single-use codes, so the shipped config strips query strings from logged and traced URLs and turns invocation logs off.
- `/mcp` is stateless and answers POST only.

`worker/scripts/seed-secrets.sh` pushes the five secrets with `wrangler secret put`, from hidden prompts or (optionally) from a 1Password item via the `op` CLI. 1Password is a source only; nothing depends on it.

## Changes outside `worker/`

One refactor commit so the shared handlers can be bundled for a runtime with no filesystem:

- `src/api/registry.ts` holds the client proxy, the setter and a `TeamSnapClientLike` interface. Handlers import from it instead of `src/api/client.ts`, which pulled in `node:fs` and built the file-backed client at import time.
- `src/tools/handlers/data.ts` routes every tool except the three auth tools. The Lambda uses it directly and no longer needs a cast to register its client.

No behavior change for the local server or the Lambda; their existing tests are unchanged and pass.

## Design choices worth a look

- **Single-Worker `OAuthProvider`** rather than the split authorization/resource Workers Cloudflare now recommends. Simpler for a one-person server, and documented by the library as fully supported.
- **MCP SDK v1 `Server` + `WebStandardStreamableHTTPServerTransport`**, stateless, instead of Cloudflare's `agents` package. This reuses the existing JSON-schema tool definitions and avoids a large dependency.
- **Single user by configuration.** The config accepts exactly one account id. The registry gained a resolver hook so the Worker can supply a per-request client instead of registering a shared one.
- **Dynamic client registration is on**, because that is how Claude's connector registers. Client ID Metadata Documents are enabled too.

## Verification

- **Deployed and in use:** added to Claude as a custom connector, signed in through GitHub, linked to TeamSnap, and read live team data through the tools. The build in this PR, including both reviews' fixes, is the one deployed.
- Two independent adversarial reviews were run. The first (OpenAI Codex) led to identity by id, per-request isolation, the refresh guard, the consent page policy, logging changes and the seeding script fixes. The second (Claude) found that the refresh guard failed the second of two concurrent refreshes, plus smaller items; the last commits fix those.
- `worker`: `npm run typecheck` clean; `npm test` 46 passing, run inside workerd with GitHub and TeamSnap mocked. The main test goes from client registration through consent, the GitHub callback, token exchange, `tools/list`, linking TeamSnap and a `teamsnap_list_teams` call, and asserts that the raw KV value contains no token, email or secret.
- Negative paths tested: no token, forged token, a different account holding the same username, a changed allowlist under an existing grant, a wrong PKCE verifier, a replayed authorization code, two overlapping requests through the `/mcp` handler, a logout or re-link during a token refresh, a second request refreshing the same token first, a refresh response with no access token, `GET` and `DELETE` on `/mcp`, Deny, an approval posted without the browser cookie, a GitHub callback in another browser, an unknown or replayed TeamSnap state, a hostile client name on the consent page, a wrong encryption key, a tampered or relocated ciphertext, a plaintext record planted in KV.
- These tests were each run with their fix removed, and failed: handler-level isolation, the per-request allowlist check, the refresh guard and its concurrent-refresh handling, access-token validation, the POST-only rule and the consent page policy. The logging settings and the seeding script have no automated tests.
- Root: `npm run build` clean, `npm test` 74 passing; `aws` type-check clean.

**Not tested:** the token-refresh changes have not been exercised against live TeamSnap; after the final deploy I checked the landing page, the OAuth metadata, a 401 on `/mcp` without a token, and live reads through an existing grant and TeamSnap link. I have not read the Worker's logs to confirm query strings are stripped. How TeamSnap treats two refreshes of the same refresh token is not known, so both outcomes are mocked. The write tools have not been exercised against the live TeamSnap API from the Worker. `seed-secrets.sh` was tested with stand-in `op` and `wrangler` commands, and has been run once against a real Cloudflare account.

## Known limits

- The TeamSnap link state is delivered through chat, not a browser cookie, so it can't be browser-bound: whoever completes the link is the account that gets linked.
- Workers KV has no atomic read-and-delete, so link consumption isn't strictly single-use under a race.
- `idempotency_key` dedup is per isolate.
- Concurrent TeamSnap token refreshes aren't coordinated; the second one adopts the first one's stored tokens. The guard against writing over a disconnect or re-link is best effort, because KV has no compare-and-set.
- A grant that no longer passes the id check gets a 403, and the user has to remove and re-add the connector.
- Anonymous requests to `/oauth/register` and `/authorize` write to KV, which counts against the free plan's daily write limit.
- No key rotation that re-encrypts stored tokens; rotating the key means re-linking TeamSnap.

Setup steps are in `worker/README.md`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
