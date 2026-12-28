# WaveSentry Pro

**Audio recorder, analyzer, transcoder and Auto-KJ Break-Wave handoff**

WaveSentry records a dedicated microphone, line input, mixer, or USB audio interface on **Linux** (PipeWire) and **Windows** (DirectShow/FFmpeg). It can copy a finalized owned-input WAV into a server-configured Auto-KJ Break-Wave library without deleting the WaveSentry source.

To record what plays through your speakers, open **Select Audio Source** and choose the playback device under **System audio**. Use **Enable Monitor** to check levels and **Start Recording** to save a track. Windows uses WASAPI loopback directly on the selected output. Linux uses PipeWire sink monitors. System recordings are tagged `system_loopback` and excluded from Auto-KJ Break-Wave handoff. Only record audio you have permission to use.

On Windows, the default playback device is selected initially. Choose **Inputs** to use a microphone, line input or mixer. Your explicit choice is remembered. After disconnecting a device, reconnect it and choose **Rescan**, or select a different source. Recording never follows a change of the Windows default device mid-take.

---

## ✨ Features

*   **Dedicated-input capture**:
    *   **Linux (PipeWire)**: enumerates `Audio/Source` nodes and records them with `pw-record`.
    *   **Windows (DirectShow)**: enumerates physical/audio-interface inputs and records them with FFmpeg.
    *   **Windows (WASAPI)**: reads the selected speaker, headphone or display output and converts it to stereo 44.1 kHz PCM. No virtual cable or Stereo Mix driver is needed.
    *   **Live Input Rescan**: rescan connected audio interfaces on the fly without restarting the server.
*   **Continuous capture and WAV finalization**
    *   Monitoring and recording share one 44.1 kHz, 16-bit stereo PCM stream. Manual takes and automatic splits each get a fresh WAV writer. WaveSentry finishes the previous file in the background while the input keeps running.
    *   WaveSentry writes to a private staging directory, fills in the final WAV lengths, verifies the nonempty file, then adds it to the vault with a hard link that cannot overwrite another recording. It keeps staging entries for recovery if it cannot verify their identity.
    *   Uses collision-safe `Artist - Title [short-id].wav` filenames and persists provenance and duration in `.metadata.json`.
*   **Auto-KJ Break-Wave handoff**:
    *   Copies eligible owned-input WAVs into `BREAK_WAVE_PUBLISH_DIR` and writes an adjacent JSON sidecar.
    *   The source recording is preserved. A request can never choose the destination directory.
*   **Dual-Mode Real-Time Signal Analyzer**:
    *   **Oscilloscope Waveform**: Precision studio graticule with real-time stereo amplitude history.
    *   **16-Band Spectral FFT Analyzer**: Real-time frequency band bars (`32 Hz` – `16 kHz`) with peak hold decay.
*   **Studio Precision VU Metering**:
    *   Stereo Left & Right level meters with calibrated dB scale markings, peak hold indicators, continuous numerical `-dBFS` readouts (`tabular-nums`), and click-to-reset `CLIP` overload indicators.
*   **Per-track export**
    *   Choose **Export** on a vault row or in the player. Edit the suggested name, pick an audio format, and save a separate copy. The original recording and its metadata stay in the vault.
*   **Track Metadata Studio & Vault Filtering**:
    *   In-app metadata editor for track title, artist, custom tags, session notes, and favorite status (`★`) stored in `.metadata.json` and embedded when using the export/transcode endpoint.
    *   One-click vault filter chips (**All Tracks**, **Favorites ★**, **Break-Wave Eligible**) plus instant keyword/tag search.
*   **Smart Auto-Split on Silence**:
    *   Choose a threshold (`-60 dB` to `-25 dB`) and silence duration (`0.5 s` to `5.0 s`). The recorder counts audio frames to detect silence and keeps up to 100 ms of quiet lead-in while armed, so soft starts are less likely to get cut off.
*   **Integrated Vault Audio Player**:
    *   Built-in playback scrubber, speed adjustments (`0.5x`, `0.75x`, `1.0x`, `1.25x`, `1.5x`, `2.0x`), `-5s` / `+5s` transport skip controls, volume slider, and direct export trigger.

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| <kbd>Space</kbd> / <kbd>Ctrl+R</kbd> | Toggle Recording Start / Stop |
| <kbd>M</kbd> | Toggle Audio Monitoring |
| <kbd>V</kbd> | Switch Visualizer Mode (Waveform &harr; FFT Spectrum) |
| <kbd>P</kbd> | Play / Pause Selected Vault Track |
| <kbd>F</kbd> | Toggle Favorite on Selected Vault Track |
| <kbd>/</kbd> | Focus Vault Search Input |
| <kbd>Esc</kbd> | Dismiss Active Modal or Blur Input |
| <kbd>?</kbd> | Open Shortcuts Reference |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>~</kbd> | Toggle Debug Log (server + auto-split diagnostics) |

