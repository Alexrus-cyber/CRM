# -*- coding: utf-8 -*-
"""Опциональные системные уведомления настольного приложения."""

from __future__ import annotations

import importlib.util
import sys
import threading

from launcher import APP_NAME

_NOTIFICATION_LOCK = threading.RLock()


def is_supported() -> bool:
    """Проверяет наличие Windows backend Plyer без импорта платформенных API."""
    if not sys.platform.startswith("win"):
        return False
    try:
        return importlib.util.find_spec("plyer") is not None
    except (ImportError, ValueError, AttributeError):
        return False


def notify(title: str, message: str) -> None:
    """Показывает системное Windows balloon-уведомление через Plyer."""
    if not is_supported():
        raise RuntimeError("Системные уведомления Plyer доступны только в Windows-сборке приложения")

    from plyer import notification  # type: ignore[import-not-found]

    with _NOTIFICATION_LOCK:
        notification.notify(
            title=str(title or APP_NAME)[:63],
            message=str(message or "Новое сообщение")[:255],
            app_name=APP_NAME,
            timeout=8,
        )
