'use strict';
/*
 * Penafsir aturan keamanan (subset bahasa Firestore Security Rules v2) untuk server PPAPI.
 *
 * Tujuan: berkas site/firestore.rules yang sudah teruji tetap menjadi satu-satunya sumber
 * aturan akses, baik di Firebase maupun di server sendiri. Yang didukung adalah konstruksi
 * yang dipakai berkas itu: match bertingkat (termasuk {x=**}), function + let, allow
 * get/list/read/create/update/delete/write, get/exists/getAfter/existsAfter, path literal
 * dengan $(...), map/list/set/string/timestamp/duration/bytes beserta metodenya, serta
 * semantik galat Firestore (galat di salah satu sisi && / || dapat diabaikan bila sisi lain
 * sudah menentukan hasil; galat lain = ditolak).
 *
 * Konstruksi di luar subset menimbulkan galat saat parse (gagal tertutup), bukan diabaikan.
 */

/* ------------------------------------------------------------------ nilai */
class Ts { constructor(ms) { this.ms = ms; } }
class Dur { constructor(ms) { this.ms = ms; } }
class Bytes { constructor(buf) { this.buf = buf; } }
class PathV { constructor(s) { this.s = s; } }
class SetV { constructor(arr) { this.arr = arr; } }
class MapDiff { constructor(a, b) { this.a = a; this.b = b; } }
class RuleError extends Error {}
class ParseError extends Error {}

function fail(msg) { throw new RuleError(msg); }
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function isMap(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) &&
    !(v instanceof Ts) && !(v instanceof Dur) && !(v instanceof Bytes) && !(v instanceof PathV) &&
    !(v instanceof SetV) && !(v instanceof MapDiff) && !(v instanceof Resource) && !(v instanceof Builtin);
}
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }

/* dokumen hasil get(): {data, id, __name__} */
class Resource {
  constructor(path, data) { this.path = path; this.data = data; this.id = path.split('/').pop(); this.__name__ = new PathV('/databases/(default)/documents/' + path); }
}
/* objek bawaan seperti duration, timestamp, math */
class Builtin { constructor(name) { this.name = name; } }

function eq(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (a instanceof Ts && b instanceof Ts) return a.ms === b.ms;
  if (a instanceof Dur && b instanceof Dur) return a.ms === b.ms;
  if (a instanceof Bytes && b instanceof Bytes) return a.buf.equals(b.buf);
  if (a instanceof PathV && b instanceof PathV) return a.s === b.s;
  if (a instanceof SetV && b instanceof SetV) return a.arr.length === b.arr.length && a.arr.every((x) => b.arr.some((y) => eq(x, y)));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => eq(x, b[i]));
  if (isMap(a) && isMap(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => has(b, k) && eq(a[k], b[k]));
  }
  return false;
}
function cmp(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof Ts && b instanceof Ts) return a.ms - b.ms;
  if (a instanceof Dur && b instanceof Dur) return a.ms - b.ms;
  fail('perbandingan tipe tidak sah');
}
function contains(arr, v) { return arr.some((x) => eq(x, v)); }
function asArr(v) {
  if (Array.isArray(v)) return v;
  if (v instanceof SetV) return v.arr;
  fail('bukan list/set');
}
function typeOk(v, t) {
  switch (t) {
    case 'string': return typeof v === 'string';
    case 'int': return isInt(v);
    case 'float': return typeof v === 'number' && !Number.isInteger(v);
    case 'number': return typeof v === 'number';
    case 'bool': return typeof v === 'boolean';
    case 'map': return isMap(v);
    case 'list': return Array.isArray(v);
    case 'set': return v instanceof SetV;
    case 'timestamp': return v instanceof Ts;
    case 'duration': return v instanceof Dur;
    case 'bytes': return v instanceof Bytes;
    case 'path': return v instanceof PathV;
    case 'null': return v === null;
    default: throw new ParseError('tipe tidak dikenal: ' + t);
  }
}
function fullMatch(s, re) {
  let rx;
  try { rx = new RegExp('^(?:' + re + ')$', 'u'); } catch (e) { fail('regex tidak sah'); }
  return rx.test(s);
}
const DUR_UNIT = { w: 604800000, d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1, ns: 1e-6 };

/* ------------------------------------------------------------------ pemindai */
const PUNCT = ['&&', '||', '==', '!=', '<=', '>=', '(', ')', '[', ']', '{', '}', ',', ';', ':', '.', '!', '<', '>', '+', '-', '*', '/', '%', '=', '?'];

