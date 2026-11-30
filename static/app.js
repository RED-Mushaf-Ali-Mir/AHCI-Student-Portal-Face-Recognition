// app.js - screen flow, camera, guidance and study logging for the prototype.
// URL: /?pid=P01&mode=guided|basic&fail=1   (set from /setup by the facilitator)
"use strict";

const params = new URLSearchParams(location.search);
const S = {
  pid: params.get("pid") || "P00",
  mode: params.get("mode") === "basic" ? "basic" : "guided",
  forceFail: params.get("fail") === "1",   // first face sign-in is scripted to fail (recovery task)
  forcedUsed: false,
  attempts: 0,                               // failed face sign-ins since last success
  speech: false,
  screen: null,
};
const G = () => S.mode === "guided";
const MAX_ATTEMPTS = 3;
const GUIDED_TIMEOUT_MS = 12000;             // Guided gives up and explains after this long
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (path) => `${path}?pid=${encodeURIComponent(S.pid)}`;

document.body.className = `mode-${S.mode}`;

// ---------------------------------------------------------------- logging
function log(event, detail = "") {
  const body = { client_ms: Math.round(performance.now()), pid: S.pid, mode: S.mode,
    screen: S.screen || "", event, detail: typeof detail === "string" ? detail : JSON.stringify(detail) };
  fetch("/api/log", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), keepalive: true }).catch(() => {});
}

// ---------------------------------------------------------------- speech + live region
let lastSaid = "", lastSaidAt = 0;
function announce(text, force = false) {
  if (!G() || !text) return;
  const now = Date.now();
  if (!force && text === lastSaid && now - lastSaidAt < 4000) return;   // don't repeat every frame
  lastSaid = text; lastSaidAt = now;
  $("#live").textContent = text;                                          // for screen readers
  if (S.speech && "speechSynthesis" in window) {
    speechSynthesis.cancel();
    speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  }
}

// ---------------------------------------------------------------- camera
let stream = null;
const grabCanvas = document.createElement("canvas");
grabCanvas.width = 640; grabCanvas.height = 480;

async function startCamera() {
  if (stream) return true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: "user" }, audio: false });
  } catch (e) {
    $$(".cam-msg").forEach((m) => { m.textContent = "Camera not available. Use password sign-in."; m.classList.remove("hidden"); });
    log("camera_error", e.name);
    return false;
  }
  $$(".camera video").forEach((v) => {
    v.srcObject = stream;
    // phones often give a portrait stream: shape the preview box to match, so the face box lines up
    v.onloadedmetadata = () => { if (v.videoWidth) v.parentElement.style.aspectRatio = `${v.videoWidth} / ${v.videoHeight}`; };
  });
  $$(".cam-msg").forEach((m) => m.classList.add("hidden"));
  return true;
}

function stopCamera() {                       // camera is off on every non-camera screen
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $$(".camera video").forEach((v) => { v.srcObject = null; });   // so "ready" really means the new stream
  $$(".cam-msg").forEach((m) => { m.textContent = "Camera off"; m.classList.remove("hidden"); });
  $$(".camera canvas").forEach((c) => c.getContext("2d").clearRect(0, 0, c.width, c.height));
}

async function grab() {                        // one JPEG frame, NOT mirrored (server expects raw)
  const video = $(`#s-${S.screen} video`);
  for (let i = 0; video && video.readyState < 2 && i < 30; i++) await sleep(100);   // wait up to 3 s for the camera
  if (!video || video.readyState < 2) return null;
  // keep the camera's real shape (portrait on phones), longest side at most 640 px
  const k = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
  grabCanvas.width = Math.round(video.videoWidth * k); grabCanvas.height = Math.round(video.videoHeight * k);
  grabCanvas.getContext("2d").drawImage(video, 0, 0, grabCanvas.width, grabCanvas.height);
  return new Promise((res) => grabCanvas.toBlob(res, "image/jpeg", 0.85));
}

async function postFrame(url, blob) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

