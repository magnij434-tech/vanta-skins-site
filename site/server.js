// Vanta Skins site + account API (zero dependencies: only Node.js built-ins).
// Serves ./public/index.html and JSON API for accounts, email verification,
// subscriptions / activation keys, launcher linking and gated launcher download.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable } = require('stream');
const { sendVerificationEmail, sendNoticeEmail, mailApiConfig } = require('./mailer');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.VANTA_SITE_DATA || path.join(ROOT, 'data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const KEYS_FILE = path.join(DATA_DIR, 'keys.json');
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');
const SKINS_KEY_FILE = path.join(DATA_DIR, 'skins.key');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');
const PORT = Number(process.env.PORT || 5088);
const HOST = process.env.HOST || '0.0.0.0';
const LAUNCHER_PATH = process.env.VANTA_LAUNCHER_PATH || path.join(ROOT, '..', 'dist', 'VantaLauncher.exe');
const SETUP_PATH = process.env.VANTA_SETUP_PATH || path.join(ROOT, '..', 'setup', 'VantaSetup.exe');
const SKINS_JAR_PATH = process.env.VANTA_SKINS_JAR || path.join(ROOT, '..', 'launcher', 'Resources', 'vanta-skins.jar');
const SKINS_JAR_NAME = 'vanta-skins-1.39.0+1.21.11.jar';
const DEFAULT_SITE_URL = 'https://vanta-skins.onrender.com';
const LOADER_PATH = process.env.VANTA_LOADER_PATH || path.join(ROOT, '..', 'loader', 'vanta_loader.py');
const SCRIPTS_FILE = path.join(DATA_DIR, 'scripts.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const ADMINS_FILE = path.join(DATA_DIR, 'admins.json');
const ADMIN_HTML = path.join(PUBLIC_DIR, 'admin.html');
const ADMIN_TTL_MS = 12 * 60 * 60 * 1000;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_BODY = 32 * 1024;
const CODE_TTL_MS = 20 * 60 * 1000;
const CODE_RESEND_MS = 45 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// РќР°СЃС‚СЂРѕР№РєРё РїРѕС‡С‚С‹ РјРѕР¶РЅРѕ РїРѕР»РѕР¶РёС‚СЊ РІ data/mail.json (С‡С‚РѕР±С‹ РЅРµ РґРµСЂР¶Р°С‚СЊ РёС… РІ РїРµСЂРµРјРµРЅРЅС‹С… РѕРєСЂСѓР¶РµРЅРёСЏ):
// { "host": "smtp.gmail.com", "port": 465, "secure": 1, "user": "...", "pass": "...", "from": "..." }
try {
  const mailCfgFile = path.join(DATA_DIR, 'mail.json');
  if (fs.existsSync(mailCfgFile)) {
    const cfg = JSON.parse(fs.readFileSync(mailCfgFile, 'utf8')) || {};
    const map = {
      host: 'VANTA_SMTP_HOST', port: 'VANTA_SMTP_PORT', secure: 'VANTA_SMTP_SECURE',
      user: 'VANTA_SMTP_USER', pass: 'VANTA_SMTP_PASS', from: 'VANTA_SMTP_FROM',
      notifyEmail: 'VANTA_ADMIN_NOTIFY_EMAIL',
      provider: 'VANTA_MAIL_PROVIDER', apiKey: 'VANTA_MAIL_API_KEY', apiFrom: 'VANTA_MAIL_FROM',
    };
    for (const key of Object.keys(map)) {
      if (cfg[key] != null && !process.env[map[key]]) process.env[map[key]] = String(cfg[key]);
    }
  }
} catch (err) {
  console.error('[vanta-site] data/mail.json error:', err.message);
}

// РљСѓРґР° РїСЂРёСЃС‹Р»Р°С‚СЊ РїРёСЃСЊРјР° Рѕ РЅРѕРІС‹С… РІС…РѕРґР°С… РІ Р°РєРєР°СѓРЅС‚С‹ (С‡РµСЂРµР· Р·Р°РїСЏС‚СѓСЋ РјРѕР¶РЅРѕ РЅРµСЃРєРѕР»СЊРєРѕ).
const ADMIN_NOTIFY_TO = (process.env.VANTA_ADMIN_NOTIFY_EMAIL || 'magnij434@gmail.com').trim();

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Р¶СѓСЂРЅР°Р» СЃРѕР±С‹С‚РёР№ (Р»РѕРєР°Р»СЊРЅРѕ, data/logs/activity-Р“Р“Р“Р“-РњРњ-Р”Р”.log) ----------
// Р’ Р¶СѓСЂРЅР°Р» РїРёС€СѓС‚СЃСЏ С‚РѕР»СЊРєРѕ СЃРѕР±С‹С‚РёРµ, РІСЂРµРјСЏ, IP, Р±СЂР°СѓР·РµСЂ/РєР»РёРµРЅС‚ Рё РћР‘Р•Р—Р›РР§Р•РќРќР«Р• РґР°РЅРЅС‹Рµ:
// РїР°СЂРѕР»Рё, С‚РѕРєРµРЅС‹, РєРѕРґС‹ РёР· РїРёСЃРµРј, РєР»СЋС‡Рё Р°РєС‚РёРІР°С†РёРё Рё РїРѕР»РЅС‹Рµ РїРѕС‡С‚С‹/РЅРёРєРё С‚СѓРґР° РЅРµ РїРѕРїР°РґР°СЋС‚.
const LOG_DIR = path.join(DATA_DIR, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

function maskEmail(value) {
  const s = String(value || '').trim();
  if (!s) return '-';
  const at = s.lastIndexOf('@');
  if (at < 1) return s.slice(0, 1) + '***';
  const local = s.slice(0, at), domain = s.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const dom = dot > 0 ? domain.slice(0, Math.min(1, dot)) + '***' + domain.slice(dot) : domain.slice(0, 1) + '***';
  return local.slice(0, Math.min(2, local.length)) + '***@' + dom;
}
function maskName(value) {
  const s = String(value || '').trim();
  return s ? s.slice(0, 1) + '***' : '-';
}
function clientIpOf(req) {
  const h = (req && req.headers) || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return (fwd || (req && req.socket && req.socket.remoteAddress) || '-').slice(0, 60);
}
function audit(req, event, details) {
  try {
    const row = Object.assign({
      t: nowIso(),
      ev: event,
      ip: clientIpOf(req),
      ua: String((req && req.headers && req.headers['user-agent']) || '').slice(0, 120),
    }, details || {});
    const day = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(path.join(LOG_DIR, 'activity-' + day + '.log'), JSON.stringify(row) + '\n', 'utf8');
  } catch (err) { /* Р¶СѓСЂРЅР°Р» РЅРµ РґРѕР»Р¶РµРЅ Р»РѕРјР°С‚СЊ Р·Р°РїСЂРѕСЃ */ }
}
function readAudit(limit) {
  const max = Math.max(1, Math.min(2000, Number(limit) || 200));
  let files = [];
  try { files = fs.readdirSync(LOG_DIR).filter((f) => /^activity-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort(); } catch (err) { files = []; }
  const rows = [];
  for (const f of files.slice(-3)) {
    let text = '';
    try { text = fs.readFileSync(path.join(LOG_DIR, f), 'utf8'); } catch (err) { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch (err) { /* Р±РёС‚Р°СЏ СЃС‚СЂРѕРєР° */ }
    }
  }
  return rows.slice(-max);
}

// Р—Р°С‰РёС‚Р° РѕС‚ РїРµСЂРµР±РѕСЂР° РїР°СЂРѕР»СЏ: 10 РЅРµСѓРґР°С‡ Р·Р° 10 РјРёРЅСѓС‚ РЅР° РїР°СЂСѓ IP+РїРѕС‡С‚Р° -> РїР°СѓР·Р°.
const LOGIN_FAILS = new Map();
const LOGIN_FAIL_LIMIT = 10;
const LOGIN_FAIL_WINDOW_MS = 10 * 60 * 1000;
function loginBlockedFor(key) {
  const rec = LOGIN_FAILS.get(key);
  if (!rec) return 0;
  const left = rec.until - Date.now();
  if (left > 0) return Math.ceil(left / 1000);
  if (Date.now() - rec.first > LOGIN_FAIL_WINDOW_MS) LOGIN_FAILS.delete(key);
  return 0;
}
function loginFail(key) {
  const now = Date.now();
  const rec = LOGIN_FAILS.get(key) || { count: 0, first: now, until: 0 };
  if (now - rec.first > LOGIN_FAIL_WINDOW_MS) { rec.count = 0; rec.first = now; rec.until = 0; }
  rec.count += 1;
  if (rec.count >= LOGIN_FAIL_LIMIT) rec.until = now + LOGIN_FAIL_WINDOW_MS;
  LOGIN_FAILS.set(key, rec);
  if (LOGIN_FAILS.size > 5000) LOGIN_FAILS.clear();
}
function loginOk(key) { LOGIN_FAILS.delete(key); }

// ---------- storage ----------
function readJsonArray(file) {
  try {
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.error('[vanta-site] read error ' + path.basename(file) + ':', err.message);
    return [];
  }
}
function writeJsonAtomic(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  try { require('./datasync').touch(file); } catch (err) { /* СЃРёРЅС…СЂРѕРЅРёР·Р°С†РёСЏ РЅРµ РѕР±СЏР·Р°С‚РµР»СЊРЅР° */ }
}
function readAccounts() {
  return readJsonArray(ACCOUNTS_FILE).map(normalizeAccount).filter(Boolean);
}
function writeAccounts(list) { writeJsonAtomic(ACCOUNTS_FILE, list); }
function readKeys() { return readJsonArray(KEYS_FILE); }
function writeKeys(list) { writeJsonAtomic(KEYS_FILE, list); }
function readPayments() { return readJsonArray(PAYMENTS_FILE); }
function writePayments(list) { writeJsonAtomic(PAYMENTS_FILE, list); }
function readScripts() { return readJsonArray(SCRIPTS_FILE); }
function writeScripts(list) { writeJsonAtomic(SCRIPTS_FILE, list); }

function normalizeAccount(u) {
  if (!u || typeof u !== 'object' || typeof u.id !== 'string' || typeof u.email !== 'string') return null;
  // Accounts created before email verification existed are treated as verified.
  if (typeof u.emailVerified !== 'boolean') u.emailVerified = true;
  if (!u.subscription || typeof u.subscription !== 'object') {
    u.subscription = { active: false, expiresAt: null, lifetime: false, source: null, activatedAt: null };
  }
  if (typeof u.verifyAttempts !== 'number') u.verifyAttempts = 0;
  return u;
}

let secret;
try {
  if (fs.existsSync(SECRET_FILE)) {
    const raw = fs.readFileSync(SECRET_FILE);
    if (raw.length >= 32) secret = raw;
  }
} catch (err) { console.error('[vanta-site] secret read error:', err.message); }
const secretFromEnv = (process.env.VANTA_SECRET || '').trim().toLowerCase();
if (!secret && /^[0-9a-f]{64}$/.test(secretFromEnv)) secret = Buffer.from(secretFromEnv, 'hex');
if (!secret) {
  secret = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, secret);
  try { require('./datasync').touch(SECRET_FILE); } catch (err) {}
}

function readSkinsKeyHex() {
  const fromEnv = (process.env.VANTA_SKINS_KEY || '').trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(fromEnv)) return fromEnv;
  try {
    if (fs.existsSync(SKINS_KEY_FILE)) {
      const raw = fs.readFileSync(SKINS_KEY_FILE, 'utf8').trim().toLowerCase();
      if (/^[0-9a-f]{64}$/.test(raw)) return raw;
    }
  } catch (err) { console.error('[vanta-site] skins.key read error:', err.message); }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SKINS_KEY_FILE, generated + '\n', { mode: 0o600 });
  try { require('./datasync').touch(SKINS_KEY_FILE); } catch (err) {}
  return generated;
}
// Create the key file at startup so it is never silently rotated later.
const SKINS_KEY_HEX = readSkinsKeyHex();

// ---------- helpers ----------
function nowIso() { return new Date().toISOString(); }
function newId() { return crypto.randomBytes(12).toString('hex'); }
function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}
function normalizeEmail(v) { return clean(v, 254).toLowerCase(); }
function validEmail(email) { return email.length >= 5 && email.length <= 254 && EMAIL_RE.test(email); }

// ---------- РїСЂРѕРІРµСЂРєР° РѕРїРµС‡Р°С‚РѕРє РІ РїРѕС‡С‚Рµ (gmail.con, gmial.com Рё С‚.Рї.) ----------
const MAIL_TLDS = ('com ru net org info io me co pro biz tv cc app dev xyz online site store shop tech cloud space ' +
  'live life world email club team fun vip icu top eu de fr it es pl tr uk us ca su by kz ua uz kg ge az am md lt lv ' +
  'ee fi se no dk nl be ch at cz sk hu ro bg gr pt ie is il ae sa eg za br mx ar cl pe in cn jp kr id my sg th vn ' +
  'ph hk tw nz au').split(' ');
const MAIL_TLD_SET = new Set(MAIL_TLDS);
const MAIL_KNOWN = ('gmail.com googlemail.com yandex.ru yandex.com mail.ru bk.ru list.ru inbox.ru internet.ru rambler.ru ' +
  'outlook.com hotmail.com live.com icloud.com me.com yahoo.com proton.me protonmail.com vk.com mail.com').split(' ');
const MAIL_NAMES = ('gmail googlemail yandex mail bk list inbox internet rambler outlook hotmail live icloud yahoo proton protonmail vk').split(' ');

function mailDist(a, b) {
  const m = a.length, n = b.length;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[n];
}
function mailClosest(word, list, max) {
  let best = null, bestD = max + 1;
  for (const w of list) {
    const d = mailDist(word, w);
    if (d < bestD) { bestD = d; best = w; }
  }
  return bestD <= max ? best : null;
}
// Р’РѕР·РІСЂР°С‰Р°РµС‚ { message, suggestion } РїСЂРё РѕРїРµС‡Р°С‚РєРµ/РЅРµРєРѕСЂСЂРµРєС‚РЅРѕРј Р°РґСЂРµСЃРµ, РёРЅР°С‡Рµ null.
function emailProblem(email) {
  const s = String(email || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  const generic = { message: 'Р’С‹ РЅРµРїСЂР°РІРёР»СЊРЅРѕ РІРІРµР»Рё РїРѕС‡С‚Сѓ вЂ” РїСЂРѕРІРµСЂСЊС‚Рµ Р°РґСЂРµСЃ.', suggestion: null };
  if (at < 1 || at === s.length - 1) return generic;
  const name = s.slice(0, at), domain = s.slice(at + 1);
  if (!EMAIL_RE.test(s)) {
    const g = mailClosest(domain, MAIL_KNOWN, 2);
    if (g) return { message: 'Р’С‹ РЅРµРїСЂР°РІРёР»СЊРЅРѕ РІРІРµР»Рё РїРѕС‡С‚Сѓ вЂ” РІРѕР·РјРѕР¶РЅРѕ, РІС‹ РёРјРµР»Рё РІ РІРёРґСѓ ' + name + '@' + g, suggestion: name + '@' + g };
    return generic;
  }
  const dot = domain.lastIndexOf('.');
  const host = domain.slice(0, dot), tld = domain.slice(dot + 1);
  if (!MAIL_TLD_SET.has(tld)) {
    const g = mailClosest(tld, MAIL_TLDS, 2) || 'com';
    const sugg = name + '@' + host + '.' + g;
    return { message: 'Р’С‹ РЅРµРїСЂР°РІРёР»СЊРЅРѕ РІРІРµР»Рё РїРѕС‡С‚Сѓ вЂ” РІРѕР·РјРѕР¶РЅРѕ, РІС‹ РёРјРµР»Рё РІ РІРёРґСѓ ' + sugg, suggestion: sugg };
  }
  if (!MAIL_KNOWN.includes(domain)) {
    const g = mailClosest(host, MAIL_NAMES, 2);
    if (g && g !== host) {
      const sugg = name + '@' + g + '.' + tld;
      return { message: 'Р’С‹ РЅРµРїСЂР°РІРёР»СЊРЅРѕ РІРІРµР»Рё РїРѕС‡С‚Сѓ вЂ” РІРѕР·РјРѕР¶РЅРѕ, РІС‹ РёРјРµР»Рё РІ РІРёРґСѓ ' + sugg, suggestion: sugg };
    }
  }
  return null;
}

function hashPassword(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 }).toString('hex');
}
function verifyPassword(password, user) {
  if (!user || !user.salt || !user.passHash) return false;
  try {
    const test = Buffer.from(hashPassword(password, user.salt), 'hex');
    const stored = Buffer.from(user.passHash, 'hex');
    return test.length === stored.length && crypto.timingSafeEqual(test, stored);
  } catch (err) { return false; }
}

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
function signToken(user) {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payload = b64url(JSON.stringify({ sub: user.id, email: user.email, exp, ver: user.tokenEpoch || '', n: crypto.randomBytes(8).toString('hex') }));
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { token: payload + '.' + sig, expiresAt: new Date(exp).toISOString() };
}
function verifyToken(token, accounts) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (err) { return null; }
  if (!data || typeof data.sub !== 'string' || typeof data.exp !== 'number' || data.exp < Date.now()) return null;
  const user = accounts.find((u) => u.id === data.sub) || null;
  if (!user || !user.emailVerified) return null;
  if (user.banned) return null;
  // РћС‚Р·С‹РІ СЃРµСЃСЃРёР№: РІС‹С…РѕРґ Рё СЃРјРµРЅР° РїР°СЂРѕР»СЏ РјРµРЅСЏСЋС‚ tokenEpoch, СЃС‚Р°СЂС‹Рµ С‚РѕРєРµРЅС‹ РїРµСЂРµСЃС‚Р°СЋС‚ СЂР°Р±РѕС‚Р°С‚СЊ.
  if ((data.ver || '') !== (user.tokenEpoch || '')) return null;
  return user;
}
function newTokenEpoch() { return crypto.randomBytes(12).toString('hex'); }

// ---------- admin auth ----------
let adminAuth = null;

