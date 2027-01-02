# Vanta Skins — сайт с аккаунтами и лаунчером

Проект сайта: раздача `public/index.html` (переделанный `vanta-skins-site.html`) и API аккаунтов.
Сайт и лаунчер используют одни и те же аккаунты (email + пароль).

## Запуск

Нужен только Node.js (без npm-зависимостей):

```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\ZXC\Vanta\site\start-site.ps1
```

Сайт откроется на `http://localhost:5088`. Порт меняется переменной окружения `PORT`, папка данных — `VANTA_SITE_DATA`.
По умолчанию данные (аккаунты и секрет подписи токенов) лежат в `site\data`. Не публикуй `data\` в открытый доступ.

## Что умеет

- `POST /api/register` — регистрация по email и паролю (пароль хранится как scrypt-хэш), аккаунт создаётся **неподтверждённым** и сразу получает письмо с кодом (модуль `email-code.cjs`).
- `POST /api/verify-email` — подтверждение почты кодом из письма (код живёт 15 минут, 5 попыток, одноразовый, повторно — раз в 60 секунд).
- `POST /api/resend-code` — отправить код ещё раз.
- `POST /api/login` — вход, возвращает подписанный токен (30 дней). Неподтверждённый аккаунт получает `EMAIL_NOT_VERIFIED`.
- `GET /api/me` — профиль по `Authorization: Bearer <token>`: email, подтверждение, `pendingEmail`, даты входа, подписка.
- `POST /api/account/email` — запрос кода **на новую почту** (`password`, `newEmail`); почта меняется только после подтверждения кода.
- `POST /api/account/confirm-email` — подтверждение новой почты кодом (`code`), возвращает новый токен.
- `POST /api/account/password` — смена пароля (`currentPassword`, `newPassword`).
- `POST /api/redeem` — активация ключа подписки Vanta Skins.
- `GET /api/skins/key` — ключ расшифровки встроенного мода (только аккаунту с активной подпиской).
- `GET /api/download/setup` — **основная кнопка на сайте**: выдача `setup\VantaSetup.exe` (установщик лаунчера) после входа **и только при активной подписке Vanta Skins** (иначе `402 SUBSCRIPTION_REQUIRED`); путь можно задать `VANTA_SETUP_PATH`.
- `GET /api/download/launcher` — выдача `dist\VantaLauncher.exe` после входа и при активной подписке (путь можно задать `VANTA_LAUNCHER_PATH`), используется только для ручного обновления.
- `GET /api/vanta-skins/jar` — выдача jar мода `launcher\Resources\vanta-skins.jar` (путь `VANTA_SKINS_JAR`) после входа и **только при активной подписке**; этим пользуется Python-загрузчик `loader\vanta_loader.py`.
- `GET /api/download/script` — выдача **персонального Python-скрипта** (вторая кнопка на сайте): только после входа и при активной подписке (иначе `402 SUBSCRIPTION_REQUIRED`). Сервер каждый раз собирает файл заново: исходник `loader\vanta_loader.py` (путь `VANTA_LOADER_PATH`) сжимается zlib, шифруется XOR-потоком из `hashlib.shake_256(32 случайных байта)`, ключ и шифртекст уходят в короткую обёртку-загрузчик с случайными именами переменных; имя файла `vanta_skins_<8 hex>.py` тоже случайное, в конце исходника — водяной знак с почтой аккаунта и id выдачи. Выдача пишется в `data\scripts.json` и видна в админке.

## Админ-панель

Открой `http://localhost:5088/admin`.

