import os
import sys
import json
import random
import math
import uuid
import tempfile
import asyncio
import urllib.request
import urllib.parse
from pathlib import Path
from dotenv import load_dotenv
from fastapi import FastAPI, Request, HTTPException, UploadFile, File
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from typing import Optional, List, Dict
from datetime import datetime

# ---------------------------------------------------------------------------
# CLI argument parsing  (must happen before FastAPI starts)
# ---------------------------------------------------------------------------
_DEFAULT_ROUNDS = 5
_PORT = int(os.getenv("HUMAN_BASELINE_PORT", "12443"))

_args = sys.argv[1:]
_i = 0
while _i < len(_args):
    arg = _args[_i]
    if arg in ("--rounds", "-r") and _i + 1 < len(_args):
        try:
            _DEFAULT_ROUNDS = int(_args[_i + 1])
            print(f"[CONFIG] Default rounds set to {_DEFAULT_ROUNDS}")
        except ValueError:
            print(f"[CONFIG] Invalid --rounds value: {_args[_i + 1]}, using 5")
        _i += 2
    elif arg.startswith("--rounds="):
        try:
            _DEFAULT_ROUNDS = int(arg.split("=", 1)[1])
            print(f"[CONFIG] Default rounds set to {_DEFAULT_ROUNDS}")
        except ValueError:
            print(f"[CONFIG] Invalid --rounds value, using 5")
        _i += 1
    elif arg in ("--port", "-p") and _i + 1 < len(_args):
        try:
            _PORT = int(_args[_i + 1])
        except ValueError:
            pass
        _i += 2
    elif arg in ("-h", "--help"):
        print("""
Usage: python main_human_baseline.py [OPTIONS]

Options:
  --rounds N    Default number of rounds per game (default: 5, max: all locations)
  --port   N    Port to listen on (default: 12443, or HUMAN_BASELINE_PORT env var)
  -h, --help   Show this help message

Examples:
  python main_human_baseline.py --rounds 10
  python main_human_baseline.py --rounds 100 --port 12444
""")
        sys.exit(0)
    else:
        _i += 1

# Load environment variables from .env file
load_dotenv()

app = FastAPI(title="GeoAgent - Human Baseline", description="Human baseline benchmarking for GeoGuessr agent evaluation")

# Mount static files
app.mount("/static", StaticFiles(directory="static"), name="static")

# Setup templates
templates = Jinja2Templates(directory="templates")

# Game configuration
GOOGLE_MAPS_API_KEY = os.getenv("GOOGLE_MAPS_API_KEY")
if not GOOGLE_MAPS_API_KEY:
    print("[WARNING] GOOGLE_MAPS_API_KEY not set. Street View will not work.")

# Output directories (mirrors agentic run structure)
RUNS_DIR = Path(os.getenv("HUMAN_BASELINE_RUNS_DIR", "runs/human_baseline"))
RUNS_DIR.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------------------
# Annotator config (Custom splits)
# ---------------------------------------------------------------------------
USER_ANNOTATOR_CONFIG = {
    "arkam":      {"id": 1, "start": 0,    "end": 100,  "label": "ArkaM"},
    "sanchayan":  {"id": 2, "start": 100,  "end": 400,  "label": "Sanchayan"},
    "kartikeya":  {"id": 3, "start": 400,  "end": 800,  "label": "Kartikeya"},
    "soham":      {"id": 4, "start": 800,  "end": 1000, "label": "Soham"},
    "arkab":      {"id": 5, "start": 1000, "end": 1200, "label": "ArkaB"},
}

NUM_ANNOTATORS = len(USER_ANNOTATOR_CONFIG)
# Default rounds per annotator (for guest/generic use)
ROUNDS_PER_ANNOTATOR = 400 


def load_locations() -> List[Dict]:
    """Load locations from the locations.json file."""
    locations_file = os.getenv("LOCATIONS_FILE",
                               os.path.join(os.path.dirname(__file__), "data/locations.json"))
    with open(locations_file, "r", encoding="utf-8") as f:
        data = json.load(f)
    return data.get("locations", [])


# Load locations from JSON file
LOCATIONS = load_locations()
COUNTRY_TO_CONTINENT = {loc["country"]: loc["continent"] for loc in LOCATIONS if "country" in loc and "continent" in loc}

# ---------------------------------------------------------------------------
# Pydantic Models
# ---------------------------------------------------------------------------

class Location(BaseModel):
    id: int
    lat: float
    lng: float
    continent: str
    country: str
    city: str
    heading: Optional[float] = 0
    pitch: Optional[float] = 0
    population_tier: Optional[str] = None
    image_id: Optional[str] = None


class LocationsResponse(BaseModel):
    locations: list[Location]


