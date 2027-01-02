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
                pid = wintypes.DWORD(0)
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if not pid.value or not _looks_like_minecraft(title, pid.value):
                    return True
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
            time.sleep(2)
            deadline = time.time() + 20
            while time.time() < deadline and found:
                alive = []
                for hwnd, pid, title in found:
                    try:
                        h = user32.OpenProcess(0x1000, False, int(pid))
                    except Exception:
                        h = 0
                    if h:
                        import ctypes as _ct
                        from ctypes import wintypes as _wt
                        code = _wt.DWORD(0)
                        _ct.windll.kernel32.GetExitCodeProcess(h, _ct.byref(code))
                        _ct.windll.kernel32.CloseHandle(h)
                        if code.value == 259:  # STILL_ACTIVE
                            alive.append((hwnd, pid, title))
                if not alive:
                    break
                time.sleep(0.5)
                for hwnd, pid, title in alive:
                    if time.time() > deadline - 12:
                        try:
                            user32.PostMessageW(hwnd, 0x0010, 0, 0)
                        except Exception:
                            pass
        killed = False
        try:
            import subprocess as _sp
            for pid in _java_minecraft_pids():
                killed = True
                _sp.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True, timeout=20)
        except Exception:
            pass
        return bool(found) or killed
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
# Web UI: HTML/CSS в окне Edge (–app), локальный сервер для моста с Python
# --------------------------------------------------------------------------

