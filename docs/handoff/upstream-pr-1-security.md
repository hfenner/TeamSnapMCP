# Security hardening: authenticate the AWS endpoint, harden OAuth callbacks

I reviewed the source before using this server and found some issues worth fixing, the main one being that the AWS deployment's `/mcp` endpoint accepts requests from anyone who knows the URL. This PR fixes what I found. It doesn't change what any tool does against TeamSnap. The second commit is a lockfile-only dependency update; the third addresses findings from an independent adversarial review of the first.

## AWS deployment

- **`/mcp` now requires a bearer token.** Previously anyone with the API Gateway URL could read the roster and parent contacts, email the team, or log the owner out. Every request must now carry `Authorization: Bearer $MCP_AUTH_TOKEN`; with no token configured the Lambda refuses all MCP requests.
- **`/callback` only completes a sign-in that `teamsnap_auth` started.** `state` is mandatory and must match a pending record, which is consumed atomically (a delete that returns the row) and checked for expiry in code, since DynamoDB removes expired rows lazily. Pending rows use a new key prefix, so links created through the previously open endpoint are never honoured. The callback no longer falls back to the env credentials, no longer logs the query string (which carries the OAuth code), and escapes everything it renders.
- Stored credentials are reloaded per request; a malformed JSON-RPC body returns a parse error instead of throwing.
- Deploy scripts set `MCP_AUTH_TOKEN` and enable DynamoDB TTL, which `deploy.cjs` never did. An exported token wins; otherwise a redeploy keeps the token already on the Lambda; otherwise one is generated, and printed only when output is a terminal. They wait for the code update to finish instead of sleeping, and `deploy.js` now exits non-zero on failure.
- **Removed `aws/deploy.sh` and the committed `aws/lambda/` bundle.** They were a stale, unauthenticated, read-only copy with a hardcoded AWS account id and `AmazonDynamoDBFullAccess`. Happy to restore them if they're still needed for something.

## Bridge clients (`src/wrapper.ts`, `packages/mcp-client`)

- Send the bearer token from `TEAMSNAP_MCP_TOKEN` and require an `https://` endpoint.
- **`tools/call` is no longer retried.** A lost response to a write could send an announcement up to three times. `tools/list` still retries.

## Local server

- **Logout and re-authentication now take effect in the running process.** `teamsnapClient` is a proxy that returned methods unbound, so `reloadCredentials()` ran with the proxy as `this` and its assignment never reached the real client: `teamsnap_logout` reported success while the process kept using the credential, and a new sign-in wasn't picked up until restart. This predates my changes. Methods are now bound to the real client.
- The OAuth callback listener binds to `127.0.0.1` instead of all interfaces, escapes reflected HTML, and ignores requests that don't carry its state instead of shutting down (a stray request could cancel a sign-in in progress).
- `teamsnap-mcp-init` no longer prints env values from an existing config, and keeps the env block when it rewrites the entry.
- `teamsnap_auth` no longer accepts `client_id` / `client_secret` as tool arguments, so the secret can't end up in a chat transcript.
- Ids used as path segments must match `[A-Za-z0-9_-]+`.
- `teamsnap-mcp-init` used `require` inside an ES module (it crashed when a config already existed) and wrote `npx @teamsnap/mcp-server` into the Claude config. It now points at the local build.

## Docs

- Removed the `npx -y teamsnap-mcp` instructions. Neither `teamsnap-mcp` nor `@teamsnap/mcp-server` is registered on npm, so those commands would run whatever a third party publishes under the name. If you plan to publish, registering the names would close that off.
- The Security section now says what the local "encryption" is (the key is derived from the username; the `0600` file mode is the protection) and that `preview` / `confirm` are advisory.

## Breaking changes

- AWS users must redeploy and add `TEAMSNAP_MCP_TOKEN` to the wrapper's environment.
- `teamsnap_auth` ignores `client_id` / `client_secret` arguments.
- `aws/deploy.sh` is gone; use `node scripts/deploy.cjs`. The README has an upgrade section for existing AWS deployments.
- Sign-in links issued before the upgrade stop working.

## Verification

- `npm run build`, the `aws` type-check and esbuild bundle: clean.
- `npm test`: 57 passing (was 27), including new tests for the Lambda's 401/503 paths on `tools/list`, `tools/call` and `DELETE`, a successful AWS sign-in and its replay, pending-row expiry and prefix, logout through the client proxy, the callback listener, HTML escaping, id validation and tool schemas.
- An independent adversarial review (OpenAI Codex) was run against the first version of this branch; the third commit fixes what it found.
- `npm audit --omit=dev` on the root package: 0 advisories (second commit, lockfile only).

**Not tested:** the AWS changes were not deployed to AWS. `packages/mcp-client` was not built separately; its changes mirror `src/wrapper.ts`, which compiles.

## Not addressed

- Whoever completes a sign-in link is the account that gets linked; the link isn't bound to a browser. Documented.
- The OAuth scope is still the full `read write`.
- The local credentials file still uses the username-derived key (documented, not changed).
- Five moderate advisories remain in `aws/` deploy tooling (`glob` / `minimatch` via `archiver`); fixing them needs a breaking upgrade.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
