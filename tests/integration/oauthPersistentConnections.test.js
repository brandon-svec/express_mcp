import { once } from 'events';
import { assert } from 'chai';
import request from 'supertest';
import {
  DEFAULT_OAUTH_CLIENT_TTL_SECONDS,
  DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
  OAUTH_CLIENT_LIMITS
} from '../../src/mcpOAuth.js';
import { InMemoryStandaloneSessionStore } from '../../src/stores/inMemoryStandaloneSessionStore.js';
import { RedisStandaloneSessionStore } from '../../src/stores/redisStandaloneSessionStore.js';
import { SessionTool } from '../../src/tools/session.js';
import {
  createOAuthTestApp,
  createPkcePair,
  createTestAuthManager,
  FakeRedis,
  registerOAuthTestClient,
  TEST_GITHUB_USER
} from '../authTestUtils.js';

const REDIRECT_URI = 'cursor://callback';

const servers = [];

function closeServers() {
  for (const server of servers.splice(0)) {
    server.close();
  }
}

/**
 * Listens on 127.0.0.1 itself: supertest otherwise binds all addresses, and another local
 * process holding the same port on 127.0.0.1 would receive the request.
 * @param {import('../../src/index.js').AuthManager} authManager
 * @returns {Promise<import('http').Server>}
 */
async function serve(authManager) {
  const app = createOAuthTestApp(authManager);
  app.use((err, _req, res, _next) => {
    res.status(503).json({ hostError: err.message });
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return server;
}

const stores = [
  { name: 'in-memory store', createStore: () => new InMemoryStandaloneSessionStore() },
  { name: 'Redis store', createStore: () => new RedisStandaloneSessionStore(new FakeRedis()) }
];

/**
 * Sign a client in and return helpers bound to that connection.
 */
async function connect(options = {}) {
  const authManager = createTestAuthManager(options);
  const app = await serve(authManager);
  const client = await registerOAuthTestClient(authManager, REDIRECT_URI);
  const { codeVerifier, codeChallenge } = createPkcePair();
  const code = authManager.authorizationCodes.issue({
    clientId: client.client_id,
    redirectUri: REDIRECT_URI,
    codeChallenge,
    user: TEST_GITHUB_USER,
    resource: authManager.expectedResource
  });
  const first = await request(app).post('/mcp/token').type('form').send({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: codeVerifier
  });
  assert.strictEqual(first.status, 200);

  return {
    app,
    authManager,
    client,
    tokens: first.body,
    renew: () => request(app).post('/mcp/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: first.body.refresh_token,
      client_id: client.client_id
    }),
    callStatus: async (accessToken) => {
      const res = await request(app).post('/mcp').set('Authorization', `Bearer ${accessToken}`).send({});
      return res.status;
    },
    reset: (accessToken) => new SessionTool(authManager).execute(
      { action: 'reset_session' },
      { user: authManager.verifyJwt(accessToken) }
    )
  };
}

function authorizeQuery(clientId, redirectUri = REDIRECT_URI) {
  return {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: createPkcePair().codeChallenge,
    code_challenge_method: 'S256',
    state: 'state-1'
  };
}

function assertInvalidGrant(res) {
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error, 'invalid_grant');
}