function drawBox(info) {                       // Guided only: face box on the mirrored preview
  const c = $(`#s-${S.screen} .camera canvas`);
  if (!c) return;
  c.width = c.clientWidth; c.height = c.clientHeight;
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  if (!G() || !info || !info.box) return;
  const b = info.box;
  const x = (1 - b.x - b.w) * c.width;         // mirror x to match the flipped video
  ctx.lineWidth = 4;
  ctx.strokeStyle = info.state === "ok" ? "#32D583" : "#FDB022";
  ctx.strokeRect(x, b.y * c.height, b.w * c.width, b.h * c.height);
}

// ---------------------------------------------------------------- guidance text
const HINTS = {
  ok: "Good — hold still",
  no_face: "We can't see a face — look at the camera",
  multiple: "Only one person, please",
  too_dark: "Too dark — find more light",
  too_far: "Move a little closer",
  too_close: "Move back a little",
  move_left: "Move a little to the left",
  move_right: "Move a little to the right",
  move_up: "Move up a little",
  move_down: "Move down a little",
};
function setGuidance(text, kind = "warn", spinner = false) {
  const el = $(`#s-${S.screen} [data-guidance]`);
  if (!el) return;
  el.className = `guidance g-only ${kind}`;
  el.innerHTML = "";
  const icon = document.createElement("span");
  if (spinner) icon.className = "spinner";
  else icon.textContent = kind === "ok" ? "✓" : kind === "warn" ? "!" : "";
  icon.setAttribute("aria-hidden", "true");
  const words = document.createElement("span");
  words.textContent = text;
  el.append(icon, words);
  announce(text);
}

// ---------------------------------------------------------------- loop control
let loopId = 0;
function startLoop(step, everyMs) {
  const my = ++loopId;
  (async () => {
    while (my === loopId) {
      const t0 = performance.now();
      try { await step(); } catch (e) { console.error(e); }
      await sleep(Math.max(0, everyMs - (performance.now() - t0)));
    }
  })();
}
const stopLoop = () => { loopId++; };

// ---------------------------------------------------------------- navigation
async function show(name, opts = {}) {
  stopLoop();
  if (name !== "enroll" && name !== "login") stopCamera();
  $$(".screen").forEach((s) => s.classList.add("hidden"));
  $(`#s-${name}`).classList.remove("hidden");
  S.screen = name;
  $("#signout").classList.toggle("hidden", name !== "home");
  log("screen_view", opts.reason || "");
  const enter = ENTER[name];
  if (enter) await enter(opts);
  const h = $(`#s-${name} h1:not(.hidden), #s-${name} h2:not(.hidden)`);
  if (h) { h.setAttribute("tabindex", "-1"); h.focus({ preventScroll: true }); }
}

