# 🧑‍🔬 GeoAgent — Human Baseline Benchmarking Tool

A high-fidelity Street View interface designed to capture human geographic reasoning and performance. This tool serves as the ground-truth baseline for evaluating GeoAgent (autonomous geographic agents).

---

## 🚀 Quick Start

### 1. Prerequisites
- Python 3.12+
- Google Maps API Key (with Street View, Maps SDK, and Geocoding API enabled)
- Groq API Key (Optional, for voice-to-text transcriptions)

### 2. Setup with `uv`
```bash
# Install dependencies
uv pip install -r requirements.txt

# Configure environment
cp .env.example .env
# Edit .env and add your API keys
```

### 3. Run the Server
```bash
python app.py
```

### 4. Access the UI
Open **[http://localhost:12443](http://localhost:12443)** in your browser.

---

## 🗺️ Custom Annotator Splits

The 1200-location dataset is partitioned into sequential slices to prevent overlap between human annotators. The server automatically assigns your slice based on your username.

| Annotator Slot | Assigned Username | Location Range | Array Indices |
|----------------|-------------------|----------------|---------------|
| **1**          | `arkam`             | Loc 1–100      | `[0:100]`     |
| **2**          | `sanchayan`         | Loc 101–400    | `[100:400]`   |
| **3**          | `kartikeya`         | Loc 401–800    | `[400:800]`   |
| **4**          | `soham`             | Loc 801–1000   | `[800:1000]`  |
| **5**          | `arkab`             | Loc 1001–1200  | `[1000:1200]` |

> **Note:** The login is case-insensitive and automatically strips suffixes like `_human_study` (e.g., `kartikeya_human_study` maps to slot 3).

> **Resuming Progress:** If you stop mid-session, simply log in with the same name. The server will detect your latest checkpoint and allow you to **Resume** from exactly where you left off, even if your assigned slot ID has changed.

---

## ✨ Features

- **Rich Observations:** Capture your logic in the integrated Observations panel before guessing.
- **🎙 Voice-to-Text:** Hold the *Speak* button to record your reasoning; Groq Whisper will transcribe it automatically.
- **Smart Geocoding Verification:** Guesses are verified against the **Google Maps Geocoding API** to automatically calculate geographic accuracy:
  - ✅ Continent Accuracy
  - ✅ Country Accuracy
  - ✅ City/Urban Accuracy
- **Robust Auto-Save:** Every single round is checkpointed to `runs/human_baseline/` immediately after submission.
- **Aesthetic UI:** Modern dark-mode interface with glassmorphism, responsive grids, and an interactive HUD.

---

## 📁 Data Output

Results are saved as JSON files in `runs/human_baseline/`. The schema is designed to be **directly comparable** to AI agent results.

### Output Files Structure
```text
runs/human_baseline/
├── checkpoint_human_<name>_<id>.json   ← updated after every round (in-progress)
└── human_<name>_<id>.json              ← written when the session is complete
```

### Sample Result Structure
```json
{
  "player_name": "Kartikeya",
  "total_points": 18234,
  "rounds": [
    {
      "round_num": 1,
      "actual_lat": 48.8566,
      "actual_lng": 2.3522,
      "continent": "Europe",
      "country": "France",
      "city": "Paris",
      "continent_correct": true,
      "country_correct": true,
      "city_correct": false,
      "distance_km": 5.2,
      "points": 4942,
      "observations": "Haussmann architecture, French language, temperate climate..."
    }
  ]
}
```

---

## 🛠️ Configuration (`.env`)

| Variable | Description |
|----------|-------------|
| `GOOGLE_MAPS_API_KEY` | **Required** for Street View and Geocoding verification. |
| `GROQ_API_KEY` | Optional for voice transcription capabilities. |
| `HUMAN_BASELINE_PORT` | Default: `12443`. Override if needed. |

---

## ⚖️ Comparing with Agent Runs

Human baseline runs use the **same JSON schema** as agent runs. Fields like `observations`, `distance_km`, `points`, and boolean accuracy flags (`continent_correct`, etc.) are directly comparable.

To load and compare via Python:

```python
import json, glob

human = [json.load(open(f)) for f in glob.glob("runs/human_baseline/human_*.json")]
agent = [json.load(open(f)) for f in glob.glob("runs/gemini_agent_results_*.json")]

human_avg = sum(r["avg_points_per_round"] for r in human) / len(human)
agent_avg = sum(r["avg_points_per_round"] for r in agent) / len(agent)
print(f"Human avg: {human_avg:.0f} pts | Agent avg: {agent_avg:.0f} pts")
```

---

## 📜 License
Internal Research Tool — GeoAgent Team