UI_HTML = r"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="dark">
<title>Vanta Skins Loader</title>
<style>
@font-face{font-family:Manrope;font-weight:500;font-display:swap;src:url(https://vanta-skins.onrender.com/loader/fonts/Manrope-500.ttf) format("truetype")}
@font-face{font-family:Manrope;font-weight:700;font-display:swap;src:url(https://vanta-skins.onrender.com/loader/fonts/Manrope-700.ttf) format("truetype")}
@font-face{font-family:Unbounded;font-weight:600;font-display:swap;src:url(https://vanta-skins.onrender.com/loader/fonts/Unbounded-600.ttf) format("truetype")}

:root{
  --bg:#0A0812; --panel:rgba(21,17,33,.72); --panel2:rgba(30,24,49,.6);
  --border:rgba(169,137,255,.13); --border2:rgba(169,137,255,.26);
  --text:#EFEAFB; --muted:#9A93B5; --dim:#665E82;
  --accent:#A989FF; --accent2:#5A31D6; --accent3:#7B4DFF;
  --ok:#63E6A0; --warn:#FFB454; --err:#FF6B7A;
}
*{box-sizing:border-box}
html,body{height:100%}
body{
  margin:0; color:var(--text); overflow:hidden; user-select:none;
  font-family:Manrope,"Segoe UI",system-ui,sans-serif;
  -webkit-font-smoothing:antialiased; text-rendering:optimizeLegibility;
  background:
    radial-gradient(900px 520px at 82% -14%, rgba(123,77,255,.38), transparent 62%),
    radial-gradient(760px 460px at 6% 108%, rgba(90,49,214,.28), transparent 64%),
    linear-gradient(180deg,#0B0914 0%,#0E0A1C 55%,#09070F 100%);
  background-attachment:fixed;
}
body::after{
  content:""; position:fixed; inset:0; pointer-events:none; opacity:.35;
  background-image:linear-gradient(rgba(255,255,255,.035) 1px, transparent 1px),
                   linear-gradient(90deg, rgba(255,255,255,.035) 1px, transparent 1px);
  background-size:64px 64px;
  mask-image:radial-gradient(900px 500px at 50% 0%, #000 22%, transparent 78%);
}
.wrap{position:relative; z-index:1; height:100%; display:flex; flex-direction:column; gap:14px; padding:20px 24px 16px}

/* ---------- header ---------- */
header{display:flex; align-items:center; gap:14px; padding-bottom:2px}
.logo{width:42px; height:42px; flex:none; filter:drop-shadow(0 0 18px rgba(169,137,255,.55))}
.brand h1{margin:0; font-family:Unbounded,sans-serif; font-weight:600; font-size:21px; letter-spacing:.01em}
.brand p{margin:3px 0 0; font-size:10px; letter-spacing:.22em; color:var(--dim); text-transform:uppercase}
.badge{margin-left:auto; padding:7px 13px; border-radius:999px; font-size:10px; letter-spacing:.12em;
  color:var(--muted); background:var(--panel); border:1px solid var(--border)}

/* ---------- status ---------- */
.status{
  display:grid; grid-template-columns:1fr auto; gap:18px; align-items:center;
  padding:20px 22px; border-radius:22px; border:1px solid var(--border);
  background:linear-gradient(160deg, rgba(30,23,52,.86), rgba(16,12,27,.8));
  box-shadow:0 24px 60px -30px rgba(90,49,214,.75), inset 0 1px 0 rgba(255,255,255,.04);
  backdrop-filter:blur(14px);
}
.st-top{display:flex; align-items:center; gap:14px}
.dot{position:relative; width:16px; height:16px; border-radius:50%; flex:none; background:var(--dim); transition:background .3s}
.dot::after{content:""; position:absolute; inset:-8px; border-radius:50%; border:1px solid currentColor; opacity:.35; animation:pulse 1.9s ease-out infinite}
.dot.ok{background:var(--ok); color:var(--ok)} .dot.warn{background:var(--warn); color:var(--warn)}
.dot.err{background:var(--err); color:var(--err)} .dot.work{background:var(--accent); color:var(--accent)}
.dot.idle{color:rgba(140,132,170,.6)}
@keyframes pulse{0%{transform:scale(.7); opacity:.55} 70%{transform:scale(1.5); opacity:0} 100%{opacity:0}}
#statusName{font-family:Unbounded,sans-serif; font-weight:600; font-size:26px; letter-spacing:.02em; line-height:1}
#statusHint{margin-top:9px; font-size:13px; color:var(--muted)}
.ring-box{display:flex; flex-direction:column; align-items:center; gap:6px; padding-right:4px}
.ring{width:74px; height:74px; transform:rotate(-90deg)}
.ring circle{fill:none; stroke-width:6; stroke-linecap:round}
.ring .bg{stroke:rgba(255,255,255,.08)}
.ring .fg{stroke:url(#grad); transition:stroke-dashoffset .5s cubic-bezier(.4,0,.2,1)}
.ring-pct{position:relative; margin-top:-52px; font-family:Unbounded,sans-serif; font-size:15px}
.ring-cap{font-size:9px; letter-spacing:.2em; color:var(--dim); margin-top:26px}

/* ---------- metrics ---------- */
.metrics{display:grid; grid-template-columns:repeat(4,1fr); gap:12px}
.card{padding:14px 16px; border-radius:16px; border:1px solid var(--border); background:var(--panel);
  backdrop-filter:blur(10px); min-width:0}
.card .cap{font-size:9px; letter-spacing:.2em; color:var(--dim); text-transform:uppercase}
.card .val{margin-top:8px; font-size:15px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
.card .val.ok{color:var(--ok)} .card .val.warn{color:var(--warn)} .card .val.err{color:var(--err)}

/* ---------- account ---------- */
.account{display:flex; gap:10px; align-items:center}
input{
  flex:1 1 0; min-width:0; height:42px; padding:0 14px; border-radius:13px; color:var(--text);
  background:rgba(16,12,26,.85); border:1px solid var(--border); font-family:inherit; font-size:13px;
  outline:none; transition:border-color .18s, box-shadow .18s;
}
input::placeholder{color:var(--dim)}
input:focus{border-color:var(--border2); box-shadow:0 0 0 4px rgba(169,137,255,.12)}
input.short{flex:0 0 170px}
.btn{
  height:42px; padding:0 18px; border-radius:13px; border:1px solid var(--border); cursor:pointer;
  background:var(--panel); color:var(--muted); font-family:inherit; font-weight:700; font-size:12px;
  letter-spacing:.1em; transition:transform .15s, background .15s, color .15s, border-color .15s;
}
.btn:hover{color:#fff; border-color:var(--border2); background:rgba(35,26,58,.9)}
.btn:active{transform:scale(.97)}
.btn.primary{background:linear-gradient(135deg,#6D45F5,#5A31D6); color:#F4EFFF; border-color:transparent;
  box-shadow:0 10px 28px -12px rgba(123,77,255,.9)}
.btn.primary:hover{background:linear-gradient(135deg,#7C56FF,#6839EC)}
.btn[disabled]{opacity:.5; cursor:default; transform:none}

/* ---------- load ---------- */
#load{
  position:relative; height:60px; border-radius:18px; border:1px solid rgba(169,137,255,.35); cursor:pointer;
  background:linear-gradient(120deg,#5E36DE 0%,#7B4DFF 50%,#5E36DE 100%); background-size:200% 100%;
  color:#F7F3FF; font-family:Unbounded,sans-serif; font-weight:600; font-size:16px; letter-spacing:.26em;
  box-shadow:0 22px 48px -22px rgba(123,77,255,.95), inset 0 1px 0 rgba(255,255,255,.22);
  transition:transform .16s, box-shadow .2s, background-position .6s, opacity .2s;
}
#load:hover{transform:translateY(-1px); background-position:100% 0; box-shadow:0 26px 54px -20px rgba(123,77,255,1)}
#load:active{transform:translateY(1px) scale(.995)}
#load[disabled]{opacity:.45; cursor:default; transform:none}

/* ---------- log ---------- */
.log{flex:1 1 auto; min-height:96px; display:flex; flex-direction:column; border-radius:18px;
  border:1px solid var(--border); background:rgba(13,10,22,.82); backdrop-filter:blur(10px); overflow:hidden}
.log-head{display:flex; align-items:center; gap:8px; padding:11px 18px 0; font-size:9px; letter-spacing:.2em; color:var(--dim)}
.log-body{flex:1; overflow-y:auto; padding:8px 18px 14px; font-family:"Cascadia Mono",Consolas,monospace; font-size:11.5px;
  line-height:1.65; color:#B6ABD2; scrollbar-width:thin; scrollbar-color:rgba(169,137,255,.3) transparent}
.log-body::-webkit-scrollbar{width:8px}
.log-body::-webkit-scrollbar-thumb{background:rgba(169,137,255,.22); border-radius:99px}
.log-body div{white-space:pre-wrap; word-break:break-word}
.log-body div.err{color:var(--err)} .log-body div.ok{color:var(--ok)} .log-body div.acc{color:var(--accent)}

footer{display:flex; justify-content:space-between; font-size:10px; color:var(--dim); letter-spacing:.05em}
footer a{color:var(--dim); text-decoration:none}
</style>
</head>
<body>
<div class="wrap">

  <header>
    <svg class="logo" viewBox="0 0 52 52" aria-hidden="true">
      <defs><linearGradient id="sg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#CBA8FF"/><stop offset="1" stop-color="#7B4DFF"/></linearGradient></defs>
      <path d="M26 1 32 20 51 26 32 32 26 51 20 32 1 26 20 20Z" fill="url(#sg)"/>
      <path d="M26 16 29 23 36 26 29 29 26 36 23 29 16 26 23 23Z" fill="#0B0914"/>
    </svg>
    <div class="brand">
      <h1>VANTA SKINS</h1>
      <p>Injector · Python IDLE</p>
    </div>
    <div class="badge" id="badge">v1.0</div>
  </header>

  <section class="status">
    <div>
      <div class="st-top">
        <span class="dot idle" id="dot"></span>
        <div id="statusName">WAITING</div>
      </div>
      <div id="statusHint">Запусти Minecraft и вернись сюда</div>
    </div>
    <div class="ring-box">
      <svg class="ring" viewBox="0 0 76 76">
        <defs><linearGradient id="grad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#CBA8FF"/><stop offset="1" stop-color="#6C46F0"/></linearGradient></defs>
        <circle class="bg" cx="38" cy="38" r="31"/>
        <circle class="fg" id="ring" cx="38" cy="38" r="31" stroke-dasharray="194.8" stroke-dashoffset="194.8"/>
      </svg>
      <div class="ring-pct" id="pct">0%</div>
      <div class="ring-cap">ГОТОВНОСТЬ</div>
    </div>
  </section>

  <section class="metrics">
    <div class="card"><div class="cap">Процесс</div><div class="val" id="mProcess">не найден</div></div>
    <div class="card"><div class="cap">PID</div><div class="val" id="mPid">—</div></div>
    <div class="card"><div class="cap">Java</div><div class="val" id="mJava">—</div></div>
    <div class="card"><div class="cap">Подписка</div><div class="val" id="mSub">—</div></div>
  </section>

  <section class="account">
    <input id="email" type="email" placeholder="почта" autocomplete="username" spellcheck="false">
    <input id="password" type="password" placeholder="пароль" autocomplete="current-password" class="short">
    <button class="btn primary" id="btnLogin">ВОЙТИ</button>
    <button class="btn" id="btnBrowser">БРАУЗЕР</button>
  </section>

  <button id="load" disabled>LOAD</button>

  <section class="log">
    <div class="log-head">Л О Г</div>
    <div class="log-body" id="logBody"></div>
  </section>

  <footer>
    <span>vanta-skins.onrender.com</span>
    <span>Python IDLE · F5</span>
  </footer>
</div>

<script>
const $ = (id) => document.getElementById(id);
const RING = 194.8;
let logsSeen = 0;

async function api(path, body) {
  const opt = body ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {};
  try { return await (await fetch(path, opt)).json(); } catch (e) { return null; }
}

function dotClass(status) {
  if (status === 'ERROR') return 'err';
  if (status === 'WAITING') return 'idle';
  if (status === 'FOUND' || status === 'SUCCESS') return 'ok';
  if (status === 'CHECKING' || status === 'CONNECTING' || status === 'LOADING') return 'work';
  return 'idle';
}

function render(s) {
  if (!s) return;
  $('statusName').textContent = s.status;
  $('statusName').style.color = s.status === 'ERROR' ? 'var(--err)'
    : s.status === 'SUCCESS' ? 'var(--ok)' : 'var(--text)';
  $('statusHint').textContent = s.hint || '';
  $('dot').className = 'dot ' + dotClass(s.status);

  const p = Math.max(0, Math.min(1, s.progress || 0));
  $('ring').style.strokeDashoffset = String(RING * (1 - p));
  $('pct').textContent = Math.round(p * 100) + '%';

  $('mProcess').textContent = s.process || '—';
  $('mPid').textContent = s.pid || '—';
  $('mJava').textContent = s.java || '—';
  const sub = $('mSub');
  sub.textContent = s.sub || '—';
  sub.className = 'val ' + (s.sub_ok ? 'ok' : (s.sub === 'нет' ? 'warn' : ''));

  $('email').value = $('email').value || s.account || '';
  $('badge').textContent = s.busy ? 'РАБОТАЕТ' : 'v1.0';

  for (const id of ['load', 'btnLogin', 'btnBrowser']) $(id).disabled = !!s.busy;

  const lines = s.logs || [];
  if (lines.length > logsSeen) {
    const body = $('logBody');
    for (let i = logsSeen; i < lines.length; i++) {
      const row = document.createElement('div');
      const text = lines[i];
      if (/ошибк|не удал|ERROR|Attach:/i.test(text)) row.className = 'err';
      else if (/готово|SUCCESS|выполнен/i.test(text)) row.className = 'ok';
      row.textContent = text;
      body.appendChild(row);
    }
    logsSeen = lines.length;
    body.scrollTop = body.scrollHeight;
  }
}

async function tick() { render(await api('/state')); }

$('btnLogin').onclick = async () => {
  await api('/login', {email: $('email').value.trim(), password: $('password').value});
};
$('btnBrowser').onclick = () => api('/browser', {});
$('load').onclick = () => api('/load', {});
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnLogin').click(); });

tick();
setInterval(tick, 600);
</script>
</body>
</html>
"""
#


def _find_edge():
    cands = [
        os.path.join(os.environ.get("ProgramFiles(x86)", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("ProgramFiles", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
    ]
    for p in cands:
        if p and os.path.isfile(p):
            return p
    try:
        found = shutil.which("msedge")
    except Exception:
        found = ""
    return found or ""


def run_web_ui():
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    site = DEFAULT_SITE
    lock = threading.Lock()
    quit_flag = {"on": False}

    st = {
        "status": "WAITING",
        "hint": "Запусти Minecraft и вернись сюда",
        "progress": 0.0,
        "busy": False,
        "process": "не найден",
        "pid": "—",
        "java": "—",
        "sub": "—",
        "sub_ok": False,
        "account": "",
        "logs": [],
    }
    inner = {"token": None, "user": None, "pid": None}

    def log(text):
        with lock:
            st["logs"].append(str(text))
            if len(st["logs"]) > 400:
                del st["logs"][:-400]

    def set_status(name, hint=None):
        with lock:
            st["status"] = name
            if hint is not None:
                st["hint"] = hint

    def set_progress(value):
        with lock:
            st["progress"] = max(0.0, min(1.0, float(value)))

    def set_sub(user):
        ok = is_subscribed(user or {})
        with lock:
            st["sub"] = "активна" if ok else "нет"
            st["sub_ok"] = ok
        return ok

    def apply_login(payload, email):
        inner["token"] = payload.get("token")
        inner["user"] = payload.get("user") or {}
        try:
            save_saved_token(inner["token"], email)
        except Exception:
            pass
        if email:
            with lock:
                st["account"] = email
        return set_sub(inner["user"])

    def start(name, fn, *args):
        if st["busy"]:
            log("Уже выполняется — подожди.")
            return
        with lock:
            st["busy"] = True
            st["progress"] = 0.03

        def wrap():
            try:
                fn(*args)
            except Exception as err:
                log("Ошибка: %s" % err)
                set_status("ERROR", str(err)[:140])
                set_progress(0.0)
            finally:
                with lock:
                    st["busy"] = False
        threading.Thread(target=wrap, daemon=True).start()

    # ---------- задачи ----------
    def login_task(email, password):
        use_email = (email or st.get("account") or "").strip()
        code, payload = login(site, use_email, password or "")
        if code == 200 and (payload or {}).get("token"):
            ok = apply_login(payload, use_email)
            log("Вход выполнен: %s" % use_email)
            set_status("FOUND" if ok else "WAITING",
                       "Подписка активна" if ok else "Нет активной подписки")
            if ok:
                set_progress(1.0)
        elif (payload or {}).get("code") == "EMAIL_NOT_VERIFIED":
            log("Почта не подтверждена — подтверди её на сайте.")
            set_status("ERROR", "Подтверди почту на сайте")
        else:
            msg = (payload or {}).get("error") or ("код %s" % code)
            log("Вход не удался: %s" % msg)
            set_status("ERROR", "Вход не удался")
            set_progress(0.0)

    def browser_task():
        log("Открыл браузер — выбери Google / GitHub / почту.")
        set_status("CHECKING", "Жду вход в браузере")
        code, payload = wait_browser_login(site, log)
        if code == 200 and (payload or {}).get("token"):
            user = (payload or {}).get("user") or {}
            ok = apply_login(payload, user.get("email") or "")
            log("Вход выполнен.")
            set_status("FOUND" if ok else "WAITING",
                       "Подписка активна" if ok else "Нет активной подписки")
        else:
            log((payload or {}).get("error") or "Вход через браузер не удался.")
            set_status("ERROR", "Вход через браузер не удался")
            set_progress(0.0)

    def load_task(pid):
        token = inner["token"]
        set_status("CHECKING", "Проверка подписки")
        code, payload = me(site, token)
        user = (payload or {}).get("user") or payload or {}
        if code != 200 or not set_sub(user):
            raise RuntimeError("Подписка Vanta Skins не активна")

        set_status("CONNECTING", "Загружаю мод и агент")
        mod_jar = download_mod(site, token, log)
        agent_jar = ensure_attach_jar(site, log)
        java_exe = find_java() or "java"
        set_progress(0.5)

        set_status("LOADING", "Подключаюсь к процессу %s" % pid)
        try:
            result = attach_to(pid, agent_jar, mod_jar, java_exe, log)
        except Exception as err:
            result = {"ok": "false", "error": str(err)}

        if str(result.get("ok", "")).lower() == "true":
            log("Java Agent: " + str(result.get("message") or "готово"))
            set_status("SUCCESS", "Vanta Skins активен в игре")
            set_progress(1.0)
            return

        err_text = str(result.get("error") or "агент вернул ошибку")
        if "Mixin" in err_text or "MixinBootstrap" in err_text:
            log("Fabric: горячий attach недоступен — перезапускаю клиент с Vanta Skins.")
        else:
            log("Attach: " + err_text)
        log("На ходу мод не подключить — закрываю игру и перезапускаю тот же клиент с Vanta Skins...")
        set_status("LOADING", "Перезапуск клиента с модом")
        if not relaunch_same_client(mod_jar, log):
            log("Свой клиент не распознан — запускаю Minecraft с Fabric.")
            inject(site, token, log)
        set_status("SUCCESS", "Minecraft перезапущен с Vanta Skins")
        set_progress(1.0)
        return

    # ---------- фоновые наблюдатели ----------
    def poll_process():
        while not quit_flag["on"]:
            try:
                if not st["busy"]:
                    wins = _window_processes()
                    if wins:
                        pid, _title = wins[0]
                        exe = _process_exe(pid)
                        inner["pid"] = pid
                        with lock:
                            st["process"] = "Minecraft"
                            st["pid"] = str(pid)
                            st["java"] = _java_version_of(exe) or "—"
                            if st["status"] in ("WAITING", "FOUND"):
                                st["status"] = "FOUND"
                                st["hint"] = "Minecraft найден — нажми LOAD"
                    else:
                        inner["pid"] = None
                        with lock:
                            st["process"] = "не найден"
                            st["pid"] = "—"
                            st["java"] = "—"
                            if st["status"] in ("WAITING", "FOUND"):
                                st["status"] = "WAITING"
                                st["hint"] = "Запусти Minecraft и вернись сюда"
            except Exception:
                pass
            time.sleep(1.2)

    threading.Thread(target=poll_process, daemon=True).start()

    # ---------- HTTP ----------
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def _send(self, code, body, ctype):
            data = body if isinstance(body, bytes) else body.encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(data)
            except Exception:
                pass

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/" or path == "/index.html":
                self._send(200, UI_HTML, "text/html; charset=utf-8")
            elif path == "/state":
                with lock:
                    snapshot = json.loads(json.dumps(st))
                self._send(200, json.dumps(snapshot, ensure_ascii=False), "application/json; charset=utf-8")
            else:
                self._send(404, "{}", "application/json; charset=utf-8")

        def do_POST(self):
            path = self.path.split("?")[0]
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            try:
                data = json.loads(raw or b"{}")
            except Exception:
                data = {}
            if path == "/login":
                start("login", login_task, data.get("email", ""), data.get("password", ""))
            elif path == "/browser":
                start("browser", browser_task)
            elif path == "/load":
                if not inner["token"]:
                    log("Сначала войди в аккаунт Vanta Skins.")
                    set_status("ERROR", "Нужен вход в аккаунт")
                elif not inner["pid"]:
                    set_status("WAITING", "Minecraft не найден — запусти игру")
                else:
                    start("load", load_task, inner["pid"])
            elif path == "/quit":
                quit_flag["on"] = True
            else:
                self._send(404, "{}", "application/json; charset=utf-8")
                return
            self._send(200, '{"ok":true}', "application/json; charset=utf-8")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = "http://127.0.0.1:%d/" % port

    log("Vanta Skins Loader")
    log("Сайт: %s" % site)

    token, saved_email = saved_launcher_token()
    if token:
        inner["token"] = token
        if saved_email:
            with lock:
                st["account"] = saved_email
        log("Вход из лаунчера" + (": " + saved_email if saved_email else ""))

        def check_saved():
            code, payload = me(site, token)
            if code == 200:
                user = (payload or {}).get("user") or {}
                inner["user"] = user
                set_sub(user)
            else:
                inner["token"] = None
                log("Сохранённый вход не подошёл — войди заново.")
        threading.Thread(target=check_saved, daemon=True).start()

    edge = _find_edge()
    browser = None
    if edge:
        browser = subprocess.Popen(
            [edge, "--app=" + url, "--window-size=1000,800", "--window-position=140,70",
             "--no-first-run", "--disable-features=Translate,msEdgeSidebar"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        try:
            import webbrowser
            webbrowser.open(url)
        except Exception:
            log("Браузер не найден — открой %s вручную." % url)

    try:
        while not quit_flag["on"]:
            if browser is not None and browser.poll() is not None:
                break
            time.sleep(0.4)
    except KeyboardInterrupt:
        pass
    try:
        srv.shutdown()
    except Exception:
        pass


def run_gui():
    try:
        run_web_ui()
    except Exception as err:
        print("Web UI недоступен (%s) — запускаю tkinter-версию." % err)
        run_tk_gui()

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


def _process_cmdline(pid):
    """Командная строка процесса (чтение PEB, x64)."""
    try:
        import ctypes
        from ctypes import wintypes

        k32 = ctypes.windll.kernel32
        ntdll = ctypes.windll.ntdll
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.ReadProcessMemory.restype = wintypes.BOOL
        h = k32.OpenProcess(0x1000 | 0x0010, False, int(pid))
        if not h:
            return ""
        try:
            class PBI(ctypes.Structure):
                _fields_ = [("Reserved1", ctypes.c_void_p),
                            ("PebBaseAddress", ctypes.c_void_p),
                            ("Reserved2", ctypes.c_void_p),
                            ("Reserved3", ctypes.c_void_p),
                            ("UniqueProcessId", ctypes.c_void_p),
                            ("Reserved4", ctypes.c_void_p)]

            pbi = PBI()
            ret = ctypes.c_ulong(0)
            if ntdll.NtQueryInformationProcess(h, 0, ctypes.byref(pbi), ctypes.sizeof(pbi), ctypes.byref(ret)) != 0:
                return ""
            peb = pbi.PebBaseAddress
            if not peb:
                return ""

            def rd(addr, buf, size):
                got = ctypes.c_size_t(0)
                return k32.ReadProcessMemory(h, ctypes.c_void_p(addr), ctypes.byref(buf), size, ctypes.byref(got))

            params = ctypes.c_void_p()
            if not rd(peb + 0x20, params, 8) or not params.value:
                return ""
            ln = ctypes.c_ushort()
            if not rd(params.value + 0x70, ln, 2) or ln.value < 4:
                return ""
            ptr = ctypes.c_void_p()
            if not rd(params.value + 0x78, ptr, 8) or not ptr.value:
                return ""
            buf = ctypes.create_unicode_buffer(ln.value // 2 + 1)
            if not rd(ptr.value, buf, ln.value):
                return ""
            return buf.value
        finally:
            k32.CloseHandle(h)
    except Exception:
        return ""


def _java_minecraft_pids():
    """Процессы игры по командной строке Java — без опоры на заголовок окна."""
    out = []
    try:
        import subprocess as _sp
        for image in ("javaw.exe", "java.exe"):
            try:
                txt = _sp.run(["tasklist", "/FI", "IMAGENAME eq %s" % image, "/FO", "CSV", "/NH"],
                              capture_output=True, text=True, timeout=20).stdout or ""
            except Exception:
                continue
            for line in txt.splitlines():
                cells = [c.strip().strip('"') for c in line.split('","')]
                if len(cells) < 2 or cells[0].lower() != image:
                    continue
                try:
                    pid = int(cells[1])
                except Exception:
                    continue
                cmd = _process_cmdline(pid).lower()
                if ("net.minecraft" in cmd or "minecraft.client.main" in cmd
                        or ".minecraft" in cmd):
                    if pid not in out:
                        out.append(pid)
    except Exception:
        pass
    return out


def _looks_like_minecraft(title, pid):
    """Окно принадлежит Minecraft: по заголовку или по командной строке Java-процесса."""
    low = (title or "").lower()
    if ("minecraft" in low or "lunar client" in low or "axolotl" in low
            or "feather" in low or "badlion" in low):
        return True
    exe = _process_exe(pid).lower()
    if exe.endswith("javaw.exe") or exe.endswith("java.exe"):
        cmd = _process_cmdline(pid).lower()
        return ("net.minecraft" in cmd or "minecraft.client.main" in cmd or ".minecraft" in cmd)
    return False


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
                pid = wintypes.DWORD(0)
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if not pid.value:
                    return True
                if _looks_like_minecraft(title, pid.value):
                    found.append((pid.value, title))
            except Exception:
                pass
            return True

        cb = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows(cb(_enum), 0)
    except Exception:
        found = []
    seen = set(x[0] for x in found)
    try:
        for pid in _java_minecraft_pids():
            if pid not in seen:
                seen.add(pid)
                found.append((pid, "Minecraft"))
    except Exception:
        pass
    return found


def _split_cmdline(cmd):
    """Разбить командную строку Windows на аргументы так же, как Java."""
    try:
        import ctypes
        from ctypes import wintypes

        fn = ctypes.windll.shell32.CommandLineToArgvW
        fn.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_int)]
        fn.restype = ctypes.POINTER(wintypes.LPWSTR)
        argc = ctypes.c_int(0)
        ptr = fn(cmd, ctypes.byref(argc))
        if not ptr:
            return []
        try:
            return [ptr[i] for i in range(argc.value)]
        finally:
            ctypes.windll.kernel32.LocalFree(ptr)
    except Exception:
        return []


def _expand_argfile(argv):
    """Раскрыть @argfile (TLauncher/legacy) в обычные аргументы."""
    out = []
    for a in argv:
        if a.startswith("@") and os.path.isfile(a[1:]):
            try:
                with open(a[1:], "r", encoding="utf-8", errors="ignore") as fh:
                    for line in fh:
                        line = line.strip()
                        if not line:
                            continue
                        if len(line) > 1 and line[0] == '"' and line[-1] == '"':
                            line = line[1:-1]
                        out.append(line)
                continue
            except Exception:
                pass
        out.append(a)
    return out


def _client_launch_argv(pid):
    """Полная команда запуска живого клиента: [exe, args...]."""
    cmd = _process_cmdline(pid)
    if not cmd:
        return []
    argv = _split_cmdline(cmd)
    if not argv:
        return []
    exe = argv[0]
    rest = _expand_argfile(argv[1:])
    return [exe] + rest


def _client_game_dir(argv):
    """--gameDir из аргументов запуска (или '')."""
    for i, a in enumerate(argv):
        if a == "--gameDir" and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith("--gameDir="):
            return a.split("=", 1)[1]
    return ""


def relaunch_same_client(mod_jar, log=print):
    """Закрыть игру и запустить ТОТ ЖЕ клиент (тот же exe и те же аргументы) c модом.

    Возвращает True, если клиент перезапущен.
    """
    try:
        wins = _window_processes()
        if not wins:
            return False
        pid = wins[0][0]
        argv = _client_launch_argv(pid)
        if len(argv) < 2:
            return False
        low = " ".join(argv).lower()
        if "fabric" not in low:
            return False
        exe, rest = argv[0], argv[1:]
        # убираем старые значения addMods, если были
        rest = [a for a in rest if not a.startswith("-Dfabric.addMods=")]
        cwd = _client_game_dir(argv) or ""
        close_running_minecraft(log)
        new_argv = [exe, "-Dfabric.addMods=%s" % mod_jar] + rest
        kwargs = {}
        if cwd and os.path.isdir(cwd):
            kwargs["cwd"] = cwd
        subprocess.Popen(new_argv, close_fds=True, **kwargs)
        log("Клиент перезапущен с Vanta Skins (тот же профиль и моды).")
        return True
    except Exception as err:
        try:
            log("Не удалось перезапустить свой клиент: %s" % err)
        except Exception:
            pass
        return False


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
    cached = os.path.join(cache_dir, "vanta-attach-v2.jar")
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


def run_tk_gui():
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
            log("На ходу мод не подключить — закрываю и перезапускаю Minecraft с Vanta Skins...")
            inject(site, token, log)
            root.after(0, lambda: set_status("SUCCESS", "Minecraft перезапущен с Vanta Skins", C["ok"]))
            root.after(0, lambda: set_progress(1.0))
            return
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