- Вход двумя способами: **аккаунтом сайта** (почта + пароль) из списка админов — так права привязаны к человеку; либо общим паролем админки (поле почты пустое).
- Список админов — `data\admins.json` (значения: ник = часть почты до `@`, либо полный адрес), плюс переменная окружения `VANTA_ADMIN_ACCOUNTS=dalkich,vasya@mail.ru`. В панели есть карточка «Администраторы»: выдать/снять доступ по нику или почте. Снятый доступ действует сразу — токен такого аккаунта перестаёт работать.
- Пароль администратора (мастер-вход): из `VANTA_ADMIN_PASSWORD`, иначе — случайный при первом запуске в `data\admin-password.txt` (в `data\admin.json` только scrypt-хэш). Меняется в панели.
- Вход даёт HMAC-токен (12 часов), он передаётся в `Authorization: Bearer`.
- `POST /api/admin/login` `{email, password}` — вход админа-аккаунта; `{password}` — вход общим паролем. → `{ok, token, expiresAt, admin}`.
- `POST /api/admin/admins` `{action: "add" | "remove", value}` — выдать/снять доступ к панели (значение — ник или почта).
- `GET /api/admin/overview` → сводка: количество аккаунтов/подтверждённых/подписчиков/ключей/скриптов, список аккаунтов с подпиской, список ключей (без хэшей), последние 50 выдач скриптов.
- `POST /api/admin/subscribe` `{email, days}` или `{email, lifetime: true}` — выдать/продлить подписку; `{email, action: "unsubscribe"}` — снять.
- `POST /api/admin/account` `{email, action: "revoke-sessions" | "delete"}` — завершить все сессии аккаунта или удалить аккаунт.
- `POST /api/admin/keys` `{count, days, uses, lifetime, note}` — создать ключи активации (открытые ключи возвращаются один раз, в базе только хэши).
- `POST /api/admin/key/revoke` `{id}` или `{prefix}` — отозвать ключ.
- `POST /api/admin/password` `{currentPassword, newPassword}` — смена пароля администратора.

## Как выдать подписку (ключ активации)

```powershell
cd C:\Users\ZXC\Vanta\site
node tools\make-key.mjs --days 30                  # один ключ на 30 дней
node tools\make-key.mjs --days 30 --count 5 --note "оплата 01.01"
node tools\make-key.mjs --lifetime --note "навсегда"
```

Ключ показывается **один раз** — в `data\keys.json` лежит только его хэш. Покупатель вводит ключ
на сайте (раздел «Аккаунт» → «Активировать ключ») или в лаунчере («Профиль» → «Подписка Vanta Skins»).
Также подписку можно выдать автоматически через `POST /api/payments/webhook` с секретом `VANTA_PAYMENT_SECRET`.

### Продление и окончание подписки

- **Продление складывается с остатком**: если остался 1 день и активирован ключ на 30 дней, срок станет 31 день.
  Отсчёт идёт от текущей даты окончания, а не от «сейчас» (`applySubscription` в `server.js`).
  То же для админ-выдачи (`POST /api/admin/subscribe`) и вебхука оплаты. Если подписка уже истекла — срок считается от текущего момента.
- **Когда срок вышел, лаунчер не запускает игру и удаляет скачанные файлы**: версии, библиотеки, ресурсы,
  моды (`%APPDATA%\Vanta\game`), временные файлы и манифесты модов/сборок (`GamePurge.cs`).
  Аккаунт и настройки остаются — после продления ключом всё скачивается заново.

## Вход через Google и GitHub

- Google: `VANTA_GOOGLE_CLIENT_ID` — Client ID из Google Cloud (OAuth client → Web application, Authorized JavaScript origins: `https://vanta-skins.onrender.com`).
- GitHub: `VANTA_GITHUB_CLIENT_ID` и `VANTA_GITHUB_CLIENT_SECRET` — OAuth App (Homepage URL: `https://vanta-skins.onrender.com`, Authorization callback URL: `https://vanta-skins.onrender.com/api/auth/github/callback`).

Пока переменных нет, кнопки входа через Google и GitHub на сайте скрыты.

## Письма с кодами

Без настроек SMTP сервер работает в локальном режиме: письма пишутся в `data\outbox\*.txt`, а код
возвращается в ответе API (`devCode`) — удобно для проверки. Чтобы коды реально приходили на почту,
задай переменные окружения перед запуском:

