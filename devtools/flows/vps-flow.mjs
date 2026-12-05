/* Uji ujung ke ujung mode VPS: kode situs asli (auth.js, store*.js) di peramban → ppapi-fb.js →
   server/src/server.js → PostgreSQL, dengan aturan site/firestore.rules apa adanya.
   Prasyarat: PostgreSQL lokal dan basis data kosong khusus uji (ISI ULANG SELURUHNYA saat uji dimulai).
     PPAPI_VPS_DB=postgres://ppapi:uji-lokal@127.0.0.1:5432/ppapi_uji node flows/vps-flow.mjs   (dari devtools/)
   Ketergantungan server dipasang dengan: cd server && npm ci */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const require = createRequire(path.join(REPO, 'server', 'package.json'));
const { Pool } = require('pg');
const { encode, decode } = require(path.join(REPO, 'server', 'src', 'values.js'));
const DB = process.env.PPAPI_VPS_DB;
if (!DB || !/_uji\b|_test\b/.test(DB)) { console.error('Setel PPAPI_VPS_DB ke basis data khusus uji (nama berakhiran _uji/_test).'); process.exit(2); }

let fails = 0;
const ok = (c, label, got) => { if (c) console.log('  ✓ ' + label); else { fails++; console.log('  ✗ ' + label + (got !== undefined ? '  → ' + JSON.stringify(got) : '')); } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- basis data bersih */
const pool = new Pool({ connectionString: DB });
await pool.query('DROP TABLE IF EXISTS action_codes, sessions, docs, users CASCADE');

/* ---------- salinan situs dengan backend 'vps' + halaman uji */
const SITE = fs.mkdtempSync(path.join(os.tmpdir(), 'ppapi-vps-site-'));
fs.cpSync(path.join(REPO, 'site'), SITE, { recursive: true });
const cfgPath = path.join(SITE, 'assets/js/config.js');
const cfg = fs.readFileSync(cfgPath, 'utf8');
if (!/backend:\s*'firebase'/.test(cfg)) { console.error('config.js tidak memuat backend: \'firebase\''); process.exit(2); }
fs.writeFileSync(cfgPath, cfg.replace(/backend:\s*'firebase'/, "backend: 'vps'"));
fs.writeFileSync(path.join(SITE, '__vps.html'), `<!doctype html><html lang="id" class="no-js"><head><meta charset="utf-8"><title>Uji VPS</title>
<link rel="stylesheet" href="assets/css/main.css"></head>
<body data-page="beranda" data-auth="public"><div id="site-header"></div><main id="main"><p>Uji</p></main><div id="site-footer"></div>
<script src="assets/js/config.js" defer></script><script src="assets/data/organisasi.js" defer></script><script src="assets/data/registry.js" defer></script>
<script src="assets/data/pustaka.js" defer></script><script src="assets/data/berita.js" defer></script><script src="assets/data/ongkir-jne.js" defer></script>
<script src="assets/js/core.js" defer></script><script src="assets/js/auth.js" defer></script><script src="assets/js/store.js" defer></script>
<script src="assets/js/store-berkas.js" defer></script><script src="assets/js/store-toko.js" defer></script><script src="assets/js/store-kegiatan.js" defer></script></body></html>`);

/* ---------- server */
const OUTBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'ppapi-vps-mail-'));
const PORT = 3400 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, [path.join(REPO, 'server', 'src', 'server.js')], {
  env: Object.assign({}, process.env, {
    PORT: String(PORT), SITE_DIR: SITE, RULES_FILE: path.join(REPO, 'site', 'firestore.rules'), DATABASE_URL: DB,
    AUTH_SECRET: 'uji-lokal-' + 'x'.repeat(40), COOKIE_SECURE: '0', PUBLIC_URL: BASE, MAIL_OUTBOX: OUTBOX,
    AUTH_RATE_PER_MIN: '1000', LOG_API: process.env.VERBOSE ? '1' : '0'
  }), stdio: ['ignore', 'pipe', 'pipe']
});
let srvLog = '';
srv.stdout.on('data', (d) => { srvLog += d; if (process.env.VERBOSE) process.stdout.write('[srv] ' + d); });
srv.stderr.on('data', (d) => { srvLog += d; process.stdout.write('[srv!] ' + d); });
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(BASE + '/api/health')).ok) break; } catch (e) { /* belum siap */ }
  await new Promise((r) => setTimeout(r, 100));
}

