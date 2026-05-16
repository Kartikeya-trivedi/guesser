// ============================================================
// Game JS — Human Baseline Version
// Based on game.js with observations text box integration
// ============================================================

// Game State (exposed on window for Playwright automation)
const GameState = {
    locations: [],
    currentRound: 0,
    totalRounds: 5,
    score: 0,
    roundScores: [],
    guessMarker: null,
    panorama: null,
    map: null,
    resultMap: null,
    selectedLocations: [],
    currentLocation: null,
    startPosition: null,
    mapExpanded: false,
    obsExpanded: false,
    observations: [],
    sessionId: null,
    maxRounds: 9999,
    selectedAnnotatorId: null,  // which annotator slot (1, 2, or 3)
    gameId: null,               // current game id (for export)
    // Telemetry — basic
    roundStartTime: null,
    actions: [],
    rotation_actions: 0,
    move_actions: 0,
    zoom_actions: 0,
    // Telemetry — Street View movement
    panoSequence: [],           // ordered pano IDs visited in Street View
    svPositions: [],            // [{lat, lng, ts}] at each pano step
    // Telemetry — time signals
    firstActionTs: null,        // seconds from round start to first SV interaction
    firstMapClickTs: null,      // seconds from round start to first guess pin placed
    mapAdjustments: 0,          // total times guess pin was placed or moved
    // Telemetry — annotation effort
    micUses: 0,                 // number of successful mic transcriptions
    obsEditCount: 0,            // number of textarea input events
    obsFirstTypedTs: null,      // seconds from round start to first obs keystroke
    guessPlacedBeforeObs: false,// was pin placed before any obs was typed?
    // Timer
    _timerInterval: null,
};
window.GameState = GameState;

// Constants
const MAX_POINTS_PER_ROUND = 5000;
const EARTH_RADIUS_KM = 6371;

// Initialize UI components as soon as DOM is ready (don't wait for Maps)
document.addEventListener('DOMContentLoaded', async () => {
    await loadConfig();
    loadLocations();
    setupEventListeners();

    // Check if session exists
    const session = sessionStorage.getItem('geoagent_session');
    if (session) {
        try {
            const sessionData = JSON.parse(session);
            // Handle restoration with consistent variable names
            handleLoginSuccess(sessionData, sessionData.username);
        } catch (e) {
            sessionStorage.removeItem('geoagent_session');
        }
    }
});

// This is called ONLY by Google Maps callback
async function initGame() {
    console.log('📍 Google Maps API loaded');
    if (GameState.gameId) {
        // If we are already in a game, init the maps
        initGuessMap();
    }
}

// Fetch server config (default rounds, max rounds, annotator slices)
async function loadConfig() {
    try {
        const res = await fetch('/api/config');
        if (!res.ok) return;
        const cfg = await res.json();
        GameState.maxRounds = cfg.max_rounds || 9999;

        // Set default rounds from server
        const input = document.getElementById('rounds-input');
        if (input) {
            input.value = cfg.rounds_per_annotator || cfg.default_rounds || 400;
            input.max = cfg.max_rounds || 9999;
        }

        // Populate annotator cards dynamically from server config
        if (cfg.annotator_slices) {
            const container = document.getElementById('annotator-selector');
            if (container) {
                container.innerHTML = ''; // Clear existing
                cfg.annotator_slices.forEach(sl => {
                    const btn = document.createElement('button');
                    btn.className = 'annotator-card';
                    btn.id = `ann-btn-${sl.annotator_id}`;
                    btn.dataset.ann = sl.annotator_id;
                    btn.dataset.start = sl.start_idx;
                    btn.dataset.end = sl.end_idx;
                    btn.dataset.label = sl.label;
                    
                    btn.innerHTML = `
                        <span class="ann-num">${sl.annotator_id}</span>
                        <span class="ann-label">${sl.label}</span>
                        <span class="ann-range">Loc ${sl.start_idx + 1}\u2013${sl.end_idx}</span>
                    `;
                    
                    btn.addEventListener('click', () => selectAnnotator(sl.annotator_id));
                    container.appendChild(btn);
                });
            }
            GameState.annotatorSlices = cfg.annotator_slices;
        }
    } catch (e) {
        console.warn('Could not fetch /api/config:', e);
    }
}

