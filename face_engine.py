"""face_engine.py - face analysis for the HCI face-login prototype.

Same pipeline as face-verifier: YuNet (detect) -> alignCrop -> SFace (128-number
embedding) -> cosine similarity with the enrolled embeddings.

Extra for the HCI study: analyze() explains WHY a frame is not usable
(no face, too dark, off-centre, ...) so the Guided interface can tell the user
what to do. Images are never saved; only embeddings (enrollment) are written.
"""
import os
import re
import threading
from pathlib import Path

import cv2
import numpy as np

# ---- Tunable settings (inference settings, not learned parameters) ----------
DETECT_SCORE = 0.9        # YuNet confidence needed to count a face
MATCH_THRESHOLD = 0.363   # OpenCV Zoo default for SFace cosine. NOT calibrated for this camera.
DARK_LEVEL = 70           # mean grey level (0-255) of the face box below this = "too dark"
FRAME_DARK_LEVEL = 45     # whole-frame mean below this with no face = "too dark"
MIN_FACE_WIDTH = 0.18     # face width / frame width below this = "too far"
MAX_FACE_WIDTH = 0.55     # above this = "too close"
CENTRE_BAND = (0.36, 0.64)  # face centre must sit inside this band (x and y)
SAMPLES = 5               # embeddings per enrollment

PID_RE = re.compile(r"^[A-Za-z0-9_-]{1,20}$")


class FaceEngine:
    def __init__(self, models_dir: Path, data_dir: Path):
        self.models_dir = Path(models_dir)
        self.faces_dir = Path(data_dir) / "faces"
        self.faces_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.faces_dir, 0o700)
        self.detector = cv2.FaceDetectorYN.create(
            str(self.models_dir / "yunet.onnx"), "", (640, 480), DETECT_SCORE, 0.3, 5000)
        self.recognizer = cv2.FaceRecognizerSF.create(
            str(self.models_dir / "sface.onnx"), "")
        self.lock = threading.Lock()          # OpenCV models are not thread-safe
        self.pending = {}                     # pid -> list of embeddings during enrollment

    # ---------- helpers ----------
    @staticmethod
    def check_pid(pid: str) -> str:
        if not pid or not PID_RE.match(pid):
            raise ValueError("bad participant id")
        return pid

    def _file(self, pid: str) -> Path:
        return self.faces_dir / f"{self.check_pid(pid)}.npy"

    @staticmethod
    def decode(jpeg_bytes: bytes):
        arr = np.frombuffer(jpeg_bytes, dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img is None:
            raise ValueError("could not decode image")
        return img

    # ---------- analysis ----------
    def analyze(self, img):
        """Return (info dict, face row or None). info['state'] is one of:
        no_face, multiple, too_dark, too_far, too_close,
        move_left, move_right, move_up, move_down, ok."""
        h, w = img.shape[:2]
        grey = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        with self.lock:
            self.detector.setInputSize((w, h))
            _, faces = self.detector.detect(img)

        if faces is None or len(faces) == 0:
            state = "too_dark" if grey.mean() < FRAME_DARK_LEVEL else "no_face"
            return {"state": state, "box": None}, None
        if len(faces) > 1:
            return {"state": "multiple", "box": None}, None

        face = faces[0]
        x, y, fw, fh = face[:4]
        box = {"x": float(x / w), "y": float(y / h), "w": float(fw / w), "h": float(fh / h)}
        x0, y0 = max(int(x), 0), max(int(y), 0)
        x1, y1 = min(int(x + fw), w), min(int(y + fh), h)
        roi = grey[y0:y1, x0:x1]
        brightness = float(roi.mean()) if roi.size else float(grey.mean())
        cx, cy, rel = (x + fw / 2) / w, (y + fh / 2) / h, fw / w

        # Order matters: the most important fix is reported first.
        if brightness < DARK_LEVEL:
            state = "too_dark"
        elif rel < MIN_FACE_WIDTH:
            state = "too_far"
        elif rel > MAX_FACE_WIDTH:
            state = "too_close"
        # The camera image is NOT mirrored. A face on the left of the raw image
        # appears on the right of the mirrored preview, so the user should move left.
        elif cx < CENTRE_BAND[0]:
            state = "move_left"
        elif cx > CENTRE_BAND[1]:
            state = "move_right"
        elif cy < CENTRE_BAND[0]:
            state = "move_down"
        elif cy > CENTRE_BAND[1]:
            state = "move_up"
        else:
            state = "ok"
        return {"state": state, "box": box, "brightness": round(brightness, 1)}, face

    def embed(self, img, face):
        with self.lock:
            aligned = self.recognizer.alignCrop(img, face)
            emb = self.recognizer.feature(aligned).flatten().astype(np.float32)
        n = np.linalg.norm(emb)
        if not np.isfinite(emb).all() or n <= 0:
            raise ValueError("invalid embedding")
        return emb / n

    # ---------- enrollment ----------
    def enroll_frame(self, pid, img, strict: bool):
        """strict=True (Guided): capture only when state is ok.
        strict=False (Basic): capture whenever exactly one face is visible."""
        self.check_pid(pid)
        info, face = self.analyze(img)
        usable = face is not None and (info["state"] == "ok" or not strict)
        info["captured"] = False
        samples = self.pending.setdefault(pid, [])
        if usable and len(samples) < SAMPLES:
            samples.append(self.embed(img, face))
            info["captured"] = True
        info["count"] = len(samples)
        if len(samples) >= SAMPLES:
            self._save(pid, np.stack(samples[:SAMPLES]))
            self.pending.pop(pid, None)
            info["done"] = True
        return info

    def _save(self, pid, arr):
        path = self._file(pid)
        tmp = path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as f:
            np.save(f, arr, allow_pickle=False)
        os.replace(tmp, path)                  # atomic: never a half-written file

    def reset_enrollment(self, pid):
        self.pending.pop(self.check_pid(pid), None)

    # ---------- verification ----------
    def verify_frame(self, pid, img):
        info, face = self.analyze(img)
        path = self._file(pid)
        if not path.exists():
            info["error"] = "not_enrolled"
            return info
        if face is None:
            return info                        # no single face: no score
        enrolled = np.load(path, allow_pickle=False).astype(np.float32)
        score = float((enrolled @ self.embed(img, face)).mean())
        info["score"] = round(score, 4)
        info["pass"] = score >= MATCH_THRESHOLD
        return info

    # ---------- privacy ----------
    def status(self, pid):
        path = self._file(pid)
        count = int(np.load(path, allow_pickle=False).shape[0]) if path.exists() else 0
        return {"enrolled": path.exists(), "templates": count}

    def delete(self, pid):
        self.reset_enrollment(pid)
        path = self._file(pid)
        existed = path.exists()
        if existed:
            path.unlink()
        return existed

    def delete_all(self):
        self.pending.clear()
        n = 0
        for p in self.faces_dir.glob("*.npy"):
            p.unlink()
            n += 1
        return n