/* ---------- pegangan uji (sisi Node, langsung ke PostgreSQL) */
const H = {
  async get(p) { const r = await pool.query('SELECT data FROM docs WHERE path = $1', [p]); return r.rows.length ? r.rows[0].data : null; },
  async set(p, data) {
    const coll = p.split('/').slice(0, -1).join('/');
    await pool.query(`INSERT INTO docs (path, coll, data) VALUES ($1, $2, $3)
      ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, version = docs.version + 1, update_time = now()`, [p, coll, JSON.stringify(encode(decode(data, false)))]);
    return true;
  },
  async list(coll) { const r = await pool.query('SELECT path FROM docs WHERE coll = $1 ORDER BY path', [coll]); return r.rows.map((x) => x.path); },
  async uid(email) { const r = await pool.query('SELECT uid FROM users WHERE email = $1', [email]); return r.rows.length ? r.rows[0].uid : null; },
  mails(to) {
    return fs.readdirSync(OUTBOX).sort().map((f) => JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8'))).filter((m) => m.to === to)
      .map((m) => ({ subject: m.subject, link: ((m.text || '').match(/https?:\/\/\S+aksi-akun\.html\S*/) || [''])[0] }));
  }
};

const browser = await chromium.launch();
const ctx = await browser.newContext();
const page = await ctx.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) pageErrors.push(m.text()); });
for (const k of Object.keys(H)) await page.exposeFunction('__h_' + k, H[k]);

const open = async (pg) => {
  await pg.goto(BASE + '/__vps.html', { waitUntil: 'networkidle' });
  await pg.waitForFunction(() => window.PPAPI && PPAPI.isReady && PPAPI.isReady(), null, { timeout: 15000 });
};
await open(page);

console.log('\n[1] Mode dan pendaftaran akun');
const R1 = await page.evaluate(async () => {
  const S = PPAPI.store, AU = PPAPI.auth, out = {};
  const err = async (p) => { try { await p; return 'NO ERROR'; } catch (e) { return e.code || e.message; } };
  out.mode = [AU.mode, S.mode, typeof window.firebase, !!window.firebase.__ppapi];
  const a = await AU.signUpEmail({ name: 'Ani Vps', email: 'ani@contoh.id', password: 'Perancah2026' });
  await new Promise((r) => setTimeout(r, 100));
  const docA = await __h_get('members/' + a.uid);
  out.uid = a.uid;
  out.create = docA && [docA.status, docA.kta, docA.memberType];
  out.sess = PPAPI.session.current().status;
  out.verified = AU.current().emailVerified;
  out.dupe = await err(AU.signUpEmail({ name: 'Ani Lagi', email: 'ani@contoh.id', password: 'Perancah2026' }));
  return out;
});
ok(R1.mode[0] === 'firebase' && R1.mode[1] === 'firebase', 'auth & store berjalan dalam mode Firebase melalui lapisan VPS', R1.mode);
ok(R1.create && R1.create[0] === 'Draf', 'ensureMember membuat dokumen anggota berstatus Draf di PostgreSQL', R1.create);
ok(R1.verified === false, 'akun baru belum terverifikasi');
ok(R1.dupe === 'auth/email-already-in-use', 'email ganda ditolak dengan kode Firebase', R1.dupe);

