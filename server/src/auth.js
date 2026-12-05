'use strict';
/*
 * Layanan akun PPAPI: daftar/masuk email + sandi, masuk dengan Google (ID token Google Identity
 * Services), verifikasi email dan atur ulang sandi lewat email (SMTP Hostinger), sesi berbasis
 * cookie httpOnly + token akses berumur pendek (JWT HS256) yang dibawa setiap panggilan API.
 *
 * Sandi baru di-hash dengan scrypt bawaan Node. Hash hasil impor dari Firebase Authentication
 * (algoritma "Firebase scrypt") diverifikasi dengan parameter hash proyek, lalu diganti hash baru
 * pada saat masuk pertama, sehingga anggota tidak perlu mengatur ulang sandi.
 */
const crypto = require('crypto');

const ACCESS_TTL_S = 3600;
const SESSION_DAYS = 30;
const CODE_TTL = { verifyEmail: 3 * 86400000, resetPassword: 3600000 };

class AuthError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status || 400; } }

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function newUid() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(28);
  let out = '';
  for (let i = 0; i < 28; i++) out += abc[bytes[i] % 62];
  return out;
}

/* ------------------------------------------------------------------ JWT */
function signJwt(payload, secret) {
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify(payload));
  const s = b64u(crypto.createHmac('sha256', secret).update(h + '.' + p).digest());
  return h + '.' + p + '.' + s;
}
function verifyJwt(tok, secret) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 3) return null;
  const expect = crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest();
  const got = unb64u(parts[2]);
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null;
  let p;
  try { p = JSON.parse(unb64u(parts[1]).toString('utf8')); } catch (e) { return null; }
  if (!p || typeof p.exp !== 'number' || p.exp * 1000 < Date.now()) return null;
  return p;
}

/* ------------------------------------------------------------------ sandi */
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
function scryptAsync(pw, salt, len, opt) {
  return new Promise((res, rej) => crypto.scrypt(pw, salt, len, opt, (e, k) => (e ? rej(e) : res(k))));
}
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(String(pw).normalize('NFKC'), salt, 64, SCRYPT);
  return ['s2', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}
/*
 * Firebase scrypt (github.com/firebase/scrypt): kunci = scrypt(sandi, salt||saltSeparator,
 * N=2^memCost, r=rounds, p=1, 32 byte); hash = AES-256-CTR(kunci, IV nol) atas signerKey.
 * Format tersimpan: fb$<hash b64>$<salt b64>
 */
async function verifyFirebaseHash(pw, stored, params) {
  if (!params || !params.signerKey) return false;
  const [, hashB64, saltB64] = stored.split('$');
  const salt = Buffer.concat([Buffer.from(saltB64, 'base64'), Buffer.from(params.saltSeparator || '', 'base64')]);
  const N = Math.pow(2, Number(params.memCost));
  const key = await scryptAsync(Buffer.from(String(pw), 'utf8'), salt, 32, { N, r: Number(params.rounds), p: 1, maxmem: 256 * N * Number(params.rounds) + 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-ctr', key, Buffer.alloc(16, 0));
  const out = Buffer.concat([cipher.update(Buffer.from(params.signerKey, 'base64')), cipher.final()]);
  const want = Buffer.from(hashB64, 'base64');
  return out.length === want.length && crypto.timingSafeEqual(out, want);
}
async function verifyPassword(pw, stored, fbParams) {
  if (!stored) return false;
  if (stored.startsWith('fb$')) return verifyFirebaseHash(pw, stored, fbParams);
  const [tag, N, r, p, saltB64, keyB64] = stored.split('$');
  if (tag !== 's2') return false;
  const want = Buffer.from(keyB64, 'base64');
  const key = await scryptAsync(String(pw).normalize('NFKC'), Buffer.from(saltB64, 'base64'), want.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(key, want);
}

/* ------------------------------------------------------------------ Google */
let googleKeys = { at: 0, ttl: 0, keys: [] };
async function googleJwks(fetchImpl) {
  if (Date.now() - googleKeys.at < googleKeys.ttl && googleKeys.keys.length) return googleKeys.keys;
  const r = await fetchImpl('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new AuthError('auth/network-request-failed', 502);
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  const j = await r.json();
  googleKeys = { at: Date.now(), ttl: (m ? Number(m[1]) : 3600) * 1000, keys: j.keys || [] };
  return googleKeys.keys;
}
async function verifyGoogleIdToken(idToken, clientId, fetchImpl) {
  if (!clientId) throw new AuthError('auth/operation-not-allowed', 400);
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new AuthError('auth/invalid-credential');
  let header, payload;
  try { header = JSON.parse(unb64u(parts[0])); payload = JSON.parse(unb64u(parts[1])); } catch (e) { throw new AuthError('auth/invalid-credential'); }
  if (header.alg !== 'RS256') throw new AuthError('auth/invalid-credential');
  const jwk = (await googleJwks(fetchImpl)).find((k) => k.kid === header.kid);
  if (!jwk) throw new AuthError('auth/invalid-credential');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key: jwk, format: 'jwk' }), unb64u(parts[2]));
  if (!ok) throw new AuthError('auth/invalid-credential');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) throw new AuthError('auth/invalid-credential');
  if (payload.aud !== clientId) throw new AuthError('auth/invalid-credential');
  if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now() - 60000) throw new AuthError('auth/invalid-credential');
  if (!payload.sub || !payload.email) throw new AuthError('auth/invalid-credential');
  return payload;
}

