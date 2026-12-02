// =====================================================================
// Server for Vikas Tours And Travels
// Run with:  node server.js
//
// Settings can go in a file named ".env" next to this file, one per line:
//   TOLLGURU_API_KEY=your_key_here
//   GOOGLE_MAPS_API_KEY=your_key_here      (optional fallback)
//   LOGIN_ID=...   LOGIN_PASSWORD=...   PORT=3000
// =====================================================================

const http   = require('node:http');
const fs     = require('node:fs');
const path   = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');

// ---------------------------------------------------------------------
// Tiny .env reader (no packages needed)
// ---------------------------------------------------------------------
try {
  const envText = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch { /* no .env file, that is fine */ }

// ---------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------
const PORT           = Number(process.env.PORT || 3000);
const LOGIN_ID       = process.env.LOGIN_ID       || 'Madhav7457';
const LOGIN_PASSWORD = process.env.LOGIN_PASSWORD || 'Madhav@7457';

const TOLLGURU_KEY     = process.env.TOLLGURU_API_KEY || '';
const TOLLGURU_SERVICE = process.env.TOLLGURU_SERVICE || 'gmaps'; // map service TollGuru should use
const MAPS_KEY         = process.env.GOOGLE_MAPS_API_KEY || '';

// Neon PostgreSQL storage. If DATABASE_URL is not configured, local JSON
// storage remains available for local development only.
const DATA_DIR     = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const DATA_FILE    = path.join(DATA_DIR, 'data.json');
const SESSION_FILE = path.join(DATA_DIR, 'sessions.json');
const SESSION_MS   = 365 * 24 * 60 * 60 * 1000;
const PAGE_FILE = 'home.html';

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

if (pool) {
  pool.on('error', err => console.error('Unexpected PostgreSQL pool error:', err.message));
}

const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');
const sessions = new Map();

function readLocalData() {
  try {
    return { ...blankData, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
  } catch {
    return { ...blankData };
  }
}

function readLocalSessions() {
  try {
    const now = Date.now();
    return new Map(Object.entries(JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')))
      .filter(([, exp]) => Number(exp) > now));
  } catch {
    return new Map();
  }
}

function persistLocalSessions() {
  try {
    const temp = SESSION_FILE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(sessions)));
    fs.renameSync(temp, SESSION_FILE);
  } catch (e) {
    console.log('Could not save local sessions:', e.message);
  }
}

async function initStorage() {
  if (!pool) {
    for (const [tokenHash, expiry] of readLocalSessions()) sessions.set(tokenHash, expiry);
    console.warn('DATABASE_URL is not set: using local JSON storage (not persistent on Render Free).');
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_data (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at BIGINT NOT NULL
    )
  `);

  const current = await pool.query('SELECT id FROM app_data WHERE id = 1');
  if (current.rowCount === 0) {
    // One-time import: existing repository data.json is copied only if Neon is empty.
    const initialData = readLocalData();
    await pool.query(
      'INSERT INTO app_data (id, payload) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING',
      [JSON.stringify(initialData)]
    );
    console.log('Initial data.json import completed (or blank data initialized).');
  }

  const savedSessions = await pool.query(
    'SELECT token_hash, expires_at FROM app_sessions WHERE expires_at > $1',
    [Date.now()]
  );
  for (const row of savedSessions.rows) {
    sessions.set(row.token_hash, Number(row.expires_at));
  }
  console.log('Neon PostgreSQL storage connected.');
}


async function readData() {
  if (!pool) return readLocalData();
  const result = await pool.query('SELECT payload FROM app_data WHERE id = 1');
  return result.rows[0]
    ? { ...blankData, ...result.rows[0].payload }
    : { ...blankData };
}

async function saveData(data) {
  if (!pool) {
    const temp = DATA_FILE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(data, null, 2));
    fs.renameSync(temp, DATA_FILE);
    return;
  }
  await pool.query(
    `INSERT INTO app_data (id, payload, updated_at)
     VALUES (1, $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE
     SET payload = EXCLUDED.payload, updated_at = NOW()`,
    [JSON.stringify(data)]
  );
}

async function startSession(req, res, oldToken) {
  const token = oldToken || crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const expiresAt = Date.now() + SESSION_MS;
  sessions.set(tokenHash, expiresAt);

  if (pool) {
    await pool.query(
      `INSERT INTO app_sessions (token_hash, expires_at) VALUES ($1, $2)
       ON CONFLICT (token_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [tokenHash, expiresAt]
    );
  } else {
    persistLocalSessions();
  }

  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  return token;
}

async function endSession(token) {
  if (!token) return;
  const tokenHash = hashToken(token);
  sessions.delete(tokenHash);
  if (pool) {
    await pool.query('DELETE FROM app_sessions WHERE token_hash = $1', [tokenHash]);
  } else {
    persistLocalSessions();
  }
}

async function isSignedIn(req) {
  const token = getToken(req);
  if (!token) return false;
  const tokenHash = hashToken(token);
  const exp = sessions.get(tokenHash);
  if (!exp) return false;
  if (exp < Date.now()) {
    await endSession(token);
    return false;
  }
  return true;
}

async function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function getToken(req) {
  const fromHeader = req.headers['x-session-token'];
  if (fromHeader) return String(fromHeader);
  return (req.headers.cookie || '')
    .split(';').map(x => x.trim())
    .find(x => x.startsWith('session='))
    ?.slice(8);
}
function tollProvider() {
  if (TOLLGURU_KEY) return 'tollguru';
  if (MAPS_KEY)     return 'google';
  return 'none';
}

// ---------------------------------------------------------------------
// Toll lookups
// Each returns: [{ km, toll, plazas:[{name,cost}] }]  (one entry per route, ONE WAY)
// ---------------------------------------------------------------------

// TollGuru: has bus classes for India (2AxlesBus, 3AxlesBus) and FASTag / cash prices.
async function tollFromTollGuru({ a, b, vehicle, pay }) {
  const response = await fetch('https://apis.tollguru.com/toll/v2/origin-destination-waypoints', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': TOLLGURU_KEY },
    body: JSON.stringify({
      from: { lat: a.lat, lng: a.lon },
      to:   { lat: b.lat, lng: b.lon },
      serviceProvider: TOLLGURU_SERVICE,
      vehicle: { type: vehicle }
    })
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.message || result.error?.message || `TollGuru error ${response.status}`);
  }

  const money = v => (typeof v === 'number' && isFinite(v)) ? v : null;

  return (result.routes || []).map(r => {
    const dist = r.summary?.distance;
    let km = typeof dist?.value === 'number' ? dist.value / 1000 : parseFloat(dist?.metric);
    if (!isFinite(km)) km = null;

    const c = r.costs || {};
    let toll = pay === 'cash' ? (money(c.cash) ?? money(c.tag)) : (money(c.tag) ?? money(c.cash));
    if (toll === null && r.summary?.hasTolls === false) toll = 0;

    const plazas = (r.tolls || []).map(t => ({
      name: t.name || t.road || 'Toll plaza',
      cost: pay === 'cash' ? (money(t.cashCost) ?? money(t.tagCost)) : (money(t.tagCost) ?? money(t.cashCost))
    }));

    return { km, toll, plazas };
  });
}

// Google Routes: India FASTag is supported, but Google has no bus class,
// so the price it returns is for a normal vehicle. The page labels it that way.
async function tollFromGoogle({ a, b, pay }) {
  const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': MAPS_KEY,
      'X-Goog-FieldMask': 'routes.distanceMeters,routes.travelAdvisory.tollInfo'
    },
    body: JSON.stringify({
      origin:      { location: { latLng: { latitude: a.lat, longitude: a.lon } } },
      destination: { location: { latLng: { latitude: b.lat, longitude: b.lon } } },
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_AWARE_OPTIMAL',
      computeAlternativeRoutes: true,
      extraComputations: ['TOLLS'],
      routeModifiers: {
        vehicleInfo: { emissionType: 'DIESEL' },
        tollPasses: pay === 'cash' ? [] : ['IN_FASTAG']
      }
    })
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.message || 'Google could not calculate the toll.');

  return (result.routes || []).map(r => {
    const price = r.travelAdvisory?.tollInfo?.estimatedPrice?.[0];
    const toll  = price ? Number(price.units || 0) + Number(price.nanos || 0) / 1e9 : null;
    return { km: (r.distanceMeters || 0) / 1000, toll, plazas: [], carRate: true };
  });
}