console.log('\n[2] Formulir, pas foto, pengajuan, dan tulisan curang');
const R2 = await page.evaluate(async (uid) => {
  const S = PPAPI.store, out = {};
  const err = async (p) => { try { await p; return 'NO ERROR'; } catch (e) { return e.code || e.message; } };
  const JPEG = 'data:image/jpeg;base64,' + 'A'.repeat(400);
  await S.saveMember(uid, { phone: '0812-3333-4444', profile: { birthDate: '1992-03-04', province: 'Banten', city: 'Tangerang', company: 'PT Uji', position: 'Supervisor', experienceYears: 8 } });
  await S.saveApplication(uid, { kategori: 'Praktisi', pengalaman: [{ proyek: 'Gudang', peran: 'Supervisor', tahun: '2025', lokasi: 'Tangerang' }], pernyataan: { kodeEtik: true, kebenaranData: true, privasi: true, namaTerang: 'Ani Vps' } });
  const wp = await S.saveApplication(uid, { pasFoto: JPEG });
  out.photo = [wp.application.pasFoto === JPEG, ((await __h_get('member_photos/' + uid)) || {}).data === JPEG, (await S.getMember(uid)).application.pasFoto === JPEG];
  const sub = await S.submitApplication(uid);
  const raw = await __h_get('members/' + uid);
  out.submit = [sub.status, !!sub.application.submittedAt, raw.application.submittedAt && raw.application.submittedAt.__t];
  out.locked = await err(S.saveApplication(uid, { catatan: 'x' }));
  const db = window.firebase.firestore();
  const ref = db.collection('members').doc(uid);
  out.evil = {
    kta: await err(ref.update({ kta: 'PPAPI-2026-999999' })),
    status: await err(ref.update({ status: 'Aktif' })),
    readOther: await err(db.collection('members').doc('orang-lain').get()),
    listMembers: await err(db.collection('members').get()),
    selfAdmin: await err(db.collection('admins').doc(uid).set({ uid, addedBy: uid })),
    registry: await err(db.collection('registry').doc('PPAPI-2026-777777').set({ kta: 'PPAPI-2026-777777' })),
    feedbackRead: await err(db.collection('feedback').get()),
    emailUnverified: await err(ref.update({ email: 'ani@contoh.id' }))
  };
  out.wd = (await S.withdrawApplication(uid)).status;
  out.resub = (await S.submitApplication(uid)).status;
  return out;
}, R1.uid);
ok(eq(R2.photo, [true, true, true]), 'pas foto tersimpan terpisah di member_photos dan terbaca kembali', R2.photo);
ok(R2.submit[0] === 'Menunggu Verifikasi' && R2.submit[2] === 'ts', 'pengajuan terkirim; submittedAt berupa cap waktu server', R2.submit);
ok(R2.locked === 'permission-denied' || /locked|terkunci/.test(R2.locked), 'formulir terkunci selama diverifikasi', R2.locked);
ok(Object.values(R2.evil).every((x) => x === 'permission-denied'), 'semua tulisan/bacaan curang ditolak aturan (permission-denied)', R2.evil);
ok(R2.wd === 'Draf' && R2.resub === 'Menunggu Verifikasi', 'tarik kembali lalu ajukan ulang', [R2.wd, R2.resub]);

console.log('\n[3] Verifikasi email lewat tautan aksi-akun.html');
const mailsA = H.mails('ani@contoh.id');
ok(mailsA.length >= 1 && /verifik/i.test(mailsA[0].subject) && mailsA[0].link, 'email verifikasi dikirim dengan tautan', mailsA);
if (mailsA[0] && mailsA[0].link) {
  const p2 = await ctx.newPage();
  await p2.goto(mailsA[0].link.replace(/^https?:\/\/[^/]+/, BASE), { waitUntil: 'networkidle' });
  await p2.waitForTimeout(800);
  const txt = await p2.locator('main').innerText();
  ok(/berhasil|terverifikasi/i.test(txt), 'halaman aksi-akun menyatakan email terverifikasi', txt.slice(0, 160));
  await p2.close();
}
const R3 = await page.evaluate(async (uid) => {
  const err = async (p) => { try { await p; return 'NO ERROR'; } catch (e) { return e.code || e.message; } };
  await PPAPI.auth.refreshUser();
  const ref = window.firebase.firestore().collection('members').doc(uid);
  return [PPAPI.auth.current().emailVerified, await err(ref.update({ email: 'ani@contoh.id' }))];
}, R1.uid);
ok(R3[0] === true && R3[1] === 'NO ERROR', 'setelah verifikasi, token memuat email_verified dan aturan email terpenuhi', R3);