/* ------------------------------------------------------------------ validasi */
function cleanEmail(e) {
  const s = String(e || '').trim().toLowerCase();
  if (s.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) throw new AuthError('auth/invalid-email');
  return s;
}
function checkNewPassword(pw) {
  const s = String(pw || '');
  if (s.length < 8) throw new AuthError('auth/weak-password');
  if (s.length > 200) throw new AuthError('auth/weak-password');
  return s;
}

/* ------------------------------------------------------------------ layanan */
class AuthService {
  /*
   * opts: {pool, secret, googleClientId, firebaseHash: {signerKey, saltSeparator, rounds, memCost},
   *        mailer: async ({to, subject, text, html}), publicUrl, fetch}
   */
  constructor(opts) {
    this.pool = opts.pool;
    this.secret = opts.secret;
    if (!this.secret || this.secret.length < 32) throw new Error('AUTH_SECRET minimal 32 karakter');
    this.googleClientId = opts.googleClientId || '';
    this.fbHash = opts.firebaseHash || null;
    this.mailer = opts.mailer;
    this.publicUrl = String(opts.publicUrl || '').replace(/\/+$/, '');
    this.fetch = opts.fetch || globalThis.fetch;
    this.sessionCache = new Map();
  }

  userView(u) {
    return {
      uid: u.uid, email: u.email || null, emailVerified: !!u.email_verified, displayName: u.display_name || null,
      photoURL: u.photo_url || null, phoneNumber: u.phone || null,
      providerId: u.google_sub && !u.password_hash ? 'google.com' : (u.password_hash ? 'password' : 'google.com'),
      providers: [u.password_hash ? 'password' : null, u.google_sub ? 'google.com' : null].filter(Boolean),
      createdAt: u.created_at ? new Date(u.created_at).toISOString() : null,
      lastLoginAt: u.last_login_at ? new Date(u.last_login_at).toISOString() : null
    };
  }
  accessToken(u, sid, provider) {
    const now = Math.floor(Date.now() / 1000);
    return signJwt({
      sub: u.uid, sid, iat: now, exp: now + ACCESS_TTL_S,
      email: u.email || undefined, email_verified: !!u.email_verified, name: u.display_name || undefined,
      phone_number: u.phone || undefined, provider: provider || (u.password_hash ? 'password' : 'google.com')
    }, this.secret);
  }
  async userByUid(uid) { const r = await this.pool.query('SELECT * FROM users WHERE uid = $1', [uid]); return r.rows[0] || null; }
  async userByEmail(email) { const r = await this.pool.query('SELECT * FROM users WHERE email = $1', [email]); return r.rows[0] || null; }

  /* sesi baru: cookie berisi id acak; basis data menyimpan sha256-nya */
  async startSession(u, remember, ua, provider) {
    const raw = b64u(crypto.randomBytes(32));
    const days = remember === false ? 1 : SESSION_DAYS;
    await this.pool.query('INSERT INTO sessions (id, uid, expires_at, user_agent) VALUES ($1, $2, now() + ($3 || \' days\')::interval, $4)',
      [sha256(raw), u.uid, String(days), String(ua || '').slice(0, 300)]);
    await this.pool.query('UPDATE users SET last_login_at = now() WHERE uid = $1', [u.uid]);
    const fresh = await this.userByUid(u.uid);
    return { cookie: raw, persistent: remember !== false, maxAge: days * 86400, user: this.userView(fresh), token: this.accessToken(fresh, sha256(raw).slice(0, 16), provider) };
  }