// Login Handler
async function handleLogin() {
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;
    const msg = document.getElementById('login-msg');

    if (!username) {
        msg.textContent = 'Please enter your name';
        return;
    }

    try {
        const response = await fetch('/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });

        if (!response.ok) throw new Error('Login failed');

        const data = await response.json();

        // Save session
        const sessionData = {
            id:           data.session_id,
            username:     username,
            timestamp:    new Date().toISOString(),
            annotator_id: data.annotator_id || null,   // pre-assigned slot
            message:      data.message || '',
        };
        sessionStorage.setItem('geoagent_session', JSON.stringify(sessionData));
        GameState.sessionId = data.session_id;

        handleLoginSuccess(data, username);

    } catch (error) {
        console.error('Login error:', error);
        msg.textContent = 'Login failed. Check server logs.';
    }
}

function handleLoginSuccess(data, username) {
    document.getElementById('login-overlay').classList.add('hidden');
    document.getElementById('start-screen').classList.remove('hidden');

    const badge = document.getElementById('session-info');
    badge.textContent = `🧑‍🔬 Human: ${username}`;
    badge.classList.remove('hidden');

    // Restore session ID
    if (!GameState.sessionId && data.session_id) {
        GameState.sessionId = data.session_id;
    } else if (!GameState.sessionId && data.id) {
        GameState.sessionId = data.id; // Fallback for sessionData objects from storage
    }

    // Auto-assign annotator if pre-mapped on the server
    const preAssigned = data.annotator_id;
    if (preAssigned) {
        selectAnnotator(preAssigned, true /* locked */);

        // Handle checkpoint UI
        if (data.has_checkpoint) {
            const startBtn = document.getElementById('start-btn');
            const resetBtn = document.getElementById('reset-btn');
            startBtn.textContent = `Resume Session (Round ${data.checkpoint_round + 1})`;
            resetBtn.classList.remove('hidden');
            console.log(`[Login] Checkpoint found: Round ${data.checkpoint_round + 1}`);
        }

        // Show a welcome banner in the hint area
        const hint = document.getElementById('rounds-max-hint');
        if (hint && GameState.annotatorSlices) {
            const slice = GameState.annotatorSlices.find(s => s.annotator_id === preAssigned);
            if (slice) {
                hint.textContent =
                    `Slot pre-assigned: ${slice.label} (locations ${slice.start_idx + 1}\u2013${slice.end_idx})`;
                hint.style.color = '#34d399';
            }
        }

        // Show server welcome message
        if (data.message) {
            console.log('[Login]', data.message);
        }
    }

    console.log(`Verified session for ${username}`);
}

// Load locations from JSON file
async function loadLocations() {
    try {
        const response = await fetch('/api/locations');
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        const data = await response.json();
        GameState.locations = data.locations;

        if (!GameState.locations || GameState.locations.length === 0) {
            throw new Error('No locations available');
        }
        console.log(`✅ Loaded ${GameState.locations.length} locations`);
    } catch (error) {
        console.error('Error loading locations:', error);
        const startBtn = document.getElementById('start-btn');
        if (startBtn) {
            startBtn.disabled = true;
            startBtn.textContent = 'Error Loading Game';
        }
        alert('Failed to load game locations. Please refresh the page or check if the server is running.');
    }
}

// Setup all event listeners
function setupEventListeners() {
    document.getElementById('login-btn').addEventListener('click', handleLogin);

    // Allow Enter key to login
    document.getElementById('username').addEventListener('keypress', (e) => {
        if (e.key === 'Enter') handleLogin();
    });

    document.getElementById('start-btn').addEventListener('click', () => startGame(false));
    document.getElementById('reset-btn').addEventListener('click', () => {
        if (confirm('Are you sure you want to RESET? All progress in this 400-round session will be lost.')) {
            startGame(true);
        }
    });
    document.getElementById('guess-btn').addEventListener('click', makeGuess);
    document.getElementById('rounds-dec').addEventListener('click', () => adjustRounds(-10));
    document.getElementById('next-round-btn').addEventListener('click', nextRound);
    document.getElementById('play-again-btn').addEventListener('click', resetGame);
    document.getElementById('return-btn').addEventListener('click', returnToStart);
    document.getElementById('map-toggle').addEventListener('click', toggleMap);

    // Also toggle map when clicking on the collapsed map
    document.getElementById('map-container').addEventListener('click', function (e) {
        if (!GameState.mapExpanded && e.target.id !== 'guess-btn') {
            toggleMap();
        }
    });

    // Observations panel toggle
    document.getElementById('obs-toggle').addEventListener('click', toggleObservations);

    // Observations panel — clicking collapsed panel also expands
    document.getElementById('observations-panel').addEventListener('click', function (e) {
        if (!GameState.obsExpanded && e.target.id !== 'observations-input') {
            toggleObservations();
        }
    });

    // Character count + observation effort tracking
    document.getElementById('observations-input').addEventListener('input', function () {
        document.getElementById('obs-char-count').textContent = this.value.length;
        GameState.obsEditCount++;
        if (GameState.obsFirstTypedTs === null && GameState.roundStartTime) {
            GameState.obsFirstTypedTs = parseFloat(((Date.now() - GameState.roundStartTime) / 1000).toFixed(2));
        }
    });

    // Rounds picker
    document.getElementById('rounds-dec').addEventListener('click', () => adjustRounds(-1));
    document.getElementById('rounds-inc').addEventListener('click', () => adjustRounds(+1));
    document.getElementById('rounds-input').addEventListener('change', clampRounds);
    document.getElementById('rounds-input').addEventListener('keypress', (e) => {
        if (e.key === 'Enter') document.getElementById('start-btn').click();
    });

    // Annotator selector
    document.querySelectorAll('.annotator-card').forEach(btn => {
        btn.addEventListener('click', () => selectAnnotator(parseInt(btn.dataset.ann)));
    });

    // Export buttons
    document.getElementById('export-btn').addEventListener('click', exportSession);
    document.getElementById('export-final-btn').addEventListener('click', exportSession);

    // Mic / Speech-to-text button
    setupMicButton();
}

// ── Speech-to-Text via Groq Whisper ─────────────────────────────────────────

let _mediaRecorder = null;
let _audioChunks = [];
let _isRecording = false;
let _transcriptionPromise = null; // Track active transcription
let _onTranscriptionComplete = null; // Callback for waiting
let _sttLock = false; // Flag to prevent guess until STT is done




function setupMicButton() {
    const micBtn = document.getElementById('mic-btn');
    if (!micBtn) return;

    micBtn.addEventListener('click', async () => {
        if (_isRecording) {
            // Stop recording
            _mediaRecorder.stop();
        } else {
            // Start recording
            await startRecording();
        }
    });
}

async function startRecording() {
    const micBtn = document.getElementById('mic-btn');
    const micStatus = document.getElementById('mic-status');

    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

        // Prefer webm/opus for Whisper compatibility; fall back to default
        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
            ? 'audio/webm;codecs=opus'
            : MediaRecorder.isTypeSupported('audio/webm')
                ? 'audio/webm'
                : '';

        _mediaRecorder = mimeType
            ? new MediaRecorder(stream, { mimeType })
            : new MediaRecorder(stream);

        _audioChunks = [];
        _isRecording = true;

        micBtn.textContent = '⏹ Stop';
        micBtn.classList.add('recording');
        micStatus.classList.remove('hidden');

        _mediaRecorder.ondataavailable = (e) => {
            if (e.data.size > 0) _audioChunks.push(e.data);
        };

        _mediaRecorder.onstop = async () => {
            _isRecording = false;
            _transcriptionPromise = (async () => {
                try {
                    // Stop all tracks to release the mic
                    stream.getTracks().forEach(t => t.stop());

                    micBtn.textContent = '⏳ Transcribing…';
                    micBtn.classList.remove('recording');
                    micBtn.classList.add('transcribing');
                    micBtn.disabled = true;
                    micStatus.classList.add('hidden');

                    const ext = _mediaRecorder.mimeType.includes('webm') ? 'webm' : 'ogg';
                    const blob = new Blob(_audioChunks, { type: _mediaRecorder.mimeType });
                    await sendForTranscription(blob, `recording.${ext}`);
                } finally {
                    micBtn.textContent = '🎙 Speak';
                    micBtn.classList.remove('transcribing');
                    micBtn.disabled = false;
                    _transcriptionPromise = null;
                    _sttLock = false; // Release the lock
                    
                    // Signal completion if anyone is waiting (e.g. makeGuess)

                    if (_onTranscriptionComplete) {
                        _onTranscriptionComplete();
                        _onTranscriptionComplete = null;
                    }
                }
            })();
        };

        _mediaRecorder.start();

    } catch (err) {
        console.error('Mic error:', err);
        if (err.name === 'NotAllowedError') {
            alert('Microphone access denied. Please allow mic access in your browser settings.');
        } else {
            alert(`Could not start recording: ${err.message}`);
        }
    }
}

