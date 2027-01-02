'use strict';
// ---------------------------------------------------------------------------
// email-code.cjs — коды подтверждения почты при регистрации Vanta Skins.
//
// Модуль самодостаточный и не требует PostgreSQL: аккаунты на этом сайте лежат
// в JSON (data/accounts.json), поэтому коды хранятся рядом — в
// data/email-codes.json. Код: 6 цифр, живёт 15 минут, даётся 5 попыток,
// после успешного ввода удаляется (одноразовый). В базе лежит только HMAC
// от кода, сам код нигде не сохраняется.
//
// Подключение (server.js):
//   const emailCodes = require('./email-code.cjs');
//   const STORE = { dataDir: DATA_DIR };
//   emailCodes.initEmailCodes(STORE);                      // один раз при старте
//   const sent = await emailCodes.sendEmailCode(STORE, user.id, user.email);
//   const ok = await emailCodes.verifyEmailCode(STORE, user.id, user.email, code, confirmAccount);
//
// Отправка письма: Resend HTTPS (RESEND_API_KEY + EMAIL_FROM), а если их нет —
// обычный почтовый слой сайта (mailer.js: Brevo/Resend/SMTP) и в крайнем
// случае локальный режим (письмо в data/outbox, код возвращается в devCode).
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');
const { randomInt, randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const { sendVerificationEmail } = require('./mailer.js');

const CODE_TTL_MS = 15 * 60 * 1000;   // код живёт 15 минут
const CODE_RESEND_MS = 60 * 1000;     // новый код — не чаще раза в минуту
const CODE_MAX_ATTEMPTS = 5;          // 5 попыток ввода

// --- хранилище: обычный JSON-файл рядом с аккаунтами ------------------------

function storeFile(store) {
  const dir = (store && store.dataDir) || process.env.VANTA_SITE_DATA || path.join(__dirname, 'data');
  return path.join(dir, 'email-codes.json');
}

function readState(store) {
  const file = storeFile(store);
  let state = null;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { state = null; }
  if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
  if (!state.codes || typeof state.codes !== 'object' || Array.isArray(state.codes)) state.codes = {};
  if (typeof state.secret !== 'string' || state.secret.length < 32) {
    state.secret = randomBytes(32).toString('hex');
    writeState(store, state);
  }
  return state;
}

function writeState(store, state) {
  const file = storeFile(store);
  try {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('[vanta-email-code] не удалось сохранить коды:', err.message);
  }
}

// Секрет для HMAC: EMAIL_CODE_SECRET из окружения, иначе VANTA_SECRET сервера,
// иначе случайный секрет, который лежит в том же файле.
function secretOf(state) {
  return (process.env.EMAIL_CODE_SECRET || '').trim()
    || (process.env.VANTA_SECRET || '').trim()
    || state.secret;
}

// Выкидываем просроченные коды, чтобы файл не пух.
function prune(state, now) {
  let changed = false;
  for (const id of Object.keys(state.codes)) {
    const rec = state.codes[id];
    if (!rec || typeof rec !== 'object' || !(now - Number(rec.issuedAt || 0) < CODE_TTL_MS)) {
      delete state.codes[id];
      changed = true;
    }
  }
  return changed;
}

// --- код -------------------------------------------------------------------

function codeHash(secret, registrationId, email, code) {
  return createHmac('sha256', secret)
    .update(JSON.stringify([String(registrationId), String(email), String(code)]))
    .digest('hex');
}

function sameHash(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
}

// Один раз при запуске сервера: создаёт файл кодов, если его ещё нет.
async function initEmailCodes(store) {
  const state = readState(store);
  prune(state, Date.now());
  writeState(store, state);
  return true;
}

// Отправляет письмо с кодом. Возвращает { delivered, devMode, devCode?, via }.
// Бросает Error, если код запрошен слишком часто или письмо не ушло.
async function sendEmailCode(store, registrationId, email) {
  const id = String(registrationId || '').trim();
  const addr = String(email || '').trim().toLowerCase();
  if (!id || !addr) throw new Error('Не указан аккаунт для кода подтверждения.');

  const now = Date.now();
  const state = readState(store);
  prune(state, now);

  const prev = state.codes[id];
  if (prev && now - Number(prev.issuedAt || 0) < CODE_RESEND_MS) {
    const wait = Math.ceil((CODE_RESEND_MS - (now - Number(prev.issuedAt || 0))) / 1000);
    const err = new Error('Новый код можно запросить через ' + wait + ' сек.');
    err.code = 'RESEND_COOLDOWN';
    err.retryAfter = wait;
    throw err;
  }

  const code = randomInt(0, 1000000).toString().padStart(6, '0');
  const hash = codeHash(secretOf(state), id, addr, code);
  state.codes[id] = { email: addr, codeHash: hash, issuedAt: now, attemptsLeft: CODE_MAX_ATTEMPTS };
  writeState(store, state);

  let mail = null;
  try {
    mail = await sendVerificationEmail({
      to: addr,
      code,
      publicUrl: (process.env.VANTA_SITE_PUBLIC_URL || process.env.VANTA_SITE_URL || 'https://vanta-skins.onrender.com'),
      dataDir: (store && store.dataDir) || undefined,
    });
  } catch (err) {
    console.error('[vanta-email-code] ошибка отправки:', err.message);
    mail = { delivered: false, devMode: false, error: err.message };
  }

  if (!mail || !mail.delivered) {
    // В локальном режиме (почта не настроена) код остаётся рабочим и отдаётся
    // вызывающему как devCode; если почта настроена, но письмо не ушло — код убираем.
    if (!mail || !mail.devMode) {
      const fresh = readState(store);
      const rec = fresh.codes[id];
      if (rec && rec.codeHash === hash) {
        delete fresh.codes[id];
        writeState(store, fresh);
      }
      const err = new Error('Не удалось отправить письмо. Запроси код ещё раз.');
      err.cause = mail && mail.error ? mail.error : undefined;
      throw err;
    }
  }

  return {
    delivered: !!(mail && mail.delivered),
    devMode: !!(mail && mail.devMode),
    devCode: mail && mail.devMode ? code : undefined,
    via: (mail && mail.via) || { email: false },
    error: mail && mail.error ? mail.error : undefined,
  };
}

// Проверяет код: не больше 5 попыток, только в течение 15 минут, только один раз.
// confirmAccount(registrationId, email) — то, что нужно сделать при успехе
// (например, поставить emailVerified = true). Вызывается только при верном коде.
async function verifyEmailCode(store, registrationId, email, code, confirmAccount) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return false;
  const id = String(registrationId || '').trim();
  const addr = String(email || '').trim().toLowerCase();
  if (!id || !addr) return false;

  const now = Date.now();
  const state = readState(store);
  prune(state, now);
  const rec = state.codes[id];
  if (!rec || rec.email !== addr) { writeState(store, state); return false; }

  const age = now - Number(rec.issuedAt || 0);
  const left = Number(rec.attemptsLeft || 0);
  if (age >= CODE_TTL_MS) {                       // код истёк — убираем
    delete state.codes[id];
    writeState(store, state);
    return false;
  }
  if (left <= 0) { writeState(store, state); return false; }   // попытки кончились

  rec.attemptsLeft = left - 1;
  const valid = sameHash(rec.codeHash, codeHash(secretOf(state), id, addr, code));
  if (!valid) {
    if (rec.attemptsLeft <= 0) delete state.codes[id];
    writeState(store, state);
    return false;
  }

  // Код верный: подтверждаем аккаунт и сразу удаляем код (одноразовый).
  if (typeof confirmAccount === 'function') await confirmAccount(id, addr);
  delete state.codes[id];
  writeState(store, state);
  return true;
}

// Для /api/resend-code: сколько секунд ждать следующего кода (0 — можно сразу).
function cooldownLeft(store, registrationId) {
  const state = readState(store);
  const rec = state.codes[String(registrationId || '').trim()];
  if (!rec) return 0;
  const ms = CODE_RESEND_MS - (Date.now() - Number(rec.issuedAt || 0));
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
}

module.exports = {
  initEmailCodes,
  sendEmailCode,
  verifyEmailCode,
  cooldownLeft,
  CODE_TTL_MS,
  CODE_RESEND_MS,
  CODE_MAX_ATTEMPTS,
};