  /* token akses -> request.auth (untuk aturan) atau null */
  async authFromToken(tok) {
    const p = verifyJwt(tok, this.secret);
    if (!p || !p.sub) return null;
    const key = p.sub + ':' + p.sid;
    const c = this.sessionCache.get(key);
    if (!c || Date.now() - c.at > 30000) {
      const r = await this.pool.query('SELECT 1 FROM sessions WHERE uid = $1 AND left(id, 16) = $2 AND expires_at > now() LIMIT 1', [p.sub, p.sid]);
      const u = r.rows.length ? await this.userByUid(p.sub) : null;
      this.sessionCache.set(key, { at: Date.now(), ok: !!(u && !u.disabled) });
      if (this.sessionCache.size > 5000) this.sessionCache.clear();
    }
    if (!this.sessionCache.get(key).ok) return null;
    const token = { email_verified: !!p.email_verified, firebase: { sign_in_provider: p.provider || 'password' } };
    if (p.email) token.email = p.email;
    if (p.name) token.name = p.name;
    if (p.phone_number) token.phone_number = p.phone_number;
    return { uid: p.sub, token };
  }

  async signUp({ email, password, name, remember, ua }) {
    email = cleanEmail(email);
    password = checkNewPassword(password);
    if (await this.userByEmail(email)) throw new AuthError('auth/email-already-in-use');
    const uid = newUid();
    const hash = await hashPassword(password);
    try {
      await this.pool.query('INSERT INTO users (uid, email, password_hash, display_name) VALUES ($1, $2, $3, $4)',
        [uid, email, hash, String(name || '').trim().slice(0, 120)]);
    } catch (e) {
      if (e.code === '23505') throw new AuthError('auth/email-already-in-use');
      throw e;
    }
    return this.startSession(await this.userByUid(uid), remember, ua, 'password');
  }

  async signIn({ email, password, remember, ua }) {
    email = cleanEmail(email);
    const u = await this.userByEmail(email);
    /* tetap menghitung hash bila akun tidak ada agar waktu respons tidak membocorkan keberadaan akun */
    if (!u || !u.password_hash) { await hashPassword(String(password || 'x')); throw new AuthError('auth/invalid-credential'); }
    if (u.disabled) throw new AuthError('auth/user-disabled', 403);
    const ok = await verifyPassword(String(password || ''), u.password_hash, this.fbHash);
    if (!ok) throw new AuthError('auth/invalid-credential');
    if (u.password_hash.startsWith('fb$')) {
      await this.pool.query('UPDATE users SET password_hash = $1 WHERE uid = $2', [await hashPassword(password), u.uid]);
    }
    return this.startSession(u, remember, ua, 'password');
  }

  async signInGoogle({ credential, remember, ua }) {
    return this.signInGooglePayload(await verifyGoogleIdToken(credential, this.googleClientId, this.fetch), remember, ua);
  }

