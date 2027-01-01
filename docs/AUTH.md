# MCP OAuth Authentication

Optional GitHub, Google and/or Apple SSO for ExpressMcp. Users receive a JWT after login; MCP clients send `Authorization: Bearer <token>` on each request.

## Quick start (plug-and-play)

```javascript
import express from 'express';
import { ExpressMcp } from '@brandon-svec/express_mcp';

const expressMcp = new ExpressMcp({
  name: 'my-service',
  auth: {
    enabled: true,
    baseUrl: 'https://my-host.example.com',
    callbackUrl: 'https://my-host.example.com/mcp/auth/callback',
    jwtSecret: process.env.JWT_SECRET,
    sessionSecret: process.env.SESSION_SECRET,
    jwtExpiresIn: '7d',
    allowedUsers: [],
    providers: {
      google: { clientId: '...', clientSecret: '...' }
    }
  }
});

const app = express();
app.use(express.json());
app.use(expressMcp.httpRouter()); // OAuth + MCP on one router
app.listen(3000);
```

`ExpressMcp` normalizes auth config via `buildAuthOptions()` in the constructor. Pass `baseUrl` and `providers`; the library derives `issuer` and validates required fields.

## Auth config reference

| Field | Required when `enabled: true` | Description |
|-------|-------------------------------|-------------|
| `enabled` | — | `false` disables auth; other fields are not validated |
| `baseUrl` | Yes (unless `issuer` set) | Public origin, no trailing slash; library sets `issuer = baseUrl + resourcePath` |
| `callbackUrl` | Yes | Must match OAuth app redirect URI exactly |
| `jwtSecret` | Yes | Signs MCP Bearer JWTs |
| `sessionSecret` | Yes | express-session secret for OAuth handshake only |
| `jwtExpiresIn` | Yes | JWT lifetime (e.g. `7d`, `1h`) |
| `allowedUsers` | No | Email/login allowlist; omit or `[]` = any authenticated user |
| `providers` | Yes | Map of `github` / `google` with `clientId` + `clientSecret`, and/or `apple` with [its four values](#sign-in-with-apple) |
| `resourcePath` | No | Default `/mcp`; mount path for MCP + OAuth metadata |
| `loginStateExpiresIn` | No | TTL for pending standalone login sessions (default `10m`) |
| `onTokenIssued` | No | `async (user, jwt, context) => {}` after standalone OAuth (not MCP PKCE) |
| `postLoginRedirectUrl` | No | Browser redirect after standalone OAuth. A string (e.g. `https://t.me/YourBot`) or a function `(user, context) => url` (sync or async) to choose the URL per sign-in; see [Per-sign-in redirect](#per-sign-in-redirect) |
| `forbiddenPageUrl` | No | Browser redirect when standalone OAuth succeeds but the user is not authorized. When unset, the callback returns a bare 403 HTML page |
| `sessionStore` | Yes | `InMemoryStandaloneSessionStore` or `RedisStandaloneSessionStore` — pending + active standalone sessions; PKCE Bearer tokens keyed by JWT `jti`; refresh tokens; registered OAuth clients. A custom store must implement the [same methods](#custom-session-stores) |
| `allowedRedirectUris` | No | Exact-match redirect URIs allowed for Dynamic Client Registration |
| `trustedRedirectHosts` | No | Extra https hostnames merged with library defaults (`cursor.com`, `www.cursor.com`, `vscode.dev`, `insiders.vscode.dev`, `antigravity.google`, `oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com`, `oauth-redirect-test.googleusercontent.com`) |
| `allowAnyHttpsRedirect` | No | When `true`, accept **any** https redirect URI (disables the https host allowlist). Off by default — trades away anti-phishing protection for open DCR |
| `showTokenOnSuccessPage` | No | When `true`, embed Bearer JWT in standalone success HTML (local dev only; default `false`) |
| `enableDebugEndpoint` | No | When `true`, mount `GET …/auth/debug` (default `false`) |
| `googleExtraScopes` | No | Extra Google scopes available via incremental consent only (not requested on every login). Example: `['https://www.googleapis.com/auth/contacts.readonly']` |
| `idpTokenEncryptionKey` | When `googleExtraScopes` is non-empty | Secret (≥32 chars) used to encrypt stored Google refresh tokens |

`jwtSecret` and `sessionSecret` must be at least 32 characters.

### Google extra-scope grants (incremental consent)

Base Google login still requests only `openid email profile`. Extra scopes (Contacts, Calendar, and other allowlisted scopes) are **not** added to every sign-in. Hosts that need them:

1. Set `googleExtraScopes` (allowlist) and `idpTokenEncryptionKey`.
2. Call `expressMcp.createGoogleGrantUrl({ scopes, sub, context })` or `POST …/auth/google-grant-url` when the user needs an extra scope (for example Contacts). The route is mounted when `googleExtraScopes` is set (or when the `ExpressMcp` option `exposeLibraryDetails` is `true`).
3. After the user consents, call `expressMcp.getGoogleAccessToken(sub, { requiredScopes })`. The success page says **Google connected** (not scope-specific).

If no grant exists, `getGoogleAccessToken` throws `GoogleScopeGrantRequiredError` with `reason: 'no_grant'` (or `missing_scopes` / `refresh_failed`). Do not invent data from that Google API when that error occurs.

Stored grants are **long-lived** and decoupled from the MCP login session (`jwtExpiresIn`). They remain until the user revokes them. Call `expressMcp.revokeGoogleIdpGrant(sub)` (or the MCP tool below) to revoke the refresh token at Google and delete the Redis row.

When `googleExtraScopes` is configured, the library registers `{name}_google_grant` (e.g. `my-service_google_grant`):

| Action | Behavior |
|--------|----------|
| `status` | `{ granted, scopes }` — whether a grant is stored (no tokens) |
| `revoke` | Revokes at Google, deletes the local grant; `{ revoked: true }` or `{ revoked: false, reason: 'no_grant' }` |

Owner is always `context.user.sub` — never a tool argument. Unlike `{name}_session`, this tool is **not** excluded from the in-process agent. After `revoked: true`, hosts must not invent Google-sourced data; the next API call that needs the grant should surface a new `grant_url`.

```javascript
import {
  ExpressMcp,
  GOOGLE_CONTACTS_READONLY_SCOPE,
  GoogleScopeGrantRequiredError
} from '@brandon-svec/express_mcp';

const expressMcp = new ExpressMcp({
  name: 'my-service',
  auth: {
    enabled: true,
    baseUrl: 'https://my-host.example.com',
    callbackUrl: 'https://my-host.example.com/mcp/auth/callback',
    jwtSecret: process.env.JWT_SECRET,
    sessionSecret: process.env.SESSION_SECRET,
    jwtExpiresIn: '7d',
    providers: { google: { clientId: '...', clientSecret: '...' } },
    googleExtraScopes: [GOOGLE_CONTACTS_READONLY_SCOPE],
    idpTokenEncryptionKey: process.env.IDP_TOKEN_ENCRYPTION_KEY,
    sessionStore
  }
});

try {
  const { accessToken } = await expressMcp.getGoogleAccessToken(user.sub, {
    requiredScopes: [GOOGLE_CONTACTS_READONLY_SCOPE]
  });
  // call people.googleapis.com with accessToken
} catch (err) {
  if (err instanceof GoogleScopeGrantRequiredError) {
    const { grant_url } = await expressMcp.createGoogleGrantUrl({
      scopes: [GOOGLE_CONTACTS_READONLY_SCOPE],
      sub: user.sub
    });
    // send grant_url to the user
  }
}

// User disconnect (also available via MCP tool action=revoke):
await expressMcp.revokeGoogleIdpGrant(user.sub);
```


**DCR redirect URI policy (secure by default):** loopback `http`/`https`, private-use schemes (e.g. `cursor://`), and `https` on library trusted agent hosts are allowed. Unknown remote `https` hosts are rejected unless listed via `trustedRedirectHosts`, matched exactly in `allowedRedirectUris`, or `allowAnyHttpsRedirect` is `true`. Public cleartext `http` is always rejected. Host matching uses `URL.hostname` (exact domain; suffix bypasses like `cursor.com.attacker.example` are rejected).

**Gemini Spark Connected Apps:** Spark’s Account Linking DCR uses the three `oauth-redirect*.googleusercontent.com` hosts above (prod, sandbox, and test; `/r/…` and `/a/…` paths). Those hosts are trusted by default — no host config is required for Spark. Register only `{baseUrl}/mcp/auth/callback` on your Google Cloud OAuth client; do not put googleusercontent redirect URLs there.

**Google Antigravity:** Antigravity’s MCP OAuth callback uses `antigravity.google` (`https://antigravity.google/oauth-callback`). That host is trusted by default for DCR — no `trustedRedirectHosts` config is required. Register only `{baseUrl}/mcp/auth/callback` on your Google Cloud OAuth client; do not put the Antigravity callback URL there.

## Sign in with Apple

```javascript
providers: {
  apple: {
    clientId: 'com.example.web',     // the Services ID
    teamId: 'TEAM123456',            // your Apple Developer Team ID
    keyId: 'KEY1234567',             // id of the Sign in with Apple key
    privateKey: process.env.APPLE_PRIVATE_KEY // the PEM text of the .p8 file, with its line breaks
  }
}
```

| Value | Where it comes from (Apple Developer account) |
|-------|------------------------------------------------|
| `clientId` | Identifiers → a **Services ID** (not the App ID) with Sign in with Apple enabled |
| `teamId` | Membership details |
| `keyId` | Keys → a key with Sign in with Apple enabled |
| `privateKey` | The `.p8` file downloaded when that key was created (Apple offers it once) |

Apple is enabled only when all four are set. With none set it is left out; with some set, startup fails and names the missing one. There are no environment variables for Apple in `buildAuthOptionsFromEnv()`: pass it in `auth.providers`. The library signs the client secret Apple expects from these values on each sign-in, so there is no `clientSecret` to create or rotate.

**Return URL.** Register `callbackUrl` (`{baseUrl}{resourcePath}/auth/callback`, for example `https://my-host.example.com/mcp/auth/callback`) on the Services ID, together with its domain. Apple requires `https` and does not accept `localhost`.

**The callback arrives as a `POST`.** Apple requires `response_mode=form_post` when the email is requested, so the library also mounts `POST {authPath}/callback` while Apple is enabled. The post comes from Apple's site, without your `SameSite` cookies, so the route only answers with a page that moves the browser to `GET {authPath}/callback` with `code`, `state`, `error` and `error_description`. Every check runs there. Other posted fields, including Apple's `user` field, are ignored, and a body over 8 KB is refused. If your host app has CSRF protection or an origin check in front of these routes, let this `POST` through.

**The user.** No profile is fetched; the user comes from Apple's identity token, after checking its signature, issuer, audience and expiry:

| Field | Value |
|-------|-------|
| `sub` | `apple:<Apple user id>` |
| `login`, `name` | The email, or the Apple user id when there is none. Apple's token carries no display name |
| `email` | May be a private relay address (`…@privaterelay.appleid.com`) when the person chose Hide My Email. Sending mail to it requires registering your sending domain with Apple |
| `email_verified` | As Apple reports it |
| `is_private_email` | `true` for a relay address. Available to `authorizeUser` and `onTokenIssued` during sign-in, but not a claim in the issued JWT |
| `avatarUrl` | `null` |

Google extra-scope grants are Google only and do not apply to Apple users.

### Derived values (normally do not set manually)

- `issuer` = `{baseUrl}{resourcePath}` (e.g. `https://host/mcp`)
- Default `callbackUrl` pattern: `{baseUrl}/mcp/auth/callback`

### Single-provider shorthand (backward compatible)

```javascript
auth: {
  enabled: true,
  baseUrl: 'http://localhost:3000',
  callbackUrl: 'http://localhost:3000/mcp/auth/callback',
  jwtSecret: '...',
  sessionSecret: '...',
  jwtExpiresIn: '7d',
  provider: 'github',
  clientId: '...',
  clientSecret: '...'
}
```

## Environment variables

For apps without a config module, use `buildAuthOptionsFromEnv()`:

```javascript
import { buildAuthOptionsFromEnv, ExpressMcp } from '@brandon-svec/express_mcp';

const auth = buildAuthOptionsFromEnv({ baseUrl: 'http://localhost:3000' });
if (auth) {
  const expressMcp = new ExpressMcp({ name: 'my-service', auth });
}
```

| Env var | Maps to |
|---------|---------|
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | `providers.github` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | `providers.google` |
| `JWT_SECRET` | `jwtSecret` |
| `SESSION_SECRET` | `sessionSecret` |
| `JWT_EXPIRES_IN` | `jwtExpiresIn` |
| `BASE_URL` | `baseUrl` |
| `OAUTH_CALLBACK_URL` | `callbackUrl` (optional override) |
| `AUTH_ALLOWED_USERS` | `allowedUsers` (comma-separated) |
| `AUTH_ENABLED=false` | Disables env-based auth |

Copy `examples/.env.example` to `examples/.env` and run `npm run example:auth`.

## OAuth provider setup

1. Register redirect URI: `{baseUrl}/mcp/auth/callback`
2. For Cursor MCP discovery (primary then defensive):
   - `GET /.well-known/oauth-protected-resource/mcp` (RFC 9728 PRM)
   - `GET /.well-known/oauth-authorization-server/mcp` (RFC 8414 path-based AS metadata — **required** for path issuers)
   - Also served: `GET /mcp/.well-known/oauth-authorization-server`, plus OIDC aliases `/.well-known/openid-configuration/mcp` and `/mcp/.well-known/openid-configuration`
3. Use separate OAuth clients for dev and production when possible

## HTTP routes (when auth enabled)

Mount once with `app.use(expressMcp.httpRouter())`:

| Route | Purpose |
|-------|---------|
| `GET /mcp/auth/login` | Provider picker (or auto-redirect if only one) |
| `GET /mcp/auth/login/github` | GitHub sign-in |
| `GET /mcp/auth/login/google` | Google sign-in |
| `GET /mcp/auth/login/apple` | Apple sign-in |
| `GET /mcp/auth/callback` | OAuth callback; issues JWT |
| `POST /mcp/auth/callback` | Apple's form post; passes on to the `GET` callback (mounted only when Apple is enabled) |
| `GET /mcp/auth/me` | Current user (Bearer token) |
| `POST /mcp/auth/login-url` | Returns `{ session_id, login_url }` for standalone login (always mounted when auth is enabled; see below) |
| `POST /mcp` | MCP JSON-RPC (requires Bearer token, except what [`publicAccess`](#public-tools-without-sign-in) allows) |

Tool handlers receive `context.user` (JWT payload: `sub`, `login`, `email`, `provider`, `jti`, `iat`, `exp`).

## Public tools without sign-in

`publicAccess` is a top-level `ExpressMcp` option (not part of `auth`). It lets callers without a token connect and use named tools:

```javascript
const expressMcp = new ExpressMcp({
  auth: { enabled: true, /* ... */ },
  publicAccess: {
    tools: ['search'],
    listTools: ['search', 'my_orders']
  }
});
```

| Field | Description |
|-------|-------------|
| `tools` | Tools anyone may call. May be empty |
| `listTools` | Tools anyone may see in `tools/list`. Must include every entry of `tools` and name at least one tool. Add protected tools here so a client has something to call that starts sign-in |

Both fields are required, and the option throws when it is invalid or when auth is off. Names may be original or prefixed (`kb_search` or `my-service_kb_search`), but spell a tool the same way in both lists. `router()` and `httpRouter()` throw if a named tool is not registered, so register tools first.

| Request | Response |
|---------|----------|
| Any `Authorization` header | Same as without `publicAccess`. A bad or expired token is a 401, even for a public tool |
| `Mcp-Session-Id` but no token | 401 |
| `POST` without either: `initialize`, `ping`, `notifications/*`, `tools/list`, or `tools/call` for a tool in `tools` | Served. In a batch, every message must be allowed |
| Any other `POST` without either, including unknown tools and malformed bodies | 401 with `WWW-Authenticate` and `resource_metadata` |
| `GET` without either | 405, which clients read as "no stream" |
| `DELETE` without either | 401 |

Anonymous requests have no session: nothing is stored, no `Mcp-Session-Id` is returned, `SessionStart` hooks do not run and resources are not available. `PreToolUse` and the other tool hooks do run, with `user` set to `null` and `session_id` set to `'default'`. `resolveUserId` is not called, and `_meta.conversation_id` is ignored, so nothing is added to agent history. `agent_ask` still needs a signed-in user.

With `publicAccess` set, a signed-in `POST` that has no session id and is not `initialize` is also served without a session, as that user. A client that connected anonymously repeats its call this way right after sign-in. A signed-in `initialize` still creates a normal session.

The request body must be parsed before the MCP router sees it. `httpRouter()` does this; with `router()`, mount `express.json()` first, or every anonymous request gets a 401.

### Rate-limit anonymous calls yourself

This library does not limit anonymous callers. Before you turn `publicAccess` on:

- Limit requests by IP address in Express middleware mounted before the MCP router. Hooks receive the request headers but not the connection's address.
- Limit tool calls in a `PreToolUse` hook as well: one HTTP request can hold a batch of many `tools/call` messages, and the hook runs for each. Do not key on `session_id`, which is `'default'` for every anonymous caller.
- Set a body size limit, for example `express.json({ limit: '100kb' })`.

## Shaping the tool list per user

`listTools({ user, tools })`, also a top-level option, runs on every `tools/list` and returns the definitions to send. It may be async, may drop tools and may edit descriptions. It works with or without `publicAccess`.

- `user` is the signed-in user, or `null` for an anonymous caller. For anonymous callers `tools` holds only `publicAccess.listTools`.
- `tools` is a copy; editing it does not change the registered tools.
- If the function throws, does not return an array, or returns a tool it was not given, the client gets a JSON-RPC error. The reason is logged, not sent.

**It shapes the list only and is not access control.** A dropped tool can still be called by name. Enforce permissions in the tool or in a `PreToolUse` hook.

## Standalone login URL (Telegram and other clients)

Hosts that cannot run the MCP PKCE browser flow (e.g. a mobile chat bot) obtain a provider login link with a library-generated session id:

```http
POST /mcp/auth/login-url
Content-Type: application/json

{
  "context": {
    "telegram_chat_id": "8556339345",
    "telegram_user_id": "8556339345"
  }
}
```

Response:

```json
{
  "session_id": "550e8400-e29b-41d4-a716-446655440000",
  "login_url": "https://host/mcp/auth/login/google?session_id=550e8400-e29b-41d4-a716-446655440000"
}
```

The body may name a `provider` (`github`, `google` or `apple`); without one, the first enabled provider is used, in that order. Naming a provider that is not enabled is a 400 `invalid_request`.

The login URL does **not** embed a signed JWT. Optional `context` values are stored with the session (string keys and non-empty string values only).

### Session lifecycle

1. `POST /login-url` creates a **pending** session (`session_id`, optional `context`, provider).
2. Browser opens `login_url`; OAuth `state` is the same `session_id` (UUID).
3. Callback **consumes** the pending record (one-time), issues JWT, and **activates** the session with user + context until `jwtExpiresIn` elapses.
4. `expressMcp.getVerifiedSession(sessionId)` returns `{ user, context }` for active sessions. Throws `ContextAuthRequiredError` when missing or expired. When `authorizeUser` is set and returns false for an active session, throws `ContextAuthForbiddenError` (a subclass of `ContextAuthRequiredError` — check `err.name` first if you need distinct UX).
5. On `activate`, a **context alias** is written: `mcp:ctxalias:{sha256(sorted context)}` → `session_id` with the same TTL as the active session.
6. `expressMcp.getVerifiedSessionByContext(context)` hashes the context, resolves the alias, and returns `{ user, context }` (same missing vs forbidden errors as `getVerifiedSession`).

Host apps pass the same `context` object they sent to `POST /login-url` for lookup — no separate mapping store required.

If `postLoginRedirectUrl` is set, the browser is redirected there instead of the default success HTML page.

### Per-sign-in redirect

`postLoginRedirectUrl` may be a function `(user, context) => url` (sync or async). It receives the signed-in user and the same `context` the host sent to `POST /login-url` (the object `onTokenIssued` also gets), and is called after `onTokenIssued`. It applies to both the standalone sign-in and the Google-grant (`/google-grant-url`) redirects. Use it when several apps share one server, e.g. send Telegram users back to Telegram and everyone else to a default page:

```js
auth: {
  // ...
  postLoginRedirectUrl: (user, context) =>
    context.telegram_chat_id
      ? 'https://t.me/YourBot'
      : 'https://app.example.com/signed-in' // Discord, web, CLI
}
```

The function must always return a non-empty `http(s)` URL string. If it throws, or returns anything else (`''`, `null`, a non-URL, a non-http(s) scheme), the library logs an error with the reason and shows the "Authentication failed" page (HTTP 500). There is no silent fallback to a default page, so handle every context in your function. A value that is neither a string nor a function throws at setup. A plain string behaves as before.

If standalone OAuth succeeds but the user is not authorized, and `forbiddenPageUrl` is set, the browser is redirected there instead of the default 403 HTML page.

`onTokenIssued` is **not** called for the MCP PKCE authorize flow used by Cursor.

## Session tools

When auth is enabled, two tools are registered (prefixed with `name` when set, e.g. `my-service_session` and `my-service_reset_session`). Reading and changing are separate tools:

| Tool | Arguments | Annotations | Behavior |
|------|-----------|-------------|----------|
| `session` | `{ "action": "who_am_i" }` | read-only | Returns identity and token `issuedAt` / `expiresAt` from `context.user` |
| `reset_session` | none | destructive | Deactivates Redis/in-memory standalone session: by `context.hostContext` (Telegram) or by JWT `jti` (Cursor Bearer). For a client that signed in through the OAuth flow this ends the whole connection: the refresh token is deleted and every access token issued from it stops working |

Neither tool is offered to the built-in agent.

### Upgrading from 0.25 (breaking change)

`reset_session` was an action of `session`; it is now its own tool. A `session` call with `"action": "reset_session"` is refused as invalid arguments and changes nothing. It is not forwarded.

- **Clients and host code** that sign out must call `reset_session` (with the prefix, if any) with no arguments. Clients that cached the tool list need to fetch it again.
- **Hooks** that matched on the `session` tool name or on `tool_input.action` to control sign-out must match `reset_session`. `session` is no longer destructive, so `PermissionRequest` hooks no longer run for it because of `destructiveHint`.
- **Tool lists** in your host app (`publicAccess`, `listTools` filters, client allowlists) need `reset_session` added where it should appear.
- A custom tool named `reset_session` now collides with the built-in one and fails to register.

On the HTTP MCP path, `context.user` comes from Bearer middleware. Host apps that call `Agent.processMessage` in-process must pass `{ user }` themselves (see below).

## In-process Agent vs HTTP middleware

`ExpressMcp` can run a Gemini (or custom) **Agent** over the same tool registry. Two enforcement layers exist:

```mermaid
flowchart LR
  subgraph http [HTTP POST /mcp]
    bearer[Bearer middleware] --> reqUser[req.mcpUser]
    reqUser --> mcpTools[tools/call context.user]
  end

  subgraph agentPath [Agent.processMessage]
    opts[options.user required when requireUser] --> agentTools[toolRegistry.executeTool]
  end
```

When `auth.enabled` is true, `ExpressMcp` sets `requireUser: true` on the internal `Agent`. `processMessage(historyKey, text, { user, hostContext })` throws immediately if `user` is missing—before any model or tool call. Pass `hostContext` (e.g. `{ telegram_chat_id, telegram_user_id }`) so `reset_session` can clear Telegram standalone sessions by context alias.

**sessionStore is required** when auth is enabled. PKCE `POST /token` persists each Bearer JWT under `mcp:session:{jti}`; Bearer middleware rejects tokens with no active session row (logout = `deactivate(jti)`). Authorization-code responses also include a long-lived `refresh_token` (stored under `mcp:refresh:…`) for Google Account Linking / GAL clients; `grant_type=refresh_token` issues a new access token and returns the same refresh token (see [Refresh tokens](#refresh-tokens)). AS metadata advertises `grant_types_supported: ["authorization_code", "refresh_token"]`.

### Refresh tokens

- Renewing returns the **same** refresh token and restarts its 90 days. A connection unused for 90 days ends. If `jwtExpiresIn` is longer than 90 days, the refresh token lasts that long instead.
- Every renewal checks `authorizeUser` / `allowedUsers`. A user who is no longer allowed gets `invalid_grant` and the refresh token is deleted. If the check throws, the token is kept and the error goes to your Express error handler.
- `reset_session` and `expressMcp.revokeSession(jti)` delete the refresh token as well as the session. An access token is accepted only while its refresh token exists, so a reset also covers a renewal happening at the same moment. This costs two extra store reads per authenticated request.
- Access tokens issued before upgrading from 0.24 or earlier are not linked to their refresh token, so resetting one still leaves the refresh token usable. The link exists from the next renewal on.

### Registered clients

`POST /register` saves the client in `sessionStore`, and `GET /authorize` reads it from there, so with Redis a registration survives restarts and is shared by all workers. A new registration lasts 7 days. Once someone completes a sign-in with it, it lasts 90 days, restarted by each later sign-in or renewal. Opening `/authorize` alone does not extend it, since that needs no sign-in.

Registration is open to anyone, so **rate limit `POST /register`** in your host app (`{resourcePath}/register`, and `/register` when root aliases are on). The stored record is limited to 4 KB (4096 bytes of UTF-8 JSON). Within that, a request can have at most 20 redirect URIs of 1024 characters each and a 200-character `client_name`. Larger requests get a 400.

If the store fails during `/register` or `/authorize`, the error goes to your Express error handler. It is never reported as an unknown client.

On `POST /register`, the library logs the full `redirect_uris` array and any `rejectedRedirectUris` (no client secrets). On MCP authorization-code redirects, it logs `stateUnchanged` and length diagnostics without logging the code, state, or Location.

```text
Agent requires an authenticated user but none was provided.
```

The optional `agent_ask` MCP tool forwards `context.user` from the HTTP request into the agent. Host integrations that drive the agent outside HTTP MCP (e.g. a chat bot) must resolve `session_id`, call `getVerifiedSession`, verify returned context, and pass the user payload as `user`.

Multi-turn `agent_ask` history keys are scoped by `user.sub` when present (`mcp:{sub}:{conversation_id}`), or by `anon` when the request is unauthenticated (`mcp:anon:{conversation_id}`). Different authenticated users sharing the same `conversation_id` do not share history.

Hosts may exclude tools from the agent via `agent.excludeTools` or by mutating `expressMcp.getAgent().excludeTools` after construction (e.g. exclude `{name}_session` so the model cannot revoke tokens from chat).

## Standalone session stores

```javascript
import {
  ExpressMcp,
  InMemoryStandaloneSessionStore,
  RedisStandaloneSessionStore
} from '@brandon-svec/express_mcp';
import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL);

const expressMcp = new ExpressMcp({
  auth: {
    enabled: true,
    // ...
    sessionStore: new RedisStandaloneSessionStore(redis)
  }
});

const { user, context } = await expressMcp.getVerifiedSession(sessionId);

// Or lookup by host context (Telegram chat/user, etc.):
const session = await expressMcp.getVerifiedSessionByContext({
  telegram_chat_id: '12345',
  telegram_user_id: '67890'
});
```

Use `InMemoryStandaloneSessionStore` for local dev or single-process tests. Use `RedisStandaloneSessionStore` for multi-worker deployments (`ioredis` is an optional peer dependency).

`RedisStandaloneSessionStore` uses only `set`, `get`, `getdel`, `exists`, `del`, `expire` and `ttl`, one key per call, so you can pass a wrapper that adds a key prefix to those commands. OAuth connections use these keys:

| Key | Holds | Expires |
|-----|-------|---------|
| `mcp:session:{jti}` | Access session | With the access token |
| `mcp:refresh:{token}` | Refresh token | 90 days after the last renewal |
| `mcp:refresh-by-jti:{jti}` | The refresh token an access session belongs to | With the access token |
| `mcp:oauth-client:{client_id}` | Registered client, at most 4 KB | 7 days after registration, then 90 days after the last completed sign-in or renewal |

### Custom session stores

A custom `sessionStore` must implement every method the built-in stores have. These were added after 0.24; without them, registration, sign-in and renewal through the OAuth flow fail with an error naming the missing method:

| Method | Returns |
|--------|---------|
| `extendRefreshToken(refreshToken, ttlSeconds)` | `true`, or `false` when the token is gone. Must never recreate it |
| `linkRefreshToken(jti, refreshToken, ttlSeconds)` | — |
| `findLinkedRefreshToken(jti)` | The refresh token, or `null` |
| `unlinkRefreshToken(jti)` | Whether a link was removed |
| `storeOAuthClient(client, ttlSeconds)` | — (keyed by `client.client_id`) |
| `findOAuthClient(clientId)` | The stored client, or `null` |
| `extendOAuthClient(clientId, ttlSeconds)` | `true`, or `false` when the client is gone. Must never recreate it |

Throw when the backend fails. Returning `null` or `false` means "not found".

### MCP Streamable HTTP transport sessions

OAuth Bearer rows (`mcp:session:{jti}`) are separate from Streamable HTTP transport sessions. When `auth.sessionStore` implements the transport helpers (both built-in stores do), ExpressMcp also persists lightweight MCP transport metadata under **`mcp:transport:{mcpSessionId}`** with the same TTL as `jwtExpiresIn`.

On a process restart the in-memory transport Map is empty. The next `POST` / `GET` with a still-valid `Mcp-Session-Id` looks up that Redis (or in-memory store) row, checks JWT `sub` ownership and `resourcePath` (`/mcp` vs `/mcp/admin`), rebuilds `{ transport, mcpServer }`, runs an internal synthetic `initialize` + `notifications/initialized` (not written to the client response), and then handles the real request. Unknown, expired, or foreign session IDs still return **404 Session not found**.

`DELETE /mcp` removes both the in-memory entry and the store row (including a Map-miss short-circuit that deletes the store row without rebuilding a transport). FIFO eviction at the in-memory cap also deletes the store row. `transport.onclose` only clears the Map so a graceful process shutdown cannot wipe recoverable sessions.

## API exports

- `buildAuthOptions(input)` — normalize and validate auth config (also called by constructor)
- `InMemoryStandaloneSessionStore`, `RedisStandaloneSessionStore`, `ContextAuthRequiredError`, `ContextAuthForbiddenError`, `sanitizeHostContext`
- `buildAuthOptionsFromEnv(overrides)` — build from `process.env`
- `validateAuthOptions(auth)` — validate only (throws when invalid)
- `isOAuthConfigured()` — check if env has minimum OAuth credentials