class Scanner {
  constructor(src) { this.src = src; this.i = 0; this.peeked = null; }
  skip() {
    const s = this.src;
    for (;;) {
      while (this.i < s.length && /\s/.test(s[this.i])) this.i++;
      if (s.startsWith('//', this.i)) { while (this.i < s.length && s[this.i] !== '\n') this.i++; continue; }
      if (s.startsWith('/*', this.i)) { const j = s.indexOf('*/', this.i + 2); this.i = j < 0 ? s.length : j + 2; continue; }
      break;
    }
  }
  lex() {
    this.skip();
    const s = this.src, start = this.i;
    if (this.i >= s.length) return { t: 'eof', pos: start };
    const c = s[this.i];
    if (/[A-Za-z_]/.test(c)) {
      let j = this.i; while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
      const v = s.slice(this.i, j); this.i = j; return { t: 'id', v, pos: start };
    }
    if (/[0-9]/.test(c)) {
      let j = this.i; while (j < s.length && /[0-9]/.test(s[j])) j++;
      let float = false;
      if (s[j] === '.' && /[0-9]/.test(s[j + 1] || '')) { float = true; j++; while (j < s.length && /[0-9]/.test(s[j])) j++; }
      const v = Number(s.slice(this.i, j)); this.i = j; return { t: 'num', v, float, pos: start };
    }
    if (c === "'" || c === '"') {
      let j = this.i + 1, out = '';
      while (j < s.length && s[j] !== c) {
        if (s[j] === '\\') {
          const n = s[j + 1];
          out += n === 'n' ? '\n' : n === 't' ? '\t' : n; j += 2; continue;
        }
        out += s[j]; j++;
      }
      if (j >= s.length) throw new ParseError('string tidak ditutup di posisi ' + start);
      this.i = j + 1; return { t: 'str', v: out, pos: start };
    }
    for (const p of PUNCT) if (s.startsWith(p, this.i)) { this.i += p.length; return { t: 'p', v: p, pos: start }; }
    throw new ParseError('karakter tidak dikenal "' + c + '" di posisi ' + start);
  }
  peek() { if (!this.peeked) this.peeked = this.lex(); return this.peeked; }
  next() { const t = this.peek(); this.peeked = null; return t; }
  /* path mentah setelah kata "match": dibaca sampai spasi */
  rawPath() {
    if (this.peeked) throw new ParseError('rawPath setelah peek');
    this.skip();
    let j = this.i; while (j < this.src.length && !/\s/.test(this.src[j])) j++;
    const v = this.src.slice(this.i, j); this.i = j; return v;
  }
}

/* ------------------------------------------------------------------ parser */
class Parser {
  constructor(src) { this.sc = new Scanner(src); }
  err(msg, tok) { throw new ParseError(msg + ' (posisi ' + (tok ? tok.pos : this.sc.i) + ')'); }
  is(v) { const t = this.sc.peek(); return (t.t === 'p' || t.t === 'id') && t.v === v; }
  accept(v) { if (this.is(v)) { this.sc.next(); return true; } return false; }
  expect(v) { const t = this.sc.next(); if ((t.t !== 'p' && t.t !== 'id') || t.v !== v) this.err('diharapkan "' + v + '"', t); return t; }
  ident() { const t = this.sc.next(); if (t.t !== 'id') this.err('diharapkan nama', t); return t.v; }

