import { normalizeAppend, normalizeHistoryLimits } from './historyStore.js';

/**
 * Redis-backed conversation history. Each conversation is one list with one JSON
 * entry per turn: `{ recordedAt: <epoch ms>, contents, toolNames }` (`toolNames`
 * is required on stored rows; omitted `toolNames` is invalid, unlike
 * `InMemoryHistoryStore.getTurns`). The list expires a full window after its
 * last append, and turns older than the window are dropped on read. Without
 * `maxTurns`, `append` only refreshes the key TTL: an active conversation that
 * writes at least once per window never expires, the list grows without bound,
 * and every `LRANGE 0 -1` gets slower even though `getTurns` filters expired
 * rows. Prefer `maxTurns` for long-lived conversations. Redis errors reach the
 * caller; there is no in-memory fallback.
 */
export class RedisHistoryStore {
  /**
   * @param {{
   *   redis: import('ioredis').Redis,
   *   keyPrefix?: string,
   *   windowMinutes: number,
   *   maxTurns?: number,
   *   redisKey?: (historyKey: string) => string,
   * }} options
   *   Provide `keyPrefix` and/or `redisKey`. `redisKey` returns the exact Redis
   *   key for a history key and takes precedence when both are set. Without
   *   `redisKey` the key is `keyPrefix` followed by the history key.
   */
  constructor (options = {}) {
    const { redis, keyPrefix, redisKey } = options;
    if (!redis) {
      throw new Error('redis client is required for RedisHistoryStore');
    }
    if (redisKey !== undefined && typeof redisKey !== 'function') {
      throw new Error('redisKey must be a function when provided');
    }
    const hasPrefix = typeof keyPrefix === 'string' && keyPrefix.length > 0;
    if (!hasPrefix && redisKey === undefined) {
      throw new Error('keyPrefix or redisKey is required for RedisHistoryStore');
    }
    const { windowMinutes, maxTurns } = normalizeHistoryLimits(options);
    this.windowMinutes = windowMinutes;
    this.maxTurns = maxTurns;
    this.keyPrefix = hasPrefix ? keyPrefix : '';
    this._redis = redis;
    this._redisKey = redisKey ?? null;
  }

  /**
   * @param {string} key
   * @returns {string}
   * @private
   */
  _keyFor (key) {
    if (typeof key !== 'string' || !key) {
      throw new Error('history key is required');
    }
    if (!this._redisKey) {
      return `${this.keyPrefix}${key}`;
    }
    const redisKey = this._redisKey(key);
    if (typeof redisKey !== 'string' || !redisKey) {
      throw new Error('redisKey must return a non-empty string');
    }
    return redisKey;
  }

  /**
   * @param {string} key
   * @returns {Promise<Array<Object>>} flattened contents, oldest first
   */
  async get (key) {
    const turns = await this.getTurns(key);
    return turns.flatMap((turn) => turn.contents);
  }

  /**
   * Turns inside the window, oldest first. Each call returns new objects.
   *
   * @param {string} key
   * @returns {Promise<Array<{ recordedAt: Date, contents: Array<Object>, toolNames: string[] }>>}
   */
  async getTurns (key) {
    const redisKey = this._keyFor(key);
    const rows = await this._redis.lrange(redisKey, 0, -1);
    const cutoff = Date.now() - this._windowMs();
    const turns = rows
      .map((row) => parseTurn(row, redisKey))
      .filter((turn) => turn.recordedAt.getTime() >= cutoff);
    return this.maxTurns === null ? turns : turns.slice(-this.maxTurns);
  }

  /**
   * @param {string} key
   * @param {Array<Object>} contents
   * @param {{ recordedAt?: Date|number, toolNames?: string[] }} [options]
   * @returns {Promise<void>}
   */
  async append (key, contents, options = {}) {
    const { recordedAt, toolNames } = normalizeAppend(key, contents, options);
    const redisKey = this._keyFor(key);
    const multi = this._redis.multi()
      .rpush(redisKey, JSON.stringify({ recordedAt: recordedAt.getTime(), contents, toolNames }));
    if (this.maxTurns !== null) {
      multi.ltrim(redisKey, -this.maxTurns, -1);
    }
    const results = await multi.pexpire(redisKey, this._windowMs()).exec();
    if (!results) {
      throw new Error(`History transaction was aborted for ${redisKey}`);
    }
    const failed = results.find(([err]) => err);
    if (failed) {
      throw failed[0];
    }
  }

  /**
   * Delete one conversation. Clearing every conversation is not supported:
   * a custom `redisKey` leaves no prefix to find them by.
   *
   * @param {string} key
   * @returns {Promise<void>}
   */
  async clear (key) {
    await this._redis.del(this._keyFor(key));
  }

  /**
   * @returns {number}
   * @private
   */
  _windowMs () {
    return this.windowMinutes * 60 * 1000;
  }
}

/**
 * @param {string} row
 * @param {string} redisKey
 * @returns {{ recordedAt: Date, contents: Array<Object>, toolNames: string[] }}
 *   `toolNames` must be present on the JSON row (an empty array is valid).
 */
function parseTurn (row, redisKey) {
  const turn = JSON.parse(row);
  if (!turn || !Number.isFinite(turn.recordedAt) || !Array.isArray(turn.contents) || !Array.isArray(turn.toolNames)) {
    throw new Error(`Invalid history turn in ${redisKey}`);
  }
  return {
    recordedAt: new Date(turn.recordedAt),
    contents: turn.contents,
    toolNames: turn.toolNames,
  };
}
