const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Keep the fixture and its metadata out of the user's configured library.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wavesentry-backend-'));
process.env.RECORDINGS_DIR = testRoot;

const {
  isValidFilename,
  getRecordingMetadata,
  updateRecordingMetadata,
  readWavDurationSeconds,
  computeSpectrum,
  listDevices,
  parsePipeWireInputDevices,
  parseWindowsAudioInputDevices,
  getRecordingsList,
  RECORDINGS_DIR
} = require('../src/server.js');

function makeTestWav(audioBytes = 176400 * 3) {
  const payload = Buffer.alloc(44 + audioBytes);
  payload.write('RIFF', 0, 'ascii');
  payload.writeUInt32LE(payload.length - 8, 4);
  payload.write('WAVE', 8, 'ascii');
  payload.write('fmt ', 12, 'ascii');
  payload.writeUInt32LE(16, 16);
  payload.writeUInt16LE(1, 20);
  payload.writeUInt16LE(2, 22);
  payload.writeUInt32LE(44100, 24);
  payload.writeUInt32LE(176400, 28);
  payload.writeUInt16LE(4, 32);
  payload.writeUInt16LE(16, 34);
  payload.write('data', 36, 'ascii');
  payload.writeUInt32LE(audioBytes, 40);
  return payload;
}

describe('WaveSentry Pro Backend Suite', () => {
  const testFilename = 'test_sample_recording.wav';
  const testFilePath = path.join(RECORDINGS_DIR, testFilename);

  before(() => {
    fs.writeFileSync(testFilePath, makeTestWav(176400 * 3));
  });

  after(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  describe('Security: isValidFilename', () => {
    it('should allow valid clean filenames', () => {
      assert.equal(isValidFilename('recording_2026-08-25.wav'), true);
      assert.equal(isValidFilename('sample-audio.mp3'), true);
      assert.equal(isValidFilename('My Recording 01.flac'), true);
      assert.equal(isValidFilename('Artist - Wait... What [abc123].wav'), true);
    });

    it('should reject directory traversal attacks', () => {
      assert.equal(isValidFilename('../../../etc/passwd'), false);
      assert.equal(isValidFilename('..\\windows\\system32'), false);
      assert.equal(isValidFilename('/var/log/syslog'), false);
      assert.equal(isValidFilename('sub/dir/file.wav'), false);
      assert.equal(isValidFilename(''), false);
      assert.equal(isValidFilename(null), false);
    });
  });

  describe('Metadata & WAV Duration Management', () => {
    it('should retrieve default metadata for new file', () => {
      const meta = getRecordingMetadata('brand_new_track.wav');
      assert.equal(meta.title, 'brand new track');
      assert.equal(meta.artist, 'Unknown Artist');
      assert.equal(meta.sourceKind, 'unknown');
      assert.deepEqual(meta.tags, []);
    });

    it('should update and persist track metadata including favorites', () => {
      const updated = updateRecordingMetadata(testFilename, {
        title: 'Studio Session 101',
        artist: 'Antigravity Band',
        tags: ['live', 'rehearsal'],
        notes: 'Recorded in 44.1kHz stereo',
        favorite: true
      });

      assert.equal(updated.title, 'Studio Session 101');
      assert.equal(updated.artist, 'Antigravity Band');
      assert.deepEqual(updated.tags, ['live', 'rehearsal']);
      assert.equal(updated.favorite, true);

      const retrieved = getRecordingMetadata(testFilename);
      assert.equal(retrieved.title, 'Studio Session 101');
      assert.equal(retrieved.favorite, true);
    });

    it('should compute accurate WAV duration in seconds from RIFF header', () => {
      const stats = fs.statSync(testFilePath);
      const duration = readWavDurationSeconds(testFilePath, stats.size);
      assert.equal(duration, 3);
    });
  });

  describe('Spectral Audio Processing', () => {
    it('should compute 16-band spectrum from PCM audio chunk', () => {
      const dummyPcm = Buffer.alloc(2048);
      for (let i = 0; i < 2048; i += 4) {
        dummyPcm.writeInt16LE(15000, i);
        dummyPcm.writeInt16LE(15000, i + 2);
      }

      const spectrum = computeSpectrum(dummyPcm, 4);
      assert.equal(Array.isArray(spectrum), true);
      assert.equal(spectrum.length, 16);
      spectrum.forEach(val => {
        assert.ok(val >= 0 && val <= 1.0, `Band value ${val} should be between 0 and 1`);
      });
    });
  });

  describe('Recordings & Device Enumeration', () => {
    it('should list recordings with enriched metadata and durationSeconds', () => {
      const list = getRecordingsList();
      assert.ok(Array.isArray(list));
      const found = list.find(r => r.filename === testFilename);
      assert.ok(found, 'Test recording should be listed');
      assert.equal(found.title, 'Studio Session 101');
      assert.equal(found.durationSeconds, 3);
      assert.equal(found.favorite, true);
    });

    it('should list available audio devices gracefully', () => {
      const devices = listDevices();
      assert.ok(Array.isArray(devices));
      devices.forEach(device => {
        assert.ok(device.name);
        assert.ok(['input', 'output'].includes(device.type));
        assert.ok(['owned_input', 'system_loopback'].includes(device.captureMode));
      });
    });

    it('should list PipeWire sources first, then sinks as system loopback', () => {
      const devices = parsePipeWireInputDevices([
        { info: { props: { 'media.class': 'Audio/Source', 'node.name': 'alsa_input.usb-mixer', 'node.description': 'USB Mixer' } } },
        { info: { props: { 'media.class': 'Audio/Source', 'node.name': 'alsa_output.pci.monitor', 'node.description': 'Monitor of Speakers' } } },
        { info: { props: { 'media.class': 'Audio/Sink', 'node.name': 'alsa_output.pci', 'node.description': 'Speakers' } } }
      ], 'alsa_input.usb-mixer');
      assert.deepEqual(devices.map(device => device.id), ['alsa_input.usb-mixer', 'alsa_output.pci.monitor', 'alsa_output.pci']);
      assert.equal(devices[0].isDefault, true);
      assert.deepEqual(devices.map(device => device.captureMode), ['owned_input', 'system_loopback', 'system_loopback']);
    });

    it('should tag DirectShow loopback devices as system audio', () => {
      const output = [
        '[dshow] DirectShow audio devices',
        '[dshow]  "Microphone (USB Mixer)"',
        '[dshow]  "Stereo Mix (Realtek)"',
        '[dshow]  "virtual-audio-capturer"'
      ].join('\n');
      const devices = parseWindowsAudioInputDevices(output);
      assert.deepEqual(devices.map(device => `${device.id}|${device.captureMode}`), ['Microphone (USB Mixer)|owned_input', 'Stereo Mix (Realtek)|system_loopback', 'virtual-audio-capturer|system_loopback']);
    });
    it('parses FFmpeg 7+ per-line (audio) output without section headers', () => {
      const output = [
        '[in#0 @ 0x1] "Integrated Camera" (video)',
        '[in#0 @ 0x1]   Alternative name "@device_pnp_x"',
        '[in#0 @ 0x1] "Analogue 1 + 2 (Focusrite USB Audio)" (audio)',
        '[in#0 @ 0x1]   Alternative name "@device_cm_{33D9}\wave_{F024}"',
        '[in#0 @ 0x1] "Stereo Mix (Realtek)" (audio)'
      ].join('\n');
      const devices = parseWindowsAudioInputDevices(output);
      assert.deepEqual(devices.map(device => device.id), ['Analogue 1 + 2 (Focusrite USB Audio)', 'Stereo Mix (Realtek)']);
    });
  });
});
