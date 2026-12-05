'use strict';
/*
 * Uji pembanding: setiap skenario dijalankan pada emulator resmi Firestore (aturan yang sama,
 * site/firestore.rules) dan pada mesin aturan server PPAPI. Keputusan (izin/tolak) harus sama.
 *
 * Prasyarat: Java + emulator Firestore berjalan di 127.0.0.1:8089, serta paket
 * @firebase/rules-unit-testing dan firebase (v11). Lokasi node_modules dapat diberikan lewat
 * env EMU_MODULES. Jalankan: node server/test/rules-diff.cjs
 */
const path = require('path');
const fs = require('fs');
const modDir = process.env.EMU_MODULES || path.join(__dirname, '..', 'node_modules');
const req = (m) => require(require.resolve(m, { paths: [modDir] }));
const RUT = req('@firebase/rules-unit-testing');
const fbCompat = req('firebase/compat/app');
req('firebase/compat/firestore');

const R = require('../src/rules');
const V = require('../src/values');
const E = require('../src/engine');

const RULES_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'site', 'firestore.rules'), 'utf8');
const rules = R.compile(RULES_SRC);

const NOW = Date.now();
const T = (ms) => new R.Ts(ms);
const B = (n) => new R.Bytes(Buffer.alloc(n, 7));
const SV = () => new V.FV('serverTimestamp');
const MIN = 60000, HOUR = 3600000, DAY = 86400000;

/* ------------------------------------------------------------ konversi ke emulator */
function toFb(v) {
  const FieldValue = fbCompat.firestore.FieldValue;
  if (v instanceof R.Ts) return fbCompat.firestore.Timestamp.fromMillis(v.ms);
  if (v instanceof R.Bytes) return fbCompat.firestore.Blob.fromUint8Array(new Uint8Array(v.buf));
  if (v instanceof V.FV) {
    if (v.op === 'serverTimestamp') return FieldValue.serverTimestamp();
    if (v.op === 'delete') return FieldValue.delete();
    if (v.op === 'increment') return FieldValue.increment(v.v);
    if (v.op === 'arrayUnion') return FieldValue.arrayUnion(...v.v.map(toFb));
    if (v.op === 'arrayRemove') return FieldValue.arrayRemove(...v.v.map(toFb));
  }
  if (Array.isArray(v)) return v.map(toFb);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = toFb(v[k]); return o; }
  return v;
}

/* ------------------------------------------------------------ akun */
const USERS = {
  u1: { uid: 'u1', token: { email: 'budi@contoh.id', email_verified: true, firebase: { sign_in_provider: 'password' } } },
  u2: { uid: 'u2', token: { email: 'sari@contoh.id', email_verified: true, firebase: { sign_in_provider: 'password' } } },
  unv: { uid: 'u1', token: { email: 'budi@contoh.id', email_verified: false, firebase: { sign_in_provider: 'password' } } },
  adm: { uid: 'adm', token: { email: 'sekretariat@contoh.id', email_verified: true, firebase: { sign_in_provider: 'password' } } },
  boss: { uid: 'boss', token: { email: 'ppapi.indonesia@gmail.com', email_verified: true, firebase: { sign_in_provider: 'google.com' } } },
  anon: null
};
const BASE_SEED = { 'admins/adm': { uid: 'adm', name: 'Sekretariat', email: 'sekretariat@contoh.id', addedAt: '2026-10-24', addedBy: 'bootstrap' } };

