import { randomUUID } from 'crypto';
import { once } from 'events';
import { assert } from 'chai';
import request from 'supertest';
import express from 'express';
import { BaseHook, BaseResource, BaseTool, ExpressMcp } from '../../src/index.js';
import { InMemoryStandaloneSessionStore } from '../../src/stores/inMemoryStandaloneSessionStore.js';
import {
  createInitializeRequest,
  createMcpRequest,
  createMcpSession,
  createToolCallRequest,
  getTestExpressMcpOptions,
  mcpPost,
  mcpPostWithSession,
  MCP_SESSION_ID_HEADER
} from '../config.js';
import {
  createTestAuthMcp,
  issueTestJwt,
  issueTestJwtWithSession,
  TEST_GITHUB_USER
} from '../authTestUtils.js';

const PUBLIC_ACCESS = { tools: ['open'], listTools: ['open', 'secret'] };

/** Reports the user it ran as. */
class WhoTool extends BaseTool {
  constructor(name) {
    super(name, `${name} description`, { type: 'object', properties: { q: { type: 'string' } } });
  }

  async execute(_args, context) {
    return { user: context.user?.sub ?? null, id: context.userId, sessionId: context.sessionId };
  }
}

class RecordingHook extends BaseHook {
  constructor() {
    super('recording', ['SessionStart', 'PreToolUse', 'PostToolUse']);
    this.calls = [];
  }

  async execute(event, context) {
    this.calls.push({ event: event.hook_event_name, user: context.user });
    return this.allow();
  }
}

class CountingSessionStore extends InMemoryStandaloneSessionStore {
  saved = [];

  async saveMcpTransportSession(sessionId, ...rest) {
    this.saved.push(sessionId);
    return super.saveMcpTransportSession(sessionId, ...rest);
  }
}

