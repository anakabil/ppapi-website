#!/bin/sh
# Cadangan harian basis data PPAPI: pg_dump (format custom) ke /cadangan, tiap hari pukul 02.00 WIB
# (19.00 UTC), simpan SIMPAN_HARI hari. Pemulihan: pg_restore --clean --if-exists -d ppapi <berkas>.
set -u
JAM_UTC=19
cadang() {
  f="/cadangan/ppapi-$(date -u +%Y%m%d-%H%M).dump"
  if pg_dump -Fc -f "$f.tmp"; then
    mv "$f.tmp" "$f"; echo "[cadangan] tersimpan $f ($(du -h "$f" | cut -f1))"
  else
    rm -f "$f.tmp"; echo "[cadangan] GAGAL $(date -u)"
  fi
  find /cadangan -name 'ppapi-*.dump' -mtime +"${SIMPAN_HARI:-14}" -delete
}
until pg_isready -q; do sleep 5; done
# cadangan pertama saat kontainer mulai bila belum ada sama sekali
ls /cadangan/ppapi-*.dump >/dev/null 2>&1 || cadang
while true; do
  now=$(date -u +%s)
  next=$(date -u -d "@$(( (now / 86400) * 86400 + JAM_UTC * 3600 ))" +%s 2>/dev/null || echo $(( (now / 86400) * 86400 + JAM_UTC * 3600 )))
  [ "$next" -le "$now" ] && next=$(( next + 86400 ))
  sleep $(( next - now ))
  cadang
done