async function sendForTranscription(blob, filename) {
    const textarea = document.getElementById('observations-input');

    try {
        const formData = new FormData();
        formData.append('audio', blob, filename);

        const res = await fetch('/api/transcribe', {
            method: 'POST',
            body: formData,
        });

        if (!res.ok) {
            const err = await res.json().catch(() => ({ detail: res.statusText }));
            throw new Error(err.detail || res.statusText);
        }

        const data = await res.json();
        const transcript = (data.text || '').trim();

        if (transcript) {
            // Append to existing text (non-destructive)
            const current = textarea.value.trim();
            textarea.value = current
                ? current + ' ' + transcript
                : transcript;
            document.getElementById('obs-char-count').textContent = textarea.value.length;
            textarea.focus();
            console.log(`[STT] Transcript: "${transcript}"`);
            // Track mic usage
            GameState.micUses++;
            if (GameState.obsFirstTypedTs === null && GameState.roundStartTime) {
                GameState.obsFirstTypedTs = parseFloat(((Date.now() - GameState.roundStartTime) / 1000).toFixed(2));
            }
        } else {
            console.warn('[STT] Empty transcript returned');
        }
    } catch (e) {
        console.error('[STT] Transcription error:', e);
        alert(`Transcription failed: ${e.message}`);
    }
}

// ── Telemetry Logging ───────────────────────────────────────────────────────

function logAction(type, val) {
    if (!GameState.roundStartTime) return;

    const ts = (Date.now() - GameState.roundStartTime) / 1000;

    // Record time to first interaction
    if (GameState.firstActionTs === null) {
        GameState.firstActionTs = parseFloat(ts.toFixed(2));
    }

    GameState.actions.push({
        type: type,
        ts: parseFloat(ts.toFixed(2)),
        val: val
    });

    if (type === 'rotate') GameState.rotation_actions++;
    if (type === 'move') GameState.move_actions++;
    if (type === 'zoom') GameState.zoom_actions++;
}

