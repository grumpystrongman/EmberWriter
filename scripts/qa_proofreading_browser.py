"""Browser acceptance on a synthetic library using the installed Pinokio launcher.
Run with Python that has Playwright; the app must have a same-origin frontend build.
No actual Pinokio library or running server is modified.
"""
import argparse
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--launcher", required=True, type=Path)
    parser.add_argument("--app", required=True, type=Path)
    parser.add_argument("--python", required=True, type=Path)
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    # Keep the fixture separate from the installed demo and personal data.
    root = Path(tempfile.mkdtemp(prefix="ember-pinokio-proofreading-"))
    (root / ".installed").touch()
    server = """
import pathlib,sys
root,launcher,candidate,port=sys.argv[1:]
sys.path.insert(0,launcher)
import manage,serve
manage.ROOT=serve.ROOT=pathlib.Path(root)
manage.APP=serve.APP=pathlib.Path(candidate)
app=serve.create_app(mode="demo")
from app import storage
project=storage.create_project("Proofreading QA")
storage.save_text(project["slug"],"manuscript/chapter-001.md","This is a **definately** wrong spelling. The cat sat on teh mat.\\n\\nA second paragraph.")
storage.save_studio_state(project["slug"],{"studio_mode":"scene","prompt":"Write a mystery.","output":"The cat sat on teh mat.","scene_brief":"","scratchpad":"","title":"QA","destination":"studio","delivery_scope":"full_scene","updated_at":""})
import uvicorn
uvicorn.run(app,host="127.0.0.1",port=int(port))
"""
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    with (root / "server.log").open("w", encoding="utf-8") as log:
        proc = subprocess.Popen(
            [str(args.python.resolve()), "-c", server, str(root), str(args.launcher.resolve()), str(args.app.resolve()), str(port)],
            env=env, stdout=log, stderr=log,
        )
        try:
            for _ in range(100):
                try:
                    with urllib.request.urlopen(url + "/api/health", timeout=1) as response:
                        assert response.headers.get("X-Ember-Workspace") == "demo"
                    break
                except OSError:
                    if proc.poll() is not None:
                        raise RuntimeError(f"Pinokio launcher failed: {root / 'server.log'}") from None
                    time.sleep(.2)
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(headless=True, args=["--disable-features=SpellCheck"])
                page = browser.new_page(viewport={"width": 1600, "height": 1100})
                page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url) or route.request.url.startswith("blob:") else route.abort())
                page.goto(url, wait_until="domcontentloaded")
                page.get_by_text("Proofreading QA", exact=True).first.click(timeout=15000)
                editor = page.locator(".prose-editor")
                expect(editor).to_contain_text("definately", timeout=15000)
                if args.baseline:
                    abc = page.locator(".editor-toolbar button[title='Browser spelling suggestions']")
                    before = editor.get_attribute("spellcheck")
                    abc.click()
                    assert editor.get_attribute("spellcheck") != before
                    assert page.get_by_role("region", name="Spelling and grammar").count() == 0
                    print("BASELINE_REPRODUCED: ABC only toggles native spellcheck; no correction panel.")
                    browser.close()
                    return
                page.get_by_role("button", name="ABC Spelling & Grammar").click()
                panel = page.get_by_role("region", name="Spelling and grammar")
                page.get_by_label("Browser spelling underlines (if supported)").uncheck()
                expect(editor).to_have_attribute("spellcheck", "false")
                def check():
                    panel.get_by_role("button", name="Check draft", exact=True).click()
                    expect(panel.locator("article").first).to_be_visible(timeout=30000)
                check()
                page.screenshot(path=str(root / "01-manuscript-spelling.png"))
                panel.locator("article").filter(has_text="definately").first.get_by_role("button", name="definitely", exact=True).click()
                expect(editor.locator("strong")).to_have_text("definitely")
                page.screenshot(path=str(root / "02-correction-applied.png"))
                page.locator(".editor-toolbar button[title='Undo']").click()
                expect(editor.locator("strong")).to_have_text("definately")
                page.locator(".editor-toolbar button[title='Redo']").click()
                expect(editor.locator("strong")).to_have_text("definitely")
                expect(editor).to_contain_text("The cat sat on teh")
                check()
                # Stale suggestions must not change text after an author edit.
                editor.click()
                page.keyboard.press("End")
                page.keyboard.type(" New text.")
                expect(panel.get_by_role("status")).to_contain_text("Draft changed", timeout=10000)
                check()
                panel.locator("article").filter(has_text="teh").first.get_by_role("button", name="the", exact=True).click()
                expect(editor).to_contain_text("The cat sat on the")
                # Studio's draft uses the same offline engine.
                page.locator('.workspace-nav button[title^="Studio"]').click(timeout=15000)
                draft = page.get_by_label("Studio Working Draft")
                expect(draft).to_have_value("The cat sat on teh mat.", timeout=15000)
                page.get_by_role("button", name="Spelling & Grammar", exact=True).click()
                panel = page.locator(".ai-studio-output").get_by_role("region", name="Spelling and grammar")
                check()
                panel.scroll_into_view_if_needed()
                page.screenshot(path=str(root / "03-studio-spelling.png"))
                panel.locator("article").filter(has_text="teh").first.get_by_role("button", name="the", exact=True).click()
                expect(draft).to_have_value("The cat sat on the mat.")
                draft.fill("A definately misspelled word.")
                check()
                panel.locator("article").filter(has_text="definately").first.get_by_role("button", name="Add to dictionary", exact=True).click()
                panel.get_by_role("button", name="Check draft", exact=True).click()
                expect(panel.get_by_role("status")).not_to_have_text("Checking spelling and grammar locally...", timeout=30000)
                assert panel.locator("article").filter(has_text="definately").count() == 0
                panel.get_by_label("Proofreading language").select_option("British")
                assert page.evaluate("localStorage.getItem('emberwriter.proofreading.dialect')") == "British"
                assert "definately" in page.evaluate("JSON.parse(localStorage.getItem('emberwriter.proofreading.dictionary'))")
                page.screenshot(path=str(root / "proofreading.png"))
                print("PINOKIO_PROOFREADING_PASS: native spellcheck disabled; correction, bold preservation, stale guard, Studio, dictionary.")
                print(f"Synthetic fixture and screenshot: {root}")
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)


if __name__ == "__main__":
    main()
