import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import { createServer as createViteServer } from 'vite';
import { parseGoogleSheetXlsxBuffer } from './server-xlsx.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const UPSTREAM_TIMEOUT_MS = 45_000;
const MAX_UPSTREAM_BYTES = 50 * 1024 * 1024; // 50 MB
const JOB_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ACTIVE_JOBS = 20;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SyncTarget = {
  type: 'gsheet' | 'appscript';
  fetchUrl: string;
};

interface SyncJob {
  id: string;
  createdAt: number;
  startedAt: number;
  status: 'running' | 'ready' | 'error';
  percent: number;
  stage: string;
  detail: string;
  receivedBytes: number;
  totalBytes: number;
  sheetIndex: number;
  sheetTotal: number;
  rowCount: number;
  durationMs: number;
  error: string | null;
  jsonBuffer: Buffer | null;
  gzipBuffer: Buffer | null;
}

const syncJobs = new Map<string, SyncJob>();
const cacheMemo = new Map<string, { raw: Buffer; gzip: Buffer; mtimeMs: number }>();

function formatBytesId(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString('id-ID')} KB`;
}

/**
 * Strictly validates and canonicalizes Google Sheets / Apps Script URLs
 * against an explicit allowlist to prevent SSRF.
 */
function parseAllowedSyncTarget(rawUrl: string): SyncTarget | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.port) return null;

    // 1. Direct Google Sheets URL: https://docs.google.com/spreadsheets/d/{ID}/...
    if (parsed.hostname === 'docs.google.com') {
      const match = parsed.pathname.match(/^\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,120})(?:\/|$)/);
      if (match && match[1]) {
        return {
          type: 'gsheet',
          fetchUrl: `https://docs.google.com/spreadsheets/d/${match[1]}/export?format=xlsx`,
        };
      }
      return null;
    }

    // 2. Google Apps Script Web App URL: https://script.google.com/macros/s/{ID}/exec
    if (parsed.hostname === 'script.google.com') {
      const match = parsed.pathname.match(/^\/macros\/s\/([a-zA-Z0-9_-]{10,160})\/exec$/);
      if (match && match[1]) {
        return {
          type: 'appscript',
          fetchUrl: `https://script.google.com/macros/s/${match[1]}/exec`,
        };
      }
      return null;
    }

    return null;
  } catch {
    return null;
  }
}

function filterValidRows(rows: unknown[]): Record<string, unknown>[] {
  const valid: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    let assyVal: unknown = undefined;
    for (const key of Object.keys(rec)) {
      const low = key.trim().toLowerCase();
      if (low === 'assy' || low === 'part number' || low === 'part no' || low === 'material') {
        assyVal = rec[key];
        break;
      }
    }
    if (assyVal === undefined || assyVal === null) continue;
    const str = String(assyVal).trim();
    if (str === '' || str === '-') continue;
    valid.push(rec);
  }
  return valid;
}

