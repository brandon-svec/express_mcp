import {
  isInitializeRequest,
  isJSONRPCNotification,
  isJSONRPCRequest
} from '@modelcontextprotocol/sdk/types.js';

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {string[]}
 */
function requireToolNames(value, field) {
  if (!Array.isArray(value)) {
    throw new Error(`publicAccess.${field} must be an array of tool names`);
  }
  for (const name of value) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error(`publicAccess.${field} entries must be non-empty strings`);
    }
  }
  return [...value];
}

/**
 * Validate the `publicAccess` option. Whether the tools exist is checked later, because tools are
 * registered after construction.
 * @param {unknown} publicAccess
 * @param {{ authEnabled: boolean }} options
 * @returns {{ tools: string[], listTools: string[] }|null} A copy, or null when the option is absent
 */
export function normalizePublicAccess(publicAccess, { authEnabled }) {
  if (publicAccess === undefined) {
    return null;
  }
  if (publicAccess === null || typeof publicAccess !== 'object' || Array.isArray(publicAccess)) {
    throw new Error('publicAccess must be an object with tools and listTools when provided');
  }
  if (!authEnabled) {
    throw new Error('publicAccess requires auth.enabled: true (without auth every tool is already public)');
  }
  const tools = requireToolNames(publicAccess.tools, 'tools');
  const listTools = requireToolNames(publicAccess.listTools, 'listTools');
  if (listTools.length === 0) {
    throw new Error('publicAccess.listTools must name at least one tool');
  }
  const unlisted = tools.filter((name) => !listTools.includes(name));
  if (unlisted.length > 0) {
    throw new Error(`publicAccess.tools must also be in publicAccess.listTools: ${unlisted.join(', ')}`);
  }
  return { tools, listTools };
}

/**
 * Whether a request carries neither a token nor a session id. A header that is present but empty
 * still counts as present, so it is refused by the Bearer middleware.
 * @param {import('express').Request} req
 * @returns {boolean}
 */
export function isAnonymousRequest(req) {
  return req.headers.authorization === undefined && req.headers['mcp-session-id'] === undefined;
}

/**
 * @param {unknown} message
 * @param {(toolName: string) => boolean} isPublicTool
 * @returns {boolean}
 */
function isPublicMessage(message, isPublicTool) {
  if (isJSONRPCNotification(message)) {
    return message.method.startsWith('notifications/');
  }
  if (!isJSONRPCRequest(message)) {
    return false;
  }
  switch (message.method) {
    case 'initialize':
      return isInitializeRequest(message);
    case 'ping':
    case 'tools/list':
      return true;
    case 'tools/call':
      return typeof message.params?.name === 'string' && isPublicTool(message.params.name);
    default:
      return false;
  }
}

/**
 * Whether every message in a JSON-RPC body may be served without sign-in.
 * @param {unknown} body - Parsed request body
 * @param {(toolName: string) => boolean} isPublicTool
 * @returns {boolean}
 */
export function isPublicBody(body, isPublicTool) {
  const messages = Array.isArray(body) ? body : [body];
  return messages.length > 0 && messages.every((message) => isPublicMessage(message, isPublicTool));
}

/**
 * @param {unknown} body - Parsed request body
 * @returns {boolean}
 */
export function hasInitialize(body) {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((message) => message?.method === 'initialize');
}
