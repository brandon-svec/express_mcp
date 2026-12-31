import { assert } from 'chai';
import express from 'express';
import request from 'supertest';

describe('supertest test servers', () => {
  const app = express();
  app.get('/address', (req, res) => res.json({ address: req.socket.localAddress }));

  it('listen on 127.0.0.1 only', async () => {
    const res = await request(app).get('/address').expect(200);
    assert.strictEqual(res.body.address, '127.0.0.1');
  });
});
