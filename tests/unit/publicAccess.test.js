import { assert } from 'chai';
import { ExpressMcp } from '../../src/index.js';
import { hasInitialize, isPublicBody, normalizePublicAccess } from '../../src/publicAccess.js';
import { createInitializeRequest, createToolCallRequest, getTestExpressMcpOptions } from '../config.js';
import { createTestAuthMcp } from '../authTestUtils.js';
import { HelloTool } from '../testUtils.js';

describe('publicAccess option', () => {
  const build = (publicAccess) => createTestAuthMcp({}, { publicAccess });

  it('is null when absent and copied when valid', () => {
    assert.isNull(createTestAuthMcp().publicAccess);
    const option = { tools: ['hello'], listTools: ['hello', 'secret'] };
    const expressMcp = build(option);
    option.tools.push('secret');
    assert.deepEqual(expressMcp.publicAccess, { tools: ['hello'], listTools: ['hello', 'secret'] });
  });

  it('allows no callable tools, so every call asks for sign-in', () => {
    assert.deepEqual(build({ tools: [], listTools: ['secret'] }).publicAccess.tools, []);
  });

  for (const [label, value, message] of [
    ['null', null, /must be an object/],
    ['an array', [], /must be an object/],
    ['true', true, /must be an object/],
    ['missing tools', { listTools: ['a'] }, /publicAccess\.tools must be an array/],
    ['missing listTools', { tools: ['a'] }, /publicAccess\.listTools must be an array/],
    ['a string for tools', { tools: 'a', listTools: ['a'] }, /publicAccess\.tools must be an array/],
    ['a blank name', { tools: [' '], listTools: [' '] }, /non-empty strings/],
    ['a non-string name', { tools: [], listTools: [1] }, /non-empty strings/],
    ['an empty listTools', { tools: [], listTools: [] }, /at least one tool/],
    ['a tool that is not listed', { tools: ['a', 'b'], listTools: ['a'] }, /also be in publicAccess\.listTools: b/]
  ]) {
    it(`rejects ${label}`, () => {
      assert.throws(() => build(value), message);
    });
  }

  it('rejects publicAccess when auth is off', () => {
    const publicAccess = { tools: ['a'], listTools: ['a'] };
    assert.throws(() => normalizePublicAccess(publicAccess, { authEnabled: false }), /requires auth\.enabled/);
    assert.throws(
      () => new ExpressMcp(getTestExpressMcpOptions({ publicAccess })),
      /requires auth\.enabled/
    );
  });

  it('throws when the router is built before a named tool is registered', () => {
    const expressMcp = build({ tools: ['hello'], listTools: ['hello', 'missing'] });
    expressMcp.registerTool(new HelloTool());
    assert.throws(() => expressMcp.router(), /not registered: missing/);
    assert.throws(() => expressMcp.httpRouter(), /not registered: missing/);
  });

  it('accepts original and prefixed names', () => {
    for (const name of ['session', 'svc_session']) {
      const expressMcp = createTestAuthMcp({}, {
        name: 'svc',
        publicAccess: { tools: [name], listTools: [name] }
      });
      assert.doesNotThrow(() => expressMcp.router());
      assert.isTrue(expressMcp._isPublicTool('session'));
      assert.isTrue(expressMcp._isPublicTool('svc_session'));
    }
  });
});

describe('listTools option', () => {
  it('rejects anything but a function', () => {
    for (const listTools of [null, 'x', [], {}]) {
      assert.throws(
        () => new ExpressMcp(getTestExpressMcpOptions({ listTools })),
        /listTools must be a function/
      );
    }
  });
});

describe('public JSON-RPC bodies', () => {
  const allowed = (body) => isPublicBody(body, (name) => name === 'hello');
  const rpc = (fields) => ({ jsonrpc: '2.0', ...fields });

  it('allows the public methods, alone or in a batch', () => {
    const bodies = [
      createInitializeRequest(),
      rpc({ id: 1, method: 'ping' }),
      rpc({ method: 'notifications/initialized' }),
      rpc({ id: 1, method: 'tools/list' }),
      createToolCallRequest('hello')
    ];
    for (const body of bodies) {
      assert.isTrue(allowed(body), body.method);
    }
    assert.isTrue(allowed(bodies));
  });

  it('refuses everything else', () => {
    for (const body of [
      undefined,
      null,
      'x',
      {},
      [],
      [null],
      createToolCallRequest('secret'),
      [createToolCallRequest('hello'), createToolCallRequest('secret')],
      rpc({ id: 1, method: 'resources/list' }),
      rpc({ id: 1, method: 'initialize' }),
      rpc({ id: 1, method: 'tools/call' }),
      rpc({ id: 1, method: 'tools/call', params: { name: ['hello'] } }),
      rpc({ method: 'tools/call', params: { name: 'hello' } }),
      rpc({ id: 1, method: 'notifications/initialized' }),
      rpc({ id: 1, result: {} }),
      { id: 1, method: 'ping' }
    ]) {
      assert.isFalse(allowed(body), JSON.stringify(body));
    }
  });

  it('finds initialize even when malformed or in a batch', () => {
    assert.isTrue(hasInitialize({ method: 'initialize' }));
    assert.isTrue(hasInitialize([null, createInitializeRequest()]));
    assert.isFalse(hasInitialize(createToolCallRequest('hello')));
    assert.isFalse(hasInitialize(null));
  });
});
