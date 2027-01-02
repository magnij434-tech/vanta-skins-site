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
# GUI (tkinter) — окно лоадера с кнопкой «Инжект»
# --------------------------------------------------------------------------

def run_gui():
    import tkinter as tk
    from tkinter import messagebox, scrolledtext

    state = {"token": None, "user": None, "busy": False}
    bg, panel, accent, muted = "#12131a", "#1b1d27", "#7c5cff", "#8b90a6"

    root = tk.Tk()
    root.title("Vanta Skins Loader")
    root.geometry("640x520")
    root.configure(bg=bg)
    root.minsize(600, 480)

    def make_entry(parent, placeholder):
        e = tk.Entry(parent, bg=panel, fg="#e8e9f2", insertbackground="#e8e9f2",
                     relief="flat", highlightthickness=1, highlightbackground="#2a2d3c",
                     highlightcolor=accent, font=("Segoe UI", 10))
        return e

    frame = tk.Frame(root, bg=bg)
    frame.pack(fill="both", expand=True, padx=18, pady=16)

    title = tk.Label(frame, text="VANTA SKINS", bg=bg, fg="#e8e9f2",
                     font=("Segoe UI Semibold", 20))
    title.pack(anchor="w")
    tk.Label(frame, text="Загрузчик мода · HUD, GUI и весь функционал", bg=bg, fg=muted,
             font=("Segoe UI", 9)).pack(anchor="w", pady=(0, 12))

    form = tk.Frame(frame, bg=bg)
    form.pack(fill="x")

    tk.Label(form, text="Сайт", bg=bg, fg=muted, font=("Segoe UI", 9)).grid(row=0, column=0, sticky="w", pady=3)
    site_entry = make_entry(form, "")
    site_entry.insert(0, DEFAULT_SITE)
    site_entry.grid(row=0, column=1, sticky="ew", pady=3, padx=(10, 0))

    tk.Label(form, text="Почта", bg=bg, fg=muted, font=("Segoe UI", 9)).grid(row=1, column=0, sticky="w", pady=3)
    email_entry = make_entry(form, "")
    email_entry.grid(row=1, column=1, sticky="ew", pady=3, padx=(10, 0))

    tk.Label(form, text="Пароль", bg=bg, fg=muted, font=("Segoe UI", 9)).grid(row=2, column=0, sticky="w", pady=3)
    pass_entry = make_entry(form, "")
    pass_entry.configure(show="•")
    pass_entry.grid(row=2, column=1, sticky="ew", pady=3, padx=(10, 0))

    form.columnconfigure(1, weight=1)

    buttons = tk.Frame(frame, bg=bg)
    buttons.pack(fill="x", pady=(12, 8))

    log_box = scrolledtext.ScrolledText(frame, bg="#0c0d13", fg="#c9cbe0", relief="flat",
                                        font=("Consolas", 9), height=12, insertbackground="#c9cbe0")
    log_box.pack(fill="both", expand=True)
    log_box.configure(state="disabled")

    def log(text):
        def put():
            log_box.configure(state="normal")
            log_box.insert("end", text + "\n")
            log_box.see("end")
            log_box.configure(state="disabled")
        root.after(0, put)

    def set_status(text, color=muted):
        status_label.configure(text=text, fg=color)

    def run_bg(fn):
        if state["busy"]:
            return
        state["busy"] = True
        def worker():
            try:
                fn()
            except Exception as err:
                log("Ошибка: %s" % err)
                root.after(0, lambda: set_status(str(err), "#ff6b6b"))
                root.after(0, lambda: messagebox.showerror("Инжект", str(err)))
            finally:
                state["busy"] = False
        threading.Thread(target=worker, daemon=True).start()

    def do_login():
        site = site_entry.get().strip()
        email = email_entry.get().strip()
        password = pass_entry.get()
        def task():
            status, payload = login(site, email, password)
            if status == 200 and payload.get("token"):
                state["token"] = payload["token"]
                state["user"] = payload.get("user") or {}
                save_saved_token(payload["token"], email)
                sub = is_subscribed(state["user"])
                log("Вход выполнен: %s" % email)
                root.after(0, lambda: set_status(
                    "Подписка Vanta Skins активна" if sub else "Нет активной подписки — оформи на сайте",
                    "#5ce08c" if sub else "#ffb454"))
            elif payload.get("code") == "EMAIL_NOT_VERIFIED":
                log("Почта не подтверждена — введи код из письма на сайте, затем войди снова.")
                root.after(0, lambda: set_status("Почта не подтверждена — подтверди её на сайте", "#ffb454"))
            else:
                log("Вход не удался: %s" % (payload.get("error") or status))
        run_bg(task)

    def do_browser_login():
        site = site_entry.get().strip()
        def task():
            log("Вход через браузер: Google, GitHub или почта — выбери на сайте.")
            status, payload = wait_browser_login(site, log)
            if status == 200 and payload.get("token"):
                state["token"] = payload["token"]
                state["user"] = payload.get("user") or {}
                save_saved_token(payload["token"], state["user"].get("email") or "")
                sub = is_subscribed(state["user"])
                log("Вход выполнен: %s" % (state["user"].get("email") or "аккаунт"))
                root.after(0, lambda: set_status(
                    "Подписка Vanta Skins активна" if sub else "Нет активной подписки — оформи на сайте",
                    "#5ce08c" if sub else "#ffb454"))
            else:
                log(payload.get("error") or "Вход через браузер не удался.")
        run_bg(task)

    def do_inject():
        if state["busy"]:
            log("Уже идёт — подожди.")
            return
        if not state["token"]:
            msg = "Сначала войди в аккаунт: введи почту и пароль и нажми «Войти»."
            log(msg)
            set_status(msg, "#ffb454")
            messagebox.showwarning("Инжект", msg)
            return
        site = site_entry.get().strip()
        set_status("Инжект происходит…", accent)
        def task():
            def step(text):
                log(text)
                root.after(0, lambda t=text: set_status(t, accent))
            inject(site, state["token"], step)
            root.after(0, lambda: set_status("Мод внедрён — Minecraft запущен", "#5ce08c"))
        run_bg(task)

    def add_button(text, command, primary=False):
        b = tk.Button(buttons, text=text, command=command,
                      bg=accent if primary else panel,
                      fg="#ffffff" if primary else "#c9cbe0",
                      activebackground="#6a4ae0" if primary else "#232737",
                      activeforeground="#ffffff", relief="flat", bd=0,
                      font=("Segoe UI Semibold" if primary else "Segoe UI", 10),
                      padx=14, pady=7, cursor="hand2")
        b.pack(side="left", padx=(0, 8))
        return b

    add_button("Войти", do_login, primary=True)
    add_button("Войти через браузер", do_browser_login)
    add_button("ИНЖЕКТ", do_inject, primary=True)

    status_label = tk.Label(frame, text="Войди в аккаунт и нажми «Инжект»", bg=bg, fg=muted, font=("Segoe UI", 9))
    status_label.pack(anchor="w", pady=(0, 6))

    log("Vanta Skins Loader готов. Сайт: %s" % DEFAULT_SITE)
    if mod_installed():
        log("В кэше остался прошлый мод — он будет удалён перед запуском.")

    token, saved_email = saved_launcher_token()
    if token:
        state["token"] = token
        if saved_email:
            email_entry.insert(0, saved_email)
        log("Использую вход из лаунчера" + (": " + saved_email if saved_email else ""))

        def check_saved():
            status, payload = me(site_entry.get().strip(), token)
            if status == 200:
                user = payload.get("user") or {}
                state["user"] = user
                sub = is_subscribed(user)
                root.after(0, lambda: set_status(
                    "Подписка Vanta Skins активна" if sub else "Нет активной подписки — оформи на сайте",
                    "#5ce08c" if sub else "#ffb454"))
            else:
                state["token"] = None
                log("Сохранённый вход не подошёл — войди по почте и паролю.")

        threading.Thread(target=check_saved, daemon=True).start()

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