function hashAdminPassword(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 }).toString('hex');
}
function adminPasswordMatches(password) {
  if (!adminAuth || typeof adminAuth.salt !== 'string' || typeof adminAuth.passHash !== 'string') return false;
  try {
    const a = Buffer.from(hashAdminPassword(String(password || ''), adminAuth.salt), 'hex');
    const b = Buffer.from(adminAuth.passHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (err) { return false; }
}
function saveAdminPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  adminAuth = { salt, passHash: hashAdminPassword(password, salt), updatedAt: nowIso() };
  fs.writeFileSync(ADMIN_FILE, JSON.stringify(adminAuth, null, 2) + '\n', { mode: 0o600 });
}
function initAdmin() {
  let rec = null;
  try {
    if (fs.existsSync(ADMIN_FILE)) rec = JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8'));
  } catch (err) { rec = null; }
  if (rec && typeof rec.salt === 'string' && typeof rec.passHash === 'string') adminAuth = rec;
  const envPass = (process.env.VANTA_ADMIN_PASSWORD || '').trim();
  if (envPass) {
    // РџРµСЂРµРјРµРЅРЅР°СЏ РѕРєСЂСѓР¶РµРЅРёСЏ Р·Р°РґР°С‘С‚ РїР°СЂРѕР»СЊ РўРћР›Р¬РљРћ РїСЂРё РїРµСЂРІРѕРј Р·Р°РїСѓСЃРєРµ (РєРѕРіРґР° С„Р°Р№Р»Р° РµС‰С‘ РЅРµС‚).
    // Р•СЃР»Рё РїР°СЂРѕР»СЊ СѓР¶Рµ СЃРѕС…СЂР°РЅС‘РЅ вЂ” РёСЃРїРѕР»СЊР·СѓРµС‚СЃСЏ РѕРЅ, РїРѕСЌС‚РѕРјСѓ СЃРјРµРЅР° РїР°СЂРѕР»СЏ РІ РїСЂРѕС„РёР»Рµ РЅРµ СЃР±СЂР°СЃС‹РІР°РµС‚СЃСЏ.
    if (!adminAuth) { saveAdminPassword(envPass); console.log('[vanta-site] admin: РїР°СЂРѕР»СЊ РёР· VANTA_ADMIN_PASSWORD (РїРµСЂРІС‹Р№ Р·Р°РїСѓСЃРє), РїР°РЅРµР»СЊ /admin'); return; }
    console.log('[vanta-site] admin: РїР°СЂРѕР»СЊ РёР· ' + ADMIN_FILE + ', РїР°РЅРµР»СЊ /admin');
    return;
  }
  if (!adminAuth) {
    const pass = crypto.randomBytes(9).toString('base64url');
    saveAdminPassword(pass);
    const note = path.join(DATA_DIR, 'admin-password.txt');
    try { fs.writeFileSync(note, pass + '\n', { mode: 0o600 }); } catch (err) { /* ignore */ }
    console.log('[vanta-site] admin: РїР°СЂРѕР»СЊ СЃРіРµРЅРµСЂРёСЂРѕРІР°РЅ Рё Р·Р°РїРёСЃР°РЅ РІ ' + note);
    return;
  }
  console.log('[vanta-site] admin: РїР°РЅРµР»СЊ /admin (РїР°СЂРѕР»СЊ РІ ' + ADMIN_FILE + ')');
}

// РЎРїРёСЃРѕРє Р°РєРєР°СѓРЅС‚РѕРІ СЃ РґРѕСЃС‚СѓРїРѕРј Рє Р°РґРјРёРЅРєРµ: РЅРёРє РёР»Рё РїРѕС‡С‚Р° (РЅР°РїСЂРёРјРµСЂ "dalkich" РёР»Рё dalkich@mail.ru).
function readAdminList() {
  const out = [];
  for (const r of readJsonArray(ADMINS_FILE)) {
    const value = clean(typeof r === 'string' ? r : (r && (r.email || r.value || r.name)), 254).toLowerCase();
    if (value && !out.some((x) => x.value === value)) out.push({ value, addedAt: (r && r.addedAt) || null });
  }
  const env = (process.env.VANTA_ADMIN_ACCOUNTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const value of env) if (!out.some((x) => x.value === value)) out.push({ value, addedAt: null });
  return out;
}
function writeAdminList(list) {
  writeJsonAtomic(ADMINS_FILE, list.map((x) => ({ email: x.value, addedAt: x.addedAt || nowIso() })));
}
function isAdminAccount(user) {
  if (!user) return false;
  const keys = [user.email, String(user.email || '').split('@')[0], user.username]
    .filter(Boolean).map((s) => String(s).toLowerCase());
  return readAdminList().some((a) => keys.includes(a.value));
}

function signAdminToken(user) {
  const exp = Date.now() + ADMIN_TTL_MS;
  const payload = b64url(JSON.stringify({
    role: 'admin',
    exp,
    sub: user ? user.id : null,
    email: user ? user.email : null,
    n: crypto.randomBytes(8).toString('hex'),
  }));
  const sig = crypto.createHmac('sha256', secret).update('admin:' + payload).digest('base64url');
  return { token: payload + '.' + sig, expiresAt: new Date(exp).toISOString() };
}
function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update('admin:' + payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (err) { return null; }
  if (!data || data.role !== 'admin' || typeof data.exp !== 'number' || data.exp <= Date.now()) return null;
  return data;
}
// Р’РѕР·РІСЂР°С‰Р°РµС‚ { kind: 'password' } РґР»СЏ РјР°СЃС‚РµСЂ-РїР°СЂРѕР»СЏ РёР»Рё { kind: 'account', email } РґР»СЏ Р°РґРјРёРЅР°-Р°РєРєР°СѓРЅС‚Р°.
function adminSession(req) {
  const data = verifyAdminToken(bearer(req));
  if (!data) return null;
  if (!data.sub) return { kind: 'password', email: null };
  const user = readAccounts().find((u) => u.id === data.sub);
  if (!user || !user.emailVerified || !isAdminAccount(user)) return null;
  return { kind: 'account', email: user.email, userId: user.id };
}
function requireAdmin(req, res) {
  const session = adminSession(req);
  if (session) return session;
  sendJson(res, 401, { ok: false, code: 'ADMIN_AUTH_REQUIRED', error: 'РќСѓР¶РµРЅ РІС…РѕРґ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°.' });
  return false;
}

// ---------- subscription / entitlement ----------
function entitlementOf(u) {
  const sub = u && u.subscription ? u.subscription : null;
  if (!sub || !sub.active) {
    return { active: false, expired: false, lifetime: false, expiresAt: null, activatedAt: null, source: null, label: 'РџРѕРґРїРёСЃРєР° Vanta Skins РЅРµ Р°РєС‚РёРІРЅР°' };
  }
  if (sub.lifetime) {
    return { active: true, expired: false, lifetime: true, expiresAt: null, activatedAt: sub.activatedAt || null, source: sub.source || null, label: 'РџРѕРґРїРёСЃРєР° Vanta Skins: РЅР°РІСЃРµРіРґР°' };
  }
  const ms = sub.expiresAt ? Date.parse(sub.expiresAt) : NaN;
  if (!Number.isFinite(ms) || ms <= Date.now()) {
    return { active: false, expired: true, lifetime: false, expiresAt: sub.expiresAt || null, activatedAt: sub.activatedAt || null, source: sub.source || null, label: 'РџРѕРґРїРёСЃРєР° Vanta Skins РёСЃС‚РµРєР»Р°' };
  }
  return { active: true, expired: false, lifetime: false, expiresAt: sub.expiresAt, activatedAt: sub.activatedAt || null, source: sub.source || null, label: 'РџРѕРґРїРёСЃРєР° Vanta Skins Р°РєС‚РёРІРЅР°' };
}

function applySubscription(user, opts) {
  const now = Date.now();
  const sub = user.subscription && typeof user.subscription === 'object'
    ? user.subscription
    : { active: false, expiresAt: null, lifetime: false, source: null, activatedAt: null };
  const currentActive = entitlementOf(user).active;
  const lifetime = !!(opts && opts.lifetime);
  const days = Math.max(1, Math.round(Number(opts && opts.days) || 30));
  if (currentActive && sub.lifetime) {
    // Already lifetime вЂ” never downgrade, just refresh metadata.
    sub.lastActivatedAt = nowIso();
    user.subscription = sub;
    user.plan = 'skins';
    return;
  }
  if (lifetime) {
    sub.active = true;
    sub.lifetime = true;
    sub.expiresAt = null;
  } else {
    const currentMs = currentActive && sub.expiresAt ? Date.parse(sub.expiresAt) : 0;
    const base = Number.isFinite(currentMs) ? Math.max(now, currentMs) : now;
    sub.active = true;
    sub.lifetime = false;
    sub.expiresAt = new Date(base + days * 24 * 60 * 60 * 1000).toISOString();
  }
  if (!sub.activatedAt) sub.activatedAt = nowIso();
  sub.lastActivatedAt = nowIso();
  sub.source = (opts && opts.source) || 'admin';
  if (opts && opts.reference) sub.reference = clean(opts.reference, 120);
  user.subscription = sub;
  user.plan = 'skins';
}

// ---------- С‚РµР»РµРіСЂР°Рј-Р±РѕС‚: РїСЂРёРІСЏР·РєР° Р°РєРєР°СѓРЅС‚Р° Рё РѕС‚РїСЂР°РІРєР° РєРѕРґРѕРІ РІ С‡Р°С‚ ----------
const TG_TOKEN = (process.env.VANTA_TG_TOKEN || '').trim();
const TG_API = (process.env.VANTA_TG_API || 'https://api.telegram.org').trim().replace(/\/+$/, '');
const TG_LINKS_FILE = path.join(DATA_DIR, 'tg-links.json');
const TG_LINK_TTL_MS = 15 * 60 * 1000;
let tgBot = null;
let tgBotUsername = null;

function readTgLinks() {
  try { const v = JSON.parse(fs.readFileSync(TG_LINKS_FILE, 'utf8')); return Array.isArray(v) ? v : []; } catch (err) { return []; }
}
function writeTgLinks(list) { writeJsonAtomic(TG_LINKS_FILE, list); }
function tgDeepLink(token) {
  return tgBotUsername ? 'https://t.me/' + tgBotUsername + '?start=' + encodeURIComponent(token) : null;
}
function publicTelegram(u) {
  if (!u || !u.telegram || !u.telegram.chatId) return { linked: false, botUsername: tgBotUsername, botEnabled: !!tgBot };
  return {
    linked: true,
    username: u.telegram.username || null,
    linkedAt: u.telegram.linkedAt || null,
    botUsername: tgBotUsername,
    botEnabled: !!tgBot,
  };
}

async function linkTelegramChat(token, msg) {
  const clean = String(token || '').trim().slice(0, 64);
  const links = readTgLinks();
  const row = links.find((l) => l && l.token === clean && Number(l.expiresAt) > Date.now());
  if (!row) {
    await tgBot.sendChat(msg.chatId, 'РљРѕРґ РЅРµ РЅР°Р№РґРµРЅ РёР»Рё РёСЃС‚С‘Рє. РћС‚РєСЂРѕР№ РїСЂРѕС„РёР»СЊ РЅР° СЃР°Р№С‚Рµ в†’ В«РџСЂРёРІСЏР·Р°С‚СЊ TelegramВ» вЂ” Рё РїРѕР»СѓС‡Рё РЅРѕРІС‹Р№ РєРѕРґ.');
    return;
  }
  const accounts = readAccounts();
  const user = accounts.find((u) => u.id === row.userId);
  if (!user) {
    await tgBot.sendChat(msg.chatId, 'РђРєРєР°СѓРЅС‚ РЅРµ РЅР°Р№РґРµРЅ. Р—Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№ РєРѕРґ РІ РїСЂРѕС„РёР»Рµ РЅР° СЃР°Р№С‚Рµ.');
    return;
  }
  user.telegram = { chatId: String(msg.chatId), username: msg.username || null, linkedAt: nowIso() };
  writeAccounts(accounts);
  writeTgLinks(links.filter((l) => l !== row));
  const hi = maskEmail(user.email);
  console.log('[vanta-site] Telegram linked: ' + hi + ' chat ' + String(msg.chatId).slice(0, 6) + 'вЂ¦');
  audit(null, 'telegram-linked', { email: hi, chat: String(msg.chatId).slice(0, 6) + 'вЂ¦' });
  await tgBot.sendChat(msg.chatId, 'Р“РѕС‚РѕРІРѕ! РђРєРєР°СѓРЅС‚ ' + user.email.replace(/^(.{2}).*(@.*)$/, '$1***$2') + ' РїСЂРёРІСЏР·Р°РЅ Рє СЌС‚РѕРјСѓ С‡Р°С‚Сѓ.\nРўРµРїРµСЂСЊ РєРѕРґС‹ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ Рё СЃРјРµРЅР° РїРѕС‡С‚С‹ РїСЂРёС…РѕРґСЏС‚ СЃСЋРґР°.');
}

async function onTelegramMessage(msg) {
  if (!tgBot) return;
  const parts = String(msg.text || '').split(/\s+/);
  const command = (parts[0] || '').toLowerCase().replace(/@[\w_]+$/, '');
  const arg = parts.slice(1).join(' ').trim();
  if (command === '/start' && arg) return void linkTelegramChat(arg, msg);
  if (command === '/link') {
    if (!arg) return void await tgBot.sendChat(msg.chatId, 'Р¤РѕСЂРјР°С‚: /link РљРћР” вЂ” РєРѕРґ РёР· РїСЂРѕС„РёР»СЏ РЅР° СЃР°Р№С‚Рµ (В«РџСЂРёРІСЏР·Р°С‚СЊ TelegramВ»).');
    return void linkTelegramChat(arg, msg);
  }
  if (command === '/start') {
    return void await tgBot.sendChat(msg.chatId, 'РџСЂРёРІРµС‚! Р­С‚Рѕ Р±РѕС‚ Vanta Skins.\nР§С‚РѕР±С‹ РїСЂРёРІСЏР·Р°С‚СЊ Р°РєРєР°СѓРЅС‚: РѕС‚РєСЂРѕР№ РЅР° СЃР°Р№С‚Рµ РїСЂРѕС„РёР»СЊ в†’ В«РџСЂРёРІСЏР·Р°С‚СЊ TelegramВ» в†’ РЅР°Р¶РјРё РєРЅРѕРїРєСѓ-СЃСЃС‹Р»РєСѓ. РР»Рё РѕС‚РїСЂР°РІСЊ СЃСЋРґР°: /link РљРћР”');
  }
  if (command === '/status') {
    const user = readAccounts().find((u) => u.telegram && u.telegram.chatId === String(msg.chatId));
    if (!user) return void await tgBot.sendChat(msg.chatId, 'Р­С‚РѕС‚ С‡Р°С‚ РЅРµ РїСЂРёРІСЏР·Р°РЅ Рє Р°РєРєР°СѓРЅС‚Сѓ. РќР°РїРёС€Рё /start.');
    return void await tgBot.sendChat(msg.chatId, 'Р§Р°С‚ РїСЂРёРІСЏР·Р°РЅ Рє Р°РєРєР°СѓРЅС‚Сѓ ' + maskEmail(user.email) + (user.telegram.linkedAt ? '\nРЎ ' + user.telegram.linkedAt : ''));
  }
  if (command === '/unlink') {
    const accounts = readAccounts();
    const user = accounts.find((u) => u.telegram && u.telegram.chatId === String(msg.chatId));
    if (!user) return void await tgBot.sendChat(msg.chatId, 'Р­С‚РѕС‚ С‡Р°С‚ РЅРµ РїСЂРёРІСЏР·Р°РЅ.');
    user.telegram = null;
    writeAccounts(accounts);
    audit(null, 'telegram-unlinked', { email: maskEmail(user.email) });
    return void await tgBot.sendChat(msg.chatId, 'Р§Р°С‚ РѕС‚РІСЏР·Р°РЅ РѕС‚ Р°РєРєР°СѓРЅС‚Р°. РљРѕРґС‹ СЃРЅРѕРІР° Р±СѓРґСѓС‚ РїСЂРёС…РѕРґРёС‚СЊ РЅР° РїРѕС‡С‚Сѓ.');
  }
  if (command === '/logs' || command === '/users' || command === '/stats' || command === '/help') {
    return void await handleTelegramAdminCommand(command, arg, msg);
  }
  await tgBot.sendChat(msg.chatId, 'РќРµ РїРѕРЅСЏР» РєРѕРјР°РЅРґСѓ. Р”РѕСЃС‚СѓРїРЅРѕ: /start, /link РљРћР”, /status, /unlink, /help');
}

// РђРґРјРёРЅ-РєРѕРјР°РЅРґС‹ Р±РѕС‚Р°: С‡Р°С‚ РґРѕР»Р¶РµРЅ Р±С‹С‚СЊ РїСЂРёРІСЏР·Р°РЅ Рє Р°РєРєР°СѓРЅС‚Сѓ РёР· admins.json.
async function handleTelegramAdminCommand(command, arg, msg) {
  if (command === '/help') {
    return tgBot.sendChat(msg.chatId, [
      'РљРѕРјР°РЅРґС‹ Р±РѕС‚Р° Vanta Skins:',
      '/start вЂ” РєР°Рє РїСЂРёРІСЏР·Р°С‚СЊ Р°РєРєР°СѓРЅС‚',
      '/link РљРћР” вЂ” РїСЂРёРІСЏР·Р°С‚СЊ СЌС‚РѕС‚ С‡Р°С‚ Рє Р°РєРєР°СѓРЅС‚Сѓ',
      '/status вЂ” РєР°РєРѕР№ Р°РєРєР°СѓРЅС‚ РїСЂРёРІСЏР·Р°РЅ',
      '/unlink вЂ” РѕС‚РІСЏР·Р°С‚СЊ С‡Р°С‚',
      '',
      'Р”Р»СЏ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР° (С‡Р°С‚ РїСЂРёРІСЏР·Р°РЅ Рє Р°РґРјРёРЅ-Р°РєРєР°СѓРЅС‚Сѓ):',
      '/logs [N] вЂ” РїРѕСЃР»РµРґРЅРёРµ N СЃРѕР±С‹С‚РёР№ Р¶СѓСЂРЅР°Р»Р° (РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ 20)',
      '/users вЂ” СЃРІРѕРґРєР° РїРѕ Р°РєРєР°СѓРЅС‚Р°Рј Рё РїРѕРґРїРёСЃРєР°Рј',
    ].join('\n'));
  }
  const accounts = readAccounts();
  const user = accounts.find((u) => u.telegram && u.telegram.chatId === String(msg.chatId));
  if (!user || !isAdminAccount(user)) {
    return tgBot.sendChat(msg.chatId, 'РљРѕРјР°РЅРґР° С‚РѕР»СЊРєРѕ РґР»СЏ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°. РџСЂРёРІСЏР¶Рё С‡Р°С‚ Рє Р°РґРјРёРЅ-Р°РєРєР°СѓРЅС‚Сѓ С‡РµСЂРµР· РїСЂРѕС„РёР»СЊ РЅР° СЃР°Р№С‚Рµ.');
  }
  if (command === '/users' || command === '/stats') {
    const now = Date.now();
    const active = accounts.filter((u) => entitlementOf(u).active).length;
    const verified = accounts.filter((u) => u.emailVerified).length;
    const fresh = accounts.filter((u) => Date.parse(u.createdAt || 0) > now - 24 * 3600 * 1000).length;
    return tgBot.sendChat(msg.chatId, [
      'РђРєРєР°СѓРЅС‚С‹ Vanta Skins',
      'РІСЃРµРіРѕ: ' + accounts.length,
      'СЃ РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅРѕР№ РїРѕС‡С‚РѕР№: ' + verified,
      'СЃ Р°РєС‚РёРІРЅРѕР№ РїРѕРґРїРёСЃРєРѕР№: ' + active,
      'РЅРѕРІС‹С… Р·Р° 24 С‡: ' + fresh,
      'РєР»СЋС‡РµР№: ' + readKeys().length,
      'СЃРєСЂРёРїС‚РѕРІ РІС‹РґР°РЅРѕ: ' + (Array.isArray(readScripts()) ? readScripts().length : 0),
    ].join('\n'));
  }
  const limit = Math.max(1, Math.min(40, Number(arg) || 20));
  const rows = readAudit(limit);
  const text = rows.map(formatAuditRow).join('\n');
  return tgBot.sendChat(msg.chatId, 'Р–СѓСЂРЅР°Р» СЃРѕР±С‹С‚РёР№ (РїРѕСЃР»РµРґРЅРёРµ ' + rows.length + '):\n' + (text || 'РїРѕРєР° РїСѓСЃС‚Рѕ'));
}

function formatAuditRow(r) {
  const t = new Date(r.t);
  const time = isNaN(t.getTime())
    ? String(r.t || '')
    : String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  const parts = [time, String(r.ev || '?')];
  if (r.email) parts.push(String(r.email));
  if (r.ip && r.ip !== '-') parts.push(String(r.ip).slice(0, 40));
  for (const key of ['client', 'known', 'kind', 'variant', 'which', 'note']) {
    if (r[key] !== undefined && r[key] !== null && r[key] !== '') parts.push(key + '=' + String(r[key]).slice(0, 40));
  }
  return parts.join(' ');
}

function startTelegramBot() {
  if (!TG_TOKEN) return null;
  const { makeBot } = require('./telegram-bot');
  tgBot = makeBot({
    token: TG_TOKEN,
    apiBase: TG_API,
    dataDir: DATA_DIR,
    onMessage: onTelegramMessage,
    log: (text) => console.log('[vanta-tg] ' + text),
  });
  tgBot.getMe().then((me) => {
    tgBotUsername = (me && me.username) || null;
    console.log('[vanta-site] telegram bot ready: @' + (tgBotUsername || '?'));
  }).catch((err) => console.log('[vanta-tg] getMe error: ' + err.message));
  tgBot.start();
  return tgBot;
}

async function handleTelegramLink(req, res) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });
  if (!tgBot) return sendJson(res, 400, { ok: false, code: 'TG_NOT_CONFIGURED', error: 'РўРµР»РµРіСЂР°Рј-Р±РѕС‚ РЅРµ РЅР°СЃС‚СЂРѕРµРЅ РЅР° СЃРµСЂРІРµСЂРµ: РЅСѓР¶РµРЅ VANTA_TG_TOKEN.' });
  const token = crypto.randomBytes(9).toString('hex');
  const links = readTgLinks().filter((l) => l && Number(l.expiresAt) > Date.now());
  links.push({ token, userId: user.id, createdAt: nowIso(), expiresAt: Date.now() + TG_LINK_TTL_MS });
  writeTgLinks(links);
  audit(req, 'telegram-link-requested', { email: maskEmail(user.email) });
  sendJson(res, 200, {
    ok: true,
    token,
    code: token,
    botUsername: tgBotUsername,
    url: tgDeepLink(token),
    expiresInMinutes: Math.round(TG_LINK_TTL_MS / 60000),
    instruction: tgBotUsername
      ? 'РћС‚РєСЂРѕР№ Р±РѕС‚Р° @' + tgBotUsername + ' РїРѕ СЃСЃС‹Р»РєРµ РЅРёР¶Рµ Рё РЅР°Р¶РјРё В«StartВ», Р»РёР±Рѕ РѕС‚РїСЂР°РІСЊ Р±РѕС‚Сѓ: /link ' + token
      : 'РћС‚РїСЂР°РІСЊ Р±РѕС‚Сѓ СЃРѕРѕР±С‰РµРЅРёРµ: /link ' + token,
  });
}