class GuessRequest(BaseModel):
    lat: float
    lng: float
    observations: Optional[str] = ""
    # Telemetry — basic
    duration_seconds: float = 0
    total_actions: int = 0
    rotation_actions: int = 0
    move_actions: int = 0
    zoom_actions: int = 0
    actions: List[Dict] = []
    # Telemetry — Street View movement
    pano_sequence: List[str] = []
    sv_positions: List[Dict] = []
    unique_panos_visited: int = 0
    sv_distance_traveled_m: float = 0
    max_sv_displacement_m: float = 0
    # Telemetry — time signals
    time_to_first_action_s: Optional[float] = None
    time_to_first_map_click_s: Optional[float] = None
    map_adjustments: int = 0
    # Telemetry — annotation effort
    mic_used: bool = False
    mic_transcription_count: int = 0
    obs_edit_count: int = 0
    obs_first_typed_ts: Optional[float] = None
    guess_placed_before_obs: bool = False


class GuessResponse(BaseModel):
    distance_km: float
    points: int
    actual_location: Location


class GameSession(BaseModel):
    game_id: str
    player_name: str
    session_id: str
    start_time: str
    selected_locations: List[Location]
    current_round: int
    total_rounds: int
    annotator_id: Optional[int] = None   # 1, 2, 3 — which slice of locations
    location_slice_start: Optional[int] = None  # index into LOCATIONS list
    round_scores: List[Dict] = []
    # Per-round start times (to measure time-per-round)
    round_start_times: List[str] = []


class LoginRequest(BaseModel):
    username: str
    password: str


class LoginResponse(BaseModel):
    session_id: str
    message: str
    annotator_id: Optional[int] = None   # pre-assigned slot, if any
    has_checkpoint: bool = False
    checkpoint_round: int = 0


class MetricLogRequest(BaseModel):
    session_id: str
    metric_type: str
    metric_value: Dict


# ---------------------------------------------------------------------------
# In-memory storage
# ---------------------------------------------------------------------------
game_sessions: Dict[str, GameSession] = {}
active_user_sessions: Dict[str, Dict] = {}  # session_id -> {username, start_time, logs}


# ---------------------------------------------------------------------------
# Persistence helpers  (match agentic run JSON format)
# ---------------------------------------------------------------------------

def _run_filename(game_id: str, player_name: str, annotator_id: Optional[int] = None) -> Path:
    """Return path for this game's JSON file."""
    safe_name = player_name.replace(" ", "_").replace("/", "_")
    short_id = game_id[:8]
    ann = f"_ann{annotator_id}" if annotator_id else ""
    return RUNS_DIR / f"human_{safe_name}{ann}_{short_id}.json"


def _checkpoint_filename(game_id: str, player_name: str, annotator_id: Optional[int] = None) -> Path:
    """Return path for the in-progress checkpoint file."""
    safe_name = player_name.replace(" ", "_").replace("/", "_")
    short_id = game_id[:8]
    ann = f"_ann{annotator_id}" if annotator_id else ""
    return RUNS_DIR / f"checkpoint_human_{safe_name}{ann}_{short_id}.json"


