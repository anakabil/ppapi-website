'use strict';
/*
 * Impor akun Firebase Authentication ke tabel users, dengan UID yang SAMA (dokumen members/{uid},
 * admins/{uid}, dan lain-lain tetap tersambung). Sandi tidak perlu diatur ulang: hash scrypt Firebase
 * disimpan apa adanya (fb$hash$salt) dan diganti hash server sendiri saat pengguna pertama kali masuk.
 *
 * 1) Ekspor (di komputer yang sudah login firebase-tools):
 *      firebase auth:export akun.json --format=json --project ppapi-web
 * 2) Parameter hash: Firebase Console › Authentication › Users › menu ⋮ › Password hash parameters
 *    → isi sebagai variabel lingkungan FIREBASE_HASH_* di Coolify (bukan di repositori).
 * 3) DATABASE_URL=postgres://... node tools/impor-akun.js akun.json
 *
 * Akun yang sudah ada (UID sama) diperbarui; sesi lama tidak terpengaruh.
 */
const fs = require('fs');
const { Pool } = require('pg');

const file = process.argv[2];
if (!file) { console.error('Pemakaian: node tools/impor-akun.js akun.json'); process.exit(2); }
const users = (JSON.parse(fs.readFileSync(file, 'utf8')).users || []);

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const { Store } = require('../src/db');
  const st = new Store({ connectionString: process.env.DATABASE_URL }); await st.init(); await st.close();
  let n = 0, pw = 0, g = 0, skip = 0;
  for (const u of users) {
    if (!u.localId) { skip++; continue; }
    const email = u.email ? String(u.email).trim().toLowerCase() : null;
    const google = (u.providerUserInfo || []).find((p) => p.providerId === 'google.com');
    const hash = u.passwordHash && u.salt ? 'fb$' + u.passwordHash + '$' + u.salt : null;
    await pool.query(
      `INSERT INTO users (uid, email, email_verified, display_name, photo_url, phone, password_hash, google_sub, disabled, created_at, last_login_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (uid) DO UPDATE SET email = EXCLUDED.email, email_verified = EXCLUDED.email_verified, display_name = EXCLUDED.display_name,
         photo_url = EXCLUDED.photo_url, phone = EXCLUDED.phone, password_hash = COALESCE(EXCLUDED.password_hash, users.password_hash),
         google_sub = COALESCE(EXCLUDED.google_sub, users.google_sub), disabled = EXCLUDED.disabled`,
      [u.localId, email, !!u.emailVerified, u.displayName || '', u.photoUrl || '', u.phoneNumber || null, hash,
        google ? String(google.rawId) : null, !!u.disabled,
        new Date(Number(u.createdAt) || Date.now()), u.lastSignedInAt ? new Date(Number(u.lastSignedInAt)) : null]);
    n++; if (hash) pw++; if (google) g++;
  }
  console.log(n + ' akun diimpor (' + pw + ' dengan sandi, ' + g + ' dengan Google' + (skip ? ', ' + skip + ' dilewati' : '') + ').');
  const phoneOnly = users.filter((u) => !u.email && u.phoneNumber).length;
  if (phoneOnly) console.log('Perhatian: ' + phoneOnly + ' akun hanya memakai nomor telepon; masuk lewat SMS belum tersedia di server VPS.');
  await pool.end();
})().catch((e) => { console.error(e.message || e); process.exit(1); });