/* ------------------------------------------------------------ dokumen dasar */
function memberDraft(uid) {
  return {
    uid, name: 'Budi Santoso', email: 'budi@contoh.id', phone: '', photoURL: '', kta: '', memberType: 'Praktisi',
    status: 'Draf', joinedAt: '2026-12-05', validUntil: '', approvedAt: '', approvedBy: '',
    profile: { city: 'Bekasi', province: 'Jawa Barat', experienceYears: 5 },
    competencies: [], certificates: [],
    application: { type: 'baru', kategori: 'Praktisi', pengalaman: [], dokumen: [], pasFotoAda: false, pembayaran: {}, pernyataan: {}, catatan: '' },
    review: { note: '', history: [] }, createdAt: SV(), updatedAt: SV()
  };
}
function stored(d) { /* SV -> waktu lampau agar layak dijadikan seed */
  if (d instanceof V.FV) return T(NOW - DAY);
  if (Array.isArray(d)) return d.map(stored);
  if (d && typeof d === 'object' && !(d instanceof R.Ts) && !(d instanceof R.Bytes)) { const o = {}; for (const k of Object.keys(d)) o[k] = stored(d[k]); return o; }
  return d;
}
function event(over) {
  const selesai = NOW + DAY + 2 * HOUR;
  const base = {
    judul: 'Webinar Perancah Aman', jenis: 'Webinar', deskripsi: '', narasumber: '', lokasi: '', tautanDaftar: '',
    mulaiAt: T(NOW + DAY), selesaiAt: T(selesai), hadirBuka: T(selesai - 30 * MIN), hadirTutup: T(selesai + 3 * HOUR),
    mode: 'Daring', kuota: 10, terdaftar: 0, akses: 'semua', sertifikat: true, kode: 'WEB', tahun: 2026, sertSeq: 0,
    status: 'terbit', flyer: false, createdAt: T(NOW - DAY), updatedAt: T(NOW - DAY), updatedBy: 'adm'
  };
  return Object.assign(base, over || {});
}
function eventNow(over) { /* jendela hadir sedang terbuka */
  const selesai = NOW + 10 * MIN;
  return event(Object.assign({ mulaiAt: T(NOW - HOUR), selesaiAt: T(selesai), hadirBuka: T(selesai - 30 * MIN), hadirTutup: T(selesai + 3 * HOUR) }, over || {}));
}
const ORDER_ID = 'PSN-20261205-AB12C';
function order(over) {
  return Object.assign({
    id: ORDER_ID, uid: 'u1', buyer: { nama: 'Budi Santoso' }, items: [{ id: 'p1', qty: 1 }], perluKirim: false, alamat: null,
    ringkasan: { total: 150000 }, status: 'Menunggu Pembayaran', catatan: '', riwayat: [], createdAt: SV(), updatedAt: SV()
  }, over || {});
}
const CERT_NO = 'PPAPI-SERT-2026-WEB-0001';

/* ------------------------------------------------------------ skenario dasar */
const BASE = [];
function sc(o) { BASE.push(o); }

