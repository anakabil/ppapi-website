/*
 * ppapi-fb.js — lapisan pengganti Firebase compat untuk server PPAPI sendiri (VPS).
 *
 * Menyediakan window.firebase dengan subset API compat yang dipakai situs (auth + firestore),
 * tetapi semua permintaan dikirim ke API server PPAPI (/api/auth/*, /api/db/*) pada domain yang
 * sama. Aturan akses tetap site/firestore.rules, dievaluasi di server.
 * Dimuat oleh auth.js bila config.backend === 'vps' (pengganti SDK dari gstatic).
 */
(function (w) {
  'use strict';
  if (w.firebase && w.firebase.__ppapi) return;

  var API = ((w.PPAPI_CONFIG && w.PPAPI_CONFIG.apiBase) || '').replace(/\/+$/, '');

  /* ------------------------------------------------------------------ galat */
  function FirebaseError(code, message) {
    var e = new Error(message || code);
    e.name = 'FirebaseError';
    e.code = code;
    return e;
  }

  /* ------------------------------------------------------------------ jaringan */
  var token = null, tokenExp = 0, refreshing = null;
  function parseExp(t) {
    try { var p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); return (p.exp || 0) * 1000; } catch (e) { return 0; }
  }
  function setToken(t) { token = t || null; tokenExp = t ? parseExp(t) : 0; }
  async function call(path, body, opt) {
    opt = opt || {};
    var headers = { 'Content-Type': 'application/json', 'X-PPAPI': '1' };
    if (!opt.noAuth) {
      var t = await currentToken(false);
      if (t) headers.Authorization = 'Bearer ' + t;
    }
    var res;
    try {
      res = await fetch(API + path, { method: 'POST', headers: headers, body: JSON.stringify(body || {}), credentials: 'same-origin', cache: 'no-store' });
    } catch (e) {
      throw FirebaseError(opt.auth ? 'auth/network-request-failed' : 'unavailable', 'Tidak dapat terhubung ke server.');
    }
    var j = null;
    try { j = await res.json(); } catch (e) { j = null; }
    if (!res.ok) {
      var code = (j && j.error && j.error.code) || (res.status === 403 ? 'permission-denied' : 'unknown');
      throw FirebaseError(code, (j && j.error && j.error.message) || code);
    }
    return j;
  }
  async function currentToken(force) {
    if (!authInst || !authInst.currentUser) return null;
    if (!force && token && tokenExp - Date.now() > 60000) return token;
    if (!refreshing) {
      refreshing = call('/api/auth/session', {}, { noAuth: true, auth: true }).then(function (j) {
        refreshing = null;
        if (j && j.user) { setToken(j.token); authInst._setUser(j.user, true); return token; }
        setToken(null); authInst._setUser(null); return null;
      }, function (e) { refreshing = null; throw e; });
    }
    return refreshing;
  }

  /* ------------------------------------------------------------------ nilai */
  function Timestamp(seconds, nanoseconds) { this.seconds = seconds; this.nanoseconds = nanoseconds || 0; }
  Timestamp.prototype.toMillis = function () { return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6); };
  Timestamp.prototype.toDate = function () { return new Date(this.toMillis()); };
  Timestamp.prototype.isEqual = function (o) { return o instanceof Timestamp && o.seconds === this.seconds && o.nanoseconds === this.nanoseconds; };
  Timestamp.prototype.valueOf = function () { return String(this.seconds).padStart(12, '0') + '.' + String(this.nanoseconds).padStart(9, '0'); };
  Timestamp.prototype.toJSON = function () { return { seconds: this.seconds, nanoseconds: this.nanoseconds }; };
  Timestamp.prototype.toString = function () { return 'Timestamp(seconds=' + this.seconds + ', nanoseconds=' + this.nanoseconds + ')'; };
  Timestamp.fromMillis = function (ms) { var s = Math.floor(ms / 1000); return new Timestamp(s, Math.round((ms - s * 1000) * 1e6)); };
  Timestamp.fromDate = function (d) { return Timestamp.fromMillis(d.getTime()); };
  Timestamp.now = function () { return Timestamp.fromMillis(Date.now()); };

  function Blob(bytes) { this._b = bytes; }
  Blob.fromUint8Array = function (u8) { return new Blob(new Uint8Array(u8)); };
  Blob.fromBase64String = function (s) { var bin = atob(s), u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new Blob(u); };
  Blob.prototype.toUint8Array = function () { return new Uint8Array(this._b); };
  Blob.prototype.toBase64 = function () {
    var s = '', b = this._b, CH = 0x8000;
    for (var i = 0; i < b.length; i += CH) s += String.fromCharCode.apply(null, b.subarray(i, i + CH));
    return btoa(s);
  };
  Blob.prototype.isEqual = function (o) { return o instanceof Blob && o.toBase64() === this.toBase64(); };

  function FieldValue(op, v) { this._op = op; this._v = v; }
  FieldValue.serverTimestamp = function () { return new FieldValue('serverTimestamp'); };
  FieldValue.delete = function () { return new FieldValue('delete'); };
  FieldValue.increment = function (n) { return new FieldValue('increment', n); };
  FieldValue.arrayUnion = function () { return new FieldValue('arrayUnion', Array.prototype.slice.call(arguments)); };
  FieldValue.arrayRemove = function () { return new FieldValue('arrayRemove', Array.prototype.slice.call(arguments)); };
  FieldValue.prototype.isEqual = function (o) { return o instanceof FieldValue && o._op === this._op; };

  function enc(v, top) {
    if (v === null) return null;
    if (v === undefined) return undefined;
    if (typeof v === 'number') { if (!isFinite(v)) throw FirebaseError('invalid-argument', 'Angka tidak sah'); return v; }
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    if (v instanceof Timestamp) return { __t: 'ts', v: v.toMillis() };
    if (v instanceof Date) return { __t: 'ts', v: v.getTime() };
    if (v instanceof Blob) return { __t: 'bytes', v: v.toBase64() };
    if (v instanceof FieldValue) {
      if (v._op === 'increment') return { __t: 'fv', op: 'increment', v: v._v };
      if (v._op === 'arrayUnion' || v._op === 'arrayRemove') return { __t: 'fv', op: v._op, v: v._v.map(function (x) { return enc(x); }) };
      return { __t: 'fv', op: v._op };
    }
    if (v instanceof DocumentReference) throw FirebaseError('invalid-argument', 'Referensi dokumen tidak didukung');
    if (Array.isArray(v)) return v.filter(function (x) { return x !== undefined; }).map(function (x) { return enc(x); });
    if (typeof v === 'object') {
      var o = {};
      Object.keys(v).forEach(function (k) { var e = enc(v[k]); if (e !== undefined) o[k] = e; });
      return o;
    }
    throw FirebaseError('invalid-argument', 'Nilai tidak didukung');
  }
  function dec(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(dec);
    if (v.__t === 'ts') return Timestamp.fromMillis(v.v);
    if (v.__t === 'bytes') return Blob.fromBase64String(v.v);
    var o = {};
    Object.keys(v).forEach(function (k) { o[k] = dec(v[k]); });
    return o;
  }

  /* ------------------------------------------------------------------ firestore */
  var AUTO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  function autoId() {
    var out = '', r = new Uint8Array(20);
    (w.crypto || w.msCrypto).getRandomValues(r);
    for (var i = 0; i < 20; i++) out += AUTO[r[i] % 62];
    return out;
  }
  function cleanPath(p) { return String(p || '').replace(/^\/+|\/+$/g, ''); }

  function DocumentReference(db, path) { this.firestore = db; this.path = path; this.id = path.split('/').pop(); }
  Object.defineProperty(DocumentReference.prototype, 'parent', { get: function () { return new CollectionReference(this.firestore, this.path.split('/').slice(0, -1).join('/')); } });
  DocumentReference.prototype.collection = function (p) { return new CollectionReference(this.firestore, this.path + '/' + cleanPath(p)); };
  DocumentReference.prototype.isEqual = function (o) { return o instanceof DocumentReference && o.path === this.path; };
  DocumentReference.prototype.get = async function () {
    var j = await call('/api/db/get', { path: this.path });
    return new DocumentSnapshot(this, j.exists ? j.data : null, j.version);
  };
  DocumentReference.prototype.set = function (data, opt) { var b = this.firestore.batch(); b.set(this, data, opt); return b.commit(); };
  DocumentReference.prototype.update = function () { var b = this.firestore.batch(); b.update.apply(b, [this].concat(Array.prototype.slice.call(arguments))); return b.commit(); };
  DocumentReference.prototype.delete = function () { var b = this.firestore.batch(); b.delete(this); return b.commit(); };

  function DocumentSnapshot(ref, raw, version) {
    this.ref = ref; this.id = ref.id; this.exists = raw != null; this._raw = raw; this._version = raw != null ? version : null;
    this.metadata = { fromCache: false, hasPendingWrites: false };
  }
  DocumentSnapshot.prototype.data = function () { return this._raw == null ? undefined : dec(this._raw); };
  DocumentSnapshot.prototype.get = function (field) {
    var cur = this.data();
    var parts = String(field).split('.');
    for (var i = 0; i < parts.length; i++) { if (cur == null || typeof cur !== 'object') return undefined; cur = cur[parts[i]]; }
    return cur;
  };

  function Query(db, path, filters, order, lim) {
    this.firestore = db; this._path = path; this._filters = filters || []; this._order = order || []; this._limit = lim == null ? null : lim;
  }
  Query.prototype.where = function (field, op, value) {
    if (typeof field !== 'string') throw FirebaseError('invalid-argument', 'Kueri FieldPath tidak didukung');
    return new Query(this.firestore, this._path, this._filters.concat([{ field: field, op: op, value: enc(value) }]), this._order, this._limit);
  };
  Query.prototype.orderBy = function (field, dir) {
    return new Query(this.firestore, this._path, this._filters, this._order.concat([{ field: String(field), dir: dir === 'desc' ? 'desc' : 'asc' }]), this._limit);
  };
  Query.prototype.limit = function (n) { return new Query(this.firestore, this._path, this._filters, this._order, n); };
  Query.prototype.get = async function () {
    var db = this.firestore;
    var j = await call('/api/db/query', { coll: this._path, filters: this._filters, orderBy: this._order, limit: this._limit });
    var docs = (j.docs || []).map(function (d) { return new QueryDocumentSnapshot(new DocumentReference(db, d.path), d.data, d.version); });
    return new QuerySnapshot(this, docs);
  };
  function QueryDocumentSnapshot(ref, raw, version) { DocumentSnapshot.call(this, ref, raw, version); }
  QueryDocumentSnapshot.prototype = Object.create(DocumentSnapshot.prototype);
  function QuerySnapshot(q, docs) { this.query = q; this.docs = docs; this.size = docs.length; this.empty = docs.length === 0; this.metadata = { fromCache: false }; }
  QuerySnapshot.prototype.forEach = function (cb, thisArg) { this.docs.forEach(cb, thisArg); };
  QuerySnapshot.prototype.docChanges = function () { return this.docs.map(function (d, i) { return { type: 'added', doc: d, oldIndex: -1, newIndex: i }; }); };

  function CollectionReference(db, path) {
    Query.call(this, db, path);
    this.path = path; this.id = path.split('/').pop();
  }
  CollectionReference.prototype = Object.create(Query.prototype);
  Object.defineProperty(CollectionReference.prototype, 'parent', { get: function () {
    var segs = this.path.split('/'); return segs.length < 2 ? null : new DocumentReference(this.firestore, segs.slice(0, -1).join('/'));
  } });
  CollectionReference.prototype.doc = function (id) { return new DocumentReference(this.firestore, this.path + '/' + (id == null ? autoId() : cleanPath(id))); };
  CollectionReference.prototype.add = async function (data) { var ref = this.doc(); await ref.set(data); return ref; };

  function updateData(args) {
    /* update(obj) atau update('kolom', nilai, 'kolom2', nilai2, ...) */
    if (args.length === 1) {
      if (!args[0] || typeof args[0] !== 'object') throw FirebaseError('invalid-argument', 'Data update tidak sah');
      return enc(args[0]);
    }
    var o = {};
    for (var i = 0; i + 1 < args.length; i += 2) { var e = enc(args[i + 1]); if (e !== undefined) o[String(args[i])] = e; }
    return o;
  }
  function WriteBatch(db) { this._db = db; this._w = []; this._done = false; }
  WriteBatch.prototype.set = function (ref, data, opt) {
    this._w.push({ path: ref.path, op: 'set', data: enc(data), merge: !!(opt && (opt.merge || opt.mergeFields)) });
    return this;
  };
  WriteBatch.prototype.update = function (ref) {
    this._w.push({ path: ref.path, op: 'update', data: updateData(Array.prototype.slice.call(arguments, 1)), precondition: { exists: true } });
    return this;
  };
  WriteBatch.prototype.delete = function (ref) { this._w.push({ path: ref.path, op: 'delete' }); return this; };
  WriteBatch.prototype.commit = async function () {
    if (this._done) throw FirebaseError('failed-precondition', 'Batch sudah dikirim');
    this._done = true;
    if (!this._w.length) return;
    await call('/api/db/commit', { writes: this._w });
  };

  function Transaction(db) { this._db = db; this._reads = {}; this._w = []; }
  Transaction.prototype.get = async function (ref) {
    if (!(ref instanceof DocumentReference)) throw FirebaseError('invalid-argument', 'Transaksi hanya membaca dokumen');
    var s = await ref.get();
    if (!Object.prototype.hasOwnProperty.call(this._reads, ref.path)) this._reads[ref.path] = s._version == null ? null : s._version;
    return s;
  };
  Transaction.prototype.set = function (ref, data, opt) { WriteBatch.prototype.set.call(this, ref, data, opt); return this; };
  Transaction.prototype.update = function (ref) { WriteBatch.prototype.update.apply(this, arguments); return this; };
  Transaction.prototype.delete = function (ref) { this._w.push({ path: ref.path, op: 'delete' }); return this; };

  function Firestore(app) { this.app = app; }
  Firestore.prototype.settings = function () { /* tidak berpengaruh: undefined diabaikan, server selalu daring */ };
  Firestore.prototype.collection = function (p) { return new CollectionReference(this, cleanPath(p)); };
  Firestore.prototype.doc = function (p) { return new DocumentReference(this, cleanPath(p)); };
  Firestore.prototype.batch = function () { return new WriteBatch(this); };
  Firestore.prototype.runTransaction = async function (fn) {
    var last;
    for (var attempt = 0; attempt < 5; attempt++) {
      var tx = new Transaction(this);
      var result = await fn(tx);
      var reads = Object.keys(tx._reads).map(function (p) { return { path: p, version: tx._reads[p] }; });
      if (!tx._w.length) return result;
      try { await call('/api/db/commit', { writes: tx._w, reads: reads }); return result; }
      catch (e) {
        last = e;
        if (e.code !== 'aborted') throw e;
        await new Promise(function (r) { setTimeout(r, 80 * Math.pow(2, attempt) + Math.random() * 60); });
      }
    }
    throw last;
  };
  Firestore.prototype.enablePersistence = function () { return Promise.resolve(); };

  /* ------------------------------------------------------------------ auth */
  var PERSIST = { LOCAL: 'local', SESSION: 'session', NONE: 'none' };

  function User(u) { this._apply(u); }
  User.prototype._apply = function (u) {
    this.uid = u.uid; this.email = u.email || null; this.emailVerified = !!u.emailVerified;
    this.displayName = u.displayName || null; this.photoURL = u.photoURL || null; this.phoneNumber = u.phoneNumber || null;
    this.isAnonymous = false;
    this.providerId = 'firebase';
    var provs = (u.providers && u.providers.length ? u.providers : [u.providerId || 'password']);
    var self = this;
    this.providerData = provs.map(function (p) { return { providerId: p, uid: self.uid, email: self.email, displayName: self.displayName, photoURL: self.photoURL, phoneNumber: null }; });
    this.metadata = { creationTime: u.createdAt ? new Date(u.createdAt).toUTCString() : undefined, lastSignInTime: u.lastLoginAt ? new Date(u.lastLoginAt).toUTCString() : undefined };
  };
  User.prototype.getIdToken = function (force) { return currentToken(!!force); };
  User.prototype.getIdTokenResult = async function (force) { var t = await currentToken(!!force); return { token: t, claims: t ? JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) : {} }; };
  User.prototype.reload = async function () { await currentToken(true); };
  User.prototype.updateProfile = async function (p) {
    var j = await call('/api/auth/profile', { displayName: p && p.displayName, photoURL: p && p.photoURL }, { auth: true });
    if (j && j.user) this._apply(j.user);
  };
  User.prototype.sendEmailVerification = async function (settings) {
    await call('/api/auth/send-verification', { continueUrl: settings && settings.url }, { auth: true });
  };
  User.prototype.toJSON = function () { return { uid: this.uid, email: this.email, emailVerified: this.emailVerified, displayName: this.displayName }; };

  function GoogleAuthProvider() { this.providerId = 'google.com'; this._params = {}; }
  GoogleAuthProvider.PROVIDER_ID = 'google.com';
  GoogleAuthProvider.prototype.setCustomParameters = function (p) { this._params = p || {}; return this; };
  GoogleAuthProvider.prototype.addScope = function () { return this; };
  function RecaptchaVerifier() { }
  RecaptchaVerifier.prototype.clear = function () {};
  RecaptchaVerifier.prototype.render = function () { return Promise.resolve(0); };
  RecaptchaVerifier.prototype.verify = function () { return Promise.resolve(''); };

  var authInst = null;
  function Auth(app) {
    this.app = app; this.currentUser = null; this.languageCode = 'id';
    this._listeners = []; this._ready = false; this._persist = PERSIST.LOCAL;
    var self = this;
    this._init = call('/api/auth/session', {}, { noAuth: true, auth: true }).then(function (j) {
      if (j && j.user) { setToken(j.token); self.currentUser = new User(j.user); }
    }, function (e) { console.warn('[PPAPI] Sesi tidak dapat dipulihkan:', e && e.code); }).then(function () {
      self._ready = true;
      self._emit();
    });
  }
  Auth.prototype._emit = function () {
    var u = this.currentUser;
    this._listeners.slice().forEach(function (cb) { try { cb(u); } catch (e) { setTimeout(function () { throw e; }); } });
  };
  Auth.prototype._setUser = function (u, quiet) {
    var before = this.currentUser ? this.currentUser.uid : null;
    if (u) { if (this.currentUser && this.currentUser.uid === u.uid) this.currentUser._apply(u); else this.currentUser = new User(u); }
    else this.currentUser = null;
    var after = this.currentUser ? this.currentUser.uid : null;
    if (!quiet || before !== after) this._emit();
  };
  Auth.prototype.onAuthStateChanged = function (cb) {
    var self = this;
    this._listeners.push(cb);
    if (this._ready) setTimeout(function () { if (self._listeners.indexOf(cb) !== -1) cb(self.currentUser); }, 0);
    return function () { var i = self._listeners.indexOf(cb); if (i !== -1) self._listeners.splice(i, 1); };
  };
  Auth.prototype.onIdTokenChanged = Auth.prototype.onAuthStateChanged;
  Auth.prototype.setPersistence = function (p) { this._persist = p || PERSIST.LOCAL; return Promise.resolve(); };
  Auth.prototype._signedIn = function (j) {
    setToken(j.token);
    this._setUser(j.user);
    return { user: this.currentUser, credential: null, additionalUserInfo: null, operationType: 'signIn' };
  };
  Auth.prototype.createUserWithEmailAndPassword = async function (email, password) {
    var j = await call('/api/auth/signup', { email: email, password: password, remember: this._persist === PERSIST.LOCAL }, { noAuth: true, auth: true });
    return this._signedIn(j);
  };
  Auth.prototype.signInWithEmailAndPassword = async function (email, password) {
    var j = await call('/api/auth/signin', { email: email, password: password, remember: this._persist === PERSIST.LOCAL }, { noAuth: true, auth: true });
    return this._signedIn(j);
  };
  Auth.prototype.sendPasswordResetEmail = async function (email, settings) {
    await call('/api/auth/send-reset', { email: email, continueUrl: settings && settings.url }, { noAuth: true, auth: true });
  };
  Auth.prototype.signOut = async function () {
    await call('/api/auth/signout', {}, { noAuth: true, auth: true });
    setToken(null);
    this._setUser(null);
  };
  /* Google: jendela pop-up ke /api/auth/google/start (OAuth di server); hasil dikirim lewat postMessage */
  Auth.prototype.signInWithPopup = function (provider) {
    var self = this;
    if (!(provider instanceof GoogleAuthProvider)) return Promise.reject(FirebaseError('auth/operation-not-allowed'));
    var url = API + '/api/auth/google/start?remember=' + (this._persist === PERSIST.LOCAL ? '1' : '0');
    var wW = 500, wH = 640;
    var left = Math.max(0, (w.screenX || 0) + ((w.outerWidth || wW) - wW) / 2), top = Math.max(0, (w.screenY || 0) + ((w.outerHeight || wH) - wH) / 2);
    var pop = w.open(url, 'ppapi_google', 'width=' + wW + ',height=' + wH + ',left=' + left + ',top=' + top);
    if (!pop) return Promise.reject(FirebaseError('auth/popup-blocked'));
    return new Promise(function (resolve, reject) {
      var done = false;
      function finish(err, val) {
        if (done) return; done = true;
        w.removeEventListener('message', onMsg); clearInterval(timer);
        if (err) reject(err); else resolve(val);
      }
      function onMsg(ev) {
        if (ev.origin !== w.location.origin || !ev.data || ev.data.type !== 'ppapi-google') return;
        if (!ev.data.ok) return finish(FirebaseError(ev.data.code || 'auth/internal-error'));
        call('/api/auth/session', {}, { noAuth: true, auth: true }).then(function (j) {
          if (!j || !j.user) return finish(FirebaseError('auth/internal-error'));
          finish(null, self._signedIn(j));
        }, function (e) { finish(e); });
      }
      w.addEventListener('message', onMsg);
      var timer = setInterval(function () {
        if (pop.closed) setTimeout(function () { finish(FirebaseError('auth/popup-closed-by-user')); }, 600);
      }, 500);
    });
  };
  Auth.prototype.signInWithRedirect = function () { return Promise.reject(FirebaseError('auth/operation-not-supported-in-this-environment')); };
  Auth.prototype.getRedirectResult = function () { return Promise.resolve({ user: null }); };
  Auth.prototype.signInWithPhoneNumber = function () { return Promise.reject(FirebaseError('auth/operation-not-allowed')); };
  Auth.prototype.useDeviceLanguage = function () {};

  /* ------------------------------------------------------------------ aplikasi */
  var apps = [];
  function App(cfg) { this.options = cfg || {}; this.name = '[DEFAULT]'; this._auth = null; this._db = null; }
  var firebase = {
    __ppapi: true,
    SDK_VERSION: 'ppapi-1',
    apps: apps,
    initializeApp: function (cfg) { var a = new App(cfg); apps.push(a); return a; },
    app: function () { if (!apps.length) throw FirebaseError('app/no-app'); return apps[0]; },
    auth: function () {
      var a = firebase.app();
      if (!a._auth) { a._auth = new Auth(a); authInst = a._auth; }
      return a._auth;
    },
    firestore: function () { var a = firebase.app(); if (!a._db) a._db = new Firestore(a); return a._db; }
  };
  firebase.auth.Auth = { Persistence: PERSIST };
  firebase.auth.GoogleAuthProvider = GoogleAuthProvider;
  firebase.auth.RecaptchaVerifier = RecaptchaVerifier;
  firebase.firestore.Timestamp = Timestamp;
  firebase.firestore.Blob = Blob;
  firebase.firestore.FieldValue = FieldValue;
  firebase.firestore.FieldPath = { documentId: function () { throw FirebaseError('unimplemented', 'FieldPath.documentId tidak didukung'); } };
  w.firebase = firebase;
})(window);
