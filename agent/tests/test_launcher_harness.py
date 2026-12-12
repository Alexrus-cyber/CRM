"""Unit/integration тесты настольного Harness-приложения (launcher/harness_server, file_extract, desktop_window)."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest.mock import patch

AGENT_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = AGENT_DIR.parent
for p in (str(REPO_ROOT), str(AGENT_DIR)):
    if p in sys.path:
        sys.path.remove(p)
    sys.path.insert(0, p)

if "agent" in sys.modules and hasattr(sys.modules["agent"], "_SessionImagesTracker"):
    local_agent = sys.modules["agent"]
else:
    from agent import agent as local_agent  # noqa: E402
from launcher import crm_client, desktop_window, file_extract, harness_server  # noqa: E402


class FakeServersMixin:
    """Поднимает фейковую локальную LLM (127.0.0.1) и проверяет сквозную работу HarnessServer."""

    @staticmethod
    def start_json_server(routes_handler):
        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_GET(self):  # noqa: N802
                self._call()

            def do_POST(self):  # noqa: N802
                self._call()

            def do_PATCH(self):  # noqa: N802
                self._call()

            def do_PUT(self):  # noqa: N802
                self._call()

            def do_DELETE(self):  # noqa: N802
                self._call()

            def _call(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length > 0 else b""
                routes_handler(self, self.command, self.path, body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        srv.daemon_threads = True
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        return srv, int(srv.server_address[1])


class TestLauncherHarness(unittest.TestCase, FakeServersMixin):
    def test_local_credentials_are_confined_to_the_launcher(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            server = harness_server.HarnessServer(settings_path=Path(tmp) / "settings.json")
            server.start()
            try:
                with self.assertRaises(urllib.error.HTTPError) as response:
                    urllib.request.urlopen(server.base_url() + "/", timeout=5)
                self.assertEqual(response.exception.code, 403)
                with urllib.request.urlopen(server.entry_url(), timeout=5) as page:
                    self.assertEqual(page.headers["Referrer-Policy"], "no-referrer")
                    self.assertIn(server.token, page.read().decode())

                server.settings.crm_session_token = "test-session"
                server.settings.crm_profile = {"operator": {"token": "test-operator"}}
                server.settings.set_value("operator", "crm_token", "test-operator")
                with patch.object(server, "_proxy_crm_sse") as proxy:
                    server.handle_api(type("Get", (), {"command": "GET"})(), "/api/events",
                                      f"ht={server.token}&after=1")
                    self.assertEqual(proxy.call_args.args[1], "/api/events?after=1")
                server.settings.remember_key = True
                with patch("launcher.settings.sys.platform", "win"), patch("launcher.settings._dpapi_protect", return_value=None):
                    saved = json.dumps(server.settings.to_dict())
                    self.assertNotIn("test-operator", saved)
                    self.assertNotIn("test-session", saved)
                server.settings.clear_crm_auth()
                self.assertNotIn("crm_token", server.settings.agent_values["operator"])
            finally:
                server.shutdown()

    def test_file_extract_pptx_odt_image_and_truncation(self) -> None:
        pptx_buf = io.BytesIO()
        with zipfile.ZipFile(pptx_buf, "w") as zf:
            zf.writestr(
                "ppt/slides/slide1.xml",
                '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
                "<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Презентация Q4</a:t></a:r></a:p>"
                "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
            )
        res_pptx = file_extract.extract_attachment("deck.pptx", pptx_buf.getvalue())
        self.assertEqual(res_pptx["note"], "PPTX")
        self.assertIn("Презентация Q4", res_pptx["text"])

        odt_buf = io.BytesIO()
        with zipfile.ZipFile(odt_buf, "w") as zf:
            zf.writestr(
                "content.xml",
                '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
                'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
                "<office:body><office:text><text:p>Заметка ODT</text:p></office:text></office:body>"
                "</office:document-content>",
            )
        res_odt = file_extract.extract_attachment("note.odt", odt_buf.getvalue())
        self.assertEqual(res_odt["note"], "ODT")
        self.assertIn("Заметка ODT", res_odt["text"])

        png_1x1 = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        )
        res_img = file_extract.extract_attachment("shot.png", png_1x1, "image/png")
        self.assertEqual(res_img["kind"], "image")
        self.assertTrue((res_img["preview"] or "").startswith("data:image/"))

        big_text = ("A" * (file_extract.MAX_TEXT_EXTRACT + 500)).encode("utf-8")
        res_big = file_extract.extract_attachment("big.txt", big_text, "text/plain")
        self.assertTrue(res_big["truncated"])
        self.assertEqual(len(res_big["text"]), file_extract.MAX_TEXT_EXTRACT)

    def test_harness_local_model_routing_and_sse_chat(self) -> None:
        recorded_calls: List[Dict[str, Any]] = []

        def fake_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            auth = h.headers.get("Authorization") or ""
            payload = json.loads(body.decode("utf-8") or "{}") if body else {}
            recorded_calls.append({"target": "crm", "method": method, "path": path, "auth": auth, "body": payload})
            if path == "/api/launcher/chat" and payload.get("action") == "prepare":
                resp = {
                    "ok": True,
                    "chat": {"id": 42, "title": "Новый чат", "tokensTotal": 0, "tokensLeft": 1000000, "tokensLimit": 1000000},
                    "params": {"temperature": 0.2, "reasoning": "default", "ragFull": False, "ragChunks": 6, "contextLimit": 0},
                    "reasoningDowngraded": False,
                    "ragContext": "Документ: пароль 7788",
                    "ragHits": 1,
                    "ragFull": None,
                    "monthly": {"used": 0, "limit": 5000000, "left": 5000000},
                }
            elif path == "/api/launcher/chat" and payload.get("action") == "record":
                resp = {
                    "ok": True,
                    "usage": {"prompt": 15, "completion": 8, "total": 23, "estimated": False},
                    "chat": {"id": 42, "title": "Привет", "tokensTotal": 23, "tokensLeft": 999977, "tokensLimit": 1000000},
                    "monthly": {"used": 23, "limit": 5000000, "left": 4999977},
                }
            else:
                resp = {"ok": True}
            raw = json.dumps(resp, ensure_ascii=False).encode("utf-8")
            h.send_response(200)
            h.send_header("Content-Type", "application/json; charset=utf-8")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        def fake_llm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            payload = json.loads(body.decode("utf-8") or "{}") if body else {}
            recorded_calls.append({"target": "llm", "method": method, "path": path, "body": payload})
            if path == "/v1/models":
                raw = json.dumps({"data": [{"id": "qwen3-vl-8b", "context_length": 32768, "capabilities": ["vision", "reasoning"]}]}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/v1/chat/completions":
                sse = (
                    'data: {"choices":[{"delta":{"reasoning_content":"Думаю..."}}]}\n\n'
                    'data: {"choices":[{"delta":{"content":"Ответ локальной модели!"}}],"usage":{"prompt_tokens":15,"completion_tokens":8,"total_tokens":23}}\n\n'
                    "data: [DONE]\n\n"
                ).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "text/event-stream; charset=utf-8")
                h.send_header("Content-Length", str(len(sse)))
                h.end_headers()
                h.wfile.write(sse)
                return

        crm_srv, crm_port = self.start_json_server(fake_crm_handler)
        llm_srv, llm_port = self.start_json_server(fake_llm_handler)
        orig_is_local = crm_client.is_local_model_url
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            try:
                srv.start()
                srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
                srv.settings.crm_session_token = "sess-bearer-123"
                srv.settings.base_url = f"http://127.0.0.1:{llm_port}/v1"
                srv.settings.model = "qwen3-vl-8b"
                # Имитируем удалённый CRM + локальную модель на ПК (чтобы сработала ветка локальной LLM)
                crm_client.is_local_model_url = lambda url: f":{llm_port}" in url  # type: ignore[assignment]

                # 1. Список моделей идёт в локальный LLM
                req_models = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/models",
                    data=json.dumps({"baseUrl": f"http://127.0.0.1:{llm_port}/v1", "model": "qwen3-vl-8b"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_models, timeout=5) as resp:
                    models_data = json.loads(resp.read().decode("utf-8"))
                self.assertIn("qwen3-vl-8b", models_data["models"])
                self.assertTrue(models_data["capabilities"]["supportsVision"])
                self.assertTrue(models_data["capabilities"]["supportsReasoning"])

                # 2. Стриминговый чат с локальной моделью: prepare в CRM -> stream LLM -> record в CRM
                req_chat = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/chat",
                    data=json.dumps({
                        "messages": [{"role": "user", "content": "Привет"}],
                        "settings": {"baseUrl": f"http://127.0.0.1:{llm_port}/v1", "model": "qwen3-vl-8b"},
                    }).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_chat, timeout=5) as resp:
                    stream_text = resp.read().decode("utf-8")

                self.assertIn("Думаю...", stream_text)
                self.assertIn("Ответ локальной модели!", stream_text)
                self.assertIn('"done": true', stream_text)

                # Пустые/отсутствующие поля формы используют сохранённые настройки launcher,
                # а не отправляют запрос локальной модели в удалённый CRM.
                req_saved_chat = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/chat",
                    data=json.dumps({
                        "messages": [{"role": "user", "content": "Чат с сохранённой моделью"}],
                        "settings": {"baseUrl": "", "model": "", "apiKey": ""},
                    }).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_saved_chat, timeout=5) as resp:
                    saved_stream_text = resp.read().decode("utf-8")
                self.assertIn("Ответ локальной модели!", saved_stream_text)
                self.assertIn('"done": true', saved_stream_text)

                crm_actions = [c["body"].get("action") for c in recorded_calls if c["target"] == "crm"]
                self.assertEqual(crm_actions, ["prepare", "record", "prepare", "record"])
                self.assertEqual(sum(c["target"] == "llm" and c["path"] == "/v1/chat/completions" for c in recorded_calls), 2)
                self.assertTrue(all(c["auth"] == "Bearer sess-bearer-123" for c in recorded_calls if c["target"] == "crm"))
            finally:
                crm_client.is_local_model_url = orig_is_local  # type: ignore[assignment]
                srv.shutdown()
                crm_srv.shutdown()
                llm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_desktop_window_headless_ready_callback(self) -> None:
        called = []
        self.assertIn(desktop_window.detect_window_backend(), ("pywebview", "browser_app", "webbrowser"))
        # Проверяем, что pick-folder в harness_server с пользовательским callback работает без GUI
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            srv.set_folder_picker(lambda: "/tmp/chosen-ws")
            try:
                srv.start()
                req = urllib.request.Request(
                    f"{srv.base_url()}/api/app/pick-folder",
                    data=b"{}",
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(data["ok"])
                self.assertEqual(data["path"], "/tmp/chosen-ws")
            finally:
                srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg
        self.assertEqual(called, [])

    def test_desktop_window_browser_app_and_pywebview_paths(self) -> None:
        import sys
        import types
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            try:
                profile_dir = desktop_window._app_profile_dir()
                self.assertTrue(profile_dir.is_dir())
                self.assertEqual(profile_dir.parent, Path(tmp).resolve())

                # 1. Проверка open_with_browser_app: при ненулевом коде первого браузера пробует следующий
                seen_cmds: List[List[str]] = []

                class FakeProc:
                    def __init__(self, rc: int) -> None:
                        self._rc = rc

                    def wait(self) -> int:
                        return self._rc

                rcs = [1, 0]

                def fake_popen(cmd, **_kwargs):
                    seen_cmds.append(list(cmd))
                    return FakeProc(rcs.pop(0))

                with (
                    patch.object(desktop_window, "_candidate_app_browsers", return_value=["/fake/edge", "/fake/chrome"]),
                    patch.object(desktop_window.subprocess, "Popen", side_effect=fake_popen),
                ):
                    ok = desktop_window.open_with_browser_app("http://127.0.0.1:9999/?ht=tok")
                self.assertTrue(ok)
                self.assertEqual(len(seen_cmds), 2)
                self.assertEqual(seen_cmds[1][0], "/fake/chrome")
                self.assertIn("--app=http://127.0.0.1:9999/?ht=tok", seen_cmds[1])
                self.assertIn(f"--user-data-dir={profile_dir}", seen_cmds[1])

                # 2. Проверка open_with_pywebview без AttributeError и с storage_path внутри config_dir()
                wv_calls: Dict[str, Any] = {}
                fake_wv = types.ModuleType("webview")
                fake_wv.create_window = lambda title, url, **kw: wv_calls.update({"title": title, "url": url, **kw})  # type: ignore[attr-defined]
                fake_wv.start = lambda **kw: wv_calls.update({"start": kw})  # type: ignore[attr-defined]
                prev_wv = sys.modules.get("webview")
                sys.modules["webview"] = fake_wv
                try:
                    self.assertTrue(desktop_window.open_with_pywebview("http://127.0.0.1:9999/?ht=tok"))
                    storage_path = Path(wv_calls["start"]["storage_path"])
                    self.assertTrue(storage_path.is_dir())
                    self.assertEqual(storage_path.parent, Path(tmp).resolve())
                    self.assertEqual(wv_calls["url"], "http://127.0.0.1:9999/?ht=tok")
                finally:
                    if prev_wv is None:
                        sys.modules.pop("webview", None)
                    else:
                        sys.modules["webview"] = prev_wv
            finally:
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_harness_start_agent_and_operator_processes(self) -> None:
        from unittest.mock import patch

        launched: List[Dict[str, Any]] = []

        class FakeAgentRun:
            def __init__(self, *, agent_id: str, command, cwd: Path, env, secrets=None) -> None:
                self.agent_id = agent_id
                self.command = list(command)
                self.cwd = cwd
                self.env = dict(env)
                self.secrets = dict(secrets or {})
                self.started_at = 1234.0
                self._running = True
                launched.append({
                    "agent_id": agent_id,
                    "command": self.command,
                    "cwd": self.cwd,
                    "env": self.env,
                    "secrets": self.secrets,
                })

            def start(self) -> None:
                return

            def is_running(self) -> bool:
                return self._running

            def poll_lines(self, limit: int = 1000) -> List[str]:
                return []

            def stop(self, timeout: float = 3.0) -> None:
                self._running = False

        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            srv.settings.crm_url = "https://crm.example.com"
            srv.settings.crm_session_token = "sess-ok"
            srv.settings.crm_profile = {
                "user": {"id": 1, "role": "super_admin", "canUseAgent": True, "canUseOperator": True},
                "limits": {"unlimited": True, "maxSteps": None, "reasoning": ["default", "max"]},
                "operator": {"enabled": True, "serverUrl": "https://crm.example.com", "token": "crmop_test_tok"},
            }
            srv.settings.provider = "local"
            srv.settings.base_url = "http://127.0.0.1:1234/v1"
            srv.settings.model = "qwen3-vl-8b"
            try:
                with (
                    patch.object(harness_server, "AgentRun", FakeAgentRun),
                    patch.object(srv, "agent_health", return_value={"available": True, "running": True, "port": 8899}),
                ):
                    ag_res = srv.start_agent_process({"workspace": tmp})
                    self.assertTrue(ag_res["available"])

                    op_res = srv.start_operator_process({"mode": "watch"})
                    self.assertTrue(op_res["running"])

                self.assertEqual(len(launched), 2)
                self.assertEqual(launched[0]["agent_id"], "chat_agent")
                self.assertTrue(any(str(c).endswith("agent.py") for c in launched[0]["command"]))
                self.assertIn("AGENT_HTTP_TOKEN", launched[0]["secrets"])

                self.assertEqual(launched[1]["agent_id"], "operator")
                self.assertTrue(any(str(c).endswith("desktop_operator.py") for c in launched[1]["command"]))
                self.assertEqual(launched[1]["secrets"].get("CRM_AGENT_TOKEN"), "crmop_test_tok")
                self.assertIn("--watch", launched[1]["command"])
            finally:
                srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_crm_client_sends_cookie_and_bearer_and_fallback_prepare(self) -> None:
        seen_reqs: List[Dict[str, Any]] = []

        def legacy_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            auth = h.headers.get("Authorization") or ""
            cookie = h.headers.get("Cookie") or ""
            seen_reqs.append({"method": method, "path": path, "auth": auth, "cookie": cookie})
            # Имитируем старый сервер CRM: роуты принимают только Cookie crm_session,
            # а /api/launcher/agent/prepare возвращает 404.
            if path.startswith("/api/launcher/agent/"):
                raw = json.dumps({"error": "Not found"}).encode("utf-8")
                h.send_response(404)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if "crm_session=tok_legacy_99" not in cookie:
                raw = json.dumps({"error": "Unauthorized"}).encode("utf-8")
                h.send_response(401)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/api/ai/settings":
                resp = {"settings": {"baseUrl": "https://api.openai.com/v1", "model": "gpt-4o-mini"}}
            elif path == "/api/agent/subagents":
                resp = {"subagents": [], "routingMode": "linear", "overseer": {"enabled": False}}
            else:
                resp = {"ok": True}
            raw = json.dumps(resp, ensure_ascii=False).encode("utf-8")
            h.send_response(200)
            h.send_header("Content-Type", "application/json")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        crm_srv, crm_port = self.start_json_server(legacy_crm_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            try:
                srv.start()
                srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
                srv.settings.crm_session_token = "tok_legacy_99"

                # 1. Прокси к /api/ai/settings работает даже на сервере, требующем Cookie crm_session
                req = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/settings",
                    headers={"X-Harness-Token": srv.token},
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    settings_data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(settings_data["settings"]["model"], "gpt-4o-mini")

                # 2. Fallback сборки payload при 404 от /api/launcher/agent/prepare
                prep = srv._fallback_prepare_agent({"messages": [{"role": "user", "content": "Привет"}]})
                self.assertEqual(prep["payload"]["settings"]["model"], "gpt-4o-mini")
                self.assertEqual(prep["payload"]["settings"]["baseUrl"], "https://api.openai.com/v1")

                # 3. Fallback отправки usage при 404 от /api/launcher/agent/events -> /api/launcher/usage
                res_ev = srv._sync_agent_event({"action": "usage", "kind": "agent", "model": "gpt-4o-mini", "totalTokens": 10})
                self.assertTrue(res_ev.get("ok"))
                self.assertTrue(any(r["path"] == "/api/launcher/usage" for r in seen_reqs))
                self.assertTrue(all(
                    r["auth"] == "Bearer tok_legacy_99" and "crm_session=tok_legacy_99" in r["cookie"]
                    for r in seen_reqs
                ))
            finally:
                srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_missing_route_404_falls_back_to_local_subagents_while_domain_404_passes_through(self) -> None:
        def old_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            # Имитируем старый сервер CRM: Next.js отдаёт HTML 404 для отсутствующих роутов
            # /api/agent/subagents и /api/agent/conversations, а бизнес-404 для /api/agent/tasks/999 — JSON.
            if path == "/api/agent/tasks/999":
                raw = json.dumps({"error": "Задание не найдено"}, ensure_ascii=False).encode("utf-8")
                h.send_response(404)
                h.send_header("Content-Type", "application/json; charset=utf-8")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/api/ai/settings":
                raw = json.dumps({"settings": {"baseUrl": "https://api.openai.com/v1", "model": "gpt-4o-mini"}}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            html = b"<!DOCTYPE html><html><body>404 This page could not be found.</body></html>"
            h.send_response(404)
            h.send_header("Content-Type", "text/html; charset=utf-8")
            h.send_header("Content-Length", str(len(html)))
            h.end_headers()
            h.wfile.write(html)

        crm_srv, crm_port = self.start_json_server(old_crm_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            try:
                srv.start()
                srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
                srv.settings.crm_session_token = "tok_old_crm"

                def call(method: str, path: str, payload: Any = None) -> tuple[int, Dict[str, Any]]:
                    raw = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
                    hdrs = {"X-Harness-Token": srv.token}
                    if raw is not None:
                        hdrs["Content-Type"] = "application/json"
                    req = urllib.request.Request(f"{srv.base_url()}{path}", data=raw, headers=hdrs, method=method)
                    try:
                        with urllib.request.urlopen(req, timeout=5) as resp:
                            return resp.status, json.loads(resp.read().decode("utf-8"))
                    except urllib.error.HTTPError as e:
                        return e.code, json.loads(e.read().decode("utf-8"))

                # 1. GET /api/agent/subagents -> локальный fallback (200)
                st, data = call("GET", "/api/agent/subagents")
                self.assertEqual(st, 200)
                self.assertTrue(data.get("localFallback"))
                self.assertEqual(data.get("subagents"), [])

                # 2. POST /api/agent/subagents -> создаёт локального субагента
                st, created = call("POST", "/api/agent/subagents", {
                    "name": "Кодер",
                    "roleTitle": "Backend",
                    "toolProfile": "restricted",
                    "systemPrompt": "Пиши тесты",
                })
                self.assertEqual(st, 201)
                sub_id = created["subagent"]["id"]

                # 3. PATCH /api/agent/subagents -> включает Надсмотрщика и layered
                st, patched = call("PATCH", "/api/agent/subagents", {
                    "routingMode": "layered",
                    "overseer": {"enabled": True, "mode": "strict"},
                })
                self.assertEqual(st, 200)
                self.assertTrue(patched["overseer"]["enabled"])
                self.assertEqual(patched["routingMode"], "layered")

                # 4. _fallback_prepare_agent подхватывает локальных субагентов и Надсмотрщика
                prep = srv._fallback_prepare_agent({"messages": [{"role": "user", "content": "Тест"}]})
                self.assertEqual(prep["payload"]["routingMode"], "layered")
                self.assertTrue(prep["payload"]["overseer"]["enabled"])
                self.assertEqual(len(prep["payload"]["subagents"]), 1)
                self.assertEqual(prep["payload"]["subagents"][0]["name"], "Кодер")

                # 5. Локальные чаты /api/agent/conversations также работают без 404
                st, c_res = call("POST", "/api/agent/conversations", {"kind": "subagent", "subagentId": sub_id, "title": "Чат"})
                self.assertEqual(st, 201)
                st, c_list = call("GET", "/api/agent/conversations?kind=subagent")
                self.assertEqual(st, 200)
                self.assertEqual(len(c_list["conversations"]), 1)

                # 6. DELETE /api/agent/subagents/{id}
                st, _ = call("DELETE", f"/api/agent/subagents/{sub_id}")
                self.assertEqual(st, 200)

                # 7. Доменная JSON-404 ошибка от CRM не подменяется
                st, dom_err = call("GET", "/api/agent/tasks/999")
                self.assertEqual(st, 404)
                self.assertEqual(dom_err.get("error"), "Задание не найдено")
            finally:
                srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_local_subagents_extended_fields_tree_version_and_positions(self) -> None:
        def old_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            html = b"<!DOCTYPE html><html><body>404 This page could not be found.</body></html>"
            h.send_response(404)
            h.send_header("Content-Type", "text/html; charset=utf-8")
            h.send_header("Content-Length", str(len(html)))
            h.end_headers()
            h.wfile.write(html)

        crm_srv, crm_port = self.start_json_server(old_crm_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            try:
                srv.start()
                srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
                srv.settings.crm_session_token = "tok_local_subagents"

                def call(method: str, path: str, payload: Any = None) -> tuple[int, Dict[str, Any]]:
                    raw = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
                    headers = {"X-Harness-Token": srv.token}
                    if raw is not None:
                        headers["Content-Type"] = "application/json"
                    request = urllib.request.Request(
                        f"{srv.base_url()}{path}", data=raw, headers=headers, method=method,
                    )
                    try:
                        with urllib.request.urlopen(request, timeout=5) as response:
                            return response.status, json.loads(response.read().decode("utf-8"))
                    except urllib.error.HTTPError as error:
                        return error.code, json.loads(error.read().decode("utf-8"))

                status, initial = call("GET", "/api/agent/subagents")
                self.assertEqual(status, 200)
                self.assertEqual(initial["orchestratorPos"], {"x": None, "y": None})
                self.assertEqual(len(initial["treeVersion"]), 16)
                self.assertEqual(initial["overseer"]["provider"], "custom")

                status, created = call("POST", "/api/agent/subagents", {
                    "name": "Кодер",
                    "slug": "api_builder",
                    "roleTitle": "Backend-разработчик",
                    "description": "Сервис и тесты",
                    "toolProfile": "restricted",
                    "systemPrompt": "Пиши тесты",
                    "isActive": True,
                    "parentSubagentId": None,
                    "orchestratorCanCall": True,
                    "allowedCallees": ["*"],
                    "unlockApi": True,
                    "provider": "custom",
                    "baseUrl": "127.0.0.1:8888/v1/",
                    "model": "local-test-model",
                    "reasoningMode": "high",
                    "posX": 120.5,
                    "posY": -45.25,
                    "apiKey": "initial-local-secret",
                })
                self.assertEqual(status, 201)
                first = created["subagent"]
                sub_id = first["id"]
                self.assertEqual(first["slug"], "api-builder")
                self.assertEqual(first["toolProfile"], "restricted")
                self.assertEqual(first["reasoningMode"], "high")
                self.assertTrue(first["hasApiKey"])
                self.assertNotIn("apiKey", first)
                self.assertEqual(first["posX"], 120.5)
                self.assertEqual(first["posY"], -45.2)

                status, second_created = call("POST", "/api/agent/subagents", {
                    "name": "Тестировщик",
                    "parentSubagentId": sub_id,
                    "allowedCallees": [first["slug"]],
                    "systemPrompt": "Проверяй",
                })
                self.assertEqual(status, 201)
                second_id = second_created["subagent"]["id"]

                status, settings = call("PATCH", "/api/agent/subagents", {
                    "routingMode": "layered",
                    "overseer": {"enabled": True, "mode": "rules_only", "provider": "local"},
                })
                self.assertEqual(status, 200)
                self.assertEqual(settings["routingMode"], "layered")
                self.assertEqual(settings["overseer"]["mode"], "rules_only")

                status, before_tree = call("GET", "/api/agent/subagents")
                self.assertEqual(status, 200)
                self.assertEqual(before_tree["limits"]["activeCount"], 2)
                self.assertEqual(before_tree["subagents"][0]["apiKeyHint"], "init…et")
                version = before_tree["treeVersion"]
                version_rows = []
                for item in sorted(before_tree["subagents"], key=lambda row: row["id"]):
                    callees_key = "|".join(sorted(str(value).strip().lower() for value in item["allowedCallees"]))
                    version_rows.append("~".join((
                        str(item["id"]),
                        "1" if item["isActive"] else "0",
                        str(item["parentSubagentId"] or 0),
                        "1" if item["orchestratorCanCall"] else "0",
                        callees_key,
                    )))
                version_rows.append("mode:layered")
                expected_version = hashlib.sha256("\n".join(version_rows).encode("utf-8")).hexdigest()[:16]
                self.assertEqual(version, expected_version)
                nodes = [
                    {
                        "id": sub_id, "isActive": True, "parentSubagentId": None,
                        "orchestratorCanCall": True, "allowedCallees": ["*"], "posX": 480, "posY": 260,
                    },
                    {
                        "id": second_id, "isActive": True, "parentSubagentId": sub_id,
                        "orchestratorCanCall": True, "allowedCallees": [first["slug"]], "posX": 690, "posY": 410,
                    },
                ]
                status, saved_tree = call("PUT", "/api/agent/subagents", {
                    "nodes": nodes,
                    "routingMode": "layered",
                    "orchestratorPos": {"x": 90, "y": 55},
                    "expectedVersion": version,
                })
                self.assertEqual(status, 200)
                self.assertEqual(saved_tree["orchestratorPos"], {"x": 90, "y": 55})
                self.assertEqual(saved_tree["subagents"][0]["posX"], 480)
                self.assertEqual(saved_tree["subagents"][1]["posY"], 410)
                # Позиции косметические и не меняют semantic treeVersion.
                self.assertEqual(saved_tree["treeVersion"], version)
                status, persisted_tree = call("GET", "/api/agent/subagents")
                self.assertEqual(status, 200)
                self.assertEqual(persisted_tree["orchestratorPos"], {"x": 90, "y": 55})
                self.assertEqual(persisted_tree["subagents"][0]["posX"], 480)
                self.assertEqual(persisted_tree["subagents"][1]["posY"], 410)

                status, self_parent_patch = call("PATCH", f"/api/agent/subagents/{sub_id}", {"parentSubagentId": sub_id})
                self.assertEqual(status, 400)
                self.assertIn("родителем самого себя", self_parent_patch["error"])

                status, self_parent_tree = call("PUT", "/api/agent/subagents", {
                    "nodes": [{"id": sub_id, "parentSubagentId": sub_id}],
                    "expectedVersion": version,
                })
                self.assertEqual(status, 400)
                self.assertIn("родителем самого себя", self_parent_tree["error"])

                changed_nodes = [{"id": sub_id, "orchestratorCanCall": False}]
                status, changed_tree = call("PUT", "/api/agent/subagents", {
                    "nodes": changed_nodes,
                    "expectedVersion": version,
                })
                self.assertEqual(status, 200)
                self.assertNotEqual(changed_tree["treeVersion"], version)

                status, conflict = call("PUT", "/api/agent/subagents", {
                    "nodes": [{"id": sub_id, "isActive": False}],
                    "expectedVersion": version,
                })
                self.assertEqual(status, 409)
                self.assertEqual(conflict["code"], "tree_conflict")
                self.assertTrue(any(item["field"] == "isActive" for item in conflict["conflicts"]))

                status, forced = call("PUT", "/api/agent/subagents", {
                    "nodes": [{"id": sub_id, "isActive": False}],
                    "expectedVersion": version,
                    "force": True,
                })
                self.assertEqual(status, 200)
                self.assertEqual(forced["limits"]["activeCount"], 1)

                status, patched = call("PATCH", f"/api/agent/subagents/{sub_id}", {
                    "description": "Обновлённое описание",
                    "toolProfile": "full",
                    "provider": "openai",
                    "baseUrl": "https://api.example.test/v1/",
                    "model": "test-model",
                    "reasoningMode": "off",
                    "apiKey": "replacement-local-secret",
                    "posX": -1999.96,
                    "posY": 9000,
                })
                self.assertEqual(status, 200)
                self.assertEqual(patched["subagent"]["description"], "Обновлённое описание")
                self.assertEqual(patched["subagent"]["toolProfile"], "full")
                self.assertEqual(patched["subagent"]["posX"], -2000)
                self.assertEqual(patched["subagent"]["posY"], 8000)
                self.assertTrue(patched["subagent"]["hasApiKey"])
                self.assertNotIn("apiKey", patched["subagent"])

                status, conversation = call("POST", "/api/agent/conversations", {
                    "kind": "subagent", "subagentId": sub_id, "title": "Контекстный чат",
                })
                self.assertEqual(status, 201)
                conv_id = conversation["conversation"]["id"]
                status, _ = call("POST", f"/api/agent/conversations/{conv_id}/messages", {
                    "role": "assistant", "content": "Локальный ответ",
                })
                self.assertEqual(status, 201)
                status, selected = call(
                    "GET", f"/api/agent/subagents?subagentId={sub_id}&conversationId={conv_id}&onlyConversation=1",
                )
                self.assertEqual(status, 200)
                self.assertEqual(selected["selectedConversation"]["messages"][0]["content"], "Локальный ответ")

                status, cleared = call("PATCH", f"/api/agent/subagents/{sub_id}", {"clearApiKey": True})
                self.assertEqual(status, 200)
                self.assertFalse(cleared["subagent"]["hasApiKey"])

                status, _ = call("DELETE", f"/api/agent/subagents/{sub_id}")
                self.assertEqual(status, 200)
                status, after_delete = call("GET", "/api/agent/subagents")
                self.assertEqual(status, 200)
                self.assertEqual(len(after_delete["subagents"]), 1)
                self.assertIsNone(after_delete["subagents"][0]["parentSubagentId"])
                self.assertEqual(after_delete["subagents"][0]["allowedCallees"], [])
                self.assertEqual(after_delete["conversations"], [])
            finally:
                srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_autonomous_sandbox_crud_download_preview_and_transcripts_without_agent(self) -> None:
        def old_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            html = b"<!DOCTYPE html><html><body>404 This page could not be found.</body></html>"
            h.send_response(404)
            h.send_header("Content-Type", "text/html; charset=utf-8")
            h.send_header("Content-Length", str(len(html)))
            h.end_headers()
            h.wfile.write(html)

        crm_srv, crm_port = self.start_json_server(old_crm_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            ws_dir = Path(tmp) / "workspace"
            ws_dir.mkdir(parents=True, exist_ok=True)
            srv = harness_server.HarnessServer(port=0)
            srv.settings.set_value("chat_agent", "workspace", str(ws_dir))
            srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
            srv.settings.crm_session_token = "tok_sb"
            try:
                srv.start()

                # Создаём проект прямо в legacy sandbox чтобы проверить синхронизацию
                legacy_proj = ws_dir / ".crm_agent_sandbox" / "demo_site"
                legacy_proj.mkdir(parents=True, exist_ok=True)
                (legacy_proj / "index.html").write_text("<html><body><a href='/about'>Hello Sandbox</a></body></html>", encoding="utf-8")
                (legacy_proj / "about.txt").write_text("info", encoding="utf-8")

                # 1. GET /api/ai/agent/sandbox работает автономно, даже если Агент не запущен
                req = urllib.request.Request(f"{srv.base_url()}/api/ai/agent/sandbox", headers={"X-Harness-Token": srv.token})
                with urllib.request.urlopen(req, timeout=5) as resp:
                    sb = json.loads(resp.read().decode("utf-8"))
                self.assertFalse(sb.get("agentRunning"))
                self.assertEqual(sb.get("totalProjects"), 1)
                self.assertEqual(sb.get("projectsCount"), 1)
                self.assertEqual(sb["projects"][0]["name"], "demo_site")
                self.assertGreaterEqual(sb.get("totalFiles", 0), 2)

                # 2. Preview: редирект на /demo_site/ без слеша сохраняет ?ht=... и HTML переписывается
                class NoRedirect(urllib.request.HTTPRedirectHandler):
                    def redirect_request(self, req, fp, code, msg, headers, newurl):
                        return None

                opener = urllib.request.build_opener(NoRedirect)
                req_no_slash = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent/sandbox/preview/demo_site?ht={urllib.parse.quote(srv.token)}"
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx302:
                    opener.open(req_no_slash, timeout=5)
                self.assertEqual(ctx302.exception.code, 302)
                loc = ctx302.exception.headers.get("Location") or ""
                self.assertIn("/api/ai/agent/sandbox/preview/demo_site/", loc)
                self.assertIn(f"ht={urllib.parse.quote(srv.token)}", loc)

                req_idx = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent/sandbox/preview/demo_site/?ht={urllib.parse.quote(srv.token)}"
                )
                with urllib.request.urlopen(req_idx, timeout=5) as resp:
                    html = resp.read().decode("utf-8")
                self.assertIn("Hello Sandbox", html)

                # 3. Скачивание одного файла и ZIP-архива проекта
                req_dl = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent/sandbox?download=demo_site/about.txt",
                    headers={"X-Harness-Token": srv.token},
                )
                with urllib.request.urlopen(req_dl, timeout=5) as resp:
                    self.assertEqual(resp.read(), b"info")

                # 4. Локальные стенограммы (/api/agent/transcripts при 404 CRM) и write_transcript в Sandbox
                req_tr = urllib.request.Request(
                    f"{srv.base_url()}/api/agent/transcripts",
                    data=json.dumps({"title": "Сессия 1", "content": "Текст переписки", "fileName": "s1.md"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_tr, timeout=5) as resp:
                    tr_res = json.loads(resp.read().decode("utf-8"))
                tid = tr_res["transcript"]["id"]

                with urllib.request.urlopen(
                    urllib.request.Request(f"{srv.base_url()}/api/agent/transcripts/{tid}", headers={"X-Harness-Token": srv.token}),
                    timeout=5,
                ) as resp:
                    self.assertEqual(resp.read().decode("utf-8"), "Текст переписки")

                # 5. Удаление файла из Sandbox работает автономно
                req_del = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent/sandbox",
                    data=json.dumps({"action": "delete", "path": "demo_site/about.txt"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_del, timeout=5) as resp:
                    del_res = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(del_res.get("ok"))

                # 6. stop_process при остановленном агенте и невалидном pid не падает с 500
                req_stop = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent/sandbox",
                    data=json.dumps({"action": "stop_process", "pid": "not-an-int"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx_stop:
                    urllib.request.urlopen(req_stop, timeout=5)
                self.assertEqual(ctx_stop.exception.code, 503)
            finally:
                srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_chat_rename_patch_overlay_and_error_protection_with_keepalive(self) -> None:
        import http.client

        chats_db = [{"id": 10, "title": "Старый заголовок", "updatedAt": "2026-01-01T00:00:00Z"}]

        def legacy_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            if path == "/api/ai/chats" and method == "GET":
                raw = json.dumps({"chats": chats_db}, ensure_ascii=False).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path.startswith("/api/ai/chats/") and method == "PATCH":
                # Старый CRM не поддерживает PATCH -> отдаёт 405
                raw = json.dumps({"error": "Method Not Allowed"}).encode("utf-8")
                h.send_response(405)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/api/boom-html":
                html = b"<html><body>Internal Server Error</body></html>"
                h.send_response(500)
                h.send_header("Content-Type", "text/html")
                h.send_header("Content-Length", str(len(html)))
                h.end_headers()
                h.wfile.write(html)
                return
            raw = json.dumps({"ok": True}).encode("utf-8")
            h.send_response(200)
            h.send_header("Content-Type", "application/json")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        crm_srv, crm_port = self.start_json_server(legacy_crm_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
            srv.settings.crm_session_token = "tok_keep"
            srv.settings.crm_profile = {"user": {"id": 7}}
            try:
                srv.start()
                parsed_base = urllib.parse.urlparse(srv.base_url())
                conn = http.client.HTTPConnection(parsed_base.hostname, parsed_base.port, timeout=5)

                # Несколько последовательных запросов по ОДНОМУ Keep-Alive соединению
                conn.request(
                    "PATCH",
                    "/api/ai/chats/10",
                    body=json.dumps({"title": "Мой переименованный чат"}, ensure_ascii=False).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                )
                r1 = conn.getresponse()
                d1 = json.loads(r1.read().decode("utf-8"))
                self.assertEqual(r1.status, 200)
                self.assertTrue(d1.get("localTitle"))

                # Второй запрос по тому же keep-alive сокету должен вернуть уже новое название
                conn.request("GET", "/api/ai/chats", headers={"X-Harness-Token": srv.token})
                r2 = conn.getresponse()
                d2 = json.loads(r2.read().decode("utf-8"))
                self.assertEqual(r2.status, 200)
                self.assertEqual(d2["chats"][0]["title"], "Мой переименованный чат")

                # Запрос с некорректным телом и последующий запрос на тот же keep-alive не ломают соединение
                conn.request(
                    "POST",
                    "/api/ai/agent/coach",
                    body=b"{not json",
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                )
                r3 = conn.getresponse()
                d3 = json.loads(r3.read().decode("utf-8"))
                self.assertEqual(r3.status, 400)
                self.assertIn("JSON", d3.get("error", ""))

                # HTML-500 проксируется как понятный JSON, а не пустое тело/HTML
                conn.request("GET", "/api/boom-html", headers={"X-Harness-Token": srv.token})
                r4 = conn.getresponse()
                d4 = json.loads(r4.read().decode("utf-8"))
                self.assertEqual(r4.status, 500)
                self.assertIn("HTTP 500", d4.get("error", ""))
                conn.close()
            finally:
                srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_agent_run_persists_generated_files_into_sandbox_downloads(self) -> None:
        def fake_agent_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            if path == "/health":
                raw = json.dumps({"ok": True}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/run":
                payload = json.dumps({
                    "type": "file",
                    "name": "отчёт.txt",
                    "mime": "text/plain",
                    "data": base64.b64encode("Готовый отчёт".encode("utf-8")).decode("ascii"),
                }, ensure_ascii=False)
                sse = (
                    f"event: action\ndata: {payload}\n\n"
                    'event: done\ndata: {"ok": true, "usage": {"prompt": 5, "completion": 5, "total": 10}}\n\n'
                ).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "text/event-stream; charset=utf-8")
                h.send_header("Content-Length", str(len(sse)))
                h.end_headers()
                h.wfile.write(sse)
                return

        def fake_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            if path == "/api/launcher/agent/prepare":
                resp = {"ok": True, "payload": {"settings": {"baseUrl": "https://api.openai.com/v1", "model": "gpt-4o-mini"}, "subagents": [], "routingMode": "linear"}}
            else:
                resp = {"ok": True}
            raw = json.dumps(resp).encode("utf-8")
            h.send_response(200)
            h.send_header("Content-Type", "application/json")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        ag_srv, ag_port = self.start_json_server(fake_agent_handler)
        crm_srv, crm_port = self.start_json_server(fake_crm_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            ws_dir = Path(tmp) / "ws"
            ws_dir.mkdir(parents=True, exist_ok=True)
            srv = harness_server.HarnessServer(port=0)
            srv.settings.workspace = str(ws_dir)
            srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
            srv.settings.crm_session_token = "tok_ag"
            srv._agent_port = ag_port
            try:
                srv.start()
                req = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent",
                    data=json.dumps({"messages": [{"role": "user", "content": "Сделай файл"}]}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    sse_out = resp.read().decode("utf-8")
                self.assertIn('"sandboxPath": "downloads/отчёт.txt"', sse_out)
                saved = srv._sandbox_root() / "downloads" / "отчёт.txt"
                self.assertTrue(saved.is_file())
                self.assertEqual(saved.read_text(encoding="utf-8"), "Готовый отчёт")
            finally:
                srv.shutdown()
                ag_srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_local_rag_import_folder_prefs_and_agent_params(self) -> None:
        captured_runs: List[Dict[str, Any]] = []

        def fake_agent_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            if path == "/health":
                raw = json.dumps({"ok": True}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/run":
                captured_runs.append(json.loads(body.decode("utf-8") or "{}"))
                sse = 'event: done\ndata: {"ok": true, "text": "Готово"}\n\n'.encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "text/event-stream; charset=utf-8")
                h.send_header("Content-Length", str(len(sse)))
                h.end_headers()
                h.wfile.write(sse)
                return

        def legacy_crm_404_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            raw = json.dumps({"error": "Not found"}).encode("utf-8")
            h.send_response(404)
            h.send_header("Content-Type", "application/json")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        ag_srv, ag_port = self.start_json_server(fake_agent_handler)
        crm_srv, crm_port = self.start_json_server(legacy_crm_404_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            cfg_path = Path(tmp) / "settings.json"
            os.environ["CRM_LAUNCHER_CONFIG"] = str(cfg_path)
            rag_src = Path(tmp) / "docs_src"
            rag_src.mkdir(parents=True, exist_ok=True)
            (rag_src / "manual.md").write_text("Секретный код развёртывания: KRONOS-991.\nИнструкция по запуску.", encoding="utf-8")
            (rag_src / "empty.bin").write_bytes(b"\x00\x01\x02")

            srv = harness_server.HarnessServer(port=0)
            srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
            srv.settings.crm_session_token = "tok_rag"
            srv.settings.crm_profile = {"user": {"id": 11}}
            srv._agent_port = ag_port
            srv.set_folder_picker(lambda: str(rag_src))
            try:
                srv.start()

                # 1. Импорт папки в RAG при 404 CRM переключается на локальный RAG
                req_imp = urllib.request.Request(
                    f"{srv.base_url()}/api/app/rag/import-folder",
                    data=b"{}",
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_imp, timeout=5) as resp:
                    imp_data = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(imp_data["ok"])
                self.assertTrue(imp_data["localFallback"])
                self.assertEqual(imp_data["filesIndexed"], 1)
                fid = imp_data["folder"]["id"]

                # 2. Поиск в локальной RAG папке
                req_s = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/rag/search",
                    data=json.dumps({"folderId": fid, "query": "KRONOS"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_s, timeout=5) as resp:
                    s_data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(len(s_data["hits"]), 1)
                self.assertIn("KRONOS-991", s_data["hits"][0]["text"])

                # 3. Стойкое сохранение настроек агента (включая maxSteps=0, reasoning, temperature)
                req_p = urllib.request.Request(
                    f"{srv.base_url()}/api/app/prefs",
                    data=json.dumps({
                        "harnessState": {
                            "agentSettings": {
                                "reasoning": "high",
                                "maxSteps": 0,
                                "temperature": 0.25,
                                "systemPrompt": "Отвечай кратко",
                                "contextSource": "rag",
                                "ragFolderId": fid,
                            }
                        }
                    }).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_p, timeout=5) as resp:
                    p_data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(p_data["harnessState"]["agentSettings"]["maxSteps"], 0)
                self.assertEqual(p_data["harnessState"]["agentSettings"]["reasoning"], "high")
                self.assertEqual(p_data["harnessState"]["agentSettings"]["temperature"], 0.25)

                # 4. Запуск Агента с fallback prepare передаёт params, systemPrompt, unlimited и RAG
                req_run = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent",
                    data=json.dumps({
                        "messages": [{"role": "user", "content": "Какой код KRONOS?"}],
                        "params": {"reasoning": "high", "temperature": 0.25},
                        "systemPrompt": "Отвечай кратко",
                        "maxSteps": 0,
                        "ragFolderId": fid,
                        "ragChunks": 5,
                        "githubEnabled": False,
                    }).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_run, timeout=5) as resp:
                    resp.read()

                self.assertEqual(len(captured_runs), 1)
                run_payload = captured_runs[0]
                self.assertEqual(run_payload["params"]["reasoning"], "high")
                self.assertEqual(run_payload["params"]["temperature"], 0.25)
                self.assertEqual(run_payload["systemPrompt"], "Отвечай кратко")
                self.assertEqual(run_payload["maxSteps"], 0)
                self.assertTrue(run_payload["unlimited"])
                self.assertIn("KRONOS-991", run_payload["context"]["ragContext"])

                # 5. Проверяем, что после перезапуска сервера настройки Агента не сбросились
                srv.shutdown()
                srv2 = harness_server.HarnessServer(port=0)
                try:
                    srv2.start()
                    with urllib.request.urlopen(
                        urllib.request.Request(f"{srv2.base_url()}/api/app/state", headers={"X-Harness-Token": srv2.token}),
                        timeout=5,
                    ) as resp:
                        st2 = json.loads(resp.read().decode("utf-8"))
                    ag_saved = st2["harnessState"]["agentSettings"]
                    self.assertEqual(ag_saved["maxSteps"], 0)
                    self.assertEqual(ag_saved["reasoning"], "high")
                    self.assertEqual(ag_saved["temperature"], 0.25)
                    self.assertEqual(ag_saved["systemPrompt"], "Отвечай кратко")
                finally:
                    srv2.shutdown()
            finally:
                srv.shutdown()
                ag_srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_native_system_notifications_require_explicit_opt_in(self) -> None:
        calls: List[Tuple[str, str]] = []
        with tempfile.TemporaryDirectory() as tmp:
            previous_config = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            try:
                with patch("launcher.notification_service.is_supported", return_value=True), patch(
                    "launcher.notification_service.notify",
                    side_effect=lambda title, message: calls.append((title, message)),
                ):
                    srv.start()
                    state_req = urllib.request.Request(
                        f"{srv.base_url()}/api/app/state",
                        headers={"X-Harness-Token": srv.token},
                    )
                    with urllib.request.urlopen(state_req, timeout=5) as response:
                        state = json.loads(response.read().decode("utf-8"))
                    self.assertTrue(state["nativeNotificationsAvailable"])
                    self.assertFalse(state["harnessState"].get("desktopNotificationsEnabled", False))

                    def post(path: str, payload: Dict[str, Any]) -> urllib.request.Request:
                        return urllib.request.Request(
                            f"{srv.base_url()}{path}",
                            data=json.dumps(payload).encode("utf-8"),
                            headers={
                                "X-Harness-Token": srv.token,
                                "Content-Type": "application/json",
                            },
                            method="POST",
                        )

                    with self.assertRaises(urllib.error.HTTPError) as blocked:
                        urllib.request.urlopen(
                            post("/api/app/notification", {"title": "CRM", "message": "New message"}),
                            timeout=5,
                        )
                    self.assertEqual(blocked.exception.code, 403)
                    blocked.exception.close()
                    self.assertEqual(calls, [])

                    with urllib.request.urlopen(
                        post("/api/app/prefs", {"harnessState": {"desktopNotificationsEnabled": True}}),
                        timeout=5,
                    ) as response:
                        saved = json.loads(response.read().decode("utf-8"))
                    self.assertTrue(saved["harnessState"]["desktopNotificationsEnabled"])

                    with urllib.request.urlopen(
                        post("/api/app/notification", {"title": "CRM", "message": "New message"}),
                        timeout=5,
                    ) as response:
                        self.assertTrue(json.loads(response.read().decode("utf-8"))["ok"])
                    self.assertEqual(calls, [("CRM", "New message")])
            finally:
                srv.shutdown()
                if previous_config is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = previous_config

    def test_team_ui_icons_are_centered(self) -> None:
        css_path = Path(__file__).resolve().parents[2] / "launcher" / "ui" / "styles.css"
        css = css_path.read_text(encoding="utf-8")

        def declarations_for(selector: str) -> str:
            marker = f"{selector} {{"
            start = css.find(marker)
            self.assertGreaterEqual(start, 0, f"missing CSS rule: {selector}")
            end = css.find("}", start)
            self.assertGreater(end, start, f"unterminated CSS rule: {selector}")
            return css[start + len(marker):end]

        centered_icons = (
            ".btn",
            ".team-search > span",
            ".team-search > button",
            ".team-nav-icon",
            ".team-avatar",
            ".team-chat-symbol",
            ".team-attach-btn, .team-send-btn",
        )
        for selector in centered_icons:
            with self.subTest(selector=selector):
                declarations = declarations_for(selector)
                self.assertIn("align-items: center", declarations)
                self.assertIn("justify-content: center", declarations)
        self.assertIn("align-items: center", declarations_for(".team-compose"))

    def test_local_github_fallback_and_clipboard_external(self) -> None:
        from unittest.mock import patch

        agent_calls: List[Dict[str, Any]] = []

        def fake_agent_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            payload = json.loads(body.decode("utf-8") or "{}") if body else {}
            agent_calls.append({"path": path, "body": payload})
            if path == "/health":
                raw = json.dumps({"ok": True}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/github/sync":
                raw = json.dumps({"ok": True, "synced": True, "path": "github/dev-user/app"}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/run":
                sse = 'event: done\ndata: {"ok": true, "text": "Готово"}\n\n'.encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "text/event-stream; charset=utf-8")
                h.send_header("Content-Length", str(len(sse)))
                h.end_headers()
                h.wfile.write(sse)
                return

        def crm_404(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            raw = json.dumps({"error": "Not found"}).encode("utf-8")
            h.send_response(404)
            h.send_header("Content-Type", "application/json")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        ag_srv, ag_port = self.start_json_server(fake_agent_handler)
        crm_srv, crm_port = self.start_json_server(crm_404)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
            srv.settings.crm_session_token = "tok_gh"
            srv.settings.crm_profile = {"user": {"id": 12}}
            srv._agent_port = ag_port

            def fake_gh_get(endpoint: str, token: str, timeout: float = 15.0):
                if endpoint == "/user":
                    return {"login": "dev-user", "name": "Developer", "avatar_url": ""}, {"x-oauth-scopes": "repo"}
                if endpoint.startswith("/user/repos"):
                    return [{"id": 1, "full_name": "dev-user/app", "owner": {"login": "dev-user"}, "name": "app", "default_branch": "main", "private": False}], {}
                if endpoint.startswith("/repos/dev-user/app/branches"):
                    return [{"name": "main", "protected": False, "commit": {"sha": "abc"}}, {"name": "feat/rag", "protected": False, "commit": {"sha": "def"}}], {}
                if endpoint.startswith("/repos/dev-user/app/git/trees/"):
                    return {"tree": [{"type": "blob", "path": "README.md"}, {"type": "blob", "path": "src/main.py"}]}, {}
                return {}, {}

            try:
                srv.start()
                with patch.object(harness_server.HarnessServer, "_gh_api_get", side_effect=fake_gh_get):
                    # 1. Подключение по токену (токен шифруется и не утекает в GET)
                    req_conn = urllib.request.Request(
                        f"{srv.base_url()}/api/github/connection",
                        data=json.dumps({"token": "ghp_test_token_123"}).encode("utf-8"),
                        headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req_conn, timeout=5) as resp:
                        conn_res = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(conn_res["connected"])
                    self.assertEqual(conn_res["account"]["login"], "dev-user")
                    self.assertNotIn("token", conn_res["account"])

                    # 2. Загрузка веток и сохранение выбранной ветки
                    with urllib.request.urlopen(
                        urllib.request.Request(f"{srv.base_url()}/api/github/repos/dev-user/app/branches", headers={"X-Harness-Token": srv.token}),
                        timeout=5,
                    ) as resp:
                        br_res = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual([b["name"] for b in br_res["branches"]], ["main", "feat/rag"])

                    req_patch = urllib.request.Request(
                        f"{srv.base_url()}/api/github/connection",
                        data=json.dumps({"selectedOwner": "dev-user", "selectedRepo": "app", "selectedBranch": "feat/rag", "enabled": True}).encode("utf-8"),
                        headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                        method="PATCH",
                    )
                    with urllib.request.urlopen(req_patch, timeout=5) as resp:
                        patch_res = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(patch_res["account"]["selectedBranch"], "feat/rag")

                    # 3. Синхронизация ветки передаёт токен и ветку в agent /github/sync
                    req_sync = urllib.request.Request(
                        f"{srv.base_url()}/api/github/sync",
                        data=json.dumps({"owner": "dev-user", "repo": "app", "branch": "feat/rag"}).encode("utf-8"),
                        headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req_sync, timeout=5) as resp:
                        sync_res = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(sync_res["ok"])
                    self.assertEqual(sync_res["fileCount"], 2)
                    self.assertTrue(sync_res["sandboxSynced"])
                    sync_calls = [c for c in agent_calls if c["path"] == "/github/sync"]
                    self.assertEqual(len(sync_calls), 1)
                    self.assertEqual(sync_calls[0]["body"]["branch"], "feat/rag")
                    self.assertEqual(sync_calls[0]["body"]["token"], "ghp_test_token_123")

                    # 4. Запуск Агента в режиме "GitHub ветка" (ragFolderId=0) передаёт github без RAG
                    req_run = urllib.request.Request(
                        f"{srv.base_url()}/api/ai/agent",
                        data=json.dumps({
                            "messages": [{"role": "user", "content": "Проверь ветку"}],
                            "ragFolderId": 0,
                            "githubEnabled": True,
                            "githubOwner": "dev-user",
                            "githubRepo": "app",
                            "githubBranch": "feat/rag",
                        }).encode("utf-8"),
                        headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req_run, timeout=5) as resp:
                        resp.read()
                    run_calls = [c for c in agent_calls if c["path"] == "/run"]
                    self.assertEqual(len(run_calls), 1)
                    self.assertEqual(run_calls[0]["body"]["github"]["branch"], "feat/rag")
                    self.assertEqual(run_calls[0]["body"]["github"]["repo"], "app")
                    self.assertEqual((run_calls[0]["body"].get("context") or {}).get("ragContext") or "", "")

                    # 5. Отключение GitHub
                    req_del = urllib.request.Request(
                        f"{srv.base_url()}/api/github/connection",
                        headers={"X-Harness-Token": srv.token},
                        method="DELETE",
                    )
                    with urllib.request.urlopen(req_del, timeout=5) as resp:
                        self.assertFalse(json.loads(resp.read().decode("utf-8"))["connected"])

                # 6. Буфер обмена и защита open-external
                with (
                    patch.object(harness_server, "_write_system_clipboard", return_value=True),
                    patch.object(harness_server, "_read_system_clipboard", return_value="вставлено-из-пк"),
                ):
                    req_cw = urllib.request.Request(
                        f"{srv.base_url()}/api/app/clipboard",
                        data=json.dumps({"text": "привет"}).encode("utf-8"),
                        headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req_cw, timeout=5) as resp:
                        self.assertTrue(json.loads(resp.read().decode("utf-8"))["ok"])
                    with urllib.request.urlopen(
                        urllib.request.Request(f"{srv.base_url()}/api/app/clipboard", headers={"X-Harness-Token": srv.token}),
                        timeout=5,
                    ) as resp:
                        self.assertEqual(json.loads(resp.read().decode("utf-8"))["text"], "вставлено-из-пк")

                with patch.object(harness_server.webbrowser, "open", return_value=True) as wb_open:
                    req_ok_ext = urllib.request.Request(
                        f"{srv.base_url()}/api/app/open-external",
                        data=json.dumps({"url": "https://github.com/settings/tokens/new"}).encode("utf-8"),
                        headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req_ok_ext, timeout=5) as resp:
                        self.assertTrue(json.loads(resp.read().decode("utf-8"))["ok"])
                    self.assertTrue(wb_open.called)

                    req_bad_ext = urllib.request.Request(
                        f"{srv.base_url()}/api/app/open-external",
                        data=json.dumps({"url": "https://evil.example/phish"}).encode("utf-8"),
                        headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                        method="POST",
                    )
                    with self.assertRaises(urllib.error.HTTPError) as ctx403:
                        urllib.request.urlopen(req_bad_ext, timeout=5)
                    self.assertEqual(ctx403.exception.code, 403)
            finally:
                srv.shutdown()
                ag_srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_save_file_endpoint_sandbox_fallback_and_desktop_window(self) -> None:
        from types import SimpleNamespace
        from launcher import desktop_window

        def fake_agent_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            if path == "/health":
                raw = json.dumps({"ok": True}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path.startswith("/sandbox/download"):
                # Эмулируем 400 от старого агента, когда файл лежит только в локальном downloads/
                raw = json.dumps({"error": "Файл не найден"}).encode("utf-8")
                h.send_response(400)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return

        def fake_crm_handler(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            if path == "/api/agent/file/42":
                blob = b"PNGDATA_OPERATOR"
                h.send_response(200)
                h.send_header("Content-Type", "image/png")
                h.send_header("Content-Disposition", "attachment; filename=\"screen.png\"; filename*=UTF-8''%D1%81%D0%BA%D1%80%D0%B8%D0%BD%201.png")
                h.send_header("Content-Length", str(len(blob)))
                h.end_headers()
                h.wfile.write(blob)
                return
            raw = json.dumps({"error": "Not found"}).encode("utf-8")
            h.send_response(404)
            h.send_header("Content-Type", "application/json")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        ag_srv, ag_port = self.start_json_server(fake_agent_handler)
        crm_srv, crm_port = self.start_json_server(fake_crm_handler)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            ws_dir = Path(tmp) / "ws"
            out_dir = Path(tmp) / "saved_out"
            ws_dir.mkdir(parents=True, exist_ok=True)
            out_dir.mkdir(parents=True, exist_ok=True)
            srv = harness_server.HarnessServer(port=0)
            srv.settings.workspace = str(ws_dir)
            srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
            srv.settings.crm_session_token = "tok_dl"
            srv._agent_port = ag_port

            dl_dir = srv._sandbox_root() / "downloads"
            dl_dir.mkdir(parents=True, exist_ok=True)
            (dl_dir / "отчёт.txt").write_text("Локальный файл sandbox", encoding="utf-8")

            # Создаём локальную стенограмму через API
            try:
                srv.start()
                req_tr = urllib.request.Request(
                    f"{srv.base_url()}/api/agent/transcripts",
                    data=json.dumps({"title": "Диалог 1", "fileName": "chat-1.md", "content": "# Стенограмма\nТекст"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_tr, timeout=5) as resp:
                    tr_id = json.loads(resp.read().decode("utf-8"))["transcript"]["id"]

                # 1. GET /api/ai/agent/sandbox?download=отчёт.txt проваливается в локальный downloads/ даже при HTTP 400 от агента
                with urllib.request.urlopen(
                    urllib.request.Request(
                        f"{srv.base_url()}/api/ai/agent/sandbox?download={urllib.parse.quote('отчёт.txt')}",
                        headers={"X-Harness-Token": srv.token},
                    ),
                    timeout=5,
                ) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.read().decode("utf-8"), "Локальный файл sandbox")

                # 2. POST /api/app/save-file сохраняет по sandboxPath через диалог
                saved_names: List[str] = []

                def _saver(default_name: str) -> str:
                    saved_names.append(default_name)
                    return str(out_dir / default_name)

                srv.set_file_saver(_saver)

                req_sb = urllib.request.Request(
                    f"{srv.base_url()}/api/app/save-file",
                    data=json.dumps({"sandboxPath": "отчёт.txt", "name": "отчёт.txt"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_sb, timeout=5) as resp:
                    r_sb = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(r_sb["ok"])
                self.assertEqual((out_dir / "отчёт.txt").read_text(encoding="utf-8"), "Локальный файл sandbox")

                # 3. Если в sandbox файла нет, но есть dataBase64 — сохраняется из dataBase64
                req_b64 = urllib.request.Request(
                    f"{srv.base_url()}/api/app/save-file",
                    data=json.dumps({
                        "sandboxPath": "missing_on_disk.txt",
                        "name": "fallback.txt",
                        "dataBase64": base64.b64encode(b"FROM_BASE64").decode("ascii"),
                    }).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_b64, timeout=5) as resp:
                    r_b64 = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(r_b64["ok"])
                self.assertEqual((out_dir / "fallback.txt").read_bytes(), b"FROM_BASE64")

                # 4. Скачивание локальной стенограммы по url (/api/agent/transcripts/<id>?ht=...)
                req_tr_dl = urllib.request.Request(
                    f"{srv.base_url()}/api/app/save-file",
                    data=json.dumps({"url": f"/api/agent/transcripts/{tr_id}?ht={srv.token}", "name": "chat-1.md"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_tr_dl, timeout=5) as resp:
                    r_tr = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(r_tr["ok"])
                self.assertEqual((out_dir / "chat-1.md").read_text(encoding="utf-8"), "# Стенограмма\nТекст")

                # 5. Скачивание вложения Оператора с CRM с UTF-8 именем из Content-Disposition
                req_op_dl = urllib.request.Request(
                    f"{srv.base_url()}/api/app/save-file",
                    data=json.dumps({"url": f"/api/agent/file/42?ht={srv.token}"}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_op_dl, timeout=5) as resp:
                    r_op = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(r_op["ok"])
                self.assertEqual(r_op["name"], "скрин 1.png")
                self.assertEqual((out_dir / "скрин 1.png").read_bytes(), b"PNGDATA_OPERATOR")

                # 6. Отмена пользователем в диалоге ("") возвращает cancelled=True
                srv.set_file_saver(lambda _name: "")
                req_cancel = urllib.request.Request(
                    f"{srv.base_url()}/api/app/save-file",
                    data=json.dumps({"name": "a.txt", "dataBase64": base64.b64encode(b"x").decode("ascii")}).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_cancel, timeout=5) as resp:
                    r_cancel = json.loads(resp.read().decode("utf-8"))
                self.assertFalse(r_cancel["ok"])
                self.assertTrue(r_cancel["cancelled"])

                # 7. Проверка pywebview ALLOW_DOWNLOADS и нативного save_file_dialog
                calls: List[Tuple[Any, Dict[str, Any]]] = []

                class _FakeWin:
                    def create_file_dialog(self, mode: Any, **kwargs: Any) -> str:
                        calls.append((mode, kwargs))
                        return str(out_dir / kwargs.get("save_filename", "out.bin"))

                fake_win = _FakeWin()
                fake_wv = SimpleNamespace(
                    settings={},
                    FileDialog=SimpleNamespace(SAVE=30, FOLDER=20),
                    windows=[fake_win],
                    create_window=lambda *a, **kw: fake_win,
                    start=lambda **kw: desktop_window.save_file_dialog("doc.pdf", initial_dir=str(out_dir)),
                )
                with patch.dict(sys.modules, {"webview": fake_wv}):
                    self.assertTrue(desktop_window.open_with_pywebview("http://127.0.0.1:1/", "Test"))
                self.assertTrue(fake_wv.settings.get("ALLOW_DOWNLOADS"))
                self.assertEqual(calls[0][0], 30)
                self.assertEqual(calls[0][1]["save_filename"], "doc.pdf")
            finally:
                srv.shutdown()
                ag_srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

    def test_session_images_tracker_prepare_attachments_and_streaming_scroll_ui(self) -> None:
        # 1. _SessionImagesTracker отслеживает активные и вытесненные картинки без дублей preview
        tracker = local_agent._SessionImagesTracker()
        img1 = "data:image/png;base64,AAAA1111"
        img2 = "data:image/png;base64,BBBB2222"
        tracker.register(img1, label="Вложение 1", source="Вложение пользователя", step=0, role="user")

        msgs: List[Dict[str, Any]] = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Посмотри"},
                    {"type": "image_url", "image_url": {"url": img1}},
                ],
            }
        ]
        ev1 = tracker.build_event(msgs, scope="orchestrator", step=1, vision_enabled=True, max_images_per_step=3, actor_name="Агент")
        self.assertIsNotNone(ev1)
        assert ev1 is not None
        self.assertEqual(len(ev1["images"]), 1)
        self.assertEqual(ev1["images"][0]["label"], "Вложение 1")
        self.assertEqual(ev1["images"][0].get("preview"), img1)
        self.assertEqual(ev1["evictedCount"], 0)

        # Повтор с тем же составом — не шлёт лишний SSE кадр
        ev_same = tracker.build_event(msgs, scope="orchestrator", step=1, vision_enabled=True, max_images_per_step=3, actor_name="Агент")
        self.assertIsNone(ev_same)

        # На шаге 2 img1 вытесняется новым скриншотом img2
        local_agent._strip_old_images(msgs, keep_last_n=0)
        tracker.register(img2, label="Браузер (browse_project)", source="browse_project", step=2, role="tool")
        msgs.append({"role": "user", "content": [{"type": "text", "text": "Скрин"}, {"type": "image_url", "image_url": {"url": img2}}]})
        ev2 = tracker.build_event(msgs, scope="orchestrator", step=2, vision_enabled=True, max_images_per_step=3, actor_name="Агент")
        self.assertIsNotNone(ev2)
        assert ev2 is not None
        self.assertEqual(len(ev2["images"]), 1)
        self.assertEqual(ev2["images"][0]["label"], "Браузер (browse_project)")
        self.assertEqual(ev2["images"][0].get("preview"), img2)
        self.assertEqual(ev2["evictedCount"], 1)
        self.assertEqual(ev2["evicted"][0]["label"], "Вложение 1")
        self.assertNotIn("preview", ev2["evicted"][0])  # preview уже был отправлен ранее

        # При отключении vision на шаге 2 активных становится 0
        local_agent._strip_old_images(msgs, keep_last_n=0)
        ev3 = tracker.build_event(msgs, scope="orchestrator", step=2, vision_enabled=False, max_images_per_step=3, actor_name="Агент")
        self.assertIsNotNone(ev3)
        assert ev3 is not None
        self.assertFalse(ev3["visionEnabled"])
        self.assertEqual(len(ev3["images"]), 0)
        self.assertEqual(ev3["evictedCount"], 2)

        # 2. _fallback_prepare_agent сохраняет attachments, а /api/ai/agent прокидывает active_images SSE
        def crm_ok(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            raw = json.dumps({"ok": True}).encode("utf-8")
            if path == "/api/ai/settings":
                raw = json.dumps({"settings": {"baseUrl": "https://api.openai.com/v1", "model": "gpt-4o"}}).encode("utf-8")
            elif path == "/api/launcher/agent/prepare":
                h.send_response(404)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", "2")
                h.end_headers()
                h.wfile.write(b"{}")
                return
            h.send_response(200)
            h.send_header("Content-Type", "application/json")
            h.send_header("Content-Length", str(len(raw)))
            h.end_headers()
            h.wfile.write(raw)

        seen_agent_run: List[Dict[str, Any]] = []

        def fake_agent(h: BaseHTTPRequestHandler, method: str, path: str, body: bytes) -> None:
            if path == "/health":
                raw = json.dumps({"ok": True, "workspace": "."}).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                h.wfile.write(raw)
                return
            if path == "/run":
                seen_agent_run.append(json.loads(body.decode("utf-8")))
                sse_body = (
                    f"event: active_images\ndata: {json.dumps(ev1, ensure_ascii=False)}\n\n"
                    f"event: done\ndata: {json.dumps({'text': 'Готово'})}\n\n"
                ).encode("utf-8")
                h.send_response(200)
                h.send_header("Content-Type", "text/event-stream; charset=utf-8")
                h.send_header("Content-Length", str(len(sse_body)))
                h.end_headers()
                h.wfile.write(sse_body)
                return
            h.send_response(404)
            h.end_headers()

        crm_srv, crm_port = self.start_json_server(crm_ok)
        ag_srv, ag_port = self.start_json_server(fake_agent)
        with tempfile.TemporaryDirectory() as tmp:
            prev_cfg = os.environ.get("CRM_LAUNCHER_CONFIG")
            os.environ["CRM_LAUNCHER_CONFIG"] = str(Path(tmp) / "settings.json")
            srv = harness_server.HarnessServer(port=0)
            try:
                srv.start()
                srv.settings.crm_url = f"http://127.0.0.1:{crm_port}"
                srv.settings.crm_session_token = "tok_img_test"
                srv._agent_port = ag_port

                prep = srv._fallback_prepare_agent({
                    "messages": [{"role": "user", "content": "Проверь скрин"}],
                    "attachments": [{"name": "screen.png", "image": img1, "note": ""}],
                })
                self.assertEqual(len(prep["payload"]["attachments"]), 1)
                self.assertEqual(prep["payload"]["attachments"][0]["image"], img1)

                req = urllib.request.Request(
                    f"{srv.base_url()}/api/ai/agent",
                    data=json.dumps({
                        "messages": [{"role": "user", "content": "Проверь скрин"}],
                        "attachments": [{"name": "screen.png", "image": img1}],
                    }).encode("utf-8"),
                    headers={"X-Harness-Token": srv.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    sse_text = resp.read().decode("utf-8")
                self.assertIn("event: active_images", sse_text)
                self.assertIn("Вложение 1", sse_text)
                self.assertEqual(seen_agent_run[0]["attachments"][0]["image"], img1)
            finally:
                srv.shutdown()
                ag_srv.shutdown()
                crm_srv.shutdown()
                if prev_cfg is None:
                    os.environ.pop("CRM_LAUNCHER_CONFIG", None)
                else:
                    os.environ["CRM_LAUNCHER_CONFIG"] = prev_cfg

        # 3. Проверка инвариантов UI для скролла раздумий и отображения активных картинок
        ui_dir = REPO_ROOT / "launcher" / "ui"
        css_txt = (ui_dir / "styles.css").read_text(encoding="utf-8")
        app_txt = (ui_dir / "app.js").read_text(encoding="utf-8")
        ag_txt = (ui_dir / "tab_agent.js").read_text(encoding="utf-8")
        chat_txt = (ui_dir / "tab_chat.js").read_text(encoding="utf-8")
        self.assertIn("overscroll-behavior: contain", css_txt)
        self.assertIn("overflow-anchor: none", css_txt)
        for fn in ("captureReasoningScroll", "bindAndRestoreReasoningScroll", "syncReasoningBodyScroll", "openImageModal"):
            self.assertIn(fn, app_txt)
        self.assertIn("updateAgentStreamingInPlace", ag_txt)
        self.assertIn("ag-session-images-bar", ag_txt)
        self.assertIn('ev === "active_images"', ag_txt)
        self.assertIn("updateChatStreamingInPlace", chat_txt)
        self.assertIn("chat-session-images-bar", chat_txt)


if __name__ == "__main__":
    unittest.main()
