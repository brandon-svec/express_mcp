import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import express from 'express';
import request from 'supertest';
import { ExpressMcp } from '../../src/index.js';
import {
  createInitializeRequest,
  getTestExpressMcpOptions,
  mcpPost
} from '../config.js';
import {
  createTestAuthMcp,
  TEST_AUTH
} from '../authTestUtils.js';

const packageVersion = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
).version;

const DETAILED_REDIRECT_ERROR =
  'redirect_uris must be loopback http(s), a private-use URI scheme, an https host in the trusted agent list, or listed in auth.allowedRedirectUris (set auth.allowAnyHttpsRedirect to accept any https)';

function mount (expressMcp) {
  const app = express();
  app.use(expressMcp.httpRouter());
  return app;
}

function createApp ({ exposeLibraryDetails, auth } = {}) {
  return mount(createTestAuthMcp(auth, { exposeLibraryDetails }));
}

async function serverInfo (options) {
  const app = express();
  app.use(express.json());
  app.use(new ExpressMcp(getTestExpressMcpOptions(options)).httpRouter());
  const res = await mcpPost(request(app)).send(createInitializeRequest(1));
  assert.equal(res.status, 200);
  return res.body.result.serverInfo;
}

describe('exposeLibraryDetails over HTTP', () => {
  const cases = [
    {
      exposeLibraryDetails: undefined,
      info: { name: 'mcp-server', version: '0.0.0' },
      redirectError: 'One or more redirect_uris are not allowed by server policy',
      grantStatus: 404
    },
    {
      exposeLibraryDetails: false,
      info: { name: 'mcp-server', version: '0.0.0' },
      redirectError: 'One or more redirect_uris are not allowed by server policy',
      grantStatus: 404
    },
    {
      exposeLibraryDetails: true,
      info: { name: '@express-mcp/express-mcp', version: packageVersion },
      redirectError: DETAILED_REDIRECT_ERROR,
      grantStatus: 400
    }
  ];

  for (const { exposeLibraryDetails, info, redirectError, grantStatus } of cases) {
    describe(`when ${exposeLibraryDetails}`, () => {
      const options = exposeLibraryDetails === undefined ? {} : { exposeLibraryDetails };

      it('reports the default serverInfo', async () => {
        assert.deepEqual(await serverInfo(options), info);
      });

      it('reports the host name and version when given', async () => {
        assert.deepEqual(
          await serverInfo({ ...options, name: 'my-service', version: '9.8.7' }),
          { name: 'my-service', version: '9.8.7' }
        );
      });

      it('describes a rejected redirect_uri', async () => {
        const res = await request(createApp({ exposeLibraryDetails }))
          .post(`${TEST_AUTH.resourcePath}/register`)
          .send({ client_name: 'client', redirect_uris: ['https://untrusted.example/cb'] });

        assert.equal(res.status, 400);
        assert.deepEqual(res.body, {
          error: 'invalid_redirect_uri',
          error_description: redirectError
        });
      });

      it(`answers google-grant-url without extra scopes with ${grantStatus}`, async () => {
        const res = await request(createApp({ exposeLibraryDetails }))
          .post(`${TEST_AUTH.resourcePath}/auth/google-grant-url`)
          .send({});

        assert.equal(res.status, grantStatus);
      });

      it('mounts google-grant-url when extra scopes are configured', async () => {
        const app = createApp({
          exposeLibraryDetails,
          auth: {
            providers: { google: TEST_AUTH.google },
            provider: undefined,
            clientId: undefined,
            clientSecret: undefined,
            googleExtraScopes: ['https://www.googleapis.com/auth/contacts.readonly'],
            idpTokenEncryptionKey: 'test-idp-encryption-key-32-chars!!'
          }
        });
        const res = await request(app)
          .post(`${TEST_AUTH.resourcePath}/auth/google-grant-url`)
          .send({});

        assert.equal(res.status, 400);
        assert.equal(res.body.error, 'invalid_request');
      });
    });
  }

  it('passes the setting through to the custom-scheme completion page', () => {
    for (const exposeLibraryDetails of [false, true]) {
      const expressMcp = createTestAuthMcp({}, { exposeLibraryDetails });
      const html = expressMcp.authManager._renderCustomSchemeOAuthCompletePage('cursor://callback?code=x');
      assert.equal(html.includes('return to Cursor'), exposeLibraryDetails);
    }
  });
});