async function handleTelegramUnlink(req, res) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });
  user.telegram = null;
  writeAccounts(accounts);
  audit(req, 'telegram-unlinked', { email: maskEmail(user.email) });
  sendJson(res, 200, { ok: true, user: publicUser(user) });
}

function publicUser(u) {
  const ent = entitlementOf(u);
  return {
    id: u.id,
    email: u.email,
    plan: ent.active ? 'skins' : 'free',
    planLabel: ent.active ? 'Vanta Skins' : 'Р‘РµР· РїРѕРґРїРёСЃРєРё',
    emailVerified: !!u.emailVerified,
    emailVerifiedAt: u.emailVerifiedAt || null,
    pendingEmail: u.emailChange && u.emailChange.newEmail ? u.emailChange.newEmail : null,
    createdAt: u.createdAt || null,
    launcherLinkedAt: u.launcherLinkedAt || null,
    launcherDevice: u.launcherDevice || null,
    lastLoginAt: u.lastLoginAt || null,
    banned: !!u.banned,
    isAdmin: isAdminAccount(u),
    bannedAt: (u.banned && u.banned.at) || null,
    banReason: (u.banned && u.banned.reason) || null,
    telegram: publicTelegram(u),
    lastLoginIp: u.lastLoginIp || null,
    loginCount: Number(u.loginCount) || 0,
    logins: (Array.isArray(u.logins) ? u.logins : []).slice(0, 6).map((l) => ({
      at: l.at || null, ip: l.ip || null, client: l.client || 'web', device: l.device || null,
    })),
    subscription: {
      active: ent.active,
      expired: ent.expired,
      lifetime: ent.lifetime,
      expiresAt: ent.expiresAt,
      activatedAt: ent.activatedAt,
      source: ent.source,
      label: ent.label,
    },
    entitlement: {
      vantaSkins: ent.active,
      label: ent.label,
      expiresAt: ent.expiresAt,
      lifetime: ent.lifetime,
    },
  };
}

// ---------- РёСЃС‚РѕСЂРёСЏ РІС…РѕРґРѕРІ (СЃРѕС…СЂР°РЅСЏРµС‚СЃСЏ РІ accounts.json) ----------
function recordLogin(req, user, body) {
  const client = (clean(body && body.client, 24) || 'web').toLowerCase();
  const entry = {
    at: nowIso(),
    ip: clientIpOf(req),
    client,
    device: clean(body && body.device, 80) || null,
    ua: clean(req.headers['user-agent'], 100) || null,
  };
  if (!Array.isArray(user.logins)) user.logins = [];
  user.logins.unshift(entry);
  user.logins = user.logins.slice(0, 20);
  user.lastLoginAt = entry.at;
  user.lastLoginIp = entry.ip;
  user.loginCount = (Number(user.loginCount) || 0) + 1;
  return entry;
}

// РџРёСЃСЊРјРѕ РІР»Р°РґРµР»СЊС†Сѓ СЃР°Р№С‚Р° Рѕ РєР°Р¶РґРѕРј РЅРѕРІРѕРј РІС…РѕРґРµ РІ Р°РєРєР°СѓРЅС‚ (РІС…РѕРґС‹ РІРёРґРЅС‹ РІ Р°РґРјРёРЅРєРµ,
// РЅРѕ РїРёСЃСЊРјРѕ РїСЂРёС…РѕРґРёС‚ СЃСЂР°Р·Сѓ: РїРѕС‡С‚Р°, РІСЂРµРјСЏ, IP, СѓСЃС‚СЂРѕР№СЃС‚РІРѕ Рё РїСЂРёР·РЅР°Рє РЅРѕРІРѕРіРѕ IP).
function notifyAdminLogin(user, entry) {
  if (!ADMIN_NOTIFY_TO) return;
  const previous = (Array.isArray(user.logins) ? user.logins : []).slice(1);
  const knownIp = previous.some((l) => l && l.ip === entry.ip);
  const lines = [
    'РќРѕРІС‹Р№ РІС…РѕРґ РІ Р°РєРєР°СѓРЅС‚ Vanta Skins.',
    '',
    'РџРѕС‡С‚Р°: ' + user.email,
    'РљРѕРіРґР°: ' + new Date(entry.at).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent' }) + ' (' + entry.at + ')',
    'РћС‚РєСѓРґР°: ' + (entry.client === 'launcher' ? 'Р»Р°СѓРЅС‡РµСЂ' : 'СЃР°Р№С‚'),
    'IP: ' + entry.ip + (knownIp ? '' : '  (РЅРѕРІС‹Р№ IP)'),
    'РЈСЃС‚СЂРѕР№СЃС‚РІРѕ: ' + (entry.device || 'вЂ”'),
    'Р‘СЂР°СѓР·РµСЂ: ' + (entry.ua || 'вЂ”'),
    'Р’СЃРµРіРѕ РІС…РѕРґРѕРІ: ' + (user.loginCount || 0),
    '',
    'вЂ” Vanta Skins',
  ];
  const text = lines.join('\r\n');
  Promise.resolve(sendNoticeEmail({
    to: ADMIN_NOTIFY_TO,
    subject: 'Vanta Skins вЂ” РЅРѕРІС‹Р№ РІС…РѕРґ: ' + user.email,
    text,
    dataDir: DATA_DIR,
  })).then((r) => {
    if (r && r.error) console.error('[vanta-site] login notice error:', r.error);
  }).catch((err) => console.error('[vanta-site] login notice error:', err.message));
}

function linkLauncher(u, body) {
  const client = clean(body && body.client, 24).toLowerCase();
  if (client !== 'launcher') return;
  u.launcherLinkedAt = nowIso();
  const device = clean(body && body.device, 80);
  if (device) u.launcherDevice = device;
}

