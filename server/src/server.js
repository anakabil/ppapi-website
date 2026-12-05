'use strict';
/*
 * Server PPAPI: satu proses Node yang menyajikan situs statis (folder site/) dan API:
 *   /api/auth/*   akun (lihat auth.js)
 *   /api/db/*     dokumen: get, query, commit (aturan keamanan = site/firestore.rules)
 *   /api/health   pemeriksaan kesehatan (Coolify)
 * Konfigurasi lewat variabel lingkungan (lihat server/README.md). TLS ditangani proxy Coolify.
 */
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const { compile } = require('./rules');
const { decode, encode, WriteError } = require('./values');
const { Store } = require('./db');
const { Denied } = require('./engine');
const { AuthService, AuthError } = require('./auth');

const ENV = process.env;
const PORT = Number(ENV.PORT || 3000);
const SITE_DIR = path.resolve(ENV.SITE_DIR || path.join(__dirname, '..', '..', 'site'));
const RULES_FILE = path.resolve(ENV.RULES_FILE || path.join(SITE_DIR, 'firestore.rules'));
const MAX_BODY = 12 * 1024 * 1024;
const COOKIE = '__Host-ppapi_sesi';
const COOKIE_DEV = 'ppapi_sesi';
const SECURE_COOKIE = ENV.COOKIE_SECURE !== '0';

/* ------------------------------------------------------------------ bantu HTTP */
function send(res, status, body, headers) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, Object.assign({ 'Content-Length': buf.length }, headers || {}));
  res.end(buf);
}
function json(res, status, obj, headers) {
  send(res, status, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
}
const STATUS = {
  'permission-denied': 403, 'unauthenticated': 401, 'invalid-argument': 400, 'not-found': 404, 'already-exists': 409,
  'aborted': 409, 'failed-precondition': 400, 'resource-exhausted': 429, 'unavailable': 503
};
function apiError(res, e) {
  if (e instanceof Denied) return json(res, 403, { error: { code: 'permission-denied', message: 'Missing or insufficient permissions.' } });
  if (e instanceof AuthError) return json(res, e.status || 400, { error: { code: e.code, message: e.code } });
  if (e instanceof WriteError || (e && STATUS[e.code])) return json(res, STATUS[e.code] || 400, { error: { code: e.code, message: e.message } });
  console.error('[galat]', e && e.stack || e);
  return json(res, 500, { error: { code: 'internal', message: 'Terjadi galat pada server.' } });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('permintaan terlalu besar'), { code: 'invalid-argument' })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(Object.assign(new Error('JSON tidak sah'), { code: 'invalid-argument' })); }
    });
    req.on('error', reject);
  });
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionCookie(value, maxAge) {
  const name = SECURE_COOKIE ? COOKIE : COOKIE_DEV;
  const attrs = [name + '=' + encodeURIComponent(value), 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (SECURE_COOKIE) attrs.push('Secure');
  if (maxAge === 0) attrs.push('Max-Age=0');
  else if (maxAge) attrs.push('Max-Age=' + maxAge);
  return attrs.join('; ');
}
function clientIp(req) {
  /* di belakang proxy Coolify (Traefik): ambil alamat paling kanan yang ditambahkan proxy */
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return (ENV.TRUST_PROXY === '1' && xff.length ? xff[xff.length - 1] : req.socket.remoteAddress) || '?';
}

/* pembatas laju sederhana (ember token per IP per kelompok) */
const buckets = new Map();
function limited(ip, group, perMin) {
  const key = group + ':' + ip, now = Date.now();
  let b = buckets.get(key);
  if (!b) { b = { t: perMin, at: now }; buckets.set(key, b); }
  b.t = Math.min(perMin, b.t + ((now - b.at) / 60000) * perMin); b.at = now;
  if (b.t < 1) return true;
  b.t -= 1;
  if (buckets.size > 20000) buckets.clear();
  return false;
}

/* ------------------------------------------------------------------ situs statis */
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.mp4': 'video/mp4', '.md': 'text/plain; charset=utf-8', '.ics': 'text/calendar'
};
const COMPRESSIBLE = /^(text\/|application\/(json|xml|manifest)|image\/svg)/;
const fileCache = new Map();
const HIDDEN = new Set(['firestore.rules']);
async function loadFile(abs) {
  const st = await fsp.stat(abs);
  if (!st.isFile()) return null;
  const c = fileCache.get(abs);
  if (c && c.mtime === st.mtimeMs && c.size === st.size) return c;
  const buf = await fsp.readFile(abs);
  const type = TYPES[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const entry = { buf, gz: COMPRESSIBLE.test(type) && buf.length > 1024 ? zlib.gzipSync(buf, { level: 9 }) : null, type,
    etag: '"' + crypto.createHash('sha1').update(buf).digest('base64').slice(0, 20) + '"', mtime: st.mtimeMs, size: st.size };
  if (buf.length < 8 * 1024 * 1024) fileCache.set(abs, entry);
  return entry;
}
async function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch (e) { return send(res, 400, 'Bad Request'); }
  if (rel.includes('\0')) return send(res, 400, 'Bad Request');
  if (rel.endsWith('/')) rel += 'index.html';
  const abs = path.resolve(SITE_DIR, '.' + path.posix.normalize(rel));
  const base = path.basename(abs);
  let entry = null, status = 200;
  if ((abs + path.sep).startsWith(SITE_DIR + path.sep) && !base.startsWith('.') && !HIDDEN.has(base)) {
    try { entry = await loadFile(abs); } catch (e) { entry = null; }
    if (!entry && !path.extname(abs)) {
      try { entry = await loadFile(abs + '.html'); } catch (e) { entry = null; }
      if (!entry) { try { entry = await loadFile(path.join(abs, 'index.html')); } catch (e) { entry = null; } }
    }
  }
  if (!entry) { status = 404; try { entry = await loadFile(path.join(SITE_DIR, '404.html')); } catch (e) { return send(res, 404, 'Not Found'); } }
  const headers = {
    'Content-Type': entry.type, 'ETag': entry.etag, 'Vary': 'Accept-Encoding',
    'Cache-Control': entry.type.startsWith('text/html') ? 'no-cache' : 'public, max-age=600'
  };
  if (status === 200 && req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); return res.end(); }
  if (req.method === 'HEAD') { res.writeHead(status, headers); return res.end(); }
  if (entry.gz && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    return send(res, status, entry.gz, Object.assign(headers, { 'Content-Encoding': 'gzip' }));
  }
  return send(res, status, entry.buf, headers);
}

