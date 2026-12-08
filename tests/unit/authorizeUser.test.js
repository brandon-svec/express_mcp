import { expect } from 'chai';
import { validateAuthOptions } from '../../src/authConfig.js';
import { buildAuthOptions } from '../../src/buildAuthOptions.js';
import { AuthManager } from '../../src/classes/authManager.js';
import { InMemoryStandaloneSessionStore } from '../../src/stores/inMemoryStandaloneSessionStore.js';
import {
  ContextAuthRequiredError,
  ContextAuthForbiddenError
} from '../../src/stores/errors.js';

function baseAuthInput(overrides = {}) {
  return {
    enabled: true,
    baseUrl: 'https://example.com',
    callbackUrl: 'https://example.com/mcp/auth/callback',
    jwtSecret: 'a'.repeat(32),
    sessionSecret: 'b'.repeat(32),
    jwtExpiresIn: '1h',
    provider: 'google',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    sessionStore: new InMemoryStandaloneSessionStore(),
    ...overrides
  };
}

describe('authorizeUser hook and email_verified', () => {
  it('validateAuthOptions rejects non-function authorizeUser', () => {
    const auth = baseAuthInput({
      issuer: 'https://example.com/mcp',
      authorizeUser: 'not-a-function'
    });
    expect(() => validateAuthOptions(auth)).to.throw(
      'Auth enabled but authorizeUser must be a function.'
    );
  });

  it('validateAuthOptions rejects authorizeUser with non-empty allowedUsers', () => {
    const auth = baseAuthInput({
      issuer: 'https://example.com/mcp',
      allowedUsers: ['a@example.com'],
      authorizeUser: async () => true
    });
    expect(() => validateAuthOptions(auth)).to.throw(
      'Auth enabled: cannot specify both authorizeUser and non-empty allowedUsers.'
    );
  });

  it('buildAuthOptions forwards authorizeUser when allowedUsers is empty or omitted', () => {
    const fn = async () => true;
    const auth = buildAuthOptions(baseAuthInput({ authorizeUser: fn }));
    expect(auth.authorizeUser).to.equal(fn);
  });

  it('issueJwt includes email_verified boolean', () => {
    const manager = new AuthManager({
      providers: { google: { clientId: 'id', clientSecret: 'sec' } },
      callbackUrl: 'https://example.com/mcp/auth/callback',
      jwtSecret: 'a'.repeat(32),
      sessionSecret: 'b'.repeat(32),
      issuer: 'https://example.com/mcp',
      sessionStore: new InMemoryStandaloneSessionStore()
    });

    const verifiedPayload = manager.verifyJwt(
      manager.issueJwt({
        sub: 'google:123',
        login: 'u@example.com',
        name: 'User',
        email: 'u@example.com',
        email_verified: true,
        provider: 'google'
      })
    );
    expect(verifiedPayload.email_verified).to.equal(true);

    const unverifiedPayload = manager.verifyJwt(
      manager.issueJwt({
        sub: 'gh:456',
        login: 'octocat',
        name: 'Octocat',
        email: 'octo@example.com',
        provider: 'github'
      })
    );
    expect(unverifiedPayload.email_verified).to.equal(false);
  });

  it('authorizeMiddleware enforces async authorizeUser and fails closed on errors', async () => {
    let decision = true;
    const manager = new AuthManager({
      providers: { google: { clientId: 'id', clientSecret: 'sec' } },
      callbackUrl: 'https://example.com/mcp/auth/callback',
      jwtSecret: 'a'.repeat(32),
      sessionSecret: 'b'.repeat(32),
      issuer: 'https://example.com/mcp',
      sessionStore: new InMemoryStandaloneSessionStore(),
      authorizeUser: async () => decision
    });

    const middleware = manager.authorizeMiddleware();

    // Allowed
    let nextArg;
    await middleware(
      { mcpUser: { sub: 'google:1', email: 'a@example.com' } },
      { status() { throw new Error('should not send status'); } },
      (err) => { nextArg = err; }
    );
    expect(nextArg).to.equal(undefined);

    // Denied (false)
    decision = false;
    let statusCode;
    let body;
    await middleware(
      { mcpUser: { sub: 'google:1', email: 'a@example.com' } },
      {
        status(code) {
          statusCode = code;
          return { json(payload) { body = payload; } };
        }
      },
      () => { throw new Error('should not call next'); }
    );
    expect(statusCode).to.equal(403);
    expect(body).to.deep.equal({ error: 'forbidden', message: 'User not authorized' });

    // Non-boolean return (e.g. undefined) must fail closed
    decision = undefined;
    statusCode = null;
    await middleware(
      { mcpUser: { sub: 'google:1', email: 'a@example.com' } },
      {
        status(code) {
          statusCode = code;
          return { json(payload) { body = payload; } };
        }
      },
      () => { throw new Error('should not call next'); }
    );
    expect(statusCode).to.equal(403);

    // Thrown error forwards to next(err)
    decision = true;
    const boomManager = new AuthManager({
      providers: { google: { clientId: 'id', clientSecret: 'sec' } },
      callbackUrl: 'https://example.com/mcp/auth/callback',
      jwtSecret: 'a'.repeat(32),
      sessionSecret: 'b'.repeat(32),
      issuer: 'https://example.com/mcp',
      sessionStore: new InMemoryStandaloneSessionStore(),
      authorizeUser: async () => { throw new Error('db down'); }
    });
    let forwardedErr;
    await boomManager.authorizeMiddleware()(
      { mcpUser: { sub: 'google:1' } },
      {},
      (err) => { forwardedErr = err; }
    );
    expect(forwardedErr).to.be.an('error');
    expect(forwardedErr.message).to.equal('db down');
  });

  it('getVerifiedSession and getVerifiedSessionByContext reject revoked users', async () => {
    let allowed = true;
    const sessionStore = new InMemoryStandaloneSessionStore();
    const manager = new AuthManager({
      providers: { google: { clientId: 'id', clientSecret: 'sec' } },
      callbackUrl: 'https://example.com/mcp/auth/callback',
      jwtSecret: 'a'.repeat(32),
      sessionSecret: 'b'.repeat(32),
      issuer: 'https://example.com/mcp',
      sessionStore,
      authorizeUser: async () => allowed
    });

    const sessionId = '11111111-1111-4111-8111-111111111111';
    await sessionStore.activate(
      sessionId,
      { sub: 'google:1', email: 'a@example.com', email_verified: true },
      3600,
      { web_session: 'nonce-1' }
    );

    const active = await manager.getVerifiedSession(sessionId);
    expect(active.user.sub).to.equal('google:1');

    const byCtx = await manager.getVerifiedSessionByContext({ web_session: 'nonce-1' });
    expect(byCtx.user.sub).to.equal('google:1');

    // Revoke user
    allowed = false;
    let err1;
    try {
      await manager.getVerifiedSession(sessionId);
    } catch (e) {
      err1 = e;
    }
    expect(err1?.name).to.equal('ContextAuthForbiddenError');
    expect(err1).to.be.instanceOf(ContextAuthRequiredError);
    expect(err1).to.be.instanceOf(ContextAuthForbiddenError);
    expect(err1?.message).to.equal('User is no longer authorized');

    let err2;
    try {
      await manager.getVerifiedSessionByContext({ web_session: 'nonce-1' });
    } catch (e) {
      err2 = e;
    }
    expect(err2?.name).to.equal('ContextAuthForbiddenError');
    expect(err2).to.be.instanceOf(ContextAuthRequiredError);
    expect(err2).to.be.instanceOf(ContextAuthForbiddenError);
    expect(err2?.message).to.equal('User is no longer authorized');
  });
});
