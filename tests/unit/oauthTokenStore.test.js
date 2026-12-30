import { randomUUID } from 'crypto';
import { expect } from 'chai';
import timekeeper from 'timekeeper';
import { createOAuthClientRecord, DEFAULT_MAX_STORE_ENTRIES } from '../../src/mcpOAuth.js';
import { InMemoryStandaloneSessionStore } from '../../src/stores/inMemoryStandaloneSessionStore.js';
import { RedisStandaloneSessionStore } from '../../src/stores/redisStandaloneSessionStore.js';
import { FakeRedis } from '../authTestUtils.js';

const ENTRY = { user: { sub: 'gh:1' }, clientId: 'client-a' };

function newClient() {
  return createOAuthClientRecord({
    client_name: 'App',
    redirect_uris: ['cursor://callback'],
    grant_types: ['authorization_code'],
    response_types: ['code']
  });
}

const cases = [
  {
    name: 'InMemoryStandaloneSessionStore',
    create() {
      let now = Date.now();
      timekeeper.freeze(now);
      return {
        store: new InMemoryStandaloneSessionStore(),
        advance(seconds) {
          now += seconds * 1000;
          timekeeper.freeze(now);
        }
      };
    }
  },
  {
    name: 'RedisStandaloneSessionStore',
    create() {
      const redis = new FakeRedis();
      return {
        redis,
        store: new RedisStandaloneSessionStore(redis),
        advance(seconds) {
          redis.now += seconds;
        }
      };
    }
  }
];

for (const { name, create } of cases) {
  describe(`${name} OAuth records`, () => {
    afterEach(() => timekeeper.reset());

    it('extendRefreshToken restarts the lifetime', async () => {
      const { store, advance } = create();
      await store.storeRefreshToken('rt', ENTRY, 100);
      advance(80);
      expect(await store.extendRefreshToken('rt', 100)).to.equal(true);
      advance(80);
      expect(await store.findRefreshToken('rt')).to.deep.equal(ENTRY);
      advance(20);
      expect(await store.findRefreshToken('rt')).to.equal(null);
    });

    it('extendRefreshToken does not recreate a deleted or expired token', async () => {
      const { store, advance } = create();
      await store.storeRefreshToken('deleted', ENTRY, 100);
      await store.deleteRefreshToken('deleted');
      expect(await store.extendRefreshToken('deleted', 100)).to.equal(false);
      expect(await store.findRefreshToken('deleted')).to.equal(null);

      await store.storeRefreshToken('expired', ENTRY, 100);
      advance(100);
      expect(await store.extendRefreshToken('expired', 100)).to.equal(false);
      expect(await store.findRefreshToken('expired')).to.equal(null);
    });

    it('links an access session to its refresh token until unlinked or expired', async () => {
      const { store, advance } = create();
      const jti = randomUUID();
      expect(await store.findLinkedRefreshToken(jti)).to.equal(null);
      await store.linkRefreshToken(jti, 'rt', 100);
      expect(await store.findLinkedRefreshToken(jti)).to.equal('rt');
      expect(await store.unlinkRefreshToken(jti)).to.equal(true);
      expect(await store.unlinkRefreshToken(jti)).to.equal(false);
      expect(await store.findLinkedRefreshToken(jti)).to.equal(null);

      await store.linkRefreshToken(jti, 'rt', 100);
      advance(100);
      expect(await store.findLinkedRefreshToken(jti)).to.equal(null);
    });

    it('stores OAuth clients with a lifetime that extendOAuthClient restarts', async () => {
      const { store, advance } = create();
      const client = newClient();
      await store.storeOAuthClient(client, 100);
      advance(80);
      expect(await store.extendOAuthClient(client.client_id, 100)).to.equal(true);
      advance(80);
      expect(await store.findOAuthClient(client.client_id)).to.deep.equal(client);
      advance(20);
      expect(await store.findOAuthClient(client.client_id)).to.equal(null);
      expect(await store.extendOAuthClient(client.client_id, 100)).to.equal(false);
      expect(await store.findOAuthClient(client.client_id)).to.equal(null);
    });

    it('refuses to store anything without a positive ttl', async () => {
      const { store } = create();
      for (const ttl of [undefined, 0, -1, NaN]) {
        for (const write of [
          () => store.storeOAuthClient(newClient(), ttl),
          () => store.extendOAuthClient('client', ttl),
          () => store.extendRefreshToken('rt', ttl),
          () => store.linkRefreshToken(randomUUID(), 'rt', ttl)
        ]) {
          const err = await write().then(() => null, (e) => e);
          expect(err?.message).to.equal('ttlSeconds must be a positive number');
        }
      }
    });
  });
}

describe('RedisStandaloneSessionStore OAuth keys', () => {
  it('uses the documented keys, each with a ttl', async () => {
    const redis = new FakeRedis();
    const store = new RedisStandaloneSessionStore(redis);
    const jti = randomUUID();
    const client = newClient();
    await store.linkRefreshToken(jti, 'rt', 60);
    await store.storeOAuthClient(client, 90);
    expect(await redis.ttl(`mcp:refresh-by-jti:${jti}`)).to.equal(60);
    expect(await redis.ttl(`mcp:oauth-client:${client.client_id}`)).to.equal(90);
    expect(redis.entries.size).to.equal(2);
  });
});

describe('InMemoryStandaloneSessionStore OAuth client cap', () => {
  it('evicts the least recently used registration', async () => {
    const store = new InMemoryStandaloneSessionStore();
    const [first, second] = [newClient(), newClient()];
    await store.storeOAuthClient(first, 100);
    await store.storeOAuthClient(second, 100);
    for (let i = 2; i < DEFAULT_MAX_STORE_ENTRIES; i += 1) {
      await store.storeOAuthClient(newClient(), 100);
    }
    await store.extendOAuthClient(first.client_id, 100);
    await store.storeOAuthClient(newClient(), 100);
    expect(await store.findOAuthClient(second.client_id)).to.equal(null);
    expect(await store.findOAuthClient(first.client_id)).to.deep.equal(first);
  });
});
