/* aksi-akun.html: tujuan tautan email dari server PPAPI (verifikasi email, atur ulang sandi). */
(function (w, d) {
  'use strict';
  var root = d.querySelector('[data-aksi-root]');
  if (!root) return;
  var q = new URLSearchParams(w.location.search);
  var mode = q.get('mode'), code = q.get('oobCode') || '';
  var cfg = w.PPAPI_CONFIG || {};
  var API = String(cfg.apiBase || '').replace(/\/+$/, '');
  var PESAN = {
    'auth/invalid-action-code': 'Tautan ini tidak valid atau sudah pernah dipakai.',
    'auth/expired-action-code': 'Tautan ini sudah kedaluwarsa.',
    'auth/weak-password': 'Kata sandi terlalu pendek. Gunakan minimal 8 karakter.',
    'auth/too-many-requests': 'Terlalu banyak percobaan. Silakan coba lagi beberapa saat lagi.'
  };
  /* alamat lanjutan hanya diterima bila satu asal dengan situs ini */
  function continueUrl() {
    var c = q.get('continueUrl');
    try { var u = new URL(c, w.location.href); return u.origin === w.location.origin ? u.href : null; } catch (e) { return null; }
  }
  function show(state) {
    root.querySelectorAll('[data-aksi-state]').forEach(function (el) { el.hidden = el.getAttribute('data-aksi-state') !== state; });
    var h = root.querySelector('[data-aksi-state="' + state + '"] h1');
    if (h) { h.setAttribute('tabindex', '-1'); try { h.focus({ preventScroll: true }); } catch (e) { /* abaikan */ } }
  }
  function setEmail(email) { root.querySelectorAll('[data-aksi-email]').forEach(function (el) { el.textContent = email || ''; }); }
  function fail(code) {
    var p = root.querySelector('[data-aksi-galat]');
    if (p && PESAN[code]) p.textContent = PESAN[code];
    show('galat');
  }
  async function call(path, body) {
    var res = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PPAPI': '1' }, body: JSON.stringify(body), credentials: 'same-origin' });
    var j = {}; try { j = await res.json(); } catch (e) { j = {}; }
    if (!res.ok) { var err = new Error('gagal'); err.code = (j.error && j.error.code) || 'unknown'; throw err; }
    return j;
  }
  if (cfg.backend !== 'vps' || !code || (mode !== 'verifyEmail' && mode !== 'resetPassword')) { fail('auth/invalid-action-code'); return; }

  if (mode === 'verifyEmail') {
    call('/api/auth/verify-email', { oobCode: code }).then(function (j) {
      setEmail(j.email);
      var next = continueUrl();
      if (next) root.querySelector('[data-aksi-lanjut]').href = next;
      show('verifikasi-ok');
      /* akun yang sedang masuk: muat ulang status agar email langsung terhubung ke data anggota */
      if (w.PPAPI && w.PPAPI.auth && w.PPAPI.auth.refreshUser) {
        w.PPAPI.auth.ready().then(function (u) { if (u) return w.PPAPI.auth.refreshUser(); }).catch(function () { /* tidak masuk */ });
      }
    }, function (e) { fail(e.code); });
    return;
  }

  call('/api/auth/check-reset', { oobCode: code }).then(function (j) {
    setEmail(j.email);
    show('sandi');
  }, function (e) { fail(e.code); });

  var form = root.querySelector('form[data-aksi-state="sandi"]');
  var err = root.querySelector('[data-aksi-galat-form]');
  var toggle = form.querySelector('.password-toggle__btn');
  toggle.addEventListener('click', function () {
    var inp = d.getElementById('a-pass'), on = inp.type === 'password';
    inp.type = on ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', on ? 'true' : 'false');
    toggle.setAttribute('aria-label', on ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi');
  });
  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var p1 = d.getElementById('a-pass').value, p2 = d.getElementById('a-pass2').value;
    err.textContent = '';
    if (p1.length < 8) { err.textContent = PESAN['auth/weak-password']; return; }
    if (p1 !== p2) { err.textContent = 'Kedua kata sandi tidak sama.'; return; }
    var btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    call('/api/auth/confirm-reset', { oobCode: code, newPassword: p1 }).then(function () { show('sandi-ok'); }, function (e) {
      btn.disabled = false;
      if (e.code === 'auth/weak-password' || e.code === 'auth/too-many-requests') err.textContent = PESAN[e.code];
      else fail(e.code);
    });
  });
})(window, document);