// ---------- email verification ----------
function hashCode(email, code) {
  return crypto.createHmac('sha256', secret).update(email + ':' + code).digest('hex');
}
function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}
function sameHashHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function beginVerification(user) {
  const code = generateCode();
  user.verifyCodeHash = hashCode(user.email, code);
  user.verifyCodeExpiresAt = Date.now() + CODE_TTL_MS;
  user.verifyCodeSentAt = Date.now();
  user.verifyAttempts = 0;
  return code;
}
function publicUrlOf(req) {
  const configured = (process.env.VANTA_SITE_PUBLIC_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const headers = (req && req.headers) || {};
  const proto = String(headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  const host = String(headers['x-forwarded-host'] || headers.host || '').split(',')[0].trim();
  if (host && !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) return proto + '://' + host;
  // Р›РѕРєР°Р»СЊРЅС‹Р№ Р·Р°РїСѓСЃРє Р±РµР· РїСЂРѕРєСЃРё: РїРёСЃСЊРјР° Рё СЃРєСЂРёРїС‚ РІСЃС‘ СЂР°РІРЅРѕ СЃСЃС‹Р»Р°СЋС‚СЃСЏ РЅР° Р±РѕРµРІРѕР№ Р°РґСЂРµСЃ СЃР°Р№С‚Р°.
  return (process.env.VANTA_SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
}
async function sendCode(req, user, code) {
  try {
    return await sendVerificationEmail({
      to: user.email, code, publicUrl: publicUrlOf(req), dataDir: DATA_DIR,
      telegramChat: user.telegram && user.telegram.chatId ? user.telegram.chatId : undefined,
    });
  } catch (err) {
    console.error('[vanta-site] mail error:', err.message);
    return { delivered: false, devMode: false, error: 'РќРµ СѓРґР°Р»РѕСЃСЊ РѕС‚РїСЂР°РІРёС‚СЊ РїРёСЃСЊРјРѕ: ' + err.message };
  }
}
function verificationPayload(user, code, mail, extra) {
  const devMode = !!mail.devMode;
  const delivered = !!mail.delivered;
  const deliveryError = !delivered && !devMode ? (mail.error || 'РџРёСЃСЊРјРѕ РЅРµ РѕС‚РїСЂР°РІР»РµРЅРѕ.') : null;
  const via = (mail && mail.via) || {};
  const message = devMode
    ? 'РџРѕС‡С‚Р° РЅРµ РЅР°СЃС‚СЂРѕРµРЅР° (Р»РѕРєР°Р»СЊРЅС‹Р№ СЂРµР¶РёРј). РљРѕРґ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ: ' + code
    : delivered
      ? (via.telegram && !via.email
        ? 'РљРѕРґ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ РѕС‚РїСЂР°РІР»РµРЅ РІ Telegram.'
        : via.telegram && via.email
          ? 'РљРѕРґ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ РѕС‚РїСЂР°РІР»РµРЅ РЅР° ' + user.email + ' Рё РІ Telegram.'
          : 'РљРѕРґ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ РѕС‚РїСЂР°РІР»РµРЅ РЅР° ' + user.email + '.')
      : 'РђРєРєР°СѓРЅС‚ СЃРѕР·РґР°РЅ, РЅРѕ РїРёСЃСЊРјРѕ РЅРµ РѕС‚РїСЂР°РІРёР»РѕСЃСЊ: ' + deliveryError;
  return Object.assign({
    ok: true,
    verificationRequired: true,
    email: user.email,
    expiresInMinutes: Math.round(CODE_TTL_MS / 60000),
    resendAfterSeconds: Math.round(CODE_RESEND_MS / 1000),
    delivered,
    devMode,
    devCode: devMode ? code : undefined,
    deliveryError,
    message,
  }, extra || {});
}

// ---------- activation keys ----------
function normalizeKey(key) {
  return String(key == null ? '' : key).toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function hashKey(canonical) {
  return crypto.createHash('sha256').update('vanta-key:' + canonical).digest('hex');
}

// ---------- HTTP helpers ----------
function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('РЎР»РёС€РєРѕРј Р±РѕР»СЊС€РѕР№ Р·Р°РїСЂРѕСЃ'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      try {
        const val = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(val && typeof val === 'object' ? val : {});
      } catch (err) { reject(Object.assign(new Error('РќРµРєРѕСЂСЂРµРєС‚РЅС‹Р№ JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function bearer(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Vanta-Payment-Secret');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}
function streamFile(res, filePath, downloadName) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (err) { return false; }
  if (!stat.isFile()) return false;
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': 'attachment; filename="' + downloadName + '"',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

// ---------- РєР°РїС‡Р°: РіР°Р»РѕС‡РєР° В«РЇ РЅРµ СЂРѕР±РѕС‚В» ----------
const captchaStore = new Map();
function makeCaptcha() {
  const now = Date.now();
  for (const [k, v] of captchaStore) if (v.exp < now) captchaStore.delete(k);
  const id = crypto.randomBytes(16).toString('hex');
  captchaStore.set(id, { clicked: false, exp: now + 10 * 60 * 1000 });
  return { id };
}
function clickCaptcha(id) {
  const it = captchaStore.get(String(id || ''));
  if (!it || it.exp < Date.now()) return false;
  it.clicked = true;
  it.clickedAt = Date.now();
  return true;
}
function checkCaptcha(id, answer) {
  if (!id) return false;
  const key = String(id);
  const it = captchaStore.get(key);
  captchaStore.delete(key);
  if (!it || it.exp < Date.now()) return false;
  if (!it.clicked) return false;
  return String(answer == null ? '' : answer).trim() === 'clicked';
}

// ---------- С‚СЂРµР±РѕРІР°РЅРёСЏ Рє РїР°СЂРѕР»СЋ ----------
const WEAK_PASSWORDS = new Set([
  'password', 'password1', 'password123', 'qwerty', 'qwerty123', '123456', '12345678', '123456789',
  '1234567890', '111111', '000000', 'iloveyou', 'admin', 'admin123', 'vanta', 'vanta123', 'vantaskins',
  'minecraft', 'minecraft123', 'qwertyuiop', 'letmein', 'welcome', 'monkey', 'dragon', 'football',
  'abc123', '1111', '1234', 'qwe123', 'zaq12wsx', 'privet', 'privet123', 'yandex', 'samsung',
]);

// Р’РѕР·РІСЂР°С‰Р°РµС‚ С‚РµРєСЃС‚ РїСЂРѕР±Р»РµРјС‹ РёР»Рё null, РµСЃР»Рё РїР°СЂРѕР»СЊ РґРѕСЃС‚Р°С‚РѕС‡РЅРѕ РЅР°РґС‘Р¶РЅС‹Р№.
function passwordProblem(pw) {
  const s = typeof pw === 'string' ? pw : '';
  if (s.length < 10) return 'РџР°СЂРѕР»СЊ РґРѕР»Р¶РµРЅ Р±С‹С‚СЊ РЅРµ РєРѕСЂРѕС‡Рµ 10 СЃРёРјРІРѕР»РѕРІ.';
  if (s.length > 200) return 'РџР°СЂРѕР»СЊ СЃР»РёС€РєРѕРј РґР»РёРЅРЅС‹Р№ (РјР°РєСЃРёРјСѓРј 200 СЃРёРјРІРѕР»РѕРІ).';
  if (!/[a-z]/.test(s)) return 'Р”РѕР±Р°РІСЊ РІ РїР°СЂРѕР»СЊ СЃС‚СЂРѕС‡РЅС‹Рµ Р»Р°С‚РёРЅСЃРєРёРµ Р±СѓРєРІС‹ (aвЂ“z).';
  if (!/[A-Z]/.test(s)) return 'Р”РѕР±Р°РІСЊ РІ РїР°СЂРѕР»СЊ Р·Р°РіР»Р°РІРЅС‹Рµ Р»Р°С‚РёРЅСЃРєРёРµ Р±СѓРєРІС‹ (AвЂ“Z).';
  if (!/[0-9]/.test(s)) return 'Р”РѕР±Р°РІСЊ РІ РїР°СЂРѕР»СЊ С…РѕС‚СЏ Р±С‹ РѕРґРЅСѓ С†РёС„СЂСѓ.';
  const hasSpecial = /[^A-Za-z0-9]/.test(s);
  if (!hasSpecial && s.length < 14) return 'Р”РѕР±Р°РІСЊ СЃРїРµС†СЃРёРјРІРѕР» (! ? # $ % & - _) РёР»Рё СЃРґРµР»Р°Р№ РїР°СЂРѕР»СЊ РґР»РёРЅРЅРµРµ 14 СЃРёРјРІРѕР»РѕРІ.';
  if (WEAK_PASSWORDS.has(s.toLowerCase())) return 'РўР°РєРѕР№ РїР°СЂРѕР»СЊ СЃР»РёС€РєРѕРј РїСЂРѕСЃС‚РѕР№ вЂ” РїСЂРёРґСѓРјР°Р№ РґСЂСѓРіРѕР№.';
  if (/(.)\1{2,}/.test(s)) return 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ РѕРґРёРЅР°РєРѕРІС‹С… СЃРёРјРІРѕР»РѕРІ РїРѕРґСЂСЏРґ (РЅР°РїСЂРёРјРµСЂ aaa).';
  const lower = s.toLowerCase();
  for (const seq of ['0123456789', 'abcdefghijklmnopqrstuvwxyz', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm']) {
    for (let i = 0; i + 4 <= seq.length; i++) {
      const part = seq.slice(i, i + 4);
      if (lower.includes(part) || lower.includes(part.split('').reverse().join(''))) {
        return 'РќРµР»СЊР·СЏ РёСЃРїРѕР»СЊР·РѕРІР°С‚СЊ РїСЂРѕСЃС‚С‹Рµ РїРѕСЃР»РµРґРѕРІР°С‚РµР»СЊРЅРѕСЃС‚Рё (1234, abcd, qwertyвЂ¦).';
      }
    }
  }
  return null;
}

// ---------- API handlers ----------
async function handleRegister(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!checkCaptcha(body.captchaId, body.captchaAnswer)) {
    return sendJson(res, 400, { ok: false, code: 'CAPTCHA', error: 'РџРѕРґС‚РІРµСЂРґРё, С‡С‚Рѕ С‚С‹ РЅРµ СЂРѕР±РѕС‚: РЅР°Р¶РјРё РЅР° РіР°Р»РѕС‡РєСѓ В«РЇ РЅРµ СЂРѕР±РѕС‚В» Рё РїРѕРїСЂРѕР±СѓР№ РµС‰С‘ СЂР°Р·.' });
  }
  const emailBad = emailProblem(email);
  if (emailBad) return sendJson(res, 400, { ok: false, code: 'EMAIL_TYPO', error: emailBad.message, suggestion: emailBad.suggestion });
  const weakNew = passwordProblem(password);
  if (weakNew) return sendJson(res, 400, { ok: false, code: 'WEAK_PASSWORD', error: weakNew });

  const accounts = readAccounts();
  const existing = accounts.find((u) => u.email === email);
  if (existing) {
    if (existing.emailVerified) {
      return sendJson(res, 409, { ok: false, code: 'EMAIL_TAKEN', error: 'РђРєРєР°СѓРЅС‚ СЃ С‚Р°РєРѕР№ РїРѕС‡С‚РѕР№ СѓР¶Рµ Р·Р°СЂРµРіРёСЃС‚СЂРёСЂРѕРІР°РЅ. Р’РѕР№РґРё РІ РЅРµРіРѕ.' });
    }
    // Existing unverified account: only the person who knows its password may resend the code.
    if (!verifyPassword(password, existing)) {
      return sendJson(res, 409, {
        ok: false,
        code: 'EMAIL_PENDING',
        error: 'РђРєРєР°СѓРЅС‚ СЃ С‚Р°РєРѕР№ РїРѕС‡С‚РѕР№ СѓР¶Рµ СЃРѕР·РґР°РЅ Рё Р¶РґС‘С‚ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ. Р’РѕР№РґРё СЃ РїСЂРµР¶РЅРёРј РїР°СЂРѕР»РµРј РёР»Рё Р·Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№ РєРѕРґ.',
      });
    }
    if (existing.verifyCodeSentAt && Date.now() - existing.verifyCodeSentAt < CODE_RESEND_MS) {
      const wait = Math.ceil((CODE_RESEND_MS - (Date.now() - existing.verifyCodeSentAt)) / 1000);
      return sendJson(res, 429, { ok: false, code: 'RESEND_COOLDOWN', retryAfter: wait, error: 'РљРѕРґ СѓР¶Рµ РѕС‚РїСЂР°РІР»РµРЅ. РџРѕРІС‚РѕСЂРёС‚СЊ РјРѕР¶РЅРѕ С‡РµСЂРµР· ' + wait + ' СЃРµРє.' });
    }
    linkLauncher(existing, body);
    existing.emailVerified = true;
    existing.emailVerifiedAt = nowIso();
    existing.verifyCodeHash = null;
    existing.verifyCodeExpiresAt = null;
    writeAccounts(accounts);
    const signedExisting = signToken(existing);
    audit(req, 'register-auto-verified', { email: maskEmail(existing.email) });
    return sendJson(res, 200, { ok: true, token: signedExisting.token, expiresAt: signedExisting.expiresAt, user: publicUser(existing) });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: newId(),
    email,
    salt,
    passHash: hashPassword(password, salt),
    plan: 'free',
    emailVerified: true,
    emailVerifiedAt: nowIso(),
    createdAt: nowIso(),
    lastLoginAt: null,
    launcherLinkedAt: null,
    launcherDevice: null,
    subscription: { active: false, expiresAt: null, lifetime: false, source: null, activatedAt: null },
    tokenEpoch: newTokenEpoch(),
  };
  linkLauncher(user, body);
  accounts.push(user);
  writeAccounts(accounts);
  console.log('[vanta-site] register (no email code):', maskEmail(user.email), body.client === 'launcher' ? '(launcher)' : '');
  audit(req, 'register', { email: maskEmail(user.email), client: body.client === 'launcher' ? 'launcher' : 'web' });
  if (ADMIN_NOTIFY_TO) {
    Promise.resolve(sendNoticeEmail({
      to: ADMIN_NOTIFY_TO,
      subject: 'Vanta Skins вЂ” РЅРѕРІР°СЏ СЂРµРіРёСЃС‚СЂР°С†РёСЏ: ' + user.email,
      text: [
        'РќР° СЃР°Р№С‚Рµ Vanta Skins Р·Р°СЂРµРіРёСЃС‚СЂРёСЂРѕРІР°РЅ РЅРѕРІС‹Р№ Р°РєРєР°СѓРЅС‚ (РїРѕС‡С‚Р° РµС‰С‘ РЅРµ РїРѕРґС‚РІРµСЂР¶РґРµРЅР°).',
        '',
        'РџРѕС‡С‚Р°: ' + user.email,
        'РљРѕРіРґР°: ' + new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent' }),
        'IP: ' + clientIpOf(req),
        'РћС‚РєСѓРґР°: ' + (body.client === 'launcher' ? 'Р»Р°СѓРЅС‡РµСЂ' : 'СЃР°Р№С‚'),
        '',
        'вЂ” Vanta Skins',
      ].join('\r\n'),
      dataDir: DATA_DIR,
    })).catch(() => {});
  }
  const signedNew = signToken(user);
  sendJson(res, 200, { ok: true, token: signedNew.token, expiresAt: signedNew.expiresAt, user: publicUser(user) });
}

async function handleVerifyEmail(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const email = normalizeEmail(body.email);
  const code = clean(body.code, 12).replace(/\D/g, '');
  if (!email) return sendJson(res, 400, { ok: false, error: 'РЈРєР°Р¶Рё email.' });
  if (code.length !== 6) return sendJson(res, 400, { ok: false, code: 'INVALID_CODE', error: 'Р’РІРµРґРё 6-Р·РЅР°С‡РЅС‹Р№ РєРѕРґ РёР· РїРёСЃСЊРјР°.' });

  const accounts = readAccounts();
  const user = accounts.find((u) => u.email === email);
  if (!user) return sendJson(res, 404, { ok: false, error: 'РђРєРєР°СѓРЅС‚ СЃ С‚Р°РєРѕР№ РїРѕС‡С‚РѕР№ РЅРµ РЅР°Р№РґРµРЅ.' });
  if (user.emailVerified) {
    return sendJson(res, 409, { ok: false, code: 'ALREADY_VERIFIED', error: 'РџРѕС‡С‚Р° СѓР¶Рµ РїРѕРґС‚РІРµСЂР¶РґРµРЅР° вЂ” РІРѕР№РґРё РІ Р°РєРєР°СѓРЅС‚.' });
  }
  if (!user.verifyCodeHash || !user.verifyCodeExpiresAt) {
    return sendJson(res, 400, { ok: false, code: 'CODE_EXPIRED', error: 'РљРѕРґ РЅРµ Р·Р°РїСЂР°С€РёРІР°Р»СЃСЏ вЂ” РЅР°Р¶РјРё В«РћС‚РїСЂР°РІРёС‚СЊ РєРѕРґ РµС‰С‘ СЂР°Р·В».' });
  }
  if (Date.now() > user.verifyCodeExpiresAt) {
    return sendJson(res, 400, { ok: false, code: 'CODE_EXPIRED', error: 'РљРѕРґ РёСЃС‚С‘Рє вЂ” Р·Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№.' });
  }
  if (user.verifyAttempts >= CODE_MAX_ATTEMPTS) {
    return sendJson(res, 429, { ok: false, code: 'TOO_MANY_ATTEMPTS', error: 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ РїРѕРїС‹С‚РѕРє вЂ” Р·Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№ РєРѕРґ.' });
  }
  if (!sameHashHex(user.verifyCodeHash, hashCode(user.email, code))) {
    user.verifyAttempts += 1;
    writeAccounts(accounts);
    const left = Math.max(0, CODE_MAX_ATTEMPTS - user.verifyAttempts);
    const msg = left > 0
      ? 'РќРµРІРµСЂРЅС‹Р№ РєРѕРґ. РћСЃС‚Р°Р»РѕСЃСЊ РїРѕРїС‹С‚РѕРє: ' + left + '.'
      : 'РќРµРІРµСЂРЅС‹Р№ РєРѕРґ. РџРѕРїС‹С‚РєРё Р·Р°РєРѕРЅС‡РёР»РёСЃСЊ вЂ” Р·Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№ РєРѕРґ.';
    return sendJson(res, 400, { ok: false, code: left > 0 ? 'INVALID_CODE' : 'TOO_MANY_ATTEMPTS', attemptsLeft: left, error: msg });
  }

  user.emailVerified = true;
  user.emailVerifiedAt = nowIso();
  user.verifyCodeHash = null;
  user.verifyCodeExpiresAt = null;
  user.verifyCodeSentAt = null;
  user.verifyAttempts = 0;
  recordLogin(req, user, body);
  linkLauncher(user, body);
  writeAccounts(accounts);
  const signed = signToken(user);
  console.log('[vanta-site] email verified:', maskEmail(user.email), body.client === 'launcher' ? '(launcher linked)' : '');
  audit(req, 'verify-email', { email: maskEmail(user.email), client: body.client === 'launcher' ? 'launcher' : 'web' });
  sendJson(res, 200, { ok: true, token: signed.token, expiresAt: signed.expiresAt, user: publicUser(user) });
}

async function handleResendCode(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const email = normalizeEmail(body.email);
  const emailBad = emailProblem(email);
  if (emailBad) return sendJson(res, 400, { ok: false, code: 'EMAIL_TYPO', error: emailBad.message, suggestion: emailBad.suggestion });
  const accounts = readAccounts();
  const user = accounts.find((u) => u.email === email);
  if (!user) return sendJson(res, 404, { ok: false, error: 'РђРєРєР°СѓРЅС‚ СЃ С‚Р°РєРѕР№ РїРѕС‡С‚РѕР№ РЅРµ РЅР°Р№РґРµРЅ.' });
  if (user.emailVerified) {
    return sendJson(res, 409, { ok: false, code: 'ALREADY_VERIFIED', error: 'РџРѕС‡С‚Р° СѓР¶Рµ РїРѕРґС‚РІРµСЂР¶РґРµРЅР° вЂ” РІРѕР№РґРё РІ Р°РєРєР°СѓРЅС‚.' });
  }
  if (user.verifyCodeSentAt && Date.now() - user.verifyCodeSentAt < CODE_RESEND_MS) {
    const wait = Math.ceil((CODE_RESEND_MS - (Date.now() - user.verifyCodeSentAt)) / 1000);
    return sendJson(res, 429, { ok: false, code: 'RESEND_COOLDOWN', retryAfter: wait, error: 'РќРѕРІС‹Р№ РєРѕРґ РјРѕР¶РЅРѕ Р·Р°РїСЂРѕСЃРёС‚СЊ С‡РµСЂРµР· ' + wait + ' СЃРµРє.' });
  }
  const code = beginVerification(user);
  writeAccounts(accounts);
  const mail = await sendCode(req, user, code);
  console.log('[vanta-site] verification code resent:', maskEmail(user.email));
  audit(req, 'code-resend', { email: maskEmail(user.email) });
  sendJson(res, 200, verificationPayload(user, code, mail));
}

async function handleLogin(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) return sendJson(res, 400, { ok: false, error: 'РЈРєР°Р¶Рё email Рё РїР°СЂРѕР»СЊ.' });
  const failKey = clientIpOf(req) + '|' + email;
  const blocked = loginBlockedFor(failKey);
  if (blocked > 0) {
    audit(req, 'login-blocked', { email: maskEmail(email) });
    return sendJson(res, 429, { ok: false, code: 'TOO_MANY_ATTEMPTS', retryAfterSeconds: blocked, error: 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ РїРѕРїС‹С‚РѕРє РІС…РѕРґР°. РџРѕРґРѕР¶РґРё ' + Math.ceil(blocked / 60) + ' РјРёРЅ.' });
  }
  const accounts = readAccounts();
  const user = accounts.find((u) => u.email === email);
  if (!user || !verifyPassword(password, user)) {
    loginFail(failKey);
    audit(req, 'login-failed', { email: maskEmail(email), known: !!user });
    return sendJson(res, 401, { ok: false, error: 'РќРµРІРµСЂРЅС‹Р№ email РёР»Рё РїР°СЂРѕР»СЊ.' });
  }
  loginOk(failKey);
  if (user.banned) {
    audit(req, 'login-banned', { email: maskEmail(email) });
    return sendJson(res, 403, {
      ok: false,
      code: 'ACCOUNT_BANNED',
      error: 'РђРєРєР°СѓРЅС‚ Р·Р°Р±Р»РѕРєРёСЂРѕРІР°РЅ' + (user.banned && user.banned.reason ? ': ' + user.banned.reason : '.'),
    });
  }
  if (!user.emailVerified) {
    user.emailVerified = true;
    user.emailVerifiedAt = nowIso();
    user.verifyCodeHash = null;
    user.verifyCodeExpiresAt = null;
  }
  recordLogin(req, user, body);
  const loginEntry = user.logins[0];
  linkLauncher(user, body);
  writeAccounts(accounts);
  const signed = signToken(user);
  notifyAdminLogin(user, loginEntry);
  console.log('[vanta-site] login:', maskEmail(user.email), body.client === 'launcher' ? '(launcher linked)' : '');
  audit(req, 'login', { email: maskEmail(user.email), client: body.client === 'launcher' ? 'launcher' : 'web' });
  sendJson(res, 200, { ok: true, token: signed.token, expiresAt: signed.expiresAt, user: publicUser(user) });
}

// ---------- РІС…РѕРґ С‡РµСЂРµР· Google (Google Identity Services, ID token) ----------
async function handleGoogleAuth(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const clientId = (process.env.VANTA_GOOGLE_CLIENT_ID || '').trim();
  if (!clientId) return sendJson(res, 503, { ok: false, code: 'GOOGLE_NOT_CONFIGURED', error: 'Р’С…РѕРґ С‡РµСЂРµР· Google РїРѕРєР° РЅРµ РЅР°СЃС‚СЂРѕРµРЅ.' });
  const credential = String(body.credential || '').trim();
  if (!credential) return sendJson(res, 400, { ok: false, error: 'Google РЅРµ РїСЂРёСЃР»Р°Р» РґР°РЅРЅС‹Рµ РІС…РѕРґР°.' });
  let info = null;
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
    if (r.ok) info = await r.json();
  } catch (err) { info = null; }
  if (!info) return sendJson(res, 401, { ok: false, error: 'РќРµ СѓРґР°Р»РѕСЃСЊ РїСЂРѕРІРµСЂРёС‚СЊ РІС…РѕРґ С‡РµСЂРµР· Google.' });
  if (String(info.aud || '') !== clientId) return sendJson(res, 401, { ok: false, error: 'Р’С…РѕРґ С‡РµСЂРµР· Google РЅРµ РґР»СЏ СЌС‚РѕРіРѕ СЃР°Р№С‚Р°.' });
  if (!(info.email_verified === true || info.email_verified === 'true')) {
    return sendJson(res, 403, { ok: false, error: 'РџРѕС‡С‚Р° Google РЅРµ РїРѕРґС‚РІРµСЂР¶РґРµРЅР°.' });
  }
  const email = normalizeEmail(info.email);
  if (!validEmail(email) || emailProblem(email)) return sendJson(res, 400, { ok: false, error: 'Google РЅРµ РїРµСЂРµРґР°Р» РєРѕСЂСЂРµРєС‚РЅСѓСЋ РїРѕС‡С‚Сѓ.' });

  const accounts = readAccounts();
  let user = accounts.find((u) => u.email === email);
  let created = false;
  if (!user) {
    const salt = crypto.randomBytes(16).toString('hex');
    user = {
      id: newId(),
      email,
      salt,
      passHash: hashPassword(crypto.randomBytes(32).toString('hex'), salt),
      plan: 'free',
      emailVerified: true,
      emailVerifiedAt: nowIso(),
      createdAt: nowIso(),
      lastLoginAt: null,
      launcherLinkedAt: null,
      launcherDevice: null,
      subscription: { active: false, expiresAt: null, lifetime: false, source: null, activatedAt: null },
      tokenEpoch: newTokenEpoch(),
      googleSub: String(info.sub || ''),
    };
    accounts.push(user);
    created = true;
  } else {
    if (!user.emailVerified) { user.emailVerified = true; user.emailVerifiedAt = nowIso(); }
    if (info.sub) user.googleSub = String(info.sub);
  }
  recordLogin(req, user, body);
  const loginEntry = user.logins[0];
  linkLauncher(user, body);
  writeAccounts(accounts);
  const signed = signToken(user);
  if (created) {
    console.log('[vanta-site] google register:', maskEmail(user.email));
    audit(req, 'google-register', { email: maskEmail(user.email) });
  } else {
    notifyAdminLogin(user, loginEntry);
  }
  console.log('[vanta-site] google login:', maskEmail(user.email));
  audit(req, 'google-login', { email: maskEmail(user.email) });
  sendJson(res, 200, { ok: true, token: signed.token, expiresAt: signed.expiresAt, user: publicUser(user), created });
}

// ---------- РІС…РѕРґ С‡РµСЂРµР· GitHub (OAuth 2.0, redirect flow) ----------
const GH_STATES = new Map();
const GH_STATE_TTL_MS = 10 * 60 * 1000;

function ghClientId() { return (process.env.VANTA_GITHUB_CLIENT_ID || '').trim(); }
function ghClientSecret() { return (process.env.VANTA_GITHUB_CLIENT_SECRET || '').trim(); }
function ghRedirectUri(req) { return publicUrlOf(req).replace(/\/+$/, '') + '/api/auth/github/callback'; }
function ghRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end();
}

function handleGitHubStart(req, res) {
  if (!ghClientId() || !ghClientSecret()) {
    return ghRedirect(res, '/?login_error=' + encodeURIComponent('Р’С…РѕРґ С‡РµСЂРµР· GitHub РїРѕРєР° РЅРµ РЅР°СЃС‚СЂРѕРµРЅ РЅР° СЃРµСЂРІРµСЂРµ.'));
  }
  const state = crypto.randomBytes(24).toString('hex');
  GH_STATES.set(state, { exp: Date.now() + GH_STATE_TTL_MS });
  if (GH_STATES.size > 2000) {
    const now = Date.now();
    for (const [k, v] of GH_STATES) if (!v || v.exp < now) GH_STATES.delete(k);
  }
  const u = new URL('https://github.com/login/oauth/authorize');
  u.searchParams.set('client_id', ghClientId());
  u.searchParams.set('redirect_uri', ghRedirectUri(req));
  u.searchParams.set('scope', 'read:user user:email');
  u.searchParams.set('state', state);
  u.searchParams.set('allow_signup', 'true');
  return ghRedirect(res, u.toString());
}

async function handleGitHubCallback(req, res, url) {
  const fail = (msg) => ghRedirect(res, '/?login_error=' + encodeURIComponent(msg));
  try {
    if (url.searchParams.get('error')) return fail('Р’С…РѕРґ С‡РµСЂРµР· GitHub РѕС‚РјРµРЅС‘РЅ.');
    const state = String(url.searchParams.get('state') || '');
    const saved = GH_STATES.get(state);
    GH_STATES.delete(state);
    if (!saved || saved.exp < Date.now()) return fail('РЎРµСЃСЃРёСЏ РІС…РѕРґР° С‡РµСЂРµР· GitHub РёСЃС‚РµРєР»Р°. РџРѕРїСЂРѕР±СѓР№ РµС‰С‘ СЂР°Р·.');
    const code = String(url.searchParams.get('code') || '');
    if (!code) return fail('GitHub РЅРµ РІС‹РґР°Р» РєРѕРґ РІС…РѕРґР°.');

    const tokRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'vanta-skins-site' },
      body: JSON.stringify({ client_id: ghClientId(), client_secret: ghClientSecret(), code, redirect_uri: ghRedirectUri(req) }),
    });
    const tokJson = await tokRes.json().catch(() => null);
    const accessToken = tokJson && tokJson.access_token;
    if (!accessToken) return fail('GitHub РЅРµ РїРѕРґС‚РІРµСЂРґРёР» РІС…РѕРґ.');

    const apiHeaders = { Authorization: 'Bearer ' + accessToken, Accept: 'application/vnd.github+json', 'User-Agent': 'vanta-skins-site' };
    const meRes = await fetch('https://api.github.com/user', { headers: apiHeaders });
    const meJson = meRes.ok ? await meRes.json().catch(() => null) : null;
    if (!meJson || !meJson.id) return fail('РќРµ СѓРґР°Р»РѕСЃСЊ РїРѕР»СѓС‡РёС‚СЊ РїСЂРѕС„РёР»СЊ GitHub.');

    let email = normalizeEmail(meJson.email || '');
    if (!email) {
      const emRes = await fetch('https://api.github.com/user/emails', { headers: apiHeaders });
      const list = emRes.ok ? await emRes.json().catch(() => null) : null;
      const arr = Array.isArray(list) ? list : [];
      const best = arr.find((e) => e && e.primary && e.verified) || arr.find((e) => e && e.verified);
      email = normalizeEmail((best && best.email) || '');
    }
    if (!validEmail(email) || emailProblem(email)) return fail('GitHub РЅРµ РїРµСЂРµРґР°Р» РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅСѓСЋ РїРѕС‡С‚Сѓ.');

    const accounts = readAccounts();
    let user = accounts.find((u) => u.email === email);
    let created = false;
    if (!user) {
      const salt = crypto.randomBytes(16).toString('hex');
      user = {
        id: newId(),
        email,
        salt,
        passHash: hashPassword(crypto.randomBytes(32).toString('hex'), salt),
        plan: 'free',
        emailVerified: true,
        emailVerifiedAt: nowIso(),
        createdAt: nowIso(),
        lastLoginAt: null,
        launcherLinkedAt: null,
        launcherDevice: null,
        subscription: { active: false, expiresAt: null, lifetime: false, source: null, activatedAt: null },
        tokenEpoch: newTokenEpoch(),
        githubSub: String(meJson.id),
        githubLogin: clean(meJson.login, 60) || null,
      };
      accounts.push(user);
      created = true;
    } else {
      if (!user.emailVerified) { user.emailVerified = true; user.emailVerifiedAt = nowIso(); }
      user.githubSub = String(meJson.id);
      if (meJson.login) user.githubLogin = clean(meJson.login, 60) || null;
    }
    recordLogin(req, user, { client: 'web' });
    writeAccounts(accounts);
    const signed = signToken(user);
    audit(req, created ? 'github-register' : 'github-login', { email: maskEmail(email) });
    console.log('[vanta-site] github ' + (created ? 'register' : 'login') + ': ' + maskEmail(email));
    return ghRedirect(res, '/?login_token=' + encodeURIComponent(signed.token));
  } catch (err) {
    console.error('[vanta-site] github oauth error:', err && err.message);
    return fail('РћС€РёР±РєР° РІС…РѕРґР° С‡РµСЂРµР· GitHub. РџРѕРїСЂРѕР±СѓР№ РµС‰С‘ СЂР°Р·.');
  }
}

// ---------- РїСЂРёРІСЏР·РєР° РЅРѕРІРѕР№ РїРѕС‡С‚С‹ Рё СЃРјРµРЅР° РїР°СЂРѕР»СЏ (РґР»СЏ РІРѕС€РµРґС€РёС…) ----------

function otherAccountWithEmail(accounts, email, exceptId) {
  return accounts.find((u) => u.email === email && u.id !== exceptId) || null;
}

async function sendChangeEmail(req, to, code, currentEmail, telegramChat) {
  try {
    return await sendVerificationEmail({
      to, code, publicUrl: publicUrlOf(req), dataDir: DATA_DIR,
      purpose: 'change-email', currentEmail, telegramChat,
    });
  } catch (err) {
    console.error('[vanta-site] mail error:', err.message);
    return { delivered: false, devMode: false, error: 'РќРµ СѓРґР°Р»РѕСЃСЊ РѕС‚РїСЂР°РІРёС‚СЊ РїРёСЃСЊРјРѕ: ' + err.message };
  }
}

async function handleChangeEmail(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });

  const password = typeof body.password === 'string' ? body.password : '';
  const newEmail = normalizeEmail(body.newEmail);
  if (!verifyPassword(password, user)) {
    return sendJson(res, 403, { ok: false, code: 'INVALID_PASSWORD', error: 'РќРµРІРµСЂРЅС‹Р№ РїР°СЂРѕР»СЊ.' });
  }
  const emailBad = emailProblem(newEmail);
  if (emailBad) return sendJson(res, 400, { ok: false, code: 'EMAIL_TYPO', error: emailBad.message, suggestion: emailBad.suggestion });
  if (newEmail === user.email) {
    return sendJson(res, 400, { ok: false, code: 'SAME_EMAIL', error: 'Р­С‚Р° РїРѕС‡С‚Р° СѓР¶Рµ РїСЂРёРІСЏР·Р°РЅР° Рє Р°РєРєР°СѓРЅС‚Сѓ.' });
  }
  if (otherAccountWithEmail(accounts, newEmail, user.id)) {
    return sendJson(res, 409, { ok: false, code: 'EMAIL_TAKEN', error: 'Р­С‚Р° РїРѕС‡С‚Р° СѓР¶Рµ РёСЃРїРѕР»СЊР·СѓРµС‚СЃСЏ РґСЂСѓРіРёРј Р°РєРєР°СѓРЅС‚РѕРј.' });
  }
  const prev = user.emailChange;
  if (prev && prev.sentAt && Date.now() - prev.sentAt < CODE_RESEND_MS) {
    const wait = Math.ceil((CODE_RESEND_MS - (Date.now() - prev.sentAt)) / 1000);
    return sendJson(res, 429, {
      ok: false, code: 'RESEND_COOLDOWN', retryAfter: wait,
      error: 'РљРѕРґ СѓР¶Рµ РѕС‚РїСЂР°РІР»РµРЅ. РџРѕРІС‚РѕСЂРёС‚СЊ РјРѕР¶РЅРѕ С‡РµСЂРµР· ' + wait + ' СЃРµРє.',
    });
  }

  const code = generateCode();
  user.emailChange = {
    newEmail,
    codeHash: hashCode(newEmail, code),
    expiresAt: Date.now() + CODE_TTL_MS,
    sentAt: Date.now(),
    attempts: 0,
  };
  writeAccounts(accounts);

  const mail = await sendChangeEmail(req, newEmail, code, user.email, user.telegram && user.telegram.chatId ? user.telegram.chatId : undefined);
  console.log('[vanta-site] email change requested:', maskEmail(user.email), '->', maskEmail(newEmail));
  audit(req, 'email-change-request', { email: maskEmail(user.email), to: maskEmail(newEmail) });
  const devMode = !!mail.devMode;
  const delivered = !!mail.delivered;
  const deliveryError = !delivered && !devMode ? (mail.error || 'РџРёСЃСЊРјРѕ РЅРµ РѕС‚РїСЂР°РІР»РµРЅРѕ.') : null;
  sendJson(res, 200, {
    ok: true,
    verificationRequired: true,
    email: newEmail,
    currentEmail: user.email,
    expiresInMinutes: Math.round(CODE_TTL_MS / 60000),
    resendAfterSeconds: Math.round(CODE_RESEND_MS / 1000),
    delivered,
    devMode,
    devCode: devMode ? code : undefined,
    deliveryError,
    message: devMode
      ? 'РџРѕС‡С‚Р° РЅРµ РЅР°СЃС‚СЂРѕРµРЅР° (Р»РѕРєР°Р»СЊРЅС‹Р№ СЂРµР¶РёРј). РљРѕРґ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ: ' + code
      : delivered
        ? 'РљРѕРґ РїРѕРґС‚РІРµСЂР¶РґРµРЅРёСЏ РѕС‚РїСЂР°РІР»РµРЅ РЅР° ' + newEmail + '.'
        : 'РќРµ СѓРґР°Р»РѕСЃСЊ РѕС‚РїСЂР°РІРёС‚СЊ РїРёСЃСЊРјРѕ: ' + deliveryError,
  });
}

async function handleConfirmEmail(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });

  const change = user.emailChange;
  if (!change || !change.codeHash) {
    return sendJson(res, 400, { ok: false, code: 'NO_PENDING_EMAIL', error: 'РќРµС‚ Р·Р°СЏРІРєРё РЅР° СЃРјРµРЅСѓ РїРѕС‡С‚С‹ вЂ” СЃРЅР°С‡Р°Р»Р° Р·Р°РїСЂРѕСЃРё РєРѕРґ.' });
  }
  const code = clean(body.code, 12).replace(/\D/g, '');
  if (code.length !== 6) return sendJson(res, 400, { ok: false, code: 'INVALID_CODE', error: 'Р’РІРµРґРё 6-Р·РЅР°С‡РЅС‹Р№ РєРѕРґ РёР· РїРёСЃСЊРјР°.' });
  if (Date.now() > (change.expiresAt || 0)) {
    return sendJson(res, 400, { ok: false, code: 'CODE_EXPIRED', error: 'РљРѕРґ РёСЃС‚С‘Рє вЂ” Р·Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№.' });
  }
  if (change.attempts >= CODE_MAX_ATTEMPTS) {
    return sendJson(res, 429, { ok: false, code: 'TOO_MANY_ATTEMPTS', error: 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ РїРѕРїС‹С‚РѕРє вЂ” Р·Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№ РєРѕРґ.' });
  }
  if (!sameHashHex(change.codeHash, hashCode(change.newEmail, code))) {
    change.attempts += 1;
    writeAccounts(accounts);
    const left = Math.max(0, CODE_MAX_ATTEMPTS - change.attempts);
    return sendJson(res, 400, {
      ok: false,
      code: left > 0 ? 'INVALID_CODE' : 'TOO_MANY_ATTEMPTS',
      attemptsLeft: left,
      error: left > 0 ? 'РќРµРІРµСЂРЅС‹Р№ РєРѕРґ. РћСЃС‚Р°Р»РѕСЃСЊ РїРѕРїС‹С‚РѕРє: ' + left + '.' : 'РќРµРІРµСЂРЅС‹Р№ РєРѕРґ. РџРѕРїС‹С‚РєРё Р·Р°РєРѕРЅС‡РёР»РёСЃСЊ вЂ” Р·Р°РїСЂРѕСЃРё РЅРѕРІС‹Р№ РєРѕРґ.',
    });
  }
  if (otherAccountWithEmail(accounts, change.newEmail, user.id)) {
    user.emailChange = null;
    writeAccounts(accounts);
    return sendJson(res, 409, { ok: false, code: 'EMAIL_TAKEN', error: 'Р­С‚Р° РїРѕС‡С‚Р° СѓР¶Рµ РёСЃРїРѕР»СЊР·СѓРµС‚СЃСЏ РґСЂСѓРіРёРј Р°РєРєР°СѓРЅС‚РѕРј.' });
  }

  user.email = change.newEmail;
  user.emailVerified = true;
  user.emailVerifiedAt = nowIso();
  user.emailChange = null;
  writeAccounts(accounts);
  const signed = signToken(user);
  console.log('[vanta-site] email changed:', maskEmail(change.newEmail));
  audit(req, 'email-changed', { email: maskEmail(change.newEmail) });
  sendJson(res, 200, {
    ok: true,
    token: signed.token,
    expiresAt: signed.expiresAt,
    user: publicUser(user),
    message: 'РџРѕС‡С‚Р° РїСЂРёРІСЏР·Р°РЅР° Рє Р°РєРєР°СѓРЅС‚Сѓ.',
  });
}

async function handleChangePassword(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });

  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  if (!verifyPassword(currentPassword, user)) {
    return sendJson(res, 403, { ok: false, code: 'INVALID_PASSWORD', error: 'РўРµРєСѓС‰РёР№ РїР°СЂРѕР»СЊ РЅРµРІРµСЂРЅС‹Р№.' });
  }
  if (newPassword.length < 6 || newPassword.length > 200) {
    return sendJson(res, 400, { ok: false, code: 'WEAK_PASSWORD', error: 'РќРѕРІС‹Р№ РїР°СЂРѕР»СЊ РґРѕР»Р¶РµРЅ Р±С‹С‚СЊ РѕС‚ 6 РґРѕ 200 СЃРёРјРІРѕР»РѕРІ.' });
  }
  const weakChange = passwordProblem(newPassword);
  if (weakChange) {
    return sendJson(res, 400, { ok: false, code: 'WEAK_PASSWORD', error: weakChange });
  }
  if (user.email && newPassword.toLowerCase().includes(String(user.email).split('@')[0].toLowerCase()) && String(user.email).split('@')[0].length >= 3) {
    return sendJson(res, 400, { ok: false, code: 'WEAK_PASSWORD', error: 'РџР°СЂРѕР»СЊ РЅРµ РґРѕР»Р¶РµРЅ СЃРѕРґРµСЂР¶Р°С‚СЊ С‡Р°СЃС‚СЊ РїРѕС‡С‚С‹ (Р»РѕРіРёРЅ).' });
  }
  if (newPassword === currentPassword) {
    return sendJson(res, 400, { ok: false, code: 'SAME_PASSWORD', error: 'РќРѕРІС‹Р№ РїР°СЂРѕР»СЊ СЃРѕРІРїР°РґР°РµС‚ СЃ С‚РµРєСѓС‰РёРј.' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  user.salt = salt;
  user.passHash = hashPassword(newPassword, salt);
  user.passwordChangedAt = nowIso();
  user.tokenEpoch = newTokenEpoch();
  writeAccounts(accounts);
  const signed = signToken(user);
  console.log('[vanta-site] password changed:', maskEmail(user.email));
  audit(req, 'password-changed', { email: maskEmail(user.email) });
  sendJson(res, 200, {
    ok: true,
    token: signed.token,
    expiresAt: signed.expiresAt,
    user: publicUser(user),
    message: 'РџР°СЂРѕР»СЊ РёР·РјРµРЅС‘РЅ. РћСЃС‚Р°Р»СЊРЅС‹Рµ СѓСЃС‚СЂРѕР№СЃС‚РІР° РІС‹С€Р»Рё РёР· Р°РєРєР°СѓРЅС‚Р°.',
  });
}

function handleLogout(req, res) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (user) {
    user.tokenEpoch = newTokenEpoch();
    writeAccounts(accounts);
    console.log('[vanta-site] logout:', maskEmail(user.email));
    audit(req, 'logout', { email: maskEmail(user.email) });
  }
  sendJson(res, 200, { ok: true });
}

function handleMe(req, res) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });
  sendJson(res, 200, { ok: true, user: publicUser(user) });
}

