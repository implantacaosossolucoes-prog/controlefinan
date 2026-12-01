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

test('demo API lists, edits and deletes manual COFRE movements with a deletion reason', async () => {
  const login = await request('POST', '/api/login', { username: 'gabriel', password: 'teste123' });
  assert.equal(login.statusCode, 200);
  const cookie = login.headers['Set-Cookie'].split(';')[0];

  const deposit = await request('POST', '/api/records', {
    collection: 'lancamentos',
    data: { type: 'out', value: 100, cofre: 'deposit' }
  }, cookie);
  assert.equal(deposit.statusCode, 201);

  const update = await request('POST', '/api/cofre-set-balance', { balance: 25 }, cookie);
  assert.equal(update.statusCode, 201);
  assert.equal(update.json().balance, 25);

  const movements = await request('GET', '/api/records?collection=lancamentos', undefined, cookie);
  const manual = movements.json().find(record => record.id === update.json().id);
  assert.equal(manual.value, 25);
  assert.equal(manual.cofre, 'manual');
  assert.equal(manual.cofreDelta, -75);

  const invalid = await request('POST', '/api/cofre-set-balance', { balance: -1 }, cookie);
  assert.equal(invalid.statusCode, 400);

  const edited = await request('PUT', `/api/records?collection=lancamentos&id=${manual.id}`, {
    data: { ...manual, value: 50 }
  }, cookie);
  assert.equal(edited.statusCode, 200);
  const afterEdit = await request('GET', '/api/records?collection=lancamentos', undefined, cookie);
  const updatedManual = afterEdit.json().find(record => record.id === manual.id);
  assert.equal(updatedManual.value, 50);
  assert.equal(updatedManual.cofreDelta, -50);

  const noReason = await request('DELETE', `/api/records?collection=lancamentos&id=${manual.id}`, {}, cookie);
  assert.equal(noReason.statusCode, 400);
  const deleted = await request('DELETE', `/api/records?collection=lancamentos&id=${manual.id}`, { reason: 'Correção de saldo' }, cookie);
  assert.equal(deleted.statusCode, 200);
});
