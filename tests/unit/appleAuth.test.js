import { expect } from 'chai';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import timekeeper from 'timekeeper';
import { generateKeyPairSync } from 'crypto';
import { AuthManager, GOOGLE_CONTACTS_READONLY_SCOPE } from '../../src/classes/authManager.js';
import { normalizeAuthProviders } from '../../src/authConfig.js';
import { InMemoryStandaloneSessionStore } from '../../src/stores/inMemoryStandaloneSessionStore.js';
import { createTestAuthManager, createTestAuthMcp, TEST_AUTH } from '../authTestUtils.js';

const APPLE_ISSUER = 'https://appleid.apple.com';
const KEYS_URL = 'https://appleid.apple.com/auth/keys';
const TOKEN_URL = 'https://appleid.apple.com/auth/token';

const clientKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const appleKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

const APPLE = {
  clientId: 'com.example.web',
  teamId: 'TEAM123456',
  keyId: 'KEY1234567',
  privateKey: clientKeys.privateKey.export({ type: 'pkcs8', format: 'pem' })
};

const APPLE_JWK = {
  ...appleKeys.publicKey.export({ format: 'jwk' }),
  kid: 'apple-key-1',
  alg: 'RS256',
  use: 'sig'
};

function idToken(claims = {}, { key = appleKeys.privateKey, kid = 'apple-key-1', ...options } = {}) {
  // A claim set to undefined is left out of the token.
  const payload = JSON.parse(
    JSON.stringify({
      iss: APPLE_ISSUER,
      aud: APPLE.clientId,
      sub: '001.abc',
      email: 'person@example.com',
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 600,
      ...claims
    })
  );
  return jwt.sign(
    payload,
    key,
    { algorithm: 'RS256', keyid: kid, ...options }
  );
}

function appleManager(overrides = {}) {
  return createTestAuthManager({ providers: { apple: APPLE }, ...overrides });
}

function authApp(authManager) {
  const app = express();
  app.use(express.json());
  app.use('/mcp/auth', authManager.createAuthRouter());
  return app;
}