async function handleRedeem(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });
  const canonical = normalizeKey(body.key);
  if (canonical.length < 8) return sendJson(res, 400, { ok: false, code: 'INVALID_KEY', error: 'Р’РІРµРґРё РєР»СЋС‡ Р°РєС‚РёРІР°С†РёРё РІРёРґР° VANTA-XXXX-XXXX-XXXX-XXXX.' });
  const keys = readKeys();
  const keyRow = keys.find((k) => k && k.hash === hashKey(canonical));
  if (!keyRow) return sendJson(res, 404, { ok: false, code: 'KEY_NOT_FOUND', error: 'РљР»СЋС‡ РЅРµ РЅР°Р№РґРµРЅ. РџСЂРѕРІРµСЂСЊ СЂР°СЃРєР»Р°РґРєСѓ Рё СЃРёРјРІРѕР»С‹.' });
  if (keyRow.revoked) return sendJson(res, 410, { ok: false, code: 'KEY_REVOKED', error: 'РљР»СЋС‡ РѕС‚РѕР·РІР°РЅ.' });
  const usedBy = Array.isArray(keyRow.usedBy) ? keyRow.usedBy : (keyRow.usedBy = []);
  if (usedBy.some((x) => x.userId === user.id)) {
    return sendJson(res, 409, { ok: false, code: 'KEY_ALREADY_USED', error: 'Р­С‚РѕС‚ РєР»СЋС‡ СѓР¶Рµ Р°РєС‚РёРІРёСЂРѕРІР°РЅ С‚РІРѕРёРј Р°РєРєР°СѓРЅС‚РѕРј.' });
  }
  if (usedBy.length >= (Number(keyRow.maxUses) || 1)) {
    return sendJson(res, 409, { ok: false, code: 'KEY_USED', error: 'РљР»СЋС‡ СѓР¶Рµ РёСЃРїРѕР»СЊР·РѕРІР°РЅ.' });
  }
  applySubscription(user, { days: keyRow.days, lifetime: !!keyRow.lifetime, source: 'key', reference: keyRow.id || keyRow.prefix || 'key' });
  usedBy.push({ userId: user.id, email: user.email, at: nowIso() });
  keyRow.usedBy = usedBy;
  keyRow.uses = usedBy.length;
  writeKeys(keys);
  writeAccounts(accounts);
  console.log('[vanta-site] key redeemed by', maskEmail(user.email), '->', entitlementOf(user).label);
  audit(req, 'key-redeemed', { email: maskEmail(user.email), plan: entitlementOf(user).label });
  sendJson(res, 200, { ok: true, user: publicUser(user) });
}

async function handlePaymentWebhook(req, res) {
  const expected = (process.env.VANTA_PAYMENT_SECRET || '').trim();
  if (!expected) return sendJson(res, 503, { ok: false, error: 'РџСЂРёС‘Рј РїР»Р°С‚РµР¶РµР№ РЅРµ РЅР°СЃС‚СЂРѕРµРЅ (РЅРµС‚ VANTA_PAYMENT_SECRET).' });
  const provided = String(req.headers['x-vanta-payment-secret'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return sendJson(res, 401, { ok: false, error: 'РќРµРІРµСЂРЅС‹Р№ СЃРµРєСЂРµС‚ РїР»Р°С‚С‘Р¶РЅРѕРіРѕ webhook.' });
  }
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const email = normalizeEmail(body.email);
  const paymentId = clean(body.paymentId, 120);
  if (!validEmail(email)) return sendJson(res, 400, { ok: false, error: 'РЈРєР°Р¶Рё email РїРѕРєСѓРїР°С‚РµР»СЏ.' });
  if (!paymentId) return sendJson(res, 400, { ok: false, error: 'РЈРєР°Р¶Рё paymentId РїР»Р°С‚РµР¶Р°.' });

  const payments = readPayments();
  const seen = payments.find((p) => p && p.paymentId === paymentId);
  if (seen) {
    const accounts = readAccounts();
    const existingUser = accounts.find((u) => u.email === seen.email);
    return sendJson(res, 200, { ok: true, duplicate: true, user: existingUser ? publicUser(existingUser) : null });
  }
  const accounts = readAccounts();
  const user = accounts.find((u) => u.email === email);
  if (!user) return sendJson(res, 404, { ok: false, error: 'РђРєРєР°СѓРЅС‚ СЃ С‚Р°РєРѕР№ РїРѕС‡С‚РѕР№ РЅРµ РЅР°Р№РґРµРЅ. РЎРЅР°С‡Р°Р»Р° Р·Р°СЂРµРіРёСЃС‚СЂРёСЂСѓР№СЃСЏ РЅР° СЃР°Р№С‚Рµ.' });

  const lifetime = body.lifetime === true || body.plan === 'forever' || body.plan === 'ever';
  const days = Number(body.days);
  if (!lifetime && (!Number.isFinite(days) || days <= 0)) {
    return sendJson(res, 400, { ok: false, error: 'РЈРєР°Р¶Рё days (С‡РёСЃР»Рѕ РґРЅРµР№) РёР»Рё lifetime: true.' });
  }
  applySubscription(user, { days: Number.isFinite(days) ? days : undefined, lifetime, source: 'payment', reference: paymentId });
  writeAccounts(accounts);
  payments.push({ paymentId, email, days: lifetime ? null : days, lifetime, at: nowIso(), amount: body.amount == null ? null : body.amount });
  writePayments(payments);
  console.log('[vanta-site] payment applied:', paymentId, email, lifetime ? 'lifetime' : days + 'd');
  sendJson(res, 200, { ok: true, duplicate: false, user: publicUser(user) });
}

function handleSkinsKey(req, res) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РЎРµСЃСЃРёСЏ РёСЃС‚РµРєР»Р° вЂ” РІРѕР№РґРё СЃРЅРѕРІР°.' });
  const ent = entitlementOf(user);
  if (!ent.active) {
    return sendJson(res, 402, {
      ok: false,
      code: 'SUBSCRIPTION_REQUIRED',
      error: ent.expired
        ? 'РџРѕРґРїРёСЃРєР° Vanta Skins РёСЃС‚РµРєР»Р°. РџСЂРѕРґР»Рё РµС‘ РЅР° СЃР°Р№С‚Рµ РёР»Рё Р°РєС‚РёРІРёСЂСѓР№ РЅРѕРІС‹Р№ РєР»СЋС‡.'
        : 'РќСѓР¶РЅР° РїРѕРґРїРёСЃРєР° Vanta Skins. РћС„РѕСЂРјРё РµС‘ РЅР° СЃР°Р№С‚Рµ РёР»Рё Р°РєС‚РёРІРёСЂСѓР№ РєР»СЋС‡ Р°РєС‚РёРІР°С†РёРё.',
      user: publicUser(user),
    });
  }
  sendJson(res, 200, {
    ok: true,
    key: SKINS_KEY_HEX,
    algorithm: 'AES-256-CBC',
    expiresAt: ent.expiresAt,
    lifetime: ent.lifetime,
    user: publicUser(user),
  });
}

