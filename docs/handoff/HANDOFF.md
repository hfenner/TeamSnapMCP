# Handoff notes (2026-12-01)

State of the fork `hfenner/TeamSnapMCP` at the end of the chat session that
built the Cloudflare Worker port, so a new session can pick up without the
chat history. `CLAUDE.md` covers architecture and gotchas; this file covers
what is deployed, what is pending and why.

## Branches

| Branch | Tip | Purpose |
| --- | --- | --- |
| `main` | `fff98ff` | Reviewed code with placeholder config. PRs 1-4 and 6 merged. |
| `deploy` | this branch | `main`'s tree plus personal values in `worker/wrangler.jsonc` and these notes. Deploy from here. Never merge into `main` or offer upstream. |
| `upstream-security-fixes` | `eacd261` | Security fixes only, based on `mrelph/TeamSnapMCP` main (`29687b6`). For upstream PR 1. |
| `upstream-cloudflare-worker` | `c2e1756` | Stacked on the above; adds the Worker. For upstream PR 2. Tree is identical to `main`. |

Stale branches, safe to delete: `security-fixes`, `cloudflare-worker`,
`kv-token-encryption`, `deploy-config`, `kv-namespace-ids`,
`restore-placeholders`. PR 5 was closed unmerged.

`deploy` and `main` have different histories with the same code. To carry a
later change from `main` to `deploy`, merge `main` into `deploy` and keep
`deploy`'s `worker/wrangler.jsonc`.

## Pending

1. **Redeploy the Worker from `deploy`.** The live Worker still runs the
   pre-review build, which authorizes by GitHub username
   (`ALLOWED_GITHUB_LOGIN`). The reviewed build authorizes by numeric id
   (`ALLOWED_GITHUB_ID`).

   ```sh
   git checkout deploy && git pull
   cd worker && npm install && npx wrangler deploy
   ```

   Secrets are already set on the Worker and do not need re-seeding. If they
   ever do: `scripts/seed-secrets.sh --op-item "op://homelab/TeamSnap MCP"`.
   After deploying, check that the Claude connector still lists teams; a new
   GitHub sign-in may be required.

2. **Open the two upstream PRs** on `mrelph/TeamSnapMCP`, PR 1 first. The
   title is the first line of each description file in this folder.
   - PR 1: <https://github.com/mrelph/TeamSnapMCP/compare/main...hfenner:TeamSnapMCP:upstream-security-fixes?expand=1>
     with `upstream-pr-1-security.md`
   - PR 2: <https://github.com/mrelph/TeamSnapMCP/compare/main...hfenner:TeamSnapMCP:upstream-cloudflare-worker?expand=1>
     with `upstream-pr-2-cloudflare-worker.md`. It is stacked on PR 1, so its
     diff includes PR 1's commits until PR 1 merges.

3. Optional: a second adversarial review of the fix commits (`eacd261`,
   `c2e1756`) before opening the upstream PRs. Not done.

## Deployment

- Worker: `https://teamsnap-mcp.htfenner.workers.dev` (MCP endpoint `/mcp`),
  added to Claude as a custom connector.
- KV namespaces `OAUTH_KV` and `TEAMSNAP_KV`; ids are in
  `worker/wrangler.jsonc` on this branch.
- Worker secrets: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`,
  `TEAMSNAP_CLIENT_ID`, `TEAMSNAP_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`.
  Source of truth is the 1Password item "TeamSnap MCP" in the `homelab`
  vault. 1Password is optional for the seeder, not required.
- GitHub OAuth app and TeamSnap OAuth application both use callbacks on the
  Worker origin (`/callback/github`, `/callback/teamsnap`).
- Verified working before the review fixes: GitHub sign-in, TeamSnap link,
  `teamsnap_list_teams`.

## Adversarial review (Codex)

Verdict was to hold both branches. Verified findings and where they were
fixed:

| Finding | Fix |
| --- | --- |
| Client proxy returned unbound methods, so logout/reload missed the real client | `src/api/registry.ts` binds; `tests/api/client-proxy.test.ts` |
| Worker allowlist keyed on GitHub username | Numeric `ALLOWED_GITHUB_ID`, checked at sign-in and on every `/mcp` request |
| Worker requests shared one global client | Per-request client in `AsyncLocalStorage` (`worker/src/mcp-handler.ts`); `worker/test/isolation.test.ts` |
| AWS pending sign-ins not expiry-checked; non-atomic consume | `consumePendingAuth` (delete returning old row, explicit expiry, `pending-v2#` prefix) |
| Token refresh race could overwrite newer tokens | Compare-before-save in `worker/src/client.ts` |
| Secrets echoed by CLI and deploy script | Redacted in `src/cli/init.ts`; generated token printed only to a TTY |
| Redeploy rotated the AWS bearer token; deploy exit code | `resolveAuthToken()` keeps the existing token; non-zero exit on failure |
| Seeder could push a partial set and traced values | Validates all values first, disables tracing, reports partial failure |
| Consent page lacked a CSP | `pageHeaders` always sets one |
| Unpadded base64url key rejected; dots in path ids; null JSON body | Padding, `pathId()` allowlist, `-32600` |
| Invocation logs could capture request data | `invocation_logs: false` |

Documented but not fixed (see `worker/README.md`):

- The TeamSnap link completes for whoever opens the link URL.
- KV has no atomic read-and-delete, so pending-state consume on the Worker is
  not atomic.

## Verification at handoff

Root `npm test`: 57 passing. `worker` `npm test`: 38 passing. `aws` type-check
clean. `wrangler deploy --dry-run` bundles.

## Things a new session cannot do for the owner

- Enter or read the client secrets or the encryption key.
- Accept TeamSnap's API agreement or approve connector permissions.
- Open PRs on `mrelph/TeamSnapMCP` unless that session has write access there.
