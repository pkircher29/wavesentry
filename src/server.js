const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('node:crypto');
const { spawn, spawnSync, execSync } = require('child_process');
const os = require('os');
const { pipeline } = require('node:stream/promises');
const { exportPlan, withExport } = require('./audio-export');
const isWindows = os.platform() === 'win32';
const {
  assertCaptureDevice,
  buildCaptureProcessSpec,
  createTrackFilename,
  finalizeOwnedRecording,
  isDedicatedInputDevice,
  normalizeTrackMetadata,
  publishOwnedRecording
} = require('./owned-audio.js');

const { RATE, FRAME_BYTES, PcmWindows, WavWriter, levels } = require('./pcm.js');
const { helperPath, isWindowsOutput, parseWindowsOutputs } = require('./windows-loopback');

const app = express();
const server = http.createServer(app);
const LOOPBACK_HOST = '127.0.0.1';
const PORT = process.env.PORT || 3000;

let RECORDINGS_DIR;
if (process.versions.electron) {
  try {
    const { app: electronApp } = require('electron');
    if (electronApp && typeof electronApp.getPath === 'function') {
      RECORDINGS_DIR = path.join(electronApp.getPath('userData'), 'recordings');
    }
  } catch (_error) {
    // Electron may be unavailable in a plain Node process or packaging step.
  }
}

if (!RECORDINGS_DIR) {
  RECORDINGS_DIR = process.env.RECORDINGS_DIR || path.join(process.cwd(), 'recordings');
}

const METADATA_FILE = path.join(RECORDINGS_DIR, '.metadata.json');
const STAGING_DIR = path.join(RECORDINGS_DIR, '.staging');
const BREAK_WAVE_PUBLISH_DIR = process.env.BREAK_WAVE_PUBLISH_DIR
  ? path.resolve(process.env.BREAK_WAVE_PUBLISH_DIR)
  : null;

// Ensure recordings directory exists
if (!fs.existsSync(RECORDINGS_DIR)) {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
}
if (!fs.existsSync(STAGING_DIR)) {
  fs.mkdirSync(STAGING_DIR, { recursive: true });
}

// Helper: Metadata Management
function loadAllMetadata() {
  try {
    if (fs.existsSync(METADATA_FILE)) {
      const raw = fs.readFileSync(METADATA_FILE, 'utf8');
      return JSON.parse(raw);
    }
  } catch (err) {
    console.error('Error reading metadata file:', err.message);
  }
  return {};
}

