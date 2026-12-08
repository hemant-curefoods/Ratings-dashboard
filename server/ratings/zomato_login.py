"""
One-time manual Zomato partner login for Ratings & Insights — the karan account
(zomato_karan_username in .env). Separate from the Timing tab's santhosh login
(server/timing/zomato_login.py) and never touches it.

  public/zomato_store_time/venv/bin/python server/ratings/zomato_login.py

Log in with "Continue with Email" + the one-time code in the browser that opens
(2-step verification is on, so a human has to do it) and wait for the partner
dashboard — the script detects the login by itself. Saves the cookies into server/ratings/sessions/ —
gitignored, it holds a live session — then imports them into the database
(importZomatoSession.js). Re-run this only when the session has expired.
"""

import json
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ZOMATO_BASE = "https://www.zomato.com"
OUT_DIR = Path(__file__).parent / "sessions"
ENV_FILE = Path(__file__).parents[2] / ".env"


def expected_email() -> str:
    if not ENV_FILE.exists():
        return ""
    for line in ENV_FILE.read_text().splitlines():
        if line.strip().lower().startswith("zomato_karan_username="):
            return line.split("=", 1)[1].strip().strip('"').strip("'").lower()
    return ""


def main():
    OUT_DIR.mkdir(exist_ok=True)

    print("Opening browser for the karan Zomato login…")
    with sync_playwright() as p:
        browser = p.firefox.launch(headless=False)
        ctx = browser.new_context()
        page = ctx.new_page()
        page.goto(f"{ZOMATO_BASE}/partners/login")

        expected = expected_email()
        print("\n" + "=" * 60)
        print(f"1. Click 'Continue with Email' (NOT 'Sign in with Google'), enter")
        print(f"   {expected or 'the zomato_karan_username account'} and the one-time code Zomato emails to it")
        print("2. Wait for the Zomato partner dashboard to fully load — this script notices on its own")
        print("=" * 60 + "\n")

        # Polls instead of waiting for Enter, so it also works when started in the background.
        # Don't save until Zomato itself confirms the right account is logged in.
        # Asks with the browser context's cookies rather than from inside the page, so a page
        # that's mid-navigation (or a popup/new tab the login opened) can't hide the login.
        deadline = time.time() + 30 * 60
        warned = None
        while True:
            if time.time() > deadline:
                raise SystemExit("Gave up after 30 minutes without a karan login — nothing saved.")
            time.sleep(4)
            try:
                user = ctx.request.get(f"{ZOMATO_BASE}/restaurant-onboard-diy/check-auth").json()
            except Exception as e:
                if "closed" in str(e).lower():
                    raise SystemExit("The browser window was closed before the login finished — nothing saved.")
                continue
            if not user.get("loggedIn"):
                continue
            email = (user.get("userEmail") or "").lower()
            if expected and email != expected:
                if warned != email:
                    print(f"Logged in as {email}, but expected {expected} — log out and log in with the karan account.")
                    warned = email
                continue
            print(f"Logged in as {email} — Zomato user {user.get('userId')} ({user.get('userName')}).")
            time.sleep(3)  # let the dashboard finish setting its cookies
            break

        cookies = [
            {"name": c["name"], "value": c["value"], "domain": c["domain"], "path": c["path"],
             "expires": c.get("expires", -1)}
            for c in ctx.cookies()
        ]
        browser.close()

    (OUT_DIR / "zomato_karan_cookies.json").write_text(json.dumps(cookies, indent=2))
    print(f"\nSaved {len(cookies)} cookies → {OUT_DIR}")

    # Push the session into the database so the server (not just this Mac) uses it.
    print("Importing session into the database…")
    subprocess.run(["node", "--env-file=.env", str(Path(__file__).parent / "importZomatoSession.js")],
                   cwd=Path(__file__).parents[2], check=False)


if __name__ == "__main__":
    main()
