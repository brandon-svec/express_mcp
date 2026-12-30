import { once } from 'events';
import { assert } from 'chai';
import request from 'supertest';
import express from 'express';
import { ExpressMcp } from '../../src/index.js';
import { InMemoryStandaloneSessionStore } from '../../src/stores/inMemoryStandaloneSessionStore.js';
import {
  createToolCallRequest,
  getTestExpressMcpOptions,
  MCP_SESSION_ID_HEADER,
  createMcpSession,
  mcpPostWithSession
} from '../config.js';
import {
  createTestAuthMcp,
  issueTestJwtWithSession,
  TEST_GITHUB_USER
} from '../authTestUtils.js';
import { HelloTool } from '../testUtils.js';

const OTHER_USER = {
  ...TEST_GITHUB_USER,
  sub: 'gh:2',
  email: 'other@example.com',
  login: 'other-user'
};

describe('MCP transport session ownership', () => {
  const servers = [];

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
  });

  /**
   * Listens on 127.0.0.1 itself: supertest otherwise binds all addresses, and another
   * local process holding the same port on 127.0.0.1 would receive the request.
   *
   * @param {ExpressMcp} expressMcp
   * @returns {Promise<import('http').Server>}
   */
  async function mount(expressMcp) {
    expressMcp.registerTool(new HelloTool());
    const app = express();
    app.use(express.json());
    app.use('/mcp', expressMcp.router());
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return server;
  }

  /**
   * One auth-enabled server with a live session owned by the first user.
   */
  async function startOwnedSession() {
    const sessionStore = new InMemoryStandaloneSessionStore();
    const expressMcp = createTestAuthMcp({ sessionStore });
    const app = await mount(expressMcp);
    const ownerToken = await issueTestJwtWithSession(expressMcp.authManager, TEST_GITHUB_USER);
    const otherToken = await issueTestJwtWithSession(expressMcp.authManager, OTHER_USER);
    const owner = `Bearer ${ownerToken}`;
    const other = `Bearer ${otherToken}`;
    const sessionId = await createMcpSession(request(app), '/mcp', { authorization: owner });
    return { app, sessionStore, owner, other, sessionId };
  }

  /**
   * @param {import('http').Server} app
   * @param {string} sessionId
   * @param {string} [authorization]
   */
  function callHello(app, sessionId, authorization) {
    const req = mcpPostWithSession(request(app), sessionId)
      .send(createToolCallRequest('hello', {}, 2));
    return authorization ? req.set('Authorization', authorization) : req;
  }

  /**
   * GET without `text/event-stream` in Accept: the transport answers 406 at once
   * instead of holding an SSE stream open, so reaching it shows the session was served.
   *
   * @param {'get'|'delete'} method
   * @param {import('http').Server} app
   * @param {string} sessionId
   * @param {string} [authorization]
   */
  function sessionRequest(method, app, sessionId, authorization) {
    const req = request(app)[method]('/mcp')
      .set('Accept', 'application/json')
      .set(MCP_SESSION_ID_HEADER, sessionId);
    return authorization ? req.set('Authorization', authorization) : req;
  }

  function assertSessionNotFound(res) {
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.error.message, 'Session not found');
  }

  async function assertServed(app, sessionId, authorization) {
    const res = await callHello(app, sessionId, authorization);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.result.content[0].text, 'Hello!');
  }

  it('refuses POST on another user\'s live session and keeps it usable by the owner', async () => {
    const { app, owner, other, sessionId } = await startOwnedSession();

    assertSessionNotFound(await callHello(app, sessionId, other));
    await assertServed(app, sessionId, owner);
  });

  it('refuses GET on another user\'s live session and keeps it usable by the owner', async () => {
    const { app, owner, other, sessionId } = await startOwnedSession();

    const res = await sessionRequest('get', app, sessionId, other);
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.text, '');
    assert.strictEqual((await sessionRequest('get', app, sessionId, owner)).status, 406);
    await assertServed(app, sessionId, owner);
  });

  it('refuses DELETE on another user\'s live session and keeps it usable by the owner', async () => {
    const { app, sessionStore, owner, other, sessionId } = await startOwnedSession();

    const res = await sessionRequest('delete', app, sessionId, other);
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.text, '');
    assert.isNotNull(await sessionStore.findMcpTransportSession(sessionId));
    await assertServed(app, sessionId, owner);
    assert.strictEqual((await sessionRequest('delete', app, sessionId, owner)).status, 200);
  });

  it('serves only the owner before and after a restart', async () => {
    const { app, sessionStore, owner, other, sessionId } = await startOwnedSession();
    await assertServed(app, sessionId, owner);

    const restarted = await mount(createTestAuthMcp({ sessionStore }));
    await assertServed(restarted, sessionId, owner);
    assertSessionNotFound(await callHello(restarted, sessionId, other));
    await assertServed(restarted, sessionId, owner);
  });

  it('refuses another user who joins the owner\'s in-flight recovery', async () => {
    const { sessionStore, owner, other, sessionId } = await startOwnedSession();
    const restarted = await mount(createTestAuthMcp({ sessionStore }));

    const findRecord = sessionStore.findMcpTransportSession.bind(sessionStore);
    let lookups = 0;
    let markLookupStarted;
    let releaseLookup;
    const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
    const lookupReleased = new Promise((resolve) => { releaseLookup = resolve; });
    sessionStore.findMcpTransportSession = async (id) => {
      lookups += 1;
      markLookupStarted();
      await lookupReleased;
      return findRecord(id);
    };

    const ownerResponse = callHello(restarted, sessionId, owner).then((res) => res);
    await lookupStarted;

    const findActive = sessionStore.findActive.bind(sessionStore);
    let markAuthenticated;
    const authenticated = new Promise((resolve) => { markAuthenticated = resolve; });
    sessionStore.findActive = async (jti) => {
      const active = await findActive(jti);
      markAuthenticated();
      return active;
    };
    const otherResponse = callHello(restarted, sessionId, other).then((res) => res);
    await authenticated;
    // Let the second request reach the pending recovery before it resolves.
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseLookup();

    assertSessionNotFound(await otherResponse);
    assert.strictEqual((await ownerResponse).status, 200);
    assert.strictEqual(lookups, 1);
  });

  it('serves POST, GET and DELETE on live sessions when auth is disabled', async () => {
    const app = await mount(new ExpressMcp(getTestExpressMcpOptions({ enableKnowledgeBase: false })));
    const sessionId = await createMcpSession(request(app));

    await assertServed(app, sessionId);
    assert.strictEqual((await sessionRequest('get', app, sessionId)).status, 406);
    assert.strictEqual((await sessionRequest('delete', app, sessionId)).status, 200);
    assertSessionNotFound(await callHello(app, sessionId));
  });
});
