import { once } from 'events';
import request from 'supertest';

/**
 * Makes every `request(app)` in the test run listen on 127.0.0.1.
 *
 * Supertest listens on all addresses but connects to 127.0.0.1. On macOS the OS can hand
 * out a port that another process already holds on 127.0.0.1 alone, and that process then
 * receives the request: tests fail at random with a 404 or `socket hang up`.
 *
 * Listening on a named host is asynchronous, so the URL is filled in just before the
 * request is sent.
 */

const HOST = '127.0.0.1';
const { Test } = request;
const { end } = Test.prototype;

const urlFor = (server, path) => `http://${HOST}:${server.address().port}${path}`;

Test.prototype.serverAddress = function serverAddress(server, path) {
  if (server.address()) {
    return urlFor(server, path);
  }
  this.loopback = { ready: once(server, 'listening'), server, path };
  // Supertest closes `_server` once the response arrives.
  this._server = server.listen(0, HOST);
  return path;
};

Test.prototype.end = function endOnceListening(callback) {
  if (!this.loopback) {
    return end.call(this, callback);
  }
  const { ready, server, path } = this.loopback;
  ready.then(() => {
    this.url = urlFor(server, path);
    end.call(this, callback);
  }, callback);
  return this;
};