function saveAllMetadata(meta) {
  const temporaryPath = `${METADATA_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(meta, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporaryPath, METADATA_FILE);
    return true;
  } catch (err) {
    try {
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
    } catch (_cleanupError) {}
    console.error('Error writing metadata file:', err.message);
    return false;
  }
}

function getRecordingMetadata(filename) {
  const all = loadAllMetadata();
  return all[filename] || {
    title: filename.replace(/\.[^/.]+$/, '').replace(/_/g, ' '),
    artist: 'Unknown Artist',
    tags: [],
    notes: '',
    favorite: false,
    sourceKind: 'unknown',
    updatedAt: Date.now()
  };
}

function updateRecordingMetadata(filename, updates) {
  const all = loadAllMetadata();
  const current = all[filename] || {
    title: filename.replace(/\.[^/.]+$/, '').replace(/_/g, ' '),
    artist: 'Unknown Artist',
    tags: [],
    notes: '',
    favorite: false,
    sourceKind: 'unknown'
  };

  all[filename] = {
    ...current,
    ...updates,
    updatedAt: Date.now()
  };
  if (!saveAllMetadata(all)) {
    throw new Error('Failed to persist recording metadata');
  }
  return all[filename];
}

function deleteRecordingMetadata(filename) {
  const all = loadAllMetadata();
  if (Object.hasOwn(all, filename)) {
    delete all[filename];
    return saveAllMetadata(all);
  }
  return true;
}

function readWavDurationSeconds(filePath, fallbackSizeBytes = 0) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(128);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 44) return null;
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      return null;
    }

    let offset = 12;
    let byteRate = 0;
    let dataBytes = Math.max(0, fallbackSizeBytes - 44);

    while (offset + 8 <= bytesRead) {
      const chunkId = header.toString('ascii', offset, offset + 4);
      const chunkSize = header.readUInt32LE(offset + 4);
      if (chunkId === 'fmt ' && offset + 20 <= bytesRead) {
        byteRate = header.readUInt32LE(offset + 16);
      } else if (chunkId === 'data') {
        if (chunkSize > 0 && chunkSize <= fallbackSizeBytes) {
          dataBytes = chunkSize;
        }
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }

    if (byteRate <= 0) {
      byteRate = 44100 * 2 * 2;
    }
    if (dataBytes <= 0) return 0;
    return Math.max(1, Math.round(dataBytes / byteRate));
  } catch (_err) {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_closeErr) {}
    }
  }
}

function isValidFilename(filename) {
  if (!filename || typeof filename !== 'string' || filename === '.' || filename === '..') return false;
  if (filename.length > 240 || /[<>:"|?*\u0000-\u001f]/.test(filename)) return false;
  if (/[. ]$/.test(filename)) return false;
  return path.posix.basename(filename) === filename && path.win32.basename(filename) === filename;
}

function isAllowedBrowserOrigin(origin, localPort) {
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || origin === 'null') return false;
  try {
    const parsed = new URL(origin);
    const port = parsed.port || (parsed.protocol === 'http:' ? '80' : '443');
    return parsed.protocol === 'http:' &&
      (parsed.hostname === LOOPBACK_HOST || parsed.hostname === 'localhost') &&
      port === String(localPort);
  } catch (_error) {
    return false;
  }
}

function getRequestLocalPort(req) {
  const address = server.address();
  return address && typeof address === 'object' ? address.port : req.socket.localPort;
}

function enforceLocalBrowserOrigin(req, res, next) {
  if (!isAllowedBrowserOrigin(req.headers.origin, getRequestLocalPort(req))) {
    return res.status(403).json({ error: 'Cross-origin access is not allowed' });
  }
  next();
}

const wss = new WebSocket.Server({
  server,
  maxPayload: 32 * 1024,
  verifyClient({ origin, req }, done) {
    const allowed = isAllowedBrowserOrigin(origin, getRequestLocalPort(req));
    done(allowed, allowed ? undefined : 403, allowed ? undefined : 'Cross-origin access is not allowed');
  }
});

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  );
  next();
});

app.use(['/api', '/recordings'], enforceLocalBrowserOrigin);

// Serve static frontend files
app.use(express.static(path.join(__dirname, '..', 'public')));

// Serve recordings statically
app.use('/recordings', express.static(RECORDINGS_DIR));

// Parse JSON request body
app.use(express.json({ limit: '32kb' }));

// API Endpoints
app.get('/api/devices', (req, res) => {
  res.json(listDevices());
});

app.get('/api/recordings', (req, res) => {
  res.json(getRecordingsList());
});

app.get('/api/integration', (_req, res) => {
  res.json({
    breakWavePublishConfigured: Boolean(BREAK_WAVE_PUBLISH_DIR),
    publishMode: 'configured-directory',
    directPurchasedFileImportPreferred: true,
    streamingCaptureSupported: false
  });
});

app.get('/api/recordings/:filename/metadata', (req, res) => {
  const filename = req.params.filename;
  if (!isValidFilename(filename)) {
    return res.status(400).json({ error: 'Invalid filename' });
  }
  res.json(getRecordingMetadata(filename));
});

app.post('/api/recordings/:filename/metadata', (req, res) => {
  const filename = req.params.filename;
  if (!isValidFilename(filename)) {
    return res.status(400).json({ error: 'Invalid filename' });
  }
  const { title, artist, tags, notes, favorite } = req.body;
  const updated = updateRecordingMetadata(filename, {
    ...(title !== undefined && { title: String(title).trim() }),
    ...(artist !== undefined && { artist: String(artist).trim() }),
    ...(tags !== undefined && { tags: Array.isArray(tags) ? tags : [] }),
    ...(notes !== undefined && { notes: String(notes).trim() }),
    ...(favorite !== undefined && { favorite: Boolean(favorite) })
  });

  broadcast({
    type: 'recordings_list',
    data: getRecordingsList()
  });

  res.json({ success: true, metadata: updated });
});

app.delete('/api/recordings/:filename', (req, res) => {
  const filename = req.params.filename;
  if (!isValidFilename(filename)) {
    return res.status(400).json({ error: 'Invalid filename' });
  }
  const filePath = path.join(RECORDINGS_DIR, filename);
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      deleteRecordingMetadata(filename);

      broadcast({
        type: 'recordings_list',
        data: getRecordingsList()
      });
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'File not found' });
    }
  } catch (err) {
    console.error('Error deleting file:', err);
    res.status(500).json({ error: 'Failed to delete file' });
  }
});

app.post('/api/recordings/:filename/publish', async (req, res) => {
  const filename = req.params.filename;
  if (!isValidFilename(filename) || !filename.toLowerCase().endsWith('.wav')) {
    return res.status(400).json({ error: 'Only finalized WAV recordings can be published' });
  }
  const forbiddenDestinationKeys = ['destination', 'directory', 'outputPath', 'path', 'publishDir'];
  if (req.body && forbiddenDestinationKeys.some(key => Object.hasOwn(req.body, key))) {
    return res.status(400).json({ error: 'The publish destination is server-configured' });
  }
  if (!BREAK_WAVE_PUBLISH_DIR) {
    return res.status(503).json({ error: 'BREAK_WAVE_PUBLISH_DIR is not configured' });
  }

  const filePath = path.join(RECORDINGS_DIR, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }
  const metadata = getRecordingMetadata(filename);
  if (metadata.sourceKind !== 'owned_input') {
    return res.status(409).json({
      error: 'Only recordings made through the owned-input capture mode can be published'
    });
  }

  try {
    const published = await publishOwnedRecording({
      filename,
      recordingsDir: RECORDINGS_DIR,
      publishDir: BREAK_WAVE_PUBLISH_DIR,
      metadata
    });
    res.status(201).json({
      success: true,
      filename: published.filename,
      sourcePreserved: true,
      embeddedTags: false
    });
  } catch (error) {
    console.error('Break-Wave publish failed:', error.message);
    res.status(500).json({ error: 'Failed to publish owned recording' });
  }
});

// Browser downloads use the same encoder and naming rules as desktop Save As.
app.get('/api/recordings/:filename/export', async (req, res) => {
  const source = req.params.filename;
  if (!isValidFilename(source)) return res.status(400).json({ error: 'Invalid filename' });
  let output;
  try {
    output = exportPlan(source, req.query);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  try {
    await withExport({
      recordingsDir: RECORDINGS_DIR, output, metadata: getRecordingMetadata(source), signal: controller.signal
    }, async (file, size) => {
      res.attachment(output.filename);
      res.setHeader('Content-Type', output.mime);
      res.setHeader('Content-Length', size);
      res.setHeader('Cache-Control', 'no-store');
      await pipeline(fs.createReadStream(file), res);
    });
  } catch (err) {
    if (controller.signal.aborted || res.headersSent) return;
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Recording not found.' });
    res.status(500).json({ error: err.code ? 'Unable to read or export the recording.' : err.message });
  }
});

// State management
// Debug log: ring buffer mirrored to the UI (Ctrl+Shift+~). Mirrors console.* too.
const DEBUG_LOG_MAX = 500;
const debugLines = [];
let lastSplitLog = 0;
function dlog(level, ...args) {
  const msg = args.map(a => (a instanceof Error ? (a.stack || a.message) : (typeof a === 'string' ? a : JSON.stringify(a)))).join(' ');
  const line = { t: new Date().toISOString(), level, msg };
  debugLines.push(line);
  if (debugLines.length > DEBUG_LOG_MAX) debugLines.shift();
  try { broadcast({ type: 'debug_log', data: line }); } catch (_e) { /* wss not ready yet */ }
}
for (const [fn, level] of [['log', 'info'], ['warn', 'warn'], ['error', 'error']]) {
  const orig = console[fn].bind(console);
  console[fn] = (...args) => { orig(...args); dlog(level, ...args); };
}

let activeMonitorProcess = null;
let activeMonitorDevice = null;
let inputWindows = null;
let lastMeterTime = 0;
const pendingSaves = new Set();
let leadIn = [];
let activeRecordingContext = null;

// Auto-split / Silence detection configuration & state
let activeRecordingMetadata = normalizeTrackMetadata();
let autoSplitEnabled = false;
let silenceThresholdDb = -45;
let silenceThresholdLinear = Math.pow(10, -45 / 20);
let silenceDurationMs = 1000;

function getDefaultSource() {
  try {
    const out = execSync('wpctl inspect @DEFAULT_AUDIO_SOURCE@', { encoding: 'utf8' });
    const match = out.match(/node\.name\s*=\s*"([^"]+)"/);
    return match ? match[1] : null;
  } catch (e) {
    return null;
  }
}

function parsePipeWireInputDevices(dump, defaultSource = null) {
  const devices = [];
  for (const obj of Array.isArray(dump) ? dump : []) {
    const props = obj && obj.info && obj.info.props;
    const cls = props && props['media.class'];
    if (cls !== 'Audio/Source' && cls !== 'Audio/Sink') continue;
    const name = props['node.name'];
    let description = props['node.description'] || name;
    if (!name) continue;
    const loopback = cls === 'Audio/Sink' || !isDedicatedInputDevice(`${name} ${description}`);
    if (loopback) description = `System audio: ${description}`;
    devices.push({
      id: name,
      name,
      description,
      nick: props['node.nick'] || '',
      type: loopback ? 'output' : 'input',
      captureMode: loopback ? 'system_loopback' : 'owned_input',
      isDefault: name === defaultSource
    });
  }
  return devices.sort((a, b) => {
    if ((a.type === 'output') !== (b.type === 'output')) return a.type === 'output' ? 1 : -1;
    if (a.isDefault && !b.isDefault) return -1;
    if (!a.isDefault && b.isDefault) return 1;
    return a.description.localeCompare(b.description);
  });
}

function listDevicesLinux() {
  try {
    const dump = JSON.parse(execSync('pw-dump', { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }));
    return parsePipeWireInputDevices(dump, getDefaultSource());
  } catch (err) {
    console.error('Error listing Linux input devices:', err.message);
    return [];
  }
}

function parseWindowsAudioInputDevices(output) {
  const devices = [];
  let inAudio = false; // old FFmpeg (<7): section headers
  for (const line of String(output || '').split(/\r?\n/)) {
    if (line.includes('DirectShow audio devices')) { inAudio = true; continue; }
    if (line.includes('DirectShow video devices')) { inAudio = false; continue; }
    const match = line.match(/\]\s+"([^"]+)"(?:\s+\((audio|video|none)[^)]*\))?/);
    if (!match || line.includes('Alternative name')) continue;
    const name = match[1];
    // new FFmpeg (7+/8): per-line "(audio)" tag, no headers
    const isAudio = match[2] ? match[2] === 'audio' : inAudio;
    if (isAudio && !devices.some(d => d.name === name)) {
      const own = isDedicatedInputDevice(name);
      devices.push({
        id: name, name, description: own ? name : `System audio: ${name}`, nick: name,
        type: own ? 'input' : 'output', captureMode: own ? 'owned_input' : 'system_loopback',
        isDefault: own && !devices.some(d => d.type === 'input')
      });
    }
  }
  return devices;
}

function listDevicesWindows() {
  // Playback endpoints and physical inputs are independent. Keep either list
  // usable if the other backend is missing or a driver fails to enumerate.
  let outputs = [];
  try {
    const r = spawnSync(helperPath(), ['--list'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(r.stderr || 'Windows playback device scan failed');
    outputs = parseWindowsOutputs(r.stdout);
  } catch (err) {
    dlog('warn', 'Windows output scan:', err.message);
  }
  let inputs = [];
  try {
    // FFmpeg 7+ exits 0 on this probe and prints to stderr, so don't rely on a throw
    const r = spawnSync('ffmpeg', ['-hide_banner', '-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.error) throw r.error;
    const output = (r.stderr || '') + (r.stdout || '');
    inputs = parseWindowsAudioInputDevices(output);
  } catch (err) {
    console.error('Error listing Windows input devices:', err.message);
  }
  if (outputs.some(d => d.isDefault)) inputs.forEach(d => { d.isDefault = false; });
  return [...outputs, ...inputs];
}

function listDevices() {
  if (isWindows) {
    return listDevicesWindows();
  } else {
    return listDevicesLinux();
  }
}

function recordingInfo(file, meta) {
  const filePath = path.join(RECORDINGS_DIR, file);
  const stats = fs.statSync(filePath);
  const durationSeconds = typeof meta.durationSeconds === 'number'
    ? meta.durationSeconds
    : (file.toLowerCase().endsWith('.wav') ? readWavDurationSeconds(filePath, stats.size) : null);

  return {
    filename: file,
    sizeBytes: stats.size,
    durationSeconds,
    createdAt: stats.birthtimeMs || stats.mtimeMs,
    path: `/recordings/${file}`,
    title: meta.title || file.replace(/\.[^/.]+$/, '').replace(/_/g, ' '),
    artist: meta.artist || 'Unknown Artist',
    tags: meta.tags || [],
    notes: meta.notes || '',
    favorite: Boolean(meta.favorite),
    sourceKind: meta.sourceKind || 'unknown',
    publishEligible: meta.sourceKind === 'owned_input'
  };
}

function getRecordingsList() {
  try {
    const files = fs.readdirSync(RECORDINGS_DIR);
    const metaMap = loadAllMetadata();

    return files
      .filter(file => !file.startsWith('.') && /\.(wav|mp3|flac)$/i.test(file))
      .map(file => recordingInfo(file, metaMap[file] || {}))
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch (err) {
    console.error('Error listing recordings:', err.message);
    return [];
  }
}

function stopMonitoring() {
  const monitor = activeMonitorProcess;
  activeMonitorProcess = null;
  activeMonitorDevice = null;
  inputWindows = null;
  if (monitor) {
    try { monitor.kill('SIGTERM'); } catch (_error) {}
  }
}

function computeSpectrum(slice, frameSize) {
  const bands = 16;
  const energies = new Array(bands).fill(0);
  const sampleCount = Math.floor(slice.length / frameSize);
  if (sampleCount === 0) return energies;

  const bandSize = Math.max(1, Math.floor(sampleCount / bands));
  for (let b = 0; b < bands; b++) {
    let sum = 0;
    let count = 0;
    const start = b * bandSize * frameSize;
    const end = Math.min(slice.length, (b + 1) * bandSize * frameSize);
    for (let i = start; i < end; i += frameSize) {
      const valL = slice.readInt16LE(i) / 32768.0;
      const valR = slice.readInt16LE(i + 2) / 32768.0;
      sum += (Math.abs(valL) + Math.abs(valR)) / 2;
      count++;
    }
    const weight = 1.0 + (b * 0.08);
    energies[b] = count > 0 ? Math.min(1.0, (sum / count) * weight * 1.5) : 0;
  }
  return energies;
}

function startMonitoring(device) {
  const inputDevice = assertCaptureDevice(device);
  if (activeMonitorProcess && activeMonitorDevice === inputDevice) return;
  if (activeRecordingContext || autoSplitEnabled) throw new Error('Stop recording before changing the audio source');
  stopMonitoring();
  const spec = buildCaptureProcessSpec({
    platform: os.platform(), device: inputDevice, outputPath: '-', sampleRate: RATE
  });
  dlog('info', 'capture input:', spec.command, spec.args.join(' '));
  const child = spawn(spec.command, spec.args, { windowsHide: true });
  activeMonitorProcess = child;
  activeMonitorDevice = inputDevice;
  inputWindows = new PcmWindows(processSamples);
  lastMeterTime = 0;
  child.stdout.on('data', chunk => {
    if (child === activeMonitorProcess) inputWindows.push(chunk);
  });
  let reason = '';
  child.stderr.on('data', chunk => {
    reason = (reason + chunk.toString()).slice(-600);
    if (child === activeMonitorProcess) dlog('warn', 'Audio input:', reason.trim());
  });
  const lostInput = () => {
    if (child !== activeMonitorProcess) return;
    void stopRecording();
    stopMonitoring();
    broadcastStatus();
    const message = isWindowsOutput(inputDevice)
      ? 'Windows output capture stopped. Check that the speakers are connected and available, then choose Rescan.'
      : 'Audio input stopped. Check the device and available recording software.';
    broadcast({ type: 'error', data: { message } });
  };
  child.once('error', err => {
    console.error('Audio input failed:', err.message);
    lostInput();
  });
  child.stdout.once('error', lostInput);
  child.stderr.once('error', lostInput);
  child.once('close', lostInput);
  broadcastStatus();
}

function startTake() {
  const id = crypto.randomBytes(4).toString('hex');
  const tempPath = path.join(STAGING_DIR, `${crypto.randomBytes(12).toString('hex')}.wav`);
  const context = {
    id, tempPath, device: activeMonitorDevice, metadata: activeRecordingMetadata,
    filename: createTrackFilename({ ...activeRecordingMetadata, id }),
    startedAt: Date.now(), lastSecond: 0, silentFrames: 0
  };
  context.writer = new WavWriter(tempPath, activeMonitorProcess.stdout, () => {
    if (activeRecordingContext === context) {
      autoSplitEnabled = false;
      void sealTake();
    }
  });
  activeRecordingContext = context;
  for (const samples of leadIn) context.writer.write(samples);
  leadIn = [];
  broadcastStatus();
}

function processSamples(samples) {
  const meter = levels(samples);
  const rms = Math.max(meter.rmsL, meter.rmsR);
  const loud = rms >= silenceThresholdLinear;
  const now = Date.now();
  if (autoSplitEnabled && now - lastSplitLog >= 1000) {
    lastSplitLog = now;
    const silent = activeRecordingContext?.silentFrames || 0;
    dlog('debug', `autosplit level=${(20 * Math.log10(rms || 1e-9)).toFixed(1)}dB threshold=${silenceThresholdDb}dB recording=${!!activeRecordingContext} silentMs=${Math.round(1000 * silent / RATE)}`);
  }

  try {
    if (autoSplitEnabled && !activeRecordingContext) {
      if (loud) {
        startTake();
      } else {
        // Keep up to 100 ms from the armed period for soft attacks.
        if (leadIn.length === 10) leadIn.shift();
        leadIn.push(Buffer.from(samples));
      }
    }
    const take = activeRecordingContext;
    if (take) {
      // This includes the window that first crossed the threshold.
      take.writer.write(samples);
      const seconds = Math.floor(take.writer.bytes / (RATE * FRAME_BYTES));
      if (seconds !== take.lastSecond) {
        take.lastSecond = seconds;
        broadcast({ type: 'recording_progress', data: {
          filename: take.filename, durationSeconds: seconds, sizeBytes: 44 + take.writer.bytes
        } });
      }
      if (autoSplitEnabled) {
        take.silentFrames = loud ? 0 : take.silentFrames + samples.length / FRAME_BYTES;
        if (take.silentFrames >= Math.ceil(RATE * silenceDurationMs / 1000)) void sealTake();
      }
    }
  } catch (err) {
    autoSplitEnabled = false;
    leadIn = [];
    void sealTake();
    broadcastStatus();
    broadcast({ type: 'error', data: { message: `Recording stopped: ${err.message}` } });
  }

  if (now - lastMeterTime >= 30) {
    lastMeterTime = now;
    broadcast({ type: 'levels', data: { ...meter, spectrum: computeSpectrum(samples, FRAME_BYTES) } });
  }
}

function flushInput() {
  // During disk backpressure the pipe can already hold unprocessed samples.
  // Read the queued length explicitly. An unbounded read can consume the
  // next buffer as well and defer the rest to the next tick on Node 22/24.
  // The existing data listener receives each read even when paused.
  const input = activeMonitorProcess?.stdout;
  while (input?.readableLength) {
    if (input.read(input.readableLength) === null) break;
  }
  inputWindows?.flush();
}

function startRecording(params) {
  const device = assertCaptureDevice(params.device);
  if (activeRecordingContext || autoSplitEnabled) throw new Error('A recording session is already active');
  startMonitoring(device);
  // Discard any partial meter window from before Record was pressed.
  flushInput();
  activeRecordingMetadata = normalizeTrackMetadata(params);
  leadIn = [];
  autoSplitEnabled = !!params.autoSplitEnabled;
  if (autoSplitEnabled) {
    const threshold = Number(params.silenceThresholdDb);
    const duration = Number(params.silenceDurationMs);
    silenceThresholdDb = Number.isFinite(threshold) ? Math.min(-25, Math.max(-60, threshold)) : -45;
    silenceDurationMs = Number.isFinite(duration) ? Math.min(5000, Math.max(500, duration)) : 1000;
    silenceThresholdLinear = Math.pow(10, silenceThresholdDb / 20);
    broadcastStatus();
  } else {
    startTake();
  }
}

async function finishRecordingContext(context) {
  if (!context.writer.bytes) {
    broadcast({ type: 'error', data: { message: 'No audio received before Stop. No file was created.' } });
    return null;
  }
  try {
    await context.writer.finish();
    const durationSeconds = Math.max(1, Math.round(context.writer.bytes / (RATE * FRAME_BYTES)));
    let metadata;
    const result = await finalizeOwnedRecording({
      tempPath: context.tempPath,
      recordingsDir: RECORDINGS_DIR,
      ...context.metadata,
      id: context.id,
      device: context.device,
      capturedAt: new Date(context.startedAt).toISOString(),
      persistMetadata(filename, info) {
        metadata = updateRecordingMetadata(filename, { ...info, durationSeconds });
      }
    });
    if (result.stagingCleanupPending) {
      console.warn(`Staging path preserved for recovery at ${context.tempPath}`);
    }
    const track = recordingInfo(result.filename, metadata);
    // A single new take must not scan thousands of WAVs on the input thread.
    broadcast({ type: 'recording_complete', data: {
      filename: result.filename, sizeBytes: result.sizeBytes, durationSeconds,
      sourceKind: track.sourceKind, track
    } });
    return result;
  } catch (error) {
    console.error('Recording finalization failed:', error.message);
    console.error(`Staging data, if still present, was preserved for recovery at ${context.tempPath}`);
    broadcast({ type: 'error', data: { message: `Recording was not saved: ${error.message}` } });
    return null;
  }
}

function sealTake() {
  const context = activeRecordingContext;
  if (!context) return;
  activeRecordingContext = null;
  const completion = finishRecordingContext(context);
  pendingSaves.add(completion);
  broadcastStatus();
  completion.finally(() => {
    pendingSaves.delete(completion);
    broadcastStatus();
  });
  return completion;
}

async function stopRecording() {
  if (activeRecordingContext || autoSplitEnabled) flushInput();
  autoSplitEnabled = false;
  leadIn = [];
  if (activeRecordingContext) {
    sealTake();
  } else {
    broadcastStatus();
  }
  const results = await Promise.all(pendingSaves);
  return results.at(-1) || null;
}

function broadcast(message) {
  const payload = JSON.stringify(message);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

function recordingStatus() {
  const take = activeRecordingContext;
  const state = take ? 'recording' : autoSplitEnabled ? 'armed' : pendingSaves.size ? 'finalizing' : 'idle';
  return {
    monitoring: !!activeMonitorProcess,
    monitoringDevice: activeMonitorDevice,
    recording: state !== 'idle',
    recordingState: state,
    recordingDevice: state === 'idle' ? null : activeMonitorDevice,
    recordingFile: take?.filename || null,
    recordingStartTime: take?.startedAt || null,
    autoSplitEnabled, silenceThresholdDb, silenceDurationMs
  };
}

function broadcastStatus() {
  broadcast({ type: 'status', data: recordingStatus() });
}

// WebSocket Server Events
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'debug_history', data: debugLines }));
  ws.send(JSON.stringify({
    type: 'devices',
    data: listDevices()
  }));

  ws.send(JSON.stringify({
    type: 'recordings_list',
    data: getRecordingsList()
  }));

  ws.send(JSON.stringify({ type: 'status', data: recordingStatus() }));

  ws.on('message', async (messageText) => {
    try {
      const msg = JSON.parse(messageText);

      switch (msg.command) {
        case 'get_devices':
          ws.send(JSON.stringify({
            type: 'devices',
            data: listDevices()
          }));
          break;

        case 'start_monitoring':
          if (msg.params && msg.params.device) {
            startMonitoring(msg.params.device);
          }
          break;

        case 'stop_monitoring':
          if (!activeRecordingContext && !autoSplitEnabled) stopMonitoring();
          broadcastStatus();
          break;

        case 'start_recording':
          startRecording(msg.params || {});
          break;

        case 'stop_recording':
          await stopRecording();
          break;

        case 'refresh_recordings':
          ws.send(JSON.stringify({
            type: 'recordings_list',
            data: getRecordingsList()
          }));
          break;

        default:
          console.warn('Unknown WebSocket command:', msg.command);
      }
    } catch (err) {
      console.error('Error handling WebSocket message:', err);
      ws.send(JSON.stringify({
        type: 'error',
        data: { message: err.message || 'Unable to process audio control request' }
      }));
    }
  });

  ws.on('close', () => {
    if (wss.clients.size === 0 && !activeRecordingContext && !autoSplitEnabled) {
      stopMonitoring();
    }
  });
});

function getAvailablePort(startingPort, host = LOOPBACK_HOST) {
  return new Promise((resolve, reject) => {
    const tester = net.createServer();
    tester.unref();
    tester.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(getAvailablePort(startingPort + 1, host));
      } else {
        reject(err);
      }
    });
    tester.listen(startingPort, host, () => {
      const { port } = tester.address();
      tester.close(() => resolve(port));
    });
  });
}

async function startServer(preferredPort = process.env.PORT || 3000) {
  const targetPort = parseInt(preferredPort, 10);
  const freePort = await getAvailablePort(targetPort);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(freePort, LOOPBACK_HOST, () => {
      console.log(`WaveSentry Pro running at http://${LOOPBACK_HOST}:${freePort}`);
      process.env.WAVESENTRY_PORT = freePort;
      resolve(freePort);
    });
  });
}

if (require.main === module) {
  startServer().catch(err => console.error('Failed to start server:', err));
}

module.exports = {
  app,
  server,
  wss,
  startServer,
  stopMonitoring,
  stopRecording,
  getAvailablePort,
  isAllowedBrowserOrigin,
  LOOPBACK_HOST,
  listDevices,
  listDevicesLinux,
  listDevicesWindows,
  parsePipeWireInputDevices,
  parseWindowsAudioInputDevices,
  getRecordingsList,
  getRecordingMetadata,
  updateRecordingMetadata,
  deleteRecordingMetadata,
  readWavDurationSeconds,
  computeSpectrum,
  isValidFilename,
  RECORDINGS_DIR,
  BREAK_WAVE_PUBLISH_DIR
};
