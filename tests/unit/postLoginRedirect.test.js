import { expect } from 'chai';
import request from 'supertest';
import express from 'express';
import { GOOGLE_CONTACTS_READONLY_SCOPE } from '../../src/classes/authManager.js';
import { createTestAuthManager, mockExchangeCodeForUser, TEST_AUTH } from '../authTestUtils.js';
import { InMemoryStandaloneSessionStore } from '../../src/stores/inMemoryStandaloneSessionStore.js';

function makeLogger() {
  const errors = [];
  return {
    errors,
    info() {},
    warn() {},
    debug() {},
    error(...args) {
      errors.push(args);
    }
  };
}

function setup(postLoginRedirectUrl) {
  const logger = makeLogger();
  const authManager = createTestAuthManager({
    sessionStore: new InMemoryStandaloneSessionStore(),
    postLoginRedirectUrl,
    logger
  });
  mockExchangeCodeForUser(authManager);
  const app = express();
  app.use(express.json());
  app.use('/mcp/auth', authManager.createAuthRouter());
  return { app, authManager, logger };
}

async function signIn(app, authManager, context) {
  const created = await request(app).post('/mcp/auth/login-url').send({ context });
  const sessionId = created.body.session_id;
  const loginRes = await request(app)
    .get(`/mcp/auth/login/github?session_id=${sessionId}`)
    .redirects(0);
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  return request(app).get('/mcp/auth/callback').query({ code: 'c', state }).redirects(0);
}

describe('postLoginRedirectUrl', () => {
  it('string behaves as before', async () => {
    const { app, authManager } = setup('https://t.me/bot');
    const res = await signIn(app, authManager, { telegram_chat_id: '1' });
    expect(res.status).to.equal(302);
    expect(res.headers.location).to.equal('https://t.me/bot');
  });

  it('relative string is redirected to unchanged (0.20.0 behavior)', async () => {
    const { app, authManager } = setup('/auth/complete');
    const res = await signIn(app, authManager, { a: '1' });
    expect(res.status).to.equal(302);
    expect(res.headers.location).to.equal('/auth/complete');
  });

  it('function may return a same-site path', async () => {
    const { app, authManager } = setup(() => '/done');
    const res = await signIn(app, authManager, { a: '1' });
    expect(res.status).to.equal(302);
    expect(res.headers.location).to.equal('/done');
  });

  it('function receives user and context; result is used (async ok)', async () => {
    const calls = [];
    const { app, authManager } = setup(async (user, context) => {
      calls.push({ user, context });
      return context.telegram_chat_id ? 'https://t.me/bot' : 'https://example.com/done';
    });
    const res = await signIn(app, authManager, { telegram_chat_id: '1' });
    expect(res.status).to.equal(302);
    expect(res.headers.location).to.equal('https://t.me/bot');
    expect(calls).to.have.length(1);
    expect(calls[0].user.email).to.equal('test@example.com');
    expect(calls[0].context).to.deep.equal({ telegram_chat_id: '1' });

    const res2 = await signIn(app, authManager, { discord_user_id: '9' });
    expect(res2.headers.location).to.equal('https://example.com/done');
  });

  it('function is called after onTokenIssued', async () => {
    const order = [];
    const logger = makeLogger();
    const authManager = createTestAuthManager({
      logger,
      onTokenIssued: async () => order.push('token'),
      postLoginRedirectUrl: () => {
        order.push('redirect');
        return 'https://example.com/x';
      }
    });
    mockExchangeCodeForUser(authManager);
    const app = express();
    app.use(express.json());
    app.use('/mcp/auth', authManager.createAuthRouter());
    await signIn(app, authManager, { a: '1' });
    expect(order).to.deep.equal(['token', 'redirect']);
  });

  it('Google-grant redirect uses the function with the pending context', async () => {
    let seen;
    const logger = makeLogger();
    const authManager = createTestAuthManager({
      logger,
      providers: { google: TEST_AUTH.google },
      googleExtraScopes: [GOOGLE_CONTACTS_READONLY_SCOPE],
      idpTokenEncryptionKey: 'k'.repeat(32),
      postLoginRedirectUrl: (user, context) => {
        seen = { user, context };
        return 'https://t.me/grant_bot';
      }
    });
    authManager.exchangeCodeForUser = async () => ({
      user: { sub: 'google:1', email: 'test@example.com', login: 'test' },
      tokenResponse: { access_token: 't' }
    });
    authManager.persistGoogleIdpGrant = async () => {};
    const app = express();
    app.use(express.json());
    app.use('/mcp/auth', authManager.createAuthRouter());

    const callback = async () => {
      const grant = await authManager.createGoogleGrantUrl({
        scopes: [GOOGLE_CONTACTS_READONLY_SCOPE],
        context: { telegram_chat_id: '7' }
      });
      const loginRes = await request(app)
        .get(`/mcp/auth/login/google?session_id=${grant.session_id}`)
        .redirects(0);
      const state = new URL(loginRes.headers.location).searchParams.get('state');
      return request(app).get('/mcp/auth/callback').query({ code: 'c', state }).redirects(0);
    };

    const res = await callback();
    expect(res.status).to.equal(302);
    expect(res.headers.location).to.equal('https://t.me/grant_bot');
    expect(seen.user.sub).to.equal('google:1');
    expect(seen.context).to.deep.equal({ telegram_chat_id: '7' });

    authManager.postLoginRedirectUrl = () => '';
    const r2 = await callback();
    expect(r2.status).to.equal(500);
    expect(r2.text).to.include('Authentication failed');
    expect(logger.errors.length).to.be.greaterThan(0);
  });

  for (const [label, value] of [
    ['empty string', ''],
    ['null', null],
    ['non-URL', 'not a url'],
    ['protocol-relative //evil.com', '//evil.com'],
    ['backslash /\\evil.com', '/\\evil.com'],
    ['non-http scheme', 'javascript:alert(1)'],
    ['non-string', 42],
    ['throw', () => {
      throw new Error('boom');
    }]
  ]) {
    it(`function returning/throwing ${label} gives the failure page and logs`, async () => {
      const fn = typeof value === 'function' ? value : () => value;
      const { app, authManager, logger } = setup(fn);
      const res = await signIn(app, authManager, { telegram_chat_id: '1' });
      expect(res.status).to.equal(500);
      expect(res.headers.location).to.equal(undefined);
      expect(res.text).to.include('Authentication failed');
      expect(logger.errors.length).to.be.greaterThan(0);
    });
  }

  it('constructor throws for a non-string, non-function option', () => {
    expect(() => createTestAuthManager({ postLoginRedirectUrl: 5 })).to.throw(
      /postLoginRedirectUrl must be a string or a function/
    );
  });
});
