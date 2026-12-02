"""app.py - Flask server for the HCI face-login prototype (Basic vs Guided).

Run:  python app.py --models ~/face-verifier/models
Then open the facilitator link it prints. Participants use the shared link (/ or /join).

The browser sends camera frames as JPEG to /api/*. Frames are processed in
memory and never written to disk. Only enrollment embeddings (data/faces/,
mode 600) and the study log (data/study_log.csv, no images) are stored.
"""
import argparse
import csv
import hmac
import secrets
import threading
import time
from pathlib import Path

from flask import Flask, abort, jsonify, redirect, request, send_file, send_from_directory

from face_engine import MATCH_THRESHOLD, SAMPLES, FaceEngine

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
LOG_FILE = DATA / "study_log.csv"
LOG_FIELDS = ["server_time", "client_ms", "pid", "mode", "screen", "event", "detail"]
# Who took part: anonymous check-in (code, version, time). No names or roll numbers are collected.
PART_FILE = DATA / "participants.csv"
PART_FIELDS = ["server_time", "pid", "mode"]

# Demo account for the password route. Never a real university account.
DEMO_ID, DEMO_PASSWORD = "DEMO-001", "demo1234"

app = Flask(__name__, static_folder="static")
app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024     # 2 MB per request is plenty for one JPEG
engine = None


@app.after_request
def no_cache(resp):
    """Never let the browser or Cloudflare's tunnel keep an old copy of a page or script.
    (An old app.js with a new index.html breaks the screens in confusing ways.)"""
    resp.headers["Cache-Control"] = "no-store"
    return resp


ADMIN_KEY = ""       # set in main(); guards facilitator-only pages
log_lock = threading.Lock()


def pid_arg():
    try:
        return FaceEngine.check_pid(request.args.get("pid", ""))
    except ValueError:
        abort(400, "bad participant id")


def require_key():
    """Facilitator-only routes need ?key=... (the app may be reachable through a tunnel)."""
    given = request.args.get("key", "") or request.headers.get("X-Admin-Key", "")
    if not hmac.compare_digest(given.encode(), ADMIN_KEY.encode()):
        abort(403, "facilitator key required")


def frame():
    try:
        return FaceEngine.decode(request.get_data())
    except ValueError:
        abort(400, "bad image")


# ---------- pages ----------
@app.get("/")
def index():
    # A plain link with no participant code (e.g. just the tunnel address) goes to the
    # study menu, where people choose Version 1 (Basic) or Version 2 (Guided).
    if not request.args.get("pid"):
        return redirect("/join")
    return send_from_directory(app.static_folder, "index.html")


@app.get("/start")
def start():
    """Participant's study menu: Version 1 (Basic) and Version 2 (Guided)."""
    return send_from_directory(app.static_folder, "start.html")


@app.get("/join")
def join():
    """One shared link for everyone: gives each new visitor the next participant code
    (P01, P02, ...) and sends them to their study menu, where they open Version 1 and Version 2."""
    counter = DATA / "next_id.txt"
    with log_lock:
        n = int(counter.read_text() or 0) + 1 if counter.exists() else 1
        counter.write_text(str(n))
    code = f"P{n:02d}-{secrets.token_hex(2)}"     # random part: nobody can guess another's code
    return redirect(f"/start?p={code}&fail=1")


@app.get("/setup")
def setup():
    require_key()
    return send_from_directory(app.static_folder, "setup.html")


# ---------- face API ----------
@app.post("/api/analyze")
def analyze():
    info, _ = engine.analyze(frame())
    return jsonify(info)


@app.post("/api/enroll")
def enroll():
    strict = request.args.get("strict") == "1"
    info = engine.enroll_frame(pid_arg(), frame(), strict)
    info["target"] = SAMPLES
    return jsonify(info)


@app.post("/api/enroll/reset")
def enroll_reset():
    engine.reset_enrollment(pid_arg())
    return jsonify({"ok": True})


@app.post("/api/verify")
def verify():
    info = engine.verify_frame(pid_arg(), frame())
    info["threshold"] = MATCH_THRESHOLD
    return jsonify(info)


@app.get("/api/status")
def status():
    return jsonify(engine.status(pid_arg()))


@app.post("/api/delete")
def delete():
    return jsonify({"deleted": engine.delete(pid_arg())})


@app.post("/api/delete_all")
def delete_all():
    require_key()
    return jsonify({"deleted_files": engine.delete_all()})


@app.post("/api/password")
def password():
    body = request.get_json(silent=True) or {}
    ok = body.get("id", "").strip().upper() == DEMO_ID and body.get("password") == DEMO_PASSWORD
    return jsonify({"ok": ok})


# ---------- study check-in (anonymous) ----------
@app.post("/api/participant")
def participant():
    pid = pid_arg()
    body = request.get_json(silent=True) or {}
    if body.get("consent") is not True:
        abort(400, "consent is required")
    row = {"server_time": time.strftime("%Y-%m-%d %H:%M:%S"), "pid": pid,
           "mode": "basic" if body.get("mode") == "basic" else "guided"}
    with log_lock:
        new = not PART_FILE.exists()
        with open(PART_FILE, "a", newline="") as f:
            w = csv.DictWriter(f, fieldnames=PART_FIELDS)
            if new:
                w.writeheader()
            w.writerow(row)
    return jsonify({"ok": True})


@app.get("/api/participants.csv")
def participants_download():
    require_key()
    if not PART_FILE.exists():
        abort(404, "no participants yet")
    return send_file(PART_FILE, mimetype="text/csv", as_attachment=True,
                     download_name="participants.csv")


# ---------- study log ----------
@app.post("/api/log")
def log_event():
    body = request.get_json(silent=True) or {}
    row = {k: str(body.get(k, ""))[:300] for k in LOG_FIELDS}
    row["server_time"] = time.strftime("%Y-%m-%d %H:%M:%S")
    with log_lock:
        new = not LOG_FILE.exists()
        with open(LOG_FILE, "a", newline="") as f:
            w = csv.DictWriter(f, fieldnames=LOG_FIELDS)
            if new:
                w.writeheader()
            w.writerow(row)
    return jsonify({"ok": True})


@app.get("/api/log.csv")
def log_download():
    require_key()
    if not LOG_FILE.exists():
        abort(404, "no log yet")
    return send_file(LOG_FILE, mimetype="text/csv", as_attachment=True,
                     download_name="study_log.csv")


def main():
    global engine, ADMIN_KEY
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", default=str(Path.home() / "face-verifier" / "models"),
                    help="folder with yunet.onnx and sface.onnx")
    ap.add_argument("--port", type=int, default=5000)
    ap.add_argument("--key", default="", help="facilitator key (random if not given)")
    args = ap.parse_args()
    models = Path(args.models).expanduser()
    for name in ("yunet.onnx", "sface.onnx"):
        if not (models / name).exists():
            raise SystemExit(f"Missing model: {models / name}")
    DATA.mkdir(exist_ok=True)
    engine = FaceEngine(models, DATA)
    ADMIN_KEY = args.key or secrets.token_urlsafe(9)
    print(f"Facilitator page: http://127.0.0.1:{args.port}/setup?key={ADMIN_KEY}")
    print("Keep this key private. Participants use the shared link: http://127.0.0.1:%d/join" % args.port)
    # 127.0.0.1 only: the camera page must be on localhost (browsers allow
    # camera access on localhost without HTTPS), and nobody else on the network can reach it.
    app.run(host="127.0.0.1", port=args.port, threaded=True)


if __name__ == "__main__":
    main()