/* anggota */
sc({ name: 'member create draf', auth: 'u1', writes: [{ path: 'members/u1', op: 'set', data: memberDraft('u1') }], mutate: true });
sc({ name: 'member create admin', auth: 'adm', writes: [{ path: 'members/u3', op: 'set', data: Object.assign(memberDraft('u3'), { status: 'Aktif', kta: 'PPAPI-2026-000001' }) }], mutate: true });
{
  const before = stored(memberDraft('u1'));
  sc({
    name: 'member submit', auth: 'u1', seed: { 'members/u1': before },
    writes: [{ path: 'members/u1', op: 'update', data: {
      status: 'Menunggu Verifikasi', updatedAt: SV(),
      application: Object.assign({}, before.application, { submittedAt: SV(), updatedAt: SV(), pernyataan: { kodeEtik: true, kebenaranData: true, privasi: true, namaTerang: 'Budi Santoso', tanggal: '2026-12-05' } })
    } }], mutate: true
  });
  sc({ name: 'member edit profil', auth: 'u1', seed: { 'members/u1': before }, writes: [{ path: 'members/u1', op: 'update', data: { profile: { city: 'Bogor', bio: 'Perancah' }, phone: '081200000000', updatedAt: SV() } }], mutate: true });
  sc({ name: 'member set merge', auth: 'u1', seed: { 'members/u1': before }, writes: [{ path: 'members/u1', op: 'set', merge: true, data: { profile: { city: 'Depok' }, updatedAt: SV() } }], mutate: true });
  sc({ name: 'member admin approve', auth: 'adm', seed: { 'members/u1': Object.assign({}, before, { status: 'Menunggu Verifikasi' }) }, writes: [{ path: 'members/u1', op: 'update', data: { status: 'Aktif', kta: 'PPAPI-2026-000002', validUntil: '2027-12-05', approvedAt: '2026-12-05', approvedBy: 'adm' } }], mutate: true });
  sc({ name: 'member delete', auth: 'adm', seed: { 'members/u1': before }, writes: [{ path: 'members/u1', op: 'delete' }] });
  const aktif = Object.assign({}, before, { status: 'Aktif', kta: 'PPAPI-2026-000002', validUntil: '2027-12-05', approvedAt: '2026-12-01', approvedBy: 'adm' });
  sc({ name: 'member aktif ubah nama', auth: 'u1', seed: { 'members/u1': aktif }, writes: [{ path: 'members/u1', op: 'update', data: { name: 'Budi S', updatedAt: SV() } }] });
  sc({ name: 'member aktif ubah status', auth: 'u1', seed: { 'members/u1': aktif }, writes: [{ path: 'members/u1', op: 'update', data: { status: 'Nonaktif' } }] });
  sc({ name: 'pustaka aktif', auth: 'u1', seed: { 'members/u1': aktif, 'pustaka_files/p1': { url: 'https://contoh.id/a.pdf' } }, get: 'pustaka_files/p1' });
  sc({ name: 'pustaka kedaluwarsa', auth: 'u1', seed: { 'members/u1': Object.assign({}, aktif, { validUntil: '2025-01-01' }), 'pustaka_files/p1': { url: 'https://contoh.id/a.pdf' } }, get: 'pustaka_files/p1' });
  sc({ name: 'pas foto', auth: 'u1', seed: { 'members/u1': before }, writes: [{ path: 'member_photos/u1', op: 'set', data: { uid: 'u1', data: 'data:image/jpeg;base64,AAAA', updatedAt: SV() } }], mutate: true });
  sc({ name: 'berkas + bagian', auth: 'u1', seed: { 'members/u1': before }, writes: [
    { path: 'member_files/u1/berkas/dok-1', op: 'set', data: { uid: 'u1', nama: 'ijazah.pdf', jenis: 'application/pdf', ukuran: 1000, bagian: 1, updatedAt: SV() } },
    { path: 'member_files/u1/berkas/dok-1/parts/0', op: 'set', data: { b: B(1000), i: 0 } }
  ], mutate: true });
  sc({ name: 'bagian terlalu besar', auth: 'u1', seed: { 'members/u1': before }, writes: [{ path: 'member_files/u1/berkas/dok-1/parts/0', op: 'set', data: { b: B(921601), i: 0 } }] });
  sc({ name: 'bagian ke-5', auth: 'u1', seed: { 'members/u1': before }, writes: [{ path: 'member_files/u1/berkas/dok-1/parts/5', op: 'set', data: { b: B(10), i: 5 } }] });
  sc({ name: 'berkas saat menunggu', auth: 'u1', seed: { 'members/u1': Object.assign({}, before, { status: 'Menunggu Verifikasi', application: Object.assign({}, before.application, { submittedAt: T(NOW - HOUR) }) }) },
    writes: [{ path: 'member_files/u1/berkas/dok-1', op: 'set', data: { uid: 'u1', nama: 'a.pdf', jenis: 'application/pdf', ukuran: 10, bagian: 1, updatedAt: SV() } }] });
  sc({ name: 'berkas perlu perbaikan', auth: 'u1', seed: { 'members/u1': Object.assign({}, before, { status: 'Perlu Perbaikan' }) },
    writes: [{ path: 'member_files/u1/berkas/dok-1', op: 'set', data: { uid: 'u1', nama: 'a.pdf', jenis: 'application/pdf', ukuran: 10, bagian: 1, updatedAt: SV() } }] });
}
/* admin & registri */
sc({ name: 'admin bootstrap', auth: 'boss', writes: [{ path: 'admins/boss', op: 'set', data: { uid: 'boss', name: 'PPAPI', email: 'ppapi.indonesia@gmail.com', addedAt: SV(), addedBy: 'bootstrap' } }], mutate: true });
sc({ name: 'admin tambah admin', auth: 'adm', writes: [{ path: 'admins/u2', op: 'set', data: { uid: 'u2', name: 'Sari', email: 'sari@contoh.id', addedAt: SV(), addedBy: 'adm' } }], mutate: true });
sc({ name: 'registri tulis', auth: 'adm', writes: [{ path: 'registry/PPAPI-2026-000001', op: 'set', data: { kta: 'PPAPI-2026-000001', nama: 'Budi', status: 'Aktif', namaKata: ['budi'], updatedAt: SV() } }], mutate: true });
for (const lim of [null, 5, 20, 21]) sc({ name: 'registri list ' + lim, auth: 'anon', list: { coll: 'registry', limit: lim } });
sc({ name: 'konten tulis', auth: 'adm', writes: [{ path: 'content_berita/b1', op: 'set', data: { judul: 'Berita' } }], mutate: true });
sc({ name: 'konten list', auth: 'anon', list: { coll: 'content_berita' } });
sc({ name: 'feedback', auth: 'anon', writes: [{ path: 'feedback/f1', op: 'set', data: { kategori: 'Saran', nama: 'Budi', email: 'b@c.id', pesan: 'Mohon tambah materi perancah', rating: 5, anonim: false, createdAt: SV() } }], mutate: true });
sc({ name: 'feedback uid', auth: 'u1', writes: [{ path: 'feedback/f1', op: 'set', data: { kategori: 'Kritik', pesan: 'Mohon tambah materi perancah', uid: 'u1', createdAt: SV() } }], mutate: true });
sc({ name: 'feedback admin ubah', auth: 'adm', seed: { 'feedback/f1': { kategori: 'Saran', pesan: 'Mohon tambah materi', createdAt: T(NOW - DAY) } }, writes: [{ path: 'feedback/f1', op: 'update', data: { status: 'Diproses', catatanAdmin: 'ok', updatedAt: SV(), updatedBy: 'adm' } }], mutate: true });
sc({ name: 'counter', auth: 'adm', writes: [{ path: 'counters/kta', op: 'set', data: { value: 3, updatedAt: SV() } }], mutate: true });
sc({ name: 'audit', auth: 'adm', writes: [{ path: 'audit_log/a1', op: 'set', data: { at: SV(), by: 'adm', byName: 'Sek', action: 'x', label: 'y', targetType: 'm', targetId: 'u1', targetName: 'B', note: '' } }], mutate: true });
/* instruktur */
const INS = { nama: 'Ir. Andi', gelar: 'ST', foto: '', kompetensi: ['Perancah'], sertifikasi: [], pengalamanTahun: 10, wilayah: ['Jawa Barat'], bahasa: ['Indonesia'], metode: ['Luring'], materi: [], bio: 'Instruktur', kta: '', published: true, createdAt: SV(), updatedAt: SV() };
sc({ name: 'instruktur buat', auth: 'adm', writes: [{ path: 'instructors/i1', op: 'set', data: INS }], mutate: true });
sc({ name: 'instruktur list terbit', auth: 'anon', list: { coll: 'instructors', filters: [{ field: 'published', op: '==', value: true }], limit: 500 } });
sc({ name: 'instruktur list semua', auth: 'anon', list: { coll: 'instructors', limit: 500 } });
sc({ name: 'instruktur list admin', auth: 'adm', list: { coll: 'instructors', limit: 500 } });
sc({ name: 'instruktur get draf', auth: 'anon', seed: { 'instructors/i1': stored(Object.assign({}, INS, { published: false })) }, get: 'instructors/i1' });
sc({ name: 'permintaan instruktur', auth: 'anon', writes: [{ path: 'instructor_requests/r1', op: 'set', data: { organisasi: 'PT Maju', namaPic: 'Rina', email: 'rina@maju.id', telepon: '08123456789', topik: 'Perancah', metode: 'Luring', lokasi: 'Bekasi', tanggal: '2027-01-10', jumlahPeserta: 20, catatan: '', instrukturId: 'i1', instrukturNama: 'Andi', status: 'Baru', createdAt: SV() } }], mutate: true });
/* kegiatan */
sc({ name: 'event buat', auth: 'adm', writes: [{ path: 'events/e1', op: 'set', data: Object.assign(event(), { createdAt: SV(), updatedAt: SV(), updatedBy: 'adm' }) }], mutate: true });
sc({ name: 'event list terbit', auth: 'anon', list: { coll: 'events', filters: [{ field: 'status', op: '==', value: 'terbit' }] } });
sc({ name: 'event list semua', auth: 'u1', list: { coll: 'events' } });
sc({ name: 'event get draf', auth: 'u1', seed: { 'events/e1': event({ status: 'draf' }) }, get: 'events/e1' });
const PART = { uid: 'u1', nama: 'Budi Santoso', email: 'budi@contoh.id', kta: '', statusAnggota: 'Tamu', at: SV() };
sc({ name: 'daftar kegiatan', auth: 'u1', seed: { 'events/e1': event() }, writes: [
  { path: 'events/e1/participants/u1', op: 'set', data: PART },
  { path: 'events/e1', op: 'update', data: { terdaftar: 1 } }
], mutate: true });
sc({ name: 'daftar tanpa kursi', auth: 'u1', seed: { 'events/e1': event() }, writes: [{ path: 'events/e1/participants/u1', op: 'set', data: PART }] });
sc({ name: 'daftar penuh', auth: 'u1', seed: { 'events/e1': event({ kuota: 1, terdaftar: 1 }) }, writes: [
  { path: 'events/e1/participants/u1', op: 'set', data: PART }, { path: 'events/e1', op: 'update', data: { terdaftar: 2 } }] });
