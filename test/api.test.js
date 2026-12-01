import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/index.js';

const originalEnvironment = {
  APP_SESSION_SECRET: process.env.APP_SESSION_SECRET,
  APP_PASSWORD_GABRIEL: process.env.APP_PASSWORD_GABRIEL,
  APP_PASSWORD_ALIPIO: process.env.APP_PASSWORD_ALIPIO,
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY,
  WEATHERAPI_KEY: process.env.WEATHERAPI_KEY
};

process.env.APP_SESSION_SECRET = 'test-only-session-secret-longer-than-32-bytes';
process.env.APP_PASSWORD_GABRIEL = 'secret-gabriel';
process.env.APP_PASSWORD_ALIPIO = 'secret-alipio';
process.env.SUPABASE_URL = 'https://test-project.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test-key';

function responseRecorder() {
  return {
    headers: {},
    statusCode: 200,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body) { this.body = body; },
    json() { return JSON.parse(this.body); }
  };
}

async function request(method, url, body, cookie = '', headers = {}) {
  const req = { method, url, body, headers: { cookie, ...headers } };
  const res = responseRecorder();
  await handler(req, res);
  return res;
}

async function loginCookie(username = 'gabriel') {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/rpc/write_activity_logs')) return new Response(null, { status: 204 });
    return previousFetch(url, options);
  };
  try {
    const response = await request('POST', '/api/login', {
      username,
      password: username === 'gabriel' ? 'secret-gabriel' : 'secret-alipio'
    });
    assert.equal(response.statusCode, 200);
    return response.headers['set-cookie'].split(';')[0];
  } finally {
    globalThis.fetch = previousFetch;
  }
}

