// SPDX-FileCopyrightText: 2026 Bruno Pacheco (https://bruno.pacheco.lu)
// SPDX-License-Identifier: Apache-2.0

// Recording helpers and WAV encoding and decoding. Shared by the page and the worker. Quality checks: quality.js.

import { msg } from "./i18n.js";

export const TAIL_SECONDS = 0.5; // keep recording this long after Stop, so the last sound is not cut off
export const MAX_SECONDS = 60;
export const MIN_SAMPLE_RATE = 44100;

// Drops the digital silence (exact zeros) some microphones send while the stream starts.
export function stripStartup(wave) {
  const first = wave.findIndex((sample) => sample !== 0);
  return first > 0 ? wave.subarray(first) : wave;
}

// 16-bit PCM mono WAV. Browser microphones deliver 16-bit at best, so 24-bit would only make files bigger.
export function encodeWav(wave, sampleRate) {
  const buffer = new ArrayBuffer(44 + wave.length * 2);
  const view = new DataView(buffer);
  const ascii = (offset, text) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + wave.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, wave.length * 2, true);
  wave.forEach((sample, i) => {
    const clipped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff, true);
  });
  return buffer;
}

// A real WAV file has a handful of chunks before its audio. A file made of thousands of empty ones must not keep
// the server busy: only this many are looked at.
const MAX_CHUNKS = 32;

// Returns {format, channels, sampleRate, bitsPerSample, dataOffset, dataBytes} of a RIFF/WAVE file, or null.
export function readWavHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const is = (offset, text) => [0, 1, 2, 3].every((i) => bytes[offset + i] === text.charCodeAt(i));
  if (bytes.byteLength < 44 || !is(0, "RIFF") || !is(8, "WAVE")) return null;
  let header = null;
  let offset = 12;
  for (let chunk = 0; chunk < MAX_CHUNKS && offset + 8 <= bytes.byteLength; chunk++) {
    const size = view.getUint32(offset + 4, true);
    if (is(offset, "fmt ") && size >= 16 && offset + 24 <= bytes.byteLength) {
      header = {
        format: view.getUint16(offset + 8, true),
        channels: view.getUint16(offset + 10, true),
        sampleRate: view.getUint32(offset + 12, true),
        bitsPerSample: view.getUint16(offset + 22, true),
      };
    } else if (is(offset, "data")) {
      return header && { ...header, dataOffset: offset + 8, dataBytes: Math.min(size, bytes.byteLength - offset - 8) };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

// Why a WAV upload is refused, as a message of the server (msg in i18n.js), or null if it is fine.
export function wavProblem(header) {
  if (!header) return msg("The take was refused: not a WAV file.");
  if (header.format !== 1 || ![16, 24].includes(header.bitsPerSample)) return msg("The take was refused: not 16- or 24-bit PCM.");
  if (header.channels !== 1) return msg("The take was refused: not mono.");
  if (header.sampleRate < MIN_SAMPLE_RATE) return msg("The take was refused: sample rate below {rate} Hz.", { rate: MIN_SAMPLE_RATE });
  const seconds = header.dataBytes / (header.sampleRate * header.bitsPerSample / 8);
  if (seconds > MAX_SECONDS) return msg("The take was refused: longer than {seconds} seconds.", { seconds: MAX_SECONDS });
  return null;
}

// The samples of a 16- or 24-bit PCM WAV (checked with wavProblem first), as floats from -1 to 1.
export function decodeWav(bytes, header) {
  const width = header.bitsPerSample / 8;
  const count = Math.floor(header.dataBytes / width);
  const wave = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset + header.dataOffset, count * width);
  for (let i = 0; i < count; i++) {
    if (width === 2) {
      wave[i] = view.getInt16(i * 2, true) / 0x8000;
    } else {
      const value = view.getUint8(i * 3) | (view.getUint8(i * 3 + 1) << 8) | (view.getInt8(i * 3 + 2) << 16);
      wave[i] = value / 0x800000;
    }
  }
  return wave;
}