  /* OAuth (alur kode) di server: tukar kode dengan token Google, lalu verifikasi id_token */
  googleAuthUrl(state, redirectUri) {
    if (!this.googleClientId) throw new AuthError('auth/operation-not-allowed');
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.searchParams.set('client_id', this.googleClientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', 'openid email profile');
    u.searchParams.set('state', state);
    u.searchParams.set('prompt', 'select_account');
    return u.toString();
  }
  async googleExchange(code, redirectUri, clientSecret) {
    const r = await this.fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: this.googleClientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }).toString()
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id_token) throw new AuthError('auth/invalid-credential');
    return verifyGoogleIdToken(j.id_token, this.googleClientId, this.fetch);
  }

  async signInGooglePayload(g, remember, ua) {
    const email = cleanEmail(g.email);
    let u = (await this.pool.query('SELECT * FROM users WHERE google_sub = $1', [g.sub])).rows[0];
    if (!u) {
      const byEmail = await this.userByEmail(email);
      if (byEmail) {
        /* akun email yang sama: tautkan hanya bila Google menyatakan email terverifikasi */
        if (!g.email_verified) throw new AuthError('auth/account-exists-with-different-credential');
        await this.pool.query('UPDATE users SET google_sub = $1, email_verified = true, photo_url = CASE WHEN photo_url = \'\' THEN $2 ELSE photo_url END WHERE uid = $3',
          [g.sub, String(g.picture || '').slice(0, 1000), byEmail.uid]);
        u = await this.userByUid(byEmail.uid);
      } else {
        const uid = newUid();
        await this.pool.query('INSERT INTO users (uid, email, email_verified, google_sub, display_name, photo_url) VALUES ($1, $2, $3, $4, $5, $6)',
          [uid, email, !!g.email_verified, g.sub, String(g.name || '').slice(0, 120), String(g.picture || '').slice(0, 1000)]);
        u = await this.userByUid(uid);
      }
    }
    if (u.disabled) throw new AuthError('auth/user-disabled', 403);
    return this.startSession(u, remember, ua, 'google.com');
  }

  /* cookie sesi -> {user, token} baru, atau null */
  async refresh(cookie) {
    if (!cookie) return null;
    const r = await this.pool.query('SELECT s.id, s.uid FROM sessions s WHERE s.id = $1 AND s.expires_at > now()', [sha256(cookie)]);
    if (!r.rows.length) return null;
    const u = await this.userByUid(r.rows[0].uid);
    if (!u || u.disabled) return null;
    return { user: this.userView(u), token: this.accessToken(u, r.rows[0].id.slice(0, 16)) };
  }
  async signOut(cookie) {
    if (cookie) await this.pool.query('DELETE FROM sessions WHERE id = $1', [sha256(cookie)]);
    this.sessionCache.clear();
  }

  async updateProfile(uid, { displayName, photoURL }) {
    const sets = [], args = [uid];
    if (displayName !== undefined) { args.push(String(displayName || '').trim().slice(0, 120)); sets.push('display_name = $' + args.length); }
    if (photoURL !== undefined) { args.push(String(photoURL || '').slice(0, 1000)); sets.push('photo_url = $' + args.length); }
    if (sets.length) await this.pool.query('UPDATE users SET ' + sets.join(', ') + ' WHERE uid = $1', args);
    return this.userView(await this.userByUid(uid));
  }
  async me(uid) { const u = await this.userByUid(uid); return u ? this.userView(u) : null; }

  /* ------------------------------------------------------------ kode tindakan email */
  async makeCode(u, kind) {
    const code = b64u(crypto.randomBytes(24));
    await this.pool.query('INSERT INTO action_codes (code, uid, kind, email, expires_at) VALUES ($1, $2, $3, $4, now() + ($5 || \' milliseconds\')::interval)',
      [sha256(code), u.uid, kind, u.email, String(CODE_TTL[kind])]);
    return code;
  }
  actionLink(mode, code, continueUrl) {
    const u = new URL(this.publicUrl + '/aksi-akun.html');
    u.searchParams.set('mode', mode);
    u.searchParams.set('oobCode', code);
    if (continueUrl && this.safeContinue(continueUrl)) u.searchParams.set('continueUrl', continueUrl);
    return u.toString();
  }
  safeContinue(url) {
    try { const u = new URL(url); return u.origin === new URL(this.publicUrl).origin; } catch (e) { return false; }
  }
  async sendVerification(uid, continueUrl) {
    const u = await this.userByUid(uid);
    if (!u || !u.email) throw new AuthError('auth/no-email');
    if (u.email_verified) throw new AuthError('auth/email-already-verified');
    const link = this.actionLink('verifyEmail', await this.makeCode(u, 'verifyEmail'), continueUrl);
    await this.mailer({
      to: u.email,
      subject: 'Verifikasi alamat email akun PPAPI',
      text: 'Yth. ' + (u.display_name || 'Bapak/Ibu') + ',\n\nUntuk membuktikan bahwa alamat email ini milik Anda, silakan buka tautan berikut:\n\n' + link +
        '\n\nTautan berlaku 3 hari. Abaikan email ini bila Anda tidak membuat akun di situs PPAPI.\n\nSalam,\nSekretariat Perkumpulan Praktisi dan Ahli Perancah Indonesia (PPAPI)\nhttps://ppapi.or.id',
      html: mailHtml(u.display_name, 'Untuk membuktikan bahwa alamat email ini milik Anda, silakan tekan tombol berikut.', 'Verifikasi Email', link,
        'Tautan berlaku 3 hari. Abaikan email ini bila Anda tidak membuat akun di situs PPAPI.')
    });
    return true;
  }
  async sendReset(email, continueUrl) {
    email = cleanEmail(email);
    const u = await this.userByEmail(email);
    if (!u || u.disabled) return true; /* netral: tidak membocorkan keberadaan akun */
    const link = this.actionLink('resetPassword', await this.makeCode(u, 'resetPassword'), continueUrl);
    await this.mailer({
      to: u.email,
      subject: 'Atur ulang sandi akun PPAPI',
      text: 'Yth. ' + (u.display_name || 'Bapak/Ibu') + ',\n\nKami menerima permintaan untuk mengatur ulang sandi akun PPAPI Anda. Buka tautan berikut untuk membuat sandi baru:\n\n' + link +
        '\n\nTautan berlaku 1 jam. Bila Anda tidak meminta pengaturan ulang sandi, abaikan email ini; sandi Anda tidak berubah.\n\nSalam,\nSekretariat Perkumpulan Praktisi dan Ahli Perancah Indonesia (PPAPI)\nhttps://ppapi.or.id',
      html: mailHtml(u.display_name, 'Kami menerima permintaan untuk mengatur ulang sandi akun PPAPI Anda. Tekan tombol berikut untuk membuat sandi baru.', 'Atur Ulang Sandi', link,
        'Tautan berlaku 1 jam. Bila Anda tidak meminta pengaturan ulang sandi, abaikan email ini; sandi Anda tidak berubah.')
    });
    return true;
  }
  async useCode(code, kind, consume) {
    const r = await this.pool.query('SELECT * FROM action_codes WHERE code = $1', [sha256(String(code || ''))]);
    const c = r.rows[0];
    if (!c || c.kind !== kind) throw new AuthError('auth/invalid-action-code');
    if (c.used_at) throw new AuthError('auth/invalid-action-code');
    if (new Date(c.expires_at).getTime() < Date.now()) throw new AuthError('auth/expired-action-code');
    const u = await this.userByUid(c.uid);
    if (!u || u.email !== c.email) throw new AuthError('auth/invalid-action-code');
    if (consume) await this.pool.query('UPDATE action_codes SET used_at = now() WHERE code = $1', [c.code]);
    return u;
  }
  async applyVerify(code) {
    const u = await this.useCode(code, 'verifyEmail', true);
    await this.pool.query('UPDATE users SET email_verified = true WHERE uid = $1', [u.uid]);
    return { email: u.email };
  }
  async checkReset(code) { const u = await this.useCode(code, 'resetPassword', false); return { email: u.email }; }
  async confirmReset(code, newPassword) {
    newPassword = checkNewPassword(newPassword);
    const u = await this.useCode(code, 'resetPassword', true);
    /* sandi baru: semua sesi lama dihentikan; tautan reset sekaligus membuktikan email */
    await this.pool.query('UPDATE users SET password_hash = $1, email_verified = true WHERE uid = $2', [await hashPassword(newPassword), u.uid]);
    await this.pool.query('DELETE FROM sessions WHERE uid = $1', [u.uid]);
    this.sessionCache.clear();
    return { email: u.email };
  }
}

