// Телеграм-бот для сайта Vanta Skins: long polling getUpdates, приём /start, /start <код>,
// /status, /unlink. Токен берётся из VANTA_TG_TOKEN, адрес API из VANTA_TG_API
// (по умолчанию https://api.telegram.org).
const fs = require('fs');
const path = require('path');

function makeBot(options) {
  const token = String(options.token || '').trim();
  const apiBase = String(options.apiBase || 'https://api.telegram.org').trim().replace(/\/+$/, '');
  const dataDir = options.dataDir;
  const onMessage = options.onMessage || (async () => {});
  const log = options.log || (() => {});
  const offsetFile = path.join(dataDir, 'tg-offset.json');
  let offset = 0;
  let me = null;
  let stopped = false;
  let running = false;

  try {
    const saved = JSON.parse(fs.readFileSync(offsetFile, 'utf8'));
    offset = Number(saved.offset) || 0;
  } catch (err) { /* первый запуск */ }

  async function call(method, payload) {
    const res = await fetch(apiBase + '/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    let json = null;
    try { json = await res.json(); } catch (err) { json = null; }
    if (!json || !json.ok) throw new Error('telegram ' + method + ': ' + ((json && json.description) || ('HTTP ' + res.status)));
    return json.result;
  }

  async function sendChat(chatId, text) {
    return call('sendMessage', { chat_id: chatId, text: String(text), disable_web_page_preview: true });
  }

  async function getMe() {
    if (!me) me = await call('getMe', {});
    return me;
  }

  function saveOffset() {
    try { fs.writeFileSync(offsetFile, JSON.stringify({ offset, at: new Date().toISOString() }), 'utf8'); } catch (err) { /* не критично */ }
  }

  async function loop() {
    if (running) return;
    running = true;
    while (!stopped) {
      try {
        const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
        for (const u of updates || []) {
          offset = Math.max(offset, (u.update_id || 0) + 1);
          saveOffset();
          const msg = u.message || u.channel_post;
          if (!msg || !msg.text) continue;
          const chat = msg.chat || {};
          try {
            await onMessage({
              chatId: String(chat.id),
              chatType: chat.type || null,
              text: String(msg.text).trim(),
              username: (msg.from && msg.from.username) || chat.username || null,
              fromId: msg.from ? String(msg.from.id) : null,
            });
          } catch (err) {
            log('telegram handler error: ' + err.message);
          }
        }
      } catch (err) {
        log('telegram poll error: ' + err.message);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    running = false;
  }

  return {
    token,
    apiBase,
    call,
    sendChat,
    getMe,
    start() { loop().catch((err) => log('telegram loop stopped: ' + err.message)); },
    stop() { stopped = true; },
  };
}

module.exports = { makeBot };