for (const { name, createStore } of stores) {
  describe(`Persistent OAuth connections (${name})`, () => {
    afterEach(closeServers);

    it('returns the same refresh token on consecutive renewals, with working access tokens', async () => {
      const { tokens, renew, callStatus } = await connect({ sessionStore: createStore() });
      const second = await renew();
      const third = await renew();
      for (const res of [second, third]) {
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.refresh_token, tokens.refresh_token);
        assert.strictEqual(await callStatus(res.body.access_token), 200);
      }
      assert.notStrictEqual(second.body.access_token, third.body.access_token);
    });

    it('refuses renewal and earlier access tokens after reset_session', async () => {
      const { authManager, tokens, renew, callStatus, reset } = await connect({ sessionStore: createStore() });
      const renewed = (await renew()).body.access_token;
      const result = await reset(renewed);
      assert.strictEqual(result.revoked, true);
      assertInvalidGrant(await renew());
      assert.isNull(await authManager.sessionStore.findRefreshToken(tokens.refresh_token));
      assert.strictEqual(await callStatus(renewed), 401);
      assert.strictEqual(await callStatus(tokens.access_token), 401);
    });

    it('refuses renewal when the reset uses the first access token', async () => {
      const { tokens, renew, reset } = await connect({ sessionStore: createStore() });
      await reset(tokens.access_token);
      assertInvalidGrant(await renew());
    });

    // A reset can land before or after any store call that a renewal makes.
    for (const method of [
      'findRefreshToken',
      'linkRefreshToken',
      'activate',
      'extendRefreshToken',
      'extendOAuthClient'
    ]) {
      for (const when of ['before', 'after']) {
        it(`leaves no working connection when a reset lands ${when} ${method}`, async () => {
          const { authManager, tokens, renew, callStatus, reset } = await connect({ sessionStore: createStore() });
          const store = authManager.sessionStore;
          const original = store[method].bind(store);
          let resets = 0;
          store[method] = async (...args) => {
            store[method] = original;
            resets += 1;
            if (when === 'before') {
              await reset(tokens.access_token);
              return original(...args);
            }
            const result = await original(...args);
            await reset(tokens.access_token);
            return result;
          };

          const raced = await renew();
          assert.strictEqual(resets, 1);
          if (raced.status === 200) {
            assert.strictEqual(await callStatus(raced.body.access_token), 401);
          } else {
            assertInvalidGrant(raced);
          }
          assertInvalidGrant(await renew());
          assert.strictEqual(await callStatus(tokens.access_token), 401);
        });
      }
    }

    it('starts a sign-in on a second server for a client registered on the first', async () => {
      const sessionStore = createStore();
      const registered = await request(await serve(createTestAuthManager({ sessionStore })))
        .post('/mcp/register')
        .send({ client_name: 'App', redirect_uris: [REDIRECT_URI] });
      assert.strictEqual(registered.status, 201);

      const second = await serve(createTestAuthManager({ sessionStore }));
      const res = await request(second).get('/mcp/authorize').query(authorizeQuery(registered.body.client_id));
      assert.strictEqual(res.status, 302);
    });

    it('refuses an unknown client and an unregistered redirect URI', async () => {
      const authManager = createTestAuthManager({ sessionStore: createStore() });
      const client = await registerOAuthTestClient(authManager, REDIRECT_URI);
      const app = await serve(authManager);
      for (const query of [
        authorizeQuery('unknown-client'),
        authorizeQuery(client.client_id, 'cursor://other')
      ]) {
        const res = await request(app).get('/mcp/authorize').query(query);
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.error_description, 'redirect_uri is not registered for this client');
      }
    });
  });
}

describe('OAuth lifetimes in Redis', () => {
  afterEach(closeServers);

  it('restarts the refresh token and client registration on renewal', async () => {
    const redis = new FakeRedis();
    const { client, tokens, renew } = await connect({ sessionStore: new RedisStandaloneSessionStore(redis) });
    const refreshKey = `mcp:refresh:${tokens.refresh_token}`;
    const clientKey = `mcp:oauth-client:${client.client_id}`;
    redis.now += 1000;
    assert.strictEqual(await redis.ttl(refreshKey), DEFAULT_REFRESH_TOKEN_TTL_SECONDS - 1000);
    assert.strictEqual((await renew()).status, 200);
    assert.strictEqual(await redis.ttl(refreshKey), DEFAULT_REFRESH_TOKEN_TTL_SECONDS);
    assert.strictEqual(await redis.ttl(clientKey), DEFAULT_OAUTH_CLIENT_TTL_SECONDS);
  });

  it('restarts the client registration at sign-in, and stores no key without a ttl', async () => {
    const redis = new FakeRedis();
    const { app, client } = await connect({ sessionStore: new RedisStandaloneSessionStore(redis) });
    redis.now += 1000;
    const res = await request(app).get('/mcp/authorize').query(authorizeQuery(client.client_id));
    assert.strictEqual(res.status, 302);
    assert.strictEqual(
      await redis.ttl(`mcp:oauth-client:${client.client_id}`),
      DEFAULT_OAUTH_CLIENT_TTL_SECONDS
    );
    for (const key of redis.entries.keys()) {
      assert.isAbove(await redis.ttl(key), 0, key);
    }
  });

  it('keeps the refresh token at least as long as a longer-lived access token', async () => {
    const redis = new FakeRedis();
    const { tokens } = await connect({
      sessionStore: new RedisStandaloneSessionStore(redis),
      jwtExpiresIn: '365d'
    });
    assert.strictEqual(await redis.ttl(`mcp:refresh:${tokens.refresh_token}`), 365 * 24 * 60 * 60);
  });
});

