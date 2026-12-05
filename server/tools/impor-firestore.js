'use strict';
/*
 * Impor SELURUH dokumen Firestore (termasuk subkoleksi) ke PostgreSQL server PPAPI.
 * Membaca lewat REST API Firestore dengan akun layanan (service account) proyek ppapi-web.
 * Tidak mengubah apa pun di Firebase (hanya baca). Dokumen yang sudah ada di PostgreSQL ditimpa.
 *
 *   DATABASE_URL=postgres://... node tools/impor-firestore.js /rahasia/akun-layanan.json [--kering]
 *
 *   --kering   hanya menghitung dokumen per koleksi, tidak menulis ke PostgreSQL
 * Uji terhadap emulator: FIRESTORE_EMULATOR_HOST=127.0.0.1:8089 FIRESTORE_PROJECT=ppapi-web (tanpa berkas akun).
 */
const fs = require('fs');
const crypto = require('crypto');
const { Store } = require('../src/db');
const { Ts, Bytes } = require('../src/rules');

const args = process.argv.slice(2);
const DRY = args.includes('--kering');
const keyFile = args.find((a) => !a.startsWith('--'));
const EMU = process.env.FIRESTORE_EMULATOR_HOST;
const sa = keyFile ? JSON.parse(fs.readFileSync(keyFile, 'utf8')) : null;
const PROJECT = process.env.FIRESTORE_PROJECT || (sa && sa.project_id);
if (!PROJECT || (!sa && !EMU)) {
  console.error('Pemakaian: node tools/impor-firestore.js <akun-layanan.json> [--kering]');
  process.exit(2);
}
const ROOT = (EMU ? 'http://' + EMU : 'https://firestore.googleapis.com') + '/v1/projects/' + PROJECT + '/databases/(default)/documents';

/* ---------- token OAuth dari akun layanan (JWT RS256), tanpa pustaka tambahan */
let token = null, tokenExp = 0;
async function bearer() {
  if (EMU) return 'owner';
  if (token && Date.now() < tokenExp - 60000) return token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig })
  });
  const j = await r.json();
  if (!r.ok) throw new Error('gagal memperoleh token Google: ' + JSON.stringify(j));
  token = j.access_token; tokenExp = Date.now() + j.expires_in * 1000;
  return token;
}
async function call(url, opts) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ authorization: 'Bearer ' + await bearer(), 'content-type': 'application/json' }, (opts || {}).headers) }));
    if (r.ok) return r.json();
    const t = await r.text();
    if ((r.status === 429 || r.status >= 500) && i < 5) { await new Promise((s) => setTimeout(s, 1000 * 2 ** i)); continue; }
    throw new Error(r.status + ' ' + url + ' ' + t.slice(0, 300));
  }
}

/* ---------- nilai REST Firestore → nilai server */
function val(v) {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return new Ts(Date.parse(v.timestampValue));
  if ('bytesValue' in v) return new Bytes(Buffer.from(v.bytesValue, 'base64'));
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val);
  if ('mapValue' in v) return fields(v.mapValue.fields);
  if ('referenceValue' in v) return v.referenceValue.replace(/^projects\/[^/]+\/databases\/\(default\)\/documents\//, '');
  if ('geoPointValue' in v) return { latitude: v.geoPointValue.latitude || 0, longitude: v.geoPointValue.longitude || 0 };
  throw new Error('jenis nilai tidak dikenal: ' + Object.keys(v).join());
}
function fields(f) { const o = {}; for (const k of Object.keys(f || {})) o[k] = val(f[k]); return o; }

async function collectionIds(parent) {
  const ids = []; let pageToken;
  do {
    const j = await call((parent ? ROOT + '/' + parent : ROOT) + ':listCollectionIds', { method: 'POST', body: JSON.stringify({ pageSize: 300, pageToken }) });
    ids.push(...(j.collectionIds || [])); pageToken = j.nextPageToken;
  } while (pageToken);
  return ids;
}

const counts = {};
let total = 0;
async function walk(store, parent) {
  for (const id of await collectionIds(parent)) {
    const coll = parent ? parent + '/' + id : id;
    let pageToken;
    do {
      /* showMissing: dokumen "kosong" yang hanya punya subkoleksi tetap ditelusuri */
      const q = new URLSearchParams({ pageSize: '300', showMissing: 'true' });
      if (pageToken) q.set('pageToken', pageToken);
      const j = await call(ROOT + '/' + coll + '?' + q);
      for (const d of j.documents || []) {
        const path = d.name.split('/documents/')[1];
        if (d.fields || d.createTime) {
          const key = coll.replace(/\/[^/]+\//g, '/{id}/');
          counts[key] = (counts[key] || 0) + 1; total++;
          if (!DRY) await store.putRaw(path, fields(d.fields), { create: Date.parse(d.createTime), update: Date.parse(d.updateTime) });
        }
        await walk(store, path);
      }
      pageToken = j.nextPageToken;
    } while (pageToken);
  }
}

(async () => {
  const store = DRY ? null : new Store({ connectionString: process.env.DATABASE_URL });
  if (store) await store.init();
  await walk(store, '');
  for (const k of Object.keys(counts).sort()) console.log(String(counts[k]).padStart(6) + '  ' + k);
  console.log((DRY ? '[kering] ' : '') + total + ' dokumen ' + (DRY ? 'ditemukan' : 'diimpor') + '.');
  if (store) await store.close();
})().catch((e) => { console.error(e.message || e); process.exit(1); });