// ---------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    // ---------- Render health check ----------
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return send(res, 200, { ok: true, service: 'vikas-tours' });
    }

    // ---------- Login ----------
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const { id, password } = await readBody(req);
      if (id !== LOGIN_ID || password !== LOGIN_PASSWORD) {
        return send(res, 401, { error: 'Login ID or password is incorrect.' });
      }
           const token = await startSession(req, res);
      return send(res, 200, { ok: true, token });
    }

    // ---------- Logout ----------
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      const token = getToken(req);
      if (token) await endSession(token);
            res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
      return send(res, 200, { ok: true });
    }

    // ---------- Everything else under /api needs a login ----------
    if (url.pathname.startsWith('/api/')) {
      if (!(await isSignedIn(req))) return send(res, 401, { error: 'Please log in again.' });

      // The app calls this on start: if it succeeds the device is still logged in (and the year starts again)
      if (req.method === 'GET' && url.pathname === '/api/me') {
                const token = await startSession(req, res, getToken(req));
        return send(res, 200, { ok: true, token });
      }

      // Which toll source is switched on
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return send(res, 200, { tollProvider: tollProvider() });
      }

      // Load saved data
      if (req.method === 'GET' && url.pathname === '/api/data') {
        return send(res, 200, await readData());
      }

      // Save data
      if (req.method === 'PUT' && url.pathname === '/api/data') {
        const data = await readBody(req);
        const clean = {};
        for (const key of Object.keys(blankData)) {
          const value = data[key] === undefined ? [] : data[key];   // older pages may not send "tolls"
          if (!Array.isArray(value)) return send(res, 400, { error: `Invalid ${key} data.` });
          clean[key] = value;
        }
        await saveData(clean);
        return send(res, 200, { ok: true });
      }

      // Live toll lookup
      if (req.method === 'POST' && url.pathname === '/api/toll') {
        const provider = tollProvider();
        if (provider === 'none') {
          return send(res, 503, { error: 'No toll service is set up yet. Add TOLLGURU_API_KEY to the .env file.' });
        }

        const { a, b, vehicle, pay } = await readBody(req);
        const ok = p => p && isFinite(p.lat) && isFinite(p.lon);
        if (!ok(a) || !ok(b)) return send(res, 400, { error: 'Start and destination positions are missing.' });

        const input = {
          a: { lat: Number(a.lat), lon: Number(a.lon) },
          b: { lat: Number(b.lat), lon: Number(b.lon) },
          vehicle: ['2AxlesBus', '3AxlesBus'].includes(vehicle) ? vehicle : '2AxlesBus',
          pay: pay === 'cash' ? 'cash' : 'tag'
        };

        try {
          const routes = provider === 'tollguru' ? await tollFromTollGuru(input) : await tollFromGoogle(input);
          return send(res, 200, { provider, routes });
        } catch (error) {
          return send(res, 502, { error: error.message || 'Toll lookup failed.' });
        }
      }

      return send(res, 404, { error: 'API endpoint not found.' });
    }

    // ---------- Pictures from the "images" folder ----------
    if (req.method === 'GET' && url.pathname.startsWith('/images/')) {
      const file = path.join(__dirname, 'images', path.basename(url.pathname));
      const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
      if (!type || !fs.existsSync(file)) {
        return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
      }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600' });
      return res.end(fs.readFileSync(file));
    }

    if (req.method === 'GET' && url.pathname === '/manifest.webmanifest') {
      return send(res, 200, MANIFEST, 'application/manifest+json; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/sw.js') {
      res.setHeader('Cache-Control', 'no-cache');
      return send(res, 200, SW_CODE, 'text/javascript; charset=utf-8');
    }

    // ---------- The web page ----------
    const requested = url.pathname === '/' ? `/${PAGE_FILE}` : url.pathname;
    if (path.basename(requested) !== PAGE_FILE) {
      return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    }
    const html = fs.readFileSync(path.join(__dirname, PAGE_FILE), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(html);

  } catch (error) {
    send(res, 500, { error: error.message || 'Server error.' });
  }
});

initStorage().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Vikas Tours And Travels is running at http://localhost:${PORT}`);
    const p = tollProvider();
    console.log(p === 'none'
      ? 'Toll lookup: OFF (add TOLLGURU_API_KEY in the Render environment for live toll prices)'
      : `Toll lookup: ON (${p})`);
  });
}).catch(error => {
  console.error('Could not initialize storage:', error);
  process.exit(1);
});
