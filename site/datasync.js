'use strict';
// -------- Синхронизация data/* с приватным GitHub-репозиторием --------
// Зачем: на бесплатном хостинге (Render Free) диск стирается при каждом
// перезапуске/засыпании. Здесь мы держим копию данных в приватном репозитории:
// при старте сервер забирает файлы оттуда, а при каждом изменении отправляет обратно.
// Включается переменными окружения:
//   VANTA_DATA_REPO = "owner/repo"   (репозиторий, можно тот же, что и код)
//   VANTA_DATA_TOKEN = "ghp_..."     (по желанию VANTA_DATA_TOKEN_TOKEN)
//   VANTA_DATA_BRANCH = "main"       (по умолчанию main)
//   VANTA_DATA_SUBDIR = "data"       (папка в репозитории)
// Если переменные не заданы — модуль молчит и всё работает как раньше, на локальных файлах.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = 'https://api.github.com';
const REPO = (process.env.VANTA_DATA_REPO || '').trim();
const TOKEN = (process.env.VANTA_DATA_TOKEN || process.env.GITHUB_TOKEN || '').trim();
const BRANCH = (process.env.VANTA_DATA_BRANCH || 'main').trim();
const SUBDIR = (process.env.VANTA_DATA_SUBDIR || 'data').replace(/^\/+|\/+$/g, '') || 'data';
const DIR = process.env.VANTA_SITE_DATA || path.join(__dirname, 'data');

// Какие файлы переносим. Логи/исходящие письма и прочий мусор не нужно.
const NAMES = [
  'accounts.json', 'keys.json', 'payments.json', 'scripts.json',
  'admin.json', 'admins.json', 'tg-links.json', 'secret.key', 'skins.key', 'mail.json',
];

const enabled = Boolean(REPO && TOKEN);
const shas = new Map();   // имя файла -> sha на GitHub
const hashes = new Map(); // имя файла -> sha256 последнего отправленного содержимого
const pending = new Set();
let timer = null;
let flushing = false;
let again = false;

function hash(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

async function gh(urlPath, options = {}) {
  return fetch(API + urlPath, {
    ...options,
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'vanta-skins-site',
      ...(options.headers || {}),
    },
  });
}

// Забираем файлы из репозитория при старте (перезаписываем локальные).
async function pull() {
  if (!enabled) return { ok: true, skipped: true };
  fs.mkdirSync(DIR, { recursive: true });
  try {
    const res = await gh('/repos/' + REPO + '/contents/' + encodeURI(SUBDIR) + '?ref=' + encodeURIComponent(BRANCH));
    if (res.status === 404) {
      console.log('[vanta-sync] в репозитории ещё нет папки ' + SUBDIR + ' — старт с локальных файлов');
      return { ok: true, empty: true };
    }
    if (!res.ok) {
      console.error('[vanta-sync] pull HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
      return { ok: false, status: res.status };
    }
    const list = await res.json();
    console.log('[vanta-sync] ответ GitHub: ' + (Array.isArray(list) ? ('файлов ' + list.length + ' -> ' + list.map((x) => x && x.name).join(',')) : ('не массив: ' + JSON.stringify(list).slice(0, 200))));
    let n = 0;
    for (const it of Array.isArray(list) ? list : []) {
      if (!it || it.type !== 'file' || !NAMES.includes(it.name)) continue;
      let b64 = it.content;
      if (!b64 && it.sha) {
        // Список файлов приходит без содержимого — берём его отдельно через blobs API.
        const rb = await gh('/repos/' + REPO + '/git/blobs/' + it.sha);
        if (rb.ok) { const jb = await rb.json(); b64 = jb.content; }
        else console.error('[vanta-sync] blobs ' + it.name + ' HTTP ' + rb.status);
      }
      if (!b64) continue;
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) continue;
      fs.writeFileSync(path.join(DIR, it.name), buf);
      shas.set(it.name, it.sha);
      hashes.set(it.name, hash(buf));
      n++;
    }
    console.log('[vanta-sync] подтянуто из GitHub: ' + n + ' файлов');
    return { ok: true, count: n };
  } catch (err) {
    console.error('[vanta-sync] pull error:', err.message);
    return { ok: false, error: err.message };
  }
}

async function pushOne(name) {
  const file = path.join(DIR, name);
  let buf;
  try { buf = fs.readFileSync(file); } catch (err) { return; }
  const h = hash(buf);
  if (hashes.get(name) === h) return; // ничего не изменилось
  let sha = shas.get(name);
  for (let attempt = 0; attempt < 3; attempt++) {
    const body = {
      message: 'data: ' + name + ' ' + new Date().toISOString(),
      content: buf.toString('base64'),
      branch: BRANCH,
    };
    if (sha) body.sha = sha;
    const res = await gh('/repos/' + REPO + '/contents/' + encodeURI(SUBDIR + '/' + name), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const j = await res.json().catch(() => ({}));
      shas.set(name, (j.content && j.content.sha) || sha);
      hashes.set(name, h);
      return;
    }
    const text = await res.text().catch(() => '');
    if (res.status === 409 || res.status === 422) {
      // Файл на GitHub изменился (например, с другого устройства) — берём актуальный sha и пробуем снова.
      const r2 = await gh('/repos/' + REPO + '/contents/' + encodeURI(SUBDIR + '/' + name) + '?ref=' + encodeURIComponent(BRANCH));
      if (r2.ok) { const j2 = await r2.json(); sha = j2.sha; continue; }
    }
    console.error('[vanta-sync] push ' + name + ' HTTP ' + res.status + ': ' + text.slice(0, 200));
    return;
  }
}

async function flush(force) {
  if (!enabled) return;
  if (flushing) { again = true; return; }
  flushing = true;
  try {
    const list = force ? NAMES.slice() : Array.from(pending);
    for (const name of list) { pending.delete(name); await pushOne(name); }
  } catch (err) {
    console.error('[vanta-sync] flush error:', err.message);
  }
  flushing = false;
  if (again) { again = false; schedule(); }
}

function schedule() {
  if (!enabled || timer) return;
  timer = setTimeout(() => { timer = null; flush(false); }, 2500);
}

// Вызывается после записи любого файла данных.
function touch(file) {
  if (!enabled) return;
  const name = path.basename(String(file || ''));
  if (!NAMES.includes(name)) return;
  pending.add(name);
  schedule();
}

// Раз в минуту добираем всё, что не попало в очередь (например mail.json).
if (enabled) {
  setInterval(() => { flush(true); }, 60 * 1000).unref();
}

module.exports = { enabled, pull, touch, flush, schedule };