  parseFile() {
    if (this.accept('rules_version')) { this.expect('='); this.sc.next(); this.accept(';'); }
    this.expect('service'); this.ident(); while (this.accept('.')) this.ident();
    this.expect('{');
    const root = { pattern: [], functions: {}, allows: [], children: [], parent: null };
    while (!this.accept('}')) {
      const t = this.sc.peek();
      if (t.t === 'id' && t.v === 'match') { this.sc.next(); root.children.push(this.parseMatch(root)); }
      else if (t.t === 'id' && t.v === 'function') { this.sc.next(); const f = this.parseFunction(); root.functions[f.name] = f; }
      else this.err('isi service tidak dikenal', t);
    }
    return root;
  }
  parsePattern(raw) {
    if (raw[0] !== '/') throw new ParseError('pola match harus diawali /: ' + raw);
    return raw.slice(1).split('/').map((seg) => {
      let m = /^\{([A-Za-z_][A-Za-z0-9_]*)=\*\*\}$/.exec(seg);
      if (m) return { kind: 'rest', name: m[1] };
      m = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(seg);
      if (m) return { kind: 'var', name: m[1] };
      if (!/^[A-Za-z0-9_\-.()]+$/.test(seg)) throw new ParseError('segmen match tidak sah: ' + seg);
      return { kind: 'lit', v: seg };
    });
  }
  parseMatch(parent) {
    const raw = this.sc.rawPath();
    const block = { pattern: this.parsePattern(raw), raw, functions: {}, allows: [], children: [], parent };
    this.expect('{');
    while (!this.accept('}')) {
      const t = this.sc.next();
      if (t.t === 'id' && t.v === 'match') block.children.push(this.parseMatch(block));
      else if (t.t === 'id' && t.v === 'function') { const f = this.parseFunction(); f.block = block; block.functions[f.name] = f; }
      else if (t.t === 'id' && t.v === 'allow') block.allows.push(this.parseAllow());
      else this.err('isi match tidak dikenal', t);
    }
    return block;
  }
  parseAllow() {
    const methods = [];
    do {
      const m = this.ident();
      if (!['get', 'list', 'read', 'create', 'update', 'delete', 'write'].includes(m)) this.err('metode allow tidak dikenal: ' + m);
      methods.push(m);
    } while (this.accept(','));
    let cond = { k: 'lit', v: true };
    if (this.accept(':')) { this.expect('if'); cond = this.parseExpr(); }
    this.expect(';');
    const set = new Set();
    for (const m of methods) {
      if (m === 'read') { set.add('get'); set.add('list'); }
      else if (m === 'write') { set.add('create'); set.add('update'); set.add('delete'); }
      else set.add(m);
    }
    return { methods: set, cond };
  }
  parseFunction() {
    const name = this.ident();
    this.expect('(');
    const params = [];
    if (!this.accept(')')) { do params.push(this.ident()); while (this.accept(',')); this.expect(')'); }
    this.expect('{');
    const lets = [];
    let body = null;
    while (!this.accept('}')) {
      if (this.accept('let')) { const n = this.ident(); this.expect('='); lets.push({ name: n, expr: this.parseExpr() }); this.expect(';'); }
      else if (this.accept('return')) { body = this.parseExpr(); this.accept(';'); }
      else this.err('isi fungsi tidak dikenal');
    }
    if (!body) this.err('fungsi ' + name + ' tanpa return');
    return { name, params, lets, body };
  }

