import { assert } from 'chai';
import { ExpressMcp } from '../../src/index.js';
import { KnowledgeBaseGetTool } from '../../src/tools/knowledgeBase.js';
import { SessionTool } from '../../src/tools/session.js';
import { getTestExpressMcpOptions } from '../config.js';
import { createTestAuthManager, silentTestLogger } from '../authTestUtils.js';

const flagCases = [
  { label: 'omitted', options: undefined, exposed: false },
  { label: 'false', options: { exposeLibraryDetails: false }, exposed: false },
  { label: 'true', options: { exposeLibraryDetails: true }, exposed: true }
];

describe('exposeLibraryDetails and version options', () => {
  for (const value of ['true', 1, null, {}]) {
    it(`rejects exposeLibraryDetails ${JSON.stringify(value)}`, () => {
      assert.throws(
        () => new ExpressMcp(getTestExpressMcpOptions({ exposeLibraryDetails: value })),
        'exposeLibraryDetails must be a boolean when provided'
      );
    });
  }

  for (const value of ['', '   ', 1, null, {}]) {
    it(`rejects version ${JSON.stringify(value)}`, () => {
      assert.throws(
        () => new ExpressMcp(getTestExpressMcpOptions({ version: value })),
        'version must be a non-empty string when provided'
      );
    });
  }

  for (const { label, options, exposed } of flagCases) {
    describe(`when ${label}`, () => {
      it('sets the kb_get id description', () => {
        const tool = new KnowledgeBaseGetTool({}, options);
        assert.equal(
          tool.inputSchema.properties.id.description,
          exposed
            ? 'Document ID, or kb://{namespace}/{id} resource URI from the Turn-0 playbook directory'
            : 'Document ID or resource URI'
        );
      });

      it('sets the reset_session message', async () => {
        const tool = new SessionTool(
          { deactivateVerifiedSessionByJti: async () => true },
          options
        );
        const result = await tool.execute({ action: 'reset_session' }, { user: { jti: 'j1' } });
        assert.equal(
          result.message,
          exposed
            ? 'Session cleared. Reconnect your MCP server in Cursor to re-authenticate.'
            : 'Session cleared. Reconnect your MCP client to re-authenticate.'
        );
      });

      it('sets the identity provider User-Agent on both profile requests', async () => {
        const manager = createTestAuthManager(options);
        const originalFetch = globalThis.fetch;
        const userAgents = [];
        globalThis.fetch = async (url, init) => {
          userAgents.push(init.headers['User-Agent']);
          const body = userAgents.length === 1
            ? { id: 1 }
            : [{ email: 'a@example.com', primary: true, verified: true }];
          return { ok: true, json: async () => body };
        };
        try {
          await manager._fetchUserProfile('github', 'token');
        } finally {
          globalThis.fetch = originalFetch;
        }
        const expected = exposed ? 'express-mcp-auth' : 'mcp-oauth-client';
        assert.deepEqual(userAgents, [expected, expected]);
      });

      it('words all three strings on the custom-scheme completion page', () => {
        const html = createTestAuthManager({ ...options, logger: silentTestLogger })
          ._renderCustomSchemeOAuthCompletePage('myapp://callback?code=x');
        const [returnTo, opening] = exposed
          ? ['Cursor', 'Cursor']
          : ['your application', 'application'];
        assert.include(html, `Authentication complete. Return to ${returnTo}.`);
        assert.include(html, `Opening ${opening}…`);
        assert.include(html, `You can close this tab and return to ${returnTo}.`);
        assert.equal(html.includes('Cursor'), exposed);
      });
    });
  }
});
