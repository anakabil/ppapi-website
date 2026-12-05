# Server PPAPI (VPS Hostinger, Coolify)

Server ini menggantikan Firebase. Satu proses Node 22 menyajikan situs (`site/`) dan API pada domain yang sama.
Data disimpan di PostgreSQL 16. Aturan keamanan tetap `site/firestore.rules` (dibaca apa adanya oleh
`src/rules.js`), sehingga satu berkas aturan berlaku untuk kedua mode.

| Bagian | Berkas |
|---|---|
| Mesin aturan (subset Firestore Rules v2) | `src/rules.js`, `src/engine.js` |
| Penyimpanan dokumen (JSONB, transaksi, kunci per dokumen) | `src/db.js`, `src/values.js` |
| Akun: daftar, masuk, Google, verifikasi email, atur ulang sandi | `src/auth.js` |
| HTTP, situs statis, batas laju, header keamanan | `src/server.js` |
| Lapisan klien pengganti SDK Firebase | `site/assets/js/ppapi-fb.js` (aktif bila `config.js` › `backend: 'vps'`) |
| Impor data dari Firebase | `tools/impor-firestore.js`, `tools/impor-akun.js` |
| Paket Coolify | `Dockerfile`, `docker-compose.yml`, `deploy/` |

## Keterpisahan dari situs lain di VPS

- Proyek compose sendiri (`name: ppapi`): kontainer, jaringan, dan volume berawalan `ppapi`.
- PostgreSQL hanya terhubung ke jaringan `db` yang bersifat `internal` (tanpa port ke luar, tidak terjangkau dari
  jaringan web; sudah diuji). Basis data, pengguna, dan sandi khusus PPAPI.
- Volume sendiri: `ppapi_pgdata` (data) dan `ppapi_cadangan` (cadangan harian).
- Di Coolify buat **Project baru "PPAPI"**; jangan aktifkan *Connect to Predefined Network*.

## Pemasangan di Coolify

1. Project baru `PPAPI` › Add Resource › **Docker Compose** (dari repositori GitHub ini).
   Branch: `main` (setelah cabang `vps-migrasi` digabung). Base Directory `/`,
   Docker Compose Location `/server/docker-compose.yml`.
2. Environment Variables (isi di Coolify, **jangan** di repositori atau di obrolan):

   | Variabel | Isi |
   |---|---|
   | `POSTGRES_PASSWORD` | sandi acak panjang (contoh: hasil `openssl rand -base64 32`) |
   | `AUTH_SECRET` | kunci acak ≥ 32 karakter (`openssl rand -base64 48`); bila diganti, semua sesi keluar |
   | `SMTP_PASS` | sandi kotak surat `sekretariat@ppapi.or.id` (Hostinger Mail) |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | klien OAuth "Web application" di Google Cloud Console, URI pengalihan `https://ppapi.or.id/api/auth/google/callback` |
   | `FIREBASE_HASH_SIGNER_KEY`, `FIREBASE_HASH_SALT_SEPARATOR`, `FIREBASE_HASH_ROUNDS`, `FIREBASE_HASH_MEM_COST` | Firebase Console › Authentication › Users › ⋮ › *Password hash parameters* |
   | (opsional) `PUBLIC_URL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_FROM`, `SIMPAN_HARI` | bawaan: `https://ppapi.or.id`, `smtp.hostinger.com`, `465`, `sekretariat@ppapi.or.id`, `PPAPI <sekretariat@ppapi.or.id>`, `14` |

3. Domain layanan `app`: `https://ppapi.or.id` dan `https://www.ppapi.or.id` (port 8080). Deploy.
4. Uji sebelum DNS dipindah: domain sementara bawaan Coolify (sslip.io) atau `uji.ppapi.or.id`.
   Untuk masuk dengan Google di domain sementara, tambahkan URI pengalihannya di Google Cloud Console.

## Pemindahan data dari Firebase (sekali, saat situs dibekukan sebentar)

1. Unduh kunci akun layanan: Firebase Console › Project settings › Service accounts › *Generate new private key*.
   Simpan di luar repositori; hapus setelah impor.
2. Ekspor akun (di komputer dengan `firebase-tools` yang sudah login):
   `firebase auth:export akun.json --format=json --project ppapi-web`
3. Salin kedua berkas ke kontainer `app` (Coolify › Terminal, atau `docker cp`), lalu:
   ```sh
   node tools/impor-akun.js /tmp/akun.json
   node tools/impor-firestore.js /tmp/akun-layanan.json --kering   # hitung dulu
   node tools/impor-firestore.js /tmp/akun-layanan.json            # impor
   rm /tmp/akun.json /tmp/akun-layanan.json
   ```
   UID tetap sama, sehingga `members/{uid}`, `admins/{uid}`, pesanan, dan berkas tetap tersambung.
   Sandi lama tetap berlaku (diubah ke hash server pada saat masuk pertama).
4. Uji di domain sementara, lalu pindahkan DNS `ppapi.or.id` (A/AAAA ke IP VPS, `www` CNAME ke `ppapi.or.id`)
   dan hapus domain kustom di GitHub Pages. Rekaman email Hostinger (MX, SPF, DKIM, DMARC) tidak diubah.
5. Ulangi langkah 3 tepat sebelum DNS dipindah bila ada data baru di Firebase sejak impor pertama
   (impor menimpa dokumen dengan path yang sama).

## Cadangan dan pemulihan

Layanan `cadangan` menjalankan `pg_dump` setiap hari pukul 02.00 WIB ke volume `ppapi_cadangan`
(disimpan 14 hari) dan satu kali saat pertama dinyalakan. Pemulihan (sudah diuji):

```sh
pg_restore -h db -U ppapi -d ppapi --clean --if-exists /cadangan/ppapi-YYYYMMDD-HHMM.dump
```

Disarankan juga menyalin cadangan ke luar VPS secara berkala (misalnya fitur S3 Backup Coolify atau unduh manual),
karena cadangan di VPS yang sama tidak melindungi dari kerusakan VPS.

## Perbedaan dengan Firebase

- **Masuk dengan nomor telepon (SMS) belum tersedia**: memerlukan penyedia SMS berbayar. Akun lama yang hanya
  memakai nomor telepon dilaporkan oleh `impor-akun.js`.
- Batas 1.000 ekspresi per permintaan milik Google tidak berlaku; logika aturannya sama (diuji pembanding terhadap
  emulator Firestore: 1.070 skenario identik).
- Tidak ada pembaruan *realtime*; situs memang tidak memakai `onSnapshot`.

## Uji

```sh
node test/rules-diff.cjs                       # pembanding aturan vs emulator (EMU_MODULES=…)
(cd ../devtools && PPAPI_VPS_DB=postgres://ppapi:…@127.0.0.1:5432/ppapi_uji node flows/vps-flow.mjs)
```