  parseExpr() { return this.parseTernary(); }
  parseTernary() {
    const c = this.parseOr();
    if (this.accept('?')) { const a = this.parseTernary(); this.expect(':'); const b = this.parseTernary(); return { k: 'tern', c, a, b }; }
    return c;
  }
  parseOr() { let l = this.parseAnd(); while (this.accept('||')) l = { k: 'or', l, r: this.parseAnd() }; return l; }
  parseAnd() { let l = this.parseEq(); while (this.accept('&&')) l = { k: 'and', l, r: this.parseEq() }; return l; }
  parseEq() {
    let l = this.parseRel();
    for (;;) {
      if (this.accept('==')) l = { k: 'bin', op: '==', l, r: this.parseRel() };
      else if (this.accept('!=')) l = { k: 'bin', op: '!=', l, r: this.parseRel() };
      else return l;
    }
  }
  parseRel() {
    let l = this.parseAdd();
    for (;;) {
      const t = this.sc.peek();
      if (t.t === 'p' && ['<', '<=', '>', '>='].includes(t.v)) { this.sc.next(); l = { k: 'bin', op: t.v, l, r: this.parseAdd() }; }
      else if (t.t === 'id' && t.v === 'in') { this.sc.next(); l = { k: 'in', l, r: this.parseAdd() }; }
      else if (t.t === 'id' && t.v === 'is') { this.sc.next(); const ty = this.ident(); typeOk(null, ty); l = { k: 'is', l, ty }; }
      else return l;
    }
  }
  parseAdd() {
    let l = this.parseMul();
    for (;;) {
      if (this.accept('+')) l = { k: 'bin', op: '+', l, r: this.parseMul() };
      else if (this.accept('-')) l = { k: 'bin', op: '-', l, r: this.parseMul() };
      else return l;
    }
  }
  parseMul() {
    let l = this.parseUnary();
    for (;;) {
      if (this.accept('*')) l = { k: 'bin', op: '*', l, r: this.parseUnary() };
      else if (this.accept('/')) l = { k: 'bin', op: '/', l, r: this.parseUnary() };
      else if (this.accept('%')) l = { k: 'bin', op: '%', l, r: this.parseUnary() };
      else return l;
    }
  }
  parseUnary() {
    if (this.accept('!')) return { k: 'not', e: this.parseUnary() };
    if (this.accept('-')) return { k: 'neg', e: this.parseUnary() };
    return this.parsePostfix(this.parsePrimary());
  }
  parsePostfix(e) {
    for (;;) {
      if (this.accept('.')) {
        const name = this.ident();
        if (this.accept('(')) e = { k: 'mcall', obj: e, name, args: this.parseArgs() };
        else e = { k: 'field', obj: e, name };
      } else if (this.accept('[')) {
        const idx = this.parseExpr(); this.expect(']'); e = { k: 'index', obj: e, idx };
      } else return e;
    }
  }
  parseArgs() {
    const args = [];
    if (this.accept(')')) return args;
    do args.push(this.parseExpr()); while (this.accept(','));
    this.expect(')');
    return args;
  }
  parsePrimary() {
    const t = this.sc.peek();
    if (t.t === 'p' && t.v === '/') { return this.parsePathLiteral(); }
    this.sc.next();
    if (t.t === 'num') return { k: 'lit', v: t.v, float: t.float };
    if (t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'p' && t.v === '(') { const e = this.parseExpr(); this.expect(')'); return e; }
    if (t.t === 'p' && t.v === '[') {
      const items = [];
      if (!this.accept(']')) { do items.push(this.parseExpr()); while (this.accept(',')); this.expect(']'); }
      return { k: 'list', items };
    }
    if (t.t === 'p' && t.v === '{') {
      const entries = [];
      if (!this.accept('}')) {
        do { const kt = this.sc.next(); if (kt.t !== 'str') this.err('kunci map harus string', kt); this.expect(':'); entries.push([kt.v, this.parseExpr()]); } while (this.accept(','));
        this.expect('}');
      }
      return { k: 'map', entries };
    }
    if (t.t === 'id') {
      if (t.v === 'true') return { k: 'lit', v: true };
      if (t.v === 'false') return { k: 'lit', v: false };
      if (t.v === 'null') return { k: 'lit', v: null };
      if (this.accept('(')) return { k: 'call', name: t.v, args: this.parseArgs() };
      return { k: 'var', name: t.v };
    }
    this.err('ekspresi tidak dikenal', t);
  }
  /* /databases/$(database)/documents/admins/$(request.auth.uid) */
  parsePathLiteral() {
    const sc = this.sc;
    sc.next(); /* '/' pertama sudah dipeek; posisi kini setelah '/' */
    const parts = [];
    const s = sc.src;
    for (;;) {
      if (s.startsWith('$(', sc.i)) {
        sc.i += 2;
        const e = this.parseExpr();
        this.expect(')');
        parts.push({ expr: e });
      } else {
        let j = sc.i; while (j < s.length && /[A-Za-z0-9_\-]/.test(s[j])) j++;
        if (j === sc.i) this.err('segmen path kosong');
        parts.push({ lit: s.slice(sc.i, j) }); sc.i = j;
      }
      if (s[sc.i] === '/' && s[sc.i + 1] !== '/' && s[sc.i + 1] !== '*') { sc.i++; continue; }
      break;
    }
    return { k: 'path', parts };
  }
}

/* ------------------------------------------------------------------ evaluator */
const MAX_DEPTH = 64;

class Evaluator {
  /* env: {request, resource, database, docGet(path) -> data|null, docGetAfter(path) -> data|null} */
  constructor(env) { this.env = env; this.cache = new Map(); this.calls = 0; }

  lookupFn(block, name) {
    for (let b = block; b; b = b.parent) if (has(b.functions, name)) return b.functions[name];
    return null;
  }