console.log('\n[4] Admin pertama, persetujuan (transaksi), dan pengelolaan anggota');
const R4 = await page.evaluate(async (aUid) => {
  const S = PPAPI.store, AU = PPAPI.auth, out = {};
  const err = async (p) => { try { await p; return 'NO ERROR'; } catch (e) { return e.code || e.message; } };
  await AU.signOut();
  const b = await AU.signUpEmail({ name: 'Budi Admin', email: 'budi.admin@contoh.id', password: 'Perancah2026' });
  await __h_set('admins/' + b.uid, { uid: b.uid, name: 'Budi Admin', email: 'budi.admin@contoh.id', addedAt: '2026-12-05T00:00:00Z', addedBy: 'console' });
  PPAPI.session.refresh && await PPAPI.session.refresh();
  out.isAdmin = [await AU.isAdmin(), PPAPI.session.current().isAdmin];
  out.list = (await S.admin.listMembers()).map((m) => m.status).sort();
  const ap = await S.admin.approve(aUid, { note: 'OK' });
  out.approve = [ap.status, ap.kta, !!ap.validUntil, (await __h_get('counters/kta-' + new Date().getFullYear())), !!(await __h_get('registry/' + ap.kta))];
  const dd = await S.admin.deactivate(aUid, 'Uji');
  out.deact = [dd.status, ((await __h_get('registry/' + dd.kta)) || {}).status];
  const rr = await S.admin.reactivate(aUid, { validUntil: '2030-12-31' });
  out.react = [rr.status, rr.validUntil];
  out.type = (await S.admin.setMemberType(aUid, 'Ahli')).memberType;
  const pk = await S.content.save('pustaka', { judul: 'Modul VPS', ringkasan: 'Uji.', kategori: 'Modul Pelatihan', akses: 'anggota', tautan: 'https://drive.example.com/modul.pdf' });
  out.pustaka = [((await __h_get('pustaka_files/' + pk.id)) || {}).url];
  out.pkId = pk.id;
  out.addAdmin = (await S.admin.addAdmin('ANI@contoh.id')).uid === aUid;
  out.admins = (await S.admin.listAdmins()).length;
  out.rmAdmin = await S.admin.removeAdmin(aUid);
  out.lastAdmin = await err(S.admin.removeAdmin(b.uid));
  out.audit = (await S.admin.audit(50)).length;
  out.summary = await S.admin.summary();
  return out;
}, R1.uid);
ok(eq(R4.isAdmin, [true, true]), 'dokumen admins/{uid} menjadikan akun admin', R4.isAdmin);
ok(R4.list.includes('Menunggu Verifikasi'), 'admin melihat daftar anggota', R4.list);
ok(R4.approve[0] === 'Aktif' && /^PPAPI-\d{4}-\d{6}$/.test(R4.approve[1]) && R4.approve[3] && R4.approve[4], 'persetujuan: status Aktif, nomor KTA, penghitung, dan registri tertulis atomik', R4.approve);
ok(R4.deact[0] === 'Nonaktif' && R4.deact[1] === 'Nonaktif', 'nonaktifkan anggota (anggota + registri)', R4.deact);
ok(R4.react[0] === 'Aktif' && R4.react[1] === '2030-12-31', 'aktifkan kembali', R4.react);
ok(R4.type === 'Ahli', 'ubah kategori anggota', R4.type);
ok(R4.pustaka[0] === 'https://drive.example.com/modul.pdf', 'tautan berkas pustaka disimpan di pustaka_files', R4.pustaka);
ok(R4.addAdmin && R4.admins === 2 && R4.lastAdmin !== 'NO ERROR', 'tambah/hapus admin; admin terakhir tidak dapat dihapus', [R4.addAdmin, R4.admins, R4.rmAdmin, R4.lastAdmin]);
ok(R4.audit > 3, 'jejak audit tercatat', R4.audit);

console.log('\n[5] Umpan balik publik, pencarian registri, berkas anggota (bytes)');
const R5 = await page.evaluate(async (a) => {
  const S = PPAPI.store, AU = PPAPI.auth, out = {};
  const err = async (p) => { try { await p; return 'NO ERROR'; } catch (e) { return e.code || e.message; } };
  await AU.signOut();
  const fb = await S.submitFeedback({ kategori: 'Pertanyaan', pesan: 'Bagaimana cara memperpanjang keanggotaan?', nama: 'Tamu' });
  out.fb = !!fb.id;
  const lk = await S.registry.lookup(a.kta);
  out.lookup = lk.exact && lk.exact.kta;
  out.pustakaOut = await err(S.pustaka.fileUrl({ id: a.pk, akses: 'anggota' }));
  await AU.signInEmail({ email: 'ani@contoh.id', password: 'Perancah2026' });
  await new Promise((r) => setTimeout(r, 100));
  out.sess = [PPAPI.session.current().status, PPAPI.session.current().isActive];
  out.fileActive = await S.pustaka.fileUrl({ id: a.pk, akses: 'anggota' });
  /* berkas pendukung: PDF kecil diunggah sebagai bytes, dibaca kembali */
  const pdf = new File([new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52, 10].concat(Array.from({ length: 2000 }, (_, i) => i % 251)))], 'sertifikat.pdf', { type: 'application/pdf' });
  out.simpan = await err(PPAPI.berkas.simpan(PPAPI.berkas.idSertifikat('c1'), pdf));
  const info = await PPAPI.berkas.info(a.uid, PPAPI.berkas.idSertifikat('c1'));
  const blob = await PPAPI.berkas.ambil(a.uid, PPAPI.berkas.idSertifikat('c1'));
  out.berkas = [info && info.nama, blob && blob.size, pdf.size];
  if (blob) { const b1 = new Uint8Array(await blob.arrayBuffer()), b0 = new Uint8Array(await pdf.arrayBuffer()); out.same = b1.every((x, i) => x === b0[i]); }
  out.otherFile = await err(window.firebase.firestore().collection('member_files').doc('orang-lain').collection('berkas').doc('x').get());
  return out;
}, { kta: R4.approve[1], pk: R4.pkId, uid: R1.uid });
ok(R5.fb, 'tamu dapat mengirim umpan balik');
ok(R5.lookup === R4.approve[1], 'pencarian registri publik menemukan KTA', R5.lookup);
ok(R5.pustakaOut !== 'NO ERROR', 'berkas pustaka khusus anggota tertutup bagi tamu', R5.pustakaOut);
ok(eq(R5.sess, ['Aktif', true]), 'anggota masuk kembali dengan sandi; sesi Aktif', R5.sess);
ok(R5.fileActive === 'https://drive.example.com/modul.pdf', 'anggota Aktif membuka berkas pustaka', R5.fileActive);
ok(R5.simpan !== 'NO ERROR' ? false : R5.berkas[1] === R5.berkas[2] && R5.same, 'berkas PDF diunggah sebagai bytes dan terbaca utuh', [R5.simpan, R5.berkas, R5.same]);
ok(R5.otherFile === 'permission-denied', 'berkas anggota lain tertutup', R5.otherFile);