function selectAnnotator(annId, locked = false) {
    GameState.selectedAnnotatorId = annId;

    document.querySelectorAll('.annotator-card').forEach(btn => {
        const id = parseInt(btn.dataset.ann);
        const isThis = id === annId;
        btn.classList.toggle('selected', isThis);
        if (locked) {
            // Disable the other cards so the user can't switch
            btn.disabled = !isThis;
            btn.style.opacity = isThis ? '1' : '0.35';
            btn.style.cursor  = isThis ? 'default' : 'not-allowed';
        }
    });

    const startBtn = document.getElementById('start-btn');
    startBtn.disabled = false;
    startBtn.textContent = locked
        ? `Start Game \u2014 Annotator ${annId}`
        : `Start Game (Annotator ${annId})`;
}

async function exportSession() {
    if (!GameState.gameId) {
        alert('No active game to export.');
        return;
    }
    try {
        const res = await fetch(`/api/human/export/${GameState.gameId}`);
        if (!res.ok) throw new Error(res.statusText);
        const blob = await res.blob();
        const disposition = res.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="(.+)"/);
        const filename = match ? match[1] : `human_baseline_${GameState.gameId}.json`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    } catch (e) {
        alert(`Export failed: ${e.message}`);
    }
}

function adjustRounds(delta) {
    const input = document.getElementById('rounds-input');
    let val = (parseInt(input.value) || 5) + delta;
    val = Math.max(1, Math.min(GameState.maxRounds, val));
    input.value = val;
}

function clampRounds() {
    const input = document.getElementById('rounds-input');
    let val = parseInt(input.value) || 1;
    val = Math.max(1, Math.min(GameState.maxRounds, val));
    input.value = val;
}

// Toggle observations panel
function toggleObservations() {
    const panel = document.getElementById('observations-panel');

    GameState.obsExpanded = !GameState.obsExpanded;

    if (GameState.obsExpanded) {
        panel.classList.remove('obs-collapsed');
        panel.classList.add('obs-expanded');
        panel.classList.remove('obs-pulse');
        // Focus textarea
        setTimeout(() => {
            document.getElementById('observations-input').focus();
        }, 350);
    } else {
        panel.classList.remove('obs-expanded');
        panel.classList.add('obs-collapsed');
    }
}

// Toggle map expansion
function toggleMap() {
    const mapContainer = document.getElementById('map-container');
    const toggleIcon = document.querySelector('.toggle-icon');

    GameState.mapExpanded = !GameState.mapExpanded;

    if (GameState.mapExpanded) {
        mapContainer.classList.remove('map-collapsed');
        mapContainer.classList.add('map-expanded');
        toggleIcon.textContent = '▼';
    } else {
        mapContainer.classList.remove('map-expanded');
        mapContainer.classList.add('map-collapsed');
        toggleIcon.textContent = '▲';
    }

    // Trigger map resize after animation
    setTimeout(() => {
        if (GameState.map) {
            google.maps.event.trigger(GameState.map, 'resize');
        }
    }, 300);
}

// Start the game
async function startGame(forceReset = false) {
    const chosenRounds = parseInt(document.getElementById('rounds-input').value) || 5;

    GameState.gameId = null;

    // --- Tell backend to start a game session ---
    try {
        const params = new URLSearchParams({
            total_rounds: chosenRounds,
            force_reset: forceReset
        });
        if (GameState.sessionId) params.append('session_id', GameState.sessionId);
        if (GameState.selectedAnnotatorId) params.append('annotator_id', GameState.selectedAnnotatorId);

        const res = await fetch(`/api/agent/start-game?${params}`, { method: 'POST' });
        if (res.ok) {
            const data = await res.json();
            GameState.gameId = data.game_id;
            GameState.totalRounds = data.total_rounds;
            GameState.currentRound = data.current_round || 0;
            GameState.selectedLocations = data.selected_locations; // SYNC LOCATIONS
            
            if (data.resumed) {
                console.log(`[Game] Resumed session ${GameState.gameId} at round ${GameState.currentRound + 1}`);
            } else {
                console.log(`[Game] Started NEW game ${GameState.gameId} | Annotator: ${data.annotator_id} | Rounds: ${data.total_rounds}`);
            }
        } else {
            // Fall back to client-side only
            GameState.totalRounds = Math.min(chosenRounds, GameState.locations.length);
            console.warn('[Game] Backend start-game failed, running client-side only');
        }
    } catch (e) {
        console.warn('[Game] Backend error during start-game:', e);
    }

    if (!GameState.selectedLocations || GameState.selectedLocations.length === 0) {
        // Fallback: local selection if backend failed or didn't return them
        GameState.selectedLocations = selectAnnotatorLocations(GameState.totalRounds);
    }

    // Show game screen
    showScreen('game-screen');
    initGuessMap();
    startRound();
}

// Select locations for current annotator slot (sequential, matching backend)
function selectAnnotatorLocations(count) {
    if (GameState.selectedAnnotatorId && GameState.annotatorSlices) {
        const slice = GameState.annotatorSlices.find(s => s.annotator_id === GameState.selectedAnnotatorId);
        if (slice) {
            const pool = GameState.locations.slice(slice.start_idx, slice.end_idx);
            return pool.slice(0, count);
        }
    }
    // No annotator selected — random
    return selectRandomLocations(count);
}

// Select random locations from the pool
function selectRandomLocations(count) {
    const shuffled = [...GameState.locations].sort(() => Math.random() - 0.5);
    return shuffled.slice(0, count);
}

