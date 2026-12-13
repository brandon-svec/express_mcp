import { assert } from 'chai';
import { Agent } from '../../src/agents/agent.js';
import { InMemoryHistoryStore } from '../../src/agents/historyStore.js';
import { RedisHistoryStore } from '../../src/agents/redisHistoryStore.js';
import { ModelAdapter } from '../../src/agents/modelAdapter.js';
import { ToolRegistry } from '../../src/classes/toolRegistry.js';
import { BaseHook, HookBlockedError } from '../../src/classes/baseHook.js';
import { HookRegistry } from '../../src/classes/hookRegistry.js';
import { RedisHistoryStore as exportedRedisHistoryStore } from '../../src/index.js';

/**
 * The list commands RedisHistoryStore uses, over a Map. `failures` makes a
 * command reject (lrange, del) or report an error inside MULTI.
 *
 * @returns {Object}
 */
function fakeRedis () {
  const lists = new Map();
  const ttls = new Map();
  const failures = {};
  return {
    lists,
    ttls,
    failures,
    async lrange (key) {
      if (failures.lrange) {
        throw failures.lrange;
      }
      return [...(lists.get(key) || [])];
    },
    async del (key) {
      if (failures.del) {
        throw failures.del;
      }
      lists.delete(key);
      ttls.delete(key);
    },
    multi () {
      const commands = [];
      const chain = {
        rpush (key, value) {
          commands.push(['rpush', () => lists.set(key, [...(lists.get(key) || []), value])]);
          return chain;
        },
        ltrim (key, start, stop) {
          commands.push(['ltrim', () => {
            assert.strictEqual(stop, -1);
            lists.set(key, (lists.get(key) || []).slice(start));
          }]);
          return chain;
        },
        pexpire (key, ms) {
          commands.push(['pexpire', () => ttls.set(key, ms)]);
          return chain;
        },
        async exec () {
          return commands.map(([name, run]) => {
            if (failures[name]) {
              return [failures[name], null];
            }
            run();
            return [null, 'OK'];
          });
        },
      };
      return chain;
    },
  };
}

/**
 * A store whose methods answer on a later tick.
 *
 * @returns {Object}
 */
function slowStore () {
  const inner = new InMemoryHistoryStore({ windowMinutes: 60 });
  const later = () => new Promise((resolve) => {
    setImmediate(resolve);
  });
  return {
    inner,
    async get (key) {
      await later();
      return inner.get(key);
    },
    async append (key, contents, options) {
      await later();
      inner.append(key, contents, options);
    },
    async clear (key) {
      await later();
      inner.clear(key);
    },
  };
}

class ReplyAdapter extends ModelAdapter {
  constructor () {
    super();
    this.seen = [];
  }

  async generate ({ contents }) {
    this.seen.push(structuredClone(contents));
    return { text: `reply ${this.seen.length}`, functionCalls: null };
  }
}

class BlockStopHook extends BaseHook {
  constructor () {
    super('block', 'Stop');
  }

  async execute () {
    return this.deny('not allowed');
  }
}

function makeAgent (history, options = {}) {
  return new Agent({
    adapter: new ReplyAdapter(),
    toolRegistry: new ToolRegistry(),
    systemInstruction: 'test',
    maxToolRounds: 1,
    history,
    ...options,
  });
}

function makeStore (redis, options = {}) {
  return new RedisHistoryStore({ redis, keyPrefix: 'app:', windowMinutes: 60, maxTurns: 3, ...options });
}

const user = (text) => ({ role: 'user', parts: [{ text }] });
const model = (text) => ({ role: 'model', parts: [{ text }] });

async function rejectionOf (promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return assert.fail('expected a rejection');
}