function handleDownload(req, res, which) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РќСѓР¶РЅРѕ РІРѕР№С‚Рё РІ РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅС‹Р№ Р°РєРєР°СѓРЅС‚.' });
  const ent = entitlementOf(user);
  if (!ent.active) {
    return sendJson(res, 402, {
      ok: false,
      code: 'SUBSCRIPTION_REQUIRED',
      error: ent.expired
        ? 'РџРѕРґРїРёСЃРєР° Vanta Skins РёСЃС‚РµРєР»Р° вЂ” РїСЂРѕРґР»Рё РґРѕСЃС‚СѓРї, С‡С‚РѕР±С‹ СЃРєР°С‡Р°С‚СЊ СѓСЃС‚Р°РЅРѕРІС‰РёРє.'
        : 'РЎРєР°С‡Р°С‚СЊ СѓСЃС‚Р°РЅРѕРІС‰РёРє РјРѕР¶РЅРѕ С‚РѕР»СЊРєРѕ СЃ Р°РєС‚РёРІРЅРѕР№ РїРѕРґРїРёСЃРєРѕР№ Vanta Skins. РћС„РѕСЂРјРё РґРѕСЃС‚СѓРї РёР»Рё Р°РєС‚РёРІРёСЂСѓР№ РєР»СЋС‡ Р°РєС‚РёРІР°С†РёРё.',
    });
  }
  const filePath = which === 'setup' ? SETUP_PATH : LAUNCHER_PATH;
  const fileName = which === 'setup' ? 'VantaSetup.exe' : 'VantaLauncher.exe';
  audit(req, 'download-' + which, { email: maskEmail(user.email), file: fileName });
  // РќР°СЂСѓР¶Сѓ РѕС‚РґР°С‘Рј РЅРµ РїРѕСЃС‚РѕСЏРЅРЅСѓСЋ СЃСЃС‹Р»РєСѓ РЅР° GitHub, Р° РѕРґРЅРѕСЂР°Р·РѕРІСѓСЋ СЃСЃС‹Р»РєСѓ РЅР°С€РµРіРѕ СЃРµСЂРІРµСЂР°:
  // Р¶РёРІС‘С‚ 10 РјРёРЅСѓС‚, РїСЂРёРІСЏР·Р°РЅР° Рє Р°РєРєР°СѓРЅС‚Сѓ Рё РµС‰С‘ СЂР°Р· РїСЂРѕРІРµСЂСЏРµС‚ РїРѕРґРїРёСЃРєСѓ РїСЂРё РІС‹РґР°С‡Рµ С„Р°Р№Р»Р°.
  const link = makeDownloadLink(req, which, user.email);
  const wantsJson = /[?&](?:format=json|json=1)/.test(req.url || '');
  if (wantsJson) return sendJson(res, 200, { ok: true, url: link, fileName });
  res.writeHead(302, { Location: link, 'Cache-Control': 'no-store' });
  res.end();
}

// РњРѕРґ Vanta Skins (jar) РґР»СЏ Р»Р°СѓРЅС‡РµСЂР°/Р·Р°РіСЂСѓР·С‡РёРєР° РЅР° Python: С‚РѕР»СЊРєРѕ Р°РєС‚РёРІРЅР°СЏ РїРѕРґРїРёСЃРєР°.
function handleSkinsJar(req, res) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РќСѓР¶РЅРѕ РІРѕР№С‚Рё РІ РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅС‹Р№ Р°РєРєР°СѓРЅС‚.' });
  const ent = entitlementOf(user);
  if (!ent.active) {
    return sendJson(res, 402, {
      ok: false,
      code: 'SUBSCRIPTION_REQUIRED',
      error: ent.expired
        ? 'РџРѕРґРїРёСЃРєР° Vanta Skins РёСЃС‚РµРєР»Р° вЂ” РїСЂРѕРґР»Рё РґРѕСЃС‚СѓРї, С‡С‚РѕР±С‹ РїРѕР»СѓС‡РёС‚СЊ РјРѕРґ.'
        : 'РњРѕРґ Vanta Skins РґРѕСЃС‚СѓРїРµРЅ С‚РѕР»СЊРєРѕ СЃ Р°РєС‚РёРІРЅРѕР№ РїРѕРґРїРёСЃРєРѕР№. РћС„РѕСЂРјРё РґРѕСЃС‚СѓРї РёР»Рё Р°РєС‚РёРІРёСЂСѓР№ РєР»СЋС‡ Р°РєС‚РёРІР°С†РёРё.',
    });
  }
  audit(req, 'download-mod', { email: maskEmail(user.email), file: SKINS_JAR_NAME });
  const link = makeDownloadLink(req, 'jar', user.email);
  res.writeHead(302, { Location: link, 'Cache-Control': 'no-store' });
  res.end();
}

// ---------- РѕРґРЅРѕСЂР°Р·РѕРІС‹Рµ СЃСЃС‹Р»РєРё РЅР° СЃРєР°С‡РёРІР°РЅРёРµ Р»Р°СѓРЅС‡РµСЂР°/РјРѕРґР° ----------
const downloadTickets = new Map();
const DOWNLOAD_TICKET_TTL_MS = 10 * 60 * 1000;
const DOWNLOAD_FILES = {
  setup: { name: 'VantaSetup.exe', env: 'VANTA_SETUP_URL', file: SETUP_PATH },
  launcher: { name: 'VantaLauncher.exe', env: 'VANTA_LAUNCHER_URL', file: LAUNCHER_PATH },
  jar: { name: SKINS_JAR_NAME, env: 'VANTA_SKINS_URL', file: SKINS_JAR_PATH },
};

// РЎСЃС‹Р»РєР° РїСЂРёРІСЏР·Р°РЅР° Рє Р°РєРєР°СѓРЅС‚Сѓ Рё РѕРґРЅРѕСЂР°Р·РѕРІР°СЏ: СЃРєРѕРїРёСЂРѕРІР°С‚СЊ РµС‘ Рё СЂР°Р·РґР°С‚СЊ РЅРµР»СЊР·СЏ.
function makeDownloadLink(req, kind, email) {
  const now = Date.now();
  for (const [k, v] of downloadTickets) if (v.exp < now) downloadTickets.delete(k);
  const id = crypto.randomBytes(18).toString('base64url');
  downloadTickets.set(id, { kind, email, exp: now + DOWNLOAD_TICKET_TTL_MS });
  return publicUrlOf(req) + '/api/download/file?t=' + encodeURIComponent(id);
}

async function handleDownloadFile(req, res, url) {
  const id = url.searchParams.get('t') || '';
  const ticket = downloadTickets.get(id);
  if (!ticket || ticket.exp < Date.now()) {
    return sendJson(res, 410, {
      ok: false, code: 'LINK_EXPIRED',
      error: 'РЎСЃС‹Р»РєР° РЅР° СЃРєР°С‡РёРІР°РЅРёРµ СѓСЃС‚Р°СЂРµР»Р°. РќР°Р¶РјРё В«РЎРєР°С‡Р°С‚СЊВ» РµС‰С‘ СЂР°Р·.',
    });
  }
  // РћРґРЅРѕСЂР°Р·РѕРІР°СЏ: РїРѕРІС‚РѕСЂРЅРѕ РїРѕ СЌС‚РѕР№ Р¶Рµ СЃСЃС‹Р»РєРµ С„Р°Р№Р» РЅРµ РѕС‚РґР°С‘С‚СЃСЏ.
  downloadTickets.delete(id);
  const info = DOWNLOAD_FILES[ticket.kind];
  if (!info) return sendJson(res, 404, { ok: false, error: 'РќРµРёР·РІРµСЃС‚РЅС‹Р№ С„Р°Р№Р».' });
  const user = readAccounts().find((u) => u.email === ticket.email);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РђРєРєР°СѓРЅС‚ РЅРµ РЅР°Р№РґРµРЅ.' });
  const ent = entitlementOf(user);
  if (!ent.active) {
    return sendJson(res, 402, {
      ok: false, code: 'SUBSCRIPTION_REQUIRED',
      error: 'РџРѕРґРїРёСЃРєР° Vanta Skins РЅРµР°РєС‚РёРІРЅР° вЂ” СЃРєР°С‡РёРІР°РЅРёРµ РЅРµРґРѕСЃС‚СѓРїРЅРѕ.',
    });
  }
  audit(req, 'download-' + ticket.kind, { email: maskEmail(user.email), file: info.name });
  const remote = (process.env[info.env] || '').trim();
  if (remote) {
    try {
      const upstream = await fetch(remote, { redirect: 'follow' });
      if (!upstream.ok || !upstream.body) throw new Error('HTTP ' + upstream.status);
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="' + info.name + '"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      const len = upstream.headers.get('content-length');
      if (len) headers['Content-Length'] = len;
      res.writeHead(200, headers);
      Readable.fromWeb(upstream.body).pipe(res);
      return;
    } catch (err) {
      console.error('[vanta-site] download proxy error:', err.message);
      return sendJson(res, 502, {
        ok: false,
        error: 'РќРµ СѓРґР°Р»РѕСЃСЊ РїРѕР»СѓС‡РёС‚СЊ С„Р°Р№Р». РџРѕРїСЂРѕР±СѓР№ РµС‰С‘ СЂР°Р· С‡РµСЂРµР· РјРёРЅСѓС‚Сѓ.',
      });
    }
  }
  if (!streamFile(res, info.file, info.name)) {
    sendJson(res, 503, { ok: false, error: 'Р¤Р°Р№Р» РµС‰С‘ РЅРµ СЃРѕР±СЂР°РЅ РЅР° СЃРµСЂРІРµСЂРµ.' });
  }
}

// ---------- admin API ----------

function makeActivationKey() {
  const groups = [];
  for (let g = 0; g < 4; g++) {
    let part = '';
    for (let i = 0; i < 4; i++) part += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
    groups.push(part);
  }
  return 'VANTA-' + groups.join('-');
}

async function handleAdminLogin(req, res) {
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');

  // Р’С…РѕРґ Р°РґРјРёРЅР°-Р°РєРєР°СѓРЅС‚Р°: РѕР±С‹С‡РЅР°СЏ РїРѕС‡С‚Р° Рё РїР°СЂРѕР»СЊ СЃР°Р№С‚Р°, РїСЂР°РІР° вЂ” РїРѕ СЃРїРёСЃРєСѓ admins.json.
  if (email) {
    const user = readAccounts().find((u) => u.email === email);
    if (!user || !user.emailVerified || !verifyPassword(password, user)) {
      audit(req, 'admin-login-failed', { email: maskEmail(email) });
      return sendJson(res, 401, { ok: false, code: 'ADMIN_BAD_PASSWORD', error: 'РќРµРІРµСЂРЅР°СЏ РїРѕС‡С‚Р° РёР»Рё РїР°СЂРѕР»СЊ.' });
    }
    if (!isAdminAccount(user)) {
      audit(req, 'admin-login-denied', { email: maskEmail(email) });
      return sendJson(res, 403, { ok: false, code: 'NOT_ADMIN', error: 'РЈ СЌС‚РѕРіРѕ Р°РєРєР°СѓРЅС‚Р° РЅРµС‚ РїСЂР°РІ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°.' });
    }
    const signed = signAdminToken(user);
    console.log('[vanta-site] admin login (account) ' + maskEmail(user.email));
    audit(req, 'admin-login', { email: maskEmail(user.email), kind: 'account' });
    return sendJson(res, 200, {
      ok: true, token: signed.token, expiresAt: signed.expiresAt,
      admin: { kind: 'account', email: user.email },
    });
  }

  if (!adminPasswordMatches(password)) {
    audit(req, 'admin-login-failed', { email: null });
    return sendJson(res, 401, { ok: false, code: 'ADMIN_BAD_PASSWORD', error: 'РќРµРІРµСЂРЅС‹Р№ РїР°СЂРѕР»СЊ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°.' });
  }
  const signed = signAdminToken(null);
  console.log('[vanta-site] admin login (password)');
  audit(req, 'admin-login', { email: null, kind: 'password' });
  sendJson(res, 200, { ok: true, token: signed.token, expiresAt: signed.expiresAt, admin: { kind: 'password', email: null } });
}

async function handleAdminAdmins(req, res) {
  const session = requireAdmin(req, res);
  if (!session) return;
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const value = clean(body.value || body.email || body.username, 254).toLowerCase();
  if (!value) return sendJson(res, 400, { ok: false, error: 'РЈРєР°Р¶Рё РЅРёРє РёР»Рё РїРѕС‡С‚Сѓ Р°РєРєР°СѓРЅС‚Р°.' });
  const list = readAdminList();
  if (body.action === 'add') {
    if (!list.some((a) => a.value === value)) list.push({ value, addedAt: nowIso() });
    writeAdminList(list);
    console.log('[vanta-site] admin list: + ' + maskName(value) + ' (' + (session.email ? maskEmail(session.email) : 'password') + ')');
    audit(req, 'admin-list-add', { target: maskName(value), by: session.email ? maskEmail(session.email) : 'master' });
    return sendJson(res, 200, { ok: true, admins: readAdminList(), message: 'Р”РѕСЃС‚СѓРї Рє Р°РґРјРёРЅРєРµ РІС‹РґР°РЅ: ' + value });
  }
  if (body.action === 'remove') {
    const next = list.filter((a) => a.value !== value);
    writeAdminList(next);
    console.log('[vanta-site] admin list: - ' + maskName(value) + ' (' + (session.email ? maskEmail(session.email) : 'password') + ')');
    audit(req, 'admin-list-remove', { target: maskName(value), by: session.email ? maskEmail(session.email) : 'master' });
    return sendJson(res, 200, { ok: true, admins: readAdminList(), message: 'Р”РѕСЃС‚СѓРї Рє Р°РґРјРёРЅРєРµ СЃРЅСЏС‚: ' + value });
  }
  return sendJson(res, 400, { ok: false, error: 'РќРµРёР·РІРµСЃС‚РЅРѕРµ РґРµР№СЃС‚РІРёРµ.' });
}

function handleAdminOverview(req, res) {
  const session = requireAdmin(req, res);
  if (!session) return;
  const accounts = readAccounts();
  const keys = readKeys();
  const scripts = readScripts();
  const usedCount = (k) => (Array.isArray(k.usedBy) ? k.usedBy.length : (Number(k.uses) || 0));
  sendJson(res, 200, {
    ok: true,
    now: nowIso(),
    me: { kind: session.kind, email: session.email || null },
    admins: readAdminList(),
    stats: {
      accounts: accounts.length,
      verified: accounts.filter((u) => u.emailVerified).length,
      subscribers: accounts.filter((u) => entitlementOf(u).active).length,
      banned: accounts.filter((u) => u.banned).length,
      keys: keys.length,
      keysUnused: keys.filter((k) => !k.revoked && usedCount(k) < (Number(k.maxUses) || 1)).length,
      scripts: scripts.length,
    },
    accounts: accounts
      .map((u) => {
        const pu = publicUser(u);
        return {
          id: pu.id,
          email: pu.email,
          emailVerified: pu.emailVerified,
          createdAt: pu.createdAt,
          lastLoginAt: pu.lastLoginAt,
          launcherLinkedAt: pu.launcherLinkedAt,
          launcherDevice: pu.launcherDevice,
          subscription: pu.subscription,
          banned: pu.banned,
          banReason: pu.banReason,
          bannedAt: pu.bannedAt,
          scripts: scripts.filter((s) => s.userId === u.id).length,
        };
      })
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
    keys: keys
      .map((k) => ({
        id: k.id,
        prefix: k.prefix,
        days: k.days,
        lifetime: !!k.lifetime,
        uses: usedCount(k),
        maxUses: Number(k.maxUses) || 1,
        revoked: !!k.revoked,
        note: k.note || null,
        createdAt: k.createdAt,
        usedBy: Array.isArray(k.usedBy) ? k.usedBy : [],
      }))
      .reverse(),
    scripts: scripts.slice(-50).reverse(),
  });
}

async function handleAdminSubscribe(req, res) {
  if (!requireAdmin(req, res)) return;
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const accounts = readAccounts();
  const email = normalizeEmail(body.email);
  const user = accounts.find((u) => u.email === email);
  if (!user) return sendJson(res, 404, { ok: false, error: 'РђРєРєР°СѓРЅС‚ СЃ С‚Р°РєРѕР№ РїРѕС‡С‚РѕР№ РЅРµ РЅР°Р№РґРµРЅ.' });
  if (body.action === 'unsubscribe') {
    const sub = Object.assign({}, user.subscription || {});
    sub.active = false;
    sub.lifetime = false;
    sub.expiresAt = new Date(Date.now() - 1000).toISOString();
    sub.source = 'admin';
    sub.lastActivatedAt = nowIso();
    user.subscription = sub;
    writeAccounts(accounts);
    return sendJson(res, 200, { ok: true, user: publicUser(user), message: 'РџРѕРґРїРёСЃРєР° СЃРЅСЏС‚Р°.' });
  }
  const lifetime = !!body.lifetime;
  const days = Math.max(1, Math.min(3650, Math.round(Number(body.days) || 30)));
  applySubscription(user, { days, lifetime, source: 'admin', reference: clean(body.reference || 'admin-panel', 120) });
  writeAccounts(accounts);
  console.log('[vanta-site] admin subscription:', maskEmail(email), '->', entitlementOf(user).label);
  audit(req, 'admin-subscription', { email: maskEmail(email), plan: entitlementOf(user).label });
  sendJson(res, 200, { ok: true, user: publicUser(user), message: 'РџРѕРґРїРёСЃРєР° РѕР±РЅРѕРІР»РµРЅР°: ' + entitlementOf(user).label });
}

async function handleAdminAccount(req, res) {
  const session = requireAdmin(req, res);
  if (!session) return;
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const accounts = readAccounts();
  const email = normalizeEmail(body.email);
  const idx = accounts.findIndex((u) => u.email === email);
  if (idx < 0) return sendJson(res, 404, { ok: false, error: 'РђРєРєР°СѓРЅС‚ РЅРµ РЅР°Р№РґРµРЅ.' });
  const user = accounts[idx];
  if (body.action === 'ban') {
    const reason = clean(body.reason, 200) || 'РЅР°СЂСѓС€РµРЅРёРµ РїСЂР°РІРёР»';
    user.banned = { at: nowIso(), by: session.email || 'master', reason };
    user.tokenEpoch = newTokenEpoch();
    writeAccounts(accounts);
    console.log('[vanta-site] admin banned account:', maskEmail(email));
    audit(req, 'admin-account-ban', { email: maskEmail(email), reason });
    return sendJson(res, 200, { ok: true, message: 'РђРєРєР°СѓРЅС‚ Р·Р°Р±Р°РЅРµРЅ: ' + email + ' (' + reason + '). РЎРµСЃСЃРёРё СЃР±СЂРѕС€РµРЅС‹.' });
  }
  if (body.action === 'unban') {
    user.banned = null;
    writeAccounts(accounts);
    audit(req, 'admin-account-unban', { email: maskEmail(email) });
    return sendJson(res, 200, { ok: true, message: 'РђРєРєР°СѓРЅС‚ СЂР°Р·Р±Р°РЅРµРЅ: ' + email });
  }
  if (body.action === 'revoke-sessions') {
    user.tokenEpoch = newTokenEpoch();
    writeAccounts(accounts);
    return sendJson(res, 200, { ok: true, message: 'РЎРµСЃСЃРёРё Р·Р°РІРµСЂС€РµРЅС‹ вЂ” РЅР° РІСЃРµС… СѓСЃС‚СЂРѕР№СЃС‚РІР°С… РЅСѓР¶РЅРѕ РІРѕР№С‚Рё Р·Р°РЅРѕРІРѕ.' });
  }
  if (body.action === 'delete') {
    accounts.splice(idx, 1);
    writeAccounts(accounts);
    console.log('[vanta-site] admin deleted account:', maskEmail(email));
  audit(req, 'admin-account-delete', { email: maskEmail(email) });
    return sendJson(res, 200, { ok: true, message: 'РђРєРєР°СѓРЅС‚ СѓРґР°Р»С‘РЅ.' });
  }
  sendJson(res, 400, { ok: false, error: 'РќРµРёР·РІРµСЃС‚РЅРѕРµ РґРµР№СЃС‚РІРёРµ.' });
}

