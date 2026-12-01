import { randomUUID } from 'node:crypto';
import { validateRecordData } from './shared/data.js';
import { getWeatherForecast } from './shared/weather.js';

const collections = new Set(['config', 'lancamentos', 'contas', 'vacas', 'bezerros', 'lavouras']);
const users = new Set(['gabriel', 'alipio']);
const cookieName = 'cf_demo_session';
const sessions = new Map();
const records = new Map([...collections].map(name => [name, new Map()]));
const calfPhotos = new Map();
const deletionAudit = [];
const activityLogs = [];
const locationHistory = [];
const password = process.env.LOCAL_DEMO_PASSWORD || 'teste123';

function send(response, status, payload, headers = {}) {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
  response.end(JSON.stringify(payload));
}

async function parseBody(request, maxBytes = 1_000_000) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > maxBytes) throw Object.assign(new Error('A solicitação excedeu o limite permitido.'), { statusCode: 413 });
  }
  try {
    return JSON.parse(body || '{}');
  } catch {
    throw Object.assign(new Error('JSON inválido.'), { statusCode: 400 });
  }
}

function sessionFor(request) {
  const token = (request.headers.cookie || '').split(';')
    .map(value => value.trim())
    .find(value => value.startsWith(`${cookieName}=`))
    ?.slice(cookieName.length + 1);
  return token ? sessions.get(token) : null;
}

