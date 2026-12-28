'use strict';

const path = require('node:path');

const PREFIX = 'wasapi-loopback:';
const BINARY = 'WaveSentryLoopback.exe';

function helperPath() {
  if (process.versions.electron && require('electron').app?.isPackaged) {
    return path.join(process.resourcesPath, BINARY);
  }
  return path.join(__dirname, '..', 'native', 'build', 'Release', BINARY);
}

function isWindowsOutput(device) {
  return typeof device === 'string' && device.trim().startsWith(PREFIX);
}

// Endpoint IDs are opaque. Preserve them verbatim, including punctuation.
// Never fall back to a microphone or the new Windows default on a disconnect.
function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 4096 &&
    id === id.trim() && !/[\x00-\x1f]/.test(id);
}

function parseWindowsOutputs(json) {
  const endpoints = JSON.parse(json);
  if (!Array.isArray(endpoints)) throw new Error('Invalid Windows playback device list');
  const ids = new Set();
  const devices = [];
  for (const endpoint of endpoints) {
    if (!validId(endpoint?.id) || ids.has(endpoint.id)) continue;
    if (typeof endpoint.name !== 'string' || !endpoint.name.trim()) continue;
    ids.add(endpoint.id);
    const name = endpoint.name.trim();
    devices.push({
      id: PREFIX + endpoint.id, name, nick: name, description: 'System audio: ' + name,
      type: 'output', captureMode: 'system_loopback', isDefault: endpoint.isDefault === true
    });
  }
  return devices.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

function windowsOutputSpec(device, rate, outputPath) {
  const id = device.slice(PREFIX.length);
  if (!validId(id)) throw new Error('Select a Windows playback device');
  if (rate !== 44100 || outputPath !== '-') {
    throw new Error('Windows output capture requires a 44.1 kHz PCM pipe');
  }
  return { command: helperPath(), args: ['--capture', id] };
}

module.exports = { helperPath, isWindowsOutput, parseWindowsOutputs, windowsOutputSpec };