function esc(s) { return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function mailHtml(name, intro, label, link, note) {
  return '<!doctype html><html lang="id"><body style="margin:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1d2733">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">' +
    '<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px">' +
    '<tr><td style="padding:24px 28px;border-bottom:3px solid #c8102e"><strong style="font-size:18px">Perkumpulan Praktisi dan Ahli Perancah Indonesia</strong></td></tr>' +
    '<tr><td style="padding:24px 28px;font-size:15px;line-height:1.6"><p>Yth. ' + esc(name || 'Bapak/Ibu') + ',</p><p>' + esc(intro) + '</p>' +
    '<p style="text-align:center;margin:28px 0"><a href="' + esc(link) + '" style="background:#c8102e;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:6px;font-weight:bold">' + esc(label) + '</a></p>' +
    '<p style="font-size:13px;color:#5b6673">Bila tombol tidak berfungsi, salin tautan ini ke peramban:<br><span style="word-break:break-all">' + esc(link) + '</span></p>' +
    '<p style="font-size:13px;color:#5b6673">' + esc(note) + '</p><p>Salam,<br>Sekretariat PPAPI</p></td></tr>' +
    '<tr><td style="padding:16px 28px;font-size:12px;color:#8a94a0;border-top:1px solid #e5e9ee">sekretariat@ppapi.or.id &middot; https://ppapi.or.id</td></tr>' +
    '</table></td></tr></table></body></html>';
}

module.exports = { AuthService, AuthError, signJwt, verifyJwt, hashPassword, verifyPassword, verifyFirebaseHash, newUid };