console.log('\n[6] Toko: produk, pesanan, konfirmasi pembayaran');
const R6 = await page.evaluate(async () => {
  const T = PPAPI.toko, AU = PPAPI.auth, out = {};
  const err = async (p) => { try { return await p; } catch (e) { return 'ERR ' + (e.code || '') + ' ' + e.message; } };
  await AU.signOut();
  await AU.signInEmail({ email: 'budi.admin@contoh.id', password: 'Perancah2026' });
  await new Promise((r) => setTimeout(r, 100));
  const prod = await err(T.admin.saveProduct({ nama: 'Modul Uji VPS', kategori: 'Produk Pengetahuan', harga: 50000, aktif: true, format: { soft: true } }, { fileUrl: 'https://drive.example.com/modul-toko.pdf' }));
  out.prod = typeof prod === 'string' ? prod : [prod.id, prod.harga];
  const pid = prod && prod.id;
  await AU.signOut();
  await AU.signInEmail({ email: 'ani@contoh.id', password: 'Perancah2026' });
  await new Promise((r) => setTimeout(r, 100));
  out.list = (await T.listProducts()).map((p) => p.id);
  if (pid) {
    const p = await T.getProduct(pid);
    T.cart.clear && T.cart.clear();
    out.add = await err(T.cart.add({ productId: pid, format: T.formatsOf(p)[0], qty: 1 }).then(() => T.cart.count()));
    const order = await err(T.createOrder({ kontak: { nama: 'Ani Vps', email: 'ani@contoh.id' } }));
    out.order = typeof order === 'string' ? order : [order.id, order.status, order.ringkasan.total];
    if (order && order.id) {
      out.mine = (await T.myOrders()).map((o) => o.id);
      await AU.signOut();
      await AU.signInEmail({ email: 'budi.admin@contoh.id', password: 'Perancah2026' });
      await new Promise((r) => setTimeout(r, 100));
      const c = await err(T.admin.confirmPayment(order.id, 'Lunas'));
      out.confirm = typeof c === 'string' ? c : c.status;
      await AU.signOut();
      await AU.signInEmail({ email: 'ani@contoh.id', password: 'Perancah2026' });
      await new Promise((r) => setTimeout(r, 100));
      out.ent = await err(T.hasEntitlement(pid));
    }
  }
  return out;
});
ok(Array.isArray(R6.prod), 'admin menyimpan produk', R6.prod);
ok(R6.order && Array.isArray(R6.order), 'anggota membuat pesanan', [R6.add, R6.order]);
ok(R6.confirm === 'Dibayar', 'admin mengonfirmasi pembayaran (transaksi pesanan + hak unduh)', R6.confirm);
ok(R6.ent === true, 'pembeli memperoleh hak unduh soft file', R6.ent);