  ev(e, sc) {
    switch (e.k) {
      case 'lit': return e.v;
      case 'list': return e.items.map((x) => this.ev(x, sc));
      case 'map': { const o = {}; for (const [k, v] of e.entries) o[k] = this.ev(v, sc); return o; }
      case 'var': return this.lookupVar(e.name, sc);
      case 'path': {
        let out = '';
        for (const p of e.parts) {
          if (has(p, 'lit')) out += '/' + p.lit;
          else {
            const v = this.ev(p.expr, sc);
            if (typeof v === 'string') out += '/' + v;
            else if (isInt(v)) out += '/' + String(v);
            else if (v instanceof PathV) out += v.s;
            else fail('interpolasi path tidak sah');
          }
        }
        return new PathV(out);
      }
      case 'and': {
        let l;
        try { l = this.bool(this.ev(e.l, sc)); } catch (err) {
          if (!(err instanceof RuleError)) throw err;
          const r = this.bool(this.ev(e.r, sc));
          if (r === false) return false;
          throw err;
        }
        if (!l) return false;
        return this.bool(this.ev(e.r, sc));
      }
      case 'or': {
        let l;
        try { l = this.bool(this.ev(e.l, sc)); } catch (err) {
          if (!(err instanceof RuleError)) throw err;
          const r = this.bool(this.ev(e.r, sc));
          if (r === true) return true;
          throw err;
        }
        if (l) return true;
        return this.bool(this.ev(e.r, sc));
      }
      case 'not': return !this.bool(this.ev(e.e, sc));
      case 'neg': { const v = this.ev(e.e, sc); if (typeof v !== 'number') fail('negasi bukan angka'); return -v; }
      case 'tern': return this.bool(this.ev(e.c, sc)) ? this.ev(e.a, sc) : this.ev(e.b, sc);
      case 'is': return typeOk(this.ev(e.l, sc), e.ty);
      case 'in': {
        const l = this.ev(e.l, sc), r = this.ev(e.r, sc);
        if (isMap(r)) { if (typeof l !== 'string') fail('kunci map harus string'); return has(r, l); }
        if (Array.isArray(r)) return contains(r, l);
        if (r instanceof SetV) return contains(r.arr, l);
        fail('operand kanan "in" tidak sah');
      }
      case 'bin': return this.binop(e.op, this.ev(e.l, sc), this.ev(e.r, sc));
      case 'field': return this.field(this.ev(e.obj, sc), e.name);
      case 'index': {
        const o = this.ev(e.obj, sc), i = this.ev(e.idx, sc);
        if (Array.isArray(o)) {
          if (!isInt(i)) fail('indeks list harus int');
          const j = i < 0 ? o.length + i : i;
          if (j < 0 || j >= o.length) fail('indeks di luar batas');
          return o[j];
        }
        if (isMap(o)) { if (typeof i !== 'string' || !has(o, i)) fail('kunci tidak ada'); return o[i]; }
        if (o instanceof Resource || (o && typeof o === 'object')) return this.field(o, i);
        fail('indeks pada tipe tidak sah');
      }
      case 'call': return this.call(e, sc);
      case 'mcall': return this.method(this.ev(e.obj, sc), e.name, e.args.map((a) => this.ev(a, sc)));
      default: throw new Error('node tidak dikenal ' + e.k);
    }
  }
  bool(v) { if (typeof v !== 'boolean') fail('bukan boolean'); return v; }

  lookupVar(name, sc) {
    for (let s = sc; s; s = s.up) if (has(s.vars, name)) return s.vars[name];
    if (name === 'request') return this.env.request;
    if (name === 'resource') return this.env.resource;
    if (name === 'duration' || name === 'timestamp' || name === 'math') return new Builtin(name);
    fail('variabel tidak dikenal: ' + name);
  }
  field(o, name) {
    if (o === null || o === undefined) fail('akses kolom pada null');
    if (o instanceof Resource) {
      if (name === 'data') return o.data;
      if (name === 'id') return o.id;
      if (name === '__name__') return o.__name__;
      fail('kolom resource tidak dikenal');
    }
    if (isMap(o)) { if (!has(o, name)) fail('kolom tidak ada: ' + name); return o[name]; }
    fail('akses kolom pada tipe tidak sah: ' + name);
  }
  binop(op, a, b) {
    switch (op) {
      case '==': return eq(a, b);
      case '!=': return !eq(a, b);
      case '<': return cmp(a, b) < 0;
      case '<=': return cmp(a, b) <= 0;
      case '>': return cmp(a, b) > 0;
      case '>=': return cmp(a, b) >= 0;
      case '+':
        if (typeof a === 'number' && typeof b === 'number') return a + b;
        if (typeof a === 'string' && typeof b === 'string') return a + b;
        if (Array.isArray(a) && Array.isArray(b)) return a.concat(b);
        if (a instanceof Ts && b instanceof Dur) return new Ts(a.ms + b.ms);
        if (a instanceof Dur && b instanceof Ts) return new Ts(a.ms + b.ms);
        if (a instanceof Dur && b instanceof Dur) return new Dur(a.ms + b.ms);
        fail('operand + tidak sah');
      // eslint-disable-next-line no-fallthrough
      case '-':
        if (typeof a === 'number' && typeof b === 'number') return a - b;
        if (a instanceof Ts && b instanceof Dur) return new Ts(a.ms - b.ms);
        if (a instanceof Ts && b instanceof Ts) return new Dur(a.ms - b.ms);
        if (a instanceof Dur && b instanceof Dur) return new Dur(a.ms - b.ms);
        fail('operand - tidak sah');
      // eslint-disable-next-line no-fallthrough
      case '*': if (typeof a === 'number' && typeof b === 'number') return a * b; fail('operand * tidak sah');
      // eslint-disable-next-line no-fallthrough
      case '/':
        if (typeof a === 'number' && typeof b === 'number') {
          if (b === 0) fail('pembagian dengan nol');
          return isInt(a) && isInt(b) ? Math.trunc(a / b) : a / b;
        }
        fail('operand / tidak sah');
      // eslint-disable-next-line no-fallthrough
      case '%': if (isInt(a) && isInt(b) && b !== 0) return a % b; fail('operand % tidak sah');
      // eslint-disable-next-line no-fallthrough
      default: throw new Error('operator ' + op);
    }
  }

