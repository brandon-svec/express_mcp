/**
 * Argument checks shared by the built-in session stores.
 */

/**
 * @param {unknown} value
 * @param {string} name
 */
export function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || !value) {
    throw new Error(`${name} is required`);
  }
}

/**
 * @param {unknown} ttlSeconds
 */
export function assertPositiveTtl(ttlSeconds) {
  if (typeof ttlSeconds !== 'number' || !(ttlSeconds > 0)) {
    throw new Error('ttlSeconds must be a positive number');
  }
}

/**
 * @param {unknown} client
 */
export function assertOAuthClientRecord(client) {
  if (!client || typeof client !== 'object') {
    throw new Error('Invalid OAuth client record');
  }
  if (typeof client.client_id !== 'string' || !client.client_id) {
    throw new Error('Invalid OAuth client record: missing client_id');
  }
  if (!Array.isArray(client.redirect_uris)) {
    throw new Error('Invalid OAuth client record: redirect_uris must be an array');
  }
}
