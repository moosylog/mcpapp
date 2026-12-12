# crm-mcp-demo

A single Cloudflare Worker that shows the difference between **a human using an app** and **an AI agent acting on that human's behalf** through MCP, with granular scope enforcement.

The web UI, REST API, OAuth 2.1 authorization server and `/mcp` endpoint all share one D1 database and one policy engine. Sign in, connect an MCP client, and watch the same user get different permissions depending on the channel.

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

## Sign-in

Seeded users `alice` (admin), `bob`, `charlie`, `diana`, `evan` share the password in the `DEMO_PASSWORD` secret, or `demo1234` if unset. Set the secret **before the first request**: `npx wrangler secret put DEMO_PASSWORD`.

### Break-glass admin

`admin` is a fixed emergency account. Its password cannot be changed, and its role and status cannot be edited in the admin console or the API. The password is the `BREAK_GLASS_PASSWORD` secret, or `admin` if that is unset: `npx wrangler secret put BREAK_GLASS_PASSWORD` (takes effect immediately, no redeploy). Whatever happens to the users table or the `admin` role, the next `admin` sign-in restores the account and it always has every permission. It is never locked out after failed attempts, and each successful sign-in is written to the audit log as `break_glass:login`. **Set the secret on any deployment that is reachable from the internet.**

### Error format

Every error from the MCP server and OAuth endpoints (`/mcp`, `/token`, `/register`, `/.well-known/*`) starts with `CRM MCP App:`, so it is recognisable behind gateways and proxies. OAuth `error` codes are left as they are. Unexpected exceptions return a JSON 500 with the same prefix instead of Cloudflare's Error 1101 page, and the details go to `wrangler tail`.

The agent ceiling is now set per role (admin console), not per user. `resourceMetadata.resource` in `src/index.ts` must match your deployed `/mcp` URL.

## Built-in MCP client

Open `/client` and click **Sign in**. You log in, approve scopes, and are returned to the client, connected.

## Demo script

1. Connect an MCP client. Sign in as `bob`, then pick scopes on the consent screen.
2. `update_deal_stage` works on deal 2 and fails on deal 4.
3. Sign in to the web UI as `alice`. Untick Agent for `deals:update` under `sales_rep`; Bob's connected agent is refused on its next call.
4. Revoke Bob's agent under Connected agents; the client has to authorize again.
5. Try to connect as `evan`: agents are blocked.

## Layout

```
src/
  index.ts    Worker entry: OAuthProvider wiring, web API routes
  policy.ts   Roles, scopes, policy ceilings, decide()
  crm.ts      D1 operations, seed data, audit log
  mcp.ts      MCP tools, built per request from the token's props
  oauth.ts    Login, logout and consent pages
  auth.ts     Passwords, sessions, live permission loading
  admin.ts    Users, roles, agent grants
  ui.html     Single-file dashboard
wrangler.jsonc
```

## Not for production

This is a demo: no MFA, password self-service or IP rate limiting, and client registration is open. Do not point it at real data.