def _build_run_payload(session: GameSession, final: bool = False) -> Dict:
    """
    Build a JSON payload that mirrors the agentic run format:
      - top-level metadata + aggregate stats
      - per-round details with all parameters stored
    """
    rounds = session.round_scores
    now = datetime.now().isoformat()

    total_points = sum(r["points"] for r in rounds)
    completed_rounds = len(rounds)
    avg_points = round(total_points / completed_rounds, 2) if completed_rounds else 0
    avg_distance = round(sum(r["distance_km"] for r in rounds) / completed_rounds, 3) if completed_rounds else 0

    # Accuracy counts
    continent_correct = sum(1 for r in rounds if r.get("continent_correct", False))
    country_correct = sum(1 for r in rounds if r.get("country_correct", False))
    city_correct = sum(1 for r in rounds if r.get("city_correct", False))

    # Tier breakdown
    tier_counts: Dict[str, int] = {}
    tier_points: Dict[str, List[float]] = {}
    tier_distances: Dict[str, List[float]] = {}
    for r in rounds:
        tier = r.get("population_tier") or "unknown"
        tier_counts[tier] = tier_counts.get(tier, 0) + 1
        tier_points.setdefault(tier, []).append(r["points"])
        tier_distances.setdefault(tier, []).append(r["distance_km"])

    tier_accuracy: Dict = {}
    for tier in tier_counts:
        tier_rounds = [r for r in rounds if (r.get("population_tier") or "unknown") == tier]
        tier_accuracy[tier] = {
            "count": tier_counts[tier],
            "continent": sum(1 for r in tier_rounds if r.get("continent_correct")) / tier_counts[tier],
            "country": sum(1 for r in tier_rounds if r.get("country_correct")) / tier_counts[tier],
            "city": sum(1 for r in tier_rounds if r.get("city_correct")) / tier_counts[tier],
            "avg_points": round(sum(tier_points[tier]) / tier_counts[tier], 2),
            "avg_distance_km": round(sum(tier_distances[tier]) / tier_counts[tier], 3),
        }

    # Observation stats
    obs_lengths = [len(r.get("observations", "")) for r in rounds]
    avg_obs_length = round(sum(obs_lengths) / len(obs_lengths), 1) if obs_lengths else 0

    # Telemetry aggregates
    total_duration = sum((r.get("duration_seconds") or 0) for r in rounds)
    avg_duration = round(total_duration / completed_rounds, 2) if completed_rounds else 0
    total_actions = sum((r.get("total_actions") or 0) for r in rounds)
    total_moves = sum((r.get("move_actions") or 0) for r in rounds)
    total_rotations = sum((r.get("rotation_actions") or 0) for r in rounds)
    total_zooms = sum((r.get("zoom_actions") or 0) for r in rounds)

    # Extended telemetry aggregates
    total_panos = sum((r.get("unique_panos_visited") or 0) for r in rounds)
    total_sv_dist = sum((r.get("sv_distance_traveled_m") or 0) for r in rounds)
    avg_sv_dist = round(total_sv_dist / completed_rounds, 1) if completed_rounds else 0
    rounds_with_mic = sum(1 for r in rounds if r.get("mic_used"))
    mic_usage_rate = round(rounds_with_mic / completed_rounds, 4) if completed_rounds else 0
    first_action_times = [r["time_to_first_action_s"] for r in rounds if r.get("time_to_first_action_s") is not None]
    avg_first_action = round(sum(first_action_times) / len(first_action_times), 2) if first_action_times else None
    map_click_times = [r["time_to_first_map_click_s"] for r in rounds if r.get("time_to_first_map_click_s") is not None]
    avg_map_click = round(sum(map_click_times) / len(map_click_times), 2) if map_click_times else None
    avg_obs_edits = round(sum((r.get("obs_edit_count") or 0) for r in rounds) / completed_rounds, 2) if completed_rounds else 0
    avg_map_adj = round(sum((r.get("map_adjustments") or 0) for r in rounds) / completed_rounds, 2) if completed_rounds else 0

    return {
        # --- Session metadata ---
        "game_id": session.game_id,
        "session_id": session.session_id,
        "player_name": session.player_name,
        "agent_type": "human_baseline",
        "start_time": session.start_time,
        "end_time": now if final else None,
        "status": "completed" if final else "in_progress",

        # --- Annotator config ---
        "annotator_id": session.annotator_id,
        "location_slice_start": session.location_slice_start,
        "num_annotators": NUM_ANNOTATORS,
        "rounds_per_annotator": ROUNDS_PER_ANNOTATOR,

        # --- Game config ---
        "total_rounds_planned": session.total_rounds,
        "total_rounds_completed": completed_rounds,

        # --- Aggregate stats (matches agentic format) ---
        "total_points": total_points,
        "avg_points_per_round": avg_points,
        "avg_distance_km": avg_distance,
        "continent_accuracy": round(continent_correct / completed_rounds, 4) if completed_rounds else 0,
        "country_accuracy": round(country_correct / completed_rounds, 4) if completed_rounds else 0,
        "city_accuracy": round(city_correct / completed_rounds, 4) if completed_rounds else 0,

        # --- Telemetry Aggregates (human-specific — basic) ---
        "total_duration_seconds": round(total_duration, 2),
        "avg_duration_per_round": avg_duration,
        "total_actions": total_actions,
        "total_move_actions": total_moves,
        "total_rotation_actions": total_rotations,
        "total_zoom_actions": total_zooms,

        # --- Telemetry Aggregates (human-specific — extended) ---
        "total_unique_panos_visited": total_panos,
        "avg_unique_panos_per_round": round(total_panos / completed_rounds, 2) if completed_rounds else 0,
        "total_sv_distance_traveled_m": round(total_sv_dist, 1),
        "avg_sv_distance_per_round_m": avg_sv_dist,
        "mic_usage_rate": mic_usage_rate,
        "rounds_with_mic": rounds_with_mic,
        "avg_time_to_first_action_s": avg_first_action,
        "avg_time_to_first_map_click_s": avg_map_click,
        "avg_obs_edit_count": avg_obs_edits,
        "avg_map_adjustments": avg_map_adj,

        # --- Observation stats (human-specific) ---
        "avg_observation_length": avg_obs_length,
        "rounds_with_observations": sum(1 for r in rounds if r.get("observations", "").strip()),

        # --- Tier breakdown ---
        "tier_counts": tier_counts,
        "tier_accuracy": tier_accuracy,

        # --- Per-round data ---
        "rounds": rounds,

        # --- Restoration data (Internal) ---
        "selected_locations": [loc.dict() for loc in session.selected_locations] if session.selected_locations else [],
    }


