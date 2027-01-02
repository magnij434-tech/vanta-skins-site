#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Vanta Skins — Python-загрузчик (лоадер) для мода Vanta Skins.

Что делает:
  1. Входишь своим аккаунтом Vanta Skins (та же почта и пароль, что на сайте).
  2. Нажимаешь «Инжект».
  3. Загрузчик проверяет подписку на сайте, скачивает мод (только для
     активной подписки) во временную папку со случайным именем, подключает
     его и запускает Minecraft с Fabric — в игре появляются HUD, GUI и весь
     функционал мода. В папку mods мод не попадает, после выхода стирается.

Запуск:   python vanta_loader.py
CLI:      python vanta_loader.py --cli --email you@mail.ru --password secret
Конфиг:   %APPDATA%\\Vanta\\settings.json (общий с лаунчером)
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

DEFAULT_SITE = os.environ.get("VANTA_SITE_URL", "https://vanta-skins.onrender.com").rstrip("/")
APP_DIR = Path(os.environ.get("APPDATA", str(Path.home()))) / "Vanta"
GAME_DIR = APP_DIR / "game"
MODS_DIR = GAME_DIR / "mods"
# Приватная папка: мод живёт здесь только пока идёт игра и в mods не попадает.
VAULT_DIR = Path(os.environ.get("LOCALAPPDATA") or APP_DIR) / "Vanta" / "vault"
VERSIONS_DIR = GAME_DIR / "versions"
LIBRARIES_DIR = GAME_DIR / "libraries"
ASSETS_DIR = GAME_DIR / "assets"
SETTINGS_FILE = APP_DIR / "settings.json"

MOD_FILE = "vanta-skins-1.39.0+1.21.11.jar"
MOD_PREFIX = "vanta-skins-"
DEFAULT_MC = "1.21.11"

PLACEHOLDER = re.compile(r"\$\{([^}]+)\}")


# --------------------------------------------------------------------------
# HTTP API сайта
# --------------------------------------------------------------------------

def api(site, path, method="GET", body=None, token=None, timeout=30):
    """Возвращает (status, dict). Ошибки сервера не бросают исключение."""
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(site.rstrip("/") + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw) if raw else {}
        except Exception:
            payload = {"ok": False, "error": raw or str(err)}
        return err.code, payload
    except Exception as err:  # сеть недоступна
        return 0, {"ok": False, "error": "Сайт недоступен: %s" % err}


def register(site, email, password):
    return api(site, "/api/register", "POST", {"email": email, "password": password})


def login(site, email, password):
    return api(site, "/api/login", "POST", {"email": email, "password": password, "client": "launcher"})


def verify_email(site, email, code):
    return api(site, "/api/verify-email", "POST", {"email": email, "code": code, "client": "launcher"})


def resend_code(site, email):
    return api(site, "/api/resend-code", "POST", {"email": email})


def redeem(site, token, key):
    return api(site, "/api/redeem", "POST", {"key": key}, token=token)


def me(site, token):
    return api(site, "/api/me", "GET", token=token)


def is_subscribed(user):
    sub = (user or {}).get("subscription") or {}
    return bool(sub.get("active"))


def wait_browser_login(site, log, timeout=240):
    """Вход через браузер: открывает сайт Vanta Skins, где доступны Google,
    GitHub и обычная почта с паролем. После входа сайт сам вернёт токен на
    локальный порт этого загрузчика. Возвращает (status, payload) как api()."""
    import http.server
    import secrets
    import urllib.parse
    import webbrowser

    state = secrets.token_hex(16)
    box = {"token": "", "event": threading.Event()}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            query = urllib.parse.parse_qs(parsed.query)
            if parsed.path != "/vanta-auth":
                self.send_response(404)
                self.end_headers()
                return
            if query.get("state", [""])[0] == state:
                box["token"] = query.get("token", [""])[0]
                box["event"].set()
                text = "Вход выполнен. Вкладку можно закрыть и вернуться в загрузчик."
            else:
                text = "Ссылка входа устарела. Начни вход в загрузчике заново."
            page = ("<!DOCTYPE html><html lang='ru'><head><meta charset='utf-8'>"
                    "<title>Vanta Skins</title></head><body style='background:#0c0d13;color:#e8e9f2;"
                    "font-family:Segoe UI,Arial,sans-serif;padding:40px'><h2>Vanta Skins</h2><p>"
                    + text + "</p></body></html>").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(page)))
            self.end_headers()
            self.wfile.write(page)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = "%s/?vanta_launcher=%d&vanta_state=%s" % (site.rstrip("/"), port, state)
    log("Открываю браузер для входа (Google / GitHub / почта)...")
    try:
        webbrowser.open(url)
    except Exception:
        pass
    box["event"].wait(timeout)
    try:
        server.shutdown()
    except Exception:
        pass
    token = box["token"]
    if not token:
        return 0, {"ok": False, "error": "Вход через браузер не завершён. Попробуй ещё раз."}
    status, payload = me(site, token)
    if status == 200 and isinstance(payload, dict):
        payload["token"] = token
    return status, payload


def save_saved_token(token, email):
    """Сохраняет токен входа в общий settings.json (как лаунчер), чтобы не
    вводить почту и пароль заново."""
    try:
        settings = _read_json(SETTINGS_FILE)
        if not isinstance(settings, dict):
            settings = {}
        settings["VantaAccountToken"] = token or ""
        if email:
            settings["VantaAccountEmail"] = email
        APP_DIR.mkdir(parents=True, exist_ok=True)
        with open(SETTINGS_FILE, "w", encoding="utf-8") as fh:
            json.dump(settings, fh, ensure_ascii=False, indent=2)
    except Exception:
        pass


