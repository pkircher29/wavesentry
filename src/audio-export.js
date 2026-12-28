'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { openRegularContainedSource } = require('./owned-audio');
const { plan } = require('../public/export-settings');

function exportPlan(source, options) {
  if (typeof source !== 'string' || !/\.(wav|flac|mp3)$/i.test(source) ||
      /[<>:"/\\|?*\u0000-\u001f]/.test(source) || source.startsWith('.')) {
    throw new Error('Select a recording from the Audio Vault.');
  }
  const name = options.name === undefined ? path.parse(source).name : options.name;
  return { ...plan({ ...options, name }), source };
}

function encoder(output, input) {
  switch (output.format) {
    case 'wav':
      // Preserve the PCM samples when remuxing captured WAVs.
      return ['-c:a', input === 'wav' ? 'copy' : input === 'flac' ? 'pcm_s24le' : 'pcm_s16le', '-f', 'wav'];
    case 'flac': return ['-c:a', 'flac', '-f', 'flac'];
    case 'mp3': return ['-c:a', 'libmp3lame', '-b:a', output.bitrate, '-f', 'mp3'];
    case 'aac': return ['-c:a', 'aac', '-b:a', output.bitrate, '-movflags', '+faststart', '-f', 'ipod'];
    case 'ogg': return ['-c:a', 'libvorbis', '-b:a', output.bitrate, '-f', 'ogg'];
    default: throw new Error('Unsupported export format');
  }
}

// Early captures sometimes contain complete PCM frames past both declared
// lengths. Only treat that tail as audio in the simple 44-byte PCM layout.
async function hasUnfinishedPcmHeader(source) {
  const h = Buffer.alloc(44);
  const { bytesRead } = await source.handle.read(h, 0, 44, 0);
  const length = Number(source.identity.size);
  const alignment = h.readUInt16LE(32);
  return bytesRead === 44 && h.toString('ascii', 0, 4) === 'RIFF' &&
    h.toString('ascii', 8, 16) === 'WAVEfmt ' && h.readUInt32LE(16) === 16 &&
    h.readUInt16LE(20) === 1 && h.toString('ascii', 36, 40) === 'data' &&
    h.readUInt32LE(4) + 8 === h.readUInt32LE(40) + 44 &&
    length > h.readUInt32LE(4) + 8 && alignment && (length - 44) % alignment === 0;
}

async function encode(source, output, metadata, target, signal) {
  const input = path.extname(output.source).toLowerCase().slice(1);
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-abort_on', 'empty_output', '-n', '-f', input];
  if (input === 'wav' && await hasUnfinishedPcmHeader(source)) args.push('-ignore_length', '1');
  // Hand FFmpeg the already opened local file, never a URL supplied by the UI.
  args.push('-i', 'pipe:0', '-map', '0:a:0', '-map_metadata', '-1');
  const tags = {
    title: metadata.title, artist: metadata.artist, comment: metadata.notes,
    genre: Array.isArray(metadata.tags) ? metadata.tags.join(', ') : ''
  };
  for (const [key, value] of Object.entries(tags)) {
    if (value) args.push('-metadata', `${key}=${String(value).replaceAll('\0', '')}`);
  }
  args.push(...encoder(output, input), target);
  signal?.throwIfAborted();
  await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      windowsHide: true, stdio: [source.handle.fd, 'ignore', 'pipe']
    });
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    let problem;
    child.stderr.once('error', () => { problem = 'failed'; });
    child.stderr.on('data', data => {
      problem = ((problem || '') + data.toString()).slice(-512);
    });
    child.once('error', err => { problem = err.code === 'ENOENT' ? 'missing' : 'failed'; });
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(signal.reason);
      if (code === 0) return resolve();
      if (problem === 'missing') return reject(new Error('FFmpeg was not found. Install FFmpeg and reopen WaveSentry.'));
      if (/no space left|disk full/i.test(problem)) return reject(new Error('Insufficient disk space to export this recording.'));
      reject(new Error(`Could not encode ${output.label}. Check the source audio and FFmpeg installation.`));
    });
  });
}

// Finalize a seekable file before delivering it. WAV, FLAC, MP3 and MP4
// can then carry accurate lengths and seeking information, even for long takes.
async function withExport({ recordingsDir, output, metadata, signal, parent = os.tmpdir() }, deliver) {
  signal?.throwIfAborted();
  const source = await openRegularContainedSource(recordingsDir, output.source);
  let scratch;
  try {
    scratch = await fs.mkdtemp(path.join(parent, '.wavesentry-export-'));
    const file = path.join(scratch, `audio.${output.ext}`);
    await encode(source, output, metadata, file, signal);
    const end = await source.handle.stat({ bigint: true });
    if (end.size !== source.identity.size || end.mtimeNs !== source.identity.mtimeNs) {
      throw new Error('This track changed during export. Wait until it has finished recording.');
    }
    const stats = await fs.stat(file);
    if (!stats.size) throw new Error('The recording has no audio to export.');
    signal?.throwIfAborted();
    return await deliver(file, stats.size);
  } finally {
    await source.handle.close();
    if (scratch) await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Only the native save dialog supplies the destination. The HTTP API cannot
// set it, and no export can replace a vault original.
async function saveExport(options, destination) {
  const { output, recordingsDir } = options;
  const parent = await fs.realpath(path.dirname(destination));
  const root = await fs.realpath(recordingsDir);
  const relative = path.relative(root, parent);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('Choose a folder outside the Audio Vault to keep the recording separate.');
  }
  const ext = path.extname(destination).toLowerCase();
  if (ext && ext !== `.${output.ext}`) throw new Error(`Use .${output.ext} for the selected format.`);
  const filename = path.basename(destination) + (ext ? '' : `.${output.ext}`);
  if (plan({ name: filename, format: output.format }).filename.toLowerCase() !== filename.toLowerCase()) {
    throw new Error('Choose a valid file name with a single extension.');
  }
  const target = path.join(parent, filename);
  return withExport({ ...options, parent }, async file => {
    // An extension the app added was not present in the overwrite prompt.
    if (!ext) await fs.copyFile(file, target, fs.constants.COPYFILE_EXCL);
    else await fs.rename(file, target);
    return filename;
  });
}

module.exports = { exportPlan, withExport, saveExport };
