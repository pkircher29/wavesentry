'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { exportPlan, saveExport } = require('../src/audio-export');
const { plan, suggestedName } = require('../public/export-settings');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wavesentry-export-test-'));
const recordingsDir = path.join(root, 'vault');
process.env.RECORDINGS_DIR = recordingsDir;
const { startServer, server } = require('../src/server');
const hasCodecs = ['ffmpeg', 'ffprobe'].every(cmd =>
  spawnSync(cmd, ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
);
const requiresCodecs = { skip: !hasCodecs && 'Requires FFmpeg and ffprobe on PATH' };
const source = 'Test Input - Session [123].wav';
const metadata = { title: 'Session', artist: 'Test Input', tags: ['fixture'], notes: 'Diagnostic' };
const sourcePath = path.join(recordingsDir, source);
const metadataPath = path.join(recordingsDir, '.metadata.json');
const metadataJson = JSON.stringify({ [source]: metadata });
const pcm = Buffer.alloc(48000 * 4);
for (let i = 0; i < pcm.length; i += 4) {
  pcm.writeInt16LE((i * 7) % 40000 - 20000, i);
  pcm.writeInt16LE((i * 11) % 30000 - 15000, i + 2);
}
function fixture(declared = pcm.length) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + declared, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(192000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(declared, 40);
  return Buffer.concat([header, pcm]);
}

function decode(filename) {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', filename, '-c:a', 'pcm_s16le', '-f', 's16le', '-'],
    { windowsHide: true });
}

let base;
function download(filename, options) {
  return fetch(`${base}/api/recordings/${encodeURIComponent(filename)}/export?${new URLSearchParams(options)}`);
}