async function handleAdminKeys(req, res) {
  if (!requireAdmin(req, res)) return;
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const count = Math.min(100, Math.max(1, Math.round(Number(body.count) || 1)));
  const maxUses = Math.min(1000, Math.max(1, Math.round(Number(body.uses) || 1)));
  const lifetime = !!body.lifetime;
  const days = Math.max(1, Math.min(3650, Math.round(Number(body.days) || 30)));
  const note = clean(body.note, 120) || null;
  const keys = readKeys();
  const created = [];
  for (let i = 0; i < count; i++) {
    const key = makeActivationKey();
    keys.push({
      id: crypto.randomBytes(8).toString('hex'),
      prefix: key.slice(0, 11),
      hash: hashKey(normalizeKey(key)),
      days: lifetime ? null : days,
      lifetime,
      maxUses,
      uses: 0,
      usedBy: [],
      revoked: false,
      createdAt: nowIso(),
      note,
    });
    created.push(key);
  }
  writeKeys(keys);
  console.log('[vanta-site] admin created keys:', created.length, lifetime ? '(lifetime)' : '(' + days + 'd)');
  audit(req, 'admin-keys-created', { count: created.length, lifetime: !!lifetime, days: lifetime ? null : days });
  sendJson(res, 200, { ok: true, keys: created, message: 'РЎРѕР·РґР°РЅРѕ РєР»СЋС‡РµР№: ' + created.length });
}

async function handleAdminRevokeKey(req, res) {
  if (!requireAdmin(req, res)) return;
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const keys = readKeys();
  const id = clean(body.id, 40);
  const prefix = clean(body.prefix, 40).toUpperCase();
  const row = keys.find((k) => (id && k.id === id) || (prefix && k.prefix === prefix));
  if (!row) return sendJson(res, 404, { ok: false, error: 'РљР»СЋС‡ РЅРµ РЅР°Р№РґРµРЅ.' });
  row.revoked = true;
  writeKeys(keys);
  sendJson(res, 200, { ok: true, message: 'РљР»СЋС‡ РѕС‚РѕР·РІР°РЅ.' });
}

async function handleAdminPassword(req, res) {
  if (!requireAdmin(req, res)) return;
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  if (!adminPasswordMatches(body.currentPassword)) {
    return sendJson(res, 403, { ok: false, error: 'РўРµРєСѓС‰РёР№ РїР°СЂРѕР»СЊ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР° РЅРµРІРµСЂРЅС‹Р№.' });
  }
  const next = typeof body.newPassword === 'string' ? body.newPassword : '';
  const weakAdmin = passwordProblem(next);
  if (weakAdmin) return sendJson(res, 400, { ok: false, code: 'WEAK_PASSWORD', error: 'РџР°СЂРѕР»СЊ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°: ' + weakAdmin });
  saveAdminPassword(next);
  console.log('[vanta-site] admin password changed');
  audit(req, 'admin-password-changed', {});
  sendJson(res, 200, { ok: true, message: 'РџР°СЂРѕР»СЊ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР° РёР·РјРµРЅС‘РЅ.' });
}

// РЈРґР°Р»РµРЅРёРµ РєР»СЋС‡Р° Р°РєС‚РёРІР°С†РёРё РёР· СЃРїРёСЃРєР° (Р±РµР·РІРѕР·РІСЂР°С‚РЅРѕ).
async function handleAdminDeleteKey(req, res) {
  if (!requireAdmin(req, res)) return;
  let body;
  try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
  const id = clean(body.id, 40);
  const prefix = clean(body.prefix, 40).toUpperCase();
  const keys = readKeys();
  const idx = keys.findIndex((k) => (id && k.id === id) || (prefix && k.prefix === prefix));
  if (idx < 0) return sendJson(res, 404, { ok: false, error: 'РљР»СЋС‡ РЅРµ РЅР°Р№РґРµРЅ.' });
  const [removed] = keys.splice(idx, 1);
  writeKeys(keys);
  console.log('[vanta-site] admin deleted key:', removed.prefix);
  audit(req, 'admin-key-deleted', { prefix: removed.prefix });
  sendJson(res, 200, { ok: true, message: 'РљР»СЋС‡ СѓРґР°Р»С‘РЅ.' });
}

// Р–СѓСЂРЅР°Р» СЃРѕР±С‹С‚РёР№ РІРёРґРёС‚ С‚РѕР»СЊРєРѕ РІР»Р°РґРµР»РµС† (РµРіРѕ Р°РєРєР°СѓРЅС‚ РІ СЃРїРёСЃРєРµ Р°РґРјРёРЅРѕРІ) вЂ”
// РѕСЃС‚Р°Р»СЊРЅС‹Рј Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°Рј РѕС‚РґР°С‘Рј 403.
const LOGS_OWNER_EMAILS = String(process.env.VANTA_LOGS_OWNER_EMAIL || 'magnij434@gmail.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function handleAdminLogs(req, res, url) {
  const session = requireAdmin(req, res);
  if (!session) return;
  if (session.kind === 'account' && session.email && LOGS_OWNER_EMAILS.indexOf(String(session.email).toLowerCase()) < 0) {
    return sendJson(res, 403, { ok: false, code: 'LOGS_FORBIDDEN', error: 'Р–СѓСЂРЅР°Р» СЃРѕР±С‹С‚РёР№ РґРѕСЃС‚СѓРїРµРЅ С‚РѕР»СЊРєРѕ РІР»Р°РґРµР»СЊС†Сѓ СЃР°Р№С‚Р°.' });
  }
  const limit = Number((url && url.searchParams && url.searchParams.get('limit')) || 200);
  const events = readAudit(limit);
  sendJson(res, 200, { ok: true, now: nowIso(), dir: LOG_DIR, count: events.length, events });
}

// РџСЂРѕРІРµСЂРєР° РїРѕС‡С‚РѕРІРѕРіРѕ РєР°РЅР°Р»Р°: РѕС‚РїСЂР°РІР»СЏРµС‚ РїРёСЃСЊРјРѕ РІР»Р°РґРµР»СЊС†Сѓ Рё РіРѕРІРѕСЂРёС‚, РєР°РєРёРј РєР°РЅР°Р»РѕРј СѓС€Р»Рѕ.
async function handleAdminMailTest(req, res) {
  const session = requireAdmin(req, res);
  if (!session) return;
  const api = mailApiConfig();
  const out = await sendNoticeEmail({
    to: ADMIN_NOTIFY_TO,
    subject: 'Vanta Skins В· РїСЂРѕРІРµСЂРєР° РїРѕС‡С‚С‹',
    text: 'Р­С‚Рѕ С‚РµСЃС‚РѕРІРѕРµ РїРёСЃСЊРјРѕ СЃ СЃР°Р№С‚Р° Vanta Skins.\nР’СЂРµРјСЏ: ' + nowIso() + '\nРљР°РЅР°Р»: ' + (api.key ? api.provider + ' (HTTPS)' : 'SMTP') + '\nР•СЃР»Рё С‚С‹ СЌС‚Рѕ С‡РёС‚Р°РµС€СЊ вЂ” РїРѕС‡С‚Р° СЂР°Р±РѕС‚Р°РµС‚.',
    dataDir: DATA_DIR,
  });
  sendJson(res, 200, {
    ok: !!out.delivered,
    delivered: !!out.delivered,
    channel: api.key ? api.provider : 'smtp',
    error: out.error || null,
    devMode: !!out.devMode,
    to: ADMIN_NOTIFY_TO,
  });
}

// ---------- РЅР°СЃС‚СЂРѕР№РєРё РїРѕС‡С‚С‹ РёР· Р°РґРјРёРЅРєРё (data/mail.json) ----------
const MAIL_CFG_FILE = path.join(DATA_DIR, 'mail.json');
const MAIL_ENV_MAP = {
  host: 'VANTA_SMTP_HOST', port: 'VANTA_SMTP_PORT', secure: 'VANTA_SMTP_SECURE',
  user: 'VANTA_SMTP_USER', pass: 'VANTA_SMTP_PASS', from: 'VANTA_SMTP_FROM',
  notifyEmail: 'VANTA_ADMIN_NOTIFY_EMAIL',
  provider: 'VANTA_MAIL_PROVIDER', apiKey: 'VANTA_MAIL_API_KEY', apiFrom: 'VANTA_MAIL_FROM',
};
function readMailCfgFile() {
  try {
    if (!fs.existsSync(MAIL_CFG_FILE)) return {};
    return JSON.parse(fs.readFileSync(MAIL_CFG_FILE, 'utf8')) || {};
  } catch (err) { return {}; }
}
function applyMailCfgToEnv(cfg) {
  for (const key of Object.keys(MAIL_ENV_MAP)) {
    if (cfg[key] != null && cfg[key] !== '') process.env[MAIL_ENV_MAP[key]] = String(cfg[key]);
  }
}
function maskSecret(v) {
  const s = String(v || '');
  if (!s) return '';
  return s.length <= 8 ? 'вЂўвЂўвЂўвЂў' : s.slice(0, 4) + 'вЂўвЂўвЂўвЂў' + s.slice(-4);
}
function mailConfigState() {
  const cfg = readMailCfgFile();
  const api = mailApiConfig();
  return {
    provider: (cfg.provider || api.provider || 'brevo'),
    from: cfg.apiFrom || cfg.from || api.from || '',
    hasKey: !!api.key,
    keyCount: (api.keys || []).length,
    keyMask: maskSecret(api.key),
    source: cfg.apiKey || cfg.host || cfg.pass ? 'site' : (api.key || process.env.VANTA_SMTP_HOST ? 'env' : 'none'),
    notifyEmail: ADMIN_NOTIFY_TO,
  };
}
async function handleAdminMailConfig(req, res) {
  const session = requireAdmin(req, res);
  if (!session) return;
  if (req.method === 'GET') return sendJson(res, 200, { ok: true, mail: mailConfigState(), channel: mailConfigState().hasKey ? (mailConfigState().provider) : 'none' });

  const body = await readJson(req);
  if (!body) return;
  const cfg = readMailCfgFile();
  if (body.clear) {
    delete cfg.apiKey; delete cfg.provider; delete cfg.apiFrom;
    delete cfg.host; delete cfg.port; delete cfg.secure; delete cfg.user; delete cfg.pass;
    writeJsonAtomic(MAIL_CFG_FILE, cfg);
    for (const k of Object.keys(MAIL_ENV_MAP)) delete process.env[MAIL_ENV_MAP[k]];
    audit(req, 'admin-mail-config', { action: 'clear' });
    return sendJson(res, 200, { ok: true, mail: mailConfigState(), message: 'РќР°СЃС‚СЂРѕР№РєРё РїРѕС‡С‚С‹ РѕС‡РёС‰РµРЅС‹.' });
  }
  const provider = String(body.provider || cfg.provider || 'brevo').toLowerCase();
  if (['brevo', 'resend'].indexOf(provider) < 0) return sendJson(res, 400, { ok: false, error: 'РџСЂРѕРІР°Р№РґРµСЂ: brevo РёР»Рё resend.' });
  const key = String(body.apiKey || '').trim();
  const from = String(body.from || '').trim();
  if (from && !EMAIL_RE.test(extractMailAddress(from))) return sendJson(res, 400, { ok: false, error: 'РџРѕС‡С‚Р° РѕС‚РїСЂР°РІРёС‚РµР»СЏ СѓРєР°Р·Р°РЅР° РЅРµРІРµСЂРЅРѕ.' });
  if (key) cfg.apiKey = key;
  cfg.provider = provider;
  if (from) cfg.apiFrom = from;
  writeJsonAtomic(MAIL_CFG_FILE, cfg);
  applyMailCfgToEnv(cfg);
  audit(req, 'admin-mail-config', { action: 'save', provider, hasKey: !!cfg.apiKey });
  sendJson(res, 200, { ok: true, mail: mailConfigState(), message: 'РќР°СЃС‚СЂРѕР№РєРё РїРѕС‡С‚С‹ СЃРѕС…СЂР°РЅРµРЅС‹.' });
}
function extractMailAddress(v) {
  const m = /<([^>]+)>/.exec(String(v || ''));
  return (m ? m[1] : String(v || '')).trim();
}

// ---------- РїРµСЂСЃРѕРЅР°Р»СЊРЅС‹Р№ Р·Р°С€РёС„СЂРѕРІР°РЅРЅС‹Р№ Python-СЃРєСЂРёРїС‚ ----------

function randomIdent(prefix) {
  const abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let s = prefix || '_';
  const len = 4 + crypto.randomInt(4);
  for (let i = 0; i < len; i++) s += abc[crypto.randomInt(abc.length)];
  return s;
}

// РЎРѕР±РёСЂР°РµС‚ РќРћР’Р«Р™ С„Р°Р№Р» РЅР° РєР°Р¶РґСѓСЋ Р·Р°РіСЂСѓР·РєСѓ: СЃРІРѕР№ РєР»СЋС‡, СЃРІРѕСЏ РґР»РёРЅР° РєР»СЋС‡Р°, СЃРІРѕСЏ СЃС‚РµРїРµРЅСЊ СЃР¶Р°С‚РёСЏ,
// РѕРґРёРЅ РёР»Рё РґРІР° РїСЂРѕС…РѕРґР° zlib, 3вЂ“6 С€РёС„СЂРѕРІР°РЅРЅС‹С… РєСѓСЃРєРѕРІ РІ СЃР»СѓС‡Р°Р№РЅРѕРј РїРѕСЂСЏРґРєРµ, hex РёР»Рё base64
// Рё РѕРґРёРЅ РёР· С‚СЂС‘С… СЃРїРѕСЃРѕР±РѕРІ XOR вЂ” РїРѕСЌС‚РѕРјСѓ РґРІР° СЃРєСЂРёРїС‚Р° РѕРґРЅРѕРіРѕ Р°РєРєР°СѓРЅС‚Р° РЅРµ РїРѕС…РѕР¶Рё РґСЂСѓРі РЅР° РґСЂСѓРіР°.
function buildEncryptedLoader(req, user) {
  const source = fs.readFileSync(LOADER_PATH, 'utf8');
  const site = publicUrlOf(req);
  const scriptId = crypto.randomBytes(6).toString('hex');
  // Р’ СЃРєСЂРёРїС‚ РІС€РёРІР°РµС‚СЃСЏ Р°РґСЂРµСЃ СЃР°Р№С‚Р°, СЃ РєРѕС‚РѕСЂРѕРіРѕ РµРіРѕ СЃРєР°С‡Р°Р»Рё (РёР»Рё Р±РѕРµРІРѕР№ Р°РґСЂРµСЃ РёР· РєРѕРЅСЃС‚Р°РЅС‚С‹/РїРµСЂРµРјРµРЅРЅРѕР№).
  let code = source.split(DEFAULT_SITE_URL).join(site).split('http://localhost:5088').join(site);
  code += '\n# Vanta Skins loader В· ' + user.email + ' В· ' + scriptId + ' В· ' + nowIso() + '\n';

  const passes = crypto.randomInt(2) === 0 ? 1 : 2;
  let packed = zlib.deflateSync(Buffer.from(code, 'utf8'), { level: 1 + crypto.randomInt(9) });
  if (passes === 2) packed = zlib.deflateSync(packed, { level: 2 + crypto.randomInt(8) });

  const keyLen = 16 + crypto.randomInt(49);               // 16..64 Р±Р°Р№С‚Р°
  const key = crypto.randomBytes(keyLen);
  const stream = crypto.createHash('shake256', { outputLength: packed.length }).update(key).digest();
  const cipher = Buffer.alloc(packed.length);
  for (let i = 0; i < packed.length; i++) cipher[i] = packed[i] ^ stream[i];

  const encoding = crypto.randomInt(2) === 0 ? 'hex' : 'base64';
  const chunkCount = 3 + crypto.randomInt(4);             // 3..6 С‡Р°СЃС‚РµР№
  const chunkSize = Math.ceil(cipher.length / chunkCount);
  const parts = [];
  for (let i = 0, at = 0; at < cipher.length; i++, at += chunkSize) {
    const slice = cipher.subarray(at, Math.min(at + chunkSize, cipher.length));
    parts.push({ i, text: encoding === 'hex' ? slice.toString('hex') : slice.toString('base64') });
  }
  for (let i = parts.length - 1; i > 0; i--) {             // РїРµСЂРµРјРµС€РёРІР°РµРј РїРѕСЂСЏРґРѕРє С‡Р°СЃС‚РµР№
    const j = crypto.randomInt(i + 1);
    const tmp = parts[i]; parts[i] = parts[j]; parts[j] = tmp;
  }

  const b64 = randomIdent('_b'), hs = randomIdent('_h'), zl = randomIdent('_z');
  const k = randomIdent('_k'), p = randomIdent('_p'), d = randomIdent('_d');
  const i1 = randomIdent('_i'), t1 = randomIdent('_t'), s = randomIdent('_s');
  const r = randomIdent('_r'), j1 = randomIdent('_j'), o = randomIdent('_o');
  const a1 = randomIdent('_a'), b1 = randomIdent('_b');

  const decode = encoding === 'hex' ? 'bytes.fromhex(' + t1 + ')' : b64 + '.b64decode(' + t1 + ')';
  const xorStyle = crypto.randomInt(3);
  const lines = [
    '#!/usr/bin/env python3',
    '# Vanta Skins loader В· ' + scriptId,
    '',
    'import base64 as ' + b64 + ', hashlib as ' + hs + ', zlib as ' + zl,
    k + ' = bytes.fromhex("' + key.toString('hex') + '")',
    p + ' = [' + parts.map((x) => '(' + x.i + ', "' + x.text + '")').join(', ') + ']',
    d + ' = bytearray()',
    'for ' + i1 + ', ' + t1 + ' in sorted(' + p + '):',
    '    ' + d + ' += ' + decode,
    s + ' = ' + hs + '.shake_256(' + k + ').digest(len(' + d + '))',
  ];
  if (xorStyle === 0) {
    lines.push(r + ' = bytes(' + a1 + ' ^ ' + b1 + ' for ' + a1 + ', ' + b1 + ' in zip(' + d + ', ' + s + '))');
  } else if (xorStyle === 1) {
    lines.push(r + ' = bytes(map(lambda ' + a1 + ': ' + a1 + '[0] ^ ' + a1 + '[1], zip(' + d + ', ' + s + ')))');
  } else {
    lines.push(
      r + ' = bytearray(len(' + d + '))',
      'for ' + j1 + ' in range(len(' + d + ')):',
      '    ' + r + '[' + j1 + '] = ' + d + '[' + j1 + '] ^ ' + s + '[' + j1 + ']',
    );
  }
  const unzip = passes === 2 ? zl + '.decompress(' + zl + '.decompress(' + r + '))' : zl + '.decompress(' + r + ')';
  lines.push(
    o + ' = ' + unzip,
    'exec(compile(' + o + ', "vanta_loader.py", "exec"), {"__name__": "__main__"})',
  );

  // РќРµРјРЅРѕРіРѕ В«РјСѓСЃРѕСЂР°В» РґР»СЏ РЅРµРїРѕС…РѕР¶РµСЃС‚Рё С„Р°Р№Р»РѕРІ.
  if (crypto.randomInt(2) === 0) {
    lines.splice(1, 0, '# ' + crypto.randomBytes(6 + crypto.randomInt(12)).toString('hex'));
  }

  const variant = 'zlib' + passes + '-' + encoding + '-c' + parts.length + '-xor' + xorStyle;
  return { code: lines.join('\n') + '\n', scriptId, variant };
}

