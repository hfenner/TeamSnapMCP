# Add a Cloudflare Workers deployment behind OAuth sign-in

Adds `worker/`: the same 29 tools as a remote MCP server on Cloudflare Workers, protected by OAuth sign-in. It can be added to Claude as a custom connector and used from web, desktop and mobile. It's an additional deployment option; the local server and the Lambda keep working as they do today.

**This builds on the security-hardening PR**, so until that one is merged this PR's diff includes its three commits. The commits specific to this PR are the last five.

## How it works

```
MCP client ──OAuth 2.1──▶ Worker ──GitHub sign-in──▶ is it ALLOWED_GITHUB_ID?
                            │
                            └─ /mcp (bearer token issued by this Worker) ──▶ TeamSnap API
```

- `@cloudflare/workers-oauth-provider` is both the authorization server and the gate on `/mcp`. No request reaches a tool without a token this Worker issued.
- Sign-in finishes with GitHub (PKCE, no scopes requested). Only the account whose numeric id is `ALLOWED_GITHUB_ID` gets a grant, and the check is repeated on every `/mcp` request. The id is used, not the username, because a username can be renamed and re-registered by someone else.
- Each request gets its own TeamSnap client through `AsyncLocalStorage`; nothing is shared between overlapping requests.
- Consent is shown before the GitHub redirect and bound to the browser by cookie.
- TeamSnap tokens are stored in Workers KV, encrypted with AES-256-GCM under a `TOKEN_ENCRYPTION_KEY` Worker secret, with the KV key name as additional authenticated data. There is no plaintext fallback.
- The TeamSnap and GitHub client secrets stay Worker secrets and are never written to KV.
- `/callback/teamsnap` accepts only a single-use, ten-minute state issued by the authenticated `teamsnap_auth` tool.
- Configuration fails closed: with a setting missing, an allowlist that isn't exactly one numeric id, or no valid encryption key, every request gets an error.
- Every page is served with a no-script, no-framing policy, and Cloudflare invocation logs are off by default because they would record the callback URLs.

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

- **Deployed and used end to end once:** added to Claude as a custom connector, signed in through GitHub, linked to TeamSnap, and read live team data through the tools.
- An independent adversarial review (OpenAI Codex) was run against the first version of this branch; the last commit fixes what it found (identity by id, per-request isolation, a refresh race, the consent page policy, logging, and the seeding script).
- `worker`: `npm run typecheck` clean; `npm test` 38 passing, run inside workerd with GitHub and TeamSnap mocked. The main test goes from client registration through consent, the GitHub callback, token exchange, `tools/list`, linking TeamSnap and a `teamsnap_list_teams` call, and asserts that the raw KV value contains no token, email or secret.
- Negative paths tested: no token, forged token, a different account holding the same username, a changed allowlist under an existing grant, a wrong PKCE verifier, a replayed authorization code, interleaved requests, a logout or re-link during a token refresh, Deny, an approval posted without the browser cookie, a GitHub callback in another browser, an unknown or replayed TeamSnap state, a hostile client name on the consent page, a wrong encryption key, a tampered or relocated ciphertext, a plaintext record planted in KV.
- The new property tests were each run with their fix removed, and failed.
- Root: `npm run build` clean, `npm test` 57 passing; `aws` type-check clean.

**Not tested:** the live deployment ran the version before the review fixes; the fixed version has not been redeployed yet. The write tools have not been exercised against the live TeamSnap API from the Worker. `seed-secrets.sh` was tested with stand-in `op` and `wrangler` commands, and has been run once against a real Cloudflare account.

## Known limits

- The TeamSnap link state is delivered through chat, not a browser cookie, so it can't be browser-bound: whoever completes the link is the account that gets linked.
- Workers KV has no atomic read-and-delete, so link consumption isn't strictly single-use under a race.
- `idempotency_key` dedup is per isolate.
- Concurrent TeamSnap token refreshes aren't coordinated.
- No key rotation that re-encrypts stored tokens; rotating the key means re-linking TeamSnap.

Setup steps are in `worker/README.md`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
