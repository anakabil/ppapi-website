'use strict';
/*
 * Penyimpanan dokumen di PostgreSQL. Satu baris = satu dokumen (path lengkap), isi dalam JSONB
 * dengan nilai bertanda (lihat values.js). Setiap commit berjalan dalam satu transaksi SQL dengan
 * kunci advisory per path sehingga tulis serentak pada dokumen yang sama berurutan, dan aturan
 * keamanan dievaluasi terhadap data yang sudah terkunci.
 */
const { Pool } = require('pg');
const { decode, encode } = require('./values');
const E = require('./engine');
const { Ts, Bytes, eq } = require('./rules');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  path        TEXT PRIMARY KEY COLLATE "C",
  coll        TEXT NOT NULL COLLATE "C",
  data        JSONB NOT NULL,
  version     BIGINT NOT NULL DEFAULT 1,
  create_time TIMESTAMPTZ NOT NULL DEFAULT now(),
  update_time TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS docs_coll_idx ON docs (coll, path);
CREATE TABLE IF NOT EXISTS users (
  uid            TEXT PRIMARY KEY,
  email          TEXT UNIQUE,
  email_verified BOOLEAN NOT NULL DEFAULT false,
  display_name   TEXT NOT NULL DEFAULT '',
  photo_url      TEXT NOT NULL DEFAULT '',
  phone          TEXT,
  password_hash  TEXT,
  google_sub     TEXT UNIQUE,
  disabled       BOOLEAN NOT NULL DEFAULT false,
  token_version  INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at  TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  uid         TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  user_agent  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_uid_idx ON sessions (uid);
CREATE TABLE IF NOT EXISTS action_codes (
  code        TEXT PRIMARY KEY,
  uid         TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  email       TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
`;

function collOf(path) { return path.split('/').slice(0, -1).join('/'); }

/* urutan nilai seperti Firestore: null < bool < angka < timestamp < string < bytes < list < map */
function typeRank(v) {
  if (v === null) return 0;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 2;
  if (v instanceof Ts) return 3;
  if (typeof v === 'string') return 4;
  if (v instanceof Bytes) return 5;
  if (Array.isArray(v)) return 8;
  return 9;
}
function cmpVal(a, b) {
  const ra = typeRank(a), rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1 || ra === 2) return a < b ? -1 : a > b ? 1 : 0;
  if (ra === 3) return a.ms - b.ms;
  if (ra === 4) return Buffer.compare(Buffer.from(a), Buffer.from(b));
  if (ra === 5) return Buffer.compare(a.buf, b.buf);
  if (ra === 8) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = cmpVal(a[i], b[i]); if (c) return c; }
    return a.length - b.length;
  }
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  for (let i = 0; i < Math.min(ka.length, kb.length); i++) {
    if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
    const c = cmpVal(a[ka[i]], b[kb[i]]); if (c) return c;
  }
  return ka.length - kb.length;
}
function fieldOf(data, field) {
  let cur = data;
  for (const p of field.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || cur instanceof Ts || cur instanceof Bytes || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
    cur = cur[p];
  }
  return cur;
}
function passes(data, f) {
  const v = fieldOf(data, f.field);
  if (v === undefined) return false;
  switch (f.op) {
    case '==': return eq(v, f.value);
    case '!=': return v !== null && !eq(v, f.value);
    case '<': return typeRank(v) === typeRank(f.value) && cmpVal(v, f.value) < 0;
    case '<=': return typeRank(v) === typeRank(f.value) && cmpVal(v, f.value) <= 0;
    case '>': return typeRank(v) === typeRank(f.value) && cmpVal(v, f.value) > 0;
    case '>=': return typeRank(v) === typeRank(f.value) && cmpVal(v, f.value) >= 0;
    case 'array-contains': return Array.isArray(v) && v.some((x) => eq(x, f.value));
    case 'array-contains-any': return Array.isArray(v) && Array.isArray(f.value) && v.some((x) => f.value.some((y) => eq(x, y)));
    case 'in': return Array.isArray(f.value) && f.value.some((y) => eq(v, y));
    case 'not-in': return Array.isArray(f.value) && !f.value.some((y) => eq(v, y));
    default: throw Object.assign(new Error('operator kueri tidak didukung: ' + f.op), { code: 'invalid-argument' });
  }
}

class Store {
  constructor(opts) {
    this.pool = new Pool(Object.assign({ max: 10, idleTimeoutMillis: 30000 }, opts));
  }
  async init() { await this.pool.query(SCHEMA); }
  async close() { await this.pool.end(); }

  rowToDoc(r) {
    return { path: r.path, data: decode(r.data, false), version: Number(r.version), createTime: r.create_time.getTime(), updateTime: r.update_time.getTime() };
  }
  async readRaw(client, path) {
    const r = await client.query('SELECT path, data, version, create_time, update_time FROM docs WHERE path = $1', [path]);
    return r.rows.length ? this.rowToDoc(r.rows[0]) : null;
  }

  /* get satu dokumen dengan pemeriksaan aturan */
  async get(rules, auth, path) {
    const client = await this.pool.connect();
    try {
      const now = new Ts(Date.now());
      const docs = new Map();
      const read = async (p) => { if (!docs.has(p)) docs.set(p, await this.readRaw(client, p)); const d = docs.get(p); return d ? d.data : null; };
      await E.checkGet(rules, { auth, path, now, read });
      return docs.get(path);
    } finally { client.release(); }
  }

  /* kueri koleksi: filter, orderBy, limit */
  async query(rules, auth, q) {
    const client = await this.pool.connect();
    try {
      const now = new Ts(Date.now());
      const filters = (q.filters || []).map((f) => ({ field: String(f.field), op: String(f.op), value: decode(f.value, false) }));
      const limit = q.limit == null ? null : Number(q.limit);
      if (limit != null && (!Number.isInteger(limit) || limit < 0 || limit > 10000)) throw Object.assign(new Error('limit tidak sah'), { code: 'invalid-argument' });
      const read = async (p) => { const d = await this.readRaw(client, p); return d ? d.data : null; };
      await E.checkList(rules, { auth, collPath: q.coll, filters, limit, now, read });
      /* penyaringan kasar di SQL untuk filter kesamaan bernilai skalar, sisanya di sini */
      const where = ['coll = $1'];
      const args = [q.coll];
      for (const f of filters) {
        if (f.op === '==' && !f.field.includes('.') && (typeof f.value === 'string' || typeof f.value === 'boolean')) {
          args.push(JSON.stringify(f.value)); where.push(`data -> $${args.push(f.field)} = $${args.length - 1}::jsonb`);
        }
      }
      const r = await client.query('SELECT path, data, version, create_time, update_time FROM docs WHERE ' + where.join(' AND ') + ' ORDER BY path', args);
      let docs = r.rows.map((x) => this.rowToDoc(x)).filter((d) => filters.every((f) => passes(d.data, f)));
      const orderBy = (q.orderBy || []).map((o) => ({ field: String(o.field), dir: o.dir === 'desc' ? 'desc' : 'asc' }));
      /* Firestore: kolom orderBy wajib ada; lalu urut per kolom, terakhir per id dokumen */
      for (const o of orderBy) docs = docs.filter((d) => fieldOf(d.data, o.field) !== undefined);
      if (orderBy.length) {
        const lastDir = orderBy[orderBy.length - 1].dir;
        docs.sort((a, b) => {
          for (const o of orderBy) {
            const c = cmpVal(fieldOf(a.data, o.field), fieldOf(b.data, o.field));
            if (c) return o.dir === 'desc' ? -c : c;
          }
          const c = a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
          return lastDir === 'desc' ? -c : c;
        });
      }
      if (limit != null) docs = docs.slice(0, limit);
      return docs;
    } finally { client.release(); }
  }

  /*
   * Commit atomik: writes [{path, op, data, merge, precondition}] (data sudah didekode),
   * reads [{path, version|null}] untuk transaksi optimistis. Hasil: {time}
   */
  async commit(rules, auth, writes, reads) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const paths = [...new Set(writes.map((w) => w.path).concat((reads || []).map((r) => r.path)))].sort();
      for (const p of paths) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7))', [p]);
      for (const r of reads || []) {
        const cur = await this.readRaw(client, r.path);
        const curV = cur ? cur.version : null;
        if (curV !== (r.version == null ? null : Number(r.version))) {
          throw Object.assign(new Error('data berubah selama transaksi'), { code: 'aborted' });
        }
      }
      const now = new Ts(Date.now());
      const read = async (p) => { const d = await this.readRaw(client, p); return d ? d.data : null; };
      const result = await E.checkCommit(rules, { auth, writes, now, read });
      const ts = new Date(now.ms);
      for (const r of result) {
        if (r.after == null) await client.query('DELETE FROM docs WHERE path = $1', [r.path]);
        else {
          await client.query(
            `INSERT INTO docs (path, coll, data, version, create_time, update_time) VALUES ($1, $2, $3, 1, $4, $4)
             ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, version = docs.version + 1, update_time = EXCLUDED.update_time`,
            [r.path, collOf(r.path), JSON.stringify(encode(r.after)), ts]);
        }
      }
      await client.query('COMMIT');
      return { time: now.ms };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (x) { /* koneksi sudah putus */ }
      throw e;
    } finally { client.release(); }
  }

  /* tulis tanpa aturan: hanya untuk impor/migrasi dan alat admin server */
  async putRaw(path, data, times) {
    const t = times || {};
    await this.pool.query(
      `INSERT INTO docs (path, coll, data, version, create_time, update_time) VALUES ($1, $2, $3, 1, $4, $5)
       ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, version = docs.version + 1, update_time = EXCLUDED.update_time`,
      [path, collOf(path), JSON.stringify(encode(data)), new Date(t.create || Date.now()), new Date(t.update || Date.now())]);
  }
}

module.exports = { Store, cmpVal, fieldOf, passes, collOf };