/* ------------------------------------------------------------------ penyusunan */
function makeMailer() {
  if (!ENV.SMTP_HOST) {
    return async (m) => { console.warn('[email] SMTP belum diatur; email tidak dikirim:', m.subject, '->', m.to.replace(/(.).*@/, '$1***@')); };
  }
  const nodemailer = require('nodemailer');
  const tx = nodemailer.createTransport({
    host: ENV.SMTP_HOST, port: Number(ENV.SMTP_PORT || 465), secure: Number(ENV.SMTP_PORT || 465) === 465,
    auth: { user: ENV.SMTP_USER, pass: ENV.SMTP_PASS }
  });
  return (m) => tx.sendMail(Object.assign({ from: ENV.SMTP_FROM || ('PPAPI <' + ENV.SMTP_USER + '>') }, m));
}
function firebaseHashParams() {
  if (!ENV.FIREBASE_HASH_SIGNER_KEY) return null;
  return { signerKey: ENV.FIREBASE_HASH_SIGNER_KEY, saltSeparator: ENV.FIREBASE_HASH_SALT_SEPARATOR || '',
    rounds: Number(ENV.FIREBASE_HASH_ROUNDS || 8), memCost: Number(ENV.FIREBASE_HASH_MEM_COST || 14) };
}

function createServer(opts) {
  const store = opts.store;
  const auth = opts.auth;
  let rules = compile(fs.readFileSync(opts.rulesFile || RULES_FILE, 'utf8'));

  async function who(req) {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) return null;
    return auth.authFromToken(h.slice(7));
  }
  function readCookie(req) { const c = cookies(req); return c[COOKIE] || c[COOKIE_DEV] || ''; }
  function sessionReply(res, s) {
    json(res, 200, { user: s.user, token: s.token }, { 'Set-Cookie': sessionCookie(s.cookie, s.persistent ? s.maxAge : null) });
  }

  const routes = {
    /* -------------------------------------------- akun */
    'POST /api/auth/signup': async (req, res, b) => sessionReply(res, await auth.signUp({ email: b.email, password: b.password, name: b.name, remember: b.remember, ua: req.headers['user-agent'] })),
    'POST /api/auth/signin': async (req, res, b) => sessionReply(res, await auth.signIn({ email: b.email, password: b.password, remember: b.remember, ua: req.headers['user-agent'] })),
    'POST /api/auth/google': async (req, res, b) => sessionReply(res, await auth.signInGoogle({ credential: b.credential, remember: b.remember, ua: req.headers['user-agent'] })),
    'POST /api/auth/session': async (req, res) => {
      const s = await auth.refresh(readCookie(req));
      if (!s) return json(res, 200, { user: null, token: null });
      return json(res, 200, s);
    },
    'POST /api/auth/signout': async (req, res) => {
      await auth.signOut(readCookie(req));
      json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
    },
    'POST /api/auth/profile': async (req, res, b, a) => {
      if (!a) throw new AuthError('auth/no-current-user', 401);
      json(res, 200, { user: await auth.updateProfile(a.uid, { displayName: b.displayName, photoURL: b.photoURL }) });
    },
    'POST /api/auth/me': async (req, res, b, a) => {
      if (!a) return json(res, 200, { user: null });
      const s = await auth.refresh(readCookie(req));
      json(res, 200, s || { user: await auth.me(a.uid) });
    },
    'POST /api/auth/send-verification': async (req, res, b, a) => {
      if (!a) throw new AuthError('auth/no-current-user', 401);
      json(res, 200, { ok: await auth.sendVerification(a.uid, b.continueUrl) });
    },
    'POST /api/auth/send-reset': async (req, res, b) => json(res, 200, { ok: await auth.sendReset(b.email, b.continueUrl) }),
    'POST /api/auth/verify-email': async (req, res, b) => json(res, 200, await auth.applyVerify(b.oobCode)),
    'POST /api/auth/check-reset': async (req, res, b) => json(res, 200, await auth.checkReset(b.oobCode)),
    'POST /api/auth/confirm-reset': async (req, res, b) => json(res, 200, await auth.confirmReset(b.oobCode, b.newPassword)),
    'GET /api/auth/config': async (req, res) => json(res, 200, { googleClientId: ENV.GOOGLE_CLIENT_ID || '', phone: false }),

    /* -------------------------------------------- dokumen */
    'POST /api/db/get': async (req, res, b, a) => {
      const d = await store.get(rules, a, String(b.path || ''));
      json(res, 200, d ? { exists: true, data: encode(d.data), version: d.version, createTime: d.createTime, updateTime: d.updateTime } : { exists: false });
    },
    'POST /api/db/query': async (req, res, b, a) => {
      const docs = await store.query(rules, a, { coll: String(b.coll || ''), filters: b.filters, orderBy: b.orderBy, limit: b.limit });
      json(res, 200, { docs: docs.map((d) => ({ path: d.path, data: encode(d.data), version: d.version, createTime: d.createTime, updateTime: d.updateTime })) });
    },
    'POST /api/db/commit': async (req, res, b, a) => {
      if (!Array.isArray(b.writes)) throw Object.assign(new Error('writes wajib'), { code: 'invalid-argument' });
      const writes = b.writes.map((w) => ({
        path: String(w.path || ''), op: w.op, merge: !!w.merge,
        precondition: w.precondition && typeof w.precondition.exists === 'boolean' ? { exists: w.precondition.exists } : undefined,
        data: w.op === 'delete' ? undefined : decode(w.data, true)
      }));
      for (const w of writes) if (!['set', 'update', 'delete'].includes(w.op)) throw Object.assign(new Error('op tidak sah'), { code: 'invalid-argument' });
      const reads = Array.isArray(b.reads) ? b.reads.map((r) => ({ path: String(r.path || ''), version: r.version == null ? null : Number(r.version) })) : [];
      json(res, 200, await store.commit(rules, a, writes, reads));
    },
    'GET /api/health': async (req, res) => {
      try { await store.pool.query('SELECT 1'); json(res, 200, { ok: true }); }
      catch (e) { json(res, 503, { ok: false }); }
    }
  };

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    const url = new URL(req.url, 'http://x');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (SECURE_COOKIE) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.on('finish', () => { if (url.pathname.startsWith('/api/') && ENV.LOG_API !== '0') console.log(req.method, url.pathname, res.statusCode, (Date.now() - t0) + 'ms'); });
    try {
      if (url.pathname.startsWith('/api/')) {
        const key = req.method + ' ' + url.pathname;
        const h = routes[key];
        if (!h) return json(res, 404, { error: { code: 'not-found', message: 'endpoint tidak dikenal' } });
        const ip = clientIp(req);
        const group = url.pathname.startsWith('/api/auth/') && !/session|me|config/.test(url.pathname) ? 'auth' : 'api';
        if (limited(ip, group, group === 'auth' ? 30 : 1200)) return json(res, 429, { error: { code: 'resource-exhausted', message: 'Terlalu banyak permintaan. Coba lagi sebentar lagi.' } });
        /* header khusus mencegah formulir lintas situs (CSRF) memanggil API */
        if (req.method === 'POST' && req.headers['x-ppapi'] !== '1') return json(res, 403, { error: { code: 'permission-denied', message: 'header X-PPAPI wajib' } });
        const body = req.method === 'POST' ? await readBody(req) : {};
        const a = await who(req);
        return await h(req, res, body, a);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed');
      return await serveStatic(req, res, url.pathname);
    } catch (e) { return apiError(res, e); }
  });
  server.reloadRules = () => { rules = compile(fs.readFileSync(opts.rulesFile || RULES_FILE, 'utf8')); };
  return server;
}

async function main() {
  const store = new Store({ connectionString: ENV.DATABASE_URL });
  await store.init();
  const auth = new AuthService({
    pool: store.pool, secret: ENV.AUTH_SECRET, googleClientId: ENV.GOOGLE_CLIENT_ID, firebaseHash: firebaseHashParams(),
    mailer: makeMailer(), publicUrl: ENV.PUBLIC_URL || 'https://ppapi.or.id'
  });
  const server = createServer({ store, auth });
  server.listen(PORT, () => console.log('[PPAPI] server berjalan di port ' + PORT + ', situs: ' + SITE_DIR));
  const stop = () => { server.close(() => store.close().then(() => process.exit(0))); setTimeout(() => process.exit(0), 8000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  /* bersihkan sesi & kode kedaluwarsa tiap jam */
  setInterval(() => {
    store.pool.query('DELETE FROM sessions WHERE expires_at < now()').catch(() => {});
    store.pool.query("DELETE FROM action_codes WHERE expires_at < now() - interval '7 days'").catch(() => {});
  }, 3600000).unref();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { createServer, Store, AuthService };