// Initialize the guessing map
function initGuessMap() {
    GameState.map = new google.maps.Map(document.getElementById('map'), {
        center: { lat: 20, lng: 0 },
        zoom: 1,
        minZoom: 1,
        maxZoom: 18,
        streetViewControl: false,
        mapTypeControl: false,
        fullscreenControl: false,
        styles: getMapStyles()
    });

    // Add click listener for placing guess marker
    GameState.map.addListener('click', (e) => {
        placeGuessMarker(e.latLng);
    });
}

// Get custom map styles (dark theme)
function getMapStyles() {
    return [
        { elementType: "geometry", stylers: [{ color: "#242f3e" }] },
        { elementType: "labels.text.stroke", stylers: [{ color: "#242f3e" }] },
        { elementType: "labels.text.fill", stylers: [{ color: "#746855" }] },
        {
            featureType: "administrative.locality",
            elementType: "labels.text.fill",
            stylers: [{ color: "#d59563" }]
        },
        {
            featureType: "poi",
            elementType: "labels.text.fill",
            stylers: [{ color: "#d59563" }]
        },
        {
            featureType: "poi.park",
            elementType: "geometry",
            stylers: [{ color: "#263c3f" }]
        },
        {
            featureType: "poi.park",
            elementType: "labels.text.fill",
            stylers: [{ color: "#6b9a76" }]
        },
        {
            featureType: "road",
            elementType: "geometry",
            stylers: [{ color: "#38414e" }]
        },
        {
            featureType: "road",
            elementType: "geometry.stroke",
            stylers: [{ color: "#212a37" }]
        },
        {
            featureType: "road",
            elementType: "labels.text.fill",
            stylers: [{ color: "#9ca5b3" }]
        },
        {
            featureType: "road.highway",
            elementType: "geometry",
            stylers: [{ color: "#746855" }]
        },
        {
            featureType: "road.highway",
            elementType: "geometry.stroke",
            stylers: [{ color: "#1f2835" }]
        },
        {
            featureType: "road.highway",
            elementType: "labels.text.fill",
            stylers: [{ color: "#f3d19c" }]
        },
        {
            featureType: "transit",
            elementType: "geometry",
            stylers: [{ color: "#2f3948" }]
        },
        {
            featureType: "transit.station",
            elementType: "labels.text.fill",
            stylers: [{ color: "#d59563" }]
        },
        {
            featureType: "water",
            elementType: "geometry",
            stylers: [{ color: "#17263c" }]
        },
        {
            featureType: "water",
            elementType: "labels.text.fill",
            stylers: [{ color: "#515c6d" }]
        },
        {
            featureType: "water",
            elementType: "labels.text.stroke",
            stylers: [{ color: "#17263c" }]
        }
    ];
}

// Start a new round
function startRound() {
    const location = GameState.selectedLocations[GameState.currentRound];

    // Store current location (for agent analysis access)
    GameState.currentLocation = location;

    // Reset Telemetry for this round
    GameState.roundStartTime = Date.now();
    GameState.actions = [];
    GameState.rotation_actions = 0;
    GameState.move_actions = 0;
    GameState.zoom_actions = 0;
    // Reset extended telemetry
    GameState.panoSequence = [];
    GameState.svPositions = [];
    GameState.firstActionTs = null;
    GameState.firstMapClickTs = null;
    GameState.mapAdjustments = 0;
    GameState.micUses = 0;
    GameState.obsEditCount = 0;
    GameState.obsFirstTypedTs = null;
    GameState.guessPlacedBeforeObs = false;
    // Start live round timer
    if (GameState._timerInterval) clearInterval(GameState._timerInterval);
    const timerEl = document.getElementById('hud-timer');
    if (timerEl) {
        timerEl.textContent = '00:00';
        GameState._timerInterval = setInterval(() => {
            const elapsed = Math.floor((Date.now() - GameState.roundStartTime) / 1000);
            const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
            const ss = String(elapsed % 60).padStart(2, '0');
            timerEl.textContent = `${mm}:${ss}`;
        }, 1000);
    }

    // Clear observations input for the new round
    const obsInput = document.getElementById('observations-input');
    if (obsInput) {
        obsInput.value = '';
        document.getElementById('obs-char-count').textContent = '0';
    }

    // Save start position
    GameState.startPosition = {
        lat: location.lat,
        lng: location.lng,
        heading: location.heading || 0,
        pitch: location.pitch || 0
    };

    // Update HUD
    updateHUD();

    // Remove previous guess marker
    if (GameState.guessMarker) {
        GameState.guessMarker.setMap(null);
        GameState.guessMarker = null;
    }

    // Reset guess button
    document.getElementById('guess-btn').disabled = true;

    // Reset map view
    if (GameState.map) {
        GameState.map.setCenter({ lat: 20, lng: 0 });
        GameState.map.setZoom(1);
    }

    // Collapse map
    if (GameState.mapExpanded) {
        toggleMap();
    }



    // Collapse observations panel & add gentle pulse to remind
    const obsPanel = document.getElementById('observations-panel');
    if (GameState.obsExpanded) {
        toggleObservations();
    }
    obsPanel.classList.add('obs-pulse');

    // Initialize Street View panorama
    initStreetView(location);
}