function cleanupExpiredJobs(): void {
  const now = Date.now();
  for (const [id, job] of syncJobs.entries()) {
    if (now - job.createdAt > JOB_TTL_MS) {
      syncJobs.delete(id);
    }
  }
  if (syncJobs.size > MAX_ACTIVE_JOBS) {
    const oldest = [...syncJobs.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (let i = 0; i < oldest.length - MAX_ACTIVE_JOBS; i++) {
      syncJobs.delete(oldest[i].id);
    }
  }
}

async function runSyncJob(job: SyncJob, target: SyncTarget): Promise<void> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    job.percent = 6;
    job.stage = 'Menghubungi server Google Sheets...';
    job.detail = 'Meminta ekspor data terbaru';

    const upstream = await fetch(target.fetchUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept:
          target.type === 'gsheet'
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, */*'
            : 'application/json, text/plain, */*',
        'User-Agent': 'PembagiAssySync/3.0',
      },
    });

    if (!upstream.ok) {
      throw new Error(
        `Google Sheets mengembalikan status HTTP ${upstream.status}. Pastikan izin berbagi diset ke "Siapa saja yang memiliki link (Viewer)".`
      );
    }

    const contentLengthHeader = upstream.headers.get('content-length');
    const totalBytes = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
    job.totalBytes = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
    job.percent = 14;
    job.stage = 'Mengunduh data dari Google Sheets...';
    job.detail = job.totalBytes > 0 ? `0 KB / ${formatBytesId(job.totalBytes)}` : 'Menerima aliran data...';

    const chunks: Buffer[] = [];
    let receivedBytes = 0;

    if (upstream.body && typeof upstream.body.getReader === 'function') {
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunkBuf = Buffer.from(value);
        receivedBytes += chunkBuf.length;
        if (receivedBytes > MAX_UPSTREAM_BYTES) {
          throw new Error('Ukuran data Google Sheets melebihi batas 50 MB.');
        }
        chunks.push(chunkBuf);
        job.receivedBytes = receivedBytes;

        if (job.totalBytes > 0) {
          const ratio = Math.min(1, receivedBytes / job.totalBytes);
          job.percent = Math.round(14 + ratio * 44);
          job.stage = `Mengunduh dari Google Sheets (${formatBytesId(receivedBytes)} / ${formatBytesId(job.totalBytes)})`;
          job.detail = `${Math.round(ratio * 100)}% terunduh`;
        } else {
          const approx = Math.min(56, 14 + Math.log10(1 + receivedBytes / 30_000) * 24);
          job.percent = Math.round(approx);
          job.stage = `Mengunduh dari Google Sheets (${formatBytesId(receivedBytes)})`;
          job.detail = 'Sedang menerima data...';
        }
      }
    } else {
      const ab = await upstream.arrayBuffer();
      if (ab.byteLength > MAX_UPSTREAM_BYTES) {
        throw new Error('Ukuran data Google Sheets melebihi batas 50 MB.');
      }
      chunks.push(Buffer.from(ab));
      receivedBytes = ab.byteLength;
      job.receivedBytes = receivedBytes;
    }

    const rawBuffer = Buffer.concat(chunks, receivedBytes);

    let rows: Record<string, unknown>[];

    if (target.type === 'gsheet') {
      const isZip = rawBuffer.length >= 2 && rawBuffer[0] === 0x50 && rawBuffer[1] === 0x4b;
      if (!isZip) {
        throw new Error(
          'Google Sheets mengembalikan halaman login/HTML (bukan file Excel). Pastikan akses link diset ke "Siapa saja yang memiliki link (Viewer)".'
        );
      }

      job.percent = 60;
      job.stage = 'Membaca semua sheet workbook...';
      job.detail = 'Memulai ekstraksi data';

      const parsed = await parseGoogleSheetXlsxBuffer(rawBuffer, (info) => {
        job.sheetIndex = info.sheetIndex;
        job.sheetTotal = info.sheetTotal;
        const sheetRatio = info.sheetTotal > 0 ? info.sheetIndex / info.sheetTotal : 1;
        job.percent = Math.round(60 + sheetRatio * 28);
        job.stage = `Membaca sheet ${info.sheetIndex}/${info.sheetTotal} (${info.sheetName})`;
        job.detail = `Ekstraksi tab ${info.sheetIndex} dari ${info.sheetTotal}`;
      });
      rows = parsed.rows;
    } else {
      job.percent = 68;
      job.stage = 'Memproses respon JSON Apps Script...';
      job.detail = `${formatBytesId(rawBuffer.length)} diterima`;

      const trimmed = rawBuffer.toString('utf8').trim();
      if (
        trimmed.startsWith('<!DOCTYPE') ||
        trimmed.startsWith('<html') ||
        trimmed.startsWith('<HTML')
      ) {
        throw new Error(
          'Google Apps Script mengembalikan halaman HTML. Pastikan akses deployment diset ke "Anyone" (Siapa saja).'
        );
      }
      const parsedJson = JSON.parse(trimmed);
      if (!Array.isArray(parsedJson)) {
        throw new Error('Format respon Google Sheets tidak sesuai (harus berupa Array JSON).');
      }
      rows = filterValidRows(parsedJson);
    }

    job.percent = 90;
    job.rowCount = rows.length;
    job.stage = `Mengompres ${rows.length.toLocaleString('id-ID')} baris...`;
    job.detail = 'Menyiapkan transfer super cepat';

    const jsonBuffer = Buffer.from(JSON.stringify(rows), 'utf8');
    const gzipBuffer = zlib.gzipSync(jsonBuffer, { level: 6 });

    job.jsonBuffer = jsonBuffer;
    job.gzipBuffer = gzipBuffer;
    job.durationMs = Date.now() - job.startedAt;
    job.percent = 95;
    job.stage = `Siap dikirim (${formatBytesId(gzipBuffer.length)})`;
    job.detail = `${rows.length.toLocaleString('id-ID')} baris siap dimuat`;
    job.status = 'ready';

    console.log(
      `[sync-job ${job.id.slice(0, 8)}] READY rows=${rows.length} raw=${formatBytesId(jsonBuffer.length)} gz=${formatBytesId(gzipBuffer.length)} time=${job.durationMs}ms`
    );
  } catch (err: unknown) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    job.status = 'error';
    job.durationMs = Date.now() - job.startedAt;
    job.error = isAbort
      ? 'Waktu tunggu ke Google Sheets habis (>45 detik). Silakan coba lagi.'
      : err instanceof Error
        ? err.message
        : 'Terjadi kesalahan saat menarik data Google Sheets.';
    console.error(`[sync-job ${job.id.slice(0, 8)}] ERROR: ${job.error}`);
  } finally {
    clearTimeout(timeoutId);
  }
}

