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
 * Session management tool when auth is enabled.
 */
export class SessionTool extends BaseTool {
  /**
   * @param {import('../classes/authManager.js').AuthManager} authManager
   * @param {{ exposeLibraryDetails?: boolean }} [options]
   */
  constructor(authManager, { exposeLibraryDetails = false } = {}) {
    super(
      'session',
      'Session management: who_am_i returns the current authenticated user with token issuedAt and expiresAt; reset_session invalidates this token and forces re-authentication.',
      {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['who_am_i', 'reset_session'],
            description: 'who_am_i: return current user identity. reset_session: revoke this session and its refresh token.'
          }
        },
        required: ['action'],
        additionalProperties: false
      },
      {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    );
    this._authManager = authManager;
    this._exposeLibraryDetails = exposeLibraryDetails === true;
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

    if (args.action === 'reset_session') {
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

    throw new Error(`Unknown action: ${args.action}`);
  }
}