// ---------------------------------------------------------------- screen logic
const ENTER = {
  async welcome() {
    // setup is the main action until a face is enrolled, then face sign-in is
    let enrolled = false;
    try { enrolled = (await (await fetch(q("/api/status"))).json()).enrolled; } catch {}
    $("#w-note").classList.toggle("hidden", enrolled);
    $("#w-setup").className = enrolled ? "btn-text" : "btn btn-primary";
    $("#w-setup").textContent = enrolled ? "Set up face login again" : "Set up face login";
    $("#w-face").className = enrolled ? "btn btn-primary" : "btn btn-secondary";
  },

  consent() {
    $("#consent-check").checked = false;
    $("#consent-go").disabled = true;
  },

  async enroll() {
    let count = 0;
    renderCount(0);
    $("#enroll-done").classList.add("hidden");
    $("#enroll-next").classList.add("hidden");
    $("#enroll-dark").classList.add("hidden");
    $("#capture").disabled = true;             // enabled once the camera is running
    await fetch(q("/api/enroll/reset"), { method: "POST" });
    if (!(await startCamera())) return;
    $("#capture").disabled = false;
    if (!G()) return;                          // Basic waits for the Capture button
    setGuidance("Look at the camera", "warn");
    let lastCapture = 0;
    startLoop(async () => {
      if (performance.now() - lastCapture < 700) return;   // spread the 5 samples out a little
      const blob = await grab(); if (!blob) return;
      const info = await postFrame(q("/api/enroll") + "&strict=1", blob);
      drawBox(info);
      $("#enroll-dark").classList.toggle("hidden", info.state !== "too_dark");
      setGuidance(HINTS[info.state], info.state === "ok" ? "ok" : "warn");
      if (info.captured) {
        count = info.count; lastCapture = performance.now();
        renderCount(count);
        log("enroll_capture", { count, state: info.state });
        announce(`${count} of 5 captured`, true);
      }
      if (info.done) {
        stopLoop(); stopCamera();
        setGuidance("Face login is ready", "ok");
        $("#enroll-done").classList.remove("hidden");
        $("#enroll-next").classList.remove("hidden");
        $("#enroll-skip").classList.add("hidden");
        log("enroll_done", { mode: "guided" });
        announce("Face login is ready. Press Go to sign in.", true);
      }
    }, 300);
  },

  async login() {
    $("#verify").disabled = true;              // enabled once the camera is running
    const st = await (await fetch(q("/api/status"))).json();
    // not set up yet: say so plainly instead of silently jumping elsewhere
    for (const id of ["#login-nosetup", "#login-setup"]) $(id).classList.toggle("hidden", st.enrolled);
    for (const id of ["#login-cam", "#login-note", "#verify"]) $(id).classList.toggle("hidden", !st.enrolled);
    $("#s-login [data-guidance]").classList.toggle("hidden", !st.enrolled);
    if (!st.enrolled) { log("login_not_set_up"); announce("Face login is not set up yet.", true); return; }
    if (!(await startCamera())) return;
    $("#verify").disabled = false;
    if (!G()) return;                          // Basic waits for the Verify button
    setGuidance("Centre your face in the box", "warn");
    const started = performance.now();
    const history = [];                         // recent states, to explain a timeout
    let passes = [];                            // results of consecutive good frames
    startLoop(async () => {
      const blob = await grab(); if (!blob) return;
      const info = await postFrame(q("/api/verify"), blob);
      drawBox(info);
      history.push(info.state);
      if (info.state === "ok" && typeof info.score === "number") {
        passes.push({ pass: info.pass, score: info.score });
        setGuidance("Checking… hold still", "ok", true);
        if (passes.length >= 3) { stopLoop(); await decide(passes, "no_match"); }
        return;
      }
      passes = [];
      setGuidance(HINTS[info.state] || HINTS.no_face, "warn");
      if (performance.now() - started > GUIDED_TIMEOUT_MS) {
        stopLoop();
        await decide([], mostCommon(history.slice(-15).filter((s) => s !== "ok")) || "no_face");
      }
    }, 300);
  },

  failed({ reason }) {
    const R = FAIL_TEXT[reason] || FAIL_TEXT.no_match;
    const banner = $("#fail-banner");
    banner.className = `banner g-only ${R.tone}`;
    $("#fail-icon").textContent = R.tone === "error" ? "✕" : R.tone === "info" ? "i" : "!";
    $("#fail-title").textContent = R.title;
    $("#fail-help").textContent = R.help;
    $("#attempt-text").textContent =
      `Attempt ${S.attempts} of ${MAX_ATTEMPTS}. After ${MAX_ATTEMPTS} attempts we will take you to password sign-in.`;
    announce(`${R.title}. ${R.help}`, true);
  },

  password({ redirected } = {}) {
    $("#pw-form").reset();
    $("#pw-field").classList.remove("error");
    $("#pw-error").classList.add("hidden");
    $("#pw-redirect").classList.toggle("hidden", !redirected);
    if (redirected) announce("Let's use your password. Face sign-in didn't work after 3 tries.", true);
  },

  async home() {
    const st = await (await fetch(q("/api/status"))).json();
    setFaceCard(st.enrolled, st.templates, false);
    $("#b-deleted").classList.add("hidden");
    $("#b-delete").classList.toggle("hidden", !st.enrolled);
  },
};

const FAIL_TEXT = {
  no_match: { tone: "error", title: "We couldn't match your face",
    help: "This happens sometimes, for example with new glasses or different lighting." },
  no_face: { tone: "warning", title: "We couldn't see a face",
    help: "Check the camera isn't covered and your face is in the frame." },
  too_dark: { tone: "warning", title: "The picture is too dark", help: "Face a window or lamp, then try again." },
  multiple: { tone: "warning", title: "More than one face", help: "Make sure only you are in front of the camera." },
  position: { tone: "warning", title: "We couldn't get a clear view",
    help: "Centre your face in the box, about an arm's length from the screen." },
  covered: { tone: "info", title: "Your face may be covered",
    help: "Face login needs your full face. If you prefer to keep it covered, password sign-in works just as well." },
};