function handleDownloadScript(req, res) {
  const accounts = readAccounts();
  const user = verifyToken(bearer(req), accounts);
  if (!user) return sendJson(res, 401, { ok: false, error: 'РќСѓР¶РЅРѕ РІРѕР№С‚Рё РІ РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅС‹Р№ Р°РєРєР°СѓРЅС‚.' });
  const ent = entitlementOf(user);
  if (!ent.active) {
    return sendJson(res, 402, {
      ok: false,
      code: 'SUBSCRIPTION_REQUIRED',
      error: ent.expired
        ? 'РџРѕРґРїРёСЃРєР° Vanta Skins РёСЃС‚РµРєР»Р° вЂ” РїСЂРѕРґР»Рё РґРѕСЃС‚СѓРї, С‡С‚РѕР±С‹ РїРѕР»СѓС‡РёС‚СЊ СЃРєСЂРёРїС‚.'
        : 'РЎРєСЂРёРїС‚-Р·Р°РіСЂСѓР·С‡РёРє РґРѕСЃС‚СѓРїРµРЅ С‚РѕР»СЊРєРѕ СЃ Р°РєС‚РёРІРЅРѕР№ РїРѕРґРїРёСЃРєРѕР№ Vanta Skins.',
    });
  }
  if (!fs.existsSync(LOADER_PATH)) {
    return sendJson(res, 503, { ok: false, error: 'Р—Р°РіСЂСѓР·С‡РёРє РµС‰С‘ РЅРµ СѓСЃС‚Р°РЅРѕРІР»РµРЅ РЅР° СЃРµСЂРІРµСЂРµ.' });
  }
  let made;
  try {
    made = buildEncryptedLoader(req, user);
  } catch (err) {
    console.error('[vanta-site] script build error:', err);
    return sendJson(res, 500, { ok: false, error: 'РќРµ СѓРґР°Р»РѕСЃСЊ СЃРѕР±СЂР°С‚СЊ СЃРєСЂРёРїС‚.' });
  }
  const fileName = 'vanta_skins_' + crypto.randomBytes(4).toString('hex') + '.py';
  const scripts = readScripts();
  scripts.push({ id: made.scriptId, userId: user.id, email: user.email, fileName, issuedAt: nowIso(), variant: made.variant });
  writeScripts(scripts.slice(-1000));
  console.log('[vanta-site] script issued:', maskEmail(user.email), fileName, made.variant);
  audit(req, 'script-issued', { email: maskEmail(user.email), file: fileName, variant: made.variant });
  const buf = Buffer.from(made.code, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/x-python; charset=utf-8',
    'Content-Length': buf.length,
    'Content-Disposition': 'attachment; filename="' + fileName + '"',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
}

// ---------- Р·Р°С‰РёС‚Р° РѕС‚ С„Р»СѓРґР° / DoS (token bucket + С‡С‘СЂРЅС‹Р№ СЃРїРёСЃРѕРє) ----------
const GUARD = {
  ipCapacity: 120, ipWindowMs: 10000,
  authCapacity: 24, authWindowMs: 60000,
  globalCapacity: 2500, globalWindowMs: 10000,
  maxInflight: 320,
  strikeLimit: 24, strikeWindowMs: 600000,
  banMs: 900000,
  ip: new Map(), auth: new Map(), global: new Map(), strikes: new Map(), banned: new Map(),
  inflight: 0,
  lastSweep: Date.now(),
  blockedTotal: 0,
};
const GUARD_AUTH_PATHS = [
  '/api/login', '/api/register', '/api/verify-email', '/api/resend-code',
  '/api/auth/', '/api/admin/login', '/api/account/password', '/api/admin/password',
  '/api/redeem', '/api/telegram/link', '/api/download/',
];
const GUARD_FREE_PATHS = ['/api/health'];

function guardBucket(map, key, capacity, windowMs) {
  const now = Date.now();
  let b = map.get(key);
  if (!b) { b = { tokens: capacity, ts: now }; map.set(key, b); }
  else {
    const add = (now - b.ts) * (capacity / windowMs);
    if (add > 0) b.tokens = Math.min(capacity, b.tokens + add);
    b.ts = now;
  }
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

function guardSweep() {
  const now = Date.now();
  if (now - GUARD.lastSweep < 60000) return;
  GUARD.lastSweep = now;
  for (const m of [GUARD.ip, GUARD.auth, GUARD.strikes]) {
    if (m.size < 3000) continue;
    for (const [k, v] of m) if (!v || now - (v.ts || 0) > 600000) m.delete(k);
  }
  for (const [k, v] of GUARD.banned) if (!v || v < now) GUARD.banned.delete(k);
}

function guardVerdict(req) {
  const path = String(req.url || '').split('?')[0];
  if (GUARD_FREE_PATHS.indexOf(path) >= 0) return { allow: true };
  const now = Date.now();
  const ip = clientIpOf(req);
  const until = GUARD.banned.get(ip);
  if (until) {
    if (until > now) return { allow: false, status: 429, message: 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ Р·Р°РїСЂРѕСЃРѕРІ. РџРѕРїСЂРѕР±СѓР№ РїРѕР·Р¶Рµ.' };
    GUARD.banned.delete(ip);
  }
  if (GUARD.inflight >= GUARD.maxInflight) {
    return { allow: false, status: 503, message: 'РЎРµСЂРІРµСЂ РїРµСЂРµРіСЂСѓР¶РµРЅ. РџРѕРїСЂРѕР±СѓР№ С‡РµСЂРµР· РЅРµСЃРєРѕР»СЊРєРѕ СЃРµРєСѓРЅРґ.' };
  }
  guardSweep();
  const sensitive = GUARD_AUTH_PATHS.some((p) => path.startsWith(p));
  if (!guardBucket(GUARD.ip, ip, GUARD.ipCapacity, GUARD.ipWindowMs)) {
    guardStrike(ip);
    return { allow: false, status: 429, message: 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ Р·Р°РїСЂРѕСЃРѕРІ. РќРµРјРЅРѕРіРѕ РїРѕРґРѕР¶РґРё.' };
  }
  if (sensitive && !guardBucket(GUARD.auth, ip, GUARD.authCapacity, GUARD.authWindowMs)) {
    guardStrike(ip, 3);
    return { allow: false, status: 429, message: 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ РїРѕРїС‹С‚РѕРє. РџРѕРїСЂРѕР±СѓР№ С‡РµСЂРµР· РјРёРЅСѓС‚Сѓ.' };
  }
  if (!guardBucket(GUARD.global, 'global', GUARD.globalCapacity, GUARD.globalWindowMs)) {
    return { allow: false, status: 503, message: 'РЎР°Р№С‚ РїРѕРґ РЅР°РіСЂСѓР·РєРѕР№. РџРѕРїСЂРѕР±СѓР№ С‡РµСЂРµР· РЅРµСЃРєРѕР»СЊРєРѕ СЃРµРєСѓРЅРґ.' };
  }
  GUARD.inflight += 1;
  return { allow: true };
}

function guardStrike(ip, weight) {
  const now = Date.now();
  let s = GUARD.strikes.get(ip);
  if (!s || now - (s.ts || 0) > GUARD.strikeWindowMs) s = { n: 0, ts: now };
  s.n += (weight || 1);
  s.ts = now;
  GUARD.strikes.set(ip, s);
  if (s.n >= GUARD.strikeLimit && !GUARD.banned.get(ip)) {
    GUARD.banned.set(ip, now + GUARD.banMs);
    GUARD.strikes.delete(ip);
    GUARD.blockedTotal += 1;
    try { audit(null, 'guard-ban', { ip, minutes: Math.round(GUARD.banMs / 60000) }); } catch (e) {}
  }
}

function guardDeny(req, res, verdict) {
  GUARD.blockedTotal += 1;
  try {
    res.writeHead(verdict.status || 429, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '30',
      'Connection': 'close',
    });
    res.end(JSON.stringify({ ok: false, code: 'RATE_LIMITED', error: verdict.message || 'РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ Р·Р°РїСЂРѕСЃРѕРІ.' }));
  } catch (e) { try { req.destroy(); } catch (e2) {} }
}

// ---------- server ----------
// ---------- Р»РѕРІСѓС€РєР° РґР»СЏ РєСЂСЏРєРµСЂРѕРІ ----------
const TROLL_FILE = path.join(PUBLIC_DIR, 'troll.html');
let trollCache = null;

function crackerProbe(pathname, rawUrl) {
  const p = String(pathname || '').toLowerCase();
  const raw = String(rawUrl || '').toLowerCase();
  if (/(^|[\/\\])\.\.([\/\\]|$)|%2e%2e|%252e/.test(raw)) return true;
  if (/(^|\/)\.(env|git|svn|hg|ssh|aws|npmrc|htpasswd|htaccess|ds_store)/.test(p)) return true;
  if (/\/(wp-admin|wp-login|wp-content|xmlrpc|phpmyadmin|pma|adminer|myadmin|shell|webshell|c99|r57|wso|backdoor|vendor\/phpunit)/.test(p)) return true;
  if (/(^|\/)(server|app|index|main|config|settings|package|package-lock|tsconfig|credentials|secrets|secret|backup|dump|db|database|site|loader|vanta_loader|accounts|keys)\.(js|mjs|cjs|ts|json|py|bak|old|orig|sql|zip|rar|tar|gz|yml|yaml|txt|log|env)/.test(p)) return true;
  if (/\.(sql|bak|backup|old|orig|swp|swo|zip|rar|7z|tar|gz|env|ini|conf|log)$/.test(p)) return true;
  if (/\/(etc\/passwd|etc\/shadow|proc\/self\/environ|windows\/win\.ini)/.test(p)) return true;
  if (/(view-source|[?&]source|source=|__debug|__source|phpinfo)/.test(raw)) return true;
  if (p === '/api' || p === '/api/' || p === '/.git') return true;
  return false;
}

function sendTrollPage(req, res, method) {
  try {
    if (!trollCache) trollCache = fs.readFileSync(TROLL_FILE);
    try { audit(req, 'cracker-probe', { path: String(req.url || '').slice(0, 180) }); } catch (e) {}
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': trollCache.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(method === 'HEAD' ? undefined : trollCache);
  } catch (err) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('С‚С‹ С‚СѓРїРѕР№ РєСЂСЏРєРµСЂ :)');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);
  const method = (req.method || 'GET').toUpperCase();

  const verdict = guardVerdict(req);
  if (!verdict.allow) return guardDeny(req, res, verdict);
  let inflightDone = false;
  const inflightRelease = () => {
    if (inflightDone) return;
    inflightDone = true;
    GUARD.inflight = Math.max(0, GUARD.inflight - 1);
  };
  res.on('close', inflightRelease);
  res.on('finish', inflightRelease);

  if (pathname.startsWith('/api/')) {
    cors(res);
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    try {
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'vanta-skins-site', time: nowIso(), emailMode: (process.env.VANTA_SMTP_HOST || '').trim() ? 'smtp' : 'dev' });
      }
      if (pathname === '/api/captcha' && method === 'GET') {
        const c = makeCaptcha();
        return sendJson(res, 200, { ok: true, id: c.id, click: true });
      }
      if (pathname === '/api/captcha' && method === 'POST') {
        let body;
        try { body = await readJson(req); } catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }); }
        if (!clickCaptcha(body && body.id)) {
          return sendJson(res, 400, { ok: false, code: 'CAPTCHA', error: 'РџСЂРѕРІРµСЂРєР° СѓСЃС‚Р°СЂРµР»Р°. РќР°Р¶РјРё РЅР° РіР°Р»РѕС‡РєСѓ РµС‰С‘ СЂР°Р·.' });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/config' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          googleClientId: (process.env.VANTA_GOOGLE_CLIENT_ID || '').trim(),
          githubEnabled: !!(ghClientId() && ghClientSecret()),
          telegramEnabled: !!tgBot,
        });
      }
      if (pathname === '/api/auth/google' && method === 'POST') return await handleGoogleAuth(req, res);
      if (pathname === '/api/auth/github/start' && method === 'GET') return handleGitHubStart(req, res);
      if (pathname === '/api/auth/github/callback' && method === 'GET') return await handleGitHubCallback(req, res, url);
      if (pathname === '/api/register' && method === 'POST') return await handleRegister(req, res);
      if (pathname === '/api/verify-email' && method === 'POST') return await handleVerifyEmail(req, res);
      if (pathname === '/api/resend-code' && method === 'POST') return await handleResendCode(req, res);
      if (pathname === '/api/login' && method === 'POST') return await handleLogin(req, res);
      if (pathname === '/api/me' && method === 'GET') return handleMe(req, res);
      if (pathname === '/api/account/email' && method === 'POST') return await handleChangeEmail(req, res);
      if (pathname === '/api/account/confirm-email' && method === 'POST') return await handleConfirmEmail(req, res);
      if (pathname === '/api/account/password' && method === 'POST') return await handleChangePassword(req, res);
      if (pathname === '/api/logout' && method === 'POST') return handleLogout(req, res);
if (pathname === '/api/telegram/link' && method === 'POST') return await handleTelegramLink(req, res);
if (pathname === '/api/telegram/unlink' && method === 'POST') return await handleTelegramUnlink(req, res);
      if (pathname === '/api/redeem' && method === 'POST') return await handleRedeem(req, res);
      if (pathname === '/api/vanta-skins/key' && method === 'GET') return handleSkinsKey(req, res);
      if (pathname === '/api/vanta-skins/jar' && method === 'GET') return handleSkinsJar(req, res);
      if (pathname === '/api/payments/webhook' && method === 'POST') return await handlePaymentWebhook(req, res);
      if (pathname === '/api/download/launcher' && method === 'GET') return handleDownload(req, res, 'launcher');
      if (pathname === '/api/download/setup' && method === 'GET') return handleDownload(req, res, 'setup');
      if (pathname === '/api/download/script' && method === 'GET') return handleDownloadScript(req, res);
      if (pathname === '/api/download/file' && method === 'GET') return await handleDownloadFile(req, res, url);
      if (pathname === '/api/admin/login' && method === 'POST') return await handleAdminLogin(req, res);
      if (pathname === '/api/admin/admins' && method === 'POST') return await handleAdminAdmins(req, res);
      if (pathname === '/api/admin/overview' && method === 'GET') return handleAdminOverview(req, res);
      if (pathname === '/api/admin/subscribe' && method === 'POST') return await handleAdminSubscribe(req, res);
      if (pathname === '/api/admin/account' && method === 'POST') return await handleAdminAccount(req, res);
      if (pathname === '/api/admin/keys' && method === 'POST') return await handleAdminKeys(req, res);
      if (pathname === '/api/admin/key/revoke' && method === 'POST') return await handleAdminRevokeKey(req, res);
      if (pathname === '/api/admin/key/delete' && method === 'POST') return await handleAdminDeleteKey(req, res);
      if (pathname === '/api/admin/password' && method === 'POST') return await handleAdminPassword(req, res);
      if (pathname === '/api/admin/logs' && method === 'GET') return handleAdminLogs(req, res, url);
  if (pathname === '/api/admin/mail/test' && method === 'POST') return await handleAdminMailTest(req, res);
  if (pathname === '/api/admin/mail' && method === 'GET') return await handleAdminMailConfig(req, res);
  if (pathname === '/api/admin/mail' && method === 'POST') return await handleAdminMailConfig(req, res);
      return sendJson(res, 404, { ok: false, error: 'РќРµРёР·РІРµСЃС‚РЅС‹Р№ РјРµС‚РѕРґ API.' });
    } catch (err) {
      console.error('[vanta-site] api error:', err);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Р’РЅСѓС‚СЂРµРЅРЅСЏСЏ РѕС€РёР±РєР° СЃРµСЂРІРµСЂР°.' });
      else res.end();
      return;
    }
  }

  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  // Р›РѕРІСѓС€РєР° РґР»СЏ В«РєСЂСЏРєРµСЂРѕРІВ»: С‚РєРЅСѓС‚ РІ РёСЃС…РѕРґРЅРёРєРё, Р±СЌРєР°РїС‹, .git вЂ” РїРѕР»СѓС‡РёС‚ С€СѓС‚РѕС‡РЅСѓСЋ СЃС‚СЂР°РЅРёС†Сѓ.
  if (crackerProbe(pathname, req.url)) return sendTrollPage(req, res, method);
  if (pathname === '/' || pathname === '/index.html') {
    try {
      const data = fs.readFileSync(INDEX_FILE);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(method === 'HEAD' ? undefined : data);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('public/index.html not found. Run: node tools/make-site.mjs');
    }
    return;
  }
  if (pathname === '/vanta-all.html' || pathname === '/all' || pathname === '/site') {
    try {
      const data = fs.readFileSync(path.join(PUBLIC_DIR, 'vanta-all.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(method === 'HEAD' ? undefined : data);
    } catch (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('public/vanta-all.html not found. Run: node tools/make-one-page.mjs');
    }
    return;
  }
  if (pathname === '/idle' || pathname === '/idle/' || pathname === '/idle.html' || pathname === '/python') {
    res.writeHead(302, { Location: '/#idle', 'Cache-Control': 'no-cache' });
    res.end();
    return;
  }
  if (pathname === '/profile' || pathname === '/profile/' || pathname === '/profile.html' || pathname === '/account') {
    try {
      const data = fs.readFileSync(path.join(PUBLIC_DIR, 'profile.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(method === 'HEAD' ? undefined : data);
    } catch (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('public/profile.html not found');
    }
    return;
  }
  if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html') {
    try {
      const data = fs.readFileSync(ADMIN_HTML);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(method === 'HEAD' ? undefined : data);
    } catch (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('public/admin.html not found');
    }
    return;
  }
  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

// РќР° С…РѕСЃС‚РёРЅРіРµ РґРёСЃРє РјРѕР¶РµС‚ СЃС‚РёСЂР°С‚СЊСЃСЏ: РїРµСЂРµРґ РїРµСЂРІС‹Рј Р·Р°РїСЂРѕСЃРѕРј Р·Р°Р±РёСЂР°РµРј РґР°РЅРЅС‹Рµ РёР· GitHub.
const datasync = require('./datasync');
const canListen = (message) => {
  console.log('[vanta-site] Vanta Skins site: http://localhost:' + PORT);
  console.log('[vanta-site] sync: ' + (datasync.enabled ? 'GitHub (' + (process.env.VANTA_DATA_REPO || '') + ')' : 'off'));
};
(async () => {
  try { await datasync.pull(); } catch (err) { console.error('[vanta-site] sync pull error:', err.message); }
  server.requestTimeout = 25000;
  server.headersTimeout = 12000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 100;
  server.listen(PORT, HOST, () => {
  canListen();
  initAdmin();
  console.log('[vanta-site] data dir: ' + DATA_DIR);
  console.log('[vanta-site] email: ' + ((process.env.VANTA_SMTP_HOST || '').trim() ? 'SMTP ' + process.env.VANTA_SMTP_HOST : 'DEV mode (no VANTA_SMTP_HOST -> data/outbox)'));
  console.log('[vanta-site] telegram bot: ' + ((process.env.VANTA_TG_TOKEN || '').trim() ? 'ON' + ((process.env.VANTA_TG_CHAT || '').trim() ? ' chat ' + process.env.VANTA_TG_CHAT : ' (chat id РїРѕРґС…РІР°С‚РёС‚СЃСЏ РёР· СЃРѕРѕР±С‰РµРЅРёСЏ Р±РѕС‚Сѓ)') : 'off'));
  console.log('[vanta-site] skins key file: ' + SKINS_KEY_FILE + ' (sha256 fingerprint ' + crypto.createHash('sha256').update(Buffer.from(SKINS_KEY_HEX, 'hex')).digest('hex').slice(0, 12) + ')');
  console.log('[vanta-site] launcher: ' + LAUNCHER_PATH + (fs.existsSync(LAUNCHER_PATH) ? ' (OK)' : ' (NOT BUILT YET)'));
  if (startTelegramBot()) console.log('[vanta-site] telegram bot polling started');
  });
})();

process.on('SIGINT', () => { server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