---

## 🚀 Quick Start

### Prerequisites
*   **Node.js** 22.12+ (CI tests Node 22 and 24)
*   **FFmpeg** installed on your system PATH (used for DirectShow input recording on Windows and on-the-fly multi-format export)
*   **PipeWire** (`pw-record`, `pw-dump`, `wpctl`) for Linux
*   **Windows source builds** use CMake 3.19+ and Visual Studio with Desktop development with C++ and a Windows SDK. The installer includes the native helper.

### Installation & Run

```bash
# Clone the repository
git clone https://github.com/pkircher29/wavesentry.git
cd wavesentry

# Install exactly the reviewed dependency lock
npm ci

# Windows only, before starting from source
npm run build:loopback

# Run the web dashboard
npm start

# Run the Electron desktop app
npm run electron
```

Run `npm test` for the recorder and export tests. On Windows, `npm run build:win` compiles the helper and builds the installer. On Linux, `npm run build:linux` builds AppImage and Debian packages.

Open your browser at `http://127.0.0.1:3000`. The server and its port probe bind only to IPv4 loopback. Browser API and WebSocket requests are accepted only from the exact `127.0.0.1` or `localhost` origin on the active port.

Keep the recording vault on a filesystem that supports hard links, such as NTFS. The desktop app uses the `recordings` folder in its user data directory. When running the web dashboard from an exFAT drive, set `RECORDINGS_DIR` to an NTFS folder before starting the server.

### Export a track

1. Find your track in **Audio Vault** and choose **Export**. You can search across all tracks, including tracks on other pages.
2. Edit **File name**. The extension follows your format selection.
3. Choose **WAV** for uncompressed editing, **FLAC** for lossless compression, or **MP3**, **M4A (AAC)** or **OGG (Vorbis)** for smaller files. The three lossy formats offer 128, 192, 256 and 320 kbps targets.
4. In the desktop app, choose **Save as…** and select a location outside the vault. In the web dashboard, choose **Download**.

Export always starts from the vault recording. **Rename** edits the title in the vault. **Publish** sends an eligible track to the configured Auto-KJ library.

### Auto-KJ Break-Wave publish configuration

Set `BREAK_WAVE_PUBLISH_DIR` to the same dedicated break-track library directory configured in Auto-KJ before starting WaveSentry:

```bash
BREAK_WAVE_PUBLISH_DIR='C:/Users/Paul/Music/Auto-KJ-Break-Wave' npm start
```

The directory is process configuration, not an API argument. The Publish button stays disabled when it is unset or when a recording was not created by WaveSentry's owned-input mode. Auto-KJ can discover the copied WAV through its normal Break-Wave library rescan/fingerprint path and the host remains responsible for queueing it.

Published WAVs retain the correct metadata-derived filename and an adjacent `.wav.json` sidecar. WaveSentry does not currently rewrite embedded tags in the stored or published WAV; embedded metadata is available only through the separate export/transcode flow.

WaveSentry holds and identity-checks the source file while copying it. Final audio and sidecar names are reserved without overwriting existing entries. If metadata or sidecar persistence fails after a public audio name has been created, WaveSentry reports a recovery error and leaves that public audio in place rather than risking deletion of a concurrently replaced file.

---

## 🧪 Testing

Run the Node.js tests with the command below. The recording tests use generated stereo samples. Install FFmpeg and ffprobe on your PATH to include the five format checks and lossless round trips.

```bash
npm test
```

---

## 📡 REST API & WebSocket

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/devices` | GET | List audio inputs and available playback outputs |
| `/api/recordings` | GET | List recorded files enriched with metadata and duration |
| `/api/integration` | GET | Report whether configured Break-Wave publishing is available |
| `/api/recordings/:filename` | DELETE | Delete recording and metadata |
| `/api/recordings/:filename/metadata` | GET / POST | Get or update track title, artist, tags, notes, and favorite state |
| `/api/recordings/:filename/publish` | POST | Copy an eligible owned-input WAV to the configured Break-Wave directory |
| `/api/recordings/:filename/export` | GET | Download a finalized copy (`?name=Session%202&format=mp3&bitrate=320k`) |
| `/` | WS | Real-time level telemetry, spectrum FFT, status, device rescan, and recording progress |

---

## 📄 License

MIT License.
