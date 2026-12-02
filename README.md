# Face Login Prototype — Basic vs Guided (HCI project)

Working prototype for *Designing a Usable Face Login Interface for a Student Portal*
(Mushaf Ali Mir 24P-0582, Aazan Noor 24P-0706, Salman).

One web app, two conditions, the **same** recognition backend, so any difference we measure comes from the interface:

- **Basic:** camera + Capture/Verify buttons, a generic "Verification failed", a small password link, a one-line consent.
- **Guided:** live face box and hints (too dark, move left, closer...), the failure reason + "Attempt 1 of 3",
  password as a full-size button on every screen, plain-language consent (what / where / why / your control),
  niqab/mask notice, "Delete my face data", spoken guidance and high-contrast toggles. Works on phones.

Recognition: YuNet (face detection) + SFace (128-number embedding), cosine similarity, threshold 0.363.
Each feature and the paper behind it: see `docs/Literature Review and Research Gap (v2, 5 papers).docx`, section 6.

## Project layout

```
app.py            Flask server: pages, face API, check-in, study log, facilitator-only routes
face_engine.py    YuNet + SFace: guidance states, enrollment, verification, deletion
static/
  index.html      the 8 screens (anonymous check-in + 7 portal screens), Basic/Guided variants
  start.html      study menu: Version 1 (Basic) and Version 2 (Guided)
  app.js          camera, live guidance, retry/recovery, logging
  style.css       design tokens, high contrast, phone layout
  setup.html      facilitator page (needs the key)
docs/             literature review, Figma guide, evaluation, report
analysis/         analyze.py: study_log.csv -> results.csv, summary.csv, graphs
data/             created at run time — NEVER committed (see "What is stored")
```

## Run (on the research laptop)

```bash
cd ~/AHCI_Project
source ~/face-verifier/.venv/bin/activate     # already has opencv + numpy
pip install -r requirements.txt               # first time only
python app.py --models ~/face-verifier/models
```

It prints a **facilitator link** like `http://127.0.0.1:5000/setup?key=XXXX`. Keep the key private:
without it, `/setup`, "Delete ALL" and the CSV downloads return 403. A new random key is made each start
(or pass your own with `--key`).

## Remote testing (phones)

Install once: the `cloudflared` .deb from Cloudflare's GitHub releases. Then, in a second terminal while the app runs:

```bash
cloudflared tunnel --url http://127.0.0.1:5000
```

It prints a temporary `https://<random>.trycloudflare.com` address (HTTPS, so phone cameras work).
Share that address (or `<address>/join`). Each visitor gets the next code (P01, P02, ...) and the study menu.
Test only in a planned time window; when it ends, press Ctrl+C and **Delete ALL face data** on the facilitator page.

## Running a session

1. The participant opens the shared link and gets the study menu.
2. Version 1 (Basic), then Version 2 (Guided). Anonymous check-in (consent tick only) on the first version.
3. Tasks in each version: T1 set up face login · T2 sign in with face (the first try fails on purpose) and recover ·
   T3 use password if wanted · T4 find and delete face data.
4. Debrief: tell them the first failure was scripted.
5. Download the **study log** from the facilitator page and run the analysis:

```bash
python analysis/analyze.py data/study_log.csv analysis/out
```

## What is stored (all under `data/`, all git-ignored)

| File | Contents | Who sees it |
| --- | --- | --- |
| `data/faces/<pid>.npy` | 5 face embeddings (5 × 128 numbers) | mode 600; deleted from the app or the facilitator page |
| `data/study_log.csv` | events per participant code: screens, clicks, verify results + scores, timings | no names, no images, no embeddings |
| `data/participants.csv` | time, participant code, version (anonymous check-in) | facilitator download only |

Camera frames are processed in memory and never written to disk. No names or roll numbers are collected:
every record carries only a code such as `P03-k7f2`.

## Team git rules

- Never commit `data/`, face photos or video, `.venv/`, `*.onnx`, `*.npy`, `*.csv`, keys or tokens.
- Before every commit: `git status --short` and `git diff --cached --stat`; stop if anything under `data/` appears.
- One change per commit, with a clear message. `main` must always run.

## Settings (`face_engine.py`)

`MATCH_THRESHOLD = 0.363` is the OpenCV Zoo default and is **not calibrated** for our users.
`DARK_LEVEL`, `MIN/MAX_FACE_WIDTH` and `CENTRE_BAND` are starting values; adjust after a pilot test.

## Known limits

- A face covering is not detected automatically; it usually shows as "couldn't see a face".
- No liveness check: a photo could pass. Fine for a usability study, not for real security.
- Spoken guidance uses the browser's built-in voices; some Linux setups have none.
- The engine handles one frame at a time; more than 2–3 people testing at once will feel slow.
- Quick Tunnels have no uptime guarantee; the link dies when the laptop sleeps or the command stops.
