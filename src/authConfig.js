import { SUPPORTED_OAUTH_PROVIDERS } from './classes/authManager.js';

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Auth enabled but ${label} is missing or empty.`);
  }
  return value.trim();
}

const MIN_SECRET_LENGTH = 32;

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function requireSecret(value, label) {
  const secret = requireNonEmptyString(value, label);
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `Auth enabled but ${label} must be at least ${MIN_SECRET_LENGTH} characters.`
    );
  }
  return secret;
}

/**
 * Validate ExpressMcp auth options when auth is enabled.
 * @param {Object} auth - options.auth from ExpressMcp constructor
 */
export function validateAuthOptions(auth) {
  if (!auth?.enabled) {
    return;
  }

  requireNonEmptyString(auth.callbackUrl, 'callbackUrl');
  requireSecret(auth.jwtSecret, 'jwtSecret');
  requireSecret(auth.sessionSecret, 'sessionSecret');
  requireNonEmptyString(auth.issuer, 'issuer');
  requireNonEmptyString(auth.jwtExpiresIn, 'jwtExpiresIn');

  if (!auth.sessionStore) {
    throw new Error('Auth enabled but sessionStore is required.');
  }

  if (auth.resourcePath !== undefined) {
    requireNonEmptyString(auth.resourcePath, 'resourcePath');
  }

  if (auth.allowedUsers !== undefined && !Array.isArray(auth.allowedUsers)) {
    throw new Error('Auth enabled but allowedUsers must be an array.');
  }

  if (auth.authorizeUser !== undefined && typeof auth.authorizeUser !== 'function') {
    throw new Error('Auth enabled but authorizeUser must be a function.');
  }

  if (
    typeof auth.authorizeUser === 'function' &&
    Array.isArray(auth.allowedUsers) &&
    auth.allowedUsers.length > 0
  ) {
    throw new Error(
      'Auth enabled: cannot specify both authorizeUser and non-empty allowedUsers.'
    );
  }

  if (auth.allowedRedirectUris !== undefined && !Array.isArray(auth.allowedRedirectUris)) {
    throw new Error('Auth enabled but allowedRedirectUris must be an array.');
  }

  if (auth.trustedRedirectHosts !== undefined) {
    if (!Array.isArray(auth.trustedRedirectHosts)) {
      throw new Error('Auth enabled but trustedRedirectHosts must be an array.');
    }
    for (const host of auth.trustedRedirectHosts) {
      if (typeof host !== 'string' || !host.trim()) {
        throw new Error('Auth enabled but trustedRedirectHosts must contain non-empty strings.');
      }
    }
  }

  if (
    auth.allowAnyHttpsRedirect !== undefined &&
    typeof auth.allowAnyHttpsRedirect !== 'boolean'
  ) {
    throw new Error('Auth enabled but allowAnyHttpsRedirect must be a boolean.');
  }

  if (auth.googleExtraScopes !== undefined) {
    if (!Array.isArray(auth.googleExtraScopes)) {
      throw new Error('Auth enabled but googleExtraScopes must be an array.');
    }
    for (const scope of auth.googleExtraScopes) {
      if (typeof scope !== 'string' || !scope.trim()) {
        throw new Error('Auth enabled but googleExtraScopes must contain non-empty strings.');
      }
    }
    if (auth.googleExtraScopes.length > 0) {
      requireSecret(auth.idpTokenEncryptionKey, 'idpTokenEncryptionKey');
    }
  }

  normalizeAuthProviders(auth);
}

/**
 * Normalize ExpressMcp auth options into a providers map for AuthManager.
 * @param {Object} auth - options.auth from ExpressMcp constructor
 * @returns {{ providers: Object, enabledProviders: string[] }}
 */
export function normalizeAuthProviders(auth) {
  let providers = auth.providers;

  if (!providers && auth.clientId && auth.clientSecret) {
    const name = auth.provider || 'github';
    providers = {
      [name]: {
        clientId: auth.clientId,
        clientSecret: auth.clientSecret
      }
    };
  }

  if (!providers || typeof providers !== 'object') {
    throw new Error(
      'Auth enabled but no providers configured. Set auth.providers or auth.clientId/clientSecret.'
    );
  }

  const enabledProviders = [];

  for (const name of SUPPORTED_OAUTH_PROVIDERS) {
    const providerConfig = providers[name];
    if (!providerConfig) {
      continue;
    }

    const hasClientId =
      typeof providerConfig.clientId === 'string' && providerConfig.clientId.trim();
    const hasClientSecret =
      typeof providerConfig.clientSecret === 'string' &&
      providerConfig.clientSecret.trim();

    if (hasClientId && hasClientSecret) {
      enabledProviders.push(name);
      continue;
    }

    if (hasClientId || hasClientSecret) {
      const missing = hasClientId ? 'clientSecret' : 'clientId';
      throw new Error(
        `Auth enabled but ${name} ${missing} is missing or empty.`
      );
    }
  }

  if (enabledProviders.length === 0) {
    throw new Error(
      'Auth enabled but no valid OAuth provider credentials found in auth.providers'
    );
  }

  return { providers, enabledProviders };
}

/**
 * Build serverInfo.auth payload for MCP initialize response.
 * @param {string[]} enabledProviders
 * @returns {Object}
 */
export function authServerInfo(enabledProviders) {
  if (enabledProviders.length === 1) {
    return {
      required: true,
      provider: enabledProviders[0]
    };
  }
  return {
    required: true,
    providers: enabledProviders
  };
}
