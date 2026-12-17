import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
test('backend exposes the agreed encoding profile and preset frame rates', () => {
  for (const expected of ["quality: { fps: 60, bitrate: '15M' }", "smooth: { fps: 120, bitrate: '15M' }", "'low-size': { fps: 30, bitrate: '5M' }", "'-profile:v', 'high'", "'-g', '30'", "'-pix_fmt', 'yuv420p'", "'-movflags', '+faststart'", "'-b:a', '128k'"]) assert.ok(server.includes(expected), `missing ${expected}`);
});
test('the documented upload/process/status/download/health endpoints exist', () => {
  for (const endpoint of ["app.get('/health'", "app.post('/upload'", "app.post('/process'", "app.get('/status/:jobId'", "app.get('/download/:jobId'"]) assert.ok(server.includes(endpoint));
});
