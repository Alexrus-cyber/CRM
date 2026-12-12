"""Run with python -m unittest agent.tests.test_launcher_chat_switch (Playwright + Edge)."""
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlsplit

from launcher.harness_server import HarnessServer

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None


def respond(route, history):
    path = urlsplit(route.request.url).path
    if path == "/api/app/extract-file":
        return route.continue_()
    payload = {}
    if path == "/api/app/state":
        payload = {"authenticated": True, "profile": {"user": {
            "id": 1, "name": "Tester", "canUseAgent": True,
        }}, "harnessState": {"activeTab": "agent"}}
    elif path == "/api/agent/conversations":
        payload = {"conversations": [{"id": 1, "title": "First"}, {"id": 2, "title": "Second"}]}
    elif path == "/api/agent/conversations/1/messages":
        history.append(route.request.post_data_json)
    elif path == "/api/agent/conversations/1":
        payload = {"messages": history}
    elif path == "/api/agent/conversations/2":
        payload = {"messages": [{"role": "user", "content": "other chat"},
                                {"role": "assistant", "content": "other answer", "reasoning": "other reasoning"}]}
    route.fulfill(json=payload)


def drop(page, selector, names):
    page.eval_on_selector(selector, """(el, names) => {
        const dt = new DataTransfer();
        for (const name of names) dt.items.add(new File(["hello"], name, {type:"text/plain"}));
        for (const type of ["dragover", "drop"]) {
            const event = new DragEvent(type, {dataTransfer:dt, bubbles:true, cancelable:true});
            if (el.dispatchEvent(event)) throw Error("Unhandled " + type);
        }
    }""", names)


@unittest.skipUnless(sync_playwright, "Requires Playwright and Edge")
class LauncherChatSwitch(unittest.TestCase):
    def test_stream_and_file_drop(self):
        with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
            server = HarnessServer(settings_path=Path(tmp) / "demo.json")
            server.start()
            try:
                browser = pw.chromium.launch(channel="msedge", headless=True)
                page = browser.new_page()
                page.set_default_timeout(6000)
                history = []
                page.route("**/api/**", lambda route: respond(route, history))
                page.add_init_script(r"""
                    const realFetch = window.fetch;
                    window.fetch = (url, opts) => {
                        if (url !== "/api/ai/agent" || opts?.method !== "POST") return realFetch(url, opts);
                        return Promise.resolve(new Response(new ReadableStream({
                            start(controller) {
                                window.finishAgent = () => controller.close();
                                window.emitAgent = (event, data) => controller.enqueue(
                                    new TextEncoder().encode("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"));
                            }
                        })));
                    };
                """)
                page.goto(server.entry_url())
                page.click('[data-ag-conv="1"]')
                page.wait_for_selector('[data-ag-conv="1"].active')
                drop(page, "#ag-messages", ["one.txt", "two.txt"])
                page.wait_for_selector("#ag-att-chips .att-chip:nth-child(2)")
                page.fill("#ag-input", "my question")
                page.click("#ag-send-btn")
                page.wait_for_function("!!window.emitAgent")
                page.evaluate("""() => {
                    emitAgent("reasoning", {delta:"first part"});
                    emitAgent("text", {delta:"answer so far"});
                    emitAgent("active_images", {images:[{id:"a", label:"preview",
                      preview:"data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="}],
                      evicted:[{id:"b"}], evictedCount:4});
                }""")
                bar = page.locator("#ag-session-images-bar")
                bar.locator("img").wait_for()
                page.click('[data-ag-conv="2"]')
                page.wait_for_selector('[data-ag-conv="2"].active')
                page.fill("#ag-input", "separate draft")
                page.evaluate("""() => {
                    emitAgent("reasoning", {delta:" second part"});
                    emitAgent("text", {delta:" continued"});
                    emitAgent("active_images", {images:[{id:"a"}], evicted:[{id:"b"}], evictedCount:4});
                }""")
                self.assertTrue(bar.is_hidden())
                self.assertNotIn("continued", page.text_content("#ag-messages"))
                page.click('[data-ag-conv="1"]')
                page.wait_for_selector('[data-ag-conv="1"].active')
                self.assertIn("first part second part", page.text_content("#ag-messages"))
                self.assertIn("answer so far continued", page.text_content("#ag-messages"))
                self.assertEqual(page.input_value("#ag-input"), "")
                self.assertEqual(bar.locator("img").count(), 1)
                bar.locator("[data-toggle-si-grid]").click()
                self.assertEqual(bar.locator("img").count(), 0)
                self.assertIn("Активных: 1", bar.inner_text())
                self.assertIn("Скрытых: 4", bar.inner_text())
                page.click('[data-ag-conv="2"]')
                page.wait_for_selector('[data-ag-conv="2"].active')
                self.assertEqual(page.input_value("#ag-input"), "separate draft")
                page.evaluate("window.finishAgent()")
                page.wait_for_selector("#ag-send-btn:enabled")
                page.click('[data-ag-conv="1"]')
                page.wait_for_selector('[data-ag-conv="1"].active')
                bar.locator("[data-toggle-si-grid]").click()
                bar.locator("img").wait_for()
                self.assertIn("answer so far continued", page.text_content("#ag-messages"))
                page.click('[data-main-tab="chat"]')
                drop(page, "#chat-input", ["model.txt"])
                page.wait_for_selector("#chat-att-chips .att-chip")
                page.click('[data-main-tab="team"]')
                page.wait_for_selector("#team-attach")
                drop(page, "#team-attach", ["team.txt"])
                self.assertIn("team.txt", page.inner_text("#team-file-preview"))
                browser.close()
            finally:
                server.shutdown()