// Initialize Street View for current location
function initStreetView(location) {
    const panoramaOptions = {
        position: { lat: location.lat, lng: location.lng },
        pov: {
            heading: location.heading || 0,
            pitch: location.pitch || 0
        },
        zoom: 0,
        addressControl: false,
        showRoadLabels: false,
        linksControl: true,
        panControl: true,
        enableCloseButton: false,
        fullscreenControl: false
    };

    if (GameState.panorama) {
        GameState.panorama.setPosition({ lat: location.lat, lng: location.lng });
        GameState.panorama.setPov({
            heading: location.heading || 0,
            pitch: location.pitch || 0
        });
    } else {
        GameState.panorama = new google.maps.StreetViewPanorama(
            document.getElementById('panorama'),
            panoramaOptions
        );

        // Telemetry Listeners
        GameState.panorama.addListener('pano_changed', () => {
            const pos = GameState.panorama.getPosition();
            const panoId = GameState.panorama.getPano();
            if (pos) {
                const lat = parseFloat(pos.lat().toFixed(6));
                const lng = parseFloat(pos.lng().toFixed(6));
                const ts = GameState.roundStartTime
                    ? parseFloat(((Date.now() - GameState.roundStartTime) / 1000).toFixed(2))
                    : 0;
                logAction('move', { lat, lng });
                // Extended: record pano ID and position for path reconstruction
                if (panoId) GameState.panoSequence.push(panoId);
                GameState.svPositions.push({ lat, lng, ts });
            }
        });

        let povTimeout;
        GameState.panorama.addListener('pov_changed', () => {
            // Throttle POV changes to avoid flooding (only log every 500ms of active rotation)
            clearTimeout(povTimeout);
            povTimeout = setTimeout(() => {
                const pov = GameState.panorama.getPov();
                logAction('rotate', { heading: pov.heading, pitch: pov.pitch });
            }, 500);
        });

        GameState.panorama.addListener('zoom_changed', () => {
            logAction('zoom', GameState.panorama.getZoom());
        });
    }
}

// Return to start position
function returnToStart() {
    if (GameState.panorama && GameState.startPosition) {
        GameState.panorama.setPosition({
            lat: GameState.startPosition.lat,
            lng: GameState.startPosition.lng
        });
        GameState.panorama.setPov({
            heading: GameState.startPosition.heading,
            pitch: GameState.startPosition.pitch
        });
    }
}

// Place guess marker on map
function placeGuessMarker(latLng) {
    // Track time to first map click
    if (GameState.firstMapClickTs === null && GameState.roundStartTime) {
        GameState.firstMapClickTs = parseFloat(((Date.now() - GameState.roundStartTime) / 1000).toFixed(2));
        // Note whether observations were empty when pin was first placed
        const obsVal = (document.getElementById('observations-input').value || '').trim();
        GameState.guessPlacedBeforeObs = (obsVal.length === 0);
    }
    // Count every pin placement/repositioning
    GameState.mapAdjustments++;

    if (GameState.guessMarker) {
        GameState.guessMarker.setPosition(latLng);
    } else {
        GameState.guessMarker = new google.maps.Marker({
            position: latLng,
            map: GameState.map,
            icon: {
                path: google.maps.SymbolPath.CIRCLE,
                scale: 10,
                fillColor: '#f59e0b',
                fillOpacity: 1,
                strokeColor: '#ffffff',
                strokeWeight: 3
            },
            draggable: true
        });
    }

    // Enable guess button
    document.getElementById('guess-btn').disabled = false;
}