def _save_checkpoint(session: GameSession):
    """Write per-round checkpoint (in-progress file)."""
    path = _checkpoint_filename(session.game_id, session.player_name, session.annotator_id)
    payload = _build_run_payload(session, final=False)
    try:
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"[CHECKPOINT] Saved round {session.current_round} -> {path.name}")
    except Exception as e:
        print(f"[CHECKPOINT] Failed to write checkpoint: {e}")


def _save_final(session: GameSession):
    """Write the final completed run JSON and remove checkpoint."""
    final_path = _run_filename(session.game_id, session.player_name, session.annotator_id)
    checkpoint_path = _checkpoint_filename(session.game_id, session.player_name, session.annotator_id)
    payload = _build_run_payload(session, final=True)
    try:
        final_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"[SAVE] Final results saved -> {final_path.name}")
        # Remove checkpoint file now that we have the final
        if checkpoint_path.exists():
            checkpoint_path.unlink()
    except Exception as e:
        print(f"[SAVE] Failed to write final results: {e}")


def _find_latest_checkpoint(player_name: str, annotator_id: Optional[int] = None, expected_start: Optional[int] = None) -> Optional[Dict]:
    """Find the most recent checkpoint file for this user/annotator."""
    safe_name = player_name.replace(" ", "_").replace("/", "_")
    
    # 1. Try exact match with annotator_id
    ann = f"_ann{annotator_id}" if annotator_id else ""
    pattern = f"checkpoint_human_{safe_name}{ann}_*.json"
    files = list(RUNS_DIR.glob(pattern))
    
    # 2. Fallback: Search for any checkpoint for this user and check if location_slice_start matches
    if not files and expected_start is not None:
        pattern_any = f"checkpoint_human_{safe_name}_*.json"
        all_user_files = list(RUNS_DIR.glob(pattern_any))
        for f in all_user_files:
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
                if data.get("location_slice_start") == expected_start:
                    print(f"[CHECKPOINT] Found migration match for {player_name}: {f.name} (Start: {expected_start})")
                    return data
            except:
                continue

    if not files:
        return None
    
    # Sort by modification time (most recent first)
    files.sort(key=lambda f: f.stat().st_mtime, reverse=True)
    
    try:
        data = json.loads(files[0].read_text(encoding="utf-8"))
        return data
    except Exception as e:
        print(f"[CHECKPOINT] Failed to read {files[0].name}: {e}")
        return None


def _restore_session_from_checkpoint(checkpoint: Dict) -> GameSession:
    """Reconstruct a GameSession from checkpoint data."""
    # Build Location objects from stored list
    selected_locations = [Location(**loc) for loc in checkpoint.get("selected_locations", [])]
    
    session = GameSession(
        game_id=checkpoint["game_id"],
        player_name=checkpoint["player_name"],
        session_id=checkpoint["session_id"],
        start_time=checkpoint["start_time"],
        selected_locations=selected_locations,
        current_round=checkpoint["total_rounds_completed"],
        total_rounds=checkpoint["total_rounds_planned"],
        annotator_id=checkpoint.get("annotator_id"),
        location_slice_start=checkpoint.get("location_slice_start"),
        round_scores=checkpoint.get("rounds", []),
    )
    return session


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.get("/", response_class=HTMLResponse)
async def home(request: Request):
    """Serve the human baseline game page."""
    return templates.TemplateResponse(
        request,
        "index.html",
        {"request": request, "api_key": GOOGLE_MAPS_API_KEY}
    )


@app.get("/locations.json")
async def get_locations_json():
    return LOCATIONS


@app.get("/api/locations", response_model=LocationsResponse)
async def get_locations(start_from: int = 0):
    sliced = LOCATIONS[start_from:] if start_from > 0 else LOCATIONS
    return {"locations": sliced}


@app.get("/api/locations/{location_id}", response_model=Location)
async def get_location(location_id: int):
    for location in LOCATIONS:
        if location["id"] == location_id:
            return location
    raise HTTPException(status_code=404, detail="Location not found")


@app.get("/health")
async def health_check():
    return {"status": "healthy", "game": "GeoAgent Human Baseline", "stt": "groq-whisper" if GROQ_API_KEY else "disabled"}


# =============================================================================
# Speech-to-Text  (Groq Whisper)
# =============================================================================

GROQ_API_KEY = os.getenv("GROQ_API_KEY")

