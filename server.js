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

// Railway sets RAILWAY_VOLUME_MOUNT_PATH when a volume is attached, so data and logins survive redeploys
const DATA_DIR     = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const DATA_FILE    = path.join(DATA_DIR, 'data.json');
const SESSION_FILE = path.join(DATA_DIR, 'sessions.json');
const SESSION_MS   = 365 * 24 * 60 * 60 * 1000;   // stay logged in for a year, renewed each time the app opens
const PAGE_FILE = 'home.html';

// ---------------------------------------------------------------------
// Storage: Upstash Redis when it is connected (Vercel), normal files otherwise (your computer)
// ---------------------------------------------------------------------
const REDIS_URL   = process.env.UPSTASH_REDIS_REST_URL   || process.env.KV_REST_API_URL   || '';
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const USE_REDIS   = Boolean(REDIS_URL && REDIS_TOKEN);

async function redis(...command) {
  const response = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  });
  const out = await response.json().catch(() => ({}));
  if (!response.ok || out.error) throw new Error(out.error || `Database error ${response.status}`);
  return out.result;
}

function needDatabase() {
  if (process.env.VERCEL && !USE_REDIS) {
    throw new Error('Database is not connected. Connect Upstash Redis to this project in Vercel, then redeploy.');
  }
}

// Logins are saved as hashes, so a restart or redeploy does not log anyone out.
const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');

function readSessionFile() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); }
  catch { return {}; }
}
function writeSessionFile(all) {
  try { fs.writeFileSync(SESSION_FILE, JSON.stringify(all)); }
  catch (e) { console.log('Could not save sessions:', e.message); }
}

async function saveSession(token) {
  needDatabase();
  const key = hashToken(token);
  if (USE_REDIS) return redis('SET', `session:${key}`, '1', 'EX', SESSION_MS / 1000);
  writeSessionFile({ ...readSessionFile(), [key]: Date.now() + SESSION_MS });
}

async function deleteSession(token) {
  needDatabase();
  const key = hashToken(token);
  if (USE_REDIS) return redis('DEL', `session:${key}`);
  const all = readSessionFile();
  delete all[key];
  writeSessionFile(all);
}

async function startSession(req, res, oldToken) {
  const token = oldToken || crypto.randomBytes(32).toString('hex');
  await saveSession(token);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  return token;   // the page also keeps it, for phones/apps that drop cookies
}

// Installable-app files
const MANIFEST = JSON.stringify({
  name: 'Vikas Tours And Travels', short_name: 'Vikas Tours', start_url: '/', scope: '/',
  display: 'standalone', background_color: '#0a1f44', theme_color: '#0a1f44',
  icons: [
    { src: '/images/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: '/images/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
  ]
});
const SW_CODE = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});`;

// Every list the app saves. "tolls" is new: toll amounts you saved from real FASTag bills.
const blankData = {
  students: [],
  bookings: [],
  buses:    [],
  trips:    [],
  drivers:  [],
  tolls:    []
};

const IMAGE_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.svg': 'image/svg+xml'
};

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
function readDataFile() {
  try {
    return { ...blankData, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
  } catch {
    return { ...blankData };
  }
}

// Which version of the data each logged-in device has loaded
const versionOf = text => crypto.createHash('sha256').update(text || '').digest('hex');
const seenKey   = token => `seen:${hashToken(token)}`;

async function readData(token) {
  needDatabase();
  if (!USE_REDIS) return readDataFile();
  const saved = await redis('GET', 'data');
  await redis('SET', seenKey(token), versionOf(saved), 'EX', 30 * 24 * 60 * 60);
  // Until the first save, start from the data.json that was uploaded with the code
  return saved ? { ...blankData, ...JSON.parse(saved) } : readDataFile();
}

const blocked = message => Object.assign(new Error(message), { status: 409 });
const countItems = d => Object.keys(blankData).reduce((n, k) => n + (d[k]?.length || 0), 0);

async function saveData(data, token) {
  needDatabase();
  if (!USE_REDIS) {
    // Write to a temporary file first, then swap it in, so a crash can't corrupt data.json
    const temp = DATA_FILE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(data, null, 2));
    fs.renameSync(temp, DATA_FILE);
    return;
  }

  // Only one save at a time
  if (!(await redis('SET', 'lock', '1', 'NX', 'EX', 10))) {
    throw blocked('Another save is in progress. Refresh the page and try again.');
  }
  try {
    const previous = await redis('GET', 'data');

    // An old page must not overwrite newer changes
    if ((await redis('GET', seenKey(token))) !== versionOf(previous)) {
      throw blocked('NOT SAVED. The data changed on another device. Refresh the page (close and reopen the app), then enter it again.');
    }

    if (previous) {
      // Never let an empty page wipe everything
      if (countItems(data) === 0 && countItems(JSON.parse(previous)) > 1) {
        throw blocked('NOT SAVED: this would delete all your data. Refresh the page and try again.');
      }
      // Keep copies: the last 100 versions, plus one per day for 90 days
      const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      await redis('LPUSH', 'history', previous);
      await redis('LTRIM', 'history', 0, 99);
      await redis('SET', `backup:${day}`, previous, 'NX', 'EX', 90 * 24 * 60 * 60);
    }

    const next = JSON.stringify(data);
    await redis('SET', 'data', next);
    await redis('SET', seenKey(token), versionOf(next), 'EX', 30 * 24 * 60 * 60);
  } finally {
    await redis('DEL', 'lock');
  }
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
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
  return req.headers['x-session-token'] || (req.headers.cookie || '')
    .split(';').map(x => x.trim())
    .find(x => x.startsWith('session='))
    ?.slice(8);
}

async function isSignedIn(req) {
  const token = getToken(req);
  if (!token) return false;
  needDatabase();
  const key = hashToken(token);
  if (USE_REDIS) return Boolean(await redis('GET', `session:${key}`));
  return (readSessionFile()[key] || 0) > Date.now();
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
      if (token) await deleteSession(token);
      res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return send(res, 200, { ok: true });
    }

    // ---------- Everything else under /api needs a login ----------
    if (url.pathname.startsWith('/api/')) {
      if (!(await isSignedIn(req))) return send(res, 401, { error: 'Please log in again.' });

      // The app calls this on start: if it succeeds the device is still logged in (and the year starts again)
      if (req.method === 'GET' && url.pathname === '/api/me') {
        const token = await startSession(req, res, getToken(req));
        // The app is starting afresh: it must load the data again before it can save
        if (USE_REDIS) await redis('DEL', seenKey(token));
        return send(res, 200, { ok: true, token });
      }

      // Which toll source is switched on
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return send(res, 200, { tollProvider: tollProvider() });
      }

      // Load saved data
      if (req.method === 'GET' && url.pathname === '/api/data') {
        return send(res, 200, await readData(getToken(req)));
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
        await saveData(clean, getToken(req));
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
    send(res, 200, html, 'text/html; charset=utf-8');

  } catch (error) {
    send(res, error.status || 500, { error: error.message || 'Server error.' });
  }
});

server.listen(PORT, () => {
  console.log(`Vikas Tours And Travels is running at http://localhost:${PORT}`);
  const p = tollProvider();
  console.log(p === 'none'
    ? 'Toll lookup: OFF (add TOLLGURU_API_KEY in .env for live toll prices; estimates are used until then)'
    : `Toll lookup: ON (${p})`);
});
