'use strict';
/*
 * Nilai dokumen: penyandian di kabel/JSONB dan penerapan operasi tulis (set, set+merge, update,
 * delete) beserta transformasi (serverTimestamp, delete, increment, arrayUnion, arrayRemove).
 *
 * Bentuk JSON bertanda:
 *   {"__t":"ts","v":<milidetik>}         stempel waktu
 *   {"__t":"bytes","v":"<base64>"}       data biner (Blob)
 *   {"__t":"fv","op":"serverTimestamp"}  transformasi (hanya pada permintaan tulis)
 *   {"__t":"fv","op":"delete"}
 *   {"__t":"fv","op":"increment","v":n}
 *   {"__t":"fv","op":"arrayUnion","v":[...]} / "arrayRemove"
 */
const { Ts, Bytes, eq } = require('./rules');

class FV { constructor(op, v) { this.op = op; this.v = v; } }
class WriteError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

const MAX_DEPTH = 20;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function isPlain(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype; }

/* JSON -> nilai internal. allowFv: transformasi hanya sah pada data tulis. */
function decode(j, allowFv, depth) {
  depth = depth || 0;
  if (depth > MAX_DEPTH) throw new WriteError('invalid-argument', 'dokumen terlalu dalam');
  if (j === null || typeof j === 'string' || typeof j === 'boolean') return j;
  if (typeof j === 'number') { if (!isFinite(j)) throw new WriteError('invalid-argument', 'angka tidak sah'); return j; }
  if (Array.isArray(j)) return j.map((x) => {
    const v = decode(x, false, depth + 1);
    if (Array.isArray(v)) throw new WriteError('invalid-argument', 'list di dalam list tidak didukung');
    return v;
  });
  if (isPlain(j)) {
    if (has(j, '__t')) {
      if (j.__t === 'ts') {
        if (typeof j.v !== 'number' || !isFinite(j.v)) throw new WriteError('invalid-argument', 'stempel waktu tidak sah');
        return new Ts(j.v);
      }
      if (j.__t === 'bytes') {
        if (typeof j.v !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(j.v)) throw new WriteError('invalid-argument', 'bytes tidak sah');
        return new Bytes(Buffer.from(j.v, 'base64'));
      }
      if (j.__t === 'fv' && allowFv) {
        if (['serverTimestamp', 'delete'].includes(j.op)) return new FV(j.op);
        if (j.op === 'increment' && typeof j.v === 'number') return new FV('increment', j.v);
        if ((j.op === 'arrayUnion' || j.op === 'arrayRemove') && Array.isArray(j.v)) return new FV(j.op, j.v.map((x) => decode(x, false, depth + 1)));
      }
      throw new WriteError('invalid-argument', 'nilai bertanda tidak sah');
    }
    const o = {};
    for (const k of Object.keys(j)) {
      if (k === '' || k.length > 1500) throw new WriteError('invalid-argument', 'nama kolom tidak sah');
      o[k] = decode(j[k], allowFv, depth + 1);
    }
    return o;
  }
  throw new WriteError('invalid-argument', 'nilai tidak sah');
}

function encode(v) {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Ts) return { __t: 'ts', v: v.ms };
  if (v instanceof Bytes) return { __t: 'bytes', v: v.buf.toString('base64') };
  if (Array.isArray(v)) return v.map(encode);
  const o = {};
  for (const k of Object.keys(v)) o[k] = encode(v[k]);
  return o;
}

/* ukuran kira-kira (batas Firestore 1 MiB per dokumen) */
function sizeOf(v) {
  if (v === null) return 1;
  if (typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 8;
  if (typeof v === 'string') return Buffer.byteLength(v) + 1;
  if (v instanceof Ts) return 8;
  if (v instanceof Bytes) return v.buf.length;
  if (Array.isArray(v)) return v.reduce((a, x) => a + sizeOf(x), 0);
  return Object.keys(v).reduce((a, k) => a + Buffer.byteLength(k) + 1 + sizeOf(v[k]), 0) + 32;
}

function clone(v) {
  if (v === null || typeof v !== 'object' || v instanceof Ts || v instanceof Bytes) return v;
  if (Array.isArray(v)) return v.map(clone);
  const o = {}; for (const k of Object.keys(v)) o[k] = clone(v[k]); return o;
}

function resolveFv(fv, prev, now) {
  switch (fv.op) {
    case 'serverTimestamp': return now;
    case 'increment': return (typeof prev === 'number' ? prev : 0) + fv.v;
    case 'arrayUnion': { const out = Array.isArray(prev) ? prev.slice() : []; for (const x of fv.v) if (!out.some((y) => eq(x, y))) out.push(x); return out; }
    case 'arrayRemove': return Array.isArray(prev) ? prev.filter((y) => !fv.v.some((x) => eq(x, y))) : [];
    default: throw new WriteError('invalid-argument', 'transformasi tidak sah di sini');
  }
}

/* ganti semua FV pada nilai baru (tanpa penggabungan); delete tidak sah di sini */
function materialize(v, prev, now) {
  if (v instanceof FV) return resolveFv(v, prev, now);
  if (isPlain(v)) {
    const o = {};
    for (const k of Object.keys(v)) {
      const p = isPlain(prev) && has(prev, k) ? prev[k] : undefined;
      if (v[k] instanceof FV && v[k].op === 'delete') throw new WriteError('invalid-argument', 'FieldValue.delete() hanya untuk update atau set merge');
      o[k] = materialize(v[k], p, now);
    }
    return o;
  }
  return v;
}

function deepMerge(prev, patch, now) {
  const out = isPlain(prev) ? clone(prev) : {};
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (v instanceof FV && v.op === 'delete') { delete out[k]; continue; }
    if (isPlain(v)) out[k] = deepMerge(has(out, k) ? out[k] : undefined, v, now);
    else out[k] = materialize(v, has(out, k) ? out[k] : undefined, now);
  }
  return out;
}

/*
 * write: {op:'set', data, merge?:bool} | {op:'update', data} | {op:'delete'}
 *   + precondition opsional: {exists:true|false} (create memakai exists:false)
 * prev: data lama (internal) atau null. Hasil: data baru atau null (dihapus).
 */
function applyWrite(prev, w, now) {
  if (w.precondition && has(w.precondition, 'exists')) {
    if (w.precondition.exists && prev == null) throw new WriteError('not-found', 'dokumen tidak ditemukan');
    if (!w.precondition.exists && prev != null) throw new WriteError('already-exists', 'dokumen sudah ada');
  }
  if (w.op === 'delete') return null;
  if (!isPlain(w.data)) throw new WriteError('invalid-argument', 'data harus berupa map');
  if (w.op === 'set') return w.merge ? deepMerge(prev, w.data, now) : materialize(w.data, prev || {}, now);
  if (w.op === 'update') {
    if (prev == null) throw new WriteError('not-found', 'dokumen tidak ditemukan');
    const out = clone(prev);
    for (const key of Object.keys(w.data)) {
      const parts = key.split('.');
      let cur = out;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!isPlain(cur[parts[i]])) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      const last = parts[parts.length - 1];
      const v = w.data[key];
      if (v instanceof FV && v.op === 'delete') delete cur[last];
      else cur[last] = materialize(v, has(cur, last) ? cur[last] : undefined, now);
    }
    return out;
  }
  throw new WriteError('invalid-argument', 'operasi tulis tidak dikenal');
}

module.exports = { decode, encode, applyWrite, sizeOf, clone, FV, WriteError, isPlain };