@app.post("/api/transcribe")
async def transcribe_audio(audio: UploadFile = File(...)):
    """
    Accept a WebM/opus audio file from the browser MediaRecorder and return
    the transcript using Groq's whisper-large-v3-turbo model.
    """
    if not GROQ_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="Speech-to-text is not configured. Add GROQ_API_KEY to .env"
        )

    try:
        from groq import Groq
    except ImportError:
        raise HTTPException(status_code=503, detail="groq package not installed")

    # Read uploaded bytes
    audio_bytes = await audio.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Empty audio file")

    # Write to a temp file — Groq SDK needs a file-like object with a name
    suffix = ".webm"
    if audio.filename and "." in audio.filename:
        suffix = "." + audio.filename.rsplit(".", 1)[-1]

    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(audio_bytes)
        tmp_path = tmp.name

    try:
        client = Groq(api_key=GROQ_API_KEY)
        with open(tmp_path, "rb") as f:
            transcription = client.audio.transcriptions.create(
                model="whisper-large-v3-turbo",
                file=(audio.filename or f"audio{suffix}", f),
                response_format="json",
                language="en",  # force English; remove for auto-detect
            )
        text = (transcription.text or "").strip()
        print(f"[STT] Transcribed {len(audio_bytes)//1024}KB -> '{text[:80]}'")
        return {"text": text}
    except Exception as e:
        print(f"[STT] Groq transcription error: {e}")
        raise HTTPException(status_code=500, detail=f"Transcription failed: {e}")
    finally:
        try:
            os.unlink(tmp_path)
        except Exception:
            pass


# =============================================================================
# Benchmarking & Login Endpoints
# =============================================================================

# Pre-assigned annotator slots mapping
def get_user_config(username: str) -> Optional[Dict]:
    """Find annotator config for a username (case-insensitive, handles suffixes)."""
    uname = username.strip().lower()
    # Check for direct match or match without _human_study / _study suffix
    base_name = uname.split("_")[0]
    return USER_ANNOTATOR_CONFIG.get(uname) or USER_ANNOTATOR_CONFIG.get(base_name)


@app.post("/api/login", response_model=LoginResponse)
async def login(creds: LoginRequest):
    session_id  = str(uuid.uuid4())
    user_cfg    = get_user_config(creds.username)
    annotator_id = user_cfg["id"] if user_cfg else None

    active_user_sessions[session_id] = {
        "username":     creds.username,
        "annotator_id": annotator_id,
        "start_time":   datetime.now().isoformat(),
        "logs":         []
    }

    if user_cfg:
        slice_start = user_cfg["start"] + 1
        slice_end   = user_cfg["end"]
        print(f"[SESSION] {creds.username} -> Annotator {annotator_id} ({user_cfg['label']}) "
              f"| locations {slice_start}-{slice_end} | Session: {session_id}")
        msg = (f"Welcome {user_cfg['label']}! "
               f"You are Annotator {annotator_id} — "
               f"locations {slice_start}\u2013{slice_end} are pre-assigned for you.")
    else:
        print(f"[SESSION] {creds.username} (guest) | Session: {session_id}")
        msg = f"Welcome {creds.username}. Human baseline session active."

    # Check for checkpoint (try with ID first, then fallback to slice start match)
    checkpoint = _find_latest_checkpoint(creds.username, annotator_id, 
                                        expected_start=user_cfg["start"] if user_cfg else None)
    
    has_checkpoint = checkpoint is not None
    checkpoint_round = checkpoint.get("total_rounds_completed", 0) if checkpoint else 0

    return {
        "session_id":   session_id,
        "message":      msg,
        "annotator_id": annotator_id,
        "has_checkpoint": has_checkpoint,
        "checkpoint_round": checkpoint_round,
    }


@app.post("/api/log_metric")
async def log_metric(log: MetricLogRequest):
    if log.session_id not in active_user_sessions:
        raise HTTPException(status_code=404, detail="Invalid session ID")
    entry = {
        "timestamp": datetime.now().isoformat(),
        "type": log.metric_type,
        "value": log.metric_value
    }
    active_user_sessions[log.session_id]["logs"].append(entry)
    print(f"[METRIC] [{log.metric_type}]: {log.metric_value} (User: {active_user_sessions[log.session_id]['username']})")
    return {"status": "logged"}


# =============================================================================
# Human Baseline Game Endpoints
# =============================================================================

