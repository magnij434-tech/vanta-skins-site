// Zero-dependency mailer for Vanta Skins site.
// Sends the email verification code over SMTP when configured via env vars:
//   VANTA_SMTP_HOST, VANTA_SMTP_PORT (465/587), VANTA_SMTP_SECURE (1/0),
//   VANTA_SMTP_USER, VANTA_SMTP_PASS, VANTA_SMTP_FROM, VANTA_SITE_PUBLIC_URL
// Если не настроен ни SMTP, ни бот — DEV-режим: письмо ложится в data/outbox.
'use strict';

const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');

function smtpConfig() {
  const host = (process.env.VANTA_SMTP_HOST || '').trim();
  const secureEnv = process.env.VANTA_SMTP_SECURE;
  const port = Number(process.env.VANTA_SMTP_PORT || (secureEnv === '0' ? 587 : 465));
  const secure = secureEnv == null ? port === 465 : !/^(0|false|no)$/i.test(secureEnv);
  const user = process.env.VANTA_SMTP_USER || '';
  const pass = process.env.VANTA_SMTP_PASS || '';
  const from = process.env.VANTA_SMTP_FROM || user || 'no-reply@vanta.local';
  return { host, port, secure, user, pass, from };
}

function extractAddress(value) {
  const m = /<([^>]+)>/.exec(value);
  return (m ? m[1] : value).trim();
}

function encodeHeader(value) {
  const clean = String(value).replace(/[\r\n]+/g, ' ');
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return '=?UTF-8?B?' + Buffer.from(clean, 'utf8').toString('base64') + '?=';
}

function wrapBase64(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return b64.replace(/.{1,76}/g, '$&\r\n');
}

class SmtpSession {
  constructor(cfg) {
    this.cfg = cfg;
    this.socket = null;
    this.buffer = '';
    this.partial = [];
    this.responses = [];
    this.waiters = [];
    this.failure = null;
    this.connected = false;
  }

  attach(socket) {
    this.socket = socket;
    socket.setTimeout(20000, () => this.fail(new Error('SMTP timeout')));
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => { this.connected = false; if (this.waiters.length) this.fail(new Error('SMTP connection closed')); });
  }

  onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      this.partial.push(line);
      if (/^\d{3} /.test(line) || line === '') {
        const resp = { code: Number(line.slice(0, 3)), lines: this.partial.splice(0), text: '' };
        if (line === '') resp.code = 0;
        resp.text = resp.lines.join('\n');
        if (this.waiters.length) this.waiters.shift().resolve(resp);
        else this.responses.push(resp);
      }
    }
  }

  fail(err) {
    if (this.failure) return;
    this.failure = err;
    while (this.waiters.length) this.waiters.shift().reject(err);
  }

  readResponse() {
    if (this.responses.length) return Promise.resolve(this.responses.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SMTP response timeout')), 20000);
      this.waiters.push({
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });
  }

  async expect(codes, label) {
    const resp = await this.readResponse();
    const list = Array.isArray(codes) ? codes : [codes];
    if (!list.includes(resp.code)) {
      throw new Error('SMTP ' + label + ' failed: ' + (resp.lines && resp.lines.length ? resp.lines[resp.lines.length - 1] : resp.code));
    }
    return resp;
  }

  write(data) {
    if (!this.socket || this.socket.destroyed) throw new Error('SMTP socket is closed');
    this.socket.write(data);
  }

  async cmd(line, codes, label) {
    this.write(line + '\r\n');
    return this.expect(codes, label || line.split(' ')[0]);
  }

  close() {
    try { if (this.socket) this.socket.end(); } catch (err) { /* ignore */ }
  }
}

function connectSocket(cfg) {
  return new Promise((resolve, reject) => {
    const options = { host: cfg.host, port: cfg.port };
    const socket = cfg.secure
      ? tls.connect(Object.assign({ servername: cfg.host }, options), () => resolve(socket))
      : net.connect(options, () => resolve(socket));
    socket.once('error', reject);
    socket.setTimeout(15000, () => { socket.destroy(new Error('SMTP connect timeout')); });
  });
}