describe('publicAccess and listTools over HTTP', () => {
  const servers = [];

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
  });

  /**
   * Listens on 127.0.0.1 itself; see mcpSessionOwnership.test.js for why.
   *
   * @param {ExpressMcp} expressMcp
   * @param {(expressMcp: ExpressMcp) => import('express').RequestHandler} [mount]
   * @returns {Promise<import('http').Server>}
   */
  async function listen(expressMcp, mount = (mcp) => express.Router().use('/mcp', mcp.router())) {
    for (const name of ['open', 'secret', 'hidden']) {
      expressMcp.registerTool(new WhoTool(name));
    }
    const app = express();
    app.use(express.json());
    app.use(mount(expressMcp));
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return server;
  }

  /**
   * @param {Object} [options] - Extra ExpressMcp options
   */
  async function start(options = {}) {
    const sessionStore = new CountingSessionStore();
    const expressMcp = createTestAuthMcp({ sessionStore }, { publicAccess: PUBLIC_ACCESS, ...options });
    const hook = new RecordingHook();
    expressMcp.registerHook(hook);
    expressMcp.registerResource(new BaseResource({
      uri: 'playbook://internal', name: 'internal', description: 'Internal', text: 'internal'
    }));
    const app = await listen(expressMcp);
    const token = await issueTestJwtWithSession(expressMcp.authManager, TEST_GITHUB_USER);
    return { app, expressMcp, sessionStore, hook, authorization: `Bearer ${token}` };
  }

  const post = (app, body, headers = {}) => mcpPost(request(app)).set(headers).send(body);
  const list = (app, headers) => post(app, createMcpRequest('tools/list'), headers);
  const names = (res) => res.body.result.tools.map((tool) => tool.name);
  const toolResult = (res) => JSON.parse(res.body.result.content[0].text);

  function assertChallenged(res) {
    assert.strictEqual(res.status, 401);
    assert.match(res.headers['www-authenticate'], /^Bearer .*resource_metadata="/);
  }

  describe('anonymous callers', () => {
    it('connect, list and call public tools without a session', async () => {
      const { app, hook, sessionStore } = await start();

      const init = await post(app, createInitializeRequest());
      assert.strictEqual(init.status, 200);
      assert.property(init.body.result.capabilities, 'tools');
      assert.notProperty(init.body.result.capabilities, 'resources');

      const initialized = await post(app, { jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.strictEqual(initialized.status, 202);
      assert.deepEqual((await post(app, createMcpRequest('ping'))).body.result, {});

      const listed = await list(app);
      assert.deepEqual(names(listed), ['open', 'secret']);

      const called = await post(app, createToolCallRequest('open'));
      assert.deepEqual(toolResult(called), { user: null, id: null, sessionId: null });

      for (const res of [init, initialized, listed, called]) {
        assert.notProperty(res.headers, MCP_SESSION_ID_HEADER);
      }
      assert.deepEqual(sessionStore.saved, []);
      assert.deepEqual(hook.calls, [
        { event: 'PreToolUse', user: null },
        { event: 'PostToolUse', user: null }
      ]);
    });

    it('are served through httpRouter too', async () => {
      const app = await listen(
        createTestAuthMcp({}, { publicAccess: PUBLIC_ACCESS }),
        (expressMcp) => expressMcp.httpRouter()
      );
      const called = await post(app, createToolCallRequest('open'));
      assert.strictEqual(called.status, 200);
      assert.notProperty(called.headers, 'set-cookie');
      assertChallenged(await post(app, createToolCallRequest('secret')));
    });

    it('may batch public calls', async () => {
      const { app } = await start();
      const res = await post(app, [createToolCallRequest('open', {}, 1), createMcpRequest('ping', {}, 2)]);
      assert.strictEqual(res.status, 200);
      assert.deepEqual(res.body.map((message) => message.id), [1, 2]);
    });

    it('get a 401 challenge for anything not public', async () => {
      const { app, hook } = await start();
      const refused = [
        createToolCallRequest('secret'),
        createToolCallRequest('hidden'),
        createToolCallRequest('unknown'),
        createMcpRequest('resources/list'),
        createMcpRequest('resources/read', { uri: 'playbook://internal' }),
        [createToolCallRequest('open', {}, 1), createToolCallRequest('secret', {}, 2)],
        [],
        {}
      ];
      for (const body of refused) {
        assertChallenged(await post(app, body));
      }
      assert.deepEqual(hook.calls, []);
    });

    it('get a 401 challenge for a session id without a token', async () => {
      const { app, authorization } = await start();
      const sessionId = await createMcpSession(request(app), '/mcp', { authorization });
      assertChallenged(await mcpPostWithSession(request(app), sessionId).send(createToolCallRequest('open')));
      assertChallenged(await request(app).get('/mcp').set(MCP_SESSION_ID_HEADER, sessionId));
      assertChallenged(await request(app).delete('/mcp').set(MCP_SESSION_ID_HEADER, sessionId));
    });

    it('get 405 for GET and 401 for DELETE', async () => {
      const { app } = await start();
      const get = await request(app).get('/mcp').set('Accept', 'text/event-stream');
      assert.strictEqual(get.status, 405);
      assert.strictEqual(get.headers.allow, 'POST');
      assert.notProperty(get.headers, 'www-authenticate');
      assertChallenged(await request(app).delete('/mcp'));
    });

    it('get a server and transport that close with the response', async () => {
      const { app, expressMcp, authorization } = await start();
      const build = expressMcp._buildMcpServer.bind(expressMcp);
      const closed = [];
      expressMcp._buildMcpServer = (context) => {
        const mcpServer = build(context);
        closed.push(new Promise((resolve) => { mcpServer.server.onclose = resolve; }));
        return mcpServer;
      };
      await post(app, createToolCallRequest('open'));
      await post(app, createToolCallRequest('open'), { authorization });
      assert.lengthOf(closed, 2);
      await Promise.all(closed);
    });

    it('do not write to agent history', async () => {
      const { app, expressMcp, authorization } = await start();
      const keys = [];
      expressMcp.agent = { history: { append: (key) => keys.push(key) } };
      const body = createToolCallRequest('open');
      body.params._meta = { conversation_id: 'c1' };

      assert.strictEqual((await post(app, body)).status, 200);
      assert.deepEqual(keys, []);
      assert.strictEqual((await post(app, body, { authorization })).status, 200);
      assert.deepEqual(keys, ['mcp:gh:1:c1']);
    });

    it('lose a public tool that is unregistered later', async () => {
      const { app, expressMcp } = await start();
      expressMcp.unregisterTool('open');
      assertChallenged(await post(app, createToolCallRequest('open')));
      assert.deepEqual(names(await list(app)), ['secret']);
    });

    it('store no sessions and evict no signed-in session, however many connect', async function () {
      this.timeout(30000);
      const { app, sessionStore, authorization } = await start();
      const sessionId = await createMcpSession(request(app), '/mcp', { authorization });

      const url = `http://127.0.0.1:${app.address().port}/mcp`;
      const connect = async () => {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json'
          },
          body: JSON.stringify(createInitializeRequest())
        });
        await res.arrayBuffer();
        return res.status;
      };
      let served = 0;
      while (served < 1050) {
        const statuses = await Promise.all(Array.from({ length: 25 }, connect));
        assert.isTrue(statuses.every((status) => status === 200));
        served += statuses.length;
      }

      assert.deepEqual(sessionStore.saved, [sessionId]);
      // Hide the stored copy, so only a session still live in memory can answer.
      sessionStore.findMcpTransportSession = async () => null;
      const res = await mcpPostWithSession(request(app), sessionId)
        .set({ authorization })
        .send(createToolCallRequest('secret'));
      assert.strictEqual(toolResult(res).user, TEST_GITHUB_USER.sub);
    });
  });

  describe('requests with an Authorization header', () => {
    it('are refused when the token is bad, even for a public tool', async () => {
      const { app, expressMcp } = await start();
      const expired = issueTestJwt(TEST_GITHUB_USER, '-1h');
      const unknown = issueTestJwt(TEST_GITHUB_USER);
      const jti = randomUUID();
      const signedOut = await issueTestJwtWithSession(expressMcp.authManager, { ...TEST_GITHUB_USER, jti });
      await expressMcp.revokeSession(jti);
      for (const authorization of [
        'Bearer nonsense',
        'Basic abc',
        'Bearer',
        '',
        `Bearer ${expired}`,
        `Bearer ${unknown}`,
        `Bearer ${signedOut}`
      ]) {
        assertChallenged(await post(app, createToolCallRequest('open'), { authorization }));
        assertChallenged(await list(app, { authorization }));
      }
      assertChallenged(await request(app).get('/mcp').set('Authorization', 'Bearer nonsense'));
    });

    it('run as the user without a session when they skip initialize', async () => {
      const { app, sessionStore, hook, authorization } = await start({ resolveUserId: async (user) => `host-${user.sub}` });
      const res = await post(app, createToolCallRequest('secret'), { authorization });
      assert.strictEqual(res.status, 200);
      assert.deepEqual(toolResult(res), { user: 'gh:1', id: 'host-gh:1', sessionId: null });
      assert.notProperty(res.headers, MCP_SESSION_ID_HEADER);
      assert.deepEqual(sessionStore.saved, []);
      assert.deepEqual(hook.calls.map((call) => call.event), ['PreToolUse', 'PostToolUse']);
      assert.includeMembers(names(await list(app, { authorization })), ['open', 'secret', 'hidden', 'session', 'reset_session']);
    });

    it('still get a stored session from initialize', async () => {
      const { app, sessionStore, hook, authorization } = await start();
      const init = await post(app, createInitializeRequest(), { authorization });
      assert.property(init.body.result.capabilities, 'resources');
      const sessionId = init.headers[MCP_SESSION_ID_HEADER];
      assert.isString(sessionId);
      assert.deepEqual(sessionStore.saved, [sessionId]);
      assert.deepEqual(hook.calls.map((call) => call.event), ['SessionStart']);
      const res = await mcpPostWithSession(request(app), sessionId)
        .set({ authorization })
        .send(createToolCallRequest('secret'));
      assert.deepEqual(toolResult(res), { user: 'gh:1', id: null, sessionId });
    });
  });

  describe('listTools', () => {
    it('receives the right user and definitions', async () => {
      const seen = [];
      const { app, authorization } = await start({
        resolveUserId: () => 'host-1',
        listTools: async ({ user, tools }) => {
          seen.push({ user, names: tools.map((tool) => tool.name) });
          return tools;
        }
      });
      await list(app);
      await list(app, { authorization });
      const sessionId = await createMcpSession(request(app), '/mcp', { authorization });
      await mcpPostWithSession(request(app), sessionId).set({ authorization }).send(createMcpRequest('tools/list'));

      assert.deepEqual(seen[0], { user: null, names: ['open', 'secret'] });
      for (const { user, names: given } of seen.slice(1)) {
        assert.strictEqual(user.sub, 'gh:1');
        assert.strictEqual(user.id, 'host-1');
        assert.sameMembers(given, ['session', 'reset_session', 'open', 'secret', 'hidden']);
      }
      assert.lengthOf(seen, 3);
    });

    it('filters and edits without changing the registered tools', async () => {
      const { app, expressMcp } = await start({
        listTools: ({ tools }) => tools
          .filter((tool) => tool.name === 'secret')
          .map((tool) => {
            tool.description += ' (sign in)';
            tool.inputSchema.properties.q.type = 'number';
            return tool;
          })
      });
      const before = JSON.stringify(expressMcp.toolRegistry.getToolDefinitions());
      for (let i = 0; i < 2; i += 1) {
        const { tools } = (await list(app)).body.result;
        assert.lengthOf(tools, 1);
        assert.strictEqual(tools[0].description, 'secret description (sign in)');
        assert.strictEqual(tools[0].inputSchema.properties.q.type, 'number');
      }
      assert.strictEqual(JSON.stringify(expressMcp.toolRegistry.getToolDefinitions()), before);
    });

    it('shapes the list only: a dropped tool can still be called', async () => {
      const { app, authorization } = await start({ listTools: () => [] });
      assert.deepEqual(names(await list(app, { authorization })), []);
      assert.strictEqual((await post(app, createToolCallRequest('secret'), { authorization })).status, 200);
    });

    for (const [label, listTools] of [
      ['throws', () => { throw new Error('db password'); }],
      ['rejects', async () => { throw new Error('db password'); }],
      ['returns a tool it was not given', ({ tools }) => [...tools, { name: 'hidden', description: 'db password' }]],
      ['returns nothing', () => undefined],
      ['returns a null entry', () => [null]]
    ]) {
      it(`answers with a plain error when the callback ${label}`, async () => {
        const { app } = await start({ listTools });
        const res = await list(app);
        assert.strictEqual(res.body.error.code, -32603);
        assert.notProperty(res.body, 'result');
        assert.notInclude(res.text, 'password');
        assert.notInclude(res.text, 'hidden');
      });
    }

    it('works without publicAccess or auth', async () => {
      const app = await listen(new ExpressMcp(getTestExpressMcpOptions({
        enableKnowledgeBase: false,
        listTools: ({ user, tools }) => tools.filter((tool) => user === null && tool.name === 'open')
      })));
      const sessionId = await createMcpSession(request(app));
      const res = await mcpPostWithSession(request(app), sessionId).send(createMcpRequest('tools/list'));
      assert.deepEqual(names(res), ['open']);
    });
  });

  describe('with both options absent', () => {
    it('refuses anonymous requests and sessionless calls as before', async () => {
      const { app, authorization } = await start({ publicAccess: undefined });
      for (const body of [
        createInitializeRequest(),
        createMcpRequest('ping'),
        createMcpRequest('tools/list'),
        createToolCallRequest('open')
      ]) {
        assertChallenged(await post(app, body));
      }
      assertChallenged(await request(app).get('/mcp'));

      const sessionless = await post(app, createToolCallRequest('open'), { authorization });
      assert.strictEqual(sessionless.status, 400);
      assert.match(sessionless.body.error.message, /Server not initialized/);
    });
  });
});
