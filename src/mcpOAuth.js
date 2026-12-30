import { createHash, randomBytes } from 'crypto';

export const DEFAULT_MAX_STORE_ENTRIES = 10_000;

/**
 * Hosts whose https redirect URIs are accepted by default during DCR.
 * Exact hostname match only (via URL.hostname) — no suffix matching.
 */
export const DEFAULT_TRUSTED_REDIRECT_HOSTS = new Set([
  'cursor.com',
  'www.cursor.com',
  'vscode.dev',
  'insiders.vscode.dev',
  'antigravity.google',
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com'
]);

/**
 * @param {string} host
 * @returns {boolean}
 */
function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/**
 * @param {string} codeVerifier
 * @param {string} codeChallenge
 * @returns {boolean}
 */
export function verifyPkceChallenge(codeVerifier, codeChallenge) {
  if (typeof codeVerifier !== 'string' || typeof codeChallenge !== 'string') {
    return false;
  }
  if (!codeVerifier || !codeChallenge) {
    return false;
  }
  const digest = createHash('sha256').update(codeVerifier).digest('base64url');
  return digest === codeChallenge;
}

/**
 * Whether a redirect_uri is allowed under the DCR policy.
 *
 * Default: loopback http(s), private-use schemes, https on trusted agent hosts,
 * and exact matches in allowedRedirectUris. Set allowAnyHttps to accept any https
 * (opt-out of the host allowlist; public cleartext http remains rejected).
 *
 * @param {string} uri
 * @param {Object} [options]
 * @param {string[]} [options.allowedRedirectUris=[]] - Exact-match URI allowlist
 * @param {Set<string>|Iterable<string>} [options.trustedHosts=DEFAULT_TRUSTED_REDIRECT_HOSTS]
 * @param {boolean} [options.allowAnyHttps=false] - When true, allow any https host
 * @returns {boolean}
 */
export function isRedirectUriAllowedByPolicy(uri, options = {}) {
  const {
    allowedRedirectUris = [],
    trustedHosts = DEFAULT_TRUSTED_REDIRECT_HOSTS,
    allowAnyHttps = false
  } = options;

  if (typeof uri !== 'string' || !uri.trim()) {
    return false;
  }
  if (Array.isArray(allowedRedirectUris) && allowedRedirectUris.includes(uri)) {
    return true;
  }

  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const trusted =
    trustedHosts instanceof Set
      ? trustedHosts
      : new Set(
          [...(trustedHosts || [])]
            .filter((h) => typeof h === 'string')
            .map((h) => h.toLowerCase())
        );

  if (parsed.protocol === 'http:') {
    return isLoopbackHost(host);
  }

  if (parsed.protocol === 'https:') {
    if (allowAnyHttps === true) {
      return true;
    }
    return isLoopbackHost(host) || trusted.has(host);
  }

  // Private-use / custom schemes (e.g. cursor://...)
  return /^[a-z][a-z0-9+.-]*:$/i.test(parsed.protocol);
}

/**
 * @param {Map<string, unknown>} map
 * @param {number} maxEntries
 */
export function enforceMaxEntries(map, maxEntries) {
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

/**
 * @param {string} origin - Site origin without trailing slash (e.g. https://host)
 * @param {string} resourcePath - MCP resource path (e.g. /mcp)
 * @param {string} authorizationServerIssuer - MCP OAuth AS issuer (e.g. https://host/mcp)
 * @returns {Object}
 */
export function buildProtectedResourceMetadata(origin, resourcePath, authorizationServerIssuer) {
  const normalizedPath = resourcePath.startsWith('/') ? resourcePath : `/${resourcePath}`;

  return {
    resource: `${origin}${normalizedPath}`,
    authorization_servers: [authorizationServerIssuer],
    scopes_supported: ['mcp'],
    bearer_methods_supported: ['header']
  };
}

/**
 * @param {string} issuer
 * @returns {Object}
 */
export function buildAuthorizationServerMetadata(issuer) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none']
  };
}

/**
 * Extract a single query parameter value from a URL path+query string without
 * decoding (preserves the wire encoding for OAuth `state` round-trips).
 * @param {string} originalUrl - e.g. `/mcp/authorize?state=a%2Bb&client_id=x`
 * @param {string} name - Parameter name
 * @returns {string|null} Raw value after `name=`, or null if absent
 */
export function extractRawQueryParam(originalUrl, name) {
  if (typeof originalUrl !== 'string' || typeof name !== 'string' || !name) {
    return null;
  }
  const qIndex = originalUrl.indexOf('?');
  if (qIndex === -1) {
    return null;
  }
  const query = originalUrl.slice(qIndex + 1);
  const prefix = `${name}=`;
  for (const part of query.split('&')) {
    if (part.startsWith(prefix)) {
      return part.slice(prefix.length);
    }
  }
  return null;
}

/**
 * Build authorization-code redirect with encoded `code` and unmodified `state`.
 * @param {string} redirectUri
 * @param {string} code
 * @param {string} rawState - Wire-encoded state from the authorize request
 * @returns {string}
 */
export function buildAuthorizationRedirectUrl(redirectUri, code, rawState) {
  if (typeof redirectUri !== 'string' || !redirectUri) {
    throw new Error('redirectUri is required');
  }
  if (typeof code !== 'string' || !code) {
    throw new Error('code is required');
  }
  if (typeof rawState !== 'string' || !rawState) {
    throw new Error('rawState is required');
  }
  const separator = redirectUri.includes('?') ? '&' : '?';
  return `${redirectUri}${separator}code=${encodeURIComponent(code)}&state=${rawState}`;
}