async function sendSmtp(cfg, to, subject, text) {
  const session = new SmtpSession(cfg);
  const socket = await connectSocket(cfg);
  socket.removeAllListeners('error');
  session.attach(socket);
  try {
    await session.expect(220, 'greeting');
    const ehlo = await session.cmd('EHLO vanta.local', 250, 'EHLO');
    if (!cfg.secure && /STARTTLS/i.test(ehlo.text)) {
      await session.cmd('STARTTLS', 220, 'STARTTLS');
      const upgraded = await new Promise((resolve, reject) => {
        const tlsSocket = tls.connect({ socket, servername: cfg.host }, () => resolve(tlsSocket));
        tlsSocket.once('error', reject);
      });
      session.attach(tlsSocket);
      await session.cmd('EHLO vanta.local', 250, 'EHLO');
    }
    if (cfg.user) {
      await session.cmd('AUTH LOGIN', 334, 'AUTH LOGIN');
      await session.cmd(Buffer.from(cfg.user, 'utf8').toString('base64'), 334, 'AUTH username');
      await session.cmd(Buffer.from(cfg.pass, 'utf8').toString('base64'), 235, 'AUTH password');
    }
    await session.cmd('MAIL FROM:<' + extractAddress(cfg.from) + '>', 250, 'MAIL FROM');
    await session.cmd('RCPT TO:<' + to + '>', [250, 251], 'RCPT TO');
    await session.cmd('DATA', 354, 'DATA');

    const fromHeader = /<[^>]+>/.test(cfg.from)
      ? cfg.from
      : (cfg.from.includes('@') && cfg.from !== extractAddress(cfg.from) ? cfg.from : '"Vanta Skins" <' + cfg.from + '>');
    const headers = [
      'From: ' + fromHeader,
      'To: <' + to + '>',
      'Subject: ' + encodeHeader(subject),
      'Date: ' + new Date().toUTCString(),
      'Message-ID: <' + Date.now().toString(36) + '.' + Math.random().toString(36).slice(2) + '@vanta.local>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
    ];
    const message = headers.join('\r\n') + '\r\n\r\n' + wrapBase64(text);
    const stuffed = message.split('\r\n').map((l) => (l.startsWith('.') ? '.' + l : l)).join('\r\n');
    session.write(stuffed + '\r\n.\r\n');
    await session.expect(250, 'send message');
    try { await session.cmd('QUIT', 221, 'QUIT'); } catch (err) { /* not critical */ }
  } finally {
    session.close();
  }
}

// HTTPS-канал отправки почты: работает даже там, где SMTP-порты закрыты (Render free).
// VANTA_MAIL_PROVIDER = resend | brevo, VANTA_MAIL_API_KEY = ключ, VANTA_MAIL_FROM = адрес отправителя.
function mailApiConfig() {
  const rawKey = (process.env.VANTA_MAIL_API_KEY || process.env.RESEND_API_KEY || '').trim();
  const keys = rawKey.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const providerDefault = (process.env.RESEND_API_KEY && !process.env.VANTA_MAIL_API_KEY) ? 'resend' : 'brevo';
  const provider = (process.env.VANTA_MAIL_PROVIDER || providerDefault).trim().toLowerCase();
  const from = (process.env.VANTA_MAIL_FROM || process.env.EMAIL_FROM || process.env.VANTA_ADMIN_NOTIFY_EMAIL || 'magnij434@gmail.com').trim();
  const fromEmail = extractAddress(from);
  return { key: keys[0] || '', keys, provider, from, fromEmail };
}

// Отправка через HTTPS-API. Если ключей несколько (через запятую в VANTA_MAIL_API_KEY / mail.json),
// пробуем по очереди, пока какой-нибудь не сработает: так дневные лимиты бесплатных аккаунтов складываются.
async function sendHttpMail(cfg, to, subject, text) {
  const keys = (cfg.keys && cfg.keys.length ? cfg.keys : (cfg.key ? [cfg.key] : []));
  if (!keys.length) throw new Error('нет VANTA_MAIL_API_KEY');
  if (typeof fetch !== 'function') throw new Error('нужен Node 18+ (fetch)');
  let lastErr = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    try {
      let res, body;
      if (cfg.provider === 'brevo') {
        res = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sender: { email: cfg.fromEmail, name: 'Vanta Skins' }, to: [{ email: to }], subject, textContent: text }),
        });
        body = await res.text();
      } else {
        res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: cfg.from, to: [to], subject, text }),
        });
        body = await res.text();
      }
      if (res.ok) return true;
      lastErr = new Error((cfg.provider || 'brevo') + ' HTTP ' + res.status + ': ' + String(body || '').slice(0, 300));
      console.error('[vanta-mail] key #' + (i + 1) + ' failed: ' + lastErr.message);
    } catch (err) {
      lastErr = err;
      console.error('[vanta-mail] key #' + (i + 1) + ' error: ' + err.message);
    }
  }
  throw lastErr || new Error('почта не отправилась');
}