sc({ name: 'daftar kegiatan khusus aktif', auth: 'u1', seed: { 'events/e1': event({ akses: 'aktif' }) }, writes: [
  { path: 'events/e1/participants/u1', op: 'set', data: PART }, { path: 'events/e1', op: 'update', data: { terdaftar: 1 } }] });
sc({ name: 'batal daftar', auth: 'u1', seed: { 'events/e1': event({ terdaftar: 1 }), 'events/e1/participants/u1': stored(PART) }, writes: [
  { path: 'events/e1/participants/u1', op: 'delete' }, { path: 'events/e1', op: 'update', data: { terdaftar: 0 } }] });
sc({ name: 'hadir', auth: 'u1', seed: { 'events/e1': eventNow({ terdaftar: 1 }), 'events/e1/participants/u1': stored(PART) }, writes: [
  { path: 'events/e1/attendance/u1', op: 'set', data: { uid: 'u1', nama: 'Budi Santoso', at: SV() } }], mutate: true });
sc({ name: 'hadir belum buka', auth: 'u1', seed: { 'events/e1': event({ terdaftar: 1 }), 'events/e1/participants/u1': stored(PART) }, writes: [
  { path: 'events/e1/attendance/u1', op: 'set', data: { uid: 'u1', nama: 'Budi Santoso', at: SV() } }] });
