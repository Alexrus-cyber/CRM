# -*- coding: utf-8 -*-
"""Открытие локального веб-интерфейса CRM в отдельном окне приложения.

Стратегии по убыванию приоритета:
1. Нативное окно WebView2 / WebKit через `pywebview` (`webview.create_window`).
2. Отдельное окно браузера без адресной строки (`msedge --app=...` / `chrome --app=...`)
   с выделенным профилем, чтобы закрытие окна корректно завершало приложение.
3. Системный браузер по умолчанию (`webbrowser.open`).
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path
from typing import Any, Callable, List, Optional

from launcher import APP_NAME, settings as settings_mod

_WEBVIEW_LOCK = threading.Lock()
_ACTIVE_WEBVIEW_WINDOW: Any = None
_ACTIVE_WEBVIEW_MOD: Any = None


def has_active_pywebview() -> bool:
    with _WEBVIEW_LOCK:
        return _ACTIVE_WEBVIEW_WINDOW is not None and _ACTIVE_WEBVIEW_MOD is not None


def _normalize_dialog_result(res: Any) -> str:
    if not res:
        return ""
    if isinstance(res, (list, tuple)):
        return str(res[0] or "").strip() if res else ""
    return str(res).strip()


def save_file_dialog(default_name: str, initial_dir: str = "") -> Optional[str]:
    """Открывает нативный диалог «Сохранить как…» в окне pywebview.

    Возвращает:
    - выбранный путь (непустая строка);
    - "" если пользователь отменил выбор;
    - None если активного окна pywebview нет или диалог не поддерживается.
    """
    with _WEBVIEW_LOCK:
        win = _ACTIVE_WEBVIEW_WINDOW
        wv = _ACTIVE_WEBVIEW_MOD
    if win is None or wv is None:
        return None
    file_dialog_cls = getattr(wv, "FileDialog", None)
    save_mode = getattr(file_dialog_cls, "SAVE", None) if file_dialog_cls is not None else None
    if save_mode is None:
        save_mode = getattr(wv, "SAVE_DIALOG", 30)
    target_dir = initial_dir.strip() if initial_dir else ""
    if not target_dir:
        dl_dir = Path.home() / "Downloads"
        target_dir = str(dl_dir if dl_dir.is_dir() else Path.home())
    try:
        res = win.create_file_dialog(save_mode, directory=target_dir, save_filename=str(default_name or "file.bin"))
        return _normalize_dialog_result(res)
    except Exception:
        return None


def pick_folder_dialog(initial_dir: str = "") -> Optional[str]:
    """Открывает нативный диалог выбора папки в окне pywebview (или None если окна нет)."""
    with _WEBVIEW_LOCK:
        win = _ACTIVE_WEBVIEW_WINDOW
        wv = _ACTIVE_WEBVIEW_MOD
    if win is None or wv is None:
        return None
    file_dialog_cls = getattr(wv, "FileDialog", None)
    folder_mode = getattr(file_dialog_cls, "FOLDER", None) if file_dialog_cls is not None else None
    if folder_mode is None:
        folder_mode = getattr(wv, "FOLDER_DIALOG", 20)
    target_dir = initial_dir.strip() if initial_dir else str(Path.home())
    try:
        res = win.create_file_dialog(folder_mode, directory=target_dir)
        return _normalize_dialog_result(res)
    except Exception:
        return None


def _app_profile_dir() -> Path:
    base = settings_mod.config_dir() / "browser_profile"
    base.mkdir(parents=True, exist_ok=True)
    return base


def _candidate_app_browsers() -> List[str]:
    found: List[str] = []
    if sys.platform.startswith("win"):
        pf = os.environ.get("ProgramFiles", r"C:\Program Files")
        pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
        local = os.environ.get("LocalAppData", "")
        candidates = [
            Path(pf86) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            Path(pf) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            Path(pf) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(pf86) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(local) / "Google" / "Chrome" / "Application" / "chrome.exe" if local else Path("/nonexistent"),
            Path(local) / "Yandex" / "YandexBrowser" / "Application" / "browser.exe" if local else Path("/nonexistent"),
        ]
        for p in candidates:
            if p.is_file():
                found.append(str(p))
    else:
        for name in ("microsoft-edge", "google-chrome", "chromium", "chromium-browser"):
            path = shutil.which(name)
            if path:
                found.append(path)
    return found


def open_with_pywebview(url: str, title: str = "CRM ИИ и Агенты") -> bool:
    """Пытается открыть URL в нативном окне pywebview. Возвращает False, если недоступно."""
    try:
        import webview  # type: ignore[import-not-found]
    except ImportError:
        return False

    try:
        storage_dir = str(settings_mod.config_dir() / "webview_storage")
        Path(storage_dir).mkdir(parents=True, exist_ok=True)
        wv_settings = getattr(webview, "settings", None)
        if isinstance(wv_settings, dict):
            wv_settings["ALLOW_DOWNLOADS"] = True
        win = webview.create_window(
            title,
            url,
            width=1380,
            height=880,
            min_size=(1000, 660),
            text_select=True,
        )
        with _WEBVIEW_LOCK:
            globals()["_ACTIVE_WEBVIEW_WINDOW"] = win
            globals()["_ACTIVE_WEBVIEW_MOD"] = webview
        try:
            webview.start(private_mode=False, storage_path=storage_dir)
        finally:
            with _WEBVIEW_LOCK:
                globals()["_ACTIVE_WEBVIEW_WINDOW"] = None
                globals()["_ACTIVE_WEBVIEW_MOD"] = None
        return True
    except BaseException as exc:  # noqa: BLE001 — fallback на Edge/Chrome
        print(f"[{APP_NAME}] pywebview недоступен ({exc}), переключаюсь на app-окно браузера", file=sys.stderr)
        return False


def open_with_browser_app(url: str) -> bool:
    """Открывает URL в Edge/Chrome с `--app=...` (без адресной строки) и ждёт закрытия."""
    browsers = _candidate_app_browsers()
    if not browsers:
        return False
    profile = _app_profile_dir()
    for exe in browsers:
        cmd = [
            exe,
            f"--app={url}",
            f"--user-data-dir={profile}",
            "--window-size=1380,880",
            "--no-first-run",
            "--no-default-browser-check",
        ]
        try:
            proc = subprocess.Popen(cmd)
            rc = proc.wait()
            if rc != 0:
                print(
                    f"[{APP_NAME}] браузер {Path(exe).name} завершился с кодом {rc}, пробую следующий вариант",
                    file=sys.stderr,
                )
                continue
            return True
        except OSError:
            continue
    return False


def detect_window_backend() -> str:
    """Возвращает название доступного способа открытия окна (для диагностики и тестов)."""
    try:
        import webview  # type: ignore[import-not-found]  # noqa: F401
        return "pywebview"
    except ImportError:
        pass
    if _candidate_app_browsers():
        return "browser_app"
    return "webbrowser"


def open_desktop_window(
    url: str,
    *,
    headless: bool = False,
    on_ready: Optional[Callable[[str], None]] = None,
) -> int:
    """Запускает настольное окно и блокируется до его закрытия."""
    if headless:
        print(f"[{APP_NAME}] локальный интерфейс доступен по адресу:\n{url}", flush=True)
        if on_ready:
            on_ready(url)
        try:
            while True:
                time.sleep(1.0)
        except KeyboardInterrupt:
            return 0

    if on_ready:
        on_ready(url)

    if open_with_pywebview(url):
        return 0

    if open_with_browser_app(url):
        return 0

    print(f"[{APP_NAME}] открываю интерфейс в системном браузере: {url}", flush=True)
    webbrowser.open(url)
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        return 0