@app.post("/api/agent/start-game")
async def start_agent_game(
    total_rounds: int = ROUNDS_PER_ANNOTATOR,
    session_id: Optional[str] = None,
    annotator_id: Optional[int] = None,   # 1, 2, or 3
    force_reset: bool = False,
):
    """
    Start a new game session for a human annotator.

    annotator_id selects a deterministic, non-overlapping sequential slice:
      - annotator 1 -> locations[0   : 400]
      - annotator 2 -> locations[400 : 800]
      - annotator 3 -> locations[800 : 1200]

    If annotator_id is None, all locations are used (random order).
    """
    # 1. Resolve player name from session
    player_name = "anonymous"
    if session_id and session_id in active_user_sessions:
        player_name = active_user_sessions[session_id]["username"]

    # 2. Check for existing checkpoint to resume (unless force_reset)
    user_cfg = get_user_config(player_name)
    expected_start = user_cfg["start"] if user_cfg else None

    if not force_reset:
        checkpoint = _find_latest_checkpoint(player_name, annotator_id, expected_start=expected_start)
        if checkpoint:
            # Reconstruct session
            session = _restore_session_from_checkpoint(checkpoint)
            game_id = session.game_id
            game_sessions[game_id] = session
            print(f"[GAME] Resumed session: {game_id} | Player: {player_name} | Round: {session.current_round + 1}")
            return {
                "game_id": game_id,
                "total_rounds": session.total_rounds,
                "current_round": session.current_round,
                "annotator_id": session.annotator_id,
                "selected_locations": session.selected_locations,
                "resumed": True
            }

    # 3. Otherwise, start a fresh game
    game_id = str(uuid.uuid4())

    # --- Determine location slice ---
    slice_start = 0
    slice_end = len(LOCATIONS)

    if user_cfg:
        slice_start = user_cfg["start"]
        slice_end   = user_cfg["end"]
        loc_pool    = LOCATIONS[slice_start:slice_end]
        print(f"[GAME] Annotator {annotator_id} ({user_cfg['label']}): locations[{slice_start}:{slice_end}]")
    elif annotator_id and 1 <= annotator_id <= 3:
        # Backward compatibility for old simple ID logic if needed
        slice_start = (annotator_id - 1) * 400
        slice_end   = slice_start + 400
        loc_pool    = LOCATIONS[slice_start:slice_end]
    else:
        loc_pool = LOCATIONS  # full pool, random order

    # Cap rounds to available pool
    n = min(total_rounds, len(loc_pool))

    # Sequential (no shuffle) for annotators so work doesn't overlap
    if annotator_id:
        selected = loc_pool[:n]
    else:
        selected = random.sample(loc_pool, n)

    selected_locations = [Location(**loc) for loc in selected]

    session = GameSession(
        game_id=game_id,
        player_name=player_name,
        session_id=session_id or "",
        start_time=datetime.now().isoformat(),
        selected_locations=selected_locations,
        current_round=0,
        total_rounds=n,
        annotator_id=annotator_id,
        location_slice_start=slice_start,
    )
    game_sessions[game_id] = session

    fname = _run_filename(game_id, player_name, annotator_id)
    print(f"[GAME] Started: {game_id} | Player: {player_name} | Ann: {annotator_id} | Rounds: {n}")
    print(f"[GAME] Will save to: {fname}")

    return {
        "game_id": game_id,
        "total_rounds": n,
        "current_round": 0,
        "annotator_id": annotator_id,
        "selected_locations": selected_locations,
    }


@app.get("/api/agent/game/{game_id}/round")
async def get_current_round(game_id: str):
    if game_id not in game_sessions:
        raise HTTPException(status_code=404, detail="Game session not found")

    session = game_sessions[game_id]
    if session.current_round >= session.total_rounds:
        raise HTTPException(status_code=400, detail="Game completed")

    location = session.selected_locations[session.current_round]

    # Record round start time
    if len(session.round_start_times) <= session.current_round:
        session.round_start_times.append(datetime.now().isoformat())

    return {
        "round": session.current_round + 1,
        "total_rounds": session.total_rounds,
        "location_id": location.id
    }