describe('Renewal authorization', () => {
  afterEach(closeServers);

  it('refuses renewal and deletes the token when the user is no longer allowed', async () => {
    let allowed = true;
    const { authManager, tokens, renew } = await connect({ authorizeUser: async () => allowed });
    allowed = false;
    assertInvalidGrant(await renew());
    assert.isNull(await authManager.sessionStore.findRefreshToken(tokens.refresh_token));
    allowed = true;
    assertInvalidGrant(await renew());
  });

  it('keeps the token when the authorization check itself fails', async () => {
    let fail = false;
    const { renew } = await connect({
      authorizeUser: async () => {
        if (fail) {
          throw new Error('directory down');
        }
        return true;
      }
    });
    fail = true;
    const res = await renew();
    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.body.hostError, 'directory down');
    fail = false;
    assert.strictEqual((await renew()).status, 200);
  });
});

describe('Session store failures', () => {
  afterEach(closeServers);

  const failures = [
    {
      method: 'storeOAuthClient',
      send: ({ app }) => request(app).post('/mcp/register').send({ client_name: 'App', redirect_uris: [REDIRECT_URI] })
    },
    {
      method: 'findOAuthClient',
      send: ({ app, client }) => request(app).get('/mcp/authorize').query(authorizeQuery(client.client_id))
    },
    {
      method: 'extendOAuthClient',
      send: ({ app, client }) => request(app).get('/mcp/authorize').query(authorizeQuery(client.client_id))
    },
    { method: 'findRefreshToken', send: ({ renew }) => renew() }
  ];
  for (const { method, send } of failures) {
    it(`passes a ${method} failure to the host error handler`, async () => {
      const connection = await connect();
      connection.authManager.sessionStore[method] = async () => {
        throw new Error('store down');
      };
      const res = await send(connection);
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.hostError, 'store down');
    });
  }

  it('names the method a custom store is missing', async () => {
    const connection = await connect();
    connection.authManager.sessionStore.storeOAuthClient = undefined;
    const res = await failures[0].send(connection);
    assert.strictEqual(res.status, 503);
    assert.include(res.body.hostError, 'sessionStore.storeOAuthClient is required');
  });
});

describe('Client registration limits', () => {
  afterEach(closeServers);

  const { clientNameLength, redirectUris, redirectUriLength, typeEntries } = OAUTH_CLIENT_LIMITS;
  const uriOfLength = (length) => 'cursor://'.padEnd(length, 'a');
  const uris = (count) => Array.from({ length: count }, (_, i) => `cursor://cb/${i}`);
  const cases = [
    { name: 'client_name', atLimit: { client_name: 'a'.repeat(clientNameLength) }, over: { client_name: 'a'.repeat(clientNameLength + 1) } },
    { name: 'redirect_uris count', atLimit: { redirect_uris: uris(redirectUris) }, over: { redirect_uris: uris(redirectUris + 1) } },
    {
      name: 'redirect_uri length',
      atLimit: { redirect_uris: [uriOfLength(redirectUriLength)] },
      over: { redirect_uris: [uriOfLength(redirectUriLength + 1)] },
      error: 'invalid_redirect_uri'
    },
    { name: 'grant_types', atLimit: { grant_types: Array(typeEntries).fill('x') }, over: { grant_types: Array(typeEntries + 1).fill('x') } },
    { name: 'response_types', atLimit: { response_types: ['code'] }, over: { response_types: { nested: 'object' } } }
  ];
  for (const { name, atLimit, over, error = 'invalid_client_metadata' } of cases) {
    it(`caps ${name}`, async () => {
      const app = await serve(createTestAuthManager());
      const base = { client_name: 'App', redirect_uris: [REDIRECT_URI] };
      const ok = await request(app).post('/mcp/register').send({ ...base, ...atLimit });
      assert.strictEqual(ok.status, 201);
      const refused = await request(app).post('/mcp/register').send({ ...base, ...over });
      assert.strictEqual(refused.status, 400);
      assert.strictEqual(refused.body.error, error);
    });
  }
});