before(async () => {
  fs.writeFileSync(sourcePath, fixture());
  fs.writeFileSync(metadataPath, metadataJson);
  base = `http://127.0.0.1:${await startServer(0)}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('track export', () => {
  it('suggests a useful editable name and applies exactly one chosen extension', () => {
    assert.equal(suggestedName({ filename: source, ...metadata }), 'Test Input - Session');
    assert.equal(suggestedName({ filename: source, title: 'Owned Recording' }), path.parse(source).name);
    assert.equal(plan({ name: ' Test 2.WAV.flac ', format: 'MP3' }).filename, 'Test 2.mp3');
    assert.equal(plan({ name: 'Take 1.2', format: 'm4a' }).filename, 'Take 1.2.m4a');
    assert.equal(plan({ name: 'Demo', format: 'flac', bitrate: '128k' }).bitrate, null);
    assert.equal(plan({ name: 'Demo', format: 'ogg', bitrate: '192k' }).bitrate, '192k');
  });

  it('rejects unsafe or missing names, unsupported formats and paths', async () => {
    for (const name of ['', '   ', '.wav', '..', '../file', 'A\\B', 'Con', 'COM1.txt', 'a:b', 'x\n', 'é'.repeat(160)]) {
      assert.throws(() => plan({ name, format: 'wav' }), /name/i);
    }
    for (const filename of ['../outside.wav', '..\\elsewhere.mp3', '.metadata.json', '.private.wav', 'other.txt']) {
      assert.throws(() => exportPlan(filename, {}), /recording/);
    }
    for (const params of [{ name: '../escape' }, { format: 'constructor' }, { format: 'zip' }]) {
      const res = await download(source, params);
      assert.equal(res.status, 400);
      assert.ok((await res.json()).error);
    }
    const missing = await download('missing.wav', { format: 'wav' });
    assert.equal(missing.status, 404);
    assert.ok((await missing.json()).error);
  });

  for (const [format, ext, codec, mime] of [
    ['wav', 'wav', 'pcm_s16le', 'audio/wav'],
    ['flac', 'flac', 'flac', 'audio/flac'],
    ['mp3', 'mp3', 'mp3', 'audio/mpeg'],
    ['aac', 'm4a', 'aac', 'audio/mp4'],
    ['ogg', 'ogg', 'vorbis', 'audio/ogg']
  ]) {
    it(`downloads ${ext} with the chosen name, codec, complete duration and original tags`, requiresCodecs, async () => {
      const name = 'Ångström 二';
      const res = await download(source, { name, format, bitrate: '192k' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), mime);
      assert.ok(res.headers.get('content-disposition').includes(encodeURIComponent(`${name}.${ext}`)));
      const file = path.join(root, 'http.' + ext);
      const buffer = Buffer.from(await res.arrayBuffer());
      assert.equal(buffer.length, Number(res.headers.get('content-length')));
      fs.writeFileSync(file, buffer);
      const report = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_entries',
        'stream=codec_name,channels,sample_rate,bit_rate:stream_tags=title,artist:format=duration,format_name:format_tags=title,artist', file
      ], { windowsHide: true, encoding: 'utf8' }));
      const stream = report.streams[0];
      assert.equal(stream.codec_name, codec);
      assert.equal(stream.channels, 2);
      assert.equal(stream.sample_rate, '48000');
      assert.ok(Math.abs(Number(report.format.duration) - 1) < 0.08);
      const tags = report.format.tags || stream.tags;
      assert.equal(tags?.artist, metadata.artist);
      assert.equal(tags?.title, metadata.title);
      if (ext === 'm4a') assert.match(report.format.format_name, /mp4/);
      if (ext === 'mp3') assert.equal(stream.bit_rate, '192000');
      if (ext === 'wav') assert.equal(buffer.readUInt32LE(4), buffer.length - 8);
      if (ext === 'wav' || ext === 'flac') assert.ok(decode(file).equals(pcm));
      assert.ok(fs.readFileSync(sourcePath).equals(fixture()));
      assert.equal(fs.readFileSync(metadataPath, 'utf8'), metadataJson);
    });
  }

  it('uses the native destination without overwriting a vault file or an unconfirmed extension', requiresCodecs, async () => {
    const output = exportPlan(source, { name: 'Suggested', format: 'wav' });
    const options = { output, metadata, recordingsDir };
    await assert.rejects(saveExport(options, sourcePath), /outside the Audio Vault/);
    await assert.rejects(saveExport(options, path.join(recordingsDir, '.staging', 'x.wav')), /outside/);
    await assert.rejects(saveExport(options, path.join(root, 'wrong.mp3')), /Use .wav/);
    const dest = path.join(root, 'Chosen name');
    assert.equal(await saveExport(options, dest), 'Chosen name.wav');
    await assert.rejects(saveExport(options, dest), { code: 'EEXIST' });
    assert.ok(decode(dest + '.wav').equals(pcm));
    assert.ok(fs.readFileSync(sourcePath).equals(fixture()));
    assert.equal(fs.readdirSync(root).some(f => f.startsWith('.wavesentry-export-')), false);
  });

  it('keeps the full PCM payload when a simple older WAV has stale length fields', requiresCodecs, async () => {
    const legacy = 'Older take.wav';
    const data = fixture(pcm.length - 32768);
    fs.writeFileSync(path.join(recordingsDir, legacy), data);
    const output = exportPlan(legacy, { name: 'Recovered', format: 'flac' });
    const dest = path.join(root, output.filename);
    await saveExport({ output, metadata, recordingsDir }, dest);
    assert.ok(decode(dest).equals(pcm));
    assert.ok(fs.readFileSync(path.join(recordingsDir, legacy)).equals(data));
  });

  it('does not leave a partial file or replace a destination after cancellation or encoder failure', requiresCodecs, async () => {
    const dest = path.join(root, 'no-change.wav');
    fs.writeFileSync(dest, 'original');
    const output = exportPlan(source, { name: 'no-change', format: 'wav' });
    const options = { output, metadata, recordingsDir };
    await assert.rejects(saveExport({ ...options, signal: AbortSignal.abort() }, dest), { name: 'AbortError' });
    const invalid = 'Not audio.wav';
    fs.writeFileSync(path.join(recordingsDir, invalid), 'broken');
    await assert.rejects(saveExport({ ...options, output: { ...output, source: invalid } }, dest), /encode/);
    const response = await download(invalid, { format: 'mp3', name: 'broken' });
    assert.equal(response.status, 500);
    assert.ok((await response.json()).error);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
    assert.equal(fs.readdirSync(root).some(f => f.startsWith('.wavesentry-export-')), false);
  });
});