console.log('\n[7] Kegiatan: buat, terbitkan, daftar');
const R7 = await page.evaluate(async () => {
  const K = PPAPI.kegiatan, AU = PPAPI.auth, out = {};
  const err = async (p) => { try { return await p; } catch (e) { return 'ERR ' + (e.code || '') + ' ' + e.message + (e.fields ? ' ' + JSON.stringify(e.fields) : ''); } };
  await AU.signOut();
  await AU.signInEmail({ email: 'budi.admin@contoh.id', password: 'Perancah2026' });
  await new Promise((r) => setTimeout(r, 100));
  const d = new Date(Date.now() + 7 * 86400000), iso = d.toISOString().slice(0, 10);
  const ev = await err(K.admin.save({ judul: 'Webinar Uji VPS', jenis: K.JENIS[0], mode: K.MODES[0], akses: Object.keys(K.AKSES)[0], mulaiTanggal: iso, mulaiJam: '09:00', selesaiJam: '11:00', kode: 'UJIVPS', ringkasan: 'Uji server VPS.', lokasi: 'Daring', tautan: 'https://zoom.example.com/j/1' }));
  out.save = typeof ev === 'string' ? ev : ev.id;
  if (ev && ev.id) {
    out.pub = await err(K.admin.setStatus(ev.id, 'terbit').then((x) => x.status));
    await AU.signOut();
    await AU.signInEmail({ email: 'ani@contoh.id', password: 'Perancah2026' });
    await new Promise((r) => setTimeout(r, 100));
    out.listed = (await K.listPublished()).map((x) => x.id).includes(ev.id);
    out.reg = await err(K.register(ev.id).then((r) => !!r));
    out.mine = await err(K.myRegistration(ev.id).then((r) => !!r));
  }
  return out;
});
ok(R7.save && !/^ERR/.test(R7.save), 'admin menyimpan kegiatan', R7.save);
ok(R7.pub === 'terbit' && R7.listed, 'kegiatan terbit dan tampil di daftar publik', [R7.pub, R7.listed]);
ok(R7.reg === true && R7.mine === true, 'anggota mendaftar kegiatan', [R7.reg, R7.mine]);

console.log('\n[8] Atur ulang sandi lewat email');
await page.evaluate(async () => { await PPAPI.auth.signOut(); await window.firebase.auth().sendPasswordResetEmail('ani@contoh.id'); });
const reset = H.mails('ani@contoh.id').filter((m) => /sandi/i.test(m.subject)).pop();
ok(reset && reset.link, 'email atur ulang sandi dikirim', reset);
if (reset && reset.link) {
  const p3 = await ctx.newPage();
  await p3.goto(reset.link.replace(/^https?:\/\/[^/]+/, BASE), { waitUntil: 'networkidle' });
  await p3.waitForTimeout(500);
  const inputs = p3.locator('input[type="password"]');
  const n = await inputs.count();
  for (let i = 0; i < n; i++) await inputs.nth(i).fill('SandiBaru2026');
  await p3.locator('form button[type="submit"]').first().click();
  await p3.waitForTimeout(800);
  ok(/berhasil|diperbarui|diubah/i.test(await p3.locator('main').innerText()), 'sandi baru disimpan melalui aksi-akun.html');
  await p3.close();
  const R8 = await page.evaluate(async () => {
    const err = async (p) => { try { await p; return 'NO ERROR'; } catch (e) { return e.code || e.message; } };
    return [await err(PPAPI.auth.signInEmail({ email: 'ani@contoh.id', password: 'Perancah2026' })), await err(PPAPI.auth.signInEmail({ email: 'ani@contoh.id', password: 'SandiBaru2026' }))];
  });
  ok(R8[0] !== 'NO ERROR' && R8[1] === 'NO ERROR', 'sandi lama ditolak, sandi baru diterima', R8);
}

console.log('\n[9] Halaman situs dimuat tanpa galat');
for (const p of ['/', '/masuk.html', '/toko.html', '/agenda.html', '/berita.html', '/verifikasi.html', '/pustaka.html']) {
  const pg = await ctx.newPage(); const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message));
  const r = await pg.goto(BASE + p, { waitUntil: 'load' }); await pg.waitForTimeout(1500);
  ok(r.status() === 200 && !errs.length, 'GET ' + p + ' → 200 tanpa galat skrip', [r.status(), errs]);
  await pg.close();
}

ok(!pageErrors.length, 'tidak ada galat konsol di halaman uji', pageErrors.slice(0, 5));
await browser.close();
srv.kill('SIGTERM');
await pool.end();
fs.rmSync(SITE, { recursive: true, force: true });
fs.rmSync(OUTBOX, { recursive: true, force: true });
console.log(fails ? `\n${fails} pemeriksaan GAGAL` : '\nSemua pemeriksaan lulus');
process.exit(fails ? 1 : 0);
