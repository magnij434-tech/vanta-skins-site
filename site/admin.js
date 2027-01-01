// Vanta Skins admin CLI (zero dependencies).
// Works on the same JSON files as server.js; the server re-reads accounts on every request,
// so it is safe to run while the site server is running.
//
// Usage:
//   node admin.js list
//   node admin.js create-key [--days 30 | --lifetime] [--uses 1] [--note "..."]
//   node admin.js keys
//   node admin.js revoke-key <id>
//   node admin.js grant <email> [--days 30 | --lifetime]
//   node admin.js revoke <email>
//   node admin.js verify <email>
//
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA_DIR = process.env.VANTA_SITE_DATA || path.join(ROOT, 'data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const KEYS_FILE = path.join(DATA_DIR, 'keys.json');
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DAY_MS = 24 * 60 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

function readArray(file) {
  try {
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.error('Cannot read ' + file + ': ' + err.message);
    process.exit(1);
  }
}
function writeArray(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function nowIso() { return new Date().toISOString(); }
function newId() { return crypto.randomBytes(8).toString('hex'); }
function normalizeAccount(u) {
  if (!u || typeof u !== 'object') return null;
  if (typeof u.emailVerified !== 'boolean') u.emailVerified = true;
  if (!u.subscription || typeof u.subscription !== 'object') {
    u.subscription = { active: false, expiresAt: null, lifetime: false, source: null, activatedAt: null };
  }
  return u;
}
function readAccounts() { return readArray(ACCOUNTS_FILE).map(normalizeAccount).filter(Boolean); }
function writeAccounts(list) { writeArray(ACCOUNTS_FILE, list); }
function readKeys() { return readArray(KEYS_FILE); }
function writeKeys(list) { writeArray(KEYS_FILE, list); }

function entitlementOf(u) {
  const sub = u && u.subscription;
  if (!sub || !sub.active) return { active: false, expired: false, lifetime: false, expiresAt: null, label: 'нет подписки' };
  if (sub.lifetime) return { active: true, expired: false, lifetime: true, expiresAt: null, label: 'навсегда' };
  const ms = sub.expiresAt ? Date.parse(sub.expiresAt) : NaN;
  if (!Number.isFinite(ms) || ms <= Date.now()) return { active: false, expired: true, lifetime: false, expiresAt: sub.expiresAt, label: 'истекла ' + fmt(sub.expiresAt) };
  return { active: true, expired: false, lifetime: false, expiresAt: sub.expiresAt, label: 'активна до ' + fmt(sub.expiresAt) };
}
function fmt(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function applySubscription(user, opts) {
  const now = Date.now();
  const sub = user.subscription && typeof user.subscription === 'object'
    ? user.subscription
    : { active: false, expiresAt: null, lifetime: false, source: null, activatedAt: null };
  const currentActive = entitlementOf(user).active;
  if (currentActive && sub.lifetime) {
    sub.lastActivatedAt = nowIso();
    user.subscription = sub;
    user.plan = 'skins';
    return;
  }
  if (opts.lifetime) {
    sub.active = true;
    sub.lifetime = true;
    sub.expiresAt = null;
  } else {
    const currentMs = currentActive && sub.expiresAt ? Date.parse(sub.expiresAt) : 0;
    const base = Number.isFinite(currentMs) ? Math.max(now, currentMs) : now;
    sub.active = true;
    sub.lifetime = false;
    sub.expiresAt = new Date(base + Math.max(1, opts.days || 30) * DAY_MS).toISOString();
  }
  if (!sub.activatedAt) sub.activatedAt = nowIso();
  sub.lastActivatedAt = nowIso();
  sub.source = opts.source || 'admin';
  user.subscription = sub;
  user.plan = 'skins';
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--lifetime') { flags.lifetime = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = args[i + 1];
      if (val == null || val.startsWith('--')) throw new Error('Missing value for --' + key);
      flags[key] = val;
      i++;
      continue;
    }
    rest.push(a);
  }
  return { flags, rest };
}
function parsePeriod(flags, defaultDays) {
  if (flags.lifetime) return { lifetime: true, days: null };
  if (flags.days != null) {
    const d = Number(flags.days);
    if (!Number.isFinite(d) || d <= 0) throw new Error('--days must be a positive number');
    return { lifetime: false, days: Math.round(d) };
  }
  if (defaultDays == null) throw new Error('Specify --days N or --lifetime');
  return { lifetime: false, days: defaultDays };
}

function randomKey() {
  const chars = [];
  for (let i = 0; i < 16; i++) chars.push(KEY_ALPHABET[crypto.randomInt(0, KEY_ALPHABET.length)]);
  return 'VANTA-' + chars.slice(0, 4).join('') + '-' + chars.slice(4, 8).join('') + '-' + chars.slice(8, 12).join('') + '-' + chars.slice(12, 16).join('');
}
function hashKey(canonical) {
  return crypto.createHash('sha256').update('vanta-key:' + canonical).digest('hex');
}

function cmdList() {
  const accounts = readAccounts();
  if (!accounts.length) { console.log('No accounts.'); return; }
  console.log('EMAIL | VERIFIED | SUBSCRIPTION | LAUNCHER');
  for (const u of accounts) {
    const ent = entitlementOf(u);
    const linked = u.launcherLinkedAt ? ('linked ' + fmt(u.launcherLinkedAt) + (u.launcherDevice ? ' (' + u.launcherDevice + ')' : '')) : 'not linked';
    console.log([u.email, u.emailVerified ? 'yes' : 'NO', ent.label, linked].join(' | '));
  }
}

function cmdCreateKey(args) {
  const { flags } = parseFlags(args);
  const period = parsePeriod(flags, 30);
  const uses = flags.uses != null ? Math.max(1, Math.round(Number(flags.uses))) : 1;
  if (!Number.isFinite(uses)) throw new Error('--uses must be a number');
  const plain = randomKey();
  const canonical = plain.replace(/[^A-Z0-9]/g, '');
  const keys = readKeys();
  const row = {
    id: newId(),
    prefix: plain.slice(0, 10),
    hash: hashKey(canonical),
    days: period.lifetime ? null : period.days,
    lifetime: period.lifetime,
    maxUses: uses,
    uses: 0,
    usedBy: [],
    revoked: false,
    createdAt: nowIso(),
    note: flags.note ? String(flags.note).slice(0, 200) : null,
  };
  keys.push(row);
  writeKeys(keys);
  console.log('Key created (id ' + row.id + ', ' + (row.lifetime ? 'lifetime' : row.days + ' days') + ', uses ' + uses + '):');
  console.log('');
  console.log('  ' + plain);
  console.log('');
  console.log('Give it to the buyer. Only its hash is stored; the key cannot be recovered later.');
}

function cmdKeys() {
  const keys = readKeys();
  if (!keys.length) { console.log('No keys.'); return; }
  for (const k of keys) {
    const used = Array.isArray(k.usedBy) ? k.usedBy : [];
    console.log([
      k.id, k.prefix + '…', k.revoked ? 'REVOKED' : 'active',
      (k.lifetime ? 'lifetime' : (k.days + 'd')), used.length + '/' + (k.maxUses || 1),
      used.map((x) => x.email).join(','), k.note || ''
    ].join(' | '));
  }
}

function cmdRevokeKey(args) {
  const id = args[0];
  if (!id) throw new Error('Usage: node admin.js revoke-key <id>');
  const keys = readKeys();
  const row = keys.find((k) => k && (k.id === id || k.prefix === id));
  if (!row) throw new Error('Key not found: ' + id);
  row.revoked = true;
  row.revokedAt = nowIso();
  writeKeys(keys);
  console.log('Key revoked: ' + row.id + ' (' + row.prefix + '…)');
}

function cmdGrant(args) {
  const { flags, rest } = parseFlags(args);
  const email = (rest[0] || '').trim().toLowerCase();
  if (!email) throw new Error('Usage: node admin.js grant <email> [--days N | --lifetime]');
  const period = parsePeriod(flags, 30);
  const accounts = readAccounts();
  const user = accounts.find((u) => u.email === email);
  if (!user) throw new Error('Account not found: ' + email);
  applySubscription(user, { days: period.days, lifetime: period.lifetime, source: 'admin' });
  writeAccounts(accounts);
  console.log('Subscription updated for ' + email + ': ' + entitlementOf(user).label);
}

function cmdRevoke(args) {
  const email = (args[0] || '').trim().toLowerCase();
  if (!email) throw new Error('Usage: node admin.js revoke <email>');
  const accounts = readAccounts();
  const user = accounts.find((u) => u.email === email);
  if (!user) throw new Error('Account not found: ' + email);
  user.subscription = Object.assign({}, user.subscription, { active: false, expiresAt: null, lifetime: false });
  user.plan = 'free';
  writeAccounts(accounts);
  console.log('Subscription revoked for ' + email + '.');
}

function cmdVerify(args) {
  const email = (args[0] || '').trim().toLowerCase();
  if (!email) throw new Error('Usage: node admin.js verify <email>');
  const accounts = readAccounts();
  const user = accounts.find((u) => u.email === email);
  if (!user) throw new Error('Account not found: ' + email);
  user.emailVerified = true;
  user.emailVerifiedAt = user.emailVerifiedAt || nowIso();
  user.verifyCodeHash = null;
  user.verifyCodeExpiresAt = null;
  user.verifyCodeSentAt = null;
  user.verifyAttempts = 0;
  writeAccounts(accounts);
  console.log('Email marked verified for ' + email + '.');
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'list': cmdList(); break;
    case 'create-key': cmdCreateKey(args); break;
    case 'keys': cmdKeys(); break;
    case 'revoke-key': cmdRevokeKey(args); break;
    case 'grant': cmdGrant(args); break;
    case 'revoke': cmdRevoke(args); break;
    case 'verify': cmdVerify(args); break;
    default:
      console.log('Vanta Skins admin CLI');
      console.log('  node admin.js list');
      console.log('  node admin.js create-key [--days 30 | --lifetime] [--uses 1] [--note "..."]');
      console.log('  node admin.js keys');
      console.log('  node admin.js revoke-key <id>');
      console.log('  node admin.js grant <email> [--days 30 | --lifetime]');
      console.log('  node admin.js revoke <email>');
      console.log('  node admin.js verify <email>');
      process.exitCode = cmd ? 1 : 0;
  }
}
try { main(); } catch (err) { console.error('Error: ' + err.message); process.exitCode = 1; }
