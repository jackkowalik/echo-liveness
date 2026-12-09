"""Dev server: serves the page and saves runs uploaded from the phone.

    python server.py            # http://127.0.0.1:8000
    cloudflared tunnel --url http://127.0.0.1:8000   # gives an https link for the phone

Uploads land in runs/<YYYY-MM-DD>/NNN_<kind>_<label>.json. Not used by GitHub Pages;
the page only uploads when /api/ping answers.
"""
import datetime
import http.server
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent
RUNS = ROOT / "runs"
MAX_BODY = 25 * 1024 * 1024
PORT = 8000


def safe(s, default):
    s = re.sub(r"[^A-Za-z0-9_-]+", "_", str(s or "")).strip("_")[:40]
    return s or default


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def end_headers(self):
        # phone should always get the latest code on refresh
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/ping":
            return self.reply(200, {"ok": True})
        if self.path.startswith("/runs"):
            return self.reply(403, {"error": "not served"})
        return super().do_GET()

    def do_POST(self):
        if self.path != "/api/upload":
            return self.reply(404, {"error": "not found"})
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BODY:
            return self.reply(413, {"error": "bad size"})
        try:
            data = json.loads(self.rfile.read(n))
        except ValueError:
            return self.reply(400, {"error": "bad json"})
        day = RUNS / datetime.date.today().isoformat()
        day.mkdir(parents=True, exist_ok=True)
        num = len(list(day.glob("*.json"))) + 1
        name = f"{num:03d}_{safe(data.get('kind'), 'run')}_{safe(data.get('label'), 'unlabeled')}.json"
        (day / name).write_text(json.dumps(data))
        print(f"saved {day.name}/{name}  call={data.get('call')}  metrics={data.get('metrics')}", flush=True)
        return self.reply(200, {"saved": name})

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            return
        super().log_message(fmt, *args)


if __name__ == "__main__":
    print(f"serving {ROOT} on http://127.0.0.1:{PORT}", flush=True)
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