```powershell
$env:VANTA_SMTP_HOST   = "smtp.example.com"   # например smtp.yandex.ru, smtp.gmail.com
$env:VANTA_SMTP_PORT   = "465"                # 465 — TLS сразу, 587 — STARTTLS
$env:VANTA_SMTP_SECURE = "1"                  # 1 для порта 465
$env:VANTA_SMTP_USER   = "no-reply@example.com"
$env:VANTA_SMTP_PASS   = "пароль приложения"
$env:VANTA_SMTP_FROM   = "Vanta Skins <no-reply@example.com>"
$env:VANTA_EMAIL_DEV   = "0"
```

Или через Resend (HTTPS, работает на Render free):

```powershell
$env:RESEND_API_KEY     = "re_..."                    # ключ Resend
$env:EMAIL_FROM         = "Vanta Skins <no-reply@ваш-домен>"  # адрес с подтверждённого домена
$env:EMAIL_CODE_SECRET  = "..."                        # секрет HMAC для кодов (node -p "require('crypto').randomBytes(32).toString('hex')")
```

Коды подтверждения живут в `data\email-codes.json` рядом с аккаунтами (только HMAC, без самих кодов); PostgreSQL не нужен.

`VANTA_EMAIL_DEV=1` принудительно включает локальный режим даже при настроенном SMTP.

Те же настройки можно хранить в `data\mail.json` (тогда переменные окружения не нужны):

```json
{ "host": "smtp.gmail.com", "port": 465, "secure": 1, "user": "magnij434@gmail.com", "pass": "пароль приложения", "from": "magnij434@gmail.com" }
```

### Письма о новых входах и регистрациях

На `magnij434@gmail.com` (переопределяется `VANTA_ADMIN_NOTIFY_EMAIL` или полем `notifyEmail` в `data\mail.json`)
приходит письмо на **каждую новую регистрацию** и на **каждый успешный вход** в аккаунт:
почта, время, откуда (сайт/лаунчер), IP (с пометкой «новый IP»), устройство, браузер, сколько всего входов.
Пока почтовый ключ (Brevo/Resend) или SMTP не настроен, письма лежат в `data\outbox\*notice-magnij434@gmail.com.txt`.

### Журнал событий (локально на ПК)

Каждое событие пишется строкой JSON в `data\logs\activity-ГГГГ-ММ-ДД.log`: регистрация, подтверждение почты,
вход, неудачные попытки входа и блокировка перебора, смена почты/пароля, активация ключа, скачивания,
выданные скрипты, действия админов. Почты и ники в журнале обезличены (`au***@v***.test`), пароли, токены,
коды из писем и ключи активации не пишутся. Смотреть журнал можно в админке — карточка «Журнал событий»
(`GET /api/admin/logs?limit=200`, только с токеном админа).

Когда вход/регистрация выполняются из лаунчера (`client: "launcher"`, `device`), сервер записывает
`launcherLinkedAt` и `launcherDevice` — сайт показывает «Лаунчер привязан». Сайт и лаунчер ходят в один API.

## Пересборка HTML

Исходник страницы лежит в `src\vanta-skins-site.html`, патчи (кнопки входа/регистрации, раздел скачивания,
инструкция без `.jar`, модальное окно аккаунта и JS) — в `tools\make-site.mjs`:

```powershell
node C:\Users\ZXC\Vanta\site\tools\make-site.mjs
```

Результат — `public\index.html`.

## Адрес API в лаунчере

По умолчанию лаунчер ходит на `http://localhost:5088`. Адрес можно поменять в лаунчере:
«Настройки → Аккаунт Vanta → Адрес сайта», либо переменной окружения `VANTA_SITE_URL`, либо константой
`DefaultSiteUrl` в `launcher\Services\VantaAccountClient.cs` (для сборки под публичный домен).