# --------------------------------------------------------------------------
# Мод: скачивание с сайта во временную папку (в mods не кладём)
# --------------------------------------------------------------------------

def find_cached_mod():
    """Уже распакованный мод из прошлого запуска — чтобы не качать 52 МБ заново."""
    if not VAULT_DIR.is_dir():
        return None
    jars = []
    for p in VAULT_DIR.rglob("*.jar"):
        try:
            if p.is_file() and p.stat().st_size > 1048576:
                jars.append(p)
        except OSError:
            pass
    if not jars:
        return None
    return max(jars, key=lambda p: p.stat().st_mtime)


def download_mod(site, token, log):
    """Качает мод у сайта (нужна активная подписка) в приватную папку со случайным именем.
    Возвращает путь к файлу — он подключается к Fabric через -Dfabric.addMods."""
    cached = find_cached_mod()
    if cached is not None:
        log("Мод уже распакован — пропускаю загрузку (%.1f МБ)." % (cached.stat().st_size / 1048576.0))
        return cached

    folder = VAULT_DIR / os.urandom(8).hex()
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / (os.urandom(8).hex() + ".jar")
    url = site.rstrip("/") + "/api/vanta-skins/jar"
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
    part = target.with_suffix(".part")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            total = int(resp.headers.get("Content-Length") or 0)
            done = 0
            last = 0.0
            with open(part, "wb") as fh:
                while True:
                    chunk = resp.read(1 << 16)
                    if not chunk:
                        break
                    fh.write(chunk)
                    done += len(chunk)
                    now = time.time()
                    if now - last > 0.5:
                        last = now
                        pct = ("%d%%" % (done * 100 // total)) if total else ("%d КБ" % (done // 1024))
                        log("Инжект происходит… %s" % pct)
    except urllib.error.HTTPError as err:
        try:
            payload = json.loads(err.read().decode("utf-8", "replace"))
            msg = payload.get("error") or str(err)
        except Exception:
            msg = str(err)
        try:
            part.unlink()
        except OSError:
            pass
        raise RuntimeError(msg)
    except Exception as err:
        try:
            part.unlink()
        except OSError:
            pass
        raise RuntimeError("Не удалось скачать мод: %s" % err)

    os.replace(part, target)
    log("Мод готов: %.1f МБ — подключается на время игры, в mods его нет." % (target.stat().st_size / 1048576.0))
    return target


def mod_installed():
    return any(VAULT_DIR.rglob("*.jar")) if VAULT_DIR.is_dir() else False


def _shred(path):
    """Затирает файл случайными байтами и удаляет."""
    try:
        size = path.stat().st_size
        with open(path, "r+b") as fh:
            left = size
            while left > 0:
                chunk = os.urandom(min(65536, left))
                fh.write(chunk)
                left -= len(chunk)
            fh.flush()
            os.fsync(fh.fileno())
    except OSError:
        pass
    try:
        path.unlink()
    except OSError:
        pass


def remove_mod_files():
    """Убирает распакованный мод (с затиранием) и остатки в mods. True — что-то удалено."""
    removed = False
    if VAULT_DIR.is_dir():
        for f in list(VAULT_DIR.rglob("*")):
            if f.is_file():
                _shred(f)
                removed = True
        for d in sorted(VAULT_DIR.rglob("*"), reverse=True):
            if d.is_dir():
                try:
                    d.rmdir()
                except OSError:
                    pass
        try:
            VAULT_DIR.rmdir()
        except OSError:
            pass
    if not MODS_DIR.is_dir():
        return removed
    for old in MODS_DIR.glob(MOD_PREFIX + "*"):
        if not old.is_file():
            continue
        if old.suffix not in (".jar", ".disabled", ".part"):
            continue
        try:
            old.unlink()
            removed = True
        except OSError:
            pass
    return removed


def saved_launcher_token():
    """Токен входа из лаунчера Vanta (settings.json) — чтобы не вводить пароль заново."""
    try:
        settings = _read_json(SETTINGS_FILE)
    except Exception:
        return None, ""
    token = (settings.get("VantaAccountToken") or "").strip()
    email = (settings.get("VantaAccountEmail") or "").strip()
    return (token or None), email


# --------------------------------------------------------------------------
# Запуск Minecraft (Fabric) — то же, что делает лаунчер
# --------------------------------------------------------------------------

def _read_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def _rules_allow(rules):
    """Упрощённые правила версии: платформа Windows, без фич."""
    if not rules:
        return True
    allowed = False
    for rule in rules:
        if rule.get("features"):
            continue
        os_name = (rule.get("os") or {}).get("name")
        if os_name and os_name != "windows":
            continue
        allowed = rule.get("action") == "allow"
    return allowed


def _subst(text, values):
    return PLACEHOLDER.sub(lambda m: values.get(m.group(1), ""), text)


def _collect_args(version, section, values):
    out = []
    array = (version.get("arguments") or {}).get(section) or []
    for item in array:
        if isinstance(item, str):
            out.append(_subst(item, values))
        elif isinstance(item, dict) and _rules_allow(item.get("rules")):
            value = item.get("value")
            if isinstance(value, list):
                out.extend(_subst(x, values) for x in value)
            elif isinstance(value, str):
                out.append(_subst(value, values))
    return out


def find_fabric_version(mc=DEFAULT_MC):
    """Имя каталога версии Fabric в %APPDATA%\\Vanta\\game\\versions."""
    if not VERSIONS_DIR.is_dir():
        return None
    found = []
    for d in sorted(VERSIONS_DIR.iterdir()):
        if not d.is_dir() or not d.name.startswith("fabric-loader-"):
            continue
        if not (d / (d.name + ".json")).is_file():
            continue
        found.append(d.name)
    for name in found:
        if mc in name:
            return name
    return found[0] if found else None


def find_java():
    """Java для игры: переменная VANTA_JAVA, JAVA_HOME, java из PATH."""
    env = (os.environ.get("VANTA_JAVA") or "").strip()
    if env and Path(env).is_file():
        return env
    home = (os.environ.get("JAVA_HOME") or "").strip()
    if home:
        for name in ("javaw.exe", "java.exe"):
            cand = Path(home) / "bin" / name
            if cand.is_file():
                return str(cand)
    for name in ("javaw", "java"):
        found = shutil.which(name)
        if found:
            return found
    raise RuntimeError("Не найдена Java. Установи Java 21 или задай JAVA_HOME.")


def _maven_rel(lib_name):
    """group:artifact:version[:classifier] -> путь в хранилище libraries (Maven-раскладка)."""
    parts = str(lib_name or "").split(":")
    if len(parts) < 3 or not parts[0] or not parts[1] or not parts[2]:
        return None
    group, art, ver = parts[0], parts[1], parts[2]
    classifier = parts[3] if len(parts) > 3 and parts[3] else ""
    fname = "%s-%s%s.jar" % (art, ver, ("-" + classifier) if classifier else "")
    return "/".join(group.split(".") + [art, ver, fname])


def _libraries(bundle, bundles):
    """Собирает classpath из указанных версий (ванилла + fabric)."""
    classpath = []
    seen = set()
    for version in bundles:
        for lib in version.get("libraries") or []:
            if not _rules_allow(lib.get("rules")):
                continue
            artifact = (lib.get("downloads") or {}).get("artifact")
            rel = artifact.get("path") if isinstance(artifact, dict) else None
            if not rel:
                # Fabric-версии (загрузчик, mixin, asm) не всегда содержат downloads.artifact.
                rel = _maven_rel(lib.get("name"))
            if not rel:
                continue
            path = LIBRARIES_DIR / rel
            if not path.is_file():
                continue
            key = str(path).lower()
            if key in seen:
                continue
            seen.add(key)
            classpath.append(str(path))
    return classpath


def launch_minecraft(player_name=None, memory_mb=None, mc=DEFAULT_MC, log=print, mod_jar=None):
    """Запускает Fabric-версию с уже установленным модом. Возвращает Popen."""
    version_id = find_fabric_version(mc)
    if not version_id:
        raise RuntimeError(
            "Не найдена установленная версия Fabric (%s). Сначала запусти установку игры в лаунчере Vanta." % mc
        )
    vdir = VERSIONS_DIR / version_id
    version = _read_json(vdir / (version_id + ".json"))
    parent = None
    if version.get("inheritsFrom"):
        parent_file = VERSIONS_DIR / version["inheritsFrom"] / (version["inheritsFrom"] + ".json")
        if parent_file.is_file():
            parent = _read_json(parent_file)
    bundles = [b for b in (parent, version) if b]

    player_name = player_name or "Player"
    offline_uuid = str(uuid.uuid3(uuid.NAMESPACE_OID, "OfflinePlayer:" + player_name))
    memory_mb = int(memory_mb or 4096)
    natives_dir = vdir / "natives"
    natives_dir.mkdir(parents=True, exist_ok=True)

    asset_index = ""
    for b in bundles:
        idx = b.get("assetIndex")
        if isinstance(idx, dict) and idx.get("id"):
            asset_index = idx["id"]
    log_config = ""
    if parent:
        client = (((parent.get("logging") or {}).get("client") or {}).get("file") or {})
        if client.get("id"):
            cand = ASSETS_DIR / "log_configs" / client["id"]
            if cand.is_file():
                log_config = str(cand)

    classpath = _libraries(version, bundles)
    # Сам клиент игры (ванильный jar) в json не перечислен — его добавляем в конец classpath.
    vanilla_id = version.get("inheritsFrom") or version_id
    client_jar = VERSIONS_DIR / vanilla_id / (vanilla_id + ".jar")
    if client_jar.is_file() and str(client_jar) not in classpath:
        classpath.append(str(client_jar))
    values = {
        "auth_player_name": player_name,
        "version_name": version_id,
        "game_directory": str(GAME_DIR),
        "assets_root": str(ASSETS_DIR),
        "assets_index_name": asset_index or DEFAULT_MC,
        "auth_uuid": offline_uuid,
        "auth_access_token": "0",
        "auth_session": "token:0:" + offline_uuid,
        "clientid": "",
        "auth_xuid": "",
        "user_type": "legacy",
        "version_type": "release",
        "classpath": os.pathsep.join(classpath),
        "classpath_separator": os.pathsep,
        "library_directory": str(LIBRARIES_DIR),
        "natives_directory": str(natives_dir),
        "launcher_name": "VantaLoader",
        "launcher_version": "1.0.0",
        "resolution_width": "",
        "resolution_height": "",
        "quickPlayPath": "",
    }

    args = ["-Xmx%dm" % memory_mb, "-Xms%dM" % min(memory_mb, 1024)]
    if log_config:
        args.append("-Dlog4j.configurationFile=" + log_config)
    args.append("-Dvanta.loader=python")
    if mod_jar:
        # Мод подключается из приватной временной папки, а не из mods.
        args.append("-Dfabric.addMods=" + str(mod_jar))
    for b in bundles:
        args.extend(_collect_args(b, "jvm", values))
    main_class = version.get("mainClass") or (parent or {}).get("mainClass")
    if not main_class:
        raise RuntimeError("В json версии нет mainClass — версия Fabric повреждена.")
    args.append(main_class)
    for b in bundles:
        args.extend(_collect_args(b, "game", values))

    java = find_java()
    logs_dir = GAME_DIR / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    out_path = logs_dir / "vanta-loader-game.log"
    out = open(out_path, "wb")
    flags = 0
    if os.name == "nt":
        flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    log("Запуск Minecraft: %s" % version_id)
    proc = subprocess.Popen(
        [java] + args,
        cwd=str(GAME_DIR),
        stdin=subprocess.DEVNULL,
        stdout=out,
        stderr=subprocess.STDOUT,
        creationflags=flags,
    )
    return proc, out_path, version_id


# --------------------------------------------------------------------------
# Инжект: проверить подписку -> скачать мод -> запустить игру
# --------------------------------------------------------------------------

def close_running_minecraft(log=print):
    """Закрывает уже открытый Minecraft (из любого лаунчера).

    Мод Vanta Skins подключается только при старте игры, поэтому старую сессию
    закрываем и запускаем игру заново — мод сразу появляется в игре.
    """
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        found = []

        def _enum(hwnd, _lparam):
            try:
                if not user32.IsWindowVisible(hwnd):
                    return True
                n = user32.GetWindowTextLengthW(hwnd)
                if n <= 0:
                    return True
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                title = buf.value or ""
                if "Minecraft" not in title:
                    return True
                pid = wintypes.DWORD(0)
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                found.append((hwnd, pid.value, title))
            except Exception:
                pass
            return True

        proc_type = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows(proc_type(_enum), 0)
        for hwnd, _pid, title in found:
            log("Закрываю уже запущенный Minecraft: %s" % title)
            user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
        if found:
            time.sleep(3)
        return bool(found)
    except Exception:
        return False


def inject(site, token, log=print):
    log("Проверка аккаунта и подписки...")
    status, payload = me(site, token)
    if status != 200:
        raise RuntimeError(payload.get("error") or "Сессия истекла — войди заново.")
    user = payload.get("user") or payload
    if not is_subscribed(user):
        sub = user.get("subscription") or {}
        if sub.get("expired"):
            raise RuntimeError("Подписка Vanta Skins истекла — продли доступ на сайте.")
        raise RuntimeError("Нет активной подписки Vanta Skins. Оформи доступ или активируй ключ активации на сайте.")
    log("Подписка активна: %s" % (user.get("email") or ""))

    mod_jar = download_mod(site, token, log)

    # Если Minecraft уже открыт — закрываем его, чтобы запустить игру сразу с модом.
    if close_running_minecraft(log):
        log("Старый Minecraft закрыт. Запускаю игру с модом Vanta Skins.")

    settings = {}
    if SETTINGS_FILE.is_file():
        try:
            settings = _read_json(SETTINGS_FILE)
        except Exception:
            settings = {}
    player = settings.get("PlayerName") or "Player"
    memory = settings.get("MemoryMb") or 4096

    proc, log_path, version_id = launch_minecraft(player, memory, DEFAULT_MC, log, mod_jar=mod_jar)
    log("Minecraft запущен (PID %d), версия %s." % (proc.pid, version_id))
    log("Лог игры: %s" % log_path)

    # Мод лежит во временном файле только пока идёт игра: после выхода стираем его.
    def _cleanup_after_exit():
        try:
            # Пока игра идёт — следим за подпиской: если она закончилась, мод убираем.
            while proc.poll() is None:
                time.sleep(90)
                try:
                    st, pl = me(site, token)
                    u = (pl or {}).get("user") or pl or {}
                    if st != 200 or not is_subscribed(u):
                        remove_mod_files()
                        log("Подписка Vanta Skins больше не активна — мод убран. Перезапусти игру после продления.")
                        break
                except Exception:
                    pass
            proc.wait()
        except Exception:
            pass
        # Мод не стираем: он лежит в приватной папке (не в mods) и переиспользуется,
        # чтобы следующий инжект был мгновенным.

    import threading
    threading.Thread(target=_cleanup_after_exit, daemon=True).start()
    return proc


# --------------------------------------------------------------------------
# GUI (tkinter) — Vanta Loader
# --------------------------------------------------------------------------

PALETTE = {
    "bg": "#0A0812",
    "panel": "#14101F",
    "panel2": "#1B1530",
    "border": "#241C38",
    "text": "#EFEAFB",
    "muted": "#8E86A8",
    "dim": "#655D80",
    "accent": "#A989FF",
    "accent2": "#5A31D6",
    "accent3": "#7B4DFF",
    "ok": "#63E6A0",
    "warn": "#FFB454",
    "err": "#FF6B7A",
}

FONT_FILES = ["Manrope-500.ttf", "Manrope-700.ttf", "Unbounded-600.ttf"]


def _fonts_dir():
    return os.path.join(os.environ.get("LOCALAPPDATA") or os.getcwd(), "Vanta", "loader", "fonts")


def ensure_fonts(site, log=print):
    """Скачивает шрифты Manrope/Unbounded, если их нет рядом."""
    here = os.path.dirname(os.path.abspath(__file__))
    local = os.path.join(here, "fonts")
    target = _fonts_dir()
    os.makedirs(target, exist_ok=True)
    for name in FONT_FILES:
        found = None
        for folder in (local, target):
            p = os.path.join(folder, name)
            if os.path.isfile(p) and os.path.getsize(p) > 10000:
                found = p
                break
        if found:
            continue
        try:
            url = site.rstrip("/") + "/loader/fonts/" + name
            log("Скачиваю шрифт " + name)
            with urllib.request.urlopen(url, timeout=30) as resp:
                data = resp.read()
            with open(os.path.join(target, name), "wb") as fh:
                fh.write(data)
        except Exception as err:
            log("Шрифт %s не скачался: %s" % (name, err))
            return False
    return True


def load_fonts(site, log=print):
    """Регистрирует шрифты в процессе. Возвращает имена семейств для tk."""
    local = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts")
    target = _fonts_dir()
    ensure_fonts(site, log)
    try:
        import ctypes
        gdi = ctypes.windll.gdi32
        for folder in (local, target):
            for name in FONT_FILES:
                p = os.path.join(folder, name)
                if os.path.isfile(p):
                    try:
                        gdi.AddFontResourceExW(p, 0x10, 0)
                    except Exception:
                        pass
    except Exception:
        pass
    return {"manrope": "Manrope", "display": "Unbounded"}


def _window_processes():
    """Окна Minecraft: [(pid, заголовок), ...]."""
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        found = []

        def _enum(hwnd, _lparam):
            try:
                if not user32.IsWindowVisible(hwnd):
                    return True
                n = user32.GetWindowTextLengthW(hwnd)
                if n <= 0:
                    return True
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                title = buf.value or ""
                low = title.lower()
                if "minecraft" not in low and "lunar client" not in low:
                    return True
                pid = wintypes.DWORD(0)
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if pid.value:
                    found.append((pid.value, title))
            except Exception:
                pass
            return True

        cb = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows(cb(_enum), 0)
        return found
    except Exception:
        return []


def _process_exe(pid):
    """Полный путь к exe процесса (или пустая строка)."""
    try:
        import ctypes
        from ctypes import wintypes

        k32 = ctypes.windll.kernel32
        k32.OpenProcess.restype = wintypes.HANDLE
        h = k32.OpenProcess(0x1000, False, int(pid))
        if not h:
            return ""
        try:
            size = wintypes.DWORD(1024)
            buf = ctypes.create_unicode_buffer(1024)
            if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                return buf.value
        finally:
            k32.CloseHandle(h)
    except Exception:
        pass
    return ""


def _java_version_of(java_exe):
    """Версия Java из файла release рядом с bin\\java.exe."""
    if not java_exe:
        return ""
    try:
        root_dir = os.path.dirname(os.path.dirname(java_exe))
        rel = os.path.join(root_dir, "release")
        if os.path.isfile(rel):
            with open(rel, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("JAVA_VERSION="):
                        return line.split("=", 1)[1].strip().strip('"')
    except Exception:
        pass
    return ""


def ensure_attach_jar(site, log=print):
    """Файл vanta-attach.jar: рядом со скриптом или скачивается с сайта."""
    here = os.path.dirname(os.path.abspath(__file__))
    local = os.path.join(here, "vanta-attach.jar")
    if os.path.isfile(local) and os.path.getsize(local) > 512:
        return local
    cache_dir = os.path.join(os.environ.get("LOCALAPPDATA") or here, "Vanta", "loader")
    cached = os.path.join(cache_dir, "vanta-attach.jar")
    if os.path.isfile(cached) and os.path.getsize(cached) > 512:
        return cached
    os.makedirs(cache_dir, exist_ok=True)
    url = site.rstrip("/") + "/loader/vanta-attach.jar"
    log("Скачиваю attach-агент")
    with urllib.request.urlopen(url, timeout=60) as resp, open(cached, "wb") as fh:
        while True:
            chunk = resp.read(1 << 16)
            if not chunk:
                break
            fh.write(chunk)
    return cached


def attach_to(pid, agent_jar, mod_jar, java_exe, log=print):
    """Запускает VantaAttach: подключается к JVM и грузит агент. Возвращает dict."""
    result = os.path.join(os.environ.get("TEMP") or os.getcwd(), "vanta-attach-result.json")
    try:
        os.remove(result)
    except OSError:
        pass
    cmd = [java_exe, "-cp", agent_jar, "vanta.loader.VantaAttach",
           str(pid), agent_jar, mod_jar or "", result]
    log("Attach → PID %s" % pid)
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(err or ("attach helper exit %d" % proc.returncode))
    if not os.path.isfile(result):
        raise RuntimeError("агент не оставил ответа")
    with open(result, "r", encoding="utf-8") as fh:
        return json.load(fh)


def run_gui():
    import tkinter as tk
    import threading

    C = PALETTE
    site = DEFAULT_SITE
    fonts = load_fonts(site, lambda m: None)

    W, H = 880, 860
    state = {"token": None, "user": None, "busy": False, "status": "WAITING",
             "pid": None, "prog": 0.0, "pulse": 0}

    root = tk.Tk()
    root.title("Vanta Skins Loader")
    root.geometry("%dx%d" % (W, H))
    root.resizable(False, False)
    root.configure(bg=C["bg"])
    try:
        import ctypes
        hwnd = ctypes.windll.user32.GetParent(root.winfo_id())
        ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(ctypes.c_int(1)), 4)
    except Exception:
        pass

    cv = tk.Canvas(root, width=W, height=H, bg=C["bg"], highlightthickness=0, bd=0)
    cv.pack(fill="both", expand=True)

    def f(size, kind="manrope", bold=False):
        fam = fonts.get(kind) or ("Manrope" if kind == "manrope" else "Unbounded")
        return (fam, size, "bold") if bold else (fam, size)

    def rrect(x1, y1, x2, y2, r, fill, outline=None, width=1, tags=None):
        if x2 - x1 < 2 * r:
            r = max(0, (x2 - x1) / 2.0 - 0.5)
        pts = [x1 + r, y1, x2 - r, y1, x2, y1, x2, y1 + r, x2, y2 - r, x2, y2,
               x2 - r, y2, x1 + r, y2, x1, y2, x1, y2 - r, x1, y1 + r, x1, y1]
        return cv.create_polygon(pts, smooth=True, fill=fill, outline=outline or fill,
                                 width=width, tags=tags or ())

    # ---------- фон: вертикальный градиент + свечение ----------
    for y in range(0, H, 2):
        k = y / float(H)
        r_ = int(10 + 8 * k)
        g_ = int(8 + 4 * k)
        b_ = int(18 + 16 * k)
        cv.create_line(0, y, W, y, fill="#%02X%02X%02X" % (r_, g_, b_), width=2)

    for i in range(28):
        k = i / 27.0
        col = "#%02X%02X%02X" % (11 + int(22 * k), 9 + int(12 * k), 18 + int(46 * k))
        cv.create_oval(250 - 380 * k, -260 - 200 * k, 630 + 380 * k, 140 + 200 * k,
                       outline=col, width=2)

    # ---------- шапка ----------
    star = tk.Canvas(root, width=54, height=54, bg=C["bg"], highlightthickness=0)
    star.place(x=32, y=24)
    star.create_polygon(27, 2, 32, 22, 52, 27, 32, 32, 27, 52, 22, 32, 2, 27, 22, 22,
                        fill=C["accent"], outline="")
    star.create_polygon(27, 15, 30, 24, 39, 27, 30, 30, 27, 39, 24, 30, 15, 27, 24, 24,
                        fill=C["bg"], outline="")

    cv.create_text(98, 28, text="VANTA SKINS", anchor="nw", fill=C["text"], font=f(21, "display"))
    cv.create_text(100, 62, text="I N J E C T O R   ·   P Y T H O N   I D L E", anchor="nw",
                   fill=C["dim"], font=f(7))

    rrect(760, 32, 848, 60, 14, C["panel"], C["border"])
    cv.create_text(804, 46, text="v1.0", fill=C["muted"], font=f(8, "manrope", True))

    # ---------- статус ----------
    rrect(32, 96, 848, 248, 24, C["panel"], C["border"])
    dot = cv.create_oval(60, 126, 76, 142, fill=C["muted"], outline="")
    st_name = cv.create_text(98, 118, text="WAITING", anchor="nw", fill=C["muted"], font=f(23, "display"))
    st_hint = cv.create_text(98, 162, text="Запусти Minecraft и вернись сюда", anchor="nw",
                             fill=C["muted"], font=f(10))
    pct = cv.create_text(820, 122, text="0%", anchor="ne", fill=C["dim"], font=f(24, "display"))
    cv.create_text(820, 166, text="Г О Т О В Н О С Т Ь", anchor="ne", fill=C["dim"], font=f(7))

    BX1, BX2, BY1, BY2 = 60, 820, 208, 218
    rrect(BX1, BY1, BX2, BY2, 5, C["panel2"])
    bar_fill = rrect(BX1, BY1, BX1 + 6, BY2, 5, C["accent"])

    # ---------- метрики ----------
    tiles = [("П Р О Ц Е С С", "не найден"), ("P I D", "—"), ("J A V A", "—"), ("П О Д П И С К А", "—")]
    TY1, TY2, GAP = 264, 352, 12
    TW = (816 - GAP * 3) / 4.0
    tile_val = []
    for i, (cap, val) in enumerate(tiles):
        x1 = 32 + i * (TW + GAP)
        rrect(x1, TY1, x1 + TW, TY2, 16, C["panel"], C["border"])
        cv.create_text(x1 + 16, TY1 + 14, text=cap, anchor="nw", fill=C["dim"], font=f(7))
        tile_val.append(cv.create_text(x1 + 16, TY1 + 40, text=val, anchor="nw",
                                       fill=C["text"], font=f(12, "manrope", True)))

    # ---------- поля и кнопки ----------
    def make_entry(x, width, show=None, value=""):
        rrect(x, 374, x + width, 410, 12, C["panel"], C["border"])
        e = tk.Entry(root, bg=C["panel"], fg=C["text"], insertbackground=C["text"],
                     relief="flat", bd=0, highlightthickness=0, font=f(10))
        if show:
            e.configure(show=show)
        if value:
            e.insert(0, value)
        e.place(x=x + 12, y=380, width=width - 24, height=24)
        return e

    email_entry = make_entry(32, 236)
    pass_entry = make_entry(276, 170, show="•")

    def button(x, y, w, h, text, command, primary=False, size=8):
        tag = "btn_%d_%d" % (x, y)
        rrect(x, y, x + w, y + h, 12, C["accent2"] if primary else C["panel"],
              C["accent"] if primary else C["border"], tags=tag)
        col = "#F4EFFF" if primary else C["muted"]
        txt = cv.create_text(x + w / 2.0, y + h / 2.0 + 1, text=text, fill=col,
                             font=f(size, "manrope", True), tags=tag)
        cv.tag_bind(tag, "<Button-1>", lambda _e: command())
        cv.tag_bind(tag, "<Enter>", lambda _e: cv.itemconfigure(txt, fill="#FFFFFF"))
        cv.tag_bind(tag, "<Leave>", lambda _e: cv.itemconfigure(txt, fill=col))
        return txt

    # ---------- лог ----------
    rrect(32, 496, 848, 812, 18, "#0E0B19", C["border"])
    cv.create_text(52, 510, text="Л О Г", anchor="nw", fill=C["dim"], font=f(7))
    log_box = tk.Text(root, bg="#0E0B19", fg="#B9AED4", relief="flat", bd=0, highlightthickness=0,
                      font=("Consolas", 9), insertbackground="#B9AED4", wrap="word")
    log_box.place(x=52, y=534, width=776, height=258)
    log_box.configure(state="disabled")

    cv.create_text(32, 824, text=DEFAULT_SITE, anchor="nw", fill=C["dim"], font=f(8))
    cv.create_text(848, 824, text="Python IDLE · F5", anchor="ne", fill=C["dim"], font=f(8))

    # ---------- логика ----------
    def log(text):
        def put():
            log_box.configure(state="normal")
            log_box.insert("end", str(text) + "\n")
            log_box.see("end")
            log_box.configure(state="disabled")
        root.after(0, put)

    def draw_bar(value):
        value = max(0.0, min(1.0, float(value)))
        x2 = BX1 + 6 + (BX2 - BX1 - 12) * value
        if x2 - BX1 < 10:
            x2 = BX1 + 10
        r = 5
        pts = [BX1 + r, BY1, x2 - r, BY1, x2, BY1, x2, BY1 + r, x2, BY2 - r, x2, BY2,
               x2 - r, BY2, BX1 + r, BY2, BX1, BY2, BX1, BY2 - r, BX1, BY1 + r, BX1, BY1]
        cv.coords(bar_fill, *pts)

    def set_progress(value, caption=None):
        state["prog"] = max(0.0, min(1.0, float(value)))
        draw_bar(state["prog"])
        cv.itemconfigure(pct, text="%d%%" % int(state["prog"] * 100))
        if caption is not None:
            cv.itemconfigure(st_hint, text=caption)

    def set_status(name, hint, color):
        state["status"] = name
        cv.itemconfigure(st_name, text=name, fill=color)
        cv.itemconfigure(st_hint, text=hint, fill=C["muted"])
        cv.itemconfigure(dot, fill=color)

    def pulse_tick():
        state["pulse"] = (state["pulse"] + 1) % 100
        k = (state["pulse"] % 20) / 20.0
        grow = 17 + 5 * (k if k < 0.5 else 1 - k) * 2
        cv.coords(dot, 68 - grow / 2.0, 134 - grow / 2.0, 68 + grow / 2.0, 134 + grow / 2.0)
        root.after(70, pulse_tick)

    def animate_busy():
        if not state["busy"]:
            return
        if state["prog"] < 0.9:
            set_progress(min(0.9, state["prog"] + (0.9 - state["prog"]) * 0.12 + 0.005))
        root.after(200, animate_busy)

    def run_bg(fn):
        if state["busy"]:
            return
        state["busy"] = True
        set_progress(0.03)

        def worker():
            try:
                fn()
            except Exception as err:
                log("Ошибка: %s" % err)
                root.after(0, lambda e=err: set_status("ERROR", str(e)[:96], C["err"]))
                root.after(0, lambda: set_progress(0.0))
            finally:
                state["busy"] = False
        threading.Thread(target=worker, daemon=True).start()
        animate_busy()

    def apply_login(payload, email):
        state["token"] = payload.get("token")
        state["user"] = payload.get("user") or {}
        try:
            save_saved_token(payload["token"], email)
        except Exception:
            pass
        ok = is_subscribed(state["user"])
        cv.itemconfigure(tile_val[3], text="активна" if ok else "нет", fill=C["ok"] if ok else C["warn"])
        return ok

    def do_login():
        if not state["busy"]:
            run_bg(login_task)

    def login_task():
        email = email_entry.get().strip()
        password = pass_entry.get()
        code, payload = login(site, email, password)
        if code == 200 and payload.get("token"):
            ok = apply_login(payload, email)
            log("Вход выполнен: %s" % email)
            root.after(0, lambda: set_status("FOUND" if ok else "WAITING",
                                             "Подписка активна" if ok else "Нет активной подписки",
                                             C["ok"] if ok else C["warn"]))
        elif payload.get("code") == "EMAIL_NOT_VERIFIED":
            log("Почта не подтверждена — подтверди её на сайте.")
        else:
            log("Вход не удался: %s" % (payload.get("error") or code))

    def do_browser_login():
        if not state["busy"]:
            run_bg(browser_task)

    def browser_task():
        log("Открыл браузер — выбери Google / GitHub / почту на сайте.")
        code, payload = wait_browser_login(site, log)
        if code == 200 and payload.get("token"):
            user = payload.get("user") or {}
            ok = apply_login(payload, user.get("email") or "")
            log("Вход выполнен.")
            root.after(0, lambda: set_status("FOUND" if ok else "WAITING",
                                             "Подписка активна" if ok else "Нет активной подписки",
                                             C["ok"] if ok else C["warn"]))
        else:
            log(payload.get("error") or "Вход через браузер не удался.")

    def poll_process():
        if not state["busy"]:
            wins = _window_processes()
            if wins:
                pid, title = wins[0]
                exe = _process_exe(pid)
                ver = _java_version_of(exe)
                state["pid"] = pid
                cv.itemconfigure(tile_val[0], text="Minecraft")
                cv.itemconfigure(tile_val[1], text=str(pid))
                cv.itemconfigure(tile_val[2], text=ver or "—")
                if state["status"] in ("WAITING", "FOUND"):
                    set_status("FOUND", "Minecraft найден — нажми LOAD", C["ok"])
            else:
                state["pid"] = None
                cv.itemconfigure(tile_val[0], text="не найден")
                cv.itemconfigure(tile_val[1], text="—")
                cv.itemconfigure(tile_val[2], text="—")
                if state["status"] in ("WAITING", "FOUND"):
                    set_status("WAITING", "Запусти Minecraft и вернись сюда", C["muted"])
        root.after(1500, poll_process)

    def do_load():
        if state["busy"]:
            log("Уже выполняется — подожди.")
            return
        if not state["token"]:
            log("Сначала войди в аккаунт Vanta Skins.")
            set_status("ERROR", "Нужен вход в аккаунт", C["err"])
            return
        wins = _window_processes()
        if not wins:
            set_status("WAITING", "Minecraft не найден — запусти игру", C["warn"])
            return
        pid = wins[0][0]
        token = state["token"]

        def task():
            root.after(0, lambda: set_status("CHECKING", "Проверка подписки", C["accent"]))
            code, payload = me(site, token)
            user = (payload or {}).get("user") or payload or {}
            if code != 200 or not is_subscribed(user):
                ok = is_subscribed(user)
                cv.itemconfigure(tile_val[3], text="активна" if ok else "нет",
                                 fill=C["ok"] if ok else C["warn"])
                raise RuntimeError("Подписка Vanta Skins не активна")

            root.after(0, lambda: set_status("CONNECTING", "Загружаю мод и агент", C["accent"]))
            mod_jar = download_mod(site, token, log)
            agent_jar = ensure_attach_jar(site, log)
            java_exe = find_java() or "java"

            root.after(0, lambda: set_status("LOADING", "Подключаюсь к процессу %s" % pid, C["accent"]))
            try:
                result = attach_to(pid, agent_jar, mod_jar, java_exe, log)
            except Exception as err:
                result = {"ok": "false", "error": str(err)}

            if str(result.get("ok", "")).lower() == "true":
                log("Java Agent: " + str(result.get("message") or "готово"))
                root.after(0, lambda: set_status("SUCCESS", "Vanta Skins активен в игре", C["ok"]))
                root.after(0, lambda: set_progress(1.0))
                return

            err_text = str(result.get("error") or "агент вернул ошибку")
            log("Attach: " + err_text)
            if "без Fabric" in err_text:
                log("Vanilla не принимает мод на ходу — перезапускаю игру через Fabric...")
                inject(site, token, log)
                root.after(0, lambda: set_status("SUCCESS", "Minecraft перезапущен с Vanta Skins", C["ok"]))
                root.after(0, lambda: set_progress(1.0))
                return
            raise RuntimeError(err_text)
        run_bg(task)

    button(456, 374, 116, 36, "В О Й Т И", do_login, primary=True)
    button(580, 374, 126, 36, "Б Р А У З Е Р", do_browser_login)

    # ---------- LOAD ----------
    load_bg = rrect(32, 424, 848, 484, 18, "#5E36DE", "#7B4DFF", tags="loadbtn")
    load_txt = cv.create_text(440, 458, text="L O A D", fill="#F6F1FF", font=f(15, "display"),
                              tags="loadbtn")
    cv.tag_bind("loadbtn", "<Button-1>", lambda _e: do_load())
    cv.tag_bind("loadbtn", "<Enter>", lambda _e: (cv.itemconfigure(load_bg, fill="#6B43F2"),
                                                  cv.itemconfigure(load_txt, text="L O A D  ▸")))
    cv.tag_bind("loadbtn", "<Leave>", lambda _e: (cv.itemconfigure(load_bg, fill="#5E36DE"),
                                                  cv.itemconfigure(load_txt, text="L O A D")))

    # ---------- старт ----------
    log("Vanta Skins Loader")
    log("Аккаунт: подключаюсь к %s" % site)
    token, saved_email = saved_launcher_token()
    if token:
        state["token"] = token
        if saved_email:
            email_entry.insert(0, saved_email)
        log("Вход из лаунчера" + (": " + saved_email if saved_email else ""))

        def check_saved():
            code, payload = me(site, token)
            if code == 200:
                user = (payload or {}).get("user") or {}
                state["user"] = user
                ok = is_subscribed(user)
                root.after(0, lambda: cv.itemconfigure(tile_val[3], text="активна" if ok else "нет",
                                                       fill=C["ok"] if ok else C["warn"]))
            else:
                state["token"] = None
                log("Сохранённый вход не подошёл — войди заново.")
        threading.Thread(target=check_saved, daemon=True).start()

    root.after(200, pulse_tick)
    root.after(400, poll_process)
    root.mainloop()



# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def run_cli(args):
    site = args.site
    token = args.token
    if not token and not args.email:
        token, saved_email = saved_launcher_token()
        if token:
            print("Вход из лаунчера: %s" % (saved_email or "сессия сохранена"))
    if not token:
        status, payload = login(site, args.email, args.password)
        if status != 200 or not payload.get("token"):
            if payload.get("code") == "EMAIL_NOT_VERIFIED" and args.code:
                status, payload = verify_email(site, args.email, args.code)
            if status != 200 or not payload.get("token"):
                print("Вход не удался: %s" % (payload.get("error") or status))
                return 2
        token = payload["token"]
        print("Вход выполнен: %s" % args.email)
    if args.inject:
        try:
            inject(site, token, print)
        except Exception as err:
            print("Ошибка: %s" % err)
            return 1
    return 0


def main():
    parser = argparse.ArgumentParser(description="Vanta Skins Python Loader")
    parser.add_argument("--cli", action="store_true", help="без окна")
    parser.add_argument("--site", default=DEFAULT_SITE)
    parser.add_argument("--email", default="")
    parser.add_argument("--password", default="")
    parser.add_argument("--code", default="")
    parser.add_argument("--token", default="")
    parser.add_argument("--inject", action="store_true")
    args = parser.parse_args()

    if args.cli:
        sys.exit(run_cli(args))
    run_gui()


if __name__ == "__main__":
    main()