function sendJsonPayload(
  req: express.Request,
  res: express.Response,
  rawBuffer: Buffer,
  gzipBuffer: Buffer,
  extraHeaders?: Record<string, string>
): void {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const supportsGzip = /\bgzip\b/i.test(acceptEncoding);

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }

  if (supportsGzip) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', gzipBuffer.length.toString());
    res.status(200).send(gzipBuffer);
  } else {
    res.setHeader('Content-Length', rawBuffer.length.toString());
    res.status(200).send(rawBuffer);
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '64kb' }));

  // 1. Health check endpoint
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  // 2. Compressed local cache endpoint (menghemat 92% bandwidth: 2.95 MB -> 235 KB!)
  app.get('/api/cache/:key', (req, res) => {
    const key = req.params.key;
    const allowedFiles: Record<string, string> = {
      reg: 'reg_cache.json',
      smv: 'smv_cache.json',
    };
    const filename = allowedFiles[key];
    if (!filename) {
      res.status(404).json({ error: 'Cache tidak ditemukan.' });
      return;
    }

    const baseDir = path.resolve(
      __dirname,
      process.env.NODE_ENV === 'production' ? 'dist/assets/aistudio' : 'public/assets/aistudio'
    );
    const filePath = path.resolve(baseDir, filename);
    if (!filePath.startsWith(baseDir + path.sep) || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'File cache awal belum tersedia.' });
      return;
    }

    try {
      const stat = fs.statSync(filePath);
      let cached = cacheMemo.get(key);
      if (!cached || cached.mtimeMs !== stat.mtimeMs) {
        const raw = fs.readFileSync(filePath);
        const gzip = zlib.gzipSync(raw, { level: 6 });
        cached = { raw, gzip, mtimeMs: stat.mtimeMs };
        cacheMemo.set(key, cached);
      }

      sendJsonPayload(req, res, cached.raw, cached.gzip, {
        'Cache-Control': 'public, max-age=300',
        'X-Sync-Format': 'json',
      });
    } catch (err) {
      console.error(`[api/cache/${key}] error:`, err);
      res.status(500).json({ error: 'Gagal membaca cache lokal.' });
    }
  });

  // 3. Start async sync job (segera mengembalikan jobId <20ms agar browser tidak pernah hang)
  app.post('/api/sync-jobs', (req, res) => {
    cleanupExpiredJobs();
    const targetUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const resolved = parseAllowedSyncTarget(targetUrl);

    if (!resolved) {
      res.status(400).json({
        error:
          'URL Google Sheets tidak valid. Gunakan link Google Sheets (https://docs.google.com/spreadsheets/d/...) atau Apps Script (https://script.google.com/macros/s/.../exec).',
      });
      return;
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    const job: SyncJob = {
      id,
      createdAt: now,
      startedAt: now,
      status: 'running',
      percent: 4,
      stage: 'Memulai sinkronisasi...',
      detail: 'Menyiapkan koneksi ke Google Sheets',
      receivedBytes: 0,
      totalBytes: 0,
      sheetIndex: 0,
      sheetTotal: 0,
      rowCount: 0,
      durationMs: 0,
      error: null,
      jsonBuffer: null,
      gzipBuffer: null,
    };

    syncJobs.set(id, job);
    void runSyncJob(job, resolved);

    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json({ jobId: id });
  });

  // 4. Poll real-time progress status for an active sync job
  app.get('/api/sync-jobs/:id', (req, res) => {
    const id = req.params.id;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'ID sync tidak valid.' });
      return;
    }
    const job = syncJobs.get(id);
    if (!job) {
      res.status(404).json({ error: 'Sesi sync sudah kedaluwarsa. Silakan klik Sync lagi.' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      id: job.id,
      status: job.status,
      percent: job.percent,
      stage: job.stage,
      detail: job.detail,
      elapsedMs: job.status === 'running' ? Date.now() - job.startedAt : job.durationMs,
      receivedBytes: job.receivedBytes,
      totalBytes: job.totalBytes,
      sheetIndex: job.sheetIndex,
      sheetTotal: job.sheetTotal,
      rowCount: job.rowCount,
      compressedBytes: job.gzipBuffer ? job.gzipBuffer.length : 0,
      error: job.error,
    });
  });

  // 5. Download finished compressed JSON payload
  app.get('/api/sync-jobs/:id/data', (req, res) => {
    const id = req.params.id;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'ID sync tidak valid.' });
      return;
    }
    const job = syncJobs.get(id);
    if (!job || job.status !== 'ready' || !job.jsonBuffer || !job.gzipBuffer) {
      res.status(404).json({ error: 'Data hasil sync belum siap atau sudah kedaluwarsa.' });
      return;
    }

    sendJsonPayload(req, res, job.jsonBuffer, job.gzipBuffer, {
      'Cache-Control': 'no-store',
      'X-Sync-Format': 'json',
      'X-Sync-Rows': job.rowCount.toString(),
      'X-Sync-Duration-Ms': job.durationMs.toString(),
    });

    // Free memory shortly after transfer
    setTimeout(() => {
      syncJobs.delete(id);
    }, 10_000);
  });

  // 6. Direct single-request fallback endpoint (also returns compressed parsed JSON)
  app.get('/api/sync-sheets', async (req, res) => {
    const targetUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const resolved = parseAllowedSyncTarget(targetUrl);

    if (!resolved) {
      res.status(400).json({
        error:
          'URL Google Sheets tidak valid. Gunakan link Google Sheets (https://docs.google.com/spreadsheets/d/...) atau Apps Script (https://script.google.com/macros/s/.../exec).',
      });
      return;
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    const job: SyncJob = {
      id,
      createdAt: now,
      startedAt: now,
      status: 'running',
      percent: 0,
      stage: '',
      detail: '',
      receivedBytes: 0,
      totalBytes: 0,
      sheetIndex: 0,
      sheetTotal: 0,
      rowCount: 0,
      durationMs: 0,
      error: null,
      jsonBuffer: null,
      gzipBuffer: null,
    };

    await runSyncJob(job, resolved);

    if (job.status === 'error' || !job.jsonBuffer || !job.gzipBuffer) {
      res.status(502).json({ error: job.error || 'Gagal menarik data Google Sheets.' });
      return;
    }

    sendJsonPayload(req, res, job.jsonBuffer, job.gzipBuffer, {
      'Cache-Control': 'no-store',
      'X-Sync-Format': 'json',
      'X-Sync-Rows': job.rowCount.toString(),
      'X-Sync-Duration-Ms': job.durationMs.toString(),
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