sc({ name: 'sertifikat', auth: 'u1', seed: {
  'events/e1': eventNow({ terdaftar: 1 }), 'events/e1/participants/u1': stored(PART),
  'events/e1/attendance/u1': { uid: 'u1', nama: 'Budi Santoso', at: T(NOW - MIN) } }, writes: [
  { path: 'certificates/' + CERT_NO, op: 'set', data: { eventId: 'e1', judul: 'Webinar Perancah Aman', jenis: 'Webinar', tanggal: '5 Desember 2026', nama: 'Budi Santoso', tahun: 2026, kode: 'WEB', seq: 1, terbit: SV(), status: 'Sah' } },
  { path: 'events/e1/attendance/u1', op: 'update', data: { sertNo: CERT_NO } },
  { path: 'events/e1', op: 'update', data: { sertSeq: 1 } }
], mutate: true });
sc({ name: 'ruang private', auth: 'u1', seed: { 'events/e1': event(), 'events/e1/participants/u1': stored(PART), 'events/e1/private/ruang': { linkRuang: 'https://zoom.us/j/1', catatan: '' } }, get: 'events/e1/private/ruang' });
sc({ name: 'ruang private bukan peserta', auth: 'u2', seed: { 'events/e1': event(), 'events/e1/private/ruang': { linkRuang: 'https://zoom.us/j/1', catatan: '' } }, get: 'events/e1/private/ruang' });
sc({ name: 'flyer', auth: 'adm', seed: { 'events/e1': event() }, writes: [{ path: 'events/e1/assets/flyer', op: 'set', data: { img: 'data:image/jpeg;base64,AAAA', w: 800, h: 1000, updatedAt: SV(), updatedBy: 'adm' } }], mutate: true });
sc({ name: 'penanda tangan', auth: 'adm', writes: [{ path: 'cert_settings/penandatangan', op: 'set', data: { nama: 'Ketua', jabatan: 'Ketua Umum', ttd: '', ttdW: 0, ttdH: 0, updatedAt: SV(), updatedBy: 'adm' } }], mutate: true });
/* toko */
const PROD = { nama: 'Kaos PPAPI', kategori: 'Pakaian', harga: 120000, aktif: true, deskripsi: '', varian: [{ nama: 'M' }], berat: 200 };
sc({ name: 'produk buat', auth: 'adm', writes: [{ path: 'products/p1', op: 'set', data: PROD }], mutate: true });
sc({ name: 'produk list aktif', auth: 'anon', list: { coll: 'products', filters: [{ field: 'aktif', op: '==', value: true }] } });
sc({ name: 'produk list semua', auth: 'u1', list: { coll: 'products' } });
sc({ name: 'pesanan buat', auth: 'u1', writes: [{ path: 'orders/' + ORDER_ID, op: 'set', data: order() }], mutate: true });
sc({ name: 'pesanan id salah', auth: 'u1', writes: [{ path: 'orders/PSN-1', op: 'set', data: order({ id: 'PSN-1' }) }] });
sc({ name: 'pesanan bayar', auth: 'u1', seed: { ['orders/' + ORDER_ID]: stored(order()) }, writes: [{ path: 'orders/' + ORDER_ID, op: 'update', data: {
  pembayaran: { bukti: 'foto', jumlah: 150000, tanggal: '2026-12-05', pengirim: 'Budi' }, status: 'Menunggu Konfirmasi', riwayat: [{ s: 'Menunggu Konfirmasi' }], updatedAt: SV() } }], mutate: true });
