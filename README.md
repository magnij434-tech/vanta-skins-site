# Vanta Skins — сайт и API

Сайт аккаунтов, подписок и скачивания лаунчера. Node.js **без сторонних зависимостей**.

Структура:

- `site/` — сервер (`server.js`), письма (`mailer.js`), панель админа (`admin.js`), публичные страницы (`public/`)
- `loader/vanta_loader.py` — загрузчик, из него собирается персональный скрипт на Python
- `data/` — аккаунты, ключи, платежи, настройки админа (синхронизируется через GitHub API)
- `render.yaml` — настройки деплоя на Render (бесплатный план, Node)

## Деплой на Render (бесплатно, постоянный адрес `https://vanta-skins.onrender.com`)

1. Зайти на <https://dashboard.render.com> через GitHub-аккаунт `magnij434-tech`.
2. **New → Blueprint** → выбрать репозиторий `magnij434-tech/vanta-skins` → **Connect**.
3. Render сам прочитает `render.yaml`. Впиши два значения, которые запросит панель:
   - `VANTA_DATA_TOKEN` — токен GitHub с правом записи Contents (нужен, чтобы аккаунты не терялись после сна сервиса);
   - `VANTA_ADMIN_PASSWORD` — пароль админа для `/admin`.
4. **Apply**. Через 2–3 минуты сайт будет доступен на `https://vanta-skins.onrender.com`.

Остальное (ключи подписи, ссылки на файлы, почта для уведомлений) уже прописано в `render.yaml`.

## Важно про бесплатный план

- Служба засыпает после 15 минут без запросов, первый запрос после сна отвечает ~1 минуту.
- Локальный диск стирается при перезапуске — поэтому данные хранятся в приватном репозитории (`data/`) и подтягиваются при старте. Запись — с задержкой ~2 секунды после изменения.
- Большие файлы (лаунчер, установщик, мод) лежат в GitHub Releases; сервер отдаёт на них 302-редирект по ссылкам из `VANTA_LAUNCHER_URL`, `VANTA_SETUP_URL`, `VANTA_SKINS_URL`.

## Переменные окружения

| Переменная | Назначение |
|---|---|
| `PORT` | порт (Render задаёт сам) |
| `VANTA_DATA_REPO` | `owner/repo` для хранения данных |
| `VANTA_DATA_TOKEN` | токен GitHub для записи данных |
| `VANTA_DATA_SUBDIR`, `VANTA_DATA_BRANCH` | папка и ветка в репозитории |
| `VANTA_SECRET` | ключ подписи токенов входа |
| `VANTA_SKINS_KEY` | ключ модуля Vanta Skins |
| `VANTA_ADMIN_NOTIFY_EMAIL` | куда приходят уведомления о входах |
| `VANTA_LAUNCHER_URL`, `VANTA_SETUP_URL`, `VANTA_SKINS_URL` | ссылки на файлы (вместо локальной отдачи) |
| `VANTA_SMTP_HOST` … | настоящая отправка писем (иначе dev-режим в outbox) |

Локальный запуск: `cd site && node server.js` → <http://localhost:5088>.