function mostCommon(arr) {
  if (!arr.length) return null;
  const n = {};
  arr.forEach((s) => { n[s] = (n[s] || 0) + 1; });
  const top = Object.keys(n).sort((a, b) => n[b] - n[a])[0];
  return ["no_face", "too_dark", "multiple"].includes(top) ? top : "position";
}

// One decision per face sign-in attempt (both modes).
async function decide(results, failReason) {
  const passCount = results.filter((r) => r.pass).length;
  let success = results.length >= 3 && passCount >= 2;
  let forced = false;
  if (S.forceFail && !S.forcedUsed) { success = false; forced = true; S.forcedUsed = true; failReason = "no_match"; }
  log("verify_result", { success, reason: success ? "" : failReason, forced,
    scores: results.map((r) => r.score), attempt: S.attempts + 1 });
  if (success) {
    S.attempts = 0;
    announce("Signed in", true);
    await show("home", { reason: "face_match" });
    return;
  }
  S.attempts += 1;
  if (G() && S.attempts >= MAX_ATTEMPTS) {
    S.attempts = 0;
    await show("password", { redirected: true, reason: "max_attempts" });
    return;
  }
  await show("failed", { reason: failReason });
}

function renderCount(n) {
  $("#enroll-count-b").textContent = `Captured ${n} of 5`;
  $("#enroll-count-g").textContent = `${n} of 5 captured`;
  $("#dots").innerHTML = Array.from({ length: 5 }, (_, i) => `<span class="dot${i < n ? " on" : ""}"></span>`).join("");
}

function setFaceCard(enrolled, templates, justDeleted) {
  $("#face-status").textContent = `Face login: ${enrolled ? "On" : "Off"}`;
  $("#face-count").textContent = `Stored: ${templates} face templates, only on this computer.`;
  $("#face-info").classList.toggle("hidden", !enrolled);
  $("#g-delete").classList.toggle("hidden", !enrolled);
  $("#g-setup-again").classList.toggle("hidden", enrolled);
  $("#g-deleted").classList.toggle("hidden", !justDeleted);
}

// ---------------------------------------------------------------- Basic buttons
$("#capture").addEventListener("click", async () => {
  const btn = $("#capture"); btn.disabled = true;
  try {
    const blob = await grab(); if (!blob) return;
    const info = await postFrame(q("/api/enroll") + "&strict=0", blob);
    log("enroll_capture", { count: info.count, captured: info.captured, state: info.state });
    renderCount(info.count);
    if (!info.captured) $("#enroll-count-b").textContent = `Capture failed. Captured ${info.count} of 5`;
    if (info.done) { log("enroll_done", { mode: "basic" }); await sleep(800); await show("login", { reason: "enrolled" }); }
  } finally { btn.disabled = false; }
});

$("#verify").addEventListener("click", async () => {
  const btn = $("#verify"); btn.disabled = true;
  const results = []; let lastState = "no_face";
  for (let i = 0; i < 3; i++) {
    const blob = await grab();
    if (blob) {
      const info = await postFrame(q("/api/verify"), blob);
      lastState = info.state;
      if (typeof info.score === "number") results.push({ pass: info.pass, score: info.score });
    }
    await sleep(250);
  }
  await decide(results, results.length ? "no_match" : (["too_dark", "multiple"].includes(lastState) ? lastState : "no_face"));
});

// ---------------------------------------------------------------- shared controls
document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.log) log("click", b.dataset.log);
  if (b.dataset.go) show(b.dataset.go);
  if (b.hasAttribute("data-help")) $("#modal-help").classList.remove("hidden");
  if (b.hasAttribute("data-close")) b.closest(".overlay").classList.add("hidden");
});

$("#consent-check").addEventListener("change", (e) => {
  $("#consent-go").disabled = !e.target.checked;
  log("consent_check", e.target.checked ? "on" : "off");
});