describe('Sign in with Apple', () => {
  const realFetch = global.fetch;
  let calls;
  let token;
  let keys;

  beforeEach(() => {
    calls = [];
    token = idToken();
    keys = [APPLE_JWK];
    global.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (url === TOKEN_URL) {
        return Response.json({ access_token: 'apple-access', id_token: token });
      }
      if (url === KEYS_URL) {
        return Response.json({ keys });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
  });

  afterEach(() => {
    global.fetch = realFetch;
    timekeeper.reset();
  });

  const keyFetches = () => calls.filter((call) => call.url === KEYS_URL).length;

  describe('provider enablement', () => {
    it('is enabled with all four credentials', () => {
      expect(appleManager().enabledProviders).to.deep.equal(['apple']);
      expect(normalizeAuthProviders({ providers: { apple: APPLE } }).enabledProviders)
        .to.deep.equal(['apple']);
    });

    it('is not enabled with none of them', () => {
      const empty = { clientId: '', teamId: '', keyId: '', privateKey: '' };
      const providers = { google: TEST_AUTH.google, apple: empty };
      expect(createTestAuthManager({ providers }).enabledProviders).to.deep.equal(['google']);
      expect(normalizeAuthProviders({ providers }).enabledProviders).to.deep.equal(['google']);
    });

    for (const field of Object.keys(APPLE)) {
      it(`throws naming ${field} when only that one is missing`, () => {
        const providers = { google: TEST_AUTH.google, apple: { ...APPLE, [field]: '' } };
        expect(() => createTestAuthManager({ providers }))
          .to.throw(`apple ${field} is missing or empty`);
        expect(() => normalizeAuthProviders({ providers }))
          .to.throw(`apple ${field} is missing or empty`);
      });
    }

    it('still skips partial GitHub credentials in the AuthManager constructor', () => {
      const providers = { github: { clientId: 'only-id' }, google: TEST_AUTH.google };
      expect(createTestAuthManager({ providers }).enabledProviders).to.deep.equal(['google']);
    });
  });

  describe('authorization', () => {
    it('builds the Apple authorization URL', () => {
      const url = new URL(appleManager().getAuthorizationUrl('apple', 'state-1'));
      expect(`${url.origin}${url.pathname}`).to.equal('https://appleid.apple.com/auth/authorize');
      expect(Object.fromEntries(url.searchParams)).to.deep.equal({
        client_id: APPLE.clientId,
        redirect_uri: TEST_AUTH.callbackUrl,
        scope: 'openid email',
        state: 'state-1',
        response_type: 'code',
        response_mode: 'form_post'
      });
    });

    it('appears in the login picker and GET /login/apple redirects to Apple', async () => {
      const app = authApp(appleManager({
        providers: { google: TEST_AUTH.google, apple: APPLE }
      }));
      const picker = await request(app).get('/mcp/auth/login');
      expect(picker.text).to.include('/mcp/auth/login/apple');
      expect(picker.text).to.include('Login with Apple');

      const login = await request(app).get('/mcp/auth/login/apple');
      expect(login.status).to.equal(302);
      expect(login.headers.location).to.match(/^https:\/\/appleid\.apple\.com\/auth\/authorize\?/);
    });
  });

  describe('client secret', () => {
    it('is a short-lived ES256 token signed with the private key', async () => {
      await appleManager().exchangeCodeForUser('apple', 'the-code');

      const body = new URLSearchParams(calls[0].init.body);
      expect(calls[0].url).to.equal(TOKEN_URL);
      expect(body.get('client_id')).to.equal(APPLE.clientId);
      expect(body.get('code')).to.equal('the-code');
      const { header, payload } = jwt.verify(body.get('client_secret'), clientKeys.publicKey, {
        algorithms: ['ES256'],
        complete: true
      });
      expect(header.kid).to.equal(APPLE.keyId);
      expect(payload.iss).to.equal(APPLE.teamId);
      expect(payload.sub).to.equal(APPLE.clientId);
      expect(payload.aud).to.equal(APPLE_ISSUER);
      expect(payload.exp - payload.iat).to.equal(300);
    });
  });

  describe('identity token', () => {
    const exchange = (authManager = appleManager()) =>
      authManager.exchangeCodeForUser('apple', 'the-code');

    async function rejects(pattern, authManager) {
      let error;
      try {
        await exchange(authManager);
      } catch (err) {
        error = err;
      }
      expect(error?.message).to.match(pattern);
    }

    it('builds the user from a valid token without a profile call', async () => {
      const { user } = await exchange();
      expect(user).to.deep.equal({
        sub: 'apple:001.abc',
        login: 'person@example.com',
        name: 'person@example.com',
        email: 'person@example.com',
        email_verified: true,
        provider: 'apple',
        is_private_email: false,
        avatarUrl: null
      });
      expect(calls.map((call) => call.url)).to.deep.equal([TOKEN_URL, KEYS_URL]);
    });

    it('carries email_verified and provider into the issued JWT', async () => {
      const authManager = appleManager();
      const { user } = await exchange(authManager);
      const payload = authManager.verifyJwt(authManager.issueJwt(user));
      expect(payload).to.include({
        sub: 'apple:001.abc',
        email: 'person@example.com',
        email_verified: true,
        provider: 'apple'
      });
    });

    for (const [claim, expected] of [[true, true], ['true', true], [false, false], ['false', false], [undefined, false]]) {
      it(`reads email_verified ${JSON.stringify(claim)} as ${expected}`, async () => {
        token = idToken({ email_verified: claim });
        const { user } = await exchange();
        expect(user.email_verified).to.equal(expected);
      });
    }

    for (const claim of [true, 'true']) {
      it(`flags a private relay address sent as ${JSON.stringify(claim)}`, async () => {
        token = idToken({ email: 'x1@privaterelay.appleid.com', is_private_email: claim });
        const { user } = await exchange();
        expect(user.is_private_email).to.equal(true);
      });
    }

    it('uses the subject as login and name when there is no email', async () => {
      token = idToken({ email: undefined, email_verified: undefined });
      const { user } = await exchange();
      expect(user).to.include({ login: '001.abc', name: '001.abc', email: null });
    });

    it('rejects a bad signature', async () => {
      token = idToken({}, { key: otherKeys.privateKey });
      await rejects(/invalid signature/);
    });

    it('rejects an algorithm other than RS256', async () => {
      token = idToken({}, { key: 'shared-secret', algorithm: 'HS256' });
      await rejects(/invalid algorithm/);
    });

    it('rejects the wrong issuer', async () => {
      token = idToken({ iss: 'https://issuer.example.com' });
      await rejects(/jwt issuer invalid/);
    });

    it('rejects the wrong audience', async () => {
      token = idToken({ aud: 'com.example.other' });
      await rejects(/jwt audience invalid/);
    });

    it('rejects an expired token', async () => {
      token = idToken({ exp: Math.floor(Date.now() / 1000) - 60 });
      await rejects(/jwt expired/);
    });

    it('rejects a token with no expiry', async () => {
      token = idToken({ exp: undefined });
      await rejects(/no expiry/);
    });

    it('rejects a token with no subject', async () => {
      token = idToken({ sub: undefined });
      await rejects(/no subject/);
    });

    it('rejects a response with no id_token', async () => {
      token = undefined;
      await rejects(/did not return an id_token/);
    });

    it('rejects when the keys cannot be fetched', async () => {
      const stub = global.fetch;
      global.fetch = async (url, init) =>
        url === KEYS_URL ? new Response('nope', { status: 503 }) : stub(url, init);
      await rejects(/signing keys fetch failed \(503\)/);
    });

    it('caches the keys for an hour', async () => {
      const authManager = appleManager();
      const start = Date.now();
      await exchange(authManager);
      await exchange(authManager);
      expect(keyFetches()).to.equal(1);

      timekeeper.freeze(start + 61 * 60 * 1000);
      token = idToken();
      await exchange(authManager);
      expect(keyFetches()).to.equal(2);
    });

    it('refetches once for an unknown key id', async () => {
      const authManager = appleManager();
      await exchange(authManager);

      keys = [APPLE_JWK, { ...APPLE_JWK, kid: 'apple-key-2' }];
      token = idToken({}, { kid: 'apple-key-2' });
      await exchange(authManager);
      expect(keyFetches()).to.equal(2);

      token = idToken({}, { kid: 'apple-key-9' });
      await rejects(/unknown key/, authManager);
      expect(keyFetches()).to.equal(3);
    });
  });

  describe('POST callback', () => {
    const target = (res) =>
      new URL(
        /content="0;url=([^"]*)"/.exec(res.text)[1].replace(/&amp;/g, '&'),
        'http://localhost:3000/mcp/auth/callback'
      );

    const post = (app, fields) =>
      request(app).post('/mcp/auth/callback').type('form').send(fields);

    const apps = {
      'createAuthRouter': () => authApp(appleManager()),
      'createAuthRouter behind a host body parser': () => {
        const app = express();
        app.use(express.urlencoded({ extended: false }));
        app.use('/mcp/auth', appleManager().createAuthRouter());
        return app;
      },
      'httpRouter': () => {
        const app = express();
        app.use(createTestAuthMcp({ providers: { apple: APPLE } }).httpRouter());
        return app;
      }
    };

    for (const [name, buildApp] of Object.entries(apps)) {
      describe(`with ${name}`, () => {
        it('forwards code and state to the GET callback and drops other fields', async () => {
          const res = await post(buildApp(), {
            code: 'c&1',
            state: 's=2',
            user: '{"name":{"firstName":"A"}}',
            id_token: 'posted-token'
          });
          expect(res.status).to.equal(200);
          expect(res.headers['cache-control']).to.equal('no-store');
          expect(res.headers['set-cookie']).to.equal(undefined);
          const url = target(res);
          expect(url.pathname).to.equal('/mcp/auth/callback');
          expect([...url.searchParams]).to.deep.equal([['code', 'c&1'], ['state', 's=2']]);
          expect(res.text).to.not.include('firstName');
          expect(res.text).to.not.include('posted-token');
          expect(calls).to.deep.equal([]);
        });

        it('forwards error and error_description without letting them into the markup', async () => {
          const res = await post(buildApp(), {
            error: '"><script>alert(1)</script>',
            error_description: '\'&<b>',
            state: 's'
          });
          expect(res.text).to.not.include('<script');
          expect(res.text).to.not.include('<b>');
          expect(target(res).searchParams.get('error')).to.equal('"><script>alert(1)</script>');
          expect(target(res).searchParams.get('error_description')).to.equal('\'&<b>');
        });

        it('rejects an oversized body', async () => {
          const res = await post(buildApp(), { code: 'x'.repeat(9000), state: 's' });
          expect(res.status).to.equal(413);
          expect(res.text).to.not.include('xxxx');
        });
      });
    }

    it('is not mounted when Apple is not enabled', async () => {
      const app = authApp(createTestAuthManager());
      const res = await post(app, { code: 'c', state: 's' });
      expect(res.status).to.equal(404);
    });

    it('completes a standalone sign-in through the GET callback', async () => {
      const issued = [];
      const authManager = appleManager({ onTokenIssued: (user) => issued.push(user) });
      const app = authApp(authManager);
      const created = await request(app).post('/mcp/auth/login-url').send({ provider: 'apple' });
      const state = created.body.session_id;

      const handOff = await post(app, { code: 'the-code', state });
      const url = target(handOff);
      const done = await request(app).get(`${url.pathname}${url.search}`);

      expect(done.status).to.equal(200);
      expect(issued[0].sub).to.equal('apple:001.abc');
      const { user } = await authManager.getVerifiedSession(state);
      expect(user).to.include({ provider: 'apple', email_verified: true });
    });

    it('lets the GET callback check the browser session cookie', async () => {
      const app = authApp(appleManager());
      const login = await request(app).get('/mcp/auth/login/apple');
      const state = new URL(login.headers.location).searchParams.get('state');

      const url = target(await post(app, { code: 'the-code', state }));
      // Passed by hand: the loopback test setup does not carry an agent's cookies.
      const done = await request(app)
        .get(`${url.pathname}${url.search}`)
        .set('Cookie', login.headers['set-cookie']);
      expect(done.status).to.equal(200);
      expect(done.text).to.include('Signed in via apple');

      const stranger = await request(app).get(`${url.pathname}${url.search}`);
      expect(stranger.status).to.equal(400);
    });
  });

  describe('POST login-url', () => {
    const app = () => authApp(appleManager({
      providers: { google: TEST_AUTH.google, apple: APPLE }
    }));

    for (const provider of ['github', 'nope', 7]) {
      it(`answers 400 for the provider ${JSON.stringify(provider)}`, async () => {
        const res = await request(app()).post('/mcp/auth/login-url').send({ provider });
        expect(res.status).to.equal(400);
        expect(res.body.error).to.equal('invalid_request');
      });
    }

    it('uses the named provider', async () => {
      const res = await request(app()).post('/mcp/auth/login-url').send({ provider: 'apple' });
      expect(res.body.login_url).to.include('/mcp/auth/login/apple?session_id=');
    });

    it('uses the first enabled provider when none is named', async () => {
      const res = await request(app()).post('/mcp/auth/login-url').send({});
      expect(res.body.login_url).to.include('/mcp/auth/login/google?session_id=');
    });
  });

  describe('Google-only features', () => {
    it('requires the google provider for extra scopes', () => {
      expect(() => new AuthManager({
        providers: { apple: APPLE },
        issuer: TEST_AUTH.issuer,
        sessionStore: new InMemoryStandaloneSessionStore(),
        googleExtraScopes: [GOOGLE_CONTACTS_READONLY_SCOPE],
        idpTokenEncryptionKey: 'test-idp-encryption-key-at-least-32!!'
      })).to.throw('googleExtraScopes requires the google OAuth provider');
    });

    it('refuses a Google grant URL without Google', async () => {
      let error;
      try {
        await appleManager().createGoogleGrantUrl({ scopes: [GOOGLE_CONTACTS_READONLY_SCOPE] });
      } catch (err) {
        error = err;
      }
      expect(error?.message).to.equal('google OAuth provider is not enabled');
    });
  });
});