sc({ name: 'pesanan batal', auth: 'u1', seed: { ['orders/' + ORDER_ID]: stored(order()) }, writes: [{ path: 'orders/' + ORDER_ID, op: 'update', data: { status: 'Dibatalkan', dibatalkanOleh: 'pembeli', alasanBatal: 'salah ukuran', riwayat: [], updatedAt: SV() } }], mutate: true });
sc({ name: 'pesanan admin', auth: 'adm', seed: { ['orders/' + ORDER_ID]: stored(order()) }, writes: [{ path: 'orders/' + ORDER_ID, op: 'update', data: { status: 'Dibayar', updatedAt: SV() } }], mutate: true });
sc({ name: 'pesanan list milik', auth: 'u1', list: { coll: 'orders', filters: [{ field: 'uid', op: '==', value: 'u1' }] } });
sc({ name: 'pesanan list orang lain', auth: 'u1', list: { coll: 'orders', filters: [{ field: 'uid', op: '==', value: 'u2' }] } });
sc({ name: 'bukti foto', auth: 'u1', seed: { ['orders/' + ORDER_ID]: stored(order()) }, writes: [{ path: 'orders/' + ORDER_ID + '/bukti/foto', op: 'set', data: { img: 'data:image/jpeg;base64,AAAA', uid: 'u1', updatedAt: SV() } }], mutate: true });
sc({ name: 'berkas produk berhak', auth: 'u1', seed: { 'entitlements/u1_p1': { uid: 'u1', productId: 'p1', orderId: ORDER_ID, grantedAt: T(NOW), grantedBy: 'adm' }, 'product_files/p1/parts/0': { b: B(10), i: 0 } }, get: 'product_files/p1/parts/0' });
sc({ name: 'berkas produk tak berhak', auth: 'u2', seed: { 'entitlements/u1_p1': { uid: 'u1', productId: 'p1', orderId: ORDER_ID, grantedAt: T(NOW), grantedBy: 'adm' }, 'product_files/p1/parts/0': { b: B(10), i: 0 } }, get: 'product_files/p1/parts/0' });
sc({ name: 'hak akses', auth: 'adm', writes: [{ path: 'entitlements/u1_p1', op: 'set', data: { uid: 'u1', productId: 'p1', orderId: ORDER_ID, grantedAt: SV(), grantedBy: 'adm' } }], mutate: true });
sc({ name: 'pengaturan toko', auth: 'adm', writes: [{ path: 'shop_settings/main', op: 'set', data: { rekening: [{ bank: 'BSI' }], ongkirMode: 'konfirmasi', ongkirFlat: 0, kontak: {}, updatedAt: SV() } }], mutate: true });
sc({ name: 'keranjang', auth: 'u1', writes: [{ path: 'carts/u1', op: 'set', data: { items: [{ id: 'p1', qty: 2 }], updatedAt: SV() } }], mutate: true });
sc({ name: 'data aplikasi', auth: 'u1', writes: [{ path: 'app_data/u1/perencanaan/d1', op: 'set', data: { v: 1, data: '{}', updatedAt: 1733400000000, size: 2, meta: { nama: 'Proyek' }, parent: '' } }], mutate: true });
sc({ name: 'koleksi asing', auth: 'adm', writes: [{ path: 'rahasia/x', op: 'set', data: { a: 1 } }] });

