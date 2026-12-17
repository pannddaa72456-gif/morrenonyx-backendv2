import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { spawn } from 'node:child_process';
import { createReadStream, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const app = express();
const port = Number(process.env.PORT || 4000);
const dataDir = process.env.DATA_DIR || path.join(tmpdir(), 'morrenonyx');
const inputDir = path.join(dataDir, 'uploads');
const outputDir = path.join(dataDir, 'outputs');
mkdirSync(inputDir, { recursive: true }); mkdirSync(outputDir, { recursive: true });
const corsOrigins = (process.env.CORS_ORIGIN || '*').split(',').map(v => v.trim());
app.use(cors({ origin: (origin, callback) => callback(null, !origin || corsOrigins.includes('*') || corsOrigins.includes(origin)), methods: ['GET','POST','OPTIONS'], allowedHeaders: ['Content-Type'] }));
app.use(express.json({ limit: '1mb' }));

const uploads = new Map();
const jobs = new Map();
const MAX_BYTES = 500 * 1024 * 1024;
const presets = {
  quality: { fps: 60, bitrate: '15M' },
  smooth: { fps: 120, bitrate: '15M' },
  'low-size': { fps: 30, bitrate: '5M' }
};
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, inputDir),
  filename: (_req, _file, cb) => cb(null, `${randomUUID()}.mp4`)
});
const upload = multer({ storage, limits: { fileSize: MAX_BYTES, files: 1 }, fileFilter: (_req, file, cb) => {
  const isMp4 = file.mimetype === 'video/mp4' || path.extname(file.originalname).toLowerCase() === '.mp4';
  cb(isMp4 ? null : new Error('Hanya file MP4 yang didukung.'), isMp4);
} });

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'morrenonyx-api' }));
app.post('/upload', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'File MP4 wajib disertakan dengan field "video".' });
  const uploadId = randomUUID();
  uploads.set(uploadId, { path: req.file.path, name: path.basename(req.file.originalname, path.extname(req.file.originalname)).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'morrenonyx-video' });
  return res.status(201).json({ uploadId, filename: req.file.originalname, size: req.file.size });
});

app.post('/process', (req, res) => {
  const { uploadId, preset = 'quality' } = req.body || {};
  const source = uploads.get(uploadId);
  if (!source) return res.status(404).json({ error: 'Upload tidak ditemukan atau server telah dimulai ulang.' });
  if (!presets[preset]) return res.status(400).json({ error: 'Preset harus quality, smooth, atau low-size.' });
  const jobId = randomUUID();
  const destination = path.join(outputDir, `${jobId}.mp4`);
  const job = { status: 'queued', progress: 0, outputPath: destination, error: null, startedAt: new Date().toISOString() };
  jobs.set(jobId, job);
  res.status(202).json({ jobId, status: job.status });
  runFfmpeg(source.path, destination, presets[preset], job).catch(error => {
    job.status = 'failed'; job.error = error.message || 'FFmpeg gagal memproses video.';
  });
});

app.get('/status/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Pekerjaan tidak ditemukan.' });
  return res.json({ status: job.status, progress: Math.round(job.progress), error: job.error });
});
app.get('/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'completed') return res.status(404).json({ error: 'Hasil render belum tersedia.' });
  return res.download(job.outputPath, `morrenonyx-${req.params.jobId}.mp4`);
});

async function runFfmpeg(input, output, profile, job) {
  job.status = 'processing';
  const duration = await probeDuration(input);
  const args = [
    '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920',
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-r', String(profile.fps),
    '-b:v', profile.bitrate, '-g', '30', '-keyint_min', '30', '-sc_threshold', '0',
    '-preset', 'medium', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats', output
  ];
  await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = ''; let lineBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      lineBuffer += chunk;
      const lines = lineBuffer.split(/\r?\n/); lineBuffer = lines.pop() || '';
      for (const line of lines) {
        const match = line.match(/^out_time_ms=(\d+)/);
        if (match && duration > 0) job.progress = Math.max(job.progress, Math.min(99, Number(match[1]) / 1_000_000 / duration * 100));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`FFmpeg keluar dengan kode ${code}: ${stderr.slice(-1200)}`)));
  });
  statSync(output);
  job.status = 'completed'; job.progress = 100; job.completedAt = new Date().toISOString();
}
function probeDuration(file) {
  return new Promise(resolve => {
    const child = spawn('ffprobe', ['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',file]);
    let out = ''; child.stdout.on('data', c => out += c);
    child.on('error', () => resolve(0)); child.on('close', code => resolve(code === 0 ? Number.parseFloat(out) || 0 : 0));
  });
}

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Ukuran file maksimum adalah 500 MB.' });
  if (err) return res.status(400).json({ error: err.message || 'Permintaan tidak valid.' });
  return res.status(500).json({ error: 'Terjadi kesalahan server.' });
});
app.listen(port, '0.0.0.0', () => console.log(`MorrenOnyx API listening on ${port}`));
