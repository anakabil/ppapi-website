'use strict';
/*
 * Inti keputusan akses: menggabungkan penafsir aturan (rules.js) dengan penerapan tulis
 * (values.js). Tidak bergantung pada basis data: pembacaan dokumen lewat fungsi async `read`.
 *
 * Penafsir aturan bersifat sinkron. Bila aturan memanggil get()/exists() untuk dokumen yang
 * belum dimuat, evaluasi dihentikan dengan NeedDoc, dokumen dimuat, lalu evaluasi diulang.
 */
const { Ts, PathV, RuleError } = require('./rules');
const { applyWrite, WriteError, sizeOf } = require('./values');

class NeedDoc extends Error { constructor(path) { super('need ' + path); this.path = path; } }
class Denied extends Error { constructor(msg) { super(msg || 'Missing or insufficient permissions.'); this.code = 'permission-denied'; } }

const MAX_DOC_BYTES = 1048576;
const MAX_WRITES = 500;

function validDocPath(p) {
  if (typeof p !== 'string' || p.length > 1500) return false;
  const segs = p.split('/');
  return segs.length >= 2 && segs.length % 2 === 0 &&
    segs.every((s) => s !== '' && s !== '.' && s !== '..' && !/^__.*__$/.test(s) && Buffer.byteLength(s) <= 1500);
}
function validCollPath(p) {
  if (typeof p !== 'string') return false;
  const segs = p.split('/');
  return segs.length % 2 === 1 && segs.every((s) => s !== '' && s !== '.' && s !== '..' && !/^__.*__$/.test(s));
}

function makeRequest(auth, now, extra) {
  return Object.assign({ auth: auth || null, time: now }, extra || {});
}
function resourceOf(path, data) {
  if (data == null) return null;
  return { data, id: path.split('/').pop(), __name__: new PathV('/databases/(default)/documents/' + path) };
}

/* jalankan fn(cache) berulang sampai tidak ada dokumen yang kurang */
async function withDocs(cache, read, fn) {
  for (let i = 0; i < 60; i++) {
    try { return fn(); }
    catch (e) {
      if (!(e instanceof NeedDoc)) throw e;
      cache.set(e.path, await read(e.path));
    }
  }
  throw new Denied('terlalu banyak dokumen dirujuk aturan');
}
function getter(cache) {
  return (p) => { if (!cache.has(p)) throw new NeedDoc(p); return cache.get(p); };
}

/* get satu dokumen */
async function checkGet(rules, { auth, path, now, read }) {
  if (!validDocPath(path)) throw new WriteError('invalid-argument', 'path dokumen tidak sah');
  const cache = new Map();
  cache.set(path, await read(path));
  const data = cache.get(path);
  const r = await withDocs(cache, read, () => rules.allowed('get', path, {
    request: makeRequest(auth, now, { path: new PathV('/databases/(default)/documents/' + path), method: 'get' }),
    resource: resourceOf(path, data),
    docGet: getter(cache), docGetAfter: getter(cache)
  }));
  if (!r.ok) throw new Denied();
  return data;
}

/*
 * Kueri: aturan list dievaluasi terhadap batasan kueri (seperti Firestore, aturan bukan filter).
 * resource.data diwakili kolom-kolom yang dibatasi filter kesamaan (==); akses kolom lain
 * menimbulkan galat sehingga kueri ditolak bila aturan memerlukan kolom yang tidak dibatasi.
 */
async function checkList(rules, { auth, collPath, filters, limit, now, read }) {
  if (!validCollPath(collPath)) throw new WriteError('invalid-argument', 'path koleksi tidak sah');
  const eqData = {};
  for (const f of filters || []) if (f.op === '==') eqData[f.field] = f.value;
  const probe = collPath + '/__query__';
  const cache = new Map();
  const r = await withDocs(cache, read, () => rules.allowed('list', probe, {
    request: makeRequest(auth, now, {
      path: new PathV('/databases/(default)/documents/' + probe), method: 'list',
      query: { limit: limit == null ? null : limit, offset: 0, orderBy: null }
    }),
    resource: { data: eqData, id: '__query__', __name__: new PathV('/databases/(default)/documents/' + probe) },
    docGet: getter(cache), docGetAfter: getter(cache)
  }));
  if (!r.ok) throw new Denied();
}

/*
 * Commit atomik. writes: [{path, op, data, merge, precondition, updateTime?}]
 * Hasil: [{path, before, after}] bila diizinkan seluruhnya; selain itu melempar Denied/WriteError.
 */
async function checkCommit(rules, { auth, writes, now, read }) {
  if (!Array.isArray(writes) || writes.length === 0) throw new WriteError('invalid-argument', 'tidak ada operasi tulis');
  if (writes.length > MAX_WRITES) throw new WriteError('invalid-argument', 'terlalu banyak operasi tulis');
  const before = new Map();
  for (const w of writes) {
    if (!validDocPath(w.path)) throw new WriteError('invalid-argument', 'path dokumen tidak sah: ' + w.path);
    if (!before.has(w.path)) before.set(w.path, await read(w.path));
  }
  /* status sesudah seluruh batch */
  const after = new Map(before);
  const steps = [];
  for (const w of writes) {
    const prev = after.get(w.path);
    const next = applyWrite(prev, w, now);
    if (next != null && sizeOf(next) > MAX_DOC_BYTES) throw new WriteError('invalid-argument', 'ukuran dokumen melebihi 1 MiB');
    steps.push({ w, prev, next });
    after.set(w.path, next);
  }
  const cacheB = new Map(before), cacheA = new Map(after);
  const readBefore = getter(cacheB);
  const readAfter = (p) => {
    if (cacheA.has(p)) return cacheA.get(p);
    if (cacheB.has(p)) { cacheA.set(p, cacheB.get(p)); return cacheB.get(p); }
    throw new NeedDoc(p);
  };
  for (const s of steps) {
    const path = s.w.path;
    const original = before.get(path);
    const method = s.next == null ? 'delete' : (original == null ? 'create' : 'update');
    if (s.next == null && original == null) continue; /* hapus dokumen yang memang tidak ada */
    const r = await withDocs(cacheB, read, () => rules.allowed(method, path, {
      request: makeRequest(auth, now, {
        path: new PathV('/databases/(default)/documents/' + path), method,
        resource: s.next == null ? null : resourceOf(path, s.next)
      }),
      resource: resourceOf(path, original),
      docGet: readBefore, docGetAfter: readAfter
    }));
    if (!r.ok) throw new Denied();
  }
  return steps.map((s) => ({ path: s.w.path, before: before.get(s.w.path), after: after.get(s.w.path) }))
    .filter((x, i, arr) => arr.findIndex((y) => y.path === x.path) === i)
    .map((x) => ({ path: x.path, before: x.before, after: after.get(x.path) }));
}

module.exports = { checkGet, checkList, checkCommit, Denied, NeedDoc, validDocPath, validCollPath, Ts, RuleError };