$("#details-btn").addEventListener("click", () => {
  const open = $("#details").classList.toggle("hidden") === false;
  $("#details-btn").textContent = open ? "Fewer details" : "More details";
  $("#details-btn").setAttribute("aria-expanded", String(open));
});

$$("[data-toggle]").forEach((t) => t.addEventListener("change", () => {
  const key = t.dataset.toggle, on = t.checked;
  $$(`[data-toggle="${key}"]`).forEach((o) => { o.checked = on; });   // keep copies in sync
  if (key === "speech") { S.speech = on; if (on) announce("Spoken guidance is on", true); else speechSynthesis.cancel(); }
  if (key === "hc") document.body.classList.toggle("hc", on);
  log("toggle", `${key}=${on}`);
}));

$("#pw-eye").addEventListener("click", () => {
  const p = $("#pw-pass"), show_ = p.type === "password";
  p.type = show_ ? "text" : "password";
  $("#pw-eye").textContent = show_ ? "Hide" : "Show";
  $("#pw-eye").setAttribute("aria-label", show_ ? "Hide password" : "Show password");
});

$("#pw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await fetch("/api/password", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: $("#pw-id").value, password: $("#pw-pass").value }) });
  const { ok } = await r.json();
  log("password_result", ok ? "ok" : "wrong");
  if (ok) { S.attempts = 0; show("home", { reason: "password" }); return; }
  $("#pw-field").classList.add("error");
  $("#pw-error").classList.remove("hidden");
  announce("Student ID or password is incorrect.", true);
});

$$("#b-delete, #g-delete").forEach((b) => b.addEventListener("click", () => $("#modal-delete").classList.remove("hidden")));

$("#del-confirm").addEventListener("click", async () => {
  const r = await (await fetch(q("/api/delete"), { method: "POST" })).json();
  log("delete_done", { deleted: r.deleted });
  $("#modal-delete").classList.add("hidden");
  $("#b-delete").classList.add("hidden");
  $("#b-deleted").classList.remove("hidden");
  setFaceCard(false, 0, true);
  announce("Your face data has been deleted.", true);
});

$("#signout").addEventListener("click", () => show("welcome", { reason: "sign_out" }));

document.addEventListener("keydown", (e) => {             // Esc closes any open dialog
  if (e.key === "Escape") $$(".overlay").forEach((o) => o.classList.add("hidden"));
});

// ---------------------------------------------------------------- study check-in (mandatory)
// P03-k7f2-B and P03-k7f2-G are the same person: check in once for both versions
const BASE_ID = S.pid.replace(/-[BG]$/, "");
const REG_KEY = `registered-${BASE_ID}`;
if (BASE_ID !== S.pid) {
  const m = $("#studymenu");
  m.href = `/start?p=${encodeURIComponent(BASE_ID)}&fail=${S.forceFail ? 1 : 0}`;
  m.classList.remove("hidden");
  m.addEventListener("click", () => log("click", "study_menu"));
}
const isRegistered = () => { try { return sessionStorage.getItem(REG_KEY) === "1"; } catch { return false; } };

$("#pt-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("#pt-name").value.trim(), roll = $("#pt-roll").value.trim();
  const err = (msg) => { $("#pt-error").textContent = msg; $("#pt-error").classList.remove("hidden"); announce(msg, true); };
  $("#pt-name-field").classList.toggle("error", name.length < 2);
  $("#pt-roll-field").classList.toggle("error", roll.length < 2);
  if (name.length < 2 || roll.length < 2) return err("Please enter your full name and roll number.");
  if (!$("#pt-agree").checked) return err("Please tick the box to agree before starting.");
  const r = await fetch(q("/api/participant"), { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, roll, mode: S.mode }) }).catch(() => null);
  if (!r || !r.ok) return err("Could not save your check-in. Please try again.");
  try { sessionStorage.setItem(REG_KEY, "1"); } catch {}
  log("participant_registered");                 // the log never contains the name
  show("welcome", { reason: "checked_in" });
});

renderCount(0);
log("session_start", { forceFail: S.forceFail, ua: navigator.userAgent.slice(0, 80) });
show(isRegistered() ? "welcome" : "participant");