  docPath(p) {
    if (!(p instanceof PathV)) fail('argumen bukan path');
    const m = /^\/databases\/[^/]+\/documents\/(.+)$/.exec(p.s);
    if (!m) fail('path dokumen tidak sah');
    const segs = m[1].split('/');
    if (segs.length % 2 !== 0 || segs.some((x) => x === '')) fail('path dokumen tidak sah');
    return m[1];
  }
  fetch(after, p) {
    const path = this.docPath(p);
    const key = (after ? 'A:' : 'B:') + path;
    if (this.cache.has(key)) return this.cache.get(key);
    if (++this.calls > 40) fail('terlalu banyak get()');
    const data = after ? this.env.docGetAfter(path) : this.env.docGet(path);
    const r = data == null ? null : new Resource(path, data);
    this.cache.set(key, r);
    return r;
  }
  call(e, sc) {
    const args = () => e.args.map((a) => this.ev(a, sc));
    switch (e.name) {
      case 'get': { const r = this.fetch(false, args()[0]); return r; }
      case 'exists': return this.fetch(false, args()[0]) !== null;
      case 'getAfter': return this.fetch(true, args()[0]);
      case 'existsAfter': return this.fetch(true, args()[0]) !== null;
      case 'int': {
        const [v] = args();
        if (isInt(v)) return v;
        if (typeof v === 'number') return Math.trunc(v);
        if (typeof v === 'string' && /^[+-]?[0-9]+$/.test(v)) return parseInt(v, 10);
        fail('int() tidak sah');
      }
      // eslint-disable-next-line no-fallthrough
      case 'float': { const [v] = args(); const n = Number(v); if (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !isNaN(n))) return n; fail('float() tidak sah'); }
      // eslint-disable-next-line no-fallthrough
      case 'string': {
        const [v] = args();
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        if (v === null) return 'null';
        fail('string() tidak sah');
      }
      // eslint-disable-next-line no-fallthrough
      case 'path': { const [v] = args(); if (typeof v !== 'string') fail('path() tidak sah'); return new PathV(v); }
    }
    const fn = this.lookupFn(sc.block, e.name);
    if (!fn) throw new ParseError('fungsi tidak dikenal: ' + e.name);
    if (fn.params.length !== e.args.length) fail('jumlah argumen ' + e.name + ' salah');
    if ((sc.depth || 0) >= MAX_DEPTH) fail('rekursi terlalu dalam');
    const vals = args();
    const vars = {};
    fn.params.forEach((p, i) => { vars[p] = vals[i]; });
    /* fungsi melihat variabel path dari blok tempat ia dideklarasikan (diwakili oleh lingkup dasar) */
    const fsc = { vars, up: sc.base, base: sc.base, block: fn.block || sc.rootBlock, rootBlock: sc.rootBlock, depth: (sc.depth || 0) + 1 };
    for (const l of fn.lets) fsc.vars[l.name] = this.ev(l.expr, fsc);
    return this.ev(fn.body, fsc);
  }
  method(o, name, a) {
    if (o instanceof Builtin) {
      if (o.name === 'duration' && name === 'value') {
        const [n, u] = a;
        if (typeof n !== 'number' || !has(DUR_UNIT, u)) fail('duration.value tidak sah');
        return new Dur(n * DUR_UNIT[u]);
      }
      if (o.name === 'timestamp' && name === 'date') {
        const [y, m, d] = a;
        if (!isInt(y) || !isInt(m) || !isInt(d)) fail('timestamp.date tidak sah');
        if (m < 1 || m > 12 || d < 1 || d > 31) fail('tanggal tidak sah');
        const ms = Date.UTC(y, m - 1, d);
        const chk = new Date(ms);
        if (chk.getUTCMonth() !== m - 1 || chk.getUTCDate() !== d) fail('tanggal tidak sah');
        return new Ts(ms);
      }
      if (o.name === 'timestamp' && name === 'value') { const [ms] = a; if (!isInt(ms)) fail('timestamp.value'); return new Ts(ms); }
      if (o.name === 'math') {
        const [x] = a;
        if (typeof x !== 'number') fail('math tidak sah');
        if (name === 'abs') return Math.abs(x);
        if (name === 'floor') return Math.floor(x);
        if (name === 'ceil') return Math.ceil(x);
        if (name === 'round') return Math.round(x);
      }
      fail('fungsi bawaan tidak dikenal: ' + o.name + '.' + name);
    }
    if (typeof o === 'string') {
      switch (name) {
        case 'size': return [...o].length;
        case 'matches': if (typeof a[0] !== 'string') fail('matches'); return fullMatch(o, a[0]);
        case 'lower': return o.toLowerCase();
        case 'upper': return o.toUpperCase();
        case 'trim': return o.trim();
        case 'split': if (typeof a[0] !== 'string') fail('split'); return o.split(new RegExp(a[0], 'u'));
        case 'replace': return o.replace(new RegExp(a[0], 'gu'), a[1]);
      }
      fail('metode string tidak dikenal: ' + name);
    }
    if (o instanceof Bytes) { if (name === 'size') return o.buf.length; fail('metode bytes tidak dikenal'); }
    if (o instanceof Ts) {
      switch (name) {
        case 'toMillis': return Math.floor(o.ms);
        case 'seconds': return Math.floor(o.ms / 1000);
        case 'nanos': return Math.round((o.ms - Math.floor(o.ms / 1000) * 1000) * 1e6);
        case 'year': return new Date(o.ms).getUTCFullYear();
        case 'month': return new Date(o.ms).getUTCMonth() + 1;
        case 'day': return new Date(o.ms).getUTCDate();
        case 'date': { const d = new Date(o.ms); return new Ts(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); }
      }
      fail('metode timestamp tidak dikenal: ' + name);
    }
    if (o instanceof Dur) {
      if (name === 'seconds') return Math.floor(o.ms / 1000);
      if (name === 'nanos') return Math.round((o.ms % 1000) * 1e6);
      fail('metode duration tidak dikenal');
    }
    if (o instanceof MapDiff) {
      const A = o.a, B = o.b;
      const added = Object.keys(A).filter((k) => !has(B, k));
      const removed = Object.keys(B).filter((k) => !has(A, k));
      const changed = Object.keys(A).filter((k) => has(B, k) && !eq(A[k], B[k]));
      const unchanged = Object.keys(A).filter((k) => has(B, k) && eq(A[k], B[k]));
      switch (name) {
        case 'addedKeys': return new SetV(added);
        case 'removedKeys': return new SetV(removed);
        case 'changedKeys': return new SetV(changed);
        case 'unchangedKeys': return new SetV(unchanged);
        case 'affectedKeys': return new SetV(added.concat(removed, changed));
      }
      fail('metode diff tidak dikenal');
    }
    if (isMap(o)) {
      switch (name) {
        case 'keys': return Object.keys(o);
        case 'values': return Object.values(o);
        case 'size': return Object.keys(o).length;
        case 'get': {
          const [k, def] = a;
          if (a.length !== 2) fail('get(kunci, bawaan)');
          if (typeof k === 'string') return has(o, k) ? o[k] : def;
          if (Array.isArray(k)) {
            let cur = o;
            for (const part of k) { if (!isMap(cur) || typeof part !== 'string' || !has(cur, part)) return def; cur = cur[part]; }
            return cur;
          }
          fail('kunci get() tidak sah');
        }
        // eslint-disable-next-line no-fallthrough
        case 'diff': if (!isMap(a[0])) fail('diff() memerlukan map'); return new MapDiff(o, a[0]);
      }
      fail('metode map tidak dikenal: ' + name);
    }
    if (Array.isArray(o) || o instanceof SetV) {
      const arr = asArr(o);
      switch (name) {
        case 'size': return arr.length;
        case 'hasOnly': return arr.every((x) => contains(asArr(a[0]), x));
        case 'hasAny': return asArr(a[0]).some((x) => contains(arr, x));
        case 'hasAll': return asArr(a[0]).every((x) => contains(arr, x));
        case 'toSet': { const out = []; for (const x of arr) if (!contains(out, x)) out.push(x); return new SetV(out); }
        case 'join': if (!arr.every((x) => typeof x === 'string')) fail('join'); return arr.join(a[0]);
        case 'difference': return new SetV(arr.filter((x) => !contains(asArr(a[0]), x)));
        case 'intersection': return new SetV(arr.filter((x) => contains(asArr(a[0]), x)));
        case 'union': { const out = arr.slice(); for (const x of asArr(a[0])) if (!contains(out, x)) out.push(x); return new SetV(out); }
        case 'removeAll': return arr.filter((x) => !contains(asArr(a[0]), x));
        case 'concat': return arr.concat(asArr(a[0]));
      }
      fail('metode list tidak dikenal: ' + name);
    }
    fail('metode pada tipe tidak sah: ' + name);
  }
}

