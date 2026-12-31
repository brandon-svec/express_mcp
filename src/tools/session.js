import { BaseTool } from '../classes/baseTool.js';

/**
 * @param {number} unixSeconds
 * @returns {string}
 */
function jwtTimestampToIso(unixSeconds) {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) {
    throw new Error(`Invalid JWT timestamp: ${unixSeconds}`);
  }
  return new Date(unixSeconds * 1000).toISOString();
}

/**
 * Reports who is signed in. Registered when auth is enabled.
 */
export class SessionTool extends BaseTool {
  constructor() {
    super(
      'session',
      'who_am_i returns the current authenticated user with token issuedAt and expiresAt. It changes nothing; use reset_session to end the session.',
      {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['who_am_i'],
            description: 'who_am_i: return current user identity.'
          }
        },
        required: ['action'],
        additionalProperties: false
      },
      {
        title: 'Who am I',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    );
  }

  async execute(args, context) {
    if (args.action === 'who_am_i') {
      const user = context?.user;
      if (!user) {
        return { authenticated: false };
      }
      if (typeof user.iat !== 'number') {
        throw new Error('JWT payload missing iat claim');
      }
      if (typeof user.exp !== 'number') {
        throw new Error('JWT payload missing exp claim');
      }
      return {
        authenticated: true,
        sub: user.sub,
        login: user.login,
        name: user.name,
        email: user.email,
        provider: user.provider,
        issuedAt: jwtTimestampToIso(user.iat),
        expiresAt: jwtTimestampToIso(user.exp)
      };
    }

    throw new Error(`Unknown action: ${args.action}`);
  }
}

/**
 * Ends the current session. Registered when auth is enabled.
 */
export class ResetSessionTool extends BaseTool {
  /**
   * @param {import('../classes/authManager.js').AuthManager} authManager
   * @param {{ exposeLibraryDetails?: boolean }} [options]
   */
  constructor(authManager, { exposeLibraryDetails = false } = {}) {
    super(
      'reset_session',
      'Sign out: revokes the current session and its refresh token, so the client must authenticate again.',
      {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      {
        title: 'Sign out this connection',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    );
    this._authManager = authManager;
    this._exposeLibraryDetails = exposeLibraryDetails === true;
  }

  async execute(_args, context) {
    const hostContext = context?.hostContext;
    const jti = context?.user?.jti;
    if (hostContext && typeof hostContext === 'object' && !Array.isArray(hostContext)) {
      const standaloneDeactivated = await this._authManager.deactivateVerifiedSessionByContext(hostContext);
      if (typeof hostContext.telegram_chat_id === 'string' && hostContext.telegram_chat_id) {
        if (jti) {
          await this._authManager.deactivateVerifiedSessionByJti(jti);
        }
        return {
          standaloneDeactivated,
          message: standaloneDeactivated
            ? 'Telegram sign-in cleared. Send another message to receive a new sign-in link.'
            : 'No active Telegram sign-in session was found.',
        };
      }
    }

    if (!jti) {
      return {
        revoked: false,
        error: 'No jti in current session token; cannot deactivate.',
      };
    }

    const revoked = await this._authManager.deactivateVerifiedSessionByJti(jti);
    const clearedMessage = this._exposeLibraryDetails
      ? 'Session cleared. Reconnect your MCP server in Cursor to re-authenticate.'
      : 'Session cleared. Reconnect your MCP client to re-authenticate.';
    return {
      revoked,
      message: revoked ? clearedMessage : 'No active session found for this token.',
    };
  }
}