/** Default refresh token lifetime (90 days) for Google Account Linking. */
export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Lifetime of a new client registration until someone completes a sign-in with it (7 days). */
export const UNUSED_OAUTH_CLIENT_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Lifetime of a client registration after each completed sign-in or renewal (90 days). */
export const DEFAULT_OAUTH_CLIENT_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Registration is open to anyone, so what one request can store is bounded. */
export const OAUTH_CLIENT_LIMITS = Object.freeze({
  clientNameLength: 200,
  redirectUris: 20,
  redirectUriLength: 1024,
  recordBytes: 4096
});

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isStringList(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * Check the fields of a client registration request against the limits.
 * @param {{ clientName: string, redirectUris: unknown[], grantTypes?: unknown, responseTypes?: unknown }} registration
 * @returns {{ error: string, error_description: string }|null} RFC 7591 error body, or null when within limits
 */
export function findRegistrationLimitError({ clientName, redirectUris, grantTypes, responseTypes }) {
  const limits = OAUTH_CLIENT_LIMITS;
  if (clientName.length > limits.clientNameLength) {
    return {
      error: 'invalid_client_metadata',
      error_description: `client_name must be at most ${limits.clientNameLength} characters`
    };
  }
  if (redirectUris.length > limits.redirectUris) {
    return {
      error: 'invalid_client_metadata',
      error_description: `redirect_uris must have at most ${limits.redirectUris} entries`
    };
  }
  if (redirectUris.some((uri) => typeof uri === 'string' && uri.length > limits.redirectUriLength)) {
    return {
      error: 'invalid_redirect_uri',
      error_description: `Each redirect_uri must be at most ${limits.redirectUriLength} characters`
    };
  }
  for (const [name, value] of [['grant_types', grantTypes], ['response_types', responseTypes]]) {
    if (value && !isStringList(value)) {
      return {
        error: 'invalid_client_metadata',
        error_description: `${name} must be an array of strings`
      };
    }
  }
  return null;
}

/**
 * Build the record for a newly registered OAuth client, with a fresh client_id.
 * @param {{ client_name: string, redirect_uris: string[], grant_types: string[], response_types: string[] }} registration
 * @returns {Object}
 */
export function createOAuthClientRecord(registration) {
  return {
    client_id: randomBytes(16).toString('hex'),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: registration.client_name,
    redirect_uris: registration.redirect_uris,
    grant_types: registration.grant_types,
    response_types: registration.response_types,
    token_endpoint_auth_method: 'none'
  };
}

/**
 * Whether a client record is too large to store, measured as the UTF-8 JSON a store would write.
 * @param {Object} record
 * @returns {boolean}
 */
export function isOAuthClientRecordTooLarge(record) {
  return Buffer.byteLength(JSON.stringify(record), 'utf8') > OAUTH_CLIENT_LIMITS.recordBytes;
}

/**
 * In-memory pending IdP auth state keyed by OAuth state sent to Google/GitHub.
 * Survives MCP clients that call /authorize without a browser session cookie.
 */
export class PendingAuthStore {
  /**
   * @param {{ maxEntries?: number }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string, Object>} */
    this.entries = new Map();
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_STORE_ENTRIES;
  }

  /**
   * @param {Object} entry
   * @returns {string} state value for IdP redirect
   */
  issue(entry) {
    enforceMaxEntries(this.entries, this.maxEntries);
    const id = randomBytes(16).toString('hex');
    this.entries.set(id, {
      ...entry,
      expiresAt: Date.now() + 10 * 60 * 1000
    });
    return id;
  }

  /**
   * @param {string} id
   * @returns {Object|null}
   */
  get(id) {
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(id);
      return null;
    }
    return entry;
  }

  /**
   * @param {string} id
   * @returns {Object|null}
   */
  consume(id) {
    const entry = this.get(id);
    if (!entry) {
      return null;
    }
    this.entries.delete(id);
    return entry;
  }
}

/**
 * In-memory authorization code store with PKCE binding.
 */
export class AuthorizationCodeStore {
  /**
   * @param {{ maxEntries?: number }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string, Object>} */
    this.codes = new Map();
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_STORE_ENTRIES;
  }

  /**
   * @param {Object} entry
   * @returns {string}
   */
  issue(entry) {
    enforceMaxEntries(this.codes, this.maxEntries);
    const code = randomBytes(32).toString('base64url');
    this.codes.set(code, {
      ...entry,
      expiresAt: Date.now() + 5 * 60 * 1000
    });
    return code;
  }

  /**
   * @param {string} code
   * @returns {Object|null}
   */
  consume(code) {
    const entry = this.codes.get(code);
    if (!entry) {
      return null;
    }
    this.codes.delete(code);
    if (entry.expiresAt <= Date.now()) {
      return null;
    }
    return entry;
  }
}

/**
 * @param {string} token
 * @returns {number}
 */
export function jwtExpiresInSeconds(token) {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWT format');
  }
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (typeof payload.exp !== 'number') {
    throw new Error('JWT payload missing exp claim');
  }
  const remaining = payload.exp - Math.floor(Date.now() / 1000);
  if (remaining <= 0) {
    throw new Error('JWT already expired');
  }
  return remaining;
}
