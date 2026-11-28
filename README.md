# Face Login Prototype — Basic vs Guided (HCI project)

Working prototype for *Designing a Usable Face Login Interface for a Student Portal*.
One web app with two conditions on the **same** recognition backend:

- **Basic:** camera + Capture/Verify buttons, "Verification failed.", small password link, deletion buried in Account > Advanced.
- **Guided:** live face box and hints (too dark, move left, closer...), specific failure reasons + next steps,
  password button on every screen, plain-language consent, visible "Your face data" card, spoken guidance and high-contrast toggles.

Recognition: YuNet (face detection) + SFace (128-number embedding), cosine similarity, all on this computer.

## Run

```bash
cd ~/AHCI_Project/achi-prototype
source ~/face-verifier/.venv/bin/activate     # already has opencv + numpy
pip install flask==3.1.3
python app.py --models ~/face-verifier/models
```

Open **http://127.0.0.1:5000/setup** in Chrome or Firefox (camera access works on localhost without HTTPS).

## Running a session (facilitator)

1. On `/setup`: enter the participant ID (e.g. `P01`), choose **Basic** or **Guided**, keep
   "Make the first face sign-in fail" ticked, press **Start session**.
2. Tasks: (1) set up face login, (2) sign in with face — the first try fails on purpose,
   (3) recover, (4) sign out and sign in with password (`DEMO-001` / `demo1234`), (5) delete face data.
3. Swap the condition for the second half (counterbalance: odd IDs start Basic, even IDs start Guided).
4. After the participant: `/setup` → **Delete this participant's face data**. At the end: **Delete ALL face data**.
5. **Download study log (CSV)** for analysis. Tell participants in the debrief that the first failure was scripted.

## What is stored

| File | Contents | Notes |
| --- | --- | --- |
| `data/faces/<pid>.npy` | 5 embeddings (5 × 128 numbers) | mode 600; deleted from the app or `/setup` |
| `data/study_log.csv` | events: screen views, clicks, verify results + scores, timings | no images, no embeddings |

Camera frames are processed in memory and never written to disk. Never commit `data/`.

## Settings (`face_engine.py`)

`MATCH_THRESHOLD = 0.363` is the OpenCV Zoo default and is **not calibrated** for this camera.
`DARK_LEVEL`, `MIN/MAX_FACE_WIDTH` and `CENTRE_BAND` are starting values; adjust after a pilot test.

## Known limits

- A face covering is not detected automatically; it usually shows as "couldn't see a face".
- No liveness check: a photo could pass. Fine for a usability study, not for real security.
- Spoken guidance uses the browser's built-in voices; on some Linux setups no voice is installed.
