from __future__ import annotations

import threading
import time
import unittest
from unittest import mock

import agent as agent_mod
import browser_inspector


class ManualCaptchaFlowTests(unittest.TestCase):
    def tearDown(self) -> None:
        with agent_mod.CAPTCHA_LOCK:
            agent_mod.PENDING_CAPTCHAS.clear()

    def test_manual_browser_click_is_bounded_and_dispatched_as_pointer_events(self) -> None:
        cdp = mock.MagicMock()
        cdp._ws.closed = False
        cdp._thread = None
        cdp.evaluate.return_value = {"width": 800, "height": 600}
        session = browser_inspector.BrowserSession(cdp=cdp, width=800, height=600)

        session.dispatch_manual_action({"action": "click", "x": 120, "y": 90})
        self.assertEqual(
            [call.args[0] for call in cdp.call.call_args_list],
            ["Input.dispatchMouseEvent"] * 3,
        )
        self.assertEqual(cdp.call.call_args_list[1].args[1]["type"], "mousePressed")
        self.assertEqual(cdp.call.call_args_list[1].args[1]["x"], 120)

        with self.assertRaises(browser_inspector.BrowserError):
            session.dispatch_manual_action({"action": "click", "x": 900, "y": 90})
        with self.assertRaises(browser_inspector.BrowserError):
            session.dispatch_manual_action({"action": "evaluate", "script": "window.location='…'"})

    def test_captcha_action_is_bound_to_owner_and_manual_completion_resumes_waiter(self) -> None:
        challenge_id = "opaque-captcha-id"
        resumed = threading.Event()
        entry = {
            "event": resumed,
            "result": None,
            "owner_user_id": 42,
            "session": browser_inspector.BrowserSession(),
            "action_lock": threading.Lock(),
            "expires_at": time.monotonic() + 60,
        }
        session = entry["session"]
        session.is_alive = lambda: True  # type: ignore[method-assign]
        session.detect_human_challenge = lambda: {"required": False}  # type: ignore[method-assign]
        with agent_mod.CAPTCHA_LOCK:
            agent_mod.PENDING_CAPTCHAS[challenge_id] = entry

        handler = object.__new__(agent_mod.Handler)
        response: list[tuple[int, dict]] = []
        handler._read_json = lambda: {"challengeId": challenge_id, "action": "complete", "ownerUserId": 42}  # type: ignore[method-assign]
        handler._json = lambda status, payload: response.append((status, payload))  # type: ignore[method-assign]

        handler._handle_captcha_action()
        self.assertEqual(response[0][0], 200)
        self.assertTrue(response[0][1]["completed"])
        self.assertTrue(resumed.is_set())
        self.assertEqual(entry["result"]["completed"], True)

    def test_captcha_action_rejects_another_user(self) -> None:
        challenge_id = "owned-captcha-id"
        entry = {
            "event": threading.Event(),
            "result": None,
            "owner_user_id": 42,
            "session": browser_inspector.BrowserSession(),
            "action_lock": threading.Lock(),
            "expires_at": time.monotonic() + 60,
        }
        with agent_mod.CAPTCHA_LOCK:
            agent_mod.PENDING_CAPTCHAS[challenge_id] = entry
        handler = object.__new__(agent_mod.Handler)
        response: list[tuple[int, dict]] = []
        handler._read_json = lambda: {"challengeId": challenge_id, "action": "cancel", "ownerUserId": 99}  # type: ignore[method-assign]
        handler._json = lambda status, payload: response.append((status, payload))  # type: ignore[method-assign]

        handler._handle_captcha_action()
        self.assertEqual(response[0][0], 403)
        self.assertFalse(entry["event"].is_set())


if __name__ == "__main__":
    unittest.main()
