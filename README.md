# ticktick-mcp

A thin [TickTick](https://ticktick.com) wrapper around Cloudflare's official remote-MCP template, so you can connect TickTick to **Claude web** ([claude.ai](https://claude.ai)) as a custom connector.

Almost all of the hard parts — OAuth 2.1 server, dynamic client registration, the Streamable-HTTP MCP transport, the Durable Object session, the CSRF-protected approval dialog — come from libraries and a template that Cloudflare and Anthropic already wrote. See [Credits](#credits) below.

What this repo actually contributes:

- TickTick OAuth 2.0 client (HTTP-Basic auth, `tasks:read tasks:write` scope) — `src/ticktick-handler.ts`
- A typed TickTick Open API client — `src/clients/ticktick.ts`
- 13 MCP tools for project + task CRUD (including bulk ops) — `src/index.ts`
- Merge-safe `update_*` semantics so partial patches don't clobber omitted fields
- Single-account owner lock via SHA-256 of the access token (~15 lines)
- The wrangler config to glue it together

That's it. If you remove those, you're left with the Cloudflare template.

## Tools

| Tool | What it does |
|---|---|
| `list_projects` | List all projects (lists), including Inbox |
| `get_project` | Get a project + its tasks + kanban columns |
| `create_project` | Create a new list (optionally inside a folder via `groupId`) |
| `update_project` | Rename / recolor / change view mode / move between folders |
| `delete_project` | Delete a list (irreversible) |
| `get_task` | Get a single task |
| `create_task` | Create a task (defaults to Inbox if no `projectId`) |
| `update_task` | Patch fields on a task — merge-safe |
| `complete_task` | Mark a task complete |
| `delete_task` | Delete a task |
| `bulk_create_tasks` | Create many tasks in one round-trip (parallel fan-out, per-item failures) |
| `bulk_update_tasks` | Apply many merge-safe patches in one round-trip |
| `bulk_delete_tasks` | Delete many tasks in one round-trip |

**Merge-safe updates.** TickTick's `POST /task/{id}` and `POST /project/{id}` are *replace*-semantics, not patch-semantics — anything you omit from the body gets reset to the API default. To paper over that, `update_task`, `update_project`, and `bulk_update_tasks` GET the current record first, shallow-merge your patch on top, then POST the full object. To explicitly clear a list field (`tags`, `items`, `reminders`), pass `[]`; to leave it alone, omit it.

**Folders / groups.** Projects can be nested in folders via the `groupId` field. The TickTick v1 API doesn't expose a folder-CRUD endpoint, so folders themselves must be created in the TickTick app — call `list_projects` to discover existing `groupId` values, then pass one to `create_project` or `update_project` to nest.

The TickTick Open API only exposes active tasks — there's no documented endpoint for searching completed tasks, habits, focus sessions, smart lists, or other v2-only features. v2 requires session-cookie auth, which we deliberately don't bolt on. If you need habits/filters, run a separate v2-based MCP server locally and let Claude use both.

## Deploy your own

### 1. Prerequisites
- A Cloudflare account (free tier is enough).
- A TickTick account.
- `npm` and `wrangler` CLI: `npm install`.
- A domain on Cloudflare *(optional — you can use a `*.workers.dev` URL instead; see below)*.

### 2. Register a TickTick app
Go to <https://developer.ticktick.com/manage> → **+ App Name**. Fill in:
- **Service URL**: whatever you want (cosmetic)
- **OAuth Redirect URL**: `https://<your-worker-url>/callback`
  - For a custom domain: `https://ticktick.example.com/callback`
  - For workers.dev: `https://ticktick-mcp.<your-subdomain>.workers.dev/callback`

Copy the **Client ID** and **Client Secret**.

### 3. Edit `wrangler.jsonc`
- Change `name` to whatever you want the Worker to be called.
- Either update the `routes` block to your custom domain, or **delete it** and rely on the default `*.workers.dev` URL.
- Leave `vars.OWNER_ACCESS_TOKEN_HASH` as `""` for the first deploy — the bootstrap below will seed it.

### 4. Create a KV namespace and wire it up
```sh
npx wrangler kv namespace create OAUTH_KV
# Copy the printed id into wrangler.jsonc → kv_namespaces[0].id
```

### 5. Set secrets
```sh
npx wrangler secret put TICKTICK_CLIENT_ID
npx wrangler secret put TICKTICK_CLIENT_SECRET
npx wrangler secret put COOKIE_ENCRYPTION_KEY   # paste output of: openssl rand -hex 32
```

### 6. Deploy
```sh
npx wrangler deploy
```

### 7. Bootstrap the owner lock (first run only)
1. In [Claude → Settings → Connectors](https://claude.ai/settings/connectors), click **Add custom connector** and paste `https://<your-worker-url>/mcp`.
2. Complete the TickTick OAuth flow that pops up.
3. In another terminal: `npx wrangler tail`. Watch for:
   ```
   [BOOTSTRAP] owner_access_token_hash = <64-char hex>
   ```
4. Paste that hex into `wrangler.jsonc` → `vars.OWNER_ACCESS_TOKEN_HASH` and `npx wrangler deploy` once more.
5. From now on, anyone who completes the OAuth flow with a *different* TickTick account gets a 403.

The hash is a one-way fingerprint, not a credential — it's safe to commit.

## Local development

```sh
cp .dev.vars.example .dev.vars
# Edit .dev.vars to fill in real client_id, client_secret, cookie key.
npx wrangler dev
npx @modelcontextprotocol/inspector http://localhost:8787/mcp
```

`.dev.vars` is gitignored.

## Architecture

```
Claude web  ──OAuth 2.1──▶  Cloudflare Worker  ──OAuth 2.0──▶  TickTick
                            │
                            ├─ /authorize, /token, /register, /callback
                            ├─ /.well-known/oauth-{authorization-server,protected-resource}
                            └─ /mcp  (Streamable HTTP, McpAgent Durable Object)
```

The TickTick access token is encrypted into the bearer token that Claude stores, re-injected as `this.props.accessToken` on every MCP request. The Worker itself never sees the token outside of a single request scope.

## Files

| Path | Role |
|---|---|
| `src/index.ts` | `TickTickMCP` McpAgent + OAuth provider wiring |
| `src/ticktick-handler.ts` | Upstream OAuth flow, approval dialog, owner lock |
| `src/clients/ticktick.ts` | Typed TickTick Open API client |
| `src/workers-oauth-utils.ts` | CSRF + session-bound state (verbatim from the Cloudflare template) |
| `src/types.ts` | `Props` shape stored on the OAuth grant |
| `src/env.d.ts` | Ambient declarations for secrets |
| `wrangler.jsonc` | Worker config: route, KV, Durable Object, vars |

## TickTick API gotchas baked into the tools

- `priority` accepts only `0` (None), `1` (Low), `3` (Medium), `5` (High). `2` and `4` are invalid.
- Updating a task uses **POST**, not PATCH/PUT, and the request body must include both `id` and `projectId` (the tool injects them from the path args automatically).
- A completed task has `status = 2`, but a completed checklist *item* has `status = 1`. Different fields, different enums.
- Dates use the format `yyyy-MM-dd'T'HH:mm:ssZ`, e.g. `2026-05-13T17:00:00+0000`. The Worker passes these through verbatim.
- The Inbox isn't a special endpoint — it shows up as a project whose id starts with `inbox`.

## Credits

This project is mostly glue. The substance comes from:

- **[Cloudflare `remote-mcp-github-oauth` template](https://github.com/cloudflare/ai/tree/main/demos/remote-mcp-github-oauth)** — scaffold, `wrangler.jsonc` shape, the approval-dialog OAuth flow, and `src/workers-oauth-utils.ts` (which is included verbatim). MIT.
- **[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)** — the OAuth 2.1 server with dynamic client registration, PKCE, token issuance/revocation/refresh. This is the piece that makes the server compatible with Claude web's connector flow. MIT.
- **[`agents`](https://github.com/cloudflare/agents)** — Cloudflare's agent SDK. `McpAgent` (the Durable Object class our `TickTickMCP` extends) and `McpAgent.serve("/mcp")` come from here. MIT.
- **[`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk)** — Anthropic's official MCP TypeScript SDK. Provides `McpServer` and tool registration. MIT.
- **[`hono`](https://hono.dev)** — the tiny router used inside `ticktick-handler.ts`. MIT.
- **[Cloudflare Workers](https://workers.cloudflare.com)** — the runtime.
- **[TickTick Open API](https://developer.ticktick.com/docs)** — the upstream this server proxies.

If you're looking for *patterns* to copy rather than this specific server, go straight to those repos — particularly the Cloudflare template, which exists exactly so people can swap GitHub for any OAuth-2-speaking API.

## License

MIT. See [LICENSE](./LICENSE).