describe('Agent with an asynchronous history store', () => {
  const stores = {
    'a slow custom store': () => slowStore(),
    RedisHistoryStore: () => makeStore(fakeRedis()),
  };

  for (const [name, create] of Object.entries(stores)) {
    it(`remembers a turn and uses it on the next question (${name})`, async () => {
      const history = create();
      const agent = makeAgent(history);

      await agent.processMessage('k', 'first');
      assert.deepStrictEqual(await history.get('k'), [user('first'), model('reply 1')]);
      await agent.processMessage('k', 'second');

      assert.deepStrictEqual(agent.adapter.seen[1], [user('first'), model('reply 1'), user('second')]);
    });

    it(`records and clears through recordAssistantMessage and clearHistory (${name})`, async () => {
      const history = create();
      const agent = makeAgent(history);

      await agent.recordAssistantMessage('k', 'reminder');
      assert.deepStrictEqual(await history.get('k'), [model('reminder')]);
      await agent.clearHistory('k');
      assert.deepStrictEqual(await history.get('k'), []);
    });
  }

  it('saves nothing when the Stop hook blocks the reply, in either store', async () => {
    const redis = fakeRedis();
    const memory = new InMemoryHistoryStore({ windowMinutes: 60 });
    for (const history of [memory, makeStore(redis)]) {
      const hookRegistry = new HookRegistry();
      hookRegistry.register(new BlockStopHook());
      const agent = makeAgent(history, { hookRegistry });

      assert.instanceOf(await rejectionOf(agent.processMessage('k', 'go')), HookBlockedError);
      assert.deepStrictEqual(await history.get('k'), []);
    }
    assert.strictEqual(redis.lists.size, 0);
  });

  for (const command of ['lrange', 'rpush', 'ltrim', 'pexpire']) {
    it(`rejects processMessage with the Redis error from ${command}`, async () => {
      const redis = fakeRedis();
      const failure = new Error(`${command} failed`);
      redis.failures[command] = failure;
      const agent = makeAgent(makeStore(redis));

      assert.strictEqual(await rejectionOf(agent.processMessage('k', 'go')), failure);
    });
  }

  it('rejects clearHistory with the Redis error', async () => {
    const redis = fakeRedis();
    redis.failures.del = new Error('del failed');
    const agent = makeAgent(makeStore(redis));

    assert.strictEqual(await rejectionOf(agent.clearHistory('k')), redis.failures.del);
  });

  it('does not re-run SessionStart when clearHistory rejects', async () => {
    const failure = new Error('del failed');
    const history = {
      async get () {
        return [];
      },
      async append () {},
      async clear () {
        throw failure;
      },
    };
    const hookRegistry = new HookRegistry();
    class SessionStartHook extends BaseHook {
      constructor () {
        super('ss', 'SessionStart');
        this.calls = 0;
      }

      async execute () {
        this.calls += 1;
        return this.allow();
      }
    }
    const sessionStart = new SessionStartHook();
    hookRegistry.register(sessionStart);
    const agent = makeAgent(history, { hookRegistry });

    await agent.processMessage('k', 'first');
    assert.strictEqual(sessionStart.calls, 1);
    assert.strictEqual(await rejectionOf(agent.clearHistory('k')), failure);
    await agent.processMessage('k', 'second');
    assert.strictEqual(sessionStart.calls, 1);
  });
});

