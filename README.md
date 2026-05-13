# TickTick MCP

A private TickTick MCP server for Claude web (claude.ai), running as a Cloudflare Worker.

- Built on the Cloudflare-published `remote-mcp-github-oauth` template (OAuth 2.1 + dynamic client registration + Streamable-HTTP MCP + `McpAgent` Durable Object)
- Locked to a single TickTick account via SHA-256 hash of the access token
- 10 tools: project + task CRUD against the TickTick Open API

## Endpoint

```
https://ticktick-mcp.matta.family/mcp
```

Paste that into Claude web → Settings → Connectors → Add custom connector.

## Setup

1. **Register a TickTick app** at <https://developer.ticktick.com/manage>:
   - Service URL: `https://ticktick-mcp.matta.family`
   - OAuth Redirect URL: `https://ticktick-mcp.matta.family/callback`
   - Copy the Client ID and Client Secret.

2. **Set the two TickTick secrets:**
   ```sh
   npx wrangler secret put TICKTICK_CLIENT_ID
   npx wrangler secret put TICKTICK_CLIENT_SECRET
   ```
   (`COOKIE_ENCRYPTION_KEY` is already set.)

3. **Deploy:**
   ```sh
   npx wrangler deploy
   ```

4. **Bootstrap the owner lock** (first run only):
   - Add the connector in Claude web, complete TickTick OAuth.
   - `npx wrangler tail` will print `[BOOTSTRAP] owner_access_token_hash = <hex>`.
   - Paste that hex into `wrangler.jsonc` under `vars.OWNER_ACCESS_TOKEN_HASH`.
   - `npx wrangler deploy` again. Server is now locked to your account.

## Tools

| Tool | What it does |
|---|---|
| `list_projects` | List all projects (lists), including Inbox |
| `get_project` | Get a project + its tasks + kanban columns |
| `create_project` | Create a new list |
| `update_project` | Rename / recolor / change view mode |
| `delete_project` | Delete a list (irreversible) |
| `get_task` | Get a single task |
| `create_task` | Create a task (defaults to Inbox if no projectId) |
| `update_task` | Update fields on a task |
| `complete_task` | Mark a task complete |
| `delete_task` | Delete a task |

## Files

- `src/index.ts` — MCP server class (`TickTickMCP`) + OAuth provider wiring
- `src/ticktick-handler.ts` — TickTick OAuth 2.0 client and approval flow
- `src/clients/ticktick.ts` — Typed TickTick Open API client
- `src/workers-oauth-utils.ts` — From the Cloudflare template; CSRF + session-bound state
- `src/types.ts` — `Props` type (encrypted into the OAuth grant)
- `src/env.d.ts` — Ambient declarations for secrets

## Local dev

```sh
cp .dev.vars.example .dev.vars  # fill in real values
npx wrangler dev
npx @modelcontextprotocol/inspector http://localhost:8787/mcp
```