test('successful login and logout are written to the activity log', async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 204 });
  };
  try {
    const login = await request('POST', '/api/login', {
      username: 'alipio',
      password: 'secret-alipio'
    });
    assert.equal(login.statusCode, 200);
    const cookie = login.headers['set-cookie'].split(';')[0];
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/write_activity_logs$/);
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      p_username: 'alipio',
      p_events: [{ type: 'login', target: 'login' }]
    });

    const logout = await request('POST', '/api/logout', undefined, cookie);
    assert.equal(logout.statusCode, 200);
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      p_username: 'alipio',
      p_events: [{ type: 'logout', target: 'logout' }]
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('activity batches use the authenticated user and logs are readable only by Alipio', async () => {
  const cookie = await loginCookie();
  const alipioCookie = await loginCookie('alipio');
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    const saved = await request('POST', '/api/activity', {
      events: [
        { type: 'click', target: 'button#save' },
        { type: 'change', target: 'input#amount', field: 'amount', value: 'should not be forwarded' }
      ]
    }, cookie);
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      p_username: 'gabriel',
      p_events: [
        { type: 'click', target: 'button#save' },
        { type: 'change', target: 'input#amount', field: 'amount' }
      ]
    });

    const denied = await request('GET', '/api/activity', undefined, cookie);
    assert.equal(denied.statusCode, 403);
    assert.equal(calls.length, 1);

    const alipio = await request('GET', '/api/activity', undefined, alipioCookie);
    assert.equal(alipio.statusCode, 200);
    assert.deepEqual(alipio.json(), []);
    assert.match(calls[1].url, /\/rest\/v1\/activity_logs\?/);
    assert.match(calls[1].url, /limit=1000/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('record deletion requires a reason and records its authenticated actor transactionally', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 204 });
  };
  try {
    const missingReason = await request(
      'DELETE',
      '/api/records?collection=contas&id=bill-1',
      {},
      cookie
    );
    assert.equal(missingReason.statusCode, 400);
    assert.equal(calls.length, 0);

    const response = await request(
      'DELETE',
      '/api/records?collection=contas&id=bill-1',
      { reason: '  Conta duplicada  ' },
      cookie
    );
    assert.equal(response.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/delete_record$/);
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      p_collection: 'contas',
      p_record_id: 'bill-1',
      p_reason: 'Conta duplicada',
      p_deleted_by: 'gabriel'
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('deletion history is accessible only to Alipio', async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    const gabriel = await request('GET', '/api/deletions', undefined, await loginCookie());
    assert.equal(gabriel.statusCode, 403);
    assert.equal(calls.length, 0);

    const alipio = await request('GET', '/api/deletions', undefined, await loginCookie('alipio'));
    assert.equal(alipio.statusCode, 200);
    assert.deepEqual(alipio.json(), []);
    assert.match(calls[0], /\/rest\/v1\/deletion_audit\?/);
    assert.match(calls[0], /limit=500/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('location history is private to Alipio and stores validated points', async () => {
  const gabrielCookie = await loginCookie();
  const alipioCookie = await loginCookie('alipio');
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    const body = JSON.parse(options.body || '{}');
    const entry = {
      id: body.id || 'saved-location',
      latitude: body.latitude ?? -23.5,
      longitude: body.longitude ?? -46.6,
      accuracy: body.accuracy ?? 12,
      recorded_at: '2026-11-12T13:00:00.000Z'
    };
    return new Response(JSON.stringify(options.method === 'POST' ? [entry] : [entry]), {
      status: options.method === 'POST' ? 201 : 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    const denied = await request('GET', '/api/location-history', undefined, gabrielCookie);
    assert.equal(denied.statusCode, 403);
    const deniedWrite = await request('POST', '/api/location-history', {
      latitude: -23.5, longitude: -46.6, accuracy: 12
    }, gabrielCookie);
    assert.equal(deniedWrite.statusCode, 403);
    const invalid = await request('POST', '/api/location-history', {
      latitude: 91, longitude: -46.6, accuracy: 12
    }, alipioCookie);
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls.length, 0);

    const saved = await request('POST', '/api/location-history', {
      latitude: -23.5, longitude: -46.6, accuracy: 12
    }, alipioCookie);
    assert.equal(saved.statusCode, 201);
    const inserted = JSON.parse(calls[0].options.body);
    assert.deepEqual({
      username: inserted.username,
      latitude: inserted.latitude,
      longitude: inserted.longitude,
      accuracy: inserted.accuracy
    }, {
      username: 'alipio',
      latitude: -23.5,
      longitude: -46.6,
      accuracy: 12
    });
    assert.match(calls[0].url, /\/rest\/v1\/location_history\?/);

    const history = await request('GET', '/api/location-history', undefined, alipioCookie);
    assert.equal(history.statusCode, 200);
    assert.equal(history.json().entries.length, 1);
    assert.equal(history.json().hasMore, false);
    assert.match(calls[1].url, /\/rest\/v1\/location_history\?/);
    assert.match(calls[1].url, /limit=101/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('production data routes require a signed-in session', async () => {
  const response = await request('GET', '/api/records');
  assert.equal(response.statusCode, 401);
});

test('photo downloads require a session and matching calf photo metadata', async () => {
  const calfId = '123e4567-e89b-42d3-a456-426614174000';
  const url = `/api/calf-photos?calfId=${calfId}&kind=animal`;
  const anonymousResponse = await request('GET', url);
  assert.equal(anonymousResponse.statusCode, 401);

  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async target => {
    calls.push(String(target));
    if (calls.length === 1) {
      return new Response(JSON.stringify([{ data: { photoAnimal: true } }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(Uint8Array.from([0xff, 0xd8, 0xff]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' }
    });
  };
  try {
    const response = await request('GET', url, undefined, cookie);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-type'], 'image/jpeg');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(calls.length, 2);
    assert.match(calls[0], /collection=eq\.bezerros/);
    assert.match(calls[1], /\/storage\/v1\/object\/animal-photos\//);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('photo access is denied if the calf record no longer exists', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const response = await request(
      'GET',
      '/api/calf-photos?calfId=123e4567-e89b-42d3-a456-426614174000&kind=animal',
      undefined,
      cookie
    );
    assert.equal(response.statusCode, 404);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('deleting a calf photo removes only that image and its metadata', async () => {
  const calfId = '123e4567-e89b-42d3-a456-426614174000';
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (target, options) => {
    calls.push({ url: String(target), options });
    if (calls.length === 1) {
      return new Response(JSON.stringify([{
        data: {
          descricao: 'Bezerro',
          photoAnimal: true,
          photoAnimalVersion: 'animal-version',
          photoTag: true,
          photoTagVersion: 'tag-version'
        }
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(null, { status: 204 });
  };
  try {
    const response = await request(
      'DELETE',
      `/api/calf-photos?calfId=${calfId}&kind=animal`,
      undefined,
      cookie
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { deleted: true, field: 'photoAnimal' });
    assert.equal(calls.length, 3);
    assert.match(calls[0].url, /\/rest\/v1\/records\?/);
    assert.match(calls[1].url, /\/storage\/v1\/object\/animal-photos$/);
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      prefixes: [`bezerros/${calfId}/animal.jpg`]
    });
    assert.match(calls[2].url, /\/rest\/v1\/records\?on_conflict=collection,id$/);
    const updated = JSON.parse(calls[2].options.body).data;
    assert.equal(updated.photoAnimal, undefined);
    assert.equal(updated.photoAnimalVersion, undefined);
    assert.equal(updated.photoTag, true);
    assert.equal(updated.photoTagVersion, 'tag-version');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('maps configuration is only available to authenticated sessions', async () => {
  const anonymous = await request('GET', '/api/maps-config');
  assert.equal(anonymous.statusCode, 401);

  process.env.GOOGLE_MAPS_API_KEY = 'browser-key-restricted-by-referrer';
  const response = await request('GET', '/api/maps-config', undefined, await loginCookie());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { apiKey: 'browser-key-restricted-by-referrer' });
});

test('weather endpoint validates coordinates before contacting the provider', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  };
  try {
    const invalid = await request('GET', '/api/weather?latitude=91&longitude=10', undefined, cookie);
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls, 0);

    delete process.env.WEATHERAPI_KEY;
    const missingKey = await request('GET', '/api/weather?latitude=10&longitude=20', undefined, cookie);
    assert.equal(missingKey.statusCode, 503);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('weather endpoint normalizes and caches provider forecasts without exposing the API key', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  process.env.WEATHERAPI_KEY = 'server-only-weather-key';
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return new Response(JSON.stringify({
      location: { name: 'Fazenda' },
      current: { temp_c: 22.4, condition: { text: 'Parcialmente nublado' } },
      forecast: {
        forecastday: [{
          date: '2026-11-09',
          day: { mintemp_c: 15, maxtemp_c: 25, condition: { text: 'Chuva leve' }, daily_chance_of_rain: 60, totalprecip_mm: 3.2 }
        }]
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const url = '/api/weather?latitude=-29.12345&longitude=-53.98765';
    const first = await request('GET', url, undefined, cookie);
    const second = await request('GET', url, undefined, cookie);
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), {
      location: 'Fazenda',
      current: { temperatureC: 22.4, condition: 'Parcialmente nublado' },
      days: [{ date: '2026-11-09', minC: 15, maxC: 25, condition: 'Chuva leve', rainChance: 60, precipitationMm: 3.2 }]
    });
    assert.deepEqual(second.json(), first.json());
    assert.equal(calls.length, 1);
    assert.match(calls[0], /key=server-only-weather-key/);
    assert.match(calls[0], /lang=pt/);
    assert.equal(JSON.stringify(first.json()).includes('server-only-weather-key'), false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('restore sends one validated batch request to the transactional RPC', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 204 });
  };
  try {
    const records = [
      { collection: 'config', id: 'saldo', data: { value: 500 } },
      { collection: 'lancamentos', id: 'movement-1', data: { type: 'in', value: 50, date: '2026-01-10' } }
    ];
    const response = await request('POST', '/api/restore', { records }, cookie);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { restored: 2 });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/restore_records$/);
    assert.deepEqual(JSON.parse(calls[0].options.body), { p_records: records });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('restore rejects duplicate IDs before contacting Supabase', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(null, { status: 204 });
  };
  try {
    const record = { collection: 'config', id: 'saldo', data: { value: 500 } };
    const response = await request('POST', '/api/restore', { records: [record, record] }, cookie);
    assert.equal(response.statusCode, 400);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('restore enforces the request-size limit before contacting Supabase', async () => {
  const cookie = await loginCookie();
  const previousError = console.error;
  console.error = () => {};
  try {
    const response = await request('POST', '/api/restore', {
      records: [],
      oversized: 'x'.repeat(4_000_000)
    }, cookie);
    assert.equal(response.statusCode, 413);
  } finally {
    console.error = previousError;
  }
});

test('record writes reject HTML-capable identifiers before reaching Supabase', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(null, { status: 204 });
  };
  try {
    const response = await request(
      'PUT',
      `/api/records?collection=contas&id=${encodeURIComponent('"><img src=x onerror=alert(1)>')}`,
      { data: { desc: 'Conta', value: 20, due: '2026-01-10' } },
      cookie
    );
    assert.equal(response.statusCode, 400);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('authenticated API can persist crop plots in the shared records table', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 201 });
  };
  try {
    const response = await request('POST', '/api/records', {
      collection: 'lavouras',
      data: {
        kind: 'talhao', nome: 'Talhão Norte', areaHa: 12.5,
        latitude: -29.15, longitude: -53.15,
        boundary: [
          { latitude: -29.1, longitude: -53.1 },
          { latitude: -29.1, longitude: -53.2 },
          { latitude: -29.2, longitude: -53.2 }
        ]
      }
    }, cookie);
    assert.equal(response.statusCode, 201);
    assert.match(calls[0].url, /\/rest\/v1\/records$/);
    assert.equal(JSON.parse(calls[0].options.body).collection, 'lavouras');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('paying a bill uses one transactional RPC instead of separate writes', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 204 });
  };
  try {
    const response = await request('POST', '/api/pay-bill', {
      id: 'bill-1',
      who: 'Gabriel',
      date: '2026-01-10'
    }, cookie);
    assert.equal(response.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/pay_bill$/);
    const payload = JSON.parse(calls[0].options.body);
    assert.equal(payload.p_bill_id, 'bill-1');
    assert.equal(payload.p_who, 'Gabriel');
    assert.equal(payload.p_date, '2026-01-10');
    assert.equal(payload.p_deleted_by, 'gabriel');
    assert.match(payload.p_movement_id, /^[\da-f-]{36}$/i);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('COFRE withdrawals are checked and recorded by one transactional RPC', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 204 });
  };
  try {
    const response = await request('POST', '/api/cofre-withdraw', {
      data: {
        type: 'in', value: 35, desc: 'Retirada', date: '2026-11-12',
        cat: '', who: 'Gabriel', cofre: 'withdrawal'
      }
    }, cookie);
    assert.equal(response.statusCode, 201);
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/withdraw_cofre$/);
    const payload = JSON.parse(calls[0].options.body);
    assert.match(payload.p_record_id, /^[\da-f-]{36}$/i);
    assert.deepEqual(payload.p_data, {
      type: 'in', value: 35, desc: 'Retirada', date: '2026-11-12',
      cat: '', who: 'Gabriel', cofre: 'withdrawal'
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('COFRE deposits use the same balance lock as manual adjustments', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 204 });
  };
  try {
    const response = await request('POST', '/api/records?collection=lancamentos', {
      data: {
        type: 'out', value: 40, desc: 'Depósito', cat: 'COFRE',
        date: '2026-11-12', who: 'Gabriel', cofre: 'deposit'
      }
    }, cookie);
    assert.equal(response.statusCode, 201);
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/deposit_cofre$/);
    const payload = JSON.parse(calls[0].options.body);
    assert.match(payload.p_record_id, /^[\da-f-]{36}$/i);
    assert.equal(payload.p_data.cofre, 'deposit');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('manual COFRE balance creates an audited movement through a validated atomic RPC', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(null, { status: 204 });
  };
  try {
    const invalid = await request('POST', '/api/cofre-set-balance', { balance: -1 }, cookie);
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls.length, 0);

    const response = await request('POST', '/api/cofre-set-balance', { balance: 425.5 }, cookie);
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().balance, 425.5);
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/set_cofre_balance$/);
    const payload = JSON.parse(calls[0].options.body);
    assert.equal(payload.p_balance, 425.5);
    assert.equal(payload.p_username, 'gabriel');
    assert.match(payload.p_record_id, /^[\da-f-]{36}$/i);
    assert.match(payload.p_date, /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('manual COFRE movements can be edited atomically and deleted with an audit reason', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  const existing = {
    type: 'in', value: 100, desc: 'Saldo manual do COFRE', cat: 'COFRE',
    date: '2026-11-12', who: 'Gabriel', cofre: 'manual', cofreDelta: 60, ts: 1
  };
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (!options?.method || options.method === 'GET') {
      return new Response(JSON.stringify([{ data: existing }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(null, { status: 204 });
  };
  try {
    const edited = await request('PUT', '/api/records?collection=lancamentos&id=manual-1', {
      data: { ...existing, value: 150 }
    }, cookie);
    assert.equal(edited.statusCode, 200);
    assert.match(calls[1].url, /\/rest\/v1\/rpc\/edit_cofre_balance$/);
    const editPayload = JSON.parse(calls[1].options.body);
    assert.equal(editPayload.p_record_id, 'manual-1');
    assert.equal(editPayload.p_data.value, 150);
    assert.equal(editPayload.p_data.cofre, 'manual');

    const deleted = await request('DELETE', '/api/records?collection=lancamentos&id=manual-1', {
      reason: 'Saldo informado incorretamente'
    }, cookie);
    assert.equal(deleted.statusCode, 200);
    assert.match(calls[3].url, /\/rest\/v1\/rpc\/delete_record$/);
    assert.equal(JSON.parse(calls[3].options.body).p_reason, 'Saldo informado incorretamente');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('COFRE withdrawals report insufficient funds and cannot bypass the atomic route', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const previousError = console.error;
  let calls = 0;
  console.error = () => {};
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: 'P0001' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    const data = {
      type: 'in', value: 35, desc: 'Retirada', date: '2026-11-12',
      cat: '', who: 'Gabriel', cofre: 'withdrawal'
    };
    const insufficient = await request('POST', '/api/cofre-withdraw', { data }, cookie);
    assert.equal(insufficient.statusCode, 400);
    assert.match(insufficient.json().error, /saldo do COFRE é insuficiente/i);
    assert.equal(calls, 1);

    const bypass = await request('POST', '/api/records', {
      collection: 'lancamentos',
      data
    }, cookie);
    assert.equal(bypass.statusCode, 400);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = previousFetch;
    console.error = previousError;
  }
});

test('COFRE movements cannot be edited but can be deleted with the standard audit trail', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (!options) {
      return new Response(JSON.stringify([{ data: { type: 'in', value: 1, cofre: 'withdrawal' } }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(null, { status: 204 });
  };
  try {
    const id = 'movement-1';
    const edited = await request('PUT', `/api/records?collection=lancamentos&id=${id}`, {
      data: { type: 'in', value: 2, date: '2026-11-12', cofre: 'withdrawal' }
    }, cookie);
    assert.equal(edited.statusCode, 400);
    assert.match(edited.json().error, /não podem ser editad/i);

    const deleted = await request('DELETE', `/api/records?collection=lancamentos&id=${id}`, {
      reason: 'Retirada lançada por engano'
    }, cookie);
    assert.equal(deleted.statusCode, 200);
    assert.equal(calls.length, 3);
    assert.match(calls[2].url, /\/rest\/v1\/rpc\/delete_record$/);
    const auditPayload = JSON.parse(calls[2].options.body);
    assert.equal(auditPayload.p_collection, 'lancamentos');
    assert.equal(auditPayload.p_record_id, id);
    assert.equal(auditPayload.p_reason, 'Retirada lançada por engano');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('a failed transactional RPC returns an error and is never retried record by record', async () => {
  const cookie = await loginCookie();
  const previousFetch = globalThis.fetch;
  const previousError = console.error;
  let calls = 0;
  console.error = () => {};
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: 'TEST_FAILURE' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    const response = await request('POST', '/api/restore', {
      records: [{ collection: 'config', id: 'saldo', data: { value: 500 } }]
    }, cookie);
    assert.equal(response.statusCode, 500);
    assert.match(response.json().error, /não foi possível|recusou/i);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = previousFetch;
    console.error = previousError;
  }
});

test('unknown methods on known API routes are rejected explicitly', async () => {
  const response = await request('PATCH', '/api/records');
  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.allow, 'GET, POST, PUT, DELETE');
});

test.after(() => {
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
