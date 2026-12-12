# -*- coding: utf-8 -*-
"""Локальный HTTP/SSE-сервер десктопного Harness-приложения CRM.

Объединяет в одном локальном процессе:
  1. Раздачу встроенного Web-UI (`launcher/ui/`) в стиле Nova CRM;
  2. Подключение и проксирование к БД CRM по учётке сайта (`Authorization: Bearer`);
  3. Управление встроенными процессами Агента (`agent/agent.py`) и Оператора
     (`agent/desktop_operator.py`) прямо внутри приложения/.exe;
  4. Двусторонний мост Агента (`/api/launcher/agent/prepare` + локальный `/run` +
     `/api/launcher/agent/events`) и прямое проксирование Sandbox и Approve;
  5. Поддержку локальных моделей ПК (`127.0.0.1` / LAN) даже при работе
     с удалённым сервером CRM.
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import importlib.util
import json
import math
import mimetypes
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Tuple

from launcher import (
    APP_NAME,
    APP_VERSION,
    bundle,
    commands,
    crm_client,
    deps,
    desktop_window,
    file_extract,
    notification_service,
)
from launcher import settings as settings_mod
from launcher.catalog import PROVIDER_PRESETS, REASONING_MODES, agent_by_id, load_catalog
from launcher.runner import AgentRun

MAX_LOG_LINES = 2500
HEARTBEAT_INTERVAL_SEC = 10.0

UI_MIME_MAP = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


def _find_free_port(preferred: int = 0) -> int:
    if preferred > 0:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.3)
            if sock.connect_ex(("127.0.0.1", preferred)) != 0:
                return preferred
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _normalize_ai_base(raw: str) -> str:
    clean = (raw or "").strip().rstrip("/")
    if not clean:
        return ""
    if not (clean.startswith("http://") or clean.startswith("https://")):
        clean = "http://" + clean
    return clean


def _estimate_tokens(text: Any) -> int:
    if not text:
        return 0
    return max(1, (len(str(text)) + 3) // 4)


def _safe_int(value: Any, default: int = 0) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(round(float(value)))
    except (TypeError, ValueError, OverflowError):
        return default


def _split_rag_chunks(text: str, chunk_size: int = 1600, overlap: int = 160) -> List[str]:
    clean = str(text or "").strip()
    if not clean:
        return []
    chunks: List[str] = []
    pos = 0
    n = len(clean)
    while pos < n:
        end = min(pos + chunk_size, n)
        if end < n:
            nl = clean.rfind("\n", pos + int(chunk_size * 0.5), end)
            if nl > pos:
                end = nl
        piece = clean[pos:end].strip()
        if piece:
            chunks.append(piece)
        if end >= n:
            break
        nxt = max(end - overlap, pos + 1)
        pos = nxt
    return chunks


def _read_system_clipboard() -> str:
    if sys.platform.startswith("win"):
        try:
            import ctypes

            user32 = ctypes.windll.user32  # type: ignore[attr-defined]
            kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
            user32.OpenClipboard.argtypes = [ctypes.c_void_p]
            user32.GetClipboardData.restype = ctypes.c_void_p
            kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
            kernel32.GlobalLock.restype = ctypes.c_void_p
            kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
            if user32.OpenClipboard(None):
                try:
                    handle = user32.GetClipboardData(13)  # CF_UNICODETEXT
                    if handle:
                        ptr = kernel32.GlobalLock(handle)
                        if ptr:
                            try:
                                return ctypes.wstring_at(ptr) or ""
                            finally:
                                kernel32.GlobalUnlock(handle)
                finally:
                    user32.CloseClipboard()
        except Exception:
            pass
    elif sys.platform == "darwin":
        try:
            res = subprocess.run(["pbpaste"], capture_output=True, text=True, timeout=3.0)
            if res.returncode == 0:
                return res.stdout or ""
        except Exception:
            pass
    else:
        for cmd in (["wl-paste", "-n"], ["xclip", "-o", "-selection", "clipboard"], ["xsel", "-ob"]):
            if not shutil.which(cmd[0]):
                continue
            try:
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=3.0)
                if res.returncode == 0:
                    return res.stdout or ""
            except Exception:
                continue
    if sys.modules.get("tkinter") or os.environ.get("DISPLAY") or sys.platform.startswith("win"):
        try:
            import tkinter as tk  # type: ignore

            r = tk.Tk()
            r.withdraw()
            try:
                return str(r.clipboard_get() or "")
            finally:
                r.destroy()
        except Exception:
            pass
    return ""


def _write_system_clipboard(text: str) -> bool:
    val = str(text or "")
    if sys.platform.startswith("win"):
        try:
            import ctypes

            user32 = ctypes.windll.user32  # type: ignore[attr-defined]
            kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
            raw = (val + "\0").encode("utf-16-le")
            kernel32.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
            kernel32.GlobalAlloc.restype = ctypes.c_void_p
            kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
            kernel32.GlobalLock.restype = ctypes.c_void_p
            kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
            user32.OpenClipboard.argtypes = [ctypes.c_void_p]
            user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
            user32.SetClipboardData.restype = ctypes.c_void_p
            h_mem = kernel32.GlobalAlloc(0x0042, len(raw))  # GHND = GMEM_MOVEABLE | GMEM_ZEROINIT
            if h_mem:
                ptr = kernel32.GlobalLock(h_mem)
                if ptr:
                    ctypes.memmove(ptr, raw, len(raw))
                    kernel32.GlobalUnlock(h_mem)
                    if user32.OpenClipboard(None):
                        try:
                            user32.EmptyClipboard()
                            if user32.SetClipboardData(13, h_mem):
                                return True
                        finally:
                            user32.CloseClipboard()
        except Exception:
            pass
    elif sys.platform == "darwin":
        try:
            res = subprocess.run(["pbcopy"], input=val, text=True, timeout=3.0)
            if res.returncode == 0:
                return True
        except Exception:
            pass
    else:
        for cmd in (["wl-copy"], ["xclip", "-i", "-selection", "clipboard"], ["xsel", "-ib"]):
            if not shutil.which(cmd[0]):
                continue
            try:
                res = subprocess.run(cmd, input=val, text=True, timeout=3.0)
                if res.returncode == 0:
                    return True
            except Exception:
                continue
    if sys.modules.get("tkinter") or os.environ.get("DISPLAY") or sys.platform.startswith("win"):
        try:
            import tkinter as tk  # type: ignore

            r = tk.Tk()
            r.withdraw()
            try:
                r.clipboard_clear()
                r.clipboard_append(val)
                r.update()
                return True
            finally:
                r.destroy()
        except Exception:
            pass
    return False


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


def _local_opener(*, follow_redirects: bool = True) -> urllib.request.OpenerDirector:
    if follow_redirects:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())


def _extract_model_capabilities(model_id: str, meta: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """Определяет возможности модели (vision, reasoning, contextLength) для UI."""
    low = (model_id or "").lower()
    raw_caps: List[str] = []
    ctx_len: Optional[int] = None
    max_out: Optional[int] = None
    supports_vision: Optional[bool] = None
    supports_tools: Optional[bool] = None
    supports_reasoning = False
    efforts: List[str] = []

    if isinstance(meta, Mapping):
        for key in ("context_length", "max_context_length", "max_model_len", "n_ctx"):
            val = meta.get(key)
            if isinstance(val, (int, float)) and val > 0:
                ctx_len = int(val)
                break
        if isinstance(meta.get("top_provider"), Mapping):
            tp = meta["top_provider"]
            if ctx_len is None and isinstance(tp.get("context_length"), (int, float)):
                ctx_len = int(tp["context_length"])
            if isinstance(tp.get("max_completion_tokens"), (int, float)):
                max_out = int(tp["max_completion_tokens"])
        caps = meta.get("capabilities")
        if isinstance(caps, list):
            raw_caps.extend(str(c) for c in caps)
        elif isinstance(caps, Mapping):
            for k, v in caps.items():
                if v:
                    raw_caps.append(str(k))
        sp = meta.get("supported_parameters")
        if isinstance(sp, list):
            for p in sp:
                ps = str(p).lower()
                if ps in ("reasoning", "include_reasoning", "reasoning_effort", "thinking_budget"):
                    supports_reasoning = True
                if ps == "tools":
                    supports_tools = True
        arch = meta.get("architecture")
        if isinstance(arch, Mapping):
            mods = arch.get("input_modalities")
            if isinstance(mods, list) and any(str(m).lower() == "image" for m in mods):
                supports_vision = True
        if str(meta.get("type") or "").lower() == "vlm":
            supports_vision = True

    caps_lower = " ".join(raw_caps).lower()
    if "vision" in caps_lower or "image" in caps_lower or "vlm" in caps_lower:
        supports_vision = True
    if "tool" in caps_lower:
        supports_tools = True
    if "thinking" in caps_lower or "reasoning" in caps_lower:
        supports_reasoning = True

    if supports_vision is None:
        if any(k in low for k in ("-vl", "vl-", "vision", "gpt-4o", "gpt-4.1", "gpt-5", "claude-3", "claude-4", "gemini", "pixtral", "llava", "minicpm-v", "qwen3-vl", "qwen2.5-vl", "qwen3.5")):
            supports_vision = True
    if not supports_reasoning:
        if any(k in low for k in ("qwen3", "qwq", "deepseek-r1", "deepseek-reasoner", "o1", "o3", "o4", "gpt-oss", "thinking", "reason", "claude-3.7", "claude-4", "gemini-2.5", "gemini-3")):
            supports_reasoning = True

    modes = ["default"]
    if supports_reasoning:
        modes.extend(["off", "low", "medium", "high", "max", "budget"])
    else:
        modes.extend(["off", "low", "medium", "high"])

    return {
        "model": model_id,
        "source": "metadata" if meta else "heuristic",
        "supportsReasoning": supports_reasoning,
        "reasoningModes": modes,
        "rawEfforts": efforts,
        "supportsThinkingBudget": supports_reasoning,
        "supportsEnableThinking": "qwen" in low or "unsloth" in low or supports_reasoning,
        "supportsVision": supports_vision,
        "supportsTools": supports_tools if supports_tools is not None else True,
        "contextLength": ctx_len,
        "maxOutputTokens": max_out,
        "rawCapabilities": raw_caps,
        "note": "Локальная инспекция модели" if meta else "По названию модели",
    }


def _http_json_local(method: str, url: str, headers: Optional[Mapping[str, str]] = None, body: Any = None, timeout: float = 8.0) -> Tuple[int, Dict[str, Any]]:
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method.upper())
    req.add_header("Accept", "application/json")
    if body is not None:
        req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        if v:
            req.add_header(k, v)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            parsed = json.loads(raw or "{}")
            return int(getattr(resp, "status", 200) or 200), parsed if isinstance(parsed, dict) else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw or "{}")
        except json.JSONDecodeError:
            parsed = {}
        return int(exc.code), parsed if isinstance(parsed, dict) else {"error": raw[:300]}
    except Exception as exc:
        return 0, {"error": str(exc)}


def _inspect_local_models(base_url: str, api_key: str, target_model: str = "") -> Tuple[int, Dict[str, Any]]:
    base = _normalize_ai_base(base_url)
    if not base:
        return 400, {"error": "Укажите Base URL модели"}
    headers: Dict[str, str] = {}
    if api_key.strip():
        headers["Authorization"] = f"Bearer {api_key.strip()}"

    status, data = _http_json_local("GET", f"{base}/models", headers=headers, timeout=8.0)
    if status == 0:
        return 502, {"error": f"Нет связи с {base}: {data.get('error', 'ошибка сети')}. Проверьте, что локальный сервер модели запущен."}
    if status >= 400:
        return 502, {"error": str(data.get("error") or f"Сервер модели ответил HTTP {status}")}

    raw_items = data.get("data") if isinstance(data.get("data"), list) else (data.get("models") if isinstance(data.get("models"), list) else [])
    meta_by_id: Dict[str, Dict[str, Any]] = {}
    models: List[str] = []
    for item in raw_items:
        if not isinstance(item, Mapping):
            continue
        mid = str(item.get("id") or item.get("model") or item.get("name") or "").strip()
        if not mid or mid in meta_by_id:
            continue
        models.append(mid)
        meta_by_id[mid] = dict(item)
    models.sort()

    # Пробуем LM Studio /api/v0/models или /api/v1/models
    parsed = urllib.parse.urlparse(base)
    origin = f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""
    if origin:
        for lms_path in ("/api/v0/models", "/api/v1/models"):
            st2, lms = _http_json_local("GET", f"{origin}{lms_path}", headers=headers, timeout=2.0)
            if st2 == 200:
                arr = lms.get("data") if isinstance(lms.get("data"), list) else (lms.get("models") if isinstance(lms.get("models"), list) else [])
                for item in arr:
                    if isinstance(item, Mapping):
                        mid = str(item.get("id") or item.get("key") or "").strip()
                        if mid:
                            merged = dict(meta_by_id.get(mid, {}))
                            merged.update(item)
                            meta_by_id[mid] = merged

    caps_by_model = {mid: _extract_model_capabilities(mid, meta_by_id.get(mid)) for mid in models}
    focus = target_model.strip() or (models[0] if models else "")
    focus_cap = caps_by_model.get(focus) or (_extract_model_capabilities(focus, meta_by_id.get(focus)) if focus else None)
    return 200, {
        "ok": True,
        "models": models,
        "capabilitiesByModel": caps_by_model,
        "capabilities": focus_cap,
    }


def _rewrite_sandbox_preview_html(html_text: str, project_base: str, ht_query: str) -> str:
    base_href = project_base.rstrip("/") + "/"
    extra_tag = f'<base href="{base_href}">'
    if re.search(r"<head\b[^>]*>", html_text, re.IGNORECASE):
        rewritten = re.sub(r"(<head\b[^>]*>)", rf"\1{extra_tag}", html_text, count=1, flags=re.IGNORECASE)
    else:
        rewritten = extra_tag + html_text
    # Добавляем ?ht=... на внутренние ссылки, если они ссылаются на /api/ai/agent/sandbox/preview/
    if ht_query:
        rewritten = rewritten.replace('src="/api/ai/agent/sandbox/', f'src="/api/ai/agent/sandbox/')
    return rewritten


class HarnessServer:
    """Локальный сервер приложения, управляющий CRM-прокси, Агентом и Оператором."""

    def __init__(
        self,
        *,
        settings_path: Optional[Path] = None,
        port: int = 0,
        app_token: Optional[str] = None,
    ) -> None:
        self.settings_path = settings_path or settings_mod.config_path()
        self.settings: settings_mod.LaunchSettings = settings_mod.load(self.settings_path)
        self.catalog = load_catalog(settings_mod.config_dir() / "agents.json")
        self.app_token = app_token or secrets.token_urlsafe(32)
        self.port = port
        self._httpd: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.RLock()

        # Встроенные процессы (Агент и Оператор)
        self._agent_run: Optional[AgentRun] = None
        self._agent_port: int = int(self.settings.values_for(agent_by_id(self.catalog, "chat_agent")).get("port") or 8899) if agent_by_id(self.catalog, "chat_agent") else 8899
        self._agent_http_token: str = ""
        self._agent_logs: List[str] = []

        self._operator_run: Optional[AgentRun] = None
        self._operator_logs: List[str] = []
        self._server_logs: List[str] = []
        self._sandbox_mod: Any = None
        self._sandbox_synced_roots: set[str] = set()

        # Не-передаваемые в браузер одноразовые nonces для /approve
        self._approval_nonces: Dict[str, str] = {}
        self._pick_folder_cb: Optional[Callable[[], str]] = None
        self._save_file_cb: Optional[Callable[[str], Optional[str]]] = None

    def _log_server_error(self, msg: str) -> None:
        line = f"[{time.strftime('%H:%M:%S')}] {msg}"
        with self._lock:
            self._server_logs.append(line)
            if len(self._server_logs) > 500:
                del self._server_logs[: len(self._server_logs) - 500]

    def set_folder_picker(self, cb: Optional[Callable[[], str]]) -> None:
        self._pick_folder_cb = cb

    def set_file_saver(self, cb: Optional[Callable[[str], Optional[str]]]) -> None:
        self._save_file_cb = cb

    @property
    def token(self) -> str:
        return self.app_token

    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def entry_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/?ht={urllib.parse.quote(self.app_token)}"

    def start(self) -> int:
        server = self

        class RequestHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            disable_nagle_algorithm = True

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def send_response(self, code: int, message: Optional[str] = None) -> None:
                self._headers_sent = True
                super().send_response(code, message)

            def _read_body(self, max_bytes: int = 64 * 1024 * 1024) -> bytes:
                self._body_consumed = True
                raw_len = self.headers.get("Content-Length")
                if not raw_len:
                    return b""
                try:
                    length = int(raw_len)
                except ValueError:
                    return b""
                if length <= 0:
                    return b""
                if length > max_bytes:
                    self.close_connection = True
                    raise ValueError("Слишком большой запрос")
                return self.rfile.read(length)

            def _drain_unread_body(self) -> None:
                if getattr(self, "_body_consumed", False):
                    return
                raw_len = self.headers.get("Content-Length")
                if not raw_len:
                    self._body_consumed = True
                    return
                try:
                    length = int(raw_len)
                except ValueError:
                    self.close_connection = True
                    return
                if length <= 0:
                    self._body_consumed = True
                    return
                if length > 128 * 1024:
                    self.close_connection = True
                    return
                try:
                    self.rfile.read(length)
                    self._body_consumed = True
                except OSError:
                    self.close_connection = True

            def _send_bytes(self, status: int, content_type: str, data: bytes, extra_headers: Optional[Mapping[str, str]] = None) -> None:
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    if extra_headers:
                        for k, v in extra_headers.items():
                            self.send_header(k, v)
                    self.end_headers()
                    if data and self.command != "HEAD":
                        self.wfile.write(data)
                    self.wfile.flush()
                except (OSError, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True

            def _send_json(self, status: int, payload: Any) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self._send_bytes(status, "application/json; charset=utf-8", raw)

            def _query_params(self) -> Dict[str, List[str]]:
                parsed = urllib.parse.urlparse(self.path)
                return urllib.parse.parse_qs(parsed.query, keep_blank_values=True)

            def _is_authorized_api(self) -> bool:
                origin = (self.headers.get("Origin") or "").strip()
                if origin:
                    allowed_origins = {f"http://127.0.0.1:{server.port}", f"http://localhost:{server.port}"}
                    if origin not in allowed_origins:
                        return False
                hdr_tok = (self.headers.get("X-Harness-Token") or "").strip()
                if hdr_tok and secrets.compare_digest(hdr_tok.encode(), server.app_token.encode()):
                    return True
                q_tok = (self._query_params().get("ht") or [""])[0].strip()
                if q_tok and secrets.compare_digest(q_tok.encode(), server.app_token.encode()):
                    return True
                # Разрешаем referer с правильным ht в пути preview для вложенных ассетов (CSS/JS/images)
                ref = (self.headers.get("Referer") or "").strip()
                parsed_path = urllib.parse.urlparse(self.path).path
                if parsed_path.startswith("/api/ai/agent/sandbox/preview/") or parsed_path.startswith("/api/ai/agent/sandbox/proxy/"):
                    if ref.startswith(f"http://127.0.0.1:{server.port}/") or ref.startswith(f"http://localhost:{server.port}/"):
                        return True
                return False

            def do_OPTIONS(self) -> None:  # noqa: N802
                self._headers_sent = False
                self._body_consumed = False
                try:
                    self._send_bytes(204, "text/plain", b"")
                finally:
                    self._drain_unread_body()

            def do_HEAD(self) -> None:  # noqa: N802
                self._dispatch()

            def do_GET(self) -> None:  # noqa: N802
                self._dispatch()

            def do_POST(self) -> None:  # noqa: N802
                self._dispatch()

            def do_PUT(self) -> None:  # noqa: N802
                self._dispatch()

            def do_PATCH(self) -> None:  # noqa: N802
                self._dispatch()

            def do_DELETE(self) -> None:  # noqa: N802
                self._dispatch()

            def _dispatch(self) -> None:
                self._headers_sent = False
                self._body_consumed = False
                parsed = urllib.parse.urlparse(self.path)
                path = parsed.path or "/"

                try:
                    if self.headers.get("Host", "").lower() not in {
                        f"127.0.0.1:{server.port}", f"localhost:{server.port}",
                    }:
                        self._send_json(403, {"error": "Недопустимый адрес локального сервера"})
                        return
                    if not path.startswith("/api/"):
                        self._serve_ui(path)
                        return

                    if not self._is_authorized_api():
                        self._send_json(403, {"error": "Неверный локальный токен приложения"})
                        return

                    server.handle_api(self, path, parsed.query)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True
                except Exception as exc:
                    self.close_connection = True
                    tb = traceback.format_exc()
                    server._log_server_error(f"{self.command} {path}: {exc}\n{tb[-600:]}")
                    if not getattr(self, "_headers_sent", False):
                        self._send_json(500, {"error": "Внутренняя ошибка локального сервера"})
                    else:
                        try:
                            err_frame = f"event: error\ndata: {json.dumps({'message': str(exc)}, ensure_ascii=False)}\n\n"
                            self.wfile.write(err_frame.encode("utf-8"))
                            self.wfile.flush()
                        except OSError:
                            pass
                finally:
                    self._drain_unread_body()

            def _serve_ui(self, req_path: str) -> None:
                ui_root = bundle.ui_dir()
                rel = "index.html" if req_path in ("/", "") else req_path.lstrip("/")
                if ".." in Path(rel).parts or rel.startswith("/"):
                    self._send_json(404, {"error": "Not found"})
                    return
                target = (ui_root / rel).resolve()
                try:
                    target.relative_to(ui_root.resolve())
                except ValueError:
                    self._send_json(404, {"error": "Not found"})
                    return
                if not target.is_file():
                    self._send_json(404, {"error": "UI asset not found"})
                    return
                raw = target.read_bytes()
                if target.name.lower() == "index.html":
                    if not self._is_authorized_api():
                        self._send_json(403, {"error": "Откройте приложение через лаунчер"})
                        return
                    text = raw.decode("utf-8", "replace")
                    text = text.replace("{{HARNESS_TOKEN}}", server.app_token)
                    text = text.replace("{{APP_VERSION}}", APP_VERSION)
                    raw = text.encode("utf-8")
                ext = target.suffix.lower()
                mime = UI_MIME_MAP.get(ext) or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                self._send_bytes(200, mime, raw, {
                    "Referrer-Policy": "no-referrer",
                    "X-Frame-Options": "DENY",
                })

        bind_port = self.port if self.port > 0 else 0
        self._httpd = ThreadingHTTPServer(("127.0.0.1", bind_port), RequestHandler)
        self._httpd.daemon_threads = True
        self.port = int(self._httpd.server_address[1])
        self._thread = threading.Thread(target=self._httpd.serve_forever, name="crm-harness-http", daemon=True)
        self._thread.start()
        return self.port

    def shutdown(self) -> None:
        self.stop_agent_process()
        self.stop_operator_process()
        if self._httpd is not None:
            try:
                self._httpd.shutdown()
                self._httpd.server_close()
            except OSError:
                pass
            self._httpd = None
        self.save_settings()

    def save_settings(self) -> None:
        try:
            settings_mod.save(self.settings, self.settings_path)
        except OSError:
            pass

    # ------------------------------------------------------------------
    # Управление процессами Агента и Оператора
    # ------------------------------------------------------------------
    def _drain_process_logs(self, run: Optional[AgentRun], target_logs: List[str]) -> None:
        if run is None:
            return
        new_lines = run.poll_lines(limit=1000)
        if new_lines:
            target_logs.extend(new_lines)
            if len(target_logs) > MAX_LOG_LINES:
                del target_logs[: len(target_logs) - MAX_LOG_LINES]

    def is_agent_running(self) -> bool:
        with self._lock:
            self._drain_process_logs(self._agent_run, self._agent_logs)
            return self._agent_run is not None and self._agent_run.is_running()

    def is_operator_running(self) -> bool:
        with self._lock:
            self._drain_process_logs(self._operator_run, self._operator_logs)
            return self._operator_run is not None and self._operator_run.is_running()

    def agent_health(self) -> Dict[str, Any]:
        running = self.is_agent_running()
        port = self._agent_port
        headers: Dict[str, str] = {}
        if self._agent_http_token:
            headers["Authorization"] = f"Bearer {self._agent_http_token}"
        status, data = _http_json_local("GET", f"http://127.0.0.1:{port}/health", headers=headers, timeout=2.5)
        available = status == 200 and bool(data.get("ok", True))
        chat_spec = agent_by_id(self.catalog, "chat_agent")
        vals = self.settings.values_for(chat_spec) if chat_spec else {}
        return {
            "available": available,
            "running": running,
            "port": port,
            "endpoint": f"http://127.0.0.1:{port}",
            "workspace": str(vals.get("workspace") or settings_mod.workspace_dir()),
            "sandboxRoot": str(self._sandbox_root()),
            **(data if isinstance(data, dict) and status == 200 else {}),
        }

    def _load_sandbox_module(self) -> Any:
        if self._sandbox_mod is not None:
            return self._sandbox_mod
        sb_path = bundle.agents_dir() / "sandbox.py"
        if not sb_path.is_file():
            return None
        spec = importlib.util.spec_from_file_location("crm_agent_sandbox", str(sb_path))
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self._sandbox_mod = mod
        return mod

    def _sandbox_root(self, workspace_override: Optional[Path] = None) -> Path:
        if workspace_override is not None:
            ws_dir = workspace_override
        else:
            chat_spec = agent_by_id(self.catalog, "chat_agent")
            vals = self.settings.values_for(chat_spec) if chat_spec else {}
            ws_raw = str(vals.get("workspace") or "").strip()
            ws_dir = Path(ws_raw).expanduser() if ws_raw else settings_mod.workspace_dir()
        root = (ws_dir / "sandbox").resolve(strict=False)
        try:
            root.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        self._sync_legacy_sandbox(root)
        return root

    def _sync_legacy_sandbox(self, primary_root: Path) -> None:
        key = str(primary_root)
        if key in self._sandbox_synced_roots:
            return
        self._sandbox_synced_roots.add(key)

        candidates: List[Path] = [
            primary_root.parent / ".crm_agent_sandbox",
            settings_mod.workspace_dir() / "sandbox",
            bundle.agents_dir() / "sandbox",
            bundle.bundle_root() / "sandbox",
        ]
        if getattr(sys, "frozen", False):
            candidates.append(Path(sys.executable).resolve().parent / "sandbox")
        else:
            candidates.append(Path.cwd() / "sandbox")

        p_res = primary_root.resolve(strict=False)
        for cand in candidates:
            try:
                c_res = cand.resolve(strict=False)
                if c_res == p_res or not c_res.is_dir():
                    continue
                # Защита от рекурсивного копирования, если один путь вложен в другой
                if str(c_res).startswith(str(p_res) + os.sep) or str(p_res).startswith(str(c_res) + os.sep):
                    continue
                for entry in c_res.iterdir():
                    if entry.name.startswith(".tmp") or entry.name == ".DS_Store":
                        continue
                    dest = p_res / entry.name
                    if entry.is_dir():
                        if not dest.exists():
                            shutil.copytree(entry, dest, symlinks=False, dirs_exist_ok=True)
                        else:
                            # Дополняем только отсутствующие внутри старой папки файлы
                            for sub_root, sub_dirs, sub_files in os.walk(entry, followlinks=False):
                                sub_dirs[:] = [d for d in sub_dirs if not d.startswith(".tmp")]
                                rel_sub = Path(sub_root).relative_to(entry)
                                (dest / rel_sub).mkdir(parents=True, exist_ok=True)
                                for fname in sub_files:
                                    if fname.startswith(".tmp"):
                                        continue
                                    src_f = Path(sub_root) / fname
                                    dst_f = dest / rel_sub / fname
                                    if not dst_f.exists():
                                        try:
                                            shutil.copy2(src_f, dst_f)
                                        except OSError:
                                            pass
                    elif entry.is_file() and not dest.exists():
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        try:
                            shutil.copy2(entry, dest)
                        except OSError:
                            pass
            except OSError:
                continue

    @staticmethod
    def _format_sandbox_listing(root: Path, raw_payload: Mapping[str, Any], *, agent_running: bool) -> Dict[str, Any]:
        raw_items = list(raw_payload.get("items") or [])
        raw_projects = list(raw_payload.get("projects") or [])
        root_res = root.resolve(strict=False)

        # Вычисляем точный размер и число файлов каждого проекта на диске
        projects: List[Dict[str, Any]] = []
        seen_proj: set[str] = set()
        for p in raw_projects:
            if not isinstance(p, Mapping):
                continue
            pname = str(p.get("name") or "").strip()
            if not pname or pname in seen_proj:
                continue
            seen_proj.add(pname)
            p_dir = root_res / pname
            f_cnt = _safe_int(p.get("files"), 0)
            p_size = _safe_int(p.get("size"), 0)
            if p_dir.is_dir():
                calc_cnt = 0
                calc_size = 0
                for cur, dnames, fnames in os.walk(p_dir, followlinks=False):
                    dnames[:] = [d for d in dnames if not d.startswith(".tmp") and d not in ("node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv")]
                    for fn in fnames:
                        if fn.startswith(".tmp"):
                            continue
                        calc_cnt += 1
                        try:
                            calc_size += (Path(cur) / fn).stat().st_size
                        except OSError:
                            pass
                if calc_cnt > f_cnt or f_cnt == 0:
                    f_cnt = calc_cnt
                p_size = calc_size
            projects.append({
                "name": pname,
                "files": f_cnt,
                "filesCount": f_cnt,
                "size": p_size,
                "hasIndex": bool(p.get("hasIndex")),
            })

        items: List[Dict[str, Any]] = []
        file_items: List[Dict[str, Any]] = []
        root_files: List[Dict[str, Any]] = []
        for it in raw_items:
            if not isinstance(it, Mapping):
                continue
            rel_path = str(it.get("path") or "").strip()
            if not rel_path:
                continue
            it_type = str(it.get("type") or "file")
            it_size = _safe_int(it.get("size"), 0)
            entry = {
                "path": rel_path,
                "name": Path(rel_path).name,
                "type": it_type,
                "size": it_size,
            }
            items.append(entry)
            if it_type == "file":
                file_items.append(entry)
                if "/" not in rel_path or rel_path.startswith("downloads/"):
                    root_files.append(entry)

        total_files = len(file_items) if file_items else sum(p["files"] for p in projects)
        total_size = sum(f["size"] for f in file_items) if file_items else sum(p["size"] for p in projects)
        return {
            "available": True,
            "agentRunning": agent_running,
            "root": str(root_res),
            "projects": projects,
            "items": items,
            "files": items,
            "rootFiles": root_files,
            "processes": list(raw_payload.get("processes") or []),
            "totalProjects": len(projects),
            "projectsCount": len(projects),
            "totalFiles": total_files,
            "filesCount": total_files,
            "totalSize": total_size,
            "totalItems": _safe_int(raw_payload.get("totalItems"), len(items)),
            "truncated": bool(raw_payload.get("truncated")),
        }

    def start_agent_process(self, options: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        with self._lock:
            if self._agent_run is not None and self._agent_run.is_running():
                return self.agent_health()

            chat_spec = agent_by_id(self.catalog, "chat_agent")
            if chat_spec is None:
                raise RuntimeError("В каталоге не найден встроенный Агент")

            opts = dict(options or {})
            if "port" in opts and opts["port"]:
                try:
                    self.settings.set_value("chat_agent", "port", int(opts["port"]))
                except (TypeError, ValueError):
                    pass
            if "workspace" in opts and opts["workspace"] is not None:
                self.settings.set_value("chat_agent", "workspace", str(opts["workspace"]).strip())
            if "trust_level" in opts and opts["trust_level"]:
                self.settings.set_value("chat_agent", "trust_level", str(opts["trust_level"]).strip())

            vals = self.settings.values_for(chat_spec)
            preferred_port = _safe_int(vals.get("port"), 8899) or 8899
            actual_port = _find_free_port(preferred_port)
            self._agent_port = actual_port
            self.settings.set_value("chat_agent", "port", actual_port)

            ws_raw = str(vals.get("workspace") or "").strip()
            cwd = Path(ws_raw).expanduser() if ws_raw else settings_mod.workspace_dir()
            cwd.mkdir(parents=True, exist_ok=True)
            self.settings.set_value("chat_agent", "workspace", str(cwd))
            sandbox_root = self._sandbox_root(cwd)

            script = commands.script_path(chat_spec, self.settings, bundle.agents_dir())
            if script is None or not script.is_file():
                raise RuntimeError(f"Не найден файл Агента: {script or chat_spec.script}")

            args = commands.agent_args(chat_spec, self.settings)
            env_vars = commands.agent_env(chat_spec, self.settings)
            env_vars["AGENT_PORT"] = str(actual_port)
            env_vars["AGENT_HOST"] = "127.0.0.1"
            env_vars["AGENT_WORKSPACE"] = str(cwd)
            env_vars["AGENT_SANDBOX_DIR"] = str(sandbox_root)

            token = secrets.token_urlsafe(32)
            self._agent_http_token = token
            sec = commands.agent_secrets(chat_spec, self.settings)
            sec["AGENT_HTTP_TOKEN"] = token

            child_env = bundle.child_env(env_vars)
            command = bundle.run_agent_args(script, args)
            self._agent_logs.append(f"[{APP_NAME}] запуск Агента на 127.0.0.1:{actual_port} (папка: {cwd}, sandbox: {sandbox_root})")
            run = AgentRun(agent_id="chat_agent", command=command, cwd=cwd, env=child_env, secrets=sec)
            run.start()
            self._agent_run = run
            self.save_settings()

        # Ждём до 10 секунд готовности /health
        deadline = time.time() + 10.0
        while time.time() < deadline:
            health = self.agent_health()
            if health.get("available"):
                return health
            if not self.is_agent_running():
                break
            time.sleep(0.2)
        final_health = self.agent_health()
        if not final_health.get("available"):
            tail = "; ".join(self._agent_logs[-5:])
            if tail:
                final_health["error"] = f"Агент не запустился: {tail}"
        return final_health

    def stop_agent_process(self) -> Dict[str, Any]:
        with self._lock:
            run = self._agent_run
            if run is not None:
                run.stop(timeout=3.0)
                self._drain_process_logs(run, self._agent_logs)
                self._agent_run = None
            return {"running": False, "available": False, "port": self._agent_port}

    def ensure_agent_running(self) -> Dict[str, Any]:
        health = self.agent_health()
        if health.get("available"):
            return health
        return self.start_agent_process()

    def start_operator_process(self, options: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        with self._lock:
            if self._operator_run is not None and self._operator_run.is_running():
                return {"running": True, "startedAt": self._operator_run.started_at}

            op_spec = agent_by_id(self.catalog, "operator")
            if op_spec is None:
                raise RuntimeError("В каталоге не найден встроенный Оператор")

            opts = dict(options or {})
            for key in ("mode", "task", "crm_token", "crm_server", "max_steps", "delay", "trust_level", "task_mode", "coach_mode", "yes", "dry_run", "text_only", "verify", "repeat_nudge", "self_reflect"):
                if key in opts and opts[key] is not None:
                    self.settings.set_value("operator", key, opts[key])

            # Автоподстановка адреса CRM и токена из активной учётки
            if not str(self.settings.values_for(op_spec).get("crm_server") or "").strip():
                self.settings.set_value("operator", "crm_server", self.settings.crm_url)
            if not str(self.settings.values_for(op_spec).get("crm_token") or "").strip():
                op_prof = self.settings.crm_profile.get("operator") if isinstance(self.settings.crm_profile, dict) else {}
                auto_tok = str((op_prof or {}).get("token") or "").strip()
                if auto_tok:
                    self.settings.set_value("operator", "crm_token", auto_tok)

            for model_key in ("provider", "base_url", "model", "api_key", "temperature", "top_p", "max_tokens", "reasoning"):
                if model_key in opts and opts[model_key] is not None:
                    setattr(self.settings, model_key, opts[model_key])

            warnings = commands.validate(op_spec, self.settings, bundle.agents_dir())
            if warnings:
                raise ValueError("; ".join(warnings))

            script = commands.script_path(op_spec, self.settings, bundle.agents_dir())
            if script is None or not script.is_file():
                raise RuntimeError(f"Не найден файл Оператора: {script or op_spec.script}")
            args = commands.agent_args(op_spec, self.settings)
            env_vars = commands.agent_env(op_spec, self.settings)
            sec = commands.agent_secrets(op_spec, self.settings)
            child_env = bundle.child_env(env_vars)
            cwd = settings_mod.workspace_dir()
            cwd.mkdir(parents=True, exist_ok=True)
            command = bundle.run_agent_args(script, args)

            self._operator_logs.append(f"[{APP_NAME}] запуск Оператора: {commands.describe_command(args, sec)}")
            run = AgentRun(agent_id="operator", command=command, cwd=cwd, env=child_env, secrets=sec)
            run.start()
            self._operator_run = run
            self.save_settings()
            return {"running": True, "startedAt": run.started_at}

    def stop_operator_process(self) -> Dict[str, Any]:
        with self._lock:
            run = self._operator_run
            if run is not None:
                run.stop(timeout=3.0)
                self._drain_process_logs(run, self._operator_logs)
                self._operator_run = None
            return {"running": False}

    # ------------------------------------------------------------------
    # Роутинг локальных API
    # ------------------------------------------------------------------
    def _crm_auth(self) -> Tuple[str, str]:
        return crm_client.normalize_server_url(self.settings.crm_url), (self.settings.crm_session_token or "").strip()

    def _effective_ai_settings(self, req_settings: Optional[Mapping[str, Any]] = None) -> Tuple[str, str, str]:
        req_s = req_settings or {}
        base = str(req_s.get("baseUrl") or "").strip() or self.settings.resolved_base_url()
        key = str(req_s.get("apiKey") or "").strip() or self.settings.api_key.strip()
        model = str(req_s.get("model") or "").strip() or self.settings.resolved_model()
        return _normalize_ai_base(base), key, model

    def _should_use_local_model(self, base_url: str) -> bool:
        crm_url, _ = self._crm_auth()
        return bool(base_url) and crm_client.is_local_model_url(base_url) and not crm_client.is_local_model_url(crm_url)

    def handle_api(self, handler: BaseHTTPRequestHandler, path: str, query: str) -> None:
        method = handler.command.upper()
        # Never forward the local WebView credential to CRM or the agent.
        query = urllib.parse.urlencode([
            (key, value) for key, value in urllib.parse.parse_qsl(query, keep_blank_values=True)
            if key != "ht"
        ])
        full_rel = f"{path}?{query}" if query else path

        # ---- 1. Внутренние маршруты управления приложением /api/app/* ----
        if path == "/api/app/state" and method == "GET":
            self._api_app_state(handler)
            return
        if path == "/api/app/crm/check" and method == "POST":
            self._api_crm_check(handler)
            return
        if path == "/api/app/crm/login" and method == "POST":
            self._api_crm_login(handler)
            return
        if path == "/api/app/crm/refresh" and method == "POST":
            self._api_crm_refresh(handler)
            return
        if path == "/api/app/crm/logout" and method == "POST":
            self._api_crm_logout(handler)
            return
        if path == "/api/app/theme" and method == "POST":
            self._api_theme(handler)
            return
        if path == "/api/app/prefs" and method in ("GET", "POST"):
            self._api_prefs(handler)
            return
        if path == "/api/app/notification" and method == "POST":
            self._api_app_notification(handler)
            return
        if path == "/api/app/pick-folder" and method == "POST":
            self._api_pick_folder(handler)
            return
        if path == "/api/app/save-file" and method == "POST":
            self._api_app_save_file(handler)
            return
        if path == "/api/app/clipboard" and method in ("GET", "POST"):
            self._api_app_clipboard(handler)
            return
        if path == "/api/app/open-external" and method == "POST":
            self._api_app_open_external(handler)
            return
        if path == "/api/app/extract-file" and method == "POST":
            self._api_extract_file(handler)
            return
        if path == "/api/app/runtime" and method == "GET":
            self._api_runtime(handler)
            return
        if path == "/api/app/agent/start" and method == "POST":
            body = self._read_json(handler)
            try:
                health = self.start_agent_process(body)
                handler._send_json(200, health)  # type: ignore[attr-defined]
            except Exception as exc:
                handler._send_json(400, {"error": str(exc)})  # type: ignore[attr-defined]
            return
        if path == "/api/app/agent/stop" and method == "POST":
            handler._send_json(200, self.stop_agent_process())  # type: ignore[attr-defined]
            return
        if path == "/api/app/agent/logs" and method == "GET":
            self.is_agent_running()
            handler._send_json(200, {"running": self.is_agent_running(), "lines": list(self._agent_logs[-500:])})  # type: ignore[attr-defined]
            return
        if path == "/api/app/operator/start" and method == "POST":
            body = self._read_json(handler)
            try:
                res = self.start_operator_process(body)
                handler._send_json(200, res)  # type: ignore[attr-defined]
            except Exception as exc:
                handler._send_json(400, {"error": str(exc)})  # type: ignore[attr-defined]
            return
        if path == "/api/app/operator/stop" and method == "POST":
            handler._send_json(200, self.stop_operator_process())  # type: ignore[attr-defined]
            return
        if path == "/api/app/operator/logs" and method == "GET":
            running = self.is_operator_running()
            handler._send_json(200, {"running": running, "lines": list(self._operator_logs[-500:])})  # type: ignore[attr-defined]
            return

        # Требуется активная авторизация CRM для всех остальных маршрутов
        crm_url, crm_token = self._crm_auth()
        if not crm_url or not crm_token:
            handler._send_json(401, {"error": "Сначала войдите в учётку CRM"})  # type: ignore[attr-defined]
            return

        # ---- 2. Локальный Агент, Sandbox и импорт папки RAG ----
        if path == "/api/app/rag/import-folder" and method == "POST":
            self._api_rag_import_folder(handler)
            return
        if path == "/api/ai/agent" and method == "GET":
            handler._send_json(200, self.agent_health())  # type: ignore[attr-defined]
            return
        if path == "/api/ai/agent" and method == "POST":
            self._api_agent_run(handler)
            return
        if path == "/api/ai/agent/approve" and method == "POST":
            self._api_agent_approve(handler)
            return
        if path == "/api/ai/agent/captcha" and method == "POST":
            self._api_agent_captcha(handler)
            return
        if path.startswith("/api/ai/agent/sandbox"):
            self._api_agent_sandbox(handler, path, query)
            return

        # ---- 3. Умные ИИ-эндпоинты (локальная модель ПК ИЛИ сервер CRM) ----
        if path == "/api/ai/models" and method == "POST":
            self._api_ai_models(handler, full_rel)
            return
        if path == "/api/ai/chat" and method == "POST":
            self._api_ai_chat(handler, full_rel)
            return
        if path == "/api/agent/plan" and method == "POST":
            self._api_agent_plan(handler, full_rel)
            return
        if path == "/api/ai/agent/summarize" and method == "POST":
            self._api_agent_summarize(handler, full_rel)
            return
        if path == "/api/ai/agent/coach" and method == "POST":
            self._api_agent_coach(handler, full_rel)
            return
        if path == "/api/ai/agent/operator" and method == "POST":
            self._api_agent_operator(handler, full_rel)
            return

        # ---- 4. SSE-поток событий CRM ----
        if path == "/api/events" and method == "GET":
            self._proxy_crm_sse(handler, full_rel)
            return

        # ---- 4.5. Локальное переименование чатов модели (если сервер не поддерживает PATCH) ----
        m_ai_chat = re.fullmatch(r"/api/ai/chats/(\d+)", path)
        if m_ai_chat and method == "PATCH":
            self._api_ai_chat_patch(handler, _safe_int(m_ai_chat.group(1)), full_rel)
            return

        # ---- 5. Прямой прокси к БД CRM ----
        self._proxy_crm_request(handler, full_rel)

    def _read_json(self, handler: BaseHTTPRequestHandler) -> Dict[str, Any]:
        try:
            raw = handler._read_body()  # type: ignore[attr-defined]
            parsed = json.loads(raw.decode("utf-8") or "{}")
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}

    def _api_app_state(self, handler: BaseHTTPRequestHandler) -> None:
        crm_url, crm_token = self._crm_auth()
        profile = self.settings.crm_profile if isinstance(self.settings.crm_profile, dict) else {}
        authenticated = bool(crm_token and isinstance(profile.get("user"), dict) and profile["user"].get("id"))
        handler._send_json(  # type: ignore[attr-defined]
            200,
            {
                "ok": True,
                "appVersion": APP_VERSION,
                "authenticated": authenticated,
                "crmUrl": crm_url or self.settings.crm_url,
                "crmEmail": self.settings.crm_email,
                "rememberKey": bool(self.settings.remember_key),
                "theme": self.settings.theme,
                "profile": profile if authenticated else None,
                "presets": PROVIDER_PRESETS,
                "reasoningModes": REASONING_MODES,
                "harnessState": self.settings.harness_state,
                "localSettings": {
                    "provider": self.settings.provider,
                    "baseUrl": self.settings.base_url,
                    "model": self.settings.model,
                    "hasApiKey": bool(self.settings.api_key),
                    "apiKeyMask": settings_mod.mask_secret(self.settings.api_key),
                    "temperature": self.settings.temperature,
                    "topP": self.settings.top_p,
                    "maxTokens": self.settings.max_tokens,
                    "reasoning": self.settings.reasoning,
                    "operatorValues": self.settings.values_for(agent_by_id(self.catalog, "operator"))
                    if agent_by_id(self.catalog, "operator")
                    else {},
                    "agentValues": self.settings.values_for(agent_by_id(self.catalog, "chat_agent"))
                    if agent_by_id(self.catalog, "chat_agent")
                    else {},
                },
                "agentHealth": self.agent_health(),
                "operatorRunning": self.is_operator_running(),
                "hasActiveWebview": desktop_window.has_active_pywebview(),
                "windowBackend": "pywebview" if desktop_window.has_active_pywebview() else desktop_window.detect_window_backend(),
                "nativeNotificationsAvailable": notification_service.is_supported(),
            },
        )

    def _api_app_notification(self, handler: BaseHTTPRequestHandler) -> None:
        if not bool(self.settings.harness_state.get("desktopNotificationsEnabled")):
            handler._send_json(403, {"error": "Системные уведомления не разрешены пользователем"})  # type: ignore[attr-defined]
            return
        if not notification_service.is_supported():
            handler._send_json(503, {"error": "Системные уведомления недоступны в этой сборке"})  # type: ignore[attr-defined]
            return

        body = self._read_json(handler)
        title = " ".join(str(body.get("title") or APP_NAME).replace("\x00", " ").split())[:63]
        message = " ".join(str(body.get("message") or "Новое сообщение").replace("\x00", " ").split())[:255]
        try:
            notification_service.notify(title, message)
        except Exception as exc:
            self._log_server_error(f"Не удалось показать системное уведомление: {exc}")
            handler._send_json(502, {"error": "Windows не смогла показать системное уведомление"})  # type: ignore[attr-defined]
            return
        handler._send_json(200, {"ok": True})  # type: ignore[attr-defined]

    def _api_crm_check(self, handler: BaseHTTPRequestHandler) -> None:
        body = self._read_json(handler)
        url = str(body.get("serverUrl") or self.settings.crm_url or "")
        ok, msg = crm_client.check_health(url)
        normalized = crm_client.normalize_server_url(url)
        if ok and normalized and not self.settings.crm_session_token:
            self.settings.crm_url = normalized
            self.save_settings()
        handler._send_json(200 if ok else 400, {"ok": ok, "message": msg, "serverUrl": normalized})  # type: ignore[attr-defined]

    def _api_crm_login(self, handler: BaseHTTPRequestHandler) -> None:
        body = self._read_json(handler)
        server_url = str(body.get("serverUrl") or self.settings.crm_url or "")
        email = str(body.get("email") or "").strip()
        password = str(body.get("password") or "")
        totp = str(body.get("totpCode") or "").strip()
        remember = bool(body.get("remember", self.settings.remember_key))
        try:
            res = crm_client.login(server_url, email, password, totp_code=totp)
        except crm_client.CrmClientError as exc:
            handler._send_json(  # type: ignore[attr-defined]
                401 if exc.requires_totp else 400,
                {"ok": False, "error": str(exc), "requiresTotp": exc.requires_totp},
            )
            return

        self.settings.clear_crm_auth()
        self.settings.crm_url = crm_client.normalize_server_url(server_url)
        self.settings.crm_email = email
        self.settings.remember_key = remember
        self.settings.crm_session_token = str(res.get("sessionToken") or "")
        profile = {k: v for k, v in res.items() if k != "sessionToken"}
        self.settings.crm_profile = profile
        op = profile.get("operator") if isinstance(profile.get("operator"), dict) else {}
        if op:
            if op.get("serverUrl"):
                self.settings.set_value("operator", "crm_server", str(op["serverUrl"]))
            if op.get("token"):
                self.settings.set_value("operator", "crm_token", str(op["token"]))
        self.save_settings()
        handler._send_json(200, {"ok": True, "profile": profile, "crmUrl": self.settings.crm_url})  # type: ignore[attr-defined]

    def _api_crm_refresh(self, handler: BaseHTTPRequestHandler) -> None:
        crm_url, crm_token = self._crm_auth()
        if not crm_url or not crm_token:
            handler._send_json(401, {"error": "Не авторизован"})  # type: ignore[attr-defined]
            return
        try:
            body = self._read_json(handler)
            reissue = bool(body.get("reissue"))
            path = f"{crm_url}/api/launcher/profile" + ("?reissue=1" if reissue else "")
            with crm_client.open_crm_stream("GET", crm_url, "/api/launcher/profile" + ("?reissue=1" if reissue else ""), bearer_token=crm_token, timeout=12.0) as resp:
                profile = json.loads(resp.read().decode("utf-8", "replace") or "{}")
            if not isinstance(profile, dict) or not profile.get("ok"):
                raise crm_client.CrmClientError("Не удалось обновить профиль")
        except crm_client.CrmClientError as exc:
            handler._send_json(401, {"error": str(exc)})  # type: ignore[attr-defined]
            return
        except urllib.error.HTTPError as exc:
            if exc.code == 401:
                self.settings.clear_crm_auth()
                self.save_settings()
                handler._send_json(401, {"error": "Сессия CRM истекла"})  # type: ignore[attr-defined]
                return
            handler._send_json(502, {"error": f"Ошибка CRM HTTP {exc.code}"})  # type: ignore[attr-defined]
            return

        self.settings.crm_profile = profile
        op = profile.get("operator") if isinstance(profile.get("operator"), dict) else {}
        if op and op.get("token"):
            self.settings.set_value("operator", "crm_token", str(op["token"]))
        self.save_settings()
        handler._send_json(200, {"ok": True, "profile": profile})  # type: ignore[attr-defined]

    def _api_crm_logout(self, handler: BaseHTTPRequestHandler) -> None:
        crm_url, crm_token = self._crm_auth()
        self.stop_agent_process()
        self.stop_operator_process()
        if crm_url and crm_token:
            crm_client.logout(crm_url, crm_token)
        self.settings.clear_crm_auth()
        self.save_settings()
        handler._send_json(200, {"ok": True})  # type: ignore[attr-defined]

    def _api_theme(self, handler: BaseHTTPRequestHandler) -> None:
        body = self._read_json(handler)
        theme = str(body.get("theme") or "").lower()
        if theme in ("dark", "light"):
            self.settings.theme = theme
            self.save_settings()
        handler._send_json(200, {"ok": True, "theme": self.settings.theme})  # type: ignore[attr-defined]

    def _api_prefs(self, handler: BaseHTTPRequestHandler) -> None:
        if handler.command.upper() == "GET":
            handler._send_json(200, {"harnessState": self.settings.harness_state})  # type: ignore[attr-defined]
            return
        body = self._read_json(handler)
        if isinstance(body.get("harnessState"), dict):
            incoming_hs = body["harnessState"]
            for k, v in incoming_hs.items():
                if k == "agentSettings" and isinstance(v, dict):
                    cur_ag = self.settings.harness_state.get("agentSettings")
                    merged = dict(cur_ag) if isinstance(cur_ag, dict) else {}
                    merged.update(v)
                    self.settings.harness_state["agentSettings"] = merged
                else:
                    self.settings.harness_state[k] = v
        if isinstance(body.get("localModel"), dict):
            lm = body["localModel"]
            if "provider" in lm and lm["provider"] is not None:
                self.settings.provider = str(lm["provider"])
            if "baseUrl" in lm and lm["baseUrl"] is not None:
                self.settings.base_url = str(lm["baseUrl"])
            if "model" in lm and lm["model"] is not None:
                self.settings.model = str(lm["model"])
            if "apiKey" in lm and lm["apiKey"] is not None:
                self.settings.api_key = str(lm["apiKey"])
            if "rememberKey" in lm:
                self.settings.remember_key = bool(lm["rememberKey"])
        self.save_settings()
        handler._send_json(200, {"ok": True, "harnessState": self.settings.harness_state})  # type: ignore[attr-defined]

    def _pick_folder_dialog(self) -> str:
        chosen = ""
        has_pywebview = desktop_window.has_active_pywebview() or bool(
            sys.modules.get("webview") and getattr(sys.modules["webview"], "windows", None)
        )
        if self._pick_folder_cb is not None:
            try:
                chosen = self._pick_folder_cb() or ""
            except Exception:
                chosen = ""
        elif desktop_window.has_active_pywebview():
            chosen = desktop_window.pick_folder_dialog() or ""
        elif has_pywebview:
            try:
                wv = sys.modules["webview"]
                win = wv.windows[0]
                folder_mode = getattr(getattr(wv, "FileDialog", None), "FOLDER", None) or getattr(wv, "FOLDER_DIALOG", 20)
                picked = win.create_file_dialog(folder_mode)
                if isinstance(picked, (list, tuple)) and picked:
                    chosen = str(picked[0] or "")
                elif isinstance(picked, str):
                    chosen = picked
            except Exception:
                chosen = ""
        if not chosen and self._pick_folder_cb is None and not has_pywebview and (sys.modules.get("tkinter") or os.environ.get("DISPLAY") or sys.platform.startswith("win")):
            try:
                import tkinter as tk  # type: ignore
                from tkinter import filedialog  # type: ignore

                root = tk.Tk()
                root.withdraw()
                try:
                    root.attributes("-topmost", True)
                except Exception:
                    pass
                chosen = filedialog.askdirectory(title="Выберите папку") or ""
                root.destroy()
            except Exception:
                chosen = ""
        return str(chosen or "").strip()

    def _save_file_dialog(self, default_name: str) -> Optional[str]:
        """Открывает диалог сохранения файла.

        Возвращает:
        - путь (str) если выбран;
        - "" если пользователь отменил выбор;
        - None если диалог в текущей среде недоступен (нужен auto-save в Downloads).
        """
        safe_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(default_name or "file.bin").name).strip(" .") or "file.bin"
        if self._save_file_cb is not None:
            try:
                res = self._save_file_cb(safe_name)
                return None if res is None else str(res).strip()
            except Exception:
                return None
        if desktop_window.has_active_pywebview():
            res = desktop_window.save_file_dialog(safe_name)
            if res is not None:
                return str(res).strip()
        elif sys.modules.get("webview") and getattr(sys.modules["webview"], "windows", None):
            try:
                wv = sys.modules["webview"]
                win = wv.windows[0]
                save_mode = getattr(getattr(wv, "FileDialog", None), "SAVE", None) or getattr(wv, "SAVE_DIALOG", 30)
                dl_dir = Path.home() / "Downloads"
                init_dir = str(dl_dir if dl_dir.is_dir() else Path.home())
                picked = win.create_file_dialog(save_mode, directory=init_dir, save_filename=safe_name)
                if not picked:
                    return ""
                if isinstance(picked, (list, tuple)):
                    return str(picked[0] or "").strip() if picked else ""
                return str(picked).strip()
            except Exception:
                pass
        if sys.modules.get("tkinter") or os.environ.get("DISPLAY") or sys.platform.startswith("win"):
            try:
                import tkinter as tk  # type: ignore
                from tkinter import filedialog  # type: ignore

                dl_dir = Path.home() / "Downloads"
                init_dir = str(dl_dir if dl_dir.is_dir() else Path.home())
                root = tk.Tk()
                root.withdraw()
                try:
                    root.attributes("-topmost", True)
                except Exception:
                    pass
                chosen = filedialog.asksaveasfilename(
                    title="Сохранить файл",
                    initialdir=init_dir,
                    initialfile=safe_name,
                )
                root.destroy()
                return str(chosen or "").strip()
            except Exception:
                return None
        return None

    @staticmethod
    def _extract_filename_from_cd(cd: str, fallback: str = "file.bin") -> str:
        raw_cd = str(cd or "")
        if not raw_cd:
            return fallback
        m_utf = re.search(r"filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)", raw_cd)
        if m_utf:
            try:
                decoded = urllib.parse.unquote(m_utf.group(1).strip().strip('"'))
                if decoded:
                    return Path(decoded).name or fallback
            except Exception:
                pass
        m_plain = re.search(r'filename\s*=\s*"([^"\r\n]+)"|filename\s*=\s*([^;\r\n]+)', raw_cd)
        if m_plain:
            val = (m_plain.group(1) or m_plain.group(2) or "").strip().strip('"')
            if val:
                return Path(val).name or fallback
        return fallback

    def _resolve_sandbox_download(self, raw_rel: str) -> Tuple[bytes, str, str]:
        dl = str(raw_rel or "").strip().replace("\\", "/")
        if not dl:
            raise FileNotFoundError("Не указан путь для скачивания")
        health = self.agent_health()
        agent_ok = bool(health.get("available"))
        sandbox_root = self._sandbox_root()
        sb_mod = self._load_sandbox_module()
        headers: Dict[str, str] = {}
        if self._agent_http_token:
            headers["Authorization"] = f"Bearer {self._agent_http_token}"

        if agent_ok:
            req = urllib.request.Request(
                f"http://127.0.0.1:{self._agent_port}/sandbox/download?path={urllib.parse.quote(dl)}",
                headers=headers,
            )
            try:
                with _local_opener().open(req, timeout=30.0) as resp:
                    ct = resp.headers.get("Content-Type") or "application/octet-stream"
                    cd = resp.headers.get("Content-Disposition") or ""
                    fname = self._extract_filename_from_cd(cd, Path(dl).name or "sandbox.zip")
                    return resp.read(), fname, ct
            except urllib.error.HTTPError as exc:
                if exc.code not in (400, 404, 502, 503):
                    raw_err = exc.read().decode("utf-8", "replace")
                    raise RuntimeError(raw_err or f"HTTP {exc.code}") from exc
            except Exception:
                pass

        if sb_mod is None:
            raise RuntimeError("Модуль Sandbox не найден")

        candidates = [dl]
        if dl not in (".", "./") and "/" not in dl and not dl.startswith("downloads/"):
            candidates.append(f"downloads/{dl}")

        last_exc: Optional[Exception] = None
        for cand in candidates:
            try:
                data_bytes, dl_name = sb_mod.zip_path(sandbox_root, cand)
                ct = mimetypes.guess_type(dl_name)[0] or ("application/zip" if dl_name.endswith(".zip") else "application/octet-stream")
                return data_bytes, dl_name, ct
            except Exception as exc:
                last_exc = exc
        raise FileNotFoundError(str(last_exc or f"Файл не найден: {dl}"))

    def _resolve_download_target(self, body: Mapping[str, Any]) -> Tuple[bytes, str, str]:
        name_hint = str(body.get("name") or "").strip()
        b64_raw = str(body.get("dataBase64") or "").strip()
        if "," in b64_raw and b64_raw.startswith("data:"):
            b64_raw = b64_raw.split(",", 1)[1]
        sandbox_path = str(body.get("sandboxPath") or "").strip()
        raw_url = str(body.get("url") or "").strip()

        def _decode_b64_fallback() -> Optional[Tuple[bytes, str, str]]:
            if not b64_raw:
                return None
            raw_bytes = base64.b64decode(b64_raw)
            fname = Path(name_hint or sandbox_path or "file.bin").name or "file.bin"
            ct = mimetypes.guess_type(fname)[0] or "application/octet-stream"
            return raw_bytes, fname, ct

        if sandbox_path or raw_url:
            crm_url, crm_token = self._crm_auth()
            if not crm_url or not crm_token:
                fb = _decode_b64_fallback()
                if fb is not None:
                    return fb
                raise PermissionError("Сначала войдите в учётку CRM")

        if sandbox_path:
            try:
                return self._resolve_sandbox_download(sandbox_path)
            except Exception:
                fb = _decode_b64_fallback()
                if fb is not None:
                    return fb
                raise

        if raw_url:
            parsed = urllib.parse.urlparse(raw_url)
            if parsed.scheme and parsed.netloc:
                if parsed.hostname not in ("127.0.0.1", "localhost") or (parsed.port and int(parsed.port) != int(self.port)):
                    raise ValueError("Разрешено скачивать только локальные и CRM-маршруты")
            rel_path = parsed.path or ""
            if not rel_path.startswith("/api/"):
                raise ValueError("Недопустимый URL для скачивания")

            qs = urllib.parse.parse_qs(parsed.query)
            if rel_path == "/api/ai/agent/sandbox" and "download" in qs:
                try:
                    return self._resolve_sandbox_download(qs["download"][0])
                except Exception:
                    fb = _decode_b64_fallback()
                    if fb is not None:
                        return fb
                    raise

            # Отфильтруем служебный токен приложения ?ht= перед проксированием в CRM
            clean_pairs = [(k, v) for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True) if k != "ht"]
            clean_rel = f"{rel_path}?{urllib.parse.urlencode(clean_pairs)}" if clean_pairs else rel_path

            m_tid = re.fullmatch(r"/api/agent/transcripts/(\d+)", rel_path)
            crm_url, crm_token = self._crm_auth()
            try:
                with crm_client.open_crm_stream("GET", crm_url, clean_rel, bearer_token=crm_token, timeout=45.0) as resp:
                    ct = resp.headers.get("Content-Type") or "application/octet-stream"
                    cd = resp.headers.get("Content-Disposition") or ""
                    fallback_name = name_hint or (f"transcript-{m_tid.group(1)}.md" if m_tid else (Path(rel_path).name or "file.bin"))
                    fname = self._extract_filename_from_cd(cd, fallback_name)
                    return resp.read(), fname, ct
            except urllib.error.HTTPError as exc:
                if m_tid and exc.code in (404, 405, 502, 503):
                    tid = int(m_tid.group(1))
                    store = self._load_local_transcripts_store()
                    for t in store.get("transcripts") or []:
                        if int(t.get("id") or 0) == tid:
                            fname = str(t.get("fileName") or f"transcript-{tid}.md")
                            return str(t.get("content") or "").encode("utf-8"), fname, "text/markdown; charset=utf-8"
                fb = _decode_b64_fallback()
                if fb is not None:
                    return fb
                raw_err = exc.read().decode("utf-8", "replace")
                try:
                    err_j = json.loads(raw_err)
                    if isinstance(err_j, dict) and err_j.get("error"):
                        raise RuntimeError(str(err_j["error"])) from exc
                except json.JSONDecodeError:
                    pass
                raise RuntimeError(raw_err or f"Ошибка скачивания (HTTP {exc.code})") from exc
            except Exception as exc:
                if m_tid:
                    tid = int(m_tid.group(1))
                    store = self._load_local_transcripts_store()
                    for t in store.get("transcripts") or []:
                        if int(t.get("id") or 0) == tid:
                            fname = str(t.get("fileName") or f"transcript-{tid}.md")
                            return str(t.get("content") or "").encode("utf-8"), fname, "text/markdown; charset=utf-8"
                fb = _decode_b64_fallback()
                if fb is not None:
                    return fb
                raise RuntimeError(f"Не удалось скачать файл: {exc}") from exc

        fb = _decode_b64_fallback()
        if fb is not None:
            return fb
        raise ValueError("Не указан источник файла (url, sandboxPath или dataBase64)")

    def _api_app_save_file(self, handler: BaseHTTPRequestHandler) -> None:
        body = self._read_json(handler)
        try:
            data_bytes, filename, _mime = self._resolve_download_target(body)
        except PermissionError as exc:
            handler._send_json(401, {"error": str(exc)})  # type: ignore[attr-defined]
            return
        except FileNotFoundError as exc:
            handler._send_json(404, {"error": str(exc)})  # type: ignore[attr-defined]
            return
        except ValueError as exc:
            handler._send_json(400, {"error": str(exc)})  # type: ignore[attr-defined]
            return
        except Exception as exc:
            handler._send_json(500, {"error": str(exc)})  # type: ignore[attr-defined]
            return

        safe_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(filename).name).strip(" .") or "file.bin"
        chosen = self._save_file_dialog(safe_name)
        if chosen == "":
            handler._send_json(200, {"ok": False, "cancelled": True})  # type: ignore[attr-defined]
            return

        saved_to_downloads = False
        if chosen is None:
            dl_dir = Path.home() / "Downloads"
            if not dl_dir.exists():
                try:
                    dl_dir.mkdir(parents=True, exist_ok=True)
                except OSError:
                    dl_dir = self._sandbox_root() / "downloads"
                    dl_dir.mkdir(parents=True, exist_ok=True)
            stem = Path(safe_name).stem or "file"
            suffix = Path(safe_name).suffix
            dest = dl_dir / safe_name
            counter = 1
            while dest.exists() and counter < 1000:
                dest = dl_dir / f"{stem} ({counter}){suffix}"
                counter += 1
            saved_to_downloads = True
        else:
            dest = Path(chosen)
            dest.parent.mkdir(parents=True, exist_ok=True)

        try:
            dest.write_bytes(data_bytes)
        except OSError as exc:
            handler._send_json(500, {"error": f"Не удалось записать файл: {exc}"})  # type: ignore[attr-defined]
            return

        handler._send_json(  # type: ignore[attr-defined]
            200,
            {
                "ok": True,
                "path": str(dest),
                "name": dest.name,
                "size": len(data_bytes),
                "savedToDownloads": saved_to_downloads,
            },
        )

    def _api_pick_folder(self, handler: BaseHTTPRequestHandler) -> None:
        self._read_json(handler)
        chosen = self._pick_folder_dialog()
        handler._send_json(200, {"ok": bool(chosen), "path": chosen})  # type: ignore[attr-defined]

    def _api_app_clipboard(self, handler: BaseHTTPRequestHandler) -> None:
        if handler.command.upper() == "GET":
            txt = _read_system_clipboard()
            handler._send_json(200, {"ok": True, "text": txt})  # type: ignore[attr-defined]
            return
        body = self._read_json(handler)
        txt = str(body.get("text") or "")
        ok = _write_system_clipboard(txt)
        handler._send_json(200, {"ok": bool(ok)})  # type: ignore[attr-defined]

    def _api_app_open_external(self, handler: BaseHTTPRequestHandler) -> None:
        body = self._read_json(handler)
        url = str(body.get("url") or "").strip()
        if not url:
            handler._send_json(400, {"error": "Не указан URL"})  # type: ignore[attr-defined]
            return
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower()
        crm_url, _ = self._crm_auth()
        crm_host = (urllib.parse.urlparse(crm_url).hostname or "").lower() if crm_url else ""
        allowed = parsed.scheme in ("http", "https") and (
            host in ("github.com", "www.github.com")
            or (crm_host and host == crm_host)
        )
        if not allowed:
            handler._send_json(403, {"error": "Открытие разрешено только для CRM или github.com"})  # type: ignore[attr-defined]
            return
        try:
            ok = bool(webbrowser.open(url))
            handler._send_json(200, {"ok": ok})  # type: ignore[attr-defined]
        except Exception as exc:
            handler._send_json(500, {"error": str(exc)})  # type: ignore[attr-defined]

    def _api_extract_file(self, handler: BaseHTTPRequestHandler) -> None:
        body = self._read_json(handler)
        name = str(body.get("name") or "file.txt")
        mime = str(body.get("mime") or "")
        b64 = str(body.get("dataBase64") or "")
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        try:
            raw = base64.b64decode(b64)
        except Exception:
            handler._send_json(400, {"error": "Некорректные данные файла"})  # type: ignore[attr-defined]
            return
        parsed = file_extract.extract_attachment(name, raw, mime)
        handler._send_json(200, parsed)  # type: ignore[attr-defined]

    def _api_runtime(self, handler: BaseHTTPRequestHandler) -> None:
        self.is_agent_running()
        self.is_operator_running()
        handler._send_json(  # type: ignore[attr-defined]
            200,
            {
                "ok": True,
                "runtime": bundle.runtime_info(),
                "configPath": str(self.settings_path),
                "workspace": str(settings_mod.workspace_dir()),
                "sandboxRoot": str(self._sandbox_root()),
                "deps": {
                    "operator": [
                        {
                            "name": d.package,
                            "module": d.module,
                            "ok": d.present,
                            "hint": f"Модуль {d.module} ({d.package}): {'установлен' if d.present else 'не найден'}",
                        }
                        for d in deps.check("operator")
                    ],
                },
                "agentHealth": self.agent_health(),
                "operatorRunning": self.is_operator_running(),
                "agentLogs": list(self._agent_logs[-300:]),
                "operatorLogs": list(self._operator_logs[-300:]),
                "serverLogs": list(self._server_logs[-100:]),
            },
        )

    # ------------------------------------------------------------------
    # Локальный автономный fallback для старых серверов CRM (404 маршрута)
    # ------------------------------------------------------------------
    @staticmethod
    def _is_missing_crm_route_404(exc: urllib.error.HTTPError, raw_err: bytes) -> bool:
        if int(getattr(exc, "code", 0) or 0) != 404:
            return False
        ct = (exc.headers.get("Content-Type") if exc.headers else "") or ""
        if "application/json" in ct.lower():
            try:
                parsed = json.loads(raw_err.decode("utf-8", "replace") or "{}")
                if isinstance(parsed, dict) and parsed.get("error"):
                    err_txt = str(parsed["error"]).strip().lower()
                    # «Not found» / «Маршрут...» считаем отсутствием роута, а русские доменные ошибки («Субагент не найден») — бизнес-ответом
                    return err_txt in ("not found", "route not found")
            except Exception:
                return True
        return True

    def _local_store_path(self, filename: str) -> Path:
        base_dir = self.settings_path.parent if self.settings_path else settings_mod.config_dir()
        base_dir.mkdir(parents=True, exist_ok=True)
        return base_dir / filename

    def _load_local_subagents_store(self) -> Dict[str, Any]:
        default_store: Dict[str, Any] = {
            "nextId": 1,
            "routingMode": "linear",
            "orchestratorPos": {"x": None, "y": None},
            "overseer": {
                "enabled": True,
                "mode": "strict",
                "systemPrompt": "",
                "unlockApi": False,
                "provider": "custom",
                "baseUrl": "",
                "model": "",
                "hasApiKey": False,
                "apiKeyHint": "",
                "apiKey": "",
            },
            "subagents": [],
            "runs": [],
        }
        p = self._local_store_path("subagents_local.json")
        if not p.is_file():
            return default_store
        try:
            loaded = json.loads(p.read_text(encoding="utf-8") or "{}")
            if isinstance(loaded, dict):
                default_store.update({k: v for k, v in loaded.items() if k in default_store})
                if not isinstance(default_store["overseer"], dict):
                    default_store["overseer"] = {}
                if not isinstance(default_store["subagents"], list):
                    default_store["subagents"] = []
                if not isinstance(default_store["runs"], list):
                    default_store["runs"] = []
        except Exception:
            pass
        return default_store

    def _save_local_subagents_store(self, store: Mapping[str, Any]) -> None:
        p = self._local_store_path("subagents_local.json")
        try:
            p.write_text(json.dumps(store, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError:
            pass

    @staticmethod
    def _public_local_overseer(ov: Mapping[str, Any]) -> Dict[str, Any]:
        key = str(ov.get("apiKey") or "")
        hint = str(ov.get("apiKeyHint") or "")
        if key and not hint:
            hint = f"{key[:4]}…{key[-2:]}" if len(key) >= 8 else "сохранён"
        return {
            "enabled": bool(ov.get("enabled", True)),
            "mode": "rules_only" if str(ov.get("mode") or "").lower() == "rules_only" else "strict",
            "systemPrompt": str(ov.get("systemPrompt") or ""),
            "unlockApi": bool(ov.get("unlockApi", False)),
            "provider": str(ov.get("provider") or "custom"),
            "baseUrl": str(ov.get("baseUrl") or ""),
            "model": str(ov.get("model") or ""),
            "hasApiKey": bool(key or ov.get("hasApiKey")),
            "apiKeyHint": hint,
        }

    @staticmethod
    def _local_subagent_timestamp() -> str:
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    @staticmethod
    def _local_subagent_slug(raw: Any) -> str:
        cyr_map = {
            "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
            "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
            "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
            "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
            "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
        }
        out: List[str] = []
        for ch in str(raw or "").strip().lower():
            if ch in cyr_map:
                out.append(cyr_map[ch])
            elif "a" <= ch <= "z" or "0" <= ch <= "9":
                out.append(ch)
            elif ch in "-_ .":
                out.append("-")
        clean = re.sub(r"-+", "-", "".join(out)).strip("-")[:48]
        return clean or "subagent"

    @classmethod
    def _unique_local_subagent_slug(
        cls,
        raw: Any,
        subagents: List[Mapping[str, Any]],
        exclude_id: int = 0,
    ) -> str:
        base = cls._local_subagent_slug(raw)
        taken = {
            str(item.get("slug") or "").lower()
            for item in subagents
            if _safe_int(item.get("id")) != exclude_id
        }
        if base not in taken:
            return base
        for suffix in range(2, 71):
            candidate = f"{base[:42]}-{suffix}"
            if candidate not in taken:
                return candidate
        return f"{base[:38]}-{int(time.time()) % 100000:05d}"

    @staticmethod
    def _local_subagent_callees(raw: Any) -> List[str]:
        values: List[Any]
        if raw is None:
            values = ["*"]
        elif isinstance(raw, list):
            values = raw
        elif isinstance(raw, str):
            clean = raw.strip()
            if not clean or clean == "*":
                values = ["*"] if clean == "*" or not clean else []
            else:
                try:
                    parsed = json.loads(clean)
                except (TypeError, ValueError):
                    parsed = None
                values = parsed if isinstance(parsed, list) else re.split(r"[\r\n,]+", clean)
        else:
            values = []
        normalized = list(dict.fromkeys(str(value or "").strip()[:64] for value in values if str(value or "").strip()))
        if "*" in normalized:
            return ["*"]
        return normalized[:50]

    @staticmethod
    def _local_subagent_coord(raw: Any) -> Optional[float]:
        if raw is None or raw == "":
            return None
        try:
            number = float(raw)
        except (TypeError, ValueError, OverflowError):
            return None
        if not math.isfinite(number):
            return None
        return round(max(-2000.0, min(8000.0, number)) * 10) / 10

    @staticmethod
    def _local_subagent_parent_id(raw: Any) -> Optional[int]:
        if raw is None or raw == "":
            return None
        try:
            number = float(raw)
        except (TypeError, ValueError, OverflowError):
            return None
        if not math.isfinite(number) or not number.is_integer() or number <= 0:
            return None
        return int(number)

    @classmethod
    def _public_local_subagent(cls, raw: Mapping[str, Any]) -> Dict[str, Any]:
        item = dict(raw)
        api_key = str(item.pop("apiKey", "") or "").strip()
        key_hint = str(item.get("apiKeyHint") or "")
        if api_key and not key_hint:
            key_hint = f"{api_key[:4]}…{api_key[-2:]}" if len(api_key) >= 8 else "сохранён"
        sub_id = _safe_int(item.get("id"))
        parent_id = cls._local_subagent_parent_id(item.get("parentSubagentId"))
        reasoning = str(item.get("reasoningMode") or "default").strip().lower()
        if reasoning not in {"default", "off", "low", "medium", "high", "max"}:
            reasoning = "default"
        color = str(item.get("color") or "").strip().lower()
        if not re.fullmatch(r"#[0-9a-f]{6}", color):
            color = "#8b5cf6"
        item.update({
            "id": sub_id,
            "slug": str(item.get("slug") or ""),
            "name": str(item.get("name") or ""),
            "roleTitle": str(item.get("roleTitle") or ""),
            "description": str(item.get("description") or ""),
            "systemPrompt": str(item.get("systemPrompt") or ""),
            "color": color,
            "isActive": bool(item.get("isActive", True)),
            "parentSubagentId": parent_id,
            "orchestratorCanCall": bool(item.get("orchestratorCanCall", True)),
            "allowedCallees": cls._local_subagent_callees(item.get("allowedCallees")),
            "toolProfile": "full" if str(item.get("toolProfile") or "").strip().lower() == "full" else "restricted",
            "posX": cls._local_subagent_coord(item.get("posX")),
            "posY": cls._local_subagent_coord(item.get("posY")),
            "unlockApi": bool(item.get("unlockApi", False)),
            "provider": str(item.get("provider") or "custom"),
            "baseUrl": str(item.get("baseUrl") or ""),
            "model": str(item.get("model") or ""),
            "hasApiKey": bool(api_key or item.get("hasApiKey")),
            "apiKeyHint": key_hint,
            "reasoningMode": reasoning,
            "runsCount": _safe_int(item.get("runsCount")),
            "conversationsCount": _safe_int(item.get("conversationsCount")),
            "createdAt": str(item.get("createdAt") or cls._local_subagent_timestamp()),
            "updatedAt": str(item.get("updatedAt") or cls._local_subagent_timestamp()),
        })
        return item

    @classmethod
    def _local_subagents_tree_version(
        cls,
        subagents: List[Mapping[str, Any]],
        routing_mode: Any,
    ) -> str:
        rows: List[str] = []
        normalized = [cls._public_local_subagent(item) for item in subagents]
        for item in sorted(normalized, key=lambda row: _safe_int(row.get("id"))):
            callees = sorted(str(value).strip().lower() for value in item.get("allowedCallees", []))
            rows.append("~".join((
                str(_safe_int(item.get("id"))),
                "1" if item.get("isActive") else "0",
                str(item.get("parentSubagentId") or 0),
                "1" if item.get("orchestratorCanCall") else "0",
                "|".join(callees),
            )))
        rows.append(f"mode:{str(routing_mode or '')}")
        return hashlib.sha256("\n".join(rows).encode("utf-8")).hexdigest()[:16]

    @classmethod
    def _local_subagent_limits(cls, subagents: List[Mapping[str, Any]]) -> Dict[str, int]:
        active = sum(1 for item in subagents if cls._public_local_subagent(item).get("isActive"))
        return {
            "maxStored": 50,
            "maxActive": 10,
            "totalCount": len(subagents),
            "activeCount": active,
        }

    @classmethod
    def _local_subagent_tree_conflicts(
        cls,
        subagents: List[Mapping[str, Any]],
        nodes: List[Any],
    ) -> List[Dict[str, Any]]:
        by_id = {_safe_int(item.get("id")): item for item in subagents}
        conflicts: List[Dict[str, Any]] = []
        for node in nodes:
            if not isinstance(node, Mapping):
                continue
            current = by_id.get(_safe_int(node.get("id")))
            if not current:
                continue
            cur = cls._public_local_subagent(current)
            sub_id = _safe_int(cur.get("id"))
            fields = (
                ("isActive", "isActive", lambda value: bool(value), lambda value: bool(value)),
                ("parentSubagentId", "parentSubagentId", cls._local_subagent_parent_id, cls._local_subagent_parent_id),
                ("orchestratorCanCall", "orchestratorCanCall", lambda value: bool(value), lambda value: bool(value)),
            )
            for field, key, convert_client, convert_current in fields:
                if key not in node:
                    continue
                client_value = convert_client(node.get(key))
                current_value = convert_current(cur.get(key))
                if client_value != current_value:
                    conflicts.append({
                        "id": sub_id,
                        "name": cur.get("name", ""),
                        "field": field,
                        "client": client_value,
                        "current": current_value,
                    })
            if "allowedCallees" in node:
                client_callees = node.get("allowedCallees")
                if not isinstance(client_callees, list):
                    client_callees = cls._local_subagent_callees(client_callees)
                next_value = ",".join(sorted(str(value) for value in client_callees))
                prev_value = ",".join(sorted(str(value) for value in cur.get("allowedCallees", [])))
                if next_value != prev_value:
                    conflicts.append({
                        "id": sub_id,
                        "name": cur.get("name", ""),
                        "field": "allowedCallees",
                        "client": next_value,
                        "current": prev_value,
                    })
            if len(conflicts) >= 20:
                return conflicts[:20]
        return conflicts[:20]

    @staticmethod
    def _assert_local_subagent_hierarchy(subagents: List[Mapping[str, Any]]) -> None:
        parents = {
            _safe_int(item.get("id")): HarnessServer._local_subagent_parent_id(item.get("parentSubagentId"))
            for item in subagents
        }
        for start_id in parents:
            seen = set()
            current: Optional[int] = start_id
            while current is not None:
                if current not in parents:
                    raise ValueError("Родительский субагент не найден")
                if current in seen:
                    raise ValueError("Циклическая зависимость в дереве субагентов недопустима")
                seen.add(current)
                current = parents.get(current)

    def _handle_local_subagents_api(
        self,
        handler: BaseHTTPRequestHandler,
        method: str,
        path: str,
        query: str,
        raw_body: bytes,
    ) -> None:
        crm_url, _ = self._crm_auth()
        store = self._load_local_subagents_store()
        notice = (
            f"На сервере CRM ({crm_url}) отсутствует маршрут {path} (HTTP 404) — "
            "вероятно, сервер запущен на старой сборке. Субагенты и Надсмотрщик работают в автономном локальном режиме."
        )
        try:
            body = json.loads(raw_body.decode("utf-8") or "{}") if raw_body else {}
        except Exception:
            body = {}
        if not isinstance(body, dict):
            body = {}

        subagents = [dict(item) for item in (store.get("subagents") or []) if isinstance(item, Mapping)]
        routing_mode = "layered" if str(store.get("routingMode") or "").lower() == "layered" else "linear"
        query_params = urllib.parse.parse_qs(query, keep_blank_values=True)

        if path == "/api/agent/subagents" and method == "GET":
            sub_id_raw = (query_params.get("subagentId") or [""])[0].strip()
            conv_id_raw = (query_params.get("conversationId") or [""])[0].strip()
            only_conversation = (query_params.get("onlyConversation") or [""])[0] == "1"
            conversation_store = self._load_local_conversations_store()
            all_conversations = [
                item for item in (conversation_store.get("conversations") or []) if isinstance(item, Mapping)
            ]
            sub_conversations = [
                item for item in all_conversations
                if item.get("kind") == "subagent"
                and (not sub_id_raw or str(item.get("subagentId") or "") == sub_id_raw)
            ]

            def selected_conversation(item: Mapping[str, Any]) -> Dict[str, Any]:
                clean = {key: value for key, value in item.items() if key != "messages"}
                messages = item.get("messages") if isinstance(item.get("messages"), list) else []
                return {
                    "conversation": clean,
                    "messages": messages,
                    "tokens": {"prompt": 0, "completion": 0, "total": 0},
                }

            if only_conversation and conv_id_raw:
                chosen = next((item for item in all_conversations if str(item.get("id")) == conv_id_raw and item.get("kind") == "subagent"), None)
                handler._send_json(  # type: ignore[attr-defined]
                    200,
                    {
                        "selectedConversation": selected_conversation(chosen) if chosen else None,
                        "localFallback": True,
                        "fallbackNotice": notice,
                    },
                )
                return

            chosen = next((item for item in all_conversations if conv_id_raw and str(item.get("id")) == conv_id_raw and item.get("kind") == "subagent"), None)
            runs = [item for item in (store.get("runs") or []) if isinstance(item, Mapping)]
            if sub_id_raw:
                runs = [item for item in runs if str(item.get("subagentId") or "") == sub_id_raw]
            conversations = [
                {key: value for key, value in item.items() if key != "messages"}
                for item in sub_conversations
            ]
            orchestrator_pos = store.get("orchestratorPos") if isinstance(store.get("orchestratorPos"), Mapping) else {}
            handler._send_json(  # type: ignore[attr-defined]
                200,
                {
                    "ok": True,
                    "localFallback": True,
                    "fallbackNotice": notice,
                    "subagents": [self._public_local_subagent(item) for item in subagents],
                    "runs": runs[:80],
                    "conversations": conversations,
                    "selectedConversation": selected_conversation(chosen) if chosen else None,
                    "routingMode": routing_mode,
                    "orchestratorPos": {
                        "x": self._local_subagent_coord(orchestrator_pos.get("x")),
                        "y": self._local_subagent_coord(orchestrator_pos.get("y")),
                    },
                    "overseer": self._public_local_overseer(store.get("overseer") or {}),
                    "treeVersion": self._local_subagents_tree_version(subagents, routing_mode),
                    "limits": self._local_subagent_limits(subagents),
                },
            )
            return

        if path == "/api/agent/subagents" and method == "POST":
            name = str(body.get("name") or "").strip()[:120]
            if not name:
                handler._send_json(400, {"error": "Укажите название субагента"})  # type: ignore[attr-defined]
                return
            if len(subagents) >= 50:
                handler._send_json(400, {"error": "Можно создать не более 50 субагентов"})  # type: ignore[attr-defined]
                return
            limits = self._local_subagent_limits(subagents)
            want_active = bool(body.get("isActive", limits["activeCount"] < 10))
            if want_active and limits["activeCount"] >= 10:
                handler._send_json(400, {"error": "Одновременно может быть активно не более 10 субагентов"})  # type: ignore[attr-defined]
                return
            parent_id = self._local_subagent_parent_id(body.get("parentSubagentId"))
            if parent_id is not None and not any(_safe_int(item.get("id")) == parent_id for item in subagents):
                handler._send_json(400, {"error": "Родительский субагент не найден"})  # type: ignore[attr-defined]
                return

            sid = max(_safe_int(store.get("nextId"), 1), max((_safe_int(item.get("id")) for item in subagents), default=0) + 1)
            store["nextId"] = sid + 1
            slug = self._unique_local_subagent_slug(body.get("slug") or name, subagents)
            callees = self._local_subagent_callees(body.get("allowedCallees"))
            callees = [value for value in callees if value != slug]
            api_key = str(body.get("apiKey") or "").strip()[:500]
            color = str(body.get("color") or "").strip().lower()
            if not re.fullmatch(r"#[0-9a-f]{6}", color):
                color = "#8b5cf6"
            reasoning_mode = str(body.get("reasoningMode") or "default").strip().lower()
            if reasoning_mode not in {"default", "off", "low", "medium", "high", "max"}:
                reasoning_mode = "default"
            now = self._local_subagent_timestamp()
            item = {
                "id": sid,
                "slug": slug,
                "name": name,
                "roleTitle": str(body.get("roleTitle") or "").strip()[:160],
                "description": str(body.get("description") or "").strip()[:600],
                "systemPrompt": str(body.get("systemPrompt") or "").strip()[:16000],
                "color": color,
                "isActive": want_active,
                "parentSubagentId": parent_id,
                "orchestratorCanCall": bool(body.get("orchestratorCanCall", True)),
                "allowedCallees": callees,
                "toolProfile": "full" if str(body.get("toolProfile") or "").lower() == "full" else "restricted",
                "posX": self._local_subagent_coord(body.get("posX")),
                "posY": self._local_subagent_coord(body.get("posY")),
                "unlockApi": bool(body.get("unlockApi", False)),
                "provider": str(body.get("provider") or "custom").strip()[:40] or "custom",
                "baseUrl": _normalize_ai_base(str(body.get("baseUrl") or "")[:400]),
                "model": str(body.get("model") or "").strip()[:200],
                "reasoningMode": reasoning_mode,
                "apiKey": api_key,
                "apiKeyHint": f"{api_key[:4]}…{api_key[-2:]}" if len(api_key) >= 8 else ("сохранён" if api_key else ""),
                "runsCount": 0,
                "conversationsCount": 0,
                "createdAt": now,
                "updatedAt": now,
            }
            subagents.append(item)
            store["subagents"] = subagents
            self._save_local_subagents_store(store)
            handler._send_json(  # type: ignore[attr-defined]
                201,
                {
                    "ok": True,
                    "localFallback": True,
                    "subagent": self._public_local_subagent(item),
                    "limits": self._local_subagent_limits(subagents),
                },
            )
            return

        if path == "/api/agent/subagents" and method == "PATCH":
            if "routingMode" in body:
                store["routingMode"] = "layered" if str(body.get("routingMode") or "").strip().lower() == "layered" else "linear"
            if isinstance(body.get("overseer"), dict):
                current = dict(store.get("overseer") or {})
                incoming = body["overseer"]
                if "enabled" in incoming:
                    current["enabled"] = bool(incoming["enabled"])
                if "mode" in incoming:
                    current["mode"] = "rules_only" if str(incoming.get("mode") or "").lower() == "rules_only" else "strict"
                if "systemPrompt" in incoming:
                    current["systemPrompt"] = str(incoming.get("systemPrompt") or "").strip()[:16000]
                if "unlockApi" in incoming:
                    current["unlockApi"] = bool(incoming["unlockApi"])
                if "provider" in incoming:
                    current["provider"] = str(incoming.get("provider") or "").strip()[:40] or "custom"
                if "baseUrl" in incoming:
                    current["baseUrl"] = _normalize_ai_base(str(incoming.get("baseUrl") or "")[:400])
                if "model" in incoming:
                    current["model"] = str(incoming.get("model") or "").strip()[:200]
                if bool(incoming.get("clearApiKey")):
                    current["apiKey"] = ""
                    current["hasApiKey"] = False
                    current["apiKeyHint"] = ""
                elif str(incoming.get("apiKey") or "").strip():
                    key = str(incoming["apiKey"]).strip()[:500]
                    current["apiKey"] = key
                    current["hasApiKey"] = True
                    current["apiKeyHint"] = f"{key[:4]}…{key[-2:]}" if len(key) >= 8 else "сохранён"
                store["overseer"] = current
            store["subagents"] = subagents
            self._save_local_subagents_store(store)
            handler._send_json(  # type: ignore[attr-defined]
                200,
                {
                    "ok": True,
                    "localFallback": True,
                    "fallbackNotice": notice,
                    "routingMode": "layered" if store.get("routingMode") == "layered" else "linear",
                    "overseer": self._public_local_overseer(store.get("overseer") or {}),
                    "limits": self._local_subagent_limits(subagents),
                },
            )
            return

        if path == "/api/agent/subagents" and method == "PUT":
            nodes = body.get("nodes")
            if not isinstance(nodes, list) and "routingMode" not in body and "orchestratorPos" not in body:
                handler._send_json(400, {"error": "Укажите массив узлов дерева nodes, routingMode или orchestratorPos"})  # type: ignore[attr-defined]
                return

            current_version = self._local_subagents_tree_version(subagents, routing_mode)
            expected_version = str(body.get("expectedVersion") or "").strip()
            if expected_version and expected_version != current_version and body.get("force") is not True:
                conflicts = self._local_subagent_tree_conflicts(subagents, nodes if isinstance(nodes, list) else [])
                handler._send_json(  # type: ignore[attr-defined]
                    409,
                    {
                        "error": "Дерево зависимостей было изменено в другой вкладке. Обновите данные или сохраните принудительно.",
                        "code": "tree_conflict",
                        "currentVersion": current_version,
                        "expectedVersion": expected_version,
                        "conflicts": conflicts,
                    },
                )
                return

            next_subagents = [dict(item) for item in subagents]
            by_id = {_safe_int(item.get("id")): item for item in next_subagents}
            if isinstance(nodes, list):
                for update in nodes:
                    if not isinstance(update, Mapping):
                        continue
                    sub_id = _safe_int(update.get("id"))
                    item = by_id.get(sub_id)
                    if item is None:
                        continue
                    if "isActive" in update:
                        item["isActive"] = bool(update["isActive"])
                    if "parentSubagentId" in update:
                        parent_id = self._local_subagent_parent_id(update.get("parentSubagentId"))
                        if parent_id == sub_id:
                            handler._send_json(400, {"error": f"Субагент «{item.get('name') or sub_id}» не может быть родителем самого себя"})  # type: ignore[attr-defined]
                            return
                        item["parentSubagentId"] = parent_id
                    if "orchestratorCanCall" in update:
                        item["orchestratorCanCall"] = bool(update["orchestratorCanCall"])
                    if "allowedCallees" in update:
                        callees = self._local_subagent_callees(update.get("allowedCallees"))
                        item["allowedCallees"] = [
                            value for value in callees
                            if value != str(item.get("slug") or "") and value != str(sub_id)
                        ]
                    if "posX" in update:
                        item["posX"] = self._local_subagent_coord(update.get("posX"))
                    if "posY" in update:
                        item["posY"] = self._local_subagent_coord(update.get("posY"))
                    item["updatedAt"] = self._local_subagent_timestamp()

            try:
                self._assert_local_subagent_hierarchy(next_subagents)
            except ValueError as exc:
                handler._send_json(400, {"error": str(exc)})  # type: ignore[attr-defined]
                return
            limits = self._local_subagent_limits(next_subagents)
            if limits["activeCount"] > limits["maxActive"]:
                handler._send_json(400, {"error": f"Одновременно может быть активно не более {limits['maxActive']} субагентов (выбрано: {limits['activeCount']})"})  # type: ignore[attr-defined]
                return

            if "routingMode" in body:
                store["routingMode"] = "layered" if str(body.get("routingMode") or "").strip().lower() == "layered" else "linear"
            if "orchestratorPos" in body:
                raw_pos = body.get("orchestratorPos")
                raw_pos = raw_pos if isinstance(raw_pos, Mapping) else {}
                store["orchestratorPos"] = {
                    "x": self._local_subagent_coord(raw_pos.get("x")),
                    "y": self._local_subagent_coord(raw_pos.get("y")),
                }
            store["subagents"] = next_subagents
            self._save_local_subagents_store(store)
            final_mode = "layered" if store.get("routingMode") == "layered" else "linear"
            final_orch_pos = store.get("orchestratorPos") if isinstance(store.get("orchestratorPos"), Mapping) else {}
            handler._send_json(  # type: ignore[attr-defined]
                200,
                {
                    "ok": True,
                    "localFallback": True,
                    "fallbackNotice": notice,
                    "subagents": [self._public_local_subagent(item) for item in next_subagents],
                    "routingMode": final_mode,
                    "orchestratorPos": {
                        "x": self._local_subagent_coord(final_orch_pos.get("x")),
                        "y": self._local_subagent_coord(final_orch_pos.get("y")),
                    },
                    "overseer": self._public_local_overseer(store.get("overseer") or {}),
                    "treeVersion": self._local_subagents_tree_version(next_subagents, final_mode),
                    "limits": self._local_subagent_limits(next_subagents),
                },
            )
            return

        match = re.fullmatch(r"/api/agent/subagents/(\d+)", path)
        if match:
            target_id = int(match.group(1))
            index = next((i for i, item in enumerate(subagents) if _safe_int(item.get("id")) == target_id), -1)
            if index < 0:
                handler._send_json(404, {"error": "Субагент не найден"})  # type: ignore[attr-defined]
                return
            target = subagents[index]
            target_slug = str(target.get("slug") or "")

            if method == "GET":
                conversations = [
                    item for item in (self._load_local_conversations_store().get("conversations") or [])
                    if isinstance(item, Mapping) and item.get("kind") == "subagent" and _safe_int(item.get("subagentId")) == target_id
                ]
                runs = [
                    item for item in (store.get("runs") or [])
                    if isinstance(item, Mapping) and _safe_int(item.get("subagentId")) == target_id
                ]
                handler._send_json(  # type: ignore[attr-defined]
                    200,
                    {
                        "ok": True,
                        "localFallback": True,
                        "subagent": self._public_local_subagent(target),
                        "runs": runs[:60],
                        "conversations": [{key: value for key, value in item.items() if key != "messages"} for item in conversations[:100]],
                    },
                )
                return

            if method == "DELETE":
                subagents.pop(index)
                for item in subagents:
                    if self._local_subagent_parent_id(item.get("parentSubagentId")) == target_id:
                        item["parentSubagentId"] = None
                        item["updatedAt"] = self._local_subagent_timestamp()
                    callees = self._local_subagent_callees(item.get("allowedCallees"))
                    filtered = [value for value in callees if value not in {target_slug, str(target_id)}]
                    if filtered != callees:
                        item["allowedCallees"] = filtered
                        item["updatedAt"] = self._local_subagent_timestamp()
                store["subagents"] = subagents
                store["runs"] = [item for item in (store.get("runs") or []) if _safe_int(item.get("subagentId")) != target_id]
                conversation_store = self._load_local_conversations_store()
                conversation_store["conversations"] = [
                    item for item in (conversation_store.get("conversations") or [])
                    if not (item.get("kind") == "subagent" and _safe_int(item.get("subagentId")) == target_id)
                ]
                self._save_local_conversations_store(conversation_store)
                self._save_local_subagents_store(store)
                handler._send_json(  # type: ignore[attr-defined]
                    200,
                    {"ok": True, "localFallback": True, "limits": self._local_subagent_limits(subagents)},
                )
                return

            if method == "PATCH":
                next_item = dict(target)
                if "name" in body:
                    next_item["name"] = str(body.get("name") or "").strip()[:120] or str(target.get("name") or "")
                if "slug" in body and str(body.get("slug") or "").strip():
                    next_item["slug"] = self._unique_local_subagent_slug(body.get("slug"), subagents, target_id)
                if "roleTitle" in body:
                    next_item["roleTitle"] = str(body.get("roleTitle") or "").strip()[:160]
                if "description" in body:
                    next_item["description"] = str(body.get("description") or "").strip()[:600]
                if "systemPrompt" in body:
                    next_item["systemPrompt"] = str(body.get("systemPrompt") or "").strip()[:16000]
                if "color" in body:
                    color = str(body.get("color") or "").strip().lower()
                    next_item["color"] = color if re.fullmatch(r"#[0-9a-f]{6}", color) else "#8b5cf6"
                if "isActive" in body:
                    next_item["isActive"] = bool(body["isActive"])
                if "parentSubagentId" in body:
                    parent_id = self._local_subagent_parent_id(body.get("parentSubagentId"))
                    if parent_id == target_id:
                        handler._send_json(400, {"error": "Субагент не может быть родителем самого себя"})  # type: ignore[attr-defined]
                        return
                    next_item["parentSubagentId"] = parent_id
                if "orchestratorCanCall" in body:
                    next_item["orchestratorCanCall"] = bool(body["orchestratorCanCall"])
                if "allowedCallees" in body:
                    callees = self._local_subagent_callees(body.get("allowedCallees"))
                    next_item["allowedCallees"] = [
                        value for value in callees
                        if value != str(next_item.get("slug") or "") and value != str(target_id)
                    ]
                if "toolProfile" in body:
                    next_item["toolProfile"] = "full" if str(body.get("toolProfile") or "").lower() == "full" else "restricted"
                if "posX" in body:
                    next_item["posX"] = self._local_subagent_coord(body.get("posX"))
                if "posY" in body:
                    next_item["posY"] = self._local_subagent_coord(body.get("posY"))
                if "unlockApi" in body:
                    next_item["unlockApi"] = bool(body["unlockApi"])
                if "provider" in body:
                    next_item["provider"] = str(body.get("provider") or "").strip()[:40] or "custom"
                if "baseUrl" in body:
                    next_item["baseUrl"] = _normalize_ai_base(str(body.get("baseUrl") or "")[:400])
                if "model" in body:
                    next_item["model"] = str(body.get("model") or "").strip()[:200]
                if "reasoningMode" in body:
                    value = str(body.get("reasoningMode") or "default").strip().lower()
                    next_item["reasoningMode"] = value if value in {"default", "off", "low", "medium", "high", "max"} else "default"
                if bool(body.get("clearApiKey")):
                    next_item["apiKey"] = ""
                    next_item["hasApiKey"] = False
                    next_item["apiKeyHint"] = ""
                elif str(body.get("apiKey") or "").strip():
                    key = str(body["apiKey"]).strip()[:500]
                    next_item["apiKey"] = key
                    next_item["hasApiKey"] = True
                    next_item["apiKeyHint"] = f"{key[:4]}…{key[-2:]}" if len(key) >= 8 else "сохранён"

                active_count = sum(
                    1 for item in subagents
                    if _safe_int(item.get("id")) != target_id and bool(item.get("isActive", True))
                )
                if bool(next_item.get("isActive", True)) and not bool(target.get("isActive", True)) and active_count >= 10:
                    handler._send_json(400, {"error": "Одновременно может быть активно не более 10 субагентов"})  # type: ignore[attr-defined]
                    return
                proposed = list(subagents)
                proposed[index] = next_item
                try:
                    self._assert_local_subagent_hierarchy(proposed)
                except ValueError as exc:
                    handler._send_json(400, {"error": str(exc)})  # type: ignore[attr-defined]
                    return

                old_slug = target_slug
                next_slug = str(next_item.get("slug") or "")
                if next_slug != old_slug:
                    for item in proposed:
                        if _safe_int(item.get("id")) == target_id:
                            continue
                        callees = self._local_subagent_callees(item.get("allowedCallees"))
                        if old_slug in callees:
                            item["allowedCallees"] = [next_slug if value == old_slug else value for value in callees]
                next_item["updatedAt"] = self._local_subagent_timestamp()
                store["subagents"] = proposed
                self._save_local_subagents_store(store)
                handler._send_json(  # type: ignore[attr-defined]
                    200,
                    {
                        "ok": True,
                        "localFallback": True,
                        "subagent": self._public_local_subagent(next_item),
                        "limits": self._local_subagent_limits(proposed),
                    },
                )
                return

            handler._send_json(405, {"error": "Метод не поддерживается для субагента"})  # type: ignore[attr-defined]
            return

        handler._send_json(  # type: ignore[attr-defined]
            501,
            {
                "error": "Эта операция с субагентами недоступна в автономном локальном режиме",
                "localFallback": True,
                "fallbackNotice": notice,
            },
        )

    def _load_local_conversations_store(self) -> Dict[str, Any]:
        default_store: Dict[str, Any] = {"nextId": 1, "conversations": []}
        p = self._local_store_path("conversations_local.json")
        if not p.is_file():
            return default_store
        try:
            loaded = json.loads(p.read_text(encoding="utf-8") or "{}")
            if isinstance(loaded, dict) and isinstance(loaded.get("conversations"), list):
                return {"nextId": int(loaded.get("nextId") or 1), "conversations": loaded["conversations"]}
        except Exception:
            pass
        return default_store

    def _save_local_conversations_store(self, store: Mapping[str, Any]) -> None:
        p = self._local_store_path("conversations_local.json")
        try:
            p.write_text(json.dumps(store, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError:
            pass

    def _handle_local_conversations_api(
        self,
        handler: BaseHTTPRequestHandler,
        method: str,
        path: str,
        query: str,
        raw_body: bytes,
    ) -> None:
        store = self._load_local_conversations_store()
        convs: List[Dict[str, Any]] = list(store.get("conversations") or [])
        try:
            body = json.loads(raw_body.decode("utf-8") or "{}") if raw_body else {}
        except Exception:
            body = {}
        if not isinstance(body, dict):
            body = {}

        if path == "/api/agent/conversations" and method == "GET":
            qs = urllib.parse.parse_qs(query, keep_blank_values=True)
            kind = (qs.get("kind") or [""])[0].strip()
            filtered = [
                {k: v for k, v in c.items() if k != "messages"}
                for c in convs
                if not kind or c.get("kind") == kind
            ]
            handler._send_json(200, {"ok": True, "localFallback": True, "conversations": filtered})  # type: ignore[attr-defined]
            return

        if path == "/api/agent/conversations" and method == "POST":
            cid = int(store.get("nextId") or 1)
            store["nextId"] = cid + 1
            item = {
                "id": cid,
                "kind": str(body.get("kind") or "agent"),
                "subagentId": body.get("subagentId"),
                "title": str(body.get("title") or "Локальный чат").strip() or "Локальный чат",
                "messages": [],
                "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            convs.insert(0, item)
            store["conversations"] = convs
            self._save_local_conversations_store(store)
            handler._send_json(201, {"ok": True, "localFallback": True, "conversation": item})  # type: ignore[attr-defined]
            return

        m_cid = re.fullmatch(r"/api/agent/conversations/(\d+)", path)
        if m_cid:
            cid = int(m_cid.group(1))
            idx = next((i for i, c in enumerate(convs) if int(c.get("id") or 0) == cid), -1)
            if idx < 0:
                handler._send_json(404, {"error": "Чат не найден"})  # type: ignore[attr-defined]
                return
            if method == "GET":
                c = convs[idx]
                handler._send_json(200, {"ok": True, "localFallback": True, "conversation": c, "messages": c.get("messages") or []})  # type: ignore[attr-defined]
                return
            if method == "PATCH":
                c = dict(convs[idx])
                if "title" in body and str(body.get("title") or "").strip():
                    c["title"] = str(body["title"]).strip()[:120]
                if "systemPrompt" in body:
                    c["systemPrompt"] = str(body.get("systemPrompt") or "")
                c["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                convs[idx] = c
                store["conversations"] = convs
                self._save_local_conversations_store(store)
                handler._send_json(200, {"ok": True, "localFallback": True, "conversation": c})  # type: ignore[attr-defined]
                return
            if method == "DELETE":
                convs.pop(idx)
                store["conversations"] = convs
                self._save_local_conversations_store(store)
                handler._send_json(200, {"ok": True, "localFallback": True})  # type: ignore[attr-defined]
                return

        m_msg = re.fullmatch(r"/api/agent/conversations/(\d+)/messages", path)
        if m_msg and method == "POST":
            cid = int(m_msg.group(1))
            for c in convs:
                if int(c.get("id") or 0) == cid:
                    msgs = list(c.get("messages") or [])
                    msgs.append({
                        "role": str(body.get("role") or "user"),
                        "content": str(body.get("content") or ""),
                        "reasoning": str(body.get("reasoning") or ""),
                        "actions": body.get("actions") if isinstance(body.get("actions"), list) else [],
                        "files": body.get("files") if isinstance(body.get("files"), list) else [],
                        "error": str(body.get("error") or ""),
                        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    })
                    c["messages"] = msgs
                    c["messagesCount"] = len(msgs)
                    c["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    store["conversations"] = convs
                    self._save_local_conversations_store(store)
                    handler._send_json(201, {"ok": True, "localFallback": True})  # type: ignore[attr-defined]
                    return
            handler._send_json(404, {"error": "Чат не найден"})  # type: ignore[attr-defined]
            return

        handler._send_json(200, {"ok": True, "localFallback": True})  # type: ignore[attr-defined]

    def _load_local_transcripts_store(self) -> Dict[str, Any]:
        p = self._local_store_path("transcripts_local.json")
        if not p.is_file():
            return {"nextId": 1, "transcripts": []}
        try:
            data = json.loads(p.read_text(encoding="utf-8") or "{}")
            if isinstance(data, dict) and isinstance(data.get("transcripts"), list):
                return data
        except Exception:
            pass
        return {"nextId": 1, "transcripts": []}

    def _save_local_transcripts_store(self, data: Dict[str, Any]) -> None:
        p = self._local_store_path("transcripts_local.json")
        try:
            p.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError:
            pass

    def _handle_local_transcripts_api(self, handler: BaseHTTPRequestHandler, method: str, path: str, query: str, raw_body: bytes) -> None:
        store = self._load_local_transcripts_store()
        items: List[Dict[str, Any]] = list(store.get("transcripts") or [])
        body: Dict[str, Any] = {}
        if raw_body:
            try:
                parsed = json.loads(raw_body.decode("utf-8") or "{}")
                if isinstance(parsed, dict):
                    body = parsed
            except json.JSONDecodeError:
                pass

        if path == "/api/agent/transcripts" and method == "GET":
            meta_only = [
                {k: v for k, v in t.items() if k != "content"}
                for t in items
            ]
            handler._send_json(200, {"ok": True, "localFallback": True, "transcripts": meta_only})  # type: ignore[attr-defined]
            return

        if path == "/api/agent/transcripts" and method == "POST":
            content = str(body.get("content") or "")
            if not content.strip():
                handler._send_json(400, {"error": "Пустое содержимое переписки"})  # type: ignore[attr-defined]
                return
            tid = int(store.get("nextId") or 1)
            store["nextId"] = tid + 1
            title = str(body.get("title") or "Переписка агента").strip() or "Переписка агента"
            raw_fname = str(body.get("fileName") or "").strip() or f"transcript-{tid}.md"
            safe_fname = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "-", Path(raw_fname).name).strip(" .") or f"transcript-{tid}.md"
            item = {
                "id": tid,
                "conversationId": _safe_int(body.get("conversationId"), 0),
                "title": title[:140],
                "summary": str(body.get("summary") or ""),
                "fileName": safe_fname,
                "content": content,
                "chars": len(content),
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            items.insert(0, item)
            store["transcripts"] = items
            self._save_local_transcripts_store(store)
            # Дублируем также на диск Sandbox в папку transcripts/
            try:
                sb_mod = self._load_sandbox_module()
                if sb_mod is not None:
                    sb_mod.write_file(self._sandbox_root(), f"transcripts/{safe_fname}", content, unlimited=True)
            except Exception:
                pass
            meta = {k: v for k, v in item.items() if k != "content"}
            handler._send_json(201, {"ok": True, "localFallback": True, "transcript": meta})  # type: ignore[attr-defined]
            return

        m_tid = re.fullmatch(r"/api/agent/transcripts/(\d+)", path)
        if m_tid:
            tid = int(m_tid.group(1))
            idx = next((i for i, t in enumerate(items) if int(t.get("id") or 0) == tid), -1)
            if idx < 0:
                handler._send_json(404, {"error": "Файл переписки не найден"})  # type: ignore[attr-defined]
                return
            t = items[idx]
            if method == "GET":
                qs = urllib.parse.parse_qs(query)
                if (qs.get("format") or [""])[0] == "json":
                    handler._send_json(200, {"ok": True, "localFallback": True, "transcript": t})  # type: ignore[attr-defined]
                    return
                fname = str(t.get("fileName") or f"transcript-{tid}.md")
                ascii_name = re.sub(r"[^\x20-\x7e]", "_", fname)
                disp = f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{urllib.parse.quote(fname)}'
                handler._send_bytes(200, "text/markdown; charset=utf-8", str(t.get("content") or "").encode("utf-8"), {"Content-Disposition": disp})  # type: ignore[attr-defined]
                return
            if method == "DELETE":
                items.pop(idx)
                store["transcripts"] = items
                self._save_local_transcripts_store(store)
                handler._send_json(200, {"ok": True, "localFallback": True})  # type: ignore[attr-defined]
                return

        handler._send_json(404, {"error": "Not found"})  # type: ignore[attr-defined]

    # ------------------------------------------------------------------
    # Локальное хранилище RAG + импорт папки ПК
    # ------------------------------------------------------------------
    def _load_local_rag_store(self) -> Dict[str, Any]:
        p = self._local_store_path("rag_local.json")
        if not p.is_file():
            return {"nextId": 1, "folders": []}
        try:
            data = json.loads(p.read_text(encoding="utf-8") or "{}")
            if isinstance(data, dict) and isinstance(data.get("folders"), list):
                return data
        except Exception:
            pass
        return {"nextId": 1, "folders": []}

    def _save_local_rag_store(self, data: Dict[str, Any]) -> None:
        p = self._local_store_path("rag_local.json")
        try:
            p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass

    @staticmethod
    def _rag_folder_public(folder: Mapping[str, Any]) -> Dict[str, Any]:
        items = folder.get("items") if isinstance(folder.get("items"), list) else []
        chunks_cnt = 0
        chars_cnt = 0
        for it in items:
            if isinstance(it, Mapping) and isinstance(it.get("chunks"), list):
                chunks_cnt += len(it["chunks"])
                chars_cnt += sum(len(str(c or "")) for c in it["chunks"])
        return {
            "id": int(folder.get("id") or 0),
            "name": str(folder.get("name") or "RAG"),
            "filesCount": len(items),
            "chunksCount": chunks_cnt,
            "chars": chars_cnt,
            "localFallback": True,
            "createdAt": folder.get("createdAt") or "",
        }

    def _local_rag_create_folder(self, name: str) -> Dict[str, Any]:
        store = self._load_local_rag_store()
        fid = int(store.get("nextId") or 1)
        store["nextId"] = fid + 1
        folder = {
            "id": fid,
            "name": name.strip()[:120] or f"RAG #{fid}",
            "items": [],
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        folders = list(store.get("folders") or [])
        folders.insert(0, folder)
        store["folders"] = folders
        self._save_local_rag_store(store)
        return self._rag_folder_public(folder)

    def _local_rag_add_chunks(self, folder_id: int, items: List[Dict[str, Any]]) -> Tuple[int, Optional[Dict[str, Any]]]:
        store = self._load_local_rag_store()
        folders = list(store.get("folders") or [])
        target = next((f for f in folders if int(f.get("id") or 0) == folder_id), None)
        if target is None:
            return 0, None
        existing = list(target.get("items") or [])
        by_path = {str(it.get("path") or ""): i for i, it in enumerate(existing) if isinstance(it, Mapping)}
        added = 0
        for it in items:
            p = str(it.get("path") or "").strip()[:1000]
            chs = [str(c) for c in (it.get("chunks") or []) if str(c).strip()]
            if not p or not chs:
                continue
            added += len(chs)
            entry = {"path": p, "chunks": chs}
            if p in by_path:
                existing[by_path[p]] = entry
            else:
                by_path[p] = len(existing)
                existing.append(entry)
        target["items"] = existing
        store["folders"] = folders
        self._save_local_rag_store(store)
        return added, self._rag_folder_public(target)

    def _local_rag_search(self, folder_id: int, query: str, limit: int = 8, *, full: bool = False) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
        store = self._load_local_rag_store()
        folder = next((f for f in (store.get("folders") or []) if int(f.get("id") or 0) == folder_id), None)
        if folder is None:
            return None, []
        items = folder.get("items") if isinstance(folder.get("items"), list) else []
        if full:
            all_hits: List[Dict[str, Any]] = []
            for it in items:
                p = str(it.get("path") or "")
                for ch in (it.get("chunks") or []):
                    all_hits.append({"path": p, "text": str(ch), "score": 1.0})
            return self._rag_folder_public(folder), all_hits

        terms = [t for t in re.findall(r"[\wа-яА-ЯёЁ]{2,}", query.lower())]
        scored: List[Tuple[float, Dict[str, Any]]] = []
        for it in items:
            p = str(it.get("path") or "")
            p_low = p.lower()
            for ch in (it.get("chunks") or []):
                txt = str(ch or "")
                low = txt.lower()
                score = 0.0
                for term in terms:
                    cnt = low.count(term)
                    if cnt:
                        score += min(cnt, 5) * 1.0
                    if term in p_low:
                        score += 2.0
                if score > 0 or not terms:
                    scored.append((score, {"path": p, "text": txt, "score": score}))
        scored.sort(key=lambda pair: pair[0], reverse=True)
        return self._rag_folder_public(folder), [h for _, h in scored[: max(1, limit)]]

    def _local_rag_context_text(self, folder_id: int, query: str, *, full: bool = False, limit: int = 8, max_chars: int = 48_000) -> Tuple[str, Dict[str, Any]]:
        folder_pub, hits = self._local_rag_search(folder_id, query, limit=max(1, limit), full=full)
        if not folder_pub or not hits:
            return "", {}
        parts: List[str] = []
        used = 0
        included = 0
        for h in hits:
            block = f"### {h['path']}\n{h['text']}"
            if used + len(block) > max_chars and parts:
                break
            parts.append(block)
            used += len(block) + 2
            included += 1
        meta = {
            "folderName": folder_pub["name"],
            "hits": included,
            "totalChunks": folder_pub["chunksCount"],
            "ragFull": bool(full),
            "truncated": included < len(hits),
        }
        return "\n\n".join(parts), meta

    def _handle_local_rag_api(self, handler: BaseHTTPRequestHandler, method: str, path: str, query: str, raw_body: bytes) -> None:
        body: Dict[str, Any] = {}
        if raw_body:
            try:
                parsed = json.loads(raw_body.decode("utf-8") or "{}")
                if isinstance(parsed, dict):
                    body = parsed
            except json.JSONDecodeError:
                pass

        if path == "/api/ai/rag" and method == "GET":
            store = self._load_local_rag_store()
            folders = [self._rag_folder_public(f) for f in (store.get("folders") or []) if isinstance(f, Mapping)]
            handler._send_json(200, {"ok": True, "localFallback": True, "folders": folders})  # type: ignore[attr-defined]
            return
        if path == "/api/ai/rag" and method == "POST":
            name = str(body.get("name") or "").strip()[:120]
            if not name:
                handler._send_json(400, {"error": "Укажите имя папки"})  # type: ignore[attr-defined]
                return
            folder = self._local_rag_create_folder(name)
            handler._send_json(200, {"ok": True, "localFallback": True, "folder": folder})  # type: ignore[attr-defined]
            return
        if path == "/api/ai/rag" and method == "DELETE":
            qs = urllib.parse.parse_qs(query)
            fid = _safe_int((qs.get("id") or [""])[0])
            if fid <= 0:
                handler._send_json(400, {"error": "Не указана папка"})  # type: ignore[attr-defined]
                return
            store = self._load_local_rag_store()
            folders = list(store.get("folders") or [])
            next_folders = [f for f in folders if int(f.get("id") or 0) != fid]
            if len(next_folders) == len(folders):
                handler._send_json(404, {"error": "Папка не найдена"})  # type: ignore[attr-defined]
                return
            store["folders"] = next_folders
            self._save_local_rag_store(store)
            handler._send_json(200, {"ok": True, "localFallback": True})  # type: ignore[attr-defined]
            return
        if path == "/api/ai/rag/chunks" and method == "POST":
            fid = _safe_int(body.get("folderId"))
            items = body.get("items") if isinstance(body.get("items"), list) else []
            if fid <= 0 or not items:
                handler._send_json(400, {"error": "Укажите папку и фрагменты"})  # type: ignore[attr-defined]
                return
            added, updated = self._local_rag_add_chunks(fid, [x for x in items if isinstance(x, dict)])
            if updated is None:
                handler._send_json(404, {"error": "Папка не найдена"})  # type: ignore[attr-defined]
                return
            handler._send_json(200, {"ok": True, "localFallback": True, "added": added, "folder": updated})  # type: ignore[attr-defined]
            return
        if path == "/api/ai/rag/search" and method == "POST":
            fid = _safe_int(body.get("folderId"))
            q = str(body.get("query") or "")
            lim = max(1, min(_safe_int(body.get("limit"), 6), 30))
            folder_pub, hits = self._local_rag_search(fid, q, limit=lim)
            if folder_pub is None:
                handler._send_json(404, {"error": "Папка не найдена"})  # type: ignore[attr-defined]
                return
            handler._send_json(200, {"ok": True, "localFallback": True, "hits": hits, "folder": folder_pub})  # type: ignore[attr-defined]
            return
        handler._send_json(404, {"error": "Not found"})  # type: ignore[attr-defined]

    def _api_rag_import_folder(self, handler: BaseHTTPRequestHandler) -> None:
        body = self._read_json(handler)
        raw_path = str(body.get("path") or "").strip()
        if not raw_path:
            raw_path = self._pick_folder_dialog()
            if not raw_path:
                handler._send_json(200, {"ok": False, "cancelled": True, "message": "Выбор папки отменён"})  # type: ignore[attr-defined]
                return

        root_dir = Path(raw_path).expanduser().resolve(strict=False)
        if not root_dir.is_dir():
            handler._send_json(400, {"error": f"Папка не найдена: {raw_path}"})  # type: ignore[attr-defined]
            return

        skip_dirs = {".git", "node_modules", ".next", "dist", "build", "__pycache__", ".venv", "venv", ".cache", "target", ".idea", ".vscode"}
        items: List[Dict[str, Any]] = []
        skipped = 0
        max_files = 2000
        max_file_bytes = 2_500_000

        for cur, dnames, fnames in os.walk(root_dir, followlinks=False):
            dnames[:] = sorted(d for d in dnames if d not in skip_dirs and not d.startswith(".tmp"))
            for fn in sorted(fnames):
                if fn.startswith(".tmp") or fn == ".DS_Store":
                    continue
                if len(items) >= max_files:
                    skipped += 1
                    continue
                fp = Path(cur) / fn
                try:
                    st_stat = fp.stat()
                    if st_stat.st_size == 0 or st_stat.st_size > max_file_bytes:
                        skipped += 1
                        continue
                    raw_bytes = fp.read_bytes()
                    rel = fp.relative_to(root_dir).as_posix()
                    ext = file_extract.extract_attachment(rel, raw_bytes)
                    if ext.get("kind") == "text" and str(ext.get("text") or "").strip():
                        chs = _split_rag_chunks(str(ext["text"]))
                        if chs:
                            items.append({"path": rel[:1000], "chunks": chs})
                        else:
                            skipped += 1
                    else:
                        skipped += 1
                except Exception:
                    skipped += 1

        if not items:
            handler._send_json(400, {"error": f"В папке «{root_dir.name}» не найдено текстовых документов для RAG"})  # type: ignore[attr-defined]
            return

        crm_url, crm_token = self._crm_auth()
        folder_id = _safe_int(body.get("folderId"), 0)
        folder_name = str(body.get("folderName") or root_dir.name or "Папка ПК").strip()[:120]
        if skipped > 0 and not body.get("folderName"):
            folder_name = f"{folder_name} (+{skipped} проп.)"[:120]

        use_local_rag = False
        folder_obj: Optional[Dict[str, Any]] = None

        if folder_id <= 0:
            try:
                with crm_client.open_crm_stream(
                    "POST",
                    crm_url,
                    "/api/ai/rag",
                    bearer_token=crm_token,
                    body=json.dumps({"name": folder_name}, ensure_ascii=False).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    timeout=20.0,
                ) as resp:
                    cr = json.loads(resp.read().decode("utf-8", "replace") or "{}")
                    folder_obj = cr.get("folder") if isinstance(cr, dict) else None
                    folder_id = _safe_int((folder_obj or {}).get("id"), 0)
            except urllib.error.HTTPError as exc:
                if exc.code == 404:
                    use_local_rag = True
                else:
                    raw_err = exc.read()
                    handler._send_bytes(int(exc.code), "application/json; charset=utf-8", raw_err)  # type: ignore[attr-defined]
                    return
            except Exception:
                use_local_rag = True

        if folder_id <= 0:
            use_local_rag = True
            folder_obj = self._local_rag_create_folder(folder_name)
            folder_id = int(folder_obj["id"])

        total_added = 0
        batch: List[Dict[str, Any]] = []
        batch_chars = 0

        def flush_batch() -> None:
            nonlocal batch, batch_chars, total_added, folder_obj, use_local_rag
            if not batch:
                return
            if use_local_rag:
                added_cnt, updated_f = self._local_rag_add_chunks(folder_id, batch)
                total_added += added_cnt
                if updated_f:
                    folder_obj = updated_f
            else:
                try:
                    with crm_client.open_crm_stream(
                        "POST",
                        crm_url,
                        "/api/ai/rag/chunks",
                        bearer_token=crm_token,
                        body=json.dumps({"folderId": folder_id, "items": batch}, ensure_ascii=False).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        timeout=60.0,
                    ) as resp:
                        res_j = json.loads(resp.read().decode("utf-8", "replace") or "{}")
                        total_added += _safe_int(res_j.get("added"), 0)
                        if isinstance(res_j.get("folder"), dict):
                            folder_obj = res_j["folder"]
                except urllib.error.HTTPError as exc:
                    if exc.code == 404:
                        use_local_rag = True
                        if folder_obj is None:
                            folder_obj = self._local_rag_create_folder(folder_name)
                        added_cnt, updated_f = self._local_rag_add_chunks(int(folder_obj["id"]), batch)
                        total_added += added_cnt
                        if updated_f:
                            folder_obj = updated_f
                    else:
                        raise RuntimeError(exc.read().decode("utf-8", "replace") or f"HTTP {exc.code}")
            batch = []
            batch_chars = 0

        try:
            for it in items:
                ch_chars = sum(len(c) for c in it["chunks"])
                if batch and (len(batch) >= 80 or batch_chars + ch_chars > 2_000_000):
                    flush_batch()
                batch.append(it)
                batch_chars += ch_chars
            flush_batch()
        except Exception as exc:
            handler._send_json(502, {"error": f"Ошибка загрузки фрагментов RAG: {exc}"})  # type: ignore[attr-defined]
            return

        handler._send_json(  # type: ignore[attr-defined]
            200,
            {
                "ok": True,
                "localFallback": use_local_rag,
                "folder": folder_obj or {"id": folder_id, "name": folder_name},
                "filesIndexed": len(items),
                "addedChunks": total_added,
                "skipped": skipped,
                "path": str(root_dir),
            },
        )

    # ------------------------------------------------------------------
    # Локальный fallback GitHub-подключения (при 404 на старой CRM)
    # ------------------------------------------------------------------
    def _load_local_github_store(self) -> Optional[Dict[str, Any]]:
        p = self._local_store_path("github_local.json")
        if not p.is_file():
            return None
        try:
            raw = json.loads(p.read_text(encoding="utf-8") or "{}")
            if not isinstance(raw, dict) or not raw.get("login"):
                return None
            tok = settings_mod._unprotect_secret(str(raw.get("tokenEnc") or raw.get("token") or ""))
            if not tok:
                return None
            return {**raw, "token": tok}
        except Exception:
            return None

    def _save_local_github_store(self, data: Optional[Mapping[str, Any]]) -> None:
        p = self._local_store_path("github_local.json")
        if data is None:
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
            return
        tok = str(data.get("token") or "")
        stored = {k: v for k, v in data.items() if k != "token"}
        stored["tokenEnc"] = settings_mod._protect_secret(tok)
        stored["tokenHint"] = settings_mod.mask_secret(tok)
        try:
            p.write_text(json.dumps(stored, ensure_ascii=False, indent=2), encoding="utf-8")
            if os.name != "nt":
                os.chmod(p, 0o600)
        except OSError:
            pass

    @staticmethod
    def _github_public_view(conn: Optional[Mapping[str, Any]]) -> Optional[Dict[str, Any]]:
        if not conn:
            return None
        return {
            "id": int(conn.get("id") or 1),
            "userId": int(conn.get("userId") or 0),
            "githubUserId": int(conn.get("githubUserId") or 0),
            "login": str(conn.get("login") or ""),
            "name": str(conn.get("name") or conn.get("login") or ""),
            "email": str(conn.get("email") or ""),
            "avatarUrl": str(conn.get("avatarUrl") or ""),
            "tokenHint": str(conn.get("tokenHint") or settings_mod.mask_secret(str(conn.get("token") or ""))),
            "scopes": str(conn.get("scopes") or ""),
            "selectedOwner": str(conn.get("selectedOwner") or ""),
            "selectedRepo": str(conn.get("selectedRepo") or ""),
            "selectedBranch": str(conn.get("selectedBranch") or "main"),
            "enabled": bool(conn.get("enabled", True)),
            "localFallback": True,
        }

    @staticmethod
    def _gh_api_get(path: str, token: str, timeout: float = 15.0) -> Tuple[Any, Dict[str, str]]:
        req = urllib.request.Request(
            f"https://api.github.com{path}",
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "User-Agent": "Nova-CRM-Harness",
                "X-GitHub-Api-Version": "2022-11-28",
            },
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            return json.loads(raw or "null"), hdrs

    def _handle_local_github_api(self, handler: BaseHTTPRequestHandler, method: str, path: str, query: str, raw_body: bytes) -> None:
        body: Dict[str, Any] = {}
        if raw_body:
            try:
                parsed = json.loads(raw_body.decode("utf-8") or "{}")
                if isinstance(parsed, dict):
                    body = parsed
            except json.JSONDecodeError:
                pass

        if path == "/api/github/connection":
            if method == "GET":
                conn = self._load_local_github_store()
                pub = self._github_public_view(conn)
                handler._send_json(200, {"connected": bool(pub), "account": pub, "oauthAvailable": False, "localFallback": True})  # type: ignore[attr-defined]
                return
            if method == "POST":
                token = str(body.get("token") or "").strip()
                if not token:
                    handler._send_json(400, {"error": "Укажите персональный токен GitHub (Personal Access Token)"})  # type: ignore[attr-defined]
                    return
                try:
                    prof, hdrs = self._gh_api_get("/user", token)
                    repos_raw, _ = self._gh_api_get("/user/repos?per_page=80&sort=updated", token)
                except urllib.error.HTTPError as exc:
                    msg = f"GitHub ответил HTTP {exc.code}"
                    try:
                        err_j = json.loads(exc.read().decode("utf-8", "replace") or "{}")
                        if err_j.get("message"):
                            msg = str(err_j["message"])
                    except Exception:
                        pass
                    handler._send_json(int(exc.code) if exc.code in (400, 401, 403, 404) else 502, {"error": msg})  # type: ignore[attr-defined]
                    return
                except Exception as exc:
                    handler._send_json(502, {"error": f"Не удалось подключиться к GitHub: {exc}"})  # type: ignore[attr-defined]
                    return

                repos = [
                    {
                        "id": int(r.get("id") or 0),
                        "owner": str((r.get("owner") or {}).get("login") or ""),
                        "name": str(r.get("name") or ""),
                        "fullName": str(r.get("full_name") or ""),
                        "private": bool(r.get("private")),
                        "defaultBranch": str(r.get("default_branch") or "main"),
                        "description": str(r.get("description") or ""),
                        "language": str(r.get("language") or ""),
                        "htmlUrl": str(r.get("html_url") or ""),
                        "updatedAt": str(r.get("updated_at") or ""),
                    }
                    for r in (repos_raw if isinstance(repos_raw, list) else [])
                    if isinstance(r, Mapping)
                ]
                conn = {
                    "id": 1,
                    "userId": (crm_client.profile_user(self.settings.crm_profile) or {}).get("id") or 0,
                    "githubUserId": int((prof or {}).get("id") or 0),
                    "login": str((prof or {}).get("login") or ""),
                    "name": str((prof or {}).get("name") or (prof or {}).get("login") or ""),
                    "email": str((prof or {}).get("email") or ""),
                    "avatarUrl": str((prof or {}).get("avatar_url") or ""),
                    "token": token,
                    "scopes": hdrs.get("x-oauth-scopes", ""),
                    "selectedOwner": str(body.get("selectedOwner") or ""),
                    "selectedRepo": str(body.get("selectedRepo") or ""),
                    "selectedBranch": str(body.get("selectedBranch") or "main"),
                    "enabled": True,
                }
                self._save_local_github_store(conn)
                handler._send_json(200, {"connected": True, "account": self._github_public_view(conn), "repos": repos, "oauthAvailable": False, "localFallback": True})  # type: ignore[attr-defined]
                return
            if method == "PATCH":
                conn = self._load_local_github_store()
                if not conn:
                    handler._send_json(404, {"error": "GitHub-аккаунт не привязан"})  # type: ignore[attr-defined]
                    return
                for fld in ("selectedOwner", "selectedRepo", "selectedBranch"):
                    if fld in body and body[fld] is not None:
                        conn[fld] = str(body[fld]).strip()
                if "enabled" in body:
                    conn["enabled"] = bool(body["enabled"])
                self._save_local_github_store(conn)
                handler._send_json(200, {"connected": True, "account": self._github_public_view(conn), "oauthAvailable": False, "localFallback": True})  # type: ignore[attr-defined]
                return
            if method == "DELETE":
                self._save_local_github_store(None)
                handler._send_json(200, {"connected": False, "account": None, "oauthAvailable": False, "localFallback": True})  # type: ignore[attr-defined]
                return

        conn = self._load_local_github_store()
        if not conn:
            handler._send_json(404, {"error": "GitHub-аккаунт не привязан"})  # type: ignore[attr-defined]
            return

        if path == "/api/github/repos" and method == "GET":
            try:
                repos_raw, _ = self._gh_api_get("/user/repos?per_page=100&sort=updated", conn["token"])
                qs = urllib.parse.parse_qs(query)
                q_str = (qs.get("q") or [""])[0].strip().lower()
                repos = [
                    {
                        "id": int(r.get("id") or 0),
                        "owner": str((r.get("owner") or {}).get("login") or ""),
                        "name": str(r.get("name") or ""),
                        "fullName": str(r.get("full_name") or ""),
                        "private": bool(r.get("private")),
                        "defaultBranch": str(r.get("default_branch") or "main"),
                        "description": str(r.get("description") or ""),
                        "language": str(r.get("language") or ""),
                        "htmlUrl": str(r.get("html_url") or ""),
                        "updatedAt": str(r.get("updated_at") or ""),
                    }
                    for r in (repos_raw if isinstance(repos_raw, list) else [])
                    if isinstance(r, Mapping) and (not q_str or q_str in str(r.get("full_name") or "").lower())
                ]
                handler._send_json(200, {"repos": repos, "localFallback": True})  # type: ignore[attr-defined]
            except Exception as exc:
                handler._send_json(502, {"error": f"Не удалось загрузить репозитории GitHub: {exc}"})  # type: ignore[attr-defined]
            return

        m_br = re.fullmatch(r"/api/github/repos/([^/]+)/([^/]+)/branches", path)
        if m_br and method == "GET":
            owner = urllib.parse.unquote(m_br.group(1))
            repo = urllib.parse.unquote(m_br.group(2))
            try:
                br_raw, _ = self._gh_api_get(f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}/branches?per_page=100", conn["token"])
                branches = [
                    {
                        "name": str(b.get("name") or ""),
                        "protected": bool(b.get("protected")),
                        "sha": str((b.get("commit") or {}).get("sha") or ""),
                    }
                    for b in (br_raw if isinstance(br_raw, list) else [])
                    if isinstance(b, Mapping) and b.get("name")
                ]
                handler._send_json(200, {"branches": branches, "localFallback": True})  # type: ignore[attr-defined]
            except Exception as exc:
                handler._send_json(502, {"error": f"Не удалось загрузить ветки: {exc}"})  # type: ignore[attr-defined]
            return

        if path == "/api/github/sync" and method == "POST":
            owner = str(body.get("owner") or conn.get("selectedOwner") or "").strip()
            repo = str(body.get("repo") or conn.get("selectedRepo") or "").strip()
            branch = str(body.get("branch") or conn.get("selectedBranch") or "main").strip()
            if not owner or not repo:
                handler._send_json(400, {"error": "Выберите репозиторий GitHub"})  # type: ignore[attr-defined]
                return
            sandbox_synced = False
            sandbox_path = ""
            file_count = 0
            try:
                tree_raw, _ = self._gh_api_get(f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}/git/trees/{urllib.parse.quote(branch)}?recursive=1", conn["token"])
                if isinstance(tree_raw, Mapping) and isinstance(tree_raw.get("tree"), list):
                    file_count = sum(1 for item in tree_raw["tree"] if isinstance(item, Mapping) and item.get("type") == "blob")
            except Exception:
                pass
            if self.agent_health().get("available"):
                hdrs = {"Authorization": f"Bearer {self._agent_http_token}"} if self._agent_http_token else {}
                st, data = _http_json_local(
                    "POST",
                    f"http://127.0.0.1:{self._agent_port}/github/sync",
                    headers=hdrs,
                    body={
                        "userId": conn.get("userId") or 0,
                        "login": conn.get("login") or "",
                        "name": conn.get("name") or "",
                        "email": conn.get("email") or "",
                        "token": conn.get("token") or "",
                        "owner": owner,
                        "repo": repo,
                        "branch": branch,
                    },
                    timeout=30.0,
                )
                if st == 200 and isinstance(data, dict):
                    sandbox_synced = bool(data.get("ok"))
                    sandbox_path = str(data.get("workspaceDir") or "")
            handler._send_json(  # type: ignore[attr-defined]
                200,
                {
                    "ok": True,
                    "owner": owner,
                    "repo": repo,
                    "branch": branch,
                    "fileCount": file_count,
                    "sandboxSynced": sandbox_synced,
                    "sandboxPath": sandbox_path,
                    "localFallback": True,
                },
            )
            return

        handler._send_json(404, {"error": "Not found"})  # type: ignore[attr-defined]

    # ------------------------------------------------------------------
    # Локальные названия чатов модели (overlay при отсутствии PATCH в CRM)
    # ------------------------------------------------------------------
    def _chat_title_key(self, chat_id: int) -> str:
        crm_url, _ = self._crm_auth()
        user_id = (crm_client.profile_user(self.settings.crm_profile) or {}).get("id") or 0
        return f"{crm_url}|{user_id}|{int(chat_id)}"

    def _load_chat_titles_map(self) -> Dict[str, str]:
        p = self._local_store_path("chat_titles_local.json")
        if not p.is_file():
            return {}
        try:
            loaded = json.loads(p.read_text(encoding="utf-8") or "{}")
            return {str(k): str(v) for k, v in loaded.items() if isinstance(k, str) and isinstance(v, str)} if isinstance(loaded, dict) else {}
        except Exception:
            return {}

    def _save_chat_titles_map(self, titles: Mapping[str, str]) -> None:
        p = self._local_store_path("chat_titles_local.json")
        try:
            p.write_text(json.dumps(dict(titles), ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError:
            pass

    def _apply_chat_titles_overlay(self, payload: Any) -> Any:
        if not isinstance(payload, dict):
            return payload
        titles = self._load_chat_titles_map()
        if not titles:
            return payload
        if isinstance(payload.get("chats"), list):
            for c in payload["chats"]:
                if isinstance(c, dict) and c.get("id"):
                    ov = titles.get(self._chat_title_key(_safe_int(c.get("id"))))
                    if ov:
                        c["title"] = ov
        if isinstance(payload.get("chat"), dict) and payload["chat"].get("id"):
            ov = titles.get(self._chat_title_key(_safe_int(payload["chat"].get("id"))))
            if ov:
                payload["chat"]["title"] = ov
        return payload

    def _api_ai_chat_patch(self, handler: BaseHTTPRequestHandler, chat_id: int, full_rel: str) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        title = str((body if isinstance(body, dict) else {}).get("title") or "").strip()[:120]
        if not title:
            handler._send_json(400, {"error": "Укажите новое название чата"})  # type: ignore[attr-defined]
            return

        crm_url, crm_token = self._crm_auth()
        try:
            with crm_client.open_crm_stream(
                "PATCH",
                crm_url,
                full_rel,
                bearer_token=crm_token,
                body=raw,
                headers={"Content-Type": "application/json"},
                timeout=20.0,
            ) as resp:
                data = resp.read()
                # Если сервер CRM уже поддержал PATCH — синхронизируем и локально
                titles = self._load_chat_titles_map()
                titles.pop(self._chat_title_key(chat_id), None)
                self._save_chat_titles_map(titles)
                handler._send_bytes(int(getattr(resp, "status", 200) or 200), "application/json; charset=utf-8", data)  # type: ignore[attr-defined]
                return
        except urllib.error.HTTPError as exc:
            if exc.code not in (404, 405, 501):
                err_bytes = exc.read()
                ct_err = (exc.headers.get("Content-Type") if exc.headers else "") or ""
                if "application/json" in ct_err.lower() and err_bytes.lstrip().startswith(b"{"):
                    handler._send_bytes(int(exc.code), "application/json; charset=utf-8", err_bytes)  # type: ignore[attr-defined]
                else:
                    handler._send_json(int(exc.code), {"error": f"Сервер CRM ответил HTTP {int(exc.code)}"})  # type: ignore[attr-defined]
                return
        except Exception:
            pass

        titles = self._load_chat_titles_map()
        titles[self._chat_title_key(chat_id)] = title
        self._save_chat_titles_map(titles)
        handler._send_json(200, {"ok": True, "localTitle": True, "chat": {"id": chat_id, "title": title}})  # type: ignore[attr-defined]

    # ------------------------------------------------------------------
    # Прокси к БД CRM
    # ------------------------------------------------------------------
    def _proxy_crm_request(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        crm_url, crm_token = self._crm_auth()
        method = handler.command.upper()
        raw_body = b""
        try:
            raw_body = handler._read_body()  # type: ignore[attr-defined]
        except ValueError as exc:
            handler._send_json(413, {"error": str(exc)})  # type: ignore[attr-defined]
            return

        in_headers: Dict[str, str] = {}
        for k in ("Content-Type", "Accept"):
            v = handler.headers.get(k)
            if v:
                in_headers[k] = v

        if method in ("POST", "PUT", "PATCH"):
            send_body: Optional[bytes] = raw_body
            if not send_body and "Content-Type" not in in_headers:
                in_headers["Content-Type"] = "application/json"
        else:
            send_body = raw_body if raw_body else None
            if send_body is None:
                in_headers.pop("Content-Type", None)

        parsed_rel = urllib.parse.urlparse(full_rel)
        req_path = parsed_rel.path or "/"

        try:
            with crm_client.open_crm_stream(
                method,
                crm_url,
                full_rel,
                bearer_token=crm_token,
                body=send_body,
                headers=in_headers,
                timeout=90.0,
            ) as resp:
                ct = resp.headers.get("Content-Type") or "application/json; charset=utf-8"
                data = resp.read()
                if "application/json" in ct.lower() and (req_path == "/api/ai/chats" or req_path.startswith("/api/ai/chats/")):
                    if method == "GET":
                        try:
                            parsed_json = json.loads(data.decode("utf-8", "replace") or "{}")
                            patched = self._apply_chat_titles_overlay(parsed_json)
                            data = json.dumps(patched, ensure_ascii=False).encode("utf-8")
                        except Exception:
                            pass
                    elif method == "DELETE":
                        qs_del = urllib.parse.parse_qs(parsed_rel.query)
                        del_id = _safe_int((qs_del.get("id") or [""])[0])
                        if del_id <= 0:
                            m_del = re.fullmatch(r"/api/ai/chats/(\d+)", req_path)
                            if m_del:
                                del_id = _safe_int(m_del.group(1))
                        if del_id > 0:
                            titles = self._load_chat_titles_map()
                            if titles.pop(self._chat_title_key(del_id), None) is not None:
                                self._save_chat_titles_map(titles)
                extra: Dict[str, str] = {}
                disp = resp.headers.get("Content-Disposition")
                if disp:
                    extra["Content-Disposition"] = disp
                handler._send_bytes(int(getattr(resp, "status", 200) or 200), ct, data, extra)  # type: ignore[attr-defined]
        except urllib.error.HTTPError as exc:
            try:
                raw_err = exc.read()
            except Exception:
                raw_err = b""
            if self._is_missing_crm_route_404(exc, raw_err):
                if req_path == "/api/agent/subagents" or req_path.startswith("/api/agent/subagents/"):
                    self._handle_local_subagents_api(handler, method, req_path, parsed_rel.query, raw_body)
                    return
                if req_path == "/api/agent/conversations" or req_path.startswith("/api/agent/conversations/"):
                    self._handle_local_conversations_api(handler, method, req_path, parsed_rel.query, raw_body)
                    return
                if req_path == "/api/agent/transcripts" or req_path.startswith("/api/agent/transcripts/"):
                    self._handle_local_transcripts_api(handler, method, req_path, parsed_rel.query, raw_body)
                    return
                if req_path == "/api/ai/rag" or req_path.startswith("/api/ai/rag/"):
                    self._handle_local_rag_api(handler, method, req_path, parsed_rel.query, raw_body)
                    return
                if req_path.startswith("/api/github/"):
                    self._handle_local_github_api(handler, method, req_path, parsed_rel.query, raw_body)
                    return
                handler._send_json(  # type: ignore[attr-defined]
                    404,
                    {
                        "error": f"Маршрут {req_path} не найден на сервере CRM ({crm_url}) — возможно, сервер не обновлён или не пересобран",
                        "missingRoute": True,
                    },
                )
                return
            ct = (exc.headers.get("Content-Type") if exc.headers else "") or "application/json; charset=utf-8"
            code = int(exc.code)
            if "text/html" in ct.lower() or (code >= 500 and not raw_err.lstrip().startswith(b"{")):
                self._log_server_error(f"CRM {method} {full_rel} -> HTTP {code}")
                handler._send_json(code, {"error": f"Сервер CRM ответил HTTP {code} на {req_path}"})  # type: ignore[attr-defined]
                return
            handler._send_bytes(code, ct, raw_err)  # type: ignore[attr-defined]
        except crm_client.CrmClientError as exc:
            handler._send_json(502, {"error": str(exc)})  # type: ignore[attr-defined]
        except Exception as exc:
            self._log_server_error(f"Proxy CRM {method} {full_rel}: {exc}")
            handler._send_json(502, {"error": f"Ошибка связи с CRM: {exc}"})  # type: ignore[attr-defined]

    def _proxy_crm_sse(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        crm_url, crm_token = self._crm_auth()
        try:
            resp = crm_client.open_crm_stream(
                "GET",
                crm_url,
                full_rel,
                bearer_token=crm_token,
                headers={"Accept": "text/event-stream"},
                timeout=3600.0,
            )
        except urllib.error.HTTPError as exc:
            handler._send_json(int(exc.code), {"error": f"SSE ошибка {exc.code}"})  # type: ignore[attr-defined]
            return
        except Exception as exc:
            handler._send_json(502, {"error": str(exc)})  # type: ignore[attr-defined]
            return

        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
        handler.send_header("Cache-Control", "no-store, no-transform")
        handler.send_header("Connection", "close")
        handler.end_headers()
        try:
            with resp:
                while True:
                    line = resp.readline()
                    if not line:
                        break
                    handler.wfile.write(line)
                    handler.wfile.flush()
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass

    # ------------------------------------------------------------------
    # Модели и Чат с моделью (поддержка локальных LLM на ПК)
    # ------------------------------------------------------------------
    def _api_ai_models(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            body = {}
        base_url = _normalize_ai_base(str(body.get("baseUrl") or ""))
        api_key = str(body.get("apiKey") or "")
        model = str(body.get("model") or "")
        if self._should_use_local_model(base_url):
            st, data = _inspect_local_models(base_url, api_key, model)
            handler._send_json(st, data)  # type: ignore[attr-defined]
            return
        # Проксируем на сайт CRM
        crm_url, crm_token = self._crm_auth()
        try:
            with crm_client.open_crm_stream(
                "POST", crm_url, full_rel, bearer_token=crm_token, body=raw,
                headers={"Content-Type": "application/json"}, timeout=20.0,
            ) as resp:
                handler._send_bytes(int(getattr(resp, "status", 200) or 200), "application/json; charset=utf-8", resp.read())  # type: ignore[attr-defined]
        except urllib.error.HTTPError as exc:
            handler._send_bytes(int(exc.code), "application/json; charset=utf-8", exc.read())  # type: ignore[attr-defined]
        except Exception as exc:
            handler._send_json(502, {"error": str(exc)})  # type: ignore[attr-defined]

    def _api_ai_chat(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return

        req_settings = body.get("settings") if isinstance(body.get("settings"), Mapping) else {}
        # Настройки могут быть сохранены локально в harness, даже если клиент прислал
        # пустые поля (например, после сброса формы или из старой версии UI).
        base_url, api_key, model = self._effective_ai_settings(req_settings)
        if not self._should_use_local_model(base_url):
            # Облачная модель или локальная CRM — стримим прямо через сайт CRM
            crm_url, crm_token = self._crm_auth()
            try:
                resp = crm_client.open_crm_stream(
                    "POST", crm_url, full_rel, bearer_token=crm_token, body=raw,
                    headers={"Content-Type": "application/json", "Accept": "text/event-stream"}, timeout=300.0,
                )
            except urllib.error.HTTPError as exc:
                handler._send_bytes(int(exc.code), "application/json; charset=utf-8", exc.read())  # type: ignore[attr-defined]
                return
            except Exception as exc:
                handler._send_json(502, {"error": str(exc)})  # type: ignore[attr-defined]
                return

            ct = resp.headers.get("Content-Type") or "text/event-stream; charset=utf-8"
            if "text/event-stream" not in ct:
                with resp:
                    handler._send_bytes(int(getattr(resp, "status", 200) or 200), ct, resp.read())  # type: ignore[attr-defined]
                return

            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
            handler.send_header("Cache-Control", "no-store, no-transform")
            handler.send_header("Connection", "close")
            handler.end_headers()
            try:
                with resp:
                    while True:
                        chunk = resp.read1(8192) if hasattr(resp, "read1") else resp.read(4096)
                        if not chunk:
                            break
                        handler.wfile.write(chunk)
                        handler.wfile.flush()
            except (OSError, BrokenPipeError, ConnectionResetError):
                pass
            return

        # Локальная модель на ПК при удалённом сервере CRM:
        # 1) проверяем лимиты и собираем RAG через /api/launcher/chat (prepare)
        crm_url, crm_token = self._crm_auth()
        messages = [m for m in (body.get("messages") or []) if isinstance(m, Mapping)]
        history_tokens = sum(_estimate_tokens(m.get("content")) for m in messages if m.get("role") != "system")
        prep_payload = {
            "action": "prepare",
            "chatId": body.get("chatId") or 0,
            "ragFolderId": body.get("ragFolderId") or 0,
            "ragQuery": body.get("ragQuery") or "",
            "params": body.get("params") or {},
            "historyTokens": history_tokens,
        }
        try:
            with crm_client.open_crm_stream(
                "POST", crm_url, "/api/launcher/chat", bearer_token=crm_token,
                body=json.dumps(prep_payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"}, timeout=30.0,
            ) as resp:
                prep = json.loads(resp.read().decode("utf-8", "replace") or "{}")
        except urllib.error.HTTPError as exc:
            if exc.code in (404, 405):
                # Совместимость со старым сервером CRM (без /api/launcher/chat)
                p_obj = body.get("params") if isinstance(body.get("params"), dict) else {}
                rag_fid = _safe_int(body.get("ragFolderId"), 0)
                rag_q = str(body.get("ragQuery") or "")
                loc_rag_txt = ""
                loc_rag_hits = 0
                if rag_fid > 0:
                    loc_rag_txt, loc_meta = self._local_rag_context_text(
                        rag_fid,
                        rag_q,
                        full=bool(p_obj.get("ragFull")),
                        limit=max(1, _safe_int(p_obj.get("ragChunks"), 8)),
                    )
                    loc_rag_hits = _safe_int(loc_meta.get("hits"), 0)
                prep = {
                    "chat": {"id": int(body.get("chatId") or 0)},
                    "params": p_obj,
                    "ragContext": loc_rag_txt,
                    "ragHits": loc_rag_hits,
                    "ragFull": p_obj.get("ragFull"),
                }
            else:
                handler._send_bytes(int(exc.code), "application/json; charset=utf-8", exc.read())  # type: ignore[attr-defined]
                return
        except Exception as exc:
            handler._send_json(502, {"error": f"Ошибка подготовки чата в CRM: {exc}"})  # type: ignore[attr-defined]
            return

        chat_info = prep.get("chat") or {}
        chat_id = int(chat_info.get("id") or 0)
        eff_params = prep.get("params") if isinstance(prep.get("params"), dict) else {}
        rag_context = str(body.get("ragContext") or prep.get("ragContext") or "").strip()
        rag_hits = int(prep.get("ragHits") or 0)
        rag_full = prep.get("ragFull")

        if not model:
            handler._send_json(400, {"error": "Укажите модель"})  # type: ignore[attr-defined]
            return

        preamble: List[Dict[str, Any]] = []
        sys_txt = str(eff_params.get("system") or "").strip()
        if sys_txt:
            preamble.append({"role": "system", "content": sys_txt})
        if rag_context:
            preamble.append({
                "role": "system",
                "content": f"Контекст из папки, выбранной пользователем (RAG). Опирайся на него, но не выдумывай то, чего в нём нет:\n\n{rag_context}",
            })
        out_messages = preamble + [dict(m) for m in messages if m.get("role") != "system"]
        user_msg_text = ""
        for m in reversed(messages):
            if m.get("role") == "user":
                c = m.get("content")
                if isinstance(c, str):
                    user_msg_text = c
                elif isinstance(c, list):
                    user_msg_text = "\n".join(str(p.get("text") or "") for p in c if isinstance(p, Mapping) and p.get("type") == "text")
                break

        up_body: Dict[str, Any] = {"model": model, "messages": out_messages, "stream": True}
        if eff_params.get("temperature") is not None:
            up_body["temperature"] = eff_params["temperature"]
        if eff_params.get("topP") is not None:
            up_body["top_p"] = eff_params["topP"]
        if eff_params.get("maxTokens") is not None:
            up_body["max_tokens"] = eff_params["maxTokens"]
        if eff_params.get("seed") is not None:
            up_body["seed"] = eff_params["seed"]
        if eff_params.get("streamUsage", True):
            up_body["stream_options"] = {"include_usage": True}
        reasoning_mode = str(eff_params.get("reasoning") or "default")
        if reasoning_mode != "default":
            if reasoning_mode == "off":
                up_body["reasoning_effort"] = "none"
            elif reasoning_mode == "budget":
                if eff_params.get("thinkingBudget"):
                    up_body["thinking_budget"] = eff_params["thinkingBudget"]
                up_body["reasoning_effort"] = "high"
            else:
                up_body["reasoning_effort"] = reasoning_mode
            if eff_params.get("sendThinkingFlag"):
                up_body["chat_template_kwargs"] = {"enable_thinking": reasoning_mode != "off"}

        req = urllib.request.Request(
            f"{base_url}/chat/completions",
            data=json.dumps(up_body, ensure_ascii=False).encode("utf-8"),
            method="POST",
        )
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "text/event-stream")
        if api_key:
            req.add_header("Authorization", f"Bearer {api_key}")

        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            up_resp = opener.open(req, timeout=300.0)
        except urllib.error.HTTPError as exc:
            err_raw = exc.read().decode("utf-8", "replace")
            handler._send_json(502, {"error": f"Ошибка локальной модели ({exc.code}): {err_raw[:400]}"})  # type: ignore[attr-defined]
            return
        except Exception as exc:
            handler._send_json(502, {"error": f"Нет связи с локальной моделью {base_url}: {exc}"})  # type: ignore[attr-defined]
            return

        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
        handler.send_header("Cache-Control", "no-store, no-transform")
        handler.send_header("Connection", "close")
        handler.end_headers()

        def push_sse(obj: Any) -> None:
            line = f"data: {json.dumps(obj, ensure_ascii=False)}\n\n".encode("utf-8")
            handler.wfile.write(line)
            handler.wfile.flush()

        answer = ""
        thinking = ""
        usage_rep: Optional[Dict[str, int]] = None
        ct = (up_resp.headers.get("Content-Type") or "").lower()
        try:
            with up_resp:
                if "text/event-stream" not in ct:
                    parsed = json.loads(up_resp.read().decode("utf-8", "replace") or "{}")
                    choices = parsed.get("choices") or []
                    msg = choices[0].get("message") if choices and isinstance(choices[0], Mapping) else {}
                    answer = str((msg or {}).get("content") or "")
                    thinking = str((msg or {}).get("reasoning_content") or (msg or {}).get("reasoning") or "")
                    u = parsed.get("usage") if isinstance(parsed.get("usage"), Mapping) else None
                    if u:
                        usage_rep = {
                            "prompt": _safe_int(u.get("prompt_tokens")),
                            "completion": _safe_int(u.get("completion_tokens")),
                            "total": _safe_int(u.get("total_tokens")),
                        }
                    if thinking:
                        push_sse({"reasoning": thinking})
                    if answer:
                        push_sse({"delta": answer})
                else:
                    for raw_line in up_resp:
                        line = raw_line.decode("utf-8", "replace").strip()
                        if not line or line.startswith(":") or not line.startswith("data:"):
                            continue
                        payload_str = line[5:].strip()
                        if payload_str == "[DONE]":
                            continue
                        try:
                            chunk = json.loads(payload_str)
                        except json.JSONDecodeError:
                            continue
                        choices = chunk.get("choices") or []
                        if choices and isinstance(choices[0], Mapping):
                            delta = choices[0].get("delta") or choices[0].get("message") or {}
                            if isinstance(delta, Mapping):
                                rc = delta.get("reasoning_content") or delta.get("reasoning")
                                if rc:
                                    thinking += str(rc)
                                    push_sse({"reasoning": str(rc)})
                                content_piece = delta.get("content")
                                if content_piece:
                                    answer += str(content_piece)
                                    push_sse({"delta": str(content_piece)})
                        u = chunk.get("usage")
                        if isinstance(u, Mapping) and (u.get("prompt_tokens") or u.get("completion_tokens")):
                            usage_rep = {
                                "prompt": _safe_int(u.get("prompt_tokens")),
                                "completion": _safe_int(u.get("completion_tokens")),
                                "total": _safe_int(u.get("total_tokens")),
                            }
                            push_sse({"usage": usage_rep})

            rec_body = {
                "action": "record",
                "chatId": chat_id,
                "userMessage": user_msg_text,
                "answer": answer,
                "thinking": thinking,
                "attachments": body.get("attachments") or [],
                "promptTokens": usage_rep["prompt"] if usage_rep else _estimate_tokens(out_messages),
                "completionTokens": usage_rep["completion"] if usage_rep else _estimate_tokens(answer),
                "totalTokens": usage_rep["total"] if usage_rep else 0,
                "usageReported": bool(usage_rep),
            }
            summary: Dict[str, Any] = {}
            try:
                with crm_client.open_crm_stream(
                    "POST", crm_url, "/api/launcher/chat", bearer_token=crm_token,
                    body=json.dumps(rec_body, ensure_ascii=False).encode("utf-8"),
                    headers={"Content-Type": "application/json"}, timeout=20.0,
                ) as rec_resp:
                    summary = json.loads(rec_resp.read().decode("utf-8", "replace") or "{}")
            except Exception:
                pass
            chat_out = summary.get("chat") or chat_info
            if isinstance(chat_out, dict):
                chat_out = self._apply_chat_titles_overlay({"chat": dict(chat_out)}).get("chat") or chat_out
            push_sse({
                "done": True,
                "ragHits": rag_hits,
                "ragFull": rag_full,
                "reasoningDowngraded": bool(prep.get("reasoningDowngraded")),
                "usage": summary.get("usage") or usage_rep or {"prompt": 0, "completion": 0, "total": 0, "estimated": True},
                "chat": chat_out,
                "monthly": summary.get("monthly") or prep.get("monthly"),
            })
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass

    # ------------------------------------------------------------------
    # Мост Агента (/api/ai/agent, /approve, /sandbox*)
    # ------------------------------------------------------------------
    def _sync_agent_event(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        crm_url, crm_token = self._crm_auth()
        try:
            with crm_client.open_crm_stream(
                "POST",
                crm_url,
                "/api/launcher/agent/events",
                bearer_token=crm_token,
                body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                timeout=20.0,
            ) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace") or "{}")
                return data if isinstance(data, dict) else {}
        except urllib.error.HTTPError as exc:
            if exc.code in (404, 405) and payload.get("action") == "usage":
                try:
                    with crm_client.open_crm_stream(
                        "POST",
                        crm_url,
                        "/api/launcher/usage",
                        bearer_token=crm_token,
                        body=json.dumps(
                            {
                                "kind": payload.get("kind") or "agent",
                                "refId": payload.get("refId") or 0,
                                "model": payload.get("model") or "",
                                "promptTokens": payload.get("promptTokens") or 0,
                                "completionTokens": payload.get("completionTokens") or 0,
                                "totalTokens": payload.get("totalTokens") or 0,
                            },
                            ensure_ascii=False,
                        ).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        timeout=15.0,
                    ):
                        return {"ok": True}
                except Exception:
                    return {}
            return {}
        except Exception:
            return {}

    def _crm_get_json_quiet(self, rel_path: str, timeout: float = 10.0) -> Dict[str, Any]:
        crm_url, crm_token = self._crm_auth()
        try:
            with crm_client.open_crm_stream("GET", crm_url, rel_path, bearer_token=crm_token, timeout=timeout) as resp:
                parsed = json.loads(resp.read().decode("utf-8", "replace") or "{}")
                return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}

    def _fallback_prepare_agent(self, body: Mapping[str, Any]) -> Dict[str, Any]:
        """Совместимая сборка payload для agent.py, если сервер CRM ещё без /api/launcher/agent/prepare."""
        req_s = body.get("settings") if isinstance(body.get("settings"), Mapping) else {}
        req_p = body.get("params") if isinstance(body.get("params"), Mapping) else {}
        saved = self._crm_get_json_quiet("/api/ai/settings").get("settings") or {}
        base_url = _normalize_ai_base(
            str(req_s.get("baseUrl") or saved.get("baseUrl") or self.settings.resolved_base_url())
        )
        model = str(req_s.get("model") or saved.get("model") or self.settings.resolved_model()).strip()
        api_key = str(req_s.get("apiKey") or self.settings.api_key or "").strip()
        if not base_url or not model:
            raise ValueError("Не указан Base URL или модель Агента")

        agent_role = str(body.get("agentRole") or "agent")
        trust_level = str(body.get("trustLevel") or "verified")
        raw_steps = body.get("maxSteps")
        max_steps = 60 if raw_steps is None else max(0, _safe_int(raw_steps, 60))
        sandbox_project = str(body.get("sandboxProject") or "").strip()
        system_prompt = str(body.get("systemPrompt") or req_s.get("systemPrompt") or "").strip()
        messages = [dict(m) for m in (body.get("messages") or []) if isinstance(m, Mapping)]

        sub_data = self._crm_get_json_quiet("/api/agent/subagents")
        if not sub_data:
            sub_data = self._load_local_subagents_store()
        subagents_list = sub_data.get("subagents") if isinstance(sub_data.get("subagents"), list) else []
        overseer_raw = sub_data.get("overseer") if isinstance(sub_data.get("overseer"), Mapping) else {}
        routing_mode = str(sub_data.get("routingMode") or "linear")

        subagent_id = body.get("subagentId")
        subagent_spec = None
        if agent_role == "subagent" and subagent_id:
            for s in subagents_list:
                if isinstance(s, Mapping) and str(s.get("id")) == str(subagent_id):
                    subagent_spec = dict(s)
                    break

        temp_val = req_p.get("temperature") if "temperature" in req_p else req_s.get("temperature")
        reasoning_val = str(req_p.get("reasoning") or req_s.get("reasoning") or self.settings.reasoning or "default")
        params_out: Dict[str, Any] = {
            "temperature": temp_val,
            "topP": req_p.get("topP") if "topP" in req_p else req_s.get("topP"),
            "maxTokens": req_p.get("maxTokens") if "maxTokens" in req_p else req_s.get("maxTokens"),
            "reasoning": reasoning_val,
        }

        context_obj: Dict[str, Any] = {
            "today": time.strftime("%Y-%m-%d"),
        }
        rag_fid = _safe_int(body.get("ragFolderId"), 0)
        if rag_fid > 0:
            last_user = ""
            for m in reversed(messages):
                if m.get("role") == "user":
                    last_user = str(m.get("content") or "")
                    break
            rag_txt, rag_meta = self._local_rag_context_text(
                rag_fid,
                last_user,
                full=bool(body.get("ragFull")),
                limit=max(1, _safe_int(body.get("ragChunks"), 8)),
            )
            if rag_txt:
                context_obj["ragContext"] = rag_txt
                context_obj["ragMeta"] = rag_meta

        attachments_out: List[Dict[str, Any]] = []
        raw_atts = body.get("attachments")
        if isinstance(raw_atts, list):
            for item in raw_atts[:16]:
                if not isinstance(item, Mapping):
                    continue
                att_entry: Dict[str, Any] = {
                    "name": str(item.get("name") or "файл")[:200],
                    "text": str(item.get("text") or ""),
                    "note": str(item.get("note") or ""),
                }
                img_v = item.get("image")
                if isinstance(img_v, str) and img_v.startswith("data:image/"):
                    att_entry["image"] = img_v
                if item.get("sandboxPath"):
                    att_entry["sandboxPath"] = str(item.get("sandboxPath"))
                if item.get("fromHistory"):
                    att_entry["fromHistory"] = True
                attachments_out.append(att_entry)

        payload: Dict[str, Any] = {
            "messages": messages,
            "attachments": attachments_out,
            "params": params_out,
            "settings": {
                "baseUrl": base_url,
                "apiKey": api_key,
                "model": model,
            },
            "agentRole": agent_role,
            "trustLevel": trust_level,
            "maxSteps": max_steps,
            "unlimited": max_steps == 0,
            "sandboxProject": sandbox_project,
            "routingMode": routing_mode,
            "subagentRoutingMode": routing_mode,
            "subagents": subagents_list,
            "context": context_obj,
            "overseer": {
                "enabled": bool(overseer_raw.get("enabled", False)),
                "mode": str(overseer_raw.get("mode") or "strict"),
                "systemPrompt": str(overseer_raw.get("systemPrompt") or ""),
                "unlockApi": bool(overseer_raw.get("unlockApi", False)),
                "baseUrl": str(overseer_raw.get("baseUrl") or ""),
                "model": str(overseer_raw.get("model") or ""),
                "apiKey": str(overseer_raw.get("apiKey") or ""),
            },
        }
        if system_prompt:
            payload["systemPrompt"] = system_prompt
        if subagent_spec is not None:
            payload["subagent"] = subagent_spec

        if body.get("githubEnabled"):
            gh_local = self._load_local_github_store()
            if gh_local:
                payload["github"] = {
                    "userId": gh_local.get("userId") or 0,
                    "login": gh_local.get("login") or "",
                    "name": gh_local.get("name") or "",
                    "email": gh_local.get("email") or "",
                    "token": gh_local.get("token") or "",
                    "owner": str(body.get("githubOwner") or gh_local.get("selectedOwner") or ""),
                    "repo": str(body.get("githubRepo") or gh_local.get("selectedRepo") or ""),
                    "branch": str(body.get("githubBranch") or gh_local.get("selectedBranch") or "main"),
                }

        return {
            "ok": True,
            "payload": payload,
            "meta": {
                "model": model,
                "promptEst": _estimate_tokens(messages),
                "agentRole": agent_role,
                "sandboxProject": sandbox_project,
                "subagentId": subagent_id,
                "agentConversationId": body.get("agentConversationId"),
                "testerConversationId": body.get("testerConversationId"),
                "subagentConversationId": body.get("subagentConversationId"),
            },
        }

    def _api_agent_run(self, handler: BaseHTTPRequestHandler) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return

        body["allowClientLoopback"] = True
        crm_url, crm_token = self._crm_auth()
        try:
            with crm_client.open_crm_stream(
                "POST",
                crm_url,
                "/api/launcher/agent/prepare",
                bearer_token=crm_token,
                body=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                timeout=45.0,
            ) as prep_resp:
                prep = json.loads(prep_resp.read().decode("utf-8", "replace") or "{}")
        except urllib.error.HTTPError as exc:
            if exc.code in (404, 405):
                try:
                    prep = self._fallback_prepare_agent(body)
                except ValueError as verr:
                    handler._send_json(400, {"error": str(verr)})  # type: ignore[attr-defined]
                    return
                except Exception as ferr:
                    self._log_server_error(f"_fallback_prepare_agent: {ferr}")
                    handler._send_json(502, {"error": f"Не удалось подготовить локальный запуск Агента: {ferr}"})  # type: ignore[attr-defined]
                    return
            else:
                try:
                    err_raw = exc.read()
                except Exception:
                    err_raw = b""
                handler._send_bytes(int(exc.code), "application/json; charset=utf-8", err_raw or b"{}")  # type: ignore[attr-defined]
                return
        except Exception as exc:
            handler._send_json(502, {"error": f"Ошибка подготовки запуска в CRM: {exc}"})  # type: ignore[attr-defined]
            return

        full_payload = prep.get("payload") if isinstance(prep.get("payload"), dict) else {}
        if not full_payload.get("attachments") and isinstance(body.get("attachments"), list) and body["attachments"]:
            full_payload["attachments"] = [
                dict(a) for a in body["attachments"][:16] if isinstance(a, Mapping)
            ]
        # Если в БД CRM нет выбранной RAG-папки или GitHub (например, загружены в локальный fallback) — дополняем перед запуском
        rag_fid_req = _safe_int(body.get("ragFolderId"), 0)
        if rag_fid_req > 0:
            ctx_map = full_payload.get("context") if isinstance(full_payload.get("context"), dict) else {}
            if not ctx_map.get("ragContext"):
                last_u = ""
                for m in reversed(full_payload.get("messages") or body.get("messages") or []):
                    if isinstance(m, Mapping) and m.get("role") == "user":
                        last_u = str(m.get("content") or "")
                        break
                l_rag, l_meta = self._local_rag_context_text(
                    rag_fid_req,
                    last_u,
                    full=bool(body.get("ragFull")),
                    limit=max(1, _safe_int(body.get("ragChunks"), 8)),
                )
                if l_rag:
                    ctx_map = dict(ctx_map)
                    ctx_map["ragContext"] = l_rag
                    ctx_map["ragMeta"] = l_meta
                    full_payload["context"] = ctx_map
        if body.get("githubEnabled") and not full_payload.get("github"):
            gh_loc = self._load_local_github_store()
            if gh_loc and (body.get("githubOwner") or gh_loc.get("selectedOwner")) and (body.get("githubRepo") or gh_loc.get("selectedRepo")):
                full_payload["github"] = {
                    "userId": gh_loc.get("userId") or 0,
                    "login": gh_loc.get("login") or "",
                    "name": gh_loc.get("name") or "",
                    "email": gh_loc.get("email") or "",
                    "token": gh_loc.get("token") or "",
                    "owner": str(body.get("githubOwner") or gh_loc.get("selectedOwner") or ""),
                    "repo": str(body.get("githubRepo") or gh_loc.get("selectedRepo") or ""),
                    "branch": str(body.get("githubBranch") or gh_loc.get("selectedBranch") or "main"),
                }

        meta = prep.get("meta") if isinstance(prep.get("meta"), dict) else {}
        model_name = str(meta.get("model") or "")
        prompt_est = _safe_int(meta.get("promptEst"), 0)
        agent_role = str(meta.get("agentRole") or "agent")
        sandbox_project = str(meta.get("sandboxProject") or "")
        subagent_id = meta.get("subagentId")
        agent_conv_id = meta.get("agentConversationId")
        tester_conv_id = meta.get("testerConversationId")
        subagent_conv_id = meta.get("subagentConversationId")

        try:
            health = self.ensure_agent_running()
        except Exception as exc:
            self._log_server_error(f"ensure_agent_running: {exc}")
            handler._send_json(503, {"error": f"Не удалось запустить встроенный локальный Агент: {exc}"})  # type: ignore[attr-defined]
            return
        if not health.get("available"):
            err_msg = str(health.get("error") or "Не удалось запустить встроенный локальный Агент")
            handler._send_json(503, {"error": err_msg})  # type: ignore[attr-defined]
            return

        sandbox_root = self._sandbox_root()

        port = self._agent_port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3600)
        up_headers = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "Connection": "close",
        }
        if self._agent_http_token:
            up_headers["Authorization"] = f"Bearer {self._agent_http_token}"

        try:
            conn.request("POST", "/run", body=json.dumps(full_payload, ensure_ascii=False).encode("utf-8"), headers=up_headers)
            up_resp = conn.getresponse()
        except Exception as exc:
            conn.close()
            handler._send_json(503, {"error": f"Локальный Агент недоступен: {exc}"})  # type: ignore[attr-defined]
            return

        if up_resp.status != 200:
            err_body = up_resp.read().decode("utf-8", "replace")
            conn.close()
            handler._send_json(502, {"error": f"Агент ответил HTTP {up_resp.status}: {err_body[:300]}"})  # type: ignore[attr-defined]
            return

        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
        handler.send_header("Cache-Control", "no-store, no-transform")
        handler.send_header("Connection", "close")
        handler.end_headers()

        active_subagents: Dict[str, Dict[str, Any]] = {}
        closed_subagents: set[str] = set()
        active_testers: Dict[str, Dict[str, Any]] = {}
        heartbeat_at: Dict[str, float] = {}

        text_latest = ""
        reasoning_latest = ""
        rep_prompt = 0
        rep_comp = 0
        rep_total = 0
        usage_recorded = False

        def touch_open_heartbeats() -> None:
            now = time.monotonic()
            due: List[int] = []
            for rk, mapped in active_subagents.items():
                if rk in closed_subagents:
                    continue
                if now - heartbeat_at.get(rk, 0.0) >= HEARTBEAT_INTERVAL_SEC:
                    heartbeat_at[rk] = now
                    due.append(int(mapped["runId"]))
            if due:
                self._sync_agent_event({"action": "subagent_heartbeat", "runIds": due})

        def handle_frame(frame_text: str) -> str:
            nonlocal text_latest, reasoning_latest, rep_prompt, rep_comp, rep_total, usage_recorded
            lines = re.split(r"\r?\n", frame_text)
            ev_line = next((l for l in lines if l.startswith("event:")), None)
            data_lines = [l[5:].lstrip() for l in lines if l.startswith("data:")]
            if not data_lines:
                touch_open_heartbeats()
                return frame_text + "\n\n"

            ev = ev_line[6:].strip() if ev_line else "message"
            try:
                parsed = json.loads("\n".join(data_lines).strip())
            except json.JSONDecodeError:
                return frame_text + "\n\n"
            if not isinstance(parsed, dict):
                return frame_text + "\n\n"

            if ev == "text" and isinstance(parsed.get("text"), str):
                text_latest = parsed["text"]
            elif ev == "reasoning" and isinstance(parsed.get("text"), str):
                reasoning_latest = parsed["text"]
            elif ev == "approval_required":
                app_id = str(parsed.get("approvalId") or "").strip()
                nonce = str(parsed.pop("nonce", "") or "").strip()
                if app_id and nonce:
                    with self._lock:
                        self._approval_nonces[app_id] = nonce
                rk = str(parsed.get("testerRunKey") or "")
                if rk and rk in active_testers:
                    parsed["testerRunId"] = active_testers[rk]["runId"]
                    parsed["testerConversationId"] = active_testers[rk]["testerConversationId"]
                srk = str(parsed.get("subagentRunKey") or "")
                if srk and srk in active_subagents:
                    parsed["subagentRunId"] = active_subagents[srk]["runId"]
                    parsed["subagentConversationId"] = active_subagents[srk]["subagentConversationId"]
                return f"event: {ev}\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "subagent_start":
                rk = str(parsed.get("runKey") or "default")
                sid = int(parsed.get("subagentId") or subagent_id or 0)
                if sid > 0:
                    synced = self._sync_agent_event({
                        "action": "subagent_start",
                        "subagentId": sid,
                        "agentConversationId": agent_conv_id,
                        "existingConversationId": subagent_conv_id,
                        "agentRole": agent_role,
                        "forceNewChat": bool(parsed.get("forceNewChat")),
                        "isContinuation": bool(parsed.get("isContinuation")),
                        "callerKind": parsed.get("callerKind") or "orchestrator",
                        "callerSubagentId": parsed.get("callerSubagentId"),
                        "sandboxProject": parsed.get("sandboxProject") or sandbox_project,
                        "summary": parsed.get("summary") or "",
                        "task": parsed.get("task") or "",
                        "model": parsed.get("model") or model_name,
                        "usedCustomApi": bool(parsed.get("usedCustomApi")),
                    })
                    if synced.get("runId"):
                        active_subagents[rk] = {
                            "runId": synced["runId"],
                            "subagentId": synced["subagentId"],
                            "subagentConversationId": synced["subagentConversationId"],
                        }
                        out = {
                            **synced,
                            "runKey": rk,
                            "tier": parsed.get("tier"),
                            "routingMode": parsed.get("routingMode"),
                            "toolProfile": parsed.get("toolProfile"),
                            "isContinuation": bool(parsed.get("isContinuation")),
                            "callerSubagentName": parsed.get("callerSubagentName") or "",
                        }
                        return f"event: subagent_run\ndata: {json.dumps(out, ensure_ascii=False)}\n\n"
                return f"event: subagent_run\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "active_images":
                rk = str(parsed.get("runKey") or "")
                mapped = active_subagents.get(rk) if rk else None
                if mapped:
                    parsed["subagentRunId"] = mapped["runId"]
                    parsed["subagentId"] = mapped["subagentId"]
                    parsed["subagentConversationId"] = mapped["subagentConversationId"]
                return f"event: {ev}\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev in ("overseer_start", "overseer_status", "overseer_reasoning", "overseer_done"):
                srk = str(parsed.get("subagentRunKey") or "")
                mapped = active_subagents.get(srk)
                if mapped:
                    parsed["subagentRunId"] = mapped["runId"]
                    parsed["subagentId"] = mapped["subagentId"]
                    parsed["subagentConversationId"] = mapped["subagentConversationId"]
                return f"event: {ev}\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev in (
                "subagent_status", "subagent_reasoning", "subagent_text", "subagent_action",
                "subagent_handoff", "subagent_chat_rotated", "subagent_handoff_new_chat",
            ):
                rk = str(parsed.get("runKey") or "default")
                mapped = active_subagents.get(rk)
                if mapped:
                    parsed["runId"] = mapped["runId"]
                    parsed["subagentId"] = mapped["subagentId"]
                    parsed["subagentConversationId"] = mapped["subagentConversationId"]
                    touch_open_heartbeats()
                if ev == "subagent_action" and parsed.get("type") == "file":
                    f_name = parsed.get("name") or parsed.get("fileName")
                    f_b64 = parsed.get("data") or parsed.get("dataBase64")
                    if f_name and f_b64:
                        try:
                            raw_name = Path(str(f_name)).name
                            safe_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", raw_name).strip(" .") or "file.bin"
                            dl_dir = sandbox_root / "downloads"
                            dl_dir.mkdir(parents=True, exist_ok=True)
                            (dl_dir / safe_name).write_bytes(base64.b64decode(str(f_b64), validate=False))
                            parsed["sandboxPath"] = f"downloads/{safe_name}"
                        except Exception:
                            pass
                return f"event: {ev}\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "subagent_done":
                rk = str(parsed.get("runKey") or "default")
                mapped = active_subagents.get(rk)
                u = parsed.get("usage") if isinstance(parsed.get("usage"), Mapping) else {}
                sp = max(0, _safe_int(u.get("prompt") or u.get("prompt_tokens") or parsed.get("promptTokens"), 0))
                sc = max(0, _safe_int(u.get("completion") or u.get("completion_tokens") or parsed.get("completionTokens"), 0))
                st_tok = max(0, _safe_int(u.get("total") or u.get("total_tokens") or parsed.get("totalTokens"), 0))
                if mapped:
                    closed_subagents.add(rk)
                    synced = self._sync_agent_event({
                        "action": "subagent_done",
                        "runId": mapped["runId"],
                        "status": parsed.get("status") or "completed",
                        "outputSummary": parsed.get("outputSummary") or parsed.get("reportSummary") or "",
                        "requestedCalleeSlug": parsed.get("requestedCalleeSlug") or "",
                        "requestedCalleeTask": parsed.get("requestedCalleeTask") or "",
                        "filesTouched": parsed.get("filesTouched") or [],
                        "promptTokens": 0 if agent_role == "subagent" else sp,
                        "completionTokens": 0 if agent_role == "subagent" else sc,
                        "totalTokens": 0 if agent_role == "subagent" else st_tok,
                        "model": parsed.get("model") or model_name,
                        "usedCustomApi": bool(parsed.get("usedCustomApi")),
                        "fullResponse": parsed.get("fullResponse"),
                        "reasoning": parsed.get("reasoning"),
                        "actions": parsed.get("actions"),
                        "files": parsed.get("files"),
                        "error": parsed.get("error"),
                    })
                    if isinstance(synced.get("run"), dict):
                        sr = synced["run"]
                        parsed["runId"] = sr.get("id")
                        parsed["subagentId"] = sr.get("subagentId")
                        parsed["subagentConversationId"] = sr.get("subagentConversationId")
                        parsed["run"] = sr
                return f"event: subagent_done\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "tester_start":
                rk = str(parsed.get("runKey") or "default")
                synced = self._sync_agent_event({
                    "action": "tester_start",
                    "agentConversationId": agent_conv_id,
                    "testerConversationId": tester_conv_id if agent_role == "tester" else None,
                    "agentRole": agent_role,
                    "title": parsed.get("title"),
                    "sandboxProject": parsed.get("sandboxProject") or sandbox_project,
                    "summary": parsed.get("summary") or "",
                    "model": parsed.get("model") or model_name,
                })
                if synced.get("runId"):
                    active_testers[rk] = {
                        "runId": synced["runId"],
                        "testerConversationId": synced["testerConversationId"],
                    }
                    return f"event: tester_run\ndata: {json.dumps({'runKey': rk, **synced}, ensure_ascii=False)}\n\n"
                return f"event: tester_run\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev in ("tester_status", "tester_reasoning", "tester_text", "tester_action"):
                rk = str(parsed.get("runKey") or "default")
                mapped = active_testers.get(rk)
                if mapped:
                    parsed["runId"] = mapped["runId"]
                    parsed["testerConversationId"] = mapped["testerConversationId"]
                return f"event: {ev}\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "action":
                rk = str(parsed.get("runKey") or parsed.get("testerRunKey") or "")
                if rk in active_testers:
                    parsed.setdefault("runId", active_testers[rk]["runId"])
                    parsed.setdefault("testerConversationId", active_testers[rk]["testerConversationId"])
                srk = str(parsed.get("subagentRunKey") or parsed.get("runKey") or "")
                if srk in active_subagents:
                    parsed.setdefault("runId", active_subagents[srk]["runId"])
                    parsed.setdefault("subagentId", active_subagents[srk]["subagentId"])
                    parsed.setdefault("subagentConversationId", active_subagents[srk]["subagentConversationId"])
                if parsed.get("type") == "file":
                    f_name = parsed.get("name") or parsed.get("fileName")
                    f_b64 = parsed.get("data") or parsed.get("dataBase64")
                    if f_name and f_b64:
                        try:
                            raw_name = Path(str(f_name)).name
                            safe_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", raw_name).strip(" .") or "file.bin"
                            dl_dir = sandbox_root / "downloads"
                            dl_dir.mkdir(parents=True, exist_ok=True)
                            file_bytes = base64.b64decode(str(f_b64), validate=False)
                            (dl_dir / safe_name).write_bytes(file_bytes)
                            parsed["sandboxPath"] = f"downloads/{safe_name}"
                        except Exception:
                            pass
                return f"event: action\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "tester_done":
                rk = str(parsed.get("runKey") or "default")
                mapped = active_testers.get(rk)
                u = parsed.get("usage") if isinstance(parsed.get("usage"), Mapping) else {}
                if mapped:
                    synced = self._sync_agent_event({
                        "action": "tester_done",
                        "runId": mapped["runId"],
                        "status": parsed.get("status") or "passed",
                        "reportSummary": parsed.get("reportSummary") or "",
                        "criticalIssues": parsed.get("criticalIssues"),
                        "minorIssues": parsed.get("minorIssues"),
                        "checksRun": parsed.get("checksRun"),
                        "minorDecision": parsed.get("minorDecision"),
                        "promptTokens": _safe_int(u.get("prompt") or u.get("prompt_tokens") or parsed.get("promptTokens"), 0),
                        "completionTokens": _safe_int(u.get("completion") or u.get("completion_tokens") or parsed.get("completionTokens"), 0),
                        "totalTokens": _safe_int(u.get("total") or u.get("total_tokens") or parsed.get("totalTokens"), 0),
                        "model": parsed.get("model") or model_name,
                        "fullResponse": parsed.get("fullResponse") or "",
                        "reasoning": parsed.get("reasoning") or "",
                        "actions": parsed.get("actions") or [],
                        "files": parsed.get("files") or [],
                        "error": parsed.get("error") or "",
                        "skipUsageRecord": agent_role == "tester" or bool(parsed.get("skipUsageRecord")),
                    })
                    if isinstance(synced.get("run"), dict):
                        tr = synced["run"]
                        parsed["runId"] = tr.get("id")
                        parsed["testerConversationId"] = tr.get("testerConversationId")
                        parsed["run"] = tr
                return f"event: tester_done\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "tester_decision":
                rk = str(parsed.get("runKey") or "default")
                mapped = active_testers.get(rk)
                if mapped:
                    synced = self._sync_agent_event({
                        "action": "tester_decision",
                        "runId": mapped["runId"],
                        "decision": parsed.get("decision"),
                        "note": parsed.get("note"),
                    })
                    if isinstance(synced.get("run"), dict):
                        tr = synced["run"]
                        parsed["runId"] = tr.get("id")
                        parsed["testerConversationId"] = tr.get("testerConversationId")
                        parsed["run"] = tr
                return f"event: tester_decision\ndata: {json.dumps(parsed, ensure_ascii=False)}\n\n"
            elif ev == "done" and isinstance(parsed.get("usage"), Mapping):
                u = parsed["usage"]
                rep_prompt = max(rep_prompt, _safe_int(u.get("prompt_tokens") or u.get("promptTokens") or u.get("prompt"), 0))
                rep_comp = max(rep_comp, _safe_int(u.get("completion_tokens") or u.get("completionTokens") or u.get("completion"), 0))
                rep_total = max(rep_total, _safe_int(u.get("total_tokens") or u.get("totalTokens") or u.get("total"), 0))
            return frame_text + "\n\n"

        def flush_usage() -> None:
            nonlocal usage_recorded
            if usage_recorded:
                return
            usage_recorded = True
            est_comp = _estimate_tokens(text_latest) + _estimate_tokens(reasoning_latest)
            p = rep_prompt or (0 if rep_total > 0 else prompt_est)
            c = rep_comp or (0 if rep_total > 0 else est_comp)
            t = rep_total or (p + c)
            if t > 0 or p > 0 or c > 0:
                ref_id = (
                    int(tester_conv_id) if agent_role == "tester" and tester_conv_id
                    else (int(subagent_conv_id) if agent_role == "subagent" and subagent_conv_id else 0)
                )
                self._sync_agent_event({
                    "action": "usage",
                    "kind": "agent",
                    "refId": ref_id,
                    "model": model_name,
                    "promptTokens": p,
                    "completionTokens": c,
                    "totalTokens": t,
                })

        buf = ""
        try:
            while True:
                chunk = up_resp.read(4096) if not hasattr(up_resp, "read1") else up_resp.read1(8192)
                if not chunk:
                    break
                buf += chunk.decode("utf-8", "replace")
                while True:
                    m = re.search(r"\r?\n\r?\n", buf)
                    if not m:
                        break
                    frame = buf[: m.start()]
                    buf = buf[m.end() :]
                    if not frame.strip():
                        continue
                    out = handle_frame(frame)
                    handler.wfile.write(out.encode("utf-8"))
                    handler.wfile.flush()
            if buf.strip():
                out = handle_frame(buf.strip())
                handler.wfile.write(out.encode("utf-8"))
                handler.wfile.flush()
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass
        finally:
            conn.close()
            flush_usage()
            open_ids = [
                int(mapped["runId"])
                for rk, mapped in active_subagents.items()
                if rk not in closed_subagents and mapped.get("runId")
            ]
            if open_ids:
                self._sync_agent_event({"action": "finalize_subagent_runs", "runIds": open_ids, "model": model_name})

    def _api_agent_approve(self, handler: BaseHTTPRequestHandler) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        app_id = str(body.get("approvalId") or "").strip()
        if not app_id:
            handler._send_json(400, {"error": "Не указан approvalId"})  # type: ignore[attr-defined]
            return
        with self._lock:
            nonce = self._approval_nonces.pop(app_id, "")
        if nonce:
            body["nonce"] = nonce
        prof_user = crm_client.profile_user(self.settings.crm_profile)
        if prof_user.get("id"):
            body["approverUserId"] = prof_user["id"]

        headers = {"Content-Type": "application/json"}
        if self._agent_http_token:
            headers["Authorization"] = f"Bearer {self._agent_http_token}"
        st, data = _http_json_local(
            "POST",
            f"http://127.0.0.1:{self._agent_port}/approve",
            headers=headers,
            body=body,
            timeout=10.0,
        )
        if st == 0:
            handler._send_json(503, {"error": "Локальный Агент недоступен"})  # type: ignore[attr-defined]
            return
        handler._send_json(st, data)  # type: ignore[attr-defined]

    def _api_agent_captcha(self, handler: BaseHTTPRequestHandler) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        if not isinstance(body, dict):
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        action = str(body.get("action") or "").strip().lower()
        if action not in {"refresh", "click", "type", "key", "scroll", "complete", "cancel"}:
            handler._send_json(400, {"error": "Недопустимое действие CAPTCHA"})  # type: ignore[attr-defined]
            return
        prof_user = crm_client.profile_user(self.settings.crm_profile)
        try:
            owner_id = int(prof_user.get("id") or 0)
        except (TypeError, ValueError):
            owner_id = 0
        if owner_id <= 0:
            handler._send_json(401, {"error": "Не удалось подтвердить пользователя CRM"})  # type: ignore[attr-defined]
            return
        payload: Dict[str, Any] = {
            "challengeId": str(body.get("challengeId") or "").strip(),
            "action": action,
            "ownerUserId": owner_id,
        }
        for key in ("x", "y", "deltaY", "text", "key"):
            if key in body:
                payload[key] = body[key]

        headers = {"Content-Type": "application/json"}
        if self._agent_http_token:
            headers["Authorization"] = f"Bearer {self._agent_http_token}"
        status, result = _http_json_local(
            "POST",
            f"http://127.0.0.1:{self._agent_port}/captcha/action",
            headers=headers,
            body=payload,
            timeout=20.0,
        )
        if status == 0:
            handler._send_json(503, {"error": "Локальная CAPTCHA-сессия Агента недоступна"})  # type: ignore[attr-defined]
            return
        handler._send_json(status, result)  # type: ignore[attr-defined]

    def _serve_local_sandbox_preview(self, handler: BaseHTTPRequestHandler, method: str, sandbox_root: Path, tail: str) -> None:
        sb_mod = self._load_sandbox_module()
        if sb_mod is None:
            handler._send_json(503, {"error": "Модуль Sandbox не найден"})  # type: ignore[attr-defined]
            return
        clean_tail = urllib.parse.unquote((tail or "").lstrip("/"))
        parts = [p for p in clean_tail.split("/") if p]
        if not parts:
            listing = sb_mod.list_tree(sandbox_root, ".", unlimited=False)
            projects = listing.get("projects") or []
            links = "".join(
                f'<li><a href="/api/ai/agent/sandbox/preview/{urllib.parse.quote(p["name"])}/?ht={urllib.parse.quote(self.app_token)}">{p["name"]}</a></li>'
                for p in projects
            )
            html_idx = f"<!doctype html><html><meta charset='utf-8'><body><h3>Проекты Sandbox</h3><ul>{links}</ul></body></html>".encode("utf-8")
            handler._send_bytes(200, "text/html; charset=utf-8", html_idx if method != "HEAD" else b"")  # type: ignore[attr-defined]
            return

        try:
            target = sb_mod.safe_resolve(sandbox_root, "/".join(parts), allow_root=False)
        except Exception as exc:
            handler._send_json(400, {"error": str(exc)})  # type: ignore[attr-defined]
            return

        if target.is_dir():
            if not (tail or "").endswith("/"):
                loc = f"/api/ai/agent/sandbox/preview/{'/'.join(urllib.parse.quote(p) for p in parts)}/?ht={urllib.parse.quote(self.app_token)}"
                handler._send_bytes(302, "text/plain; charset=utf-8", b"", {"Location": loc})  # type: ignore[attr-defined]
                return
            candidate = None
            for sub in ("index.html", "dist/index.html", "build/index.html", "public/index.html", "out/index.html"):
                cand = target / sub
                if cand.is_file():
                    candidate = cand
                    break
            if candidate is None:
                htmls = sorted(p for p in target.glob("*.html") if p.is_file())
                candidate = htmls[0] if htmls else None
            if candidate is None:
                handler._send_bytes(404, "text/plain; charset=utf-8", "index.html не найден в проекте".encode("utf-8"))  # type: ignore[attr-defined]
                return
            target = candidate

        if not target.is_file():
            handler._send_bytes(404, "text/plain; charset=utf-8", "Файл не найден".encode("utf-8"))  # type: ignore[attr-defined]
            return

        ct = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if ct.startswith("text/") or ct in ("application/javascript", "application/json", "image/svg+xml"):
            if "charset=" not in ct:
                ct = f"{ct}; charset=utf-8"
        raw_data = b"" if method == "HEAD" else target.read_bytes()
        if method != "HEAD" and "text/html" in ct.lower():
            proj = parts[0]
            proj_base = f"/api/ai/agent/sandbox/preview/{urllib.parse.quote(proj)}"
            raw_data = _rewrite_sandbox_preview_html(raw_data.decode("utf-8", "replace"), proj_base, self.app_token).encode("utf-8")
        handler._send_bytes(200, ct, raw_data)  # type: ignore[attr-defined]

    def _api_agent_sandbox(self, handler: BaseHTTPRequestHandler, path: str, query: str) -> None:
        method = handler.command.upper()
        health = self.agent_health()
        agent_ok = bool(health.get("available"))
        sandbox_root = self._sandbox_root()
        sb_mod = self._load_sandbox_module()

        headers: Dict[str, str] = {}
        if self._agent_http_token:
            headers["Authorization"] = f"Bearer {self._agent_http_token}"

        if path == "/api/ai/agent/sandbox" and method == "GET":
            qs = urllib.parse.parse_qs(query)
            if "download" in qs:
                dl = qs["download"][0]
                try:
                    data_bytes, dl_name, ct = self._resolve_sandbox_download(dl)
                    ascii_name = re.sub(r'[\\";\r\n]', "_", re.sub(r"[^\x20-\x7e]", "_", dl_name)) or "file.bin"
                    disp = f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{urllib.parse.quote(dl_name)}'
                    handler._send_bytes(200, ct, data_bytes, {"Content-Disposition": disp})  # type: ignore[attr-defined]
                except FileNotFoundError as exc:
                    handler._send_json(404, {"error": str(exc)})  # type: ignore[attr-defined]
                except RuntimeError as exc:
                    msg = str(exc)
                    if "не найден" in msg.lower():
                        handler._send_json(503, {"error": msg})  # type: ignore[attr-defined]
                    else:
                        handler._send_json(400, {"error": msg})  # type: ignore[attr-defined]
                except Exception as exc:
                    handler._send_json(404, {"error": str(exc)})  # type: ignore[attr-defined]
                return

            raw_listing: Dict[str, Any] = {}
            if agent_ok:
                st, data = _http_json_local("GET", f"http://127.0.0.1:{self._agent_port}/sandbox", headers=headers, timeout=12.0)
                if st == 200 and isinstance(data, dict):
                    raw_listing = data
            if not raw_listing and sb_mod is not None:
                try:
                    raw_listing = sb_mod.list_tree(sandbox_root, ".", unlimited=False)
                except Exception as exc:
                    self._log_server_error(f"list_tree: {exc}")
                    raw_listing = {"items": [], "projects": [], "processes": []}
            formatted = self._format_sandbox_listing(sandbox_root, raw_listing, agent_running=agent_ok)
            handler._send_json(200, formatted)  # type: ignore[attr-defined]
            return

        if path == "/api/ai/agent/sandbox" and method == "POST":
            body = self._read_json(handler)
            action = str(body.get("action") or "")
            mapping = {
                "export": "/sandbox/export",
                "stop_process": "/sandbox/stop",
                "delete": "/sandbox/delete",
                "write_transcript": "/sandbox/transcript",
            }
            target = mapping.get(action)
            if not target:
                handler._send_json(400, {"error": "Неизвестное действие Sandbox"})  # type: ignore[attr-defined]
                return

            if action == "stop_process":
                if not agent_ok:
                    handler._send_json(503, {"error": "Процесс не найден — Агент не запущен"})  # type: ignore[attr-defined]
                    return
                body["pid"] = _safe_int(body.get("pid"), 0)
                st, data = _http_json_local("POST", f"http://127.0.0.1:{self._agent_port}{target}", headers=headers, body=body, timeout=20.0)
                handler._send_json(st or 503, data)  # type: ignore[attr-defined]
                return

            if agent_ok:
                st, data = _http_json_local("POST", f"http://127.0.0.1:{self._agent_port}{target}", headers=headers, body=body, timeout=20.0)
                if st != 0:
                    handler._send_json(st, data)  # type: ignore[attr-defined]
                    return

            if sb_mod is None:
                handler._send_json(503, {"error": "Модуль Sandbox не найден"})  # type: ignore[attr-defined]
                return
            try:
                if action == "export":
                    res = sb_mod.export_path(sandbox_root, str(body.get("path") or ""), str(body.get("destination") or ""))
                    handler._send_json(200, {"ok": True, **res})  # type: ignore[attr-defined]
                elif action == "delete":
                    ok = sb_mod.delete_path(sandbox_root, str(body.get("path") or ""))
                    handler._send_json(200 if ok else 404, {"ok": bool(ok), **({} if ok else {"error": "Не найдено в Sandbox"})})  # type: ignore[attr-defined]
                elif action == "write_transcript":
                    raw_tname = str(body.get("path") or body.get("fileName") or "transcript.md").strip()
                    safe_tname = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(raw_tname).name).strip(" .") or "transcript.md"
                    target_rel = raw_tname if ("/" in raw_tname or raw_tname.startswith("transcripts")) else f"transcripts/{safe_tname}"
                    res = sb_mod.write_file(sandbox_root, target_rel, str(body.get("content") or ""), unlimited=True)
                    handler._send_json(200, {"ok": True, **res})  # type: ignore[attr-defined]
            except Exception as exc:
                handler._send_json(400, {"error": str(exc)})  # type: ignore[attr-defined]
            return

        if path.startswith("/api/ai/agent/sandbox/preview"):
            tail = path[len("/api/ai/agent/sandbox/preview"):]
            if agent_ok:
                up_url = f"http://127.0.0.1:{self._agent_port}/sandbox/preview{tail or '/'}" + (f"?{query}" if query else "")
                req_headers = {**headers, "X-Sandbox-Prefix": "/api/ai/agent/sandbox/preview"}
                req = urllib.request.Request(up_url, headers=req_headers, method=method)
                try:
                    with _local_opener(follow_redirects=False).open(req, timeout=20.0) as resp:
                        ct = resp.headers.get("Content-Type") or "application/octet-stream"
                        raw_data = resp.read() if method != "HEAD" else b""
                        if method != "HEAD" and "text/html" in ct.lower():
                            parts = [p for p in tail.strip("/").split("/") if p]
                            proj = parts[0] if parts else ""
                            proj_base = f"/api/ai/agent/sandbox/preview/{urllib.parse.quote(proj)}" if proj else "/api/ai/agent/sandbox/preview"
                            raw_data = _rewrite_sandbox_preview_html(raw_data.decode("utf-8", "replace"), proj_base, self.app_token).encode("utf-8")
                        handler._send_bytes(int(getattr(resp, "status", 200) or 200), ct, raw_data)  # type: ignore[attr-defined]
                        return
                except urllib.error.HTTPError as exc:
                    if exc.code in (301, 302, 303, 307, 308):
                        loc = exc.headers.get("Location") or ""
                        if loc.startswith("/sandbox/preview"):
                            loc = "/api/ai/agent/sandbox/preview" + loc[len("/sandbox/preview"):]
                        if loc.startswith("/api/ai/agent/sandbox/preview") and "ht=" not in loc:
                            sep = "&" if "?" in loc else "?"
                            loc = f"{loc}{sep}ht={urllib.parse.quote(self.app_token)}"
                        handler._send_bytes(int(exc.code), "text/plain; charset=utf-8", b"", {"Location": loc})  # type: ignore[attr-defined]
                        return
                    if exc.code not in (502, 503):
                        handler._send_bytes(int(exc.code), "text/plain; charset=utf-8", exc.read())  # type: ignore[attr-defined]
                        return
                except Exception:
                    pass
            self._serve_local_sandbox_preview(handler, method, sandbox_root, tail)
            return

        if path.startswith("/api/ai/agent/sandbox/proxy/"):
            rest = path[len("/api/ai/agent/sandbox/proxy/"):]
            port_part, _, sub_tail = rest.partition("/")
            if not port_part.isdigit():
                handler._send_json(400, {"error": "Некорректный порт"})  # type: ignore[attr-defined]
                return
            up_url = f"http://127.0.0.1:{int(port_part)}/{sub_tail}" + (f"?{query}" if query else "")
            req = urllib.request.Request(up_url, method=method)
            try:
                with _local_opener().open(req, timeout=20.0) as resp:
                    ct = resp.headers.get("Content-Type") or "application/octet-stream"
                    handler._send_bytes(int(getattr(resp, "status", 200) or 200), ct, resp.read() if method != "HEAD" else b"")  # type: ignore[attr-defined]
            except urllib.error.HTTPError as exc:
                handler._send_bytes(int(exc.code), "text/plain; charset=utf-8", exc.read())  # type: ignore[attr-defined]
            except Exception as exc:
                handler._send_json(503, {"error": f"Локальный порт {port_part} недоступен: {exc}"})  # type: ignore[attr-defined]
            return

        handler._send_json(404, {"error": "Not found"})  # type: ignore[attr-defined]

    # ------------------------------------------------------------------
    # Plan / Summarize / Coach / Operator formulate (поддержка локальных LLM)
    # ------------------------------------------------------------------
    def _call_local_completion(self, base_url: str, api_key: str, model: str, messages: List[Dict[str, Any]], temperature: float = 0.25, timeout: float = 60.0) -> Tuple[str, Dict[str, int]]:
        payload = {"model": model, "temperature": temperature, "stream": False, "messages": messages}
        st, data = _http_json_local(
            "POST",
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}"} if api_key else {},
            body=payload,
            timeout=timeout,
        )
        if st == 0 or st >= 400:
            raise RuntimeError(str(data.get("error") or f"HTTP {st}"))
        choices = data.get("choices") or []
        msg = choices[0].get("message") if choices and isinstance(choices[0], Mapping) else {}
        text = str((msg or {}).get("content") or "").strip()
        u = data.get("usage") if isinstance(data.get("usage"), Mapping) else {}
        prompt_t = int(u.get("prompt_tokens") or _estimate_tokens(messages))
        comp_t = int(u.get("completion_tokens") or _estimate_tokens(text))
        total_t = int(u.get("total_tokens") or (prompt_t + comp_t))
        return text, {"prompt": prompt_t, "completion": comp_t, "total": total_t}

    def _api_agent_plan(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        s = body.get("settings") if isinstance(body.get("settings"), Mapping) else {}
        base_url = _normalize_ai_base(str(s.get("baseUrl") or ""))
        if not self._should_use_local_model(base_url):
            self._proxy_raw_post(handler, full_rel, raw, timeout=120.0)
            return
        model = str(s.get("model") or "").strip()
        api_key = str(s.get("apiKey") or "").strip()
        if not model:
            handler._send_json(400, {"error": "Укажите модель в «Подключении»"})  # type: ignore[attr-defined]
            return
        sys_prompt = str(body.get("systemPrompt") or "").strip() or (
            "Ты — планировщик действий на компьютере. Помоги пользователю сформулировать чёткий пошаговый план."
        )
        msgs: List[Dict[str, Any]] = [{"role": "system", "content": sys_prompt}]
        for m in (body.get("messages") or [])[-14:]:
            if isinstance(m, Mapping) and m.get("role") in ("user", "assistant"):
                msgs.append({"role": str(m["role"]), "content": str(m.get("content") or "")})
        try:
            reply, usage = self._call_local_completion(base_url, api_key, model, msgs, temperature=0.3, timeout=120.0)
            self._sync_agent_event({
                "action": "usage",
                "kind": "operator",
                "model": model,
                "promptTokens": usage["prompt"],
                "completionTokens": usage["completion"],
                "totalTokens": usage["total"],
            })
            handler._send_json(200, {"reply": reply, "usage": usage})  # type: ignore[attr-defined]
        except Exception as exc:
            handler._send_json(502, {"error": f"Ошибка планировщика: {exc}"})  # type: ignore[attr-defined]

    def _api_agent_summarize(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        s = body.get("settings") if isinstance(body.get("settings"), Mapping) else {}
        base_url = _normalize_ai_base(str(s.get("baseUrl") or ""))
        if not self._should_use_local_model(base_url):
            self._proxy_raw_post(handler, full_rel, raw, timeout=60.0)
            return
        model = str(s.get("model") or "").strip()
        api_key = str(s.get("apiKey") or "").strip()
        turns = body.get("turns") if isinstance(body.get("turns"), list) else []
        title = str(body.get("title") or "Чат агента")
        dialog = "\n".join(
            f"{i + 1}. {'Пользователь' if t.get('role') == 'user' else 'Агент'}: {str(t.get('content') or '')}"
            for i, t in enumerate(turns)
            if isinstance(t, Mapping)
        )
        fallback = f"# Summary: {title}\n\n" + "\n".join(dialog.splitlines()[-20:])
        if not model:
            handler._send_json(200, {"summary": fallback, "source": "fallback"})  # type: ignore[attr-defined]
            return
        try:
            text, usage = self._call_local_completion(
                base_url,
                api_key,
                model,
                [
                    {"role": "system", "content": "Составь сжатое точное Summary переписки агента по-русски (цель, выполненные файлы/шаги, ограничения, следующие шаги)."},
                    {"role": "user", "content": f"Чат: {title}\n\n{dialog}"},
                ],
                temperature=0.2,
                timeout=60.0,
            )
            self._sync_agent_event({
                "action": "usage",
                "kind": "agent",
                "model": model,
                "promptTokens": usage["prompt"],
                "completionTokens": usage["completion"],
                "totalTokens": usage["total"],
            })
            handler._send_json(200, {"summary": text or fallback, "source": "model" if text else "fallback"})  # type: ignore[attr-defined]
        except Exception:
            handler._send_json(200, {"summary": fallback, "source": "fallback"})  # type: ignore[attr-defined]

    def _api_agent_coach(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        s = body.get("settings") if isinstance(body.get("settings"), Mapping) else {}
        base_url = _normalize_ai_base(str(s.get("baseUrl") or ""))
        if not self._should_use_local_model(base_url):
            self._proxy_raw_post(handler, full_rel, raw, timeout=60.0)
            return
        task_id = _safe_int(body.get("taskId"), 0)
        if not task_id:
            handler._send_json(400, {"error": "Не указан taskId"})  # type: ignore[attr-defined]
            return
        crm_url, crm_token = self._crm_auth()
        try:
            with crm_client.open_crm_stream("GET", crm_url, f"/api/agent/tasks/{task_id}", bearer_token=crm_token, timeout=15.0) as resp:
                task_data = json.loads(resp.read().decode("utf-8", "replace") or "{}")
        except Exception as exc:
            handler._send_json(502, {"error": str(exc)})  # type: ignore[attr-defined]
            return

        task = task_data.get("task") or {}
        events = task_data.get("events") or []
        tail = "\n".join(f"[{e.get('kind')}] {e.get('text') or e.get('action') or ''}" for e in events[-8:] if isinstance(e, Mapping))
        model = str(s.get("model") or "").strip()
        api_key = str(s.get("apiKey") or "").strip()
        user_hint = str(body.get("userHint") or "")
        guidance_op = user_hint.strip() or "Проверь активное окно и продолжи следующий аккуратный шаг к цели."
        advice_user = "Подсказка отправлена Оператору."
        if model:
            try:
                reply, usage = self._call_local_completion(
                    base_url, api_key, model,
                    [
                        {"role": "system", "content": 'Ты — Агент-советчик Оператора. Ответь строго JSON: {"guidanceForOperator":"чёткий следующий шаг для бота","adviceForUser":"пояснение пользователю"}'},
                        {"role": "user", "content": f"Задача: {task.get('prompt', '')}\nШаг: {task.get('steps', 0)}\nИстория:\n{tail}\nПодсказка пользователя: {user_hint}"},
                    ],
                    temperature=0.25, timeout=45.0,
                )
                m = re.search(r"\{[\s\S]*\}", reply)
                if m:
                    parsed = json.loads(m.group(0))
                    guidance_op = str(parsed.get("guidanceForOperator") or guidance_op)
                    advice_user = str(parsed.get("adviceForUser") or advice_user)
                self._sync_agent_event({
                    "action": "usage", "kind": "operator", "refId": task_id, "model": model,
                    "promptTokens": usage["prompt"], "completionTokens": usage["completion"], "totalTokens": usage["total"],
                })
            except Exception:
                pass
        try:
            with crm_client.open_crm_stream(
                "POST", crm_url, f"/api/agent/tasks/{task_id}", bearer_token=crm_token,
                body=json.dumps({"action": "guidance", "author": "agent", "text": guidance_op}).encode("utf-8"),
                headers={"Content-Type": "application/json"}, timeout=15.0,
            ) as gresp:
                saved = json.loads(gresp.read().decode("utf-8", "replace") or "{}")
        except Exception as exc:
            handler._send_json(502, {"error": str(exc)})  # type: ignore[attr-defined]
            return
        handler._send_json(200, {  # type: ignore[attr-defined]
            "ok": True,
            "guidanceForOperator": guidance_op,
            "adviceForUser": advice_user,
            "task": saved.get("task") or task,
            "source": "model",
        })

    def _api_agent_operator(self, handler: BaseHTTPRequestHandler, full_rel: str) -> None:
        raw = handler._read_body()  # type: ignore[attr-defined]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            handler._send_json(400, {"error": "Некорректный JSON"})  # type: ignore[attr-defined]
            return
        s = body.get("settings") if isinstance(body.get("settings"), Mapping) else {}
        base_url = _normalize_ai_base(str(s.get("baseUrl") or ""))
        if body.get("action") == "formulate" and self._should_use_local_model(base_url):
            goal = str(body.get("goal") or body.get("prompt") or "").strip()
            model = str(s.get("model") or "").strip()
            api_key = str(s.get("apiKey") or "").strip()
            fallback = {
                "prompt": f"Пошагово помоги на экране. Цель: {goal}",
                "taskMode": "copilot",
                "coachMode": "agent",
                "maxSteps": 30,
                "notes": "Базовая формулировка",
                "source": "heuristic",
            }
            if model:
                try:
                    reply, usage = self._call_local_completion(
                        base_url, api_key, model,
                        [
                            {"role": "system", "content": 'Сформулируй задачу для Оператора рабочего стола. Ответь JSON: {"prompt":"...","taskMode":"autonomous|copilot|game","coachMode":"agent|after_step","maxSteps":30,"notes":"..."}'},
                            {"role": "user", "content": goal},
                        ],
                        temperature=0.25, timeout=30.0,
                    )
                    m = re.search(r"\{[\s\S]*\}", reply)
                    if m:
                        parsed = json.loads(m.group(0))
                        fallback.update({
                            "prompt": str(parsed.get("prompt") or fallback["prompt"]),
                            "taskMode": str(parsed.get("taskMode") or "copilot"),
                            "coachMode": str(parsed.get("coachMode") or "agent"),
                            "maxSteps": _safe_int(parsed.get("maxSteps"), 30) or 30,
                            "notes": str(parsed.get("notes") or ""),
                            "source": "model",
                        })
                    self._sync_agent_event({
                        "action": "usage", "kind": "operator", "model": model,
                        "promptTokens": usage["prompt"], "completionTokens": usage["completion"], "totalTokens": usage["total"],
                    })
                except Exception:
                    pass
            handler._send_json(200, fallback)  # type: ignore[attr-defined]
            return
        self._proxy_raw_post(handler, full_rel, raw, timeout=45.0)

    def _proxy_raw_post(self, handler: BaseHTTPRequestHandler, full_rel: str, raw: bytes, timeout: float = 60.0) -> None:
        crm_url, crm_token = self._crm_auth()
        try:
            with crm_client.open_crm_stream(
                "POST", crm_url, full_rel, bearer_token=crm_token, body=raw,
                headers={"Content-Type": "application/json"}, timeout=timeout,
            ) as resp:
                handler._send_bytes(int(getattr(resp, "status", 200) or 200), resp.headers.get("Content-Type") or "application/json; charset=utf-8", resp.read())  # type: ignore[attr-defined]
        except urllib.error.HTTPError as exc:
            handler._send_bytes(int(exc.code), "application/json; charset=utf-8", exc.read())  # type: ignore[attr-defined]
        except Exception as exc:
            handler._send_json(502, {"error": str(exc)})  # type: ignore[attr-defined]