@app.post("/api/agent/game/{game_id}/guess")
async def submit_agent_guess(game_id: str, guess: GuessRequest):
    """Submit a guess for the current round (with observations). Checkpoints after every round."""
    if game_id not in game_sessions:
        raise HTTPException(status_code=404, detail="Game session not found")

    session = game_sessions[game_id]
    if session.current_round >= session.total_rounds:
        raise HTTPException(status_code=400, detail="Game completed")

    round_num = session.current_round + 1
    actual_location = session.selected_locations[session.current_round]

    # --- CRITICAL LOGGING ---
    obs_val = (guess.observations or "").strip()
    print("\n" + "="*80)
    print(f"  [RECEIVED GUESS] Round: {round_num} | Player: {session.player_name}")
    print(f"  Observations: '{obs_val}'")
    print(f"  Length: {len(obs_val)} characters")
    print("="*80 + "\n")

    # Calculate distance
    distance_km = calculate_distance(
        guess.lat, guess.lng,
        actual_location.lat, actual_location.lng
    )
    points = calculate_points(distance_km)

    # Perform reverse geocoding
    guess_continent = ""
    guess_country = ""
    guess_city = ""
    
    if GOOGLE_MAPS_API_KEY:
        url = f"https://maps.googleapis.com/maps/api/geocode/json?latlng={guess.lat},{guess.lng}&key={GOOGLE_MAPS_API_KEY}&language=en"
        loop = asyncio.get_event_loop()
        def fetch_geocode():
            try:
                req = urllib.request.Request(url)
                with urllib.request.urlopen(req, timeout=5) as response:
                    return json.loads(response.read().decode("utf-8"))
            except Exception as e:
                print(f"[GEOCODE] Error: {e}")
                return None
                
        data = await loop.run_in_executor(None, fetch_geocode)
        if data and data.get("status") == "OK":
            for result in data.get("results", []):
                for component in result.get("address_components", []):
                    types = component.get("types", [])
                    if "country" in types and not guess_country:
                        guess_country = component.get("long_name", "")
                    if ("locality" in types or "postal_town" in types) and not guess_city:
                        guess_city = component.get("long_name", "")
            guess_continent = COUNTRY_TO_CONTINENT.get(guess_country, "")

    # Accuracy flags
    continent_correct = (guess_continent == actual_location.continent) if guess_continent and actual_location.continent else False
    country_correct = (guess_country == actual_location.country) if guess_country and actual_location.country else False
    city_correct = (guess_city == actual_location.city) if guess_city and actual_location.city else False
    
    # Distance fallback for accuracy (if geocoding fails or names mismatch slightly)
    if distance_km < 25.0:
        city_correct = True
        country_correct = True
        continent_correct = True
    elif distance_km < 200.0:
        country_correct = True
        continent_correct = True

    # Round start/end times
    round_start = (
        session.round_start_times[session.current_round]
        if session.current_round < len(session.round_start_times)
        else session.start_time
    )
    round_end = datetime.now().isoformat()

    # Build round record matching agentic run schema
    round_record = {
        # Identity
        "round_num": round_num,
        "start_time": round_start,
        "end_time": round_end,

        # Actual location (full parameters)
        "location_id": actual_location.id,
        "actual_lat": actual_location.lat,
        "actual_lng": actual_location.lng,
        "continent": actual_location.continent,
        "country": actual_location.country,
        "city": actual_location.city,
        "population_tier": actual_location.population_tier,
        "heading": actual_location.heading,
        "pitch": actual_location.pitch,

        # Human guess
        "guess_lat": guess.lat,
        "guess_lng": guess.lng,

        # Human observations (the key human-specific field)
        "observations": guess.observations or "",
        "observation_length": len(guess.observations or ""),

        # Scoring (same formula as agents)
        "distance_km": round(distance_km, 3),
        "points": points,

        # Accuracy (continent always true, country/city unknown without geocoding)
        "continent_correct": continent_correct,
        "country_correct": country_correct,
        "city_correct": city_correct,

        # Telemetry (Human-specific — basic)
        "duration_seconds": guess.duration_seconds,
        "total_actions": guess.total_actions,
        "rotation_actions": guess.rotation_actions,
        "move_actions": guess.move_actions,
        "zoom_actions": guess.zoom_actions,
        "actions": guess.actions,
        # Telemetry (Human-specific — Street View movement)
        "pano_sequence": guess.pano_sequence,
        "sv_positions": guess.sv_positions,
        "unique_panos_visited": guess.unique_panos_visited,
        "sv_distance_traveled_m": round(guess.sv_distance_traveled_m, 1),
        "max_sv_displacement_m": round(guess.max_sv_displacement_m, 1),
        # Telemetry (Human-specific — time signals)
        "time_to_first_action_s": guess.time_to_first_action_s,
        "time_to_first_map_click_s": guess.time_to_first_map_click_s,
        "map_adjustments": guess.map_adjustments,
        # Telemetry (Human-specific — annotation effort)
        "mic_used": guess.mic_used,
        "mic_transcription_count": guess.mic_transcription_count,
        "obs_edit_count": guess.obs_edit_count,
        "obs_first_typed_ts": guess.obs_first_typed_ts,
        "guess_placed_before_obs": guess.guess_placed_before_obs,
    }

    session.round_scores.append(round_record)

    if guess.observations and guess.observations.strip():
        print(f"[OBS] Round {round_num}: {guess.observations[:120]}")

    print(f"[ROUND {round_num}] Distance: {distance_km:.1f} km | Points: {points} | Obs: {len(guess.observations or '')} chars")

    # Move to next round
    session.current_round += 1

    # --- CHECKPOINT after every round ---
    _save_checkpoint(session)

    # --- FINAL SAVE when game completes ---
    if session.current_round >= session.total_rounds:
        _save_final(session)
        print(f"[GAME] Game complete for {session.player_name} | Total: {sum(r['points'] for r in session.round_scores)} pts")

    return {
        "distance_km": distance_km,
        "points": points,
        "actual_location": actual_location,
        "next_round": session.current_round < session.total_rounds
    }


@app.get("/api/agent/game/{game_id}/results")
async def get_game_results(game_id: str):
    """Get final game results."""
    if game_id not in game_sessions:
        raise HTTPException(status_code=404, detail="Game session not found")

    session = game_sessions[game_id]
    total_score = sum(r["points"] for r in session.round_scores)

    return {
        "game_id": game_id,
        "player_name": session.player_name,
        "annotator_id": session.annotator_id,
        "total_score": total_score,
        "avg_distance_km": round(sum(r["distance_km"] for r in session.round_scores) / len(session.round_scores), 3) if session.round_scores else 0,
        "round_scores": session.round_scores,
        "completed": session.current_round >= session.total_rounds,
        "saved_to": str(_run_filename(game_id, session.player_name, session.annotator_id)),
    }