/* ------------------------------------------------------------ mutasi */
function variants(s) {
  const out = [s];
  for (const who of ['anon', 'u1', 'u2', 'adm', 'unv']) if (who !== s.auth) out.push(Object.assign({}, s, { name: s.name + ' @' + who, auth: who, mutate: false }));
  if (!s.mutate || !s.writes) return out;
  const w0 = s.writes[0];
  if (!w0.data) return out;
  const keys = Object.keys(w0.data);
  const withData = (name, data) => Object.assign({}, s, { name: s.name + ' / ' + name, mutate: false, writes: [Object.assign({}, w0, { data })].concat(s.writes.slice(1)) });
  for (const k of keys) {
    const d = Object.assign({}, w0.data); delete d[k]; out.push(withData('-' + k, d));
    const v = w0.data[k];
    const flips = typeof v === 'string' ? [1, 'x'.repeat(5000)] : typeof v === 'number' ? ['1', v + 0.5, -1] : typeof v === 'boolean' ? ['true'] :
      Array.isArray(v) ? [{}, new Array(60).fill('a')] : v instanceof V.FV ? ['2026-12-05', T(NOW - DAY)] : v instanceof R.Ts ? [String(v.ms)] : v && typeof v === 'object' ? ['m', Object.assign({}, v, { zz: 1 })] : [1];
    for (const f of flips) out.push(withData(k + '=' + (typeof f === 'string' ? (f.length > 20 ? 'long' : JSON.stringify(f)) : Array.isArray(f) ? 'list' + f.length : f instanceof R.Ts ? 'ts' : JSON.stringify(f)), Object.assign({}, w0.data, { [k]: f })));
  }
  out.push(withData('+zz', Object.assign({}, w0.data, { zz: 1 })));
  return out;
}