describe('RedisHistoryStore', () => {
  it('is exported from the package entry point', () => {
    assert.strictEqual(exportedRedisHistoryStore, RedisHistoryStore);
  });

  it('saves one JSON entry per turn, trims to maxTurns and expires after the window', async () => {
    const redis = fakeRedis();
    const store = makeStore(redis, { maxTurns: 2 });
    const recordedAt = Date.now();

    for (const text of ['one', 'two', 'three']) {
      await store.append('k', [user(text)], { recordedAt, toolNames: ['echo'] });
    }

    assert.deepStrictEqual(redis.lists.get('app:k').map((row) => JSON.parse(row)), [
      { recordedAt, contents: [user('two')], toolNames: ['echo'] },
      { recordedAt, contents: [user('three')], toolNames: ['echo'] },
    ]);
    assert.strictEqual(redis.ttls.get('app:k'), 60 * 60 * 1000);
  });

  it('keeps every turn when maxTurns is omitted', async () => {
    const redis = fakeRedis();
    const store = makeStore(redis, { maxTurns: undefined });

    for (let i = 0; i < 5; i += 1) {
      await store.append('k', [user(`${i}`)]);
    }

    assert.lengthOf(await store.getTurns('k'), 5);
  });

  it('drops turns older than the window on read', async () => {
    const store = makeStore(fakeRedis());

    await store.append('k', [user('old')], { recordedAt: Date.now() - 61 * 60 * 1000 });
    await store.append('k', [user('new')]);

    assert.deepStrictEqual(await store.get('k'), [user('new')]);
    assert.lengthOf(await store.getTurns('k'), 1);
  });

  it('getTurns returns timestamps and copies', async () => {
    const store = makeStore(fakeRedis());
    const recordedAt = new Date();
    const contents = [user('hi')];
    await store.append('k', contents, { recordedAt });

    const turns = await store.getTurns('k');
    assert.deepStrictEqual(turns, [{ recordedAt, contents, toolNames: [] }]);
    turns[0].contents[0].parts[0].text = 'changed';
    turns.length = 0;

    assert.deepStrictEqual(await store.get('k'), [user('hi')]);
  });

  it('uses the exact key returned by redisKey', async () => {
    const redis = fakeRedis();
    const store = makeStore(redis, { redisKey: (key) => `x:agent-hist:${key.slice('agent:'.length)}` });

    await store.append('agent:u1:s1', [user('hi')]);

    assert.deepStrictEqual([...redis.lists.keys()], ['x:agent-hist:u1:s1']);
    assert.deepStrictEqual(await store.get('agent:u1:s1'), [user('hi')]);
    await store.clear('agent:u1:s1');
    assert.strictEqual(redis.lists.size, 0);
  });

  it('constructs with redisKey and no keyPrefix', async () => {
    const redis = fakeRedis();
    const store = new RedisHistoryStore({
      redis,
      windowMinutes: 60,
      redisKey: (key) => `only:${key}`,
    });

    await store.append('k', [user('hi')]);

    assert.deepStrictEqual([...redis.lists.keys()], ['only:k']);
    assert.deepStrictEqual(await store.get('k'), [user('hi')]);
  });

  it('reads a list a host already saved in this format with its own store', async () => {
    const redis = fakeRedis();
    const recordedAt = Date.now() - 1000;
    redis.lists.set('app:agent-hist:u1:s1', [
      `{"recordedAt":${recordedAt},"contents":[{"role":"user","parts":[{"text":"who is she?"}]},`
        + '{"role":"model","parts":[{"text":"A founder."}]}],"toolNames":["lookup"]}',
    ]);
    const store = makeStore(redis, { redisKey: () => 'app:agent-hist:u1:s1' });

    assert.deepStrictEqual(await store.getTurns('agent:u1:s1'), [{
      recordedAt: new Date(recordedAt),
      contents: [user('who is she?'), model('A founder.')],
      toolNames: ['lookup'],
    }]);
  });

  it('throws on a stored entry that is not a turn', async () => {
    const redis = fakeRedis();
    redis.lists.set('app:k', ['{"contents":[]}']);

    const err = await rejectionOf(makeStore(redis).get('k'));

    assert.strictEqual(err.message, 'Invalid history turn in app:k');
  });

  it('throws when the transaction is aborted', async () => {
    const redis = fakeRedis();
    const chain = {
      rpush: () => chain,
      ltrim: () => chain,
      pexpire: () => chain,
      exec: async () => null,
    };
    redis.multi = () => chain;

    const err = await rejectionOf(makeStore(redis).append('k', [user('hi')]));

    assert.strictEqual(err.message, 'History transaction was aborted for app:k');
  });

  it('validates constructor options and keys', async () => {
    const redis = fakeRedis();

    assert.throws(() => new RedisHistoryStore(), 'redis client is required');
    assert.throws(() => makeStore(null), 'redis client is required');
    assert.throws(() => makeStore(redis, { keyPrefix: '' }), 'keyPrefix or redisKey is required');
    assert.throws(() => makeStore(redis, { windowMinutes: 0 }), 'Invalid history windowMinutes: 0');
    assert.throws(() => makeStore(redis, { maxTurns: 1.5 }), 'Invalid history maxTurns: 1.5');
    assert.throws(() => makeStore(redis, { redisKey: 'nope' }), 'redisKey must be a function');
    for (const call of [
      () => makeStore(redis).get(''),
      () => makeStore(redis).clear(),
      () => makeStore(redis).append('k', 'nope'),
      () => makeStore(redis, { redisKey: () => '' }).get('k'),
    ]) {
      await rejectionOf(call());
    }
    assert.strictEqual(redis.lists.size, 0);
  });
});