async function sendVerificationEmail(options) {
  const { to, code, publicUrl, dataDir } = options;
  const isChange = options.purpose === 'change-email';
  const cfg = smtpConfig();
  const link = String(publicUrl || 'https://vanta-skins.onrender.com').replace(/\/+$/, '') +
    '/?email=' + encodeURIComponent(to) + '&code=' + encodeURIComponent(code);
  const subject = isChange ? 'Vanta Skins — подтверждение новой почты' : 'Vanta Skins — подтверждение почты';
  const text = [
    'Привет!',
    '',
    isChange
      ? 'К аккаунту Vanta Skins (текущая почта: ' + (options.currentEmail || '—') + ') привязывают новую почту. Код подтверждения:'
      : 'Ты регистрируешься в Vanta Skins. Код подтверждения почты:',
    '',
    '    ' + code,
    '',
    'Или открой ссылку:',
    link,
    '',
    'Код действует 15 минут. Если это был не ты, просто проигнорируй это письмо.',
    '',
    '— Vanta Skins',
  ].join('\r\n');

  let emailOk = false, emailErr = '';
  const apiCfg = mailApiConfig();
  if (!emailOk && apiCfg.key) {
    try {
      await sendHttpMail(apiCfg, to, subject, text);
      emailOk = true;
      console.log('[vanta-mail] verification email sent via ' + apiCfg.provider + ' (HTTPS)');
    } catch (err) {
      emailErr = err.message;
      console.error('[vanta-mail] http send error (' + apiCfg.provider + '):', err.message);
    }
  }
  if (!emailOk && cfg.host) {
    try {
      await sendSmtp(cfg, to, subject, text);
      emailOk = true;
      console.log('[vanta-mail] verification email sent via ' + cfg.host + ':' + cfg.port);
    } catch (err) {
      emailErr = err.message;
      console.error('[vanta-mail] send error via ' + cfg.host + ':', err.message);
    }
  }

  if (emailOk) {
    return { delivered: true, devMode: false, via: { email: true } };
  }

  // Ни один канал не сработал — пишем письмо в data/outbox (если DEV-режим не выключен явно).
  const devMode = !/^(0|false|no)$/i.test(process.env.VANTA_EMAIL_DEV == null ? '1' : process.env.VANTA_EMAIL_DEV);
  if (devMode) {
    try {
      const outbox = path.join(dataDir, 'outbox');
      fs.mkdirSync(outbox, { recursive: true });
      const file = path.join(outbox, new Date().toISOString().replace(/[:.]/g, '-') + '-' + to.replace(/[^a-z0-9@._-]/gi, '_') + '.txt');
      fs.writeFileSync(file, 'To: ' + to + '\r\nSubject: ' + subject + '\r\n\r\n' + text + '\r\n', 'utf8');
      console.log('[vanta-mail] DEV mode (no SMTP). Letter saved: ' + file);
    } catch (err) {
      console.error('[vanta-mail] outbox write error:', err.message);
    }
    console.log('[vanta-mail] DEV verification code for ' + to + ': ' + code);
    return { delivered: false, devMode: true, devCode: code, via: { email: false }, error: emailErr || undefined };
  }

  return {
    delivered: false,
    devMode: false,
    via: { email: false },
    error: emailErr || 'Почта не настроена (нужен VANTA_MAIL_API_KEY, либо VANTA_SMTP_HOST).',
  };
}

// Простое письмо-уведомление (например, админу о новом входе в аккаунт).
// Каналы: HTTPS-API (Brevo/Resend) или SMTP, иначе DEV-режим -> data/outbox.
async function sendNoticeEmail(options) {
  const { to, subject, text, dataDir } = options;
  const cfg = smtpConfig();
  let emailOk = false, emailErr = '';
  const apiCfg = mailApiConfig();
  if (apiCfg.key) {
    try {
      await sendHttpMail(apiCfg, to, subject, text);
      emailOk = true;
      console.log('[vanta-mail] notice sent via ' + apiCfg.provider + ' (HTTPS)');
    } catch (err) {
      emailErr = err.message;
      console.error('[vanta-mail] http notice error (' + apiCfg.provider + '):', err.message);
    }
  }
  if (!emailOk && cfg.host) {
    try {
      await sendSmtp(cfg, to, subject, text);
      emailOk = true;
      console.log('[vanta-mail] notice sent via ' + cfg.host + ':' + cfg.port);
    } catch (err) {
      emailErr = err.message;
      console.error('[vanta-mail] notice send error via ' + cfg.host + ':', err.message);
    }
  }

  if (emailOk) return { delivered: true, devMode: false, via: { email: true } };

  const devMode = !/^(0|false|no)$/i.test(process.env.VANTA_EMAIL_DEV == null ? '1' : process.env.VANTA_EMAIL_DEV);
  if (devMode) {
    try {
      const outbox = path.join(dataDir, 'outbox');
      fs.mkdirSync(outbox, { recursive: true });
      const file = path.join(outbox, new Date().toISOString().replace(/[:.]/g, '-') + '-notice-' + to.replace(/[^a-z0-9@._-]/gi, '_') + '.txt');
      fs.writeFileSync(file, 'To: ' + to + '\r\nSubject: ' + subject + '\r\n\r\n' + text + '\r\n', 'utf8');
      console.log('[vanta-mail] DEV mode notice saved: ' + file);
    } catch (err) {
      console.error('[vanta-mail] outbox write error:', err.message);
    }
    return { delivered: false, devMode: true, via: { email: false }, error: emailErr || undefined };
  }
  return { delivered: false, devMode: false, via: { email: false }, error: emailErr || 'Почта не настроена (нужен VANTA_MAIL_API_KEY, либо VANTA_SMTP_HOST).' };
}

module.exports = { sendVerificationEmail, sendNoticeEmail, smtpConfig, mailApiConfig };