// Make a guess
async function makeGuess() {
    if (!GameState.guessMarker || GameState.isSubmitting) return;

    GameState.isSubmitting = true;
    const guessBtn = document.getElementById('guess-btn');
    guessBtn.disabled = true;
    guessBtn.textContent = 'Submitting...';


    // Fix: If recording or transcribing, wait for it to finish
    if (_isRecording || _transcriptionPromise || _sttLock) {
        console.log('[Game] Waiting for STT to finish...');
        _sttLock = true; // Ensure lock is on
        if (_isRecording && _mediaRecorder) {
            _mediaRecorder.stop();
        }

        // Poll until _sttLock is released in the 'finally' block of onstop
        let waitAttempts = 0;
        while (_sttLock && waitAttempts < 80) { // Max 8 seconds
            await new Promise(r => setTimeout(r, 100));
            waitAttempts++;
        }
        console.log('[Game] STT lock released.');
    }

    // Final short delay to ensure DOM textarea value is stable
    await new Promise(r => setTimeout(r, 200));

    const guessPosition = GameState.guessMarker.getPosition();
    const actualLocation = GameState.selectedLocations[GameState.currentRound];

    // Capture observations (DO THIS AFTER TRANSCRIPTION)
    const observations = document.getElementById('observations-input').value.trim();
    console.log(`[Game] FINAL CAPTURED OBS: "${observations}" (Length: ${observations.length})`);

    // Stop live timer
    if (GameState._timerInterval) {
        clearInterval(GameState._timerInterval);
        GameState._timerInterval = null;
    }

    // Telemetry calculation
    const duration = (Date.now() - GameState.roundStartTime) / 1000;
    const totalActions = GameState.rotation_actions + GameState.move_actions + GameState.zoom_actions;

    // Derived Street View movement metrics
    const svPos = GameState.svPositions;
    let svDistTraveled = 0;
    let maxDisplacement = 0;
    for (let i = 1; i < svPos.length; i++) {
        svDistTraveled += calculateDistance(svPos[i-1].lat, svPos[i-1].lng, svPos[i].lat, svPos[i].lng) * 1000;
    }
    if (GameState.startPosition && svPos.length > 0) {
        for (const p of svPos) {
            const d = calculateDistance(GameState.startPosition.lat, GameState.startPosition.lng, p.lat, p.lng) * 1000;
            if (d > maxDisplacement) maxDisplacement = d;
        }
    }
    const uniquePanos = new Set(GameState.panoSequence).size;

    // Calculate distance
    const distance = calculateDistance(
        guessPosition.lat(),
        guessPosition.lng(),
        actualLocation.lat,
        actualLocation.lng
    );

    // Calculate points
    const points = calculatePoints(distance);

    const roundData = {
        location: actualLocation,
        guess: { lat: guessPosition.lat(), lng: guessPosition.lng() },
        observations: observations,
        distance: distance,
        points: points,
        // Basic telemetry
        duration_seconds: parseFloat(duration.toFixed(2)),
        total_actions: totalActions,
        rotation_actions: GameState.rotation_actions,
        move_actions: GameState.move_actions,
        zoom_actions: GameState.zoom_actions,
        actions: [...GameState.actions],
        // Extended: Street View movement
        pano_sequence: [...GameState.panoSequence],
        sv_positions: [...GameState.svPositions],
        unique_panos_visited: uniquePanos,
        sv_distance_traveled_m: parseFloat(svDistTraveled.toFixed(1)),
        max_sv_displacement_m: parseFloat(maxDisplacement.toFixed(1)),
        // Extended: time signals
        time_to_first_action_s: GameState.firstActionTs,
        time_to_first_map_click_s: GameState.firstMapClickTs,
        map_adjustments: GameState.mapAdjustments,
        // Extended: annotation effort
        mic_used: GameState.micUses > 0,
        mic_transcription_count: GameState.micUses,
        obs_edit_count: GameState.obsEditCount,
        obs_first_typed_ts: GameState.obsFirstTypedTs,
        guess_placed_before_obs: GameState.guessPlacedBeforeObs,
    };

    // Store round score locally
    GameState.roundScores.push(roundData);

    // --- Sync with Backend (Checkpoints) ---
    if (GameState.gameId) {
        try {
            await fetch(`/api/agent/game/${GameState.gameId}/guess`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    lat: guessPosition.lat(),
                    lng: guessPosition.lng(),
                    observations: observations,
                    // Basic telemetry
                    duration_seconds: roundData.duration_seconds,
                    total_actions: roundData.total_actions,
                    rotation_actions: roundData.rotation_actions,
                    move_actions: roundData.move_actions,
                    zoom_actions: roundData.zoom_actions,
                    actions: roundData.actions,
                    // Extended metrics
                    pano_sequence: roundData.pano_sequence,
                    sv_positions: roundData.sv_positions,
                    unique_panos_visited: roundData.unique_panos_visited,
                    sv_distance_traveled_m: roundData.sv_distance_traveled_m,
                    max_sv_displacement_m: roundData.max_sv_displacement_m,
                    time_to_first_action_s: roundData.time_to_first_action_s,
                    time_to_first_map_click_s: roundData.time_to_first_map_click_s,
                    map_adjustments: roundData.map_adjustments,
                    mic_used: roundData.mic_used,
                    mic_transcription_count: roundData.mic_transcription_count,
                    obs_edit_count: roundData.obs_edit_count,
                    obs_first_typed_ts: roundData.obs_first_typed_ts,
                    guess_placed_before_obs: roundData.guess_placed_before_obs,
                })
            });
        } catch (e) {
            console.error('[Game] Guess sync failed:', e);
        }
    }

    // Save observations locally
    GameState.observations.push(observations);

    // Update total score
    GameState.score += points;

    GameState.isSubmitting = false;
    guessBtn.disabled = false;
    guessBtn.textContent = 'Make Guess';

    // Show result screen
    showRoundResult(actualLocation, guessPosition, distance, points, observations);
}

// Calculate distance using Haversine formula
function calculateDistance(lat1, lon1, lat2, lon2) {
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);

    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return EARTH_RADIUS_KM * c;
}

function toRad(deg) {
    return deg * (Math.PI / 180);
}

// Calculate points based on distance
function calculatePoints(distance) {
    const points = Math.round(MAX_POINTS_PER_ROUND * Math.exp(-distance / 2000));
    return Math.max(0, Math.min(MAX_POINTS_PER_ROUND, points));
}

