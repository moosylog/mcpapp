# crm-mcp-demo

A single Cloudflare Worker that shows the difference between **a human using an app** and **an AI agent acting on that human's behalf** through MCP, with granular scope enforcement.

The web UI, REST API, OAuth 2.1 authorization server and `/mcp` endpoint all share one D1 database and one policy engine. Pick a persona, connect an MCP client, and watch the same user get different permissions depending on the channel.

## How access is decided

```
              +------------------------------+
 Web UI ----> |                              |
              |   decide(actor, action, row) |----> D1 (deals, contacts, notes, audit)
 MCP agent -> |                              |
              +------------------------------+
   1. user's role allows it?
   2. row-level rule (reps edit only their own deals)?
   3. agent only: inside the user's policy ceiling AND approved at consent?
```

An agent can never exceed the human it acts for, and consent can only narrow the corporate ceiling, never widen it.

## Personas

| User | Role | Web UI | Agent ceiling | What it shows |
| --- | --- | --- | --- | --- |
| Alice | admin | everything | deals read/write, contacts read/create | Admin in the UI, but agents can't delete or read confidential notes |
| Bob | sales_rep | own deals, team read-only | deals read/write, contacts create | Row-level rule applies to his agent too |
| Charlie | junior_rep | create contacts, view deals | contacts read/create | Agent can prospect but not touch pipeline |
| Diana | auditor | read-only, confidential notes | deals read | Agent sees masked emails (`j***@acme.com`) |
| Evan | contractor | public contacts only | none | Zero-trust: agents are refused at consent |

## Quick start

```bash
npm install
npx wrangler d1 create crm-demo            # copy database_id into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV  # copy id into wrangler.jsonc
npx wrangler deploy
```

Tables are created and seeded on first request. Use **Reset demo data** in the UI to re-seed between demos.

Then connect an MCP client (MCP Inspector, Claude, Cursor, Cloudflare AI Playground) to `https://<your-worker>.workers.dev/mcp`.

```bash
npx @modelcontextprotocol/inspector
```

## Demo script

1. Connect as **Alice**. Ask the agent `whoami_permissions`, then try `delete_deal`. It is denied by policy.
2. Reconnect as **Bob**. `update_deal_stage` works on deal 2 and fails on deal 4 (Charlie's).
3. Reconnect as **Diana**. `list_deals` returns masked emails; the UI shows full ones.
4. Try to connect as **Evan**. The consent page blocks agents.
5. Watch the audit trail tag each action `WEB UI` or `MCP AGENT for <user>`.

## Layout

```
src/
  index.ts    Worker entry: OAuthProvider wiring, web API routes
  policy.ts   Roles, scopes, policy ceilings, decide()
  crm.ts      D1 operations, seed data, audit log
  mcp.ts      MCP tools, built per request from the token's props
  oauth.ts    /authorize consent page
  ui.html     Single-file dashboard
wrangler.jsonc
```

## Not for production

This is a demo. The persona switcher is a plain cookie with no authentication, the consent form carries the OAuth request in an unsigned hidden field, and CORS and rate limiting are not configured. Do not point it at real data.