function cookie(value, maxAge, secure) {
  const secureFlag = secure ? '; Secure' : '';
  return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureFlag}`;
}

function calfPhotoKey(id, kind) {
  return `${id}:${kind}`;
}

export default async function devApiHandler(request, response) {
  const url = new URL(request.url, 'http://localhost');
  const route = url.pathname.split('/').filter(Boolean).at(-1);
  const secure = request.headers['x-forwarded-proto']?.split(',')[0].trim() === 'https';

  try {
    if (request.method === 'POST' && route === 'login') {
      const body = await parseBody(request);
      if (!users.has(body.username) || typeof body.password !== 'string' || body.password !== password) {
        return send(response, 401, { error: 'Usuário ou senha inválidos.' });
      }
      activityLogs.push({
        id: activityLogs.length + 1,
        username: body.username,
        event_type: 'login',
        target: 'login',
        field_name: null,
        created_at: new Date().toISOString()
      });
      const token = randomUUID();
      sessions.set(token, body.username);
      return send(response, 200, { username: body.username }, {
        'Set-Cookie': cookie(token, 86400, secure)
      });
    }

    if (request.method === 'POST' && route === 'logout') {
      const token = (request.headers.cookie || '').split(';')
        .map(value => value.trim())
        .find(value => value.startsWith(`${cookieName}=`))
        ?.slice(cookieName.length + 1);
      const username = token ? sessions.get(token) : null;
      if (username) {
        activityLogs.push({
          id: activityLogs.length + 1,
          username,
          event_type: 'logout',
          target: 'logout',
          field_name: null,
          created_at: new Date().toISOString()
        });
        sessions.delete(token);
      }
      return send(response, 200, { ok: true }, { 'Set-Cookie': cookie('', 0, secure) });
    }

    if (request.method === 'GET' && route === 'session') {
      const username = sessionFor(request);
      return username
        ? send(response, 200, { username })
        : send(response, 401, { error: 'Sua sessão expirou. Entre novamente.' });
    }

    if (!sessionFor(request)) return send(response, 401, { error: 'Sua sessão expirou. Entre novamente.' });

    if (request.method === 'GET' && route === 'maps-config') {
      return send(response, 200, { apiKey: process.env.GOOGLE_MAPS_API_KEY || '' });
    }

    if (request.method === 'GET' && route === 'weather') {
      const latitudeValue = url.searchParams.get('latitude');
      const longitudeValue = url.searchParams.get('longitude');
      const latitude = latitudeValue === null || latitudeValue.trim() === '' ? NaN : Number(latitudeValue);
      const longitude = longitudeValue === null || longitudeValue.trim() === '' ? NaN : Number(longitudeValue);
      if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
        || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        return send(response, 400, { error: 'Informe coordenadas válidas para consultar a previsão.' });
      }
      if (!process.env.WEATHERAPI_KEY) {
        return send(response, 503, { error: 'Configure WEATHERAPI_KEY no ambiente do servidor para ativar a previsão.' });
      }
      try {
        const forecast = await getWeatherForecast(latitude, longitude, process.env.WEATHERAPI_KEY);
        return send(response, 200, forecast);
      } catch (error) {
        if (Number.isInteger(error.statusCode)) return send(response, error.statusCode, { error: error.message });
        throw error;
      }
    }

    if (route === 'location-history') {
      if (sessionFor(request) !== 'alipio') {
        return send(response, 403, { error: 'Somente o usuário Alipio pode acessar o histórico de localização.' });
      }
      if (request.method === 'POST') {
        const body = await parseBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || !Number.isFinite(body.latitude) || body.latitude < -90 || body.latitude > 90
          || !Number.isFinite(body.longitude) || body.longitude < -180 || body.longitude > 180
          || !Number.isFinite(body.accuracy) || body.accuracy < 0 || body.accuracy > 10_000_000) {
          return send(response, 400, { error: 'A localização contém coordenadas ou precisão inválidas.' });
        }
        const entry = {
          id: randomUUID(),
          username: 'alipio',
          latitude: body.latitude,
          longitude: body.longitude,
          accuracy: body.accuracy,
          recorded_at: new Date().toISOString()
        };
        locationHistory.push(entry);
        return send(response, 201, { entry });
      }
      if (request.method === 'GET') {
        const offsetText = url.searchParams.get('offset') || '0';
        if (!/^(0|[1-9]\d*)$/.test(offsetText) || Number(offsetText) > 1_000_000) {
          return send(response, 400, { error: 'A página do histórico é inválida.' });
        }
        const offset = Number(offsetText);
        const entries = locationHistory.slice().reverse().slice(offset, offset + 101);
        return send(response, 200, { entries: entries.slice(0, 100), hasMore: entries.length > 100 });
      }
      return send(response, 405, { error: 'Método não permitido.' }, { Allow: 'GET, POST' });
    }

    if (route === 'activity') {
      const username = sessionFor(request);
      if (request.method === 'POST') {
        const body = await parseBody(request);
        if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > 100
          || body.events.some(event => !event || typeof event !== 'object' || Array.isArray(event)
            || !['click', 'change'].includes(event.type)
            || typeof event.target !== 'string' || !event.target.trim() || event.target.length > 250
            || (event.field !== undefined && (typeof event.field !== 'string'
              || !event.field.trim() || event.field.length > 120)))) {
          return send(response, 400, { error: 'O lote de atividades contém eventos inválidos.' });
        }
        for (const event of body.events) {
          activityLogs.push({
            id: activityLogs.length + 1,
            username,
            event_type: event.type,
            target: event.target.trim(),
            field_name: event.field?.trim() || null,
            created_at: new Date().toISOString()
          });
        }
        return send(response, 200, { logged: body.events.length });
      }
      if (request.method === 'GET') {
        if (username !== 'alipio') return send(response, 403, { error: 'Somente o usuário Alipio pode consultar os logs.' });
        return send(response, 200, activityLogs.slice(-1000).reverse());
      }
    }

    if (request.method === 'GET' && route === 'deletions') {
      if (sessionFor(request) !== 'alipio') {
        return send(response, 403, { error: 'Somente o usuário Alipio pode consultar as exclusões.' });
      }
      return send(response, 200, deletionAudit.slice(-500).reverse());
    }

    if (request.method === 'POST' && route === 'pay-bill') {
      const body = await parseBody(request);
      const bill = records.get('contas').get(body.id);
      if (!bill) return send(response, 404, { error: 'A conta não está mais disponível.' });
      const movementId = randomUUID();
      const movement = {
        type: 'out',
        value: bill.value,
        desc: bill.desc || '',
        cat: 'Contas a pagar',
        date: body.date,
        who: body.who || '',
        ts: Date.now()
      };
      deletionAudit.push({
        id: deletionAudit.length + 1,
        collection: 'contas',
        record_id: body.id,
        record_data: structuredClone(bill),
        reason: 'Conta paga.',
        deleted_by: sessionFor(request),
        deleted_at: new Date().toISOString()
      });
      records.get('lancamentos').set(movementId, movement);
      records.get('contas').delete(body.id);
      return send(response, 200, { id: movementId });
    }

    if (request.method === 'POST' && route === 'cofre-set-balance') {
      const body = await parseBody(request);
      if (!Number.isFinite(body.balance) || body.balance < 0 || body.balance > 1_000_000_000_000) {
        return send(response, 400, { error: 'Informe um saldo manual válido para o COFRE.' });
      }
      let currentBalance = records.get('config').get('cofre')?.value || 0;
      for (const movement of records.get('lancamentos').values()) {
        if (movement.cofre === 'deposit' && movement.type === 'out' && typeof movement.value === 'number') {
          currentBalance += movement.value;
        } else if (movement.cofre === 'withdrawal' && movement.type === 'in' && typeof movement.value === 'number') {
          currentBalance -= movement.value;
        } else if (movement.cofre === 'manual' && typeof movement.cofreDelta === 'number') {
          currentBalance += movement.cofreDelta;
        }
      }
      const username = sessionFor(request);
      const movement = {
        type: 'in',
        value: body.balance,
        desc: 'Saldo manual do COFRE',
        cat: 'COFRE',
        date: new Date().toISOString().slice(0, 10),
        who: username === 'alipio' ? 'Alipio' : 'Gabriel',
        cofre: 'manual',
        cofreDelta: body.balance - currentBalance,
        ts: Date.now()
      };
      const id = randomUUID();
      if (validateRecordData('lancamentos', id, movement)) {
        return send(response, 400, { error: 'Não foi possível registrar esse ajuste de saldo do COFRE.' });
      }
      records.get('lancamentos').set(id, movement);
      return send(response, 201, { id, balance: body.balance });
    }

    if (route === 'calf-photos') {
      const calfId = url.searchParams.get('calfId');
      const kind = url.searchParams.get('kind');
      if (!calfId || !['animal', 'tag'].includes(kind)) return send(response, 400, { error: 'Identificação da foto inválida.' });
      const calf = records.get('bezerros').get(calfId);
      if (!calf) return send(response, 404, { error: 'Bezerro não encontrado.' });
      const key = calfPhotoKey(calfId, kind);
      const field = kind === 'animal' ? 'photoAnimal' : 'photoTag';

      if (request.method === 'POST') {
        if (request.headers['content-type'] !== 'image/jpeg') {
          return send(response, 400, { error: 'A imagem enviada é inválida.' });
        }
        let image = request.body;
        if (typeof image === 'string') image = Buffer.from(image, 'binary');
        if (!Buffer.isBuffer(image)) {
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 700_000) return send(response, 413, { error: 'A foto excede o limite de tamanho.' });
            chunks.push(chunk);
          }
          image = Buffer.concat(chunks, size);
        }
        if (!image.length || image.length > 700_000) {
          return send(response, 413, { error: 'A foto excede o limite de tamanho.' });
        }
        if (image.subarray(0, 3).toString('hex') !== 'ffd8ff') return send(response, 400, { error: 'Envie uma foto válida em formato JPEG.' });
        calfPhotos.set(key, image);
        const version = randomUUID();
        return send(response, 200, { saved: true, field, version });
      }

      if (request.method === 'DELETE') {
        calfPhotos.delete(key);
        delete calf[field];
        delete calf[`${field}Version`];
        return send(response, 200, { deleted: true, field });
      }

      if (request.method === 'GET') {
        const image = calfPhotos.get(key);
        if (!calf[field] || !image) return send(response, 404, { error: 'Foto não cadastrada.' });
        response.statusCode = 200;
        response.setHeader('Content-Type', 'image/jpeg');
        response.setHeader('Cache-Control', 'private, max-age=86400, immutable');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.end(image);
        return;
      }

      return send(response, 405, { error: 'Método não permitido.' }, { Allow: 'GET, POST, DELETE' });
    }

    const collection = url.searchParams.get('collection');
    const id = url.searchParams.get('id');
    if (collection && !collections.has(collection)) return send(response, 400, { error: 'Coleção inválida.' });

    if (request.method === 'GET' && route === 'records') {
      const selected = collection ? [collection] : [...collections];
      return send(response, 200, selected.flatMap(name =>
        [...records.get(name)].map(([recordId, data]) => ({ ...data, id: recordId, collection: name }))
      ));
    }

    if (request.method === 'POST' && route === 'records') {
      const body = await parseBody(request);
      if (!collections.has(body.collection) || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
        return send(response, 400, { error: 'Registro inválido.' });
      }
      if (body.collection === 'lancamentos' && body.data.cofre === 'manual') {
        return send(response, 400, { error: 'Use a operação de saldo manual do COFRE para criar esse lançamento.' });
      }
      const newId = randomUUID();
      records.get(body.collection).set(newId, body.data);
      return send(response, 201, { id: newId });
    }

    if (request.method === 'PUT' && route === 'records') {
      const body = await parseBody(request);
      if (!collection || !id || !collections.has(collection)
        || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
        return send(response, 400, { error: 'Registro inválido.' });
      }
      if (collection === 'config' && id === 'cofre') {
        return send(response, 400, { error: 'Atualize o saldo guardado pela operação de saldo manual do COFRE.' });
      }
      let data = body.data;
      if (collection === 'lancamentos') {
        const existing = records.get(collection).get(id);
        if (existing?.cofre === 'manual' || data.cofre === 'manual') {
          if (existing?.cofre !== 'manual' || data.cofre !== 'manual'
            || validateRecordData(collection, id, data)) {
            return send(response, 400, { error: 'Lançamento manual do COFRE inválido.' });
          }
          let currentBalance = records.get('config').get('cofre')?.value || 0;
          for (const [movementId, movement] of records.get('lancamentos')) {
            if (movementId === id) continue;
            if (movement.cofre === 'deposit' && movement.type === 'out' && typeof movement.value === 'number') currentBalance += movement.value;
            else if (movement.cofre === 'withdrawal' && movement.type === 'in' && typeof movement.value === 'number') currentBalance -= movement.value;
            else if (movement.cofre === 'manual' && typeof movement.cofreDelta === 'number') currentBalance += movement.cofreDelta;
          }
          const cofreDelta = data.value - currentBalance;
          if (!Number.isFinite(cofreDelta) || Math.abs(cofreDelta) > 1_000_000_000_000) {
            return send(response, 400, { error: 'O ajuste do COFRE excede o limite permitido.' });
          }
          data = { ...data, cofreDelta };
        } else if (existing?.cofre) {
          return send(response, 400, { error: 'Movimentações do COFRE não podem ser editadas.' });
        }
      }
      records.get(collection).set(id, data);
      return send(response, 200, { id });
    }

    if (request.method === 'DELETE' && route === 'records') {
      if (!collection || !id || !collections.has(collection)) return send(response, 400, { error: 'Registro inválido.' });
      if (collection === 'config' && id === 'cofre') {
        return send(response, 400, { error: 'O saldo-base do COFRE não pode ser excluído diretamente.' });
      }
      const body = await parseBody(request);
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason || reason.length > 1000) {
        return send(response, 400, { error: 'Informe uma justificativa de até 1.000 caracteres para excluir o registro.' });
      }
      const data = records.get(collection).get(id);
      if (!data) return send(response, 404, { error: 'Registro não encontrado.' });
      if (collection === 'lancamentos' && data.cofre && data.cofre !== 'manual') {
        return send(response, 400, { error: 'Movimentações do COFRE não podem ser excluídas.' });
      }
      deletionAudit.push({
        id: deletionAudit.length + 1,
        collection,
        record_id: id,
        record_data: structuredClone(data),
        reason,
        deleted_by: sessionFor(request),
        deleted_at: new Date().toISOString()
      });
      if (collection === 'bezerros') {
        calfPhotos.delete(calfPhotoKey(id, 'animal'));
        calfPhotos.delete(calfPhotoKey(id, 'tag'));
      }
      records.get(collection).delete(id);
      return send(response, 200, { ok: true });
    }

    return send(response, 404, { error: 'Rota não encontrada.' });
  } catch (error) {
    console.error('Local demo API request failed:', error);
    const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    return send(response, status, { error: status === 500 ? 'Não foi possível concluir a operação.' : error.message });
  }
}