// Show round result
function showRoundResult(actualLocation, guessPosition, distance, points, observations) {
    showScreen('result-screen');

    // Update result info
    document.getElementById('result-location').textContent = actualLocation.name;
    document.getElementById('result-distance').textContent = formatDistance(distance);
    document.getElementById('result-points').textContent = points.toLocaleString();

    // Animate points bar
    const pointsBar = document.getElementById('points-bar');
    const percentage = (points / MAX_POINTS_PER_ROUND) * 100;
    setTimeout(() => {
        pointsBar.style.width = percentage + '%';
    }, 100);

    // Show observations in result
    const obsContainer = document.getElementById('result-observations');
    const obsText = document.getElementById('result-obs-text');
    if (observations && observations.length > 0) {
        obsText.textContent = observations;
        obsContainer.classList.remove('hidden');
    } else {
        obsContainer.classList.add('hidden');
    }

    // Update button text
    const nextBtn = document.getElementById('next-round-btn');
    if (GameState.currentRound >= GameState.totalRounds - 1) {
        nextBtn.textContent = 'See Final Results';
    } else {
        nextBtn.textContent = 'Next Round';
    }

    // Initialize result map
    initResultMap(actualLocation, guessPosition);
}

// Format distance for display
function formatDistance(distance) {
    if (distance < 1) {
        return Math.round(distance * 1000) + ' m';
    } else if (distance < 100) {
        return distance.toFixed(1) + ' km';
    } else {
        return Math.round(distance).toLocaleString() + ' km';
    }
}

// Initialize result map showing both markers and line
function initResultMap(actualLocation, guessPosition) {
    const actualLatLng = { lat: actualLocation.lat, lng: actualLocation.lng };
    const guessLatLng = { lat: guessPosition.lat(), lng: guessPosition.lng() };

    // Create bounds to fit both markers
    const bounds = new google.maps.LatLngBounds();
    bounds.extend(actualLatLng);
    bounds.extend(guessLatLng);

    // Initialize map
    GameState.resultMap = new google.maps.Map(document.getElementById('result-map'), {
        center: bounds.getCenter(),
        zoom: 2,
        streetViewControl: false,
        mapTypeControl: false,
        fullscreenControl: false,
        styles: getMapStyles()
    });

    // Fit bounds with padding
    GameState.resultMap.fitBounds(bounds, { padding: 50 });

    // Add actual location marker (green)
    new google.maps.Marker({
        position: actualLatLng,
        map: GameState.resultMap,
        icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: 12,
            fillColor: '#22c55e',
            fillOpacity: 1,
            strokeColor: '#ffffff',
            strokeWeight: 3
        },
        title: 'Actual Location'
    });

    // Add guess marker (orange)
    new google.maps.Marker({
        position: guessLatLng,
        map: GameState.resultMap,
        icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: 10,
            fillColor: '#f59e0b',
            fillOpacity: 1,
            strokeColor: '#ffffff',
            strokeWeight: 3
        },
        title: 'Your Guess'
    });

    // Draw line between markers
    new google.maps.Polyline({
        path: [actualLatLng, guessLatLng],
        geodesic: true,
        strokeColor: '#ef4444',
        strokeOpacity: 0.8,
        strokeWeight: 3,
        map: GameState.resultMap
    });
}

// Go to next round
function nextRound() {
    // Reset points bar
    document.getElementById('points-bar').style.width = '0%';

    GameState.currentRound++;

    if (GameState.currentRound >= GameState.totalRounds) {
        showFinalResults();
    } else {
        showScreen('game-screen');
        startRound();
    }
}

// Show final results
function showFinalResults() {
    showScreen('final-screen');

    // Update final score
    document.getElementById('final-score').textContent = GameState.score.toLocaleString();

    // Build rounds summary
    const summaryContainer = document.getElementById('rounds-summary');
    summaryContainer.innerHTML = '';

    GameState.roundScores.forEach((round, index) => {
        const roundDiv = document.createElement('div');
        roundDiv.className = 'round-summary-item';

        // Truncate observations for summary
        const obsPreview = round.observations
            ? (round.observations.length > 60
                ? round.observations.substring(0, 60) + '…'
                : round.observations)
            : '';

        let html = `
            <span class="round-number">Round ${index + 1}</span>
            <span class="round-location">${round.location.name}</span>
            <span class="round-distance">${formatDistance(round.distance)}</span>
            <span class="round-points">${round.points.toLocaleString()} pts</span>
        `;

        if (obsPreview) {
            html += `<span class="round-obs">📝 ${obsPreview}</span>`;
        }

        roundDiv.innerHTML = html;
        summaryContainer.appendChild(roundDiv);
    });
}

// Reset and play again
function resetGame() {
    GameState.currentRound = 0;
    GameState.score = 0;
    GameState.roundScores = [];
    GameState.observations = [];

    if (GameState.guessMarker) {
        GameState.guessMarker.setMap(null);
        GameState.guessMarker = null;
    }

    showScreen('start-screen');
}

// Update HUD display
function updateHUD() {
    document.getElementById('round-display').textContent =
        `${GameState.currentRound + 1}/${GameState.totalRounds}`;
    document.getElementById('score-display').textContent =
        GameState.score.toLocaleString();
}

// Show/hide screens
function showScreen(screenId) {
    const screens = document.querySelectorAll('.screen');
    screens.forEach(screen => {
        if (screen.id === screenId) {
            screen.classList.remove('hidden');
        } else {
            screen.classList.add('hidden');
        }
    });
}

// Export functions for Google Maps callback and Playwright automation
window.initGame = initGame;
window.placeGuessMarker = placeGuessMarker;