@app.get("/api/human/runs")
async def list_runs():
    """List all completed and in-progress human baseline run files."""
    final_files = sorted(RUNS_DIR.glob("human_*.json"), key=lambda f: f.stat().st_mtime, reverse=True)
    checkpoint_files = sorted(RUNS_DIR.glob("checkpoint_human_*.json"), key=lambda f: f.stat().st_mtime, reverse=True)
    return {
        "completed": [
            {
                "filename": f.name,
                "size_bytes": f.stat().st_size,
                "modified": datetime.fromtimestamp(f.stat().st_mtime).isoformat(),
                "download_url": f"/api/human/download/{f.name}",
            }
            for f in final_files
        ],
        "in_progress": [
            {
                "filename": f.name,
                "size_bytes": f.stat().st_size,
                "modified": datetime.fromtimestamp(f.stat().st_mtime).isoformat(),
                "download_url": f"/api/human/download/{f.name}",
            }
            for f in checkpoint_files
        ],
    }


@app.get("/api/human/export/{game_id}")
async def export_game(game_id: str):
    """Export the current state of a game (mid-session or completed) as JSON download."""
    from fastapi.responses import JSONResponse
    if game_id not in game_sessions:
        raise HTTPException(status_code=404, detail="Game session not found (may have been lost on server restart)")

    session = game_sessions[game_id]
    final = session.current_round >= session.total_rounds
    payload = _build_run_payload(session, final=final)

    filename = _run_filename(game_id, session.player_name, session.annotator_id).name
    return JSONResponse(
        content=payload,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/human/download/{filename}")
async def download_file(filename: str):
    """Serve a saved run file for download."""
    from fastapi.responses import FileResponse
    # Security: only allow files inside RUNS_DIR
    path = RUNS_DIR / filename
    if not path.exists() or not path.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(path, media_type="application/json", filename=filename)


# =============================================================================
# Helper functions
# =============================================================================

def calculate_distance(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Calculate distance between two points using Haversine formula."""
    EARTH_RADIUS_KM = 6371
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (math.sin(d_lat / 2) * math.sin(d_lat / 2) +
         math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) *
         math.sin(d_lon / 2) * math.sin(d_lon / 2))
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return EARTH_RADIUS_KM * c


def calculate_points(distance_km: float) -> int:
    """Calculate points based on distance (same formula as frontend)."""
    MAX_POINTS_PER_ROUND = 5000
    points = round(MAX_POINTS_PER_ROUND * math.exp(-distance_km / 2000))
    return max(0, min(MAX_POINTS_PER_ROUND, points))


@app.get("/api/config")
async def get_config():
    """Expose server-side config to the frontend."""
    # Generate slices from USER_ANNOTATOR_CONFIG
    slices = []
    for uname, cfg in USER_ANNOTATOR_CONFIG.items():
        slices.append({
            "annotator_id": cfg["id"],
            "label": cfg["label"],
            "start_idx": cfg["start"],
            "end_idx": cfg["end"],
            "num_locations": cfg["end"] - cfg["start"]
        })
    # Sort by ID
    slices.sort(key=lambda x: x["annotator_id"])

    return {
        "default_rounds": 400,
        "max_rounds": len(LOCATIONS),
        "num_annotators": len(slices),
        "annotator_slices": slices,
    }


if __name__ == "__main__":
    import uvicorn

    # ── Startup Banner ────────────────────────────────────────
    stt_status = "enabled (groq-whisper-large-v3-turbo)" if os.getenv("GROQ_API_KEY") else "DISABLED (add GROQ_API_KEY to .env)"
    maps_status = "enabled" if os.getenv("GOOGLE_MAPS_API_KEY") else "DISABLED (add GOOGLE_MAPS_API_KEY to .env)"

    print()
    print("=" * 60)
    print("  GeoAgent  --  Human Baseline Server")
    print("=" * 60)
    print(f"  URL        : http://localhost:{_PORT}")
    print(f"  Also on    : http://0.0.0.0:{_PORT}  (all interfaces)")
    print(f"  Port       : {_PORT}")
    print()
    print(f"  Annotators : {NUM_ANNOTATORS}  x  {ROUNDS_PER_ANNOTATOR} locations each")
    print(f"  Total locs : {len(LOCATIONS)}")
    print(f"  Def rounds : {_DEFAULT_ROUNDS}")
    print()
    print(f"  Output dir : {RUNS_DIR.resolve()}")
    print(f"  Street View: {maps_status}")
    print(f"  Speech-TTY : {stt_status}")
    print("=" * 60)
    print("  Open your browser at  http://localhost:{port}".format(port=_PORT))
    print("  Press Ctrl+C to stop")
    print("=" * 60)
    print()

    uvicorn.run(app, host="0.0.0.0", port=_PORT)