/* ------------------------------------------------------------------ pencocokan path */
function matchPattern(pattern, segs, offset) {
  /* hasil: array {bindings, consumed} untuk setiap cara pola cocok di awal segs[offset..] */
  const binds = {};
  let i = offset;
  for (let p = 0; p < pattern.length; p++) {
    const seg = pattern[p];
    if (seg.kind === 'rest') {
      if (p !== pattern.length - 1) return null;
      binds[seg.name] = new PathV(segs.slice(i).join('/'));
      return { binds, consumed: segs.length, rest: true };
    }
    if (i >= segs.length) return null;
    if (seg.kind === 'lit' && seg.v !== segs[i]) return null;
    if (seg.kind === 'var') binds[seg.name] = segs[i];
    i++;
  }
  return { binds, consumed: i, rest: false };
}

/* kumpulkan semua blok match yang cocok persis dengan path dokumen */
function matchingBlocks(root, docPath) {
  const segs = docPath.split('/');
  const out = [];
  /* lapis teratas: match /databases/{database}/documents */
  function walk(block, offset, vars) {
    for (const child of block.children) {
      const m = matchPattern(child.pattern, segs, offset);
      if (!m) continue;
      const v = Object.assign({}, vars, m.binds);
      if (m.consumed === segs.length) out.push({ block: child, vars: v });
      if (!m.rest && m.consumed < segs.length) walk(child, m.consumed, v);
    }
  }
  for (const top of root.children) {
    const pat = top.pattern;
    if (pat.length === 3 && pat[0].kind === 'lit' && pat[0].v === 'databases' && pat[2].kind === 'lit' && pat[2].v === 'documents') {
      const vars = {};
      if (pat[1].kind === 'var') vars[pat[1].name] = '(default)';
      walk(top, 0, vars);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ API publik */
function compile(src) {
  const root = new Parser(src).parseFile();
  return {
    root,
    /*
     * allowed(method, docPath, env) -> {ok, reason}
     * method: get|list|create|update|delete
     * env: {request, resource, docGet, docGetAfter}
     */
    allowed(method, docPath, env) {
      const blocks = matchingBlocks(root, docPath);
      const errors = [];
      for (const { block, vars } of blocks) {
        for (const al of block.allows) {
          if (!al.methods.has(method)) continue;
          const ev = new Evaluator(env);
          const base = { vars, up: null };
          base.base = base;
          const sc = { vars: {}, up: base, base, block, rootBlock: block, depth: 0 };
          try {
            if (ev.bool(ev.ev(al.cond, sc)) === true) return { ok: true };
          } catch (err) {
            if (err instanceof RuleError) { errors.push(err.message); continue; }
            throw err;
          }
        }
      }
      return { ok: false, reason: errors.length ? errors[0] : 'tidak ada aturan yang mengizinkan' };
    }
  };
}

module.exports = { compile, Ts, Dur, Bytes, PathV, SetV, Resource, RuleError, ParseError, eq };