/* ------------------------------------------------------------ eksekusi */
async function runEngine(s) {
  const db = new Map();
  for (const [p, d] of Object.entries(Object.assign({}, BASE_SEED, s.seed || {}))) db.set(p, d);
  const auth = USERS[s.auth] ? { uid: USERS[s.auth].uid, token: USERS[s.auth].token } : null;
  const read = async (p) => (db.has(p) ? db.get(p) : null);
  const now = T(Date.now());
  try {
    if (s.get) await E.checkGet(rules, { auth, path: s.get, now, read });
    else if (s.list) await E.checkList(rules, { auth, collPath: s.list.coll, filters: s.list.filters, limit: s.list.limit, now, read });
    else await E.checkCommit(rules, { auth, writes: s.writes, now, read });
    return 'ALLOW';
  } catch (e) {
    if (e instanceof E.Denied) return 'DENY';
    return 'ERR:' + (e.code || e.message);
  }
}

async function runEmu(env, s) {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const [p, d] of Object.entries(Object.assign({}, BASE_SEED, s.seed || {}))) await db.doc(p).set(toFb(d));
  });
  const u = USERS[s.auth];
  const ctx = u ? env.authenticatedContext(u.uid, u.token) : env.unauthenticatedContext();
  const db = ctx.firestore();
  try {
    if (s.get) await db.doc(s.get).get();
    else if (s.list) {
      let q = db.collection(s.list.coll);
      for (const f of s.list.filters || []) q = q.where(f.field, f.op, toFb(f.value));
      if (s.list.limit != null) q = q.limit(s.list.limit);
      await q.get();
    } else {
      const b = db.batch();
      for (const w of s.writes) {
        const ref = db.doc(w.path);
        if (w.op === 'set') b.set(ref, toFb(w.data), w.merge ? { merge: true } : undefined);
        else if (w.op === 'update') b.update(ref, toFb(w.data));
        else if (w.op === 'delete') b.delete(ref);
      }
      await b.commit();
    }
    return 'ALLOW';
  } catch (e) {
    if (e.code === 'permission-denied') return /maximum of 1000 expressions/.test(e.message) && !/false for/.test(e.message) ? 'BUDGET' : 'DENY';
    return 'ERR:' + e.code;
  }
}

(async () => {
  const env = await RUT.initializeTestEnvironment({
    projectId: 'ppapi-diff', firestore: { rules: RULES_SRC, host: '127.0.0.1', port: Number(process.env.EMU_PORT || 8089) }
  });
  const all = BASE.flatMap(variants);
  const only = process.env.ONLY;
  let same = 0, allow = 0;
  const diffs = [], budget = [];
  for (const s of all) {
    if (only && !s.name.includes(only)) continue;
    const [a, b] = [await runEmu(env, s), await runEngine(s)];
    const norm = (x) => (x.startsWith('ERR:') && x !== 'ERR:not-found' ? 'DENY' : x);
    if (a === 'BUDGET') { budget.push(s.name + ' server=' + b); continue; }
    if (norm(a) === norm(b)) { same++; if (a === 'ALLOW') allow++; }
    else diffs.push(s.name + '  emulator=' + a + ' server=' + b);
  }
  await env.cleanup();
  console.log('skenario: ' + (same + diffs.length) + ', sama: ' + same + ' (izin ' + allow + '), beda: ' + diffs.length);
  console.log('melampaui batas 1.000 ekspresi Google (tidak dibandingkan): ' + budget.length);
  if (process.env.VERBOSE) for (const d of budget) console.log('  BATAS ' + d);
  for (const d of diffs) console.log('  BEDA ' + d);
  process.exit(diffs.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
