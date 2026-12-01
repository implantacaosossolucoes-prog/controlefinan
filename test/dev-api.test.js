import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import devApiHandler from '../dev-api.mjs';

async function request(method, url, body, cookie) {
  const input = body === undefined ? [] : [JSON.stringify(body)];
  const request = Readable.from(input);
  request.method = method;
  request.url = url;
  request.headers = cookie ? { cookie } : {};
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(payload) { this.payload = payload; }
  };
  await devApiHandler(request, response);
  return {
    statusCode: response.statusCode,
    headers: response.headers,
    json: () => JSON.parse(response.payload)
  };
}

test('demo API sets manual COFRE balance without changing its transaction history', async () => {
  const login = await request('POST', '/api/login', { username: 'gabriel', password: 'teste123' });
  assert.equal(login.statusCode, 200);
  const cookie = login.headers['Set-Cookie'].split(';')[0];

  const deposit = await request('POST', '/api/records', {
    collection: 'lancamentos',
    data: { type: 'out', value: 100, cofre: 'deposit' }
  }, cookie);
  assert.equal(deposit.statusCode, 201);

  const update = await request('POST', '/api/cofre-set-balance', { balance: 25 }, cookie);
  assert.equal(update.statusCode, 200);
  assert.deepEqual(update.json(), { balance: 25 });

  const config = await request('GET', '/api/records?collection=config', undefined, cookie);
  assert.equal(config.statusCode, 200);
  assert.equal(config.json().find(record => record.id === 'cofre').value, -75);

  const invalid = await request('POST', '/api/cofre-set-balance', { balance: -1 }, cookie);
  assert.equal(invalid.statusCode, 400);
});
