import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  AnswerEntry,
  AudioFileMetadata,
  Examination,
  ExamPartConfig,
  ListeningPartNumber,
  QuestionGroupConfig,
  QuestionType,
  Student,
  Submission,
  TimerOverrideAuditEntry,
  UnmappedAnswerItem,
} from './src/types/exam';
import {
  buildPdfSelectionUpdate,
  createDefaultSegments,
  createDefaultStructure,
  detectListeningPartFromFilename,
  evaluateReadiness,
  expandAcceptableAnswerVariants,
  generateAccessCode,
  normalizeHomoglyphs,
  resolvePdfPageSelection,
  scoreExamination,
  suggestPageRanges,
} from './src/utils/examUtils';
import { buildSeedData } from './server/sampleAssets';

const PORT =
  process.env.NODE_ENV === 'production'
    ? Number(process.env.PORT) || 3000
    : 3000;
const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'db.json');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

interface TimerOverrideCredential {
  algorithm: 'scrypt';
  salt: string;
  hash: string;
  updatedAt: string;
  updatedBy: string;
}

interface DatabaseState {
  exams: Examination[];
  students: Student[];
  submissions: Submission[];
  timerOverrideAuth: TimerOverrideCredential;
  timerAuditLog: TimerOverrideAuditEntry[];
}

const DEFAULT_TIMER_OVERRIDE_AUTH: TimerOverrideCredential = {
  algorithm: 'scrypt',
  salt: 'a5f717a2580f057dc6d4e6a9868028ac',
  hash: '6e5bb177c89528a5e484daac92044539ab2b1f8ef805fd163fb99bedfb6b562c75e97144f0b423ac42e3f8e4e23cd3330a1916ef8fb2a4271a40aa2c46a1c3e4',
  updatedAt: '2026-11-29T00:00:00.000Z',
  updatedBy: 'System Initialization',
};

const DB_BACKUP_PATH = path.join(DATA_DIR, 'db.json.bak');

function loadDatabase(): DatabaseState {
  if (!fs.existsSync(DB_PATH)) {
    if (fs.existsSync(DB_BACKUP_PATH)) {
      try {
        const bakRaw = fs.readFileSync(DB_BACKUP_PATH, 'utf8');
        const parsedBak = JSON.parse(bakRaw) as Partial<DatabaseState>;
        const restoredState: DatabaseState = {
          exams: parsedBak.exams ?? [],
          students: parsedBak.students ?? [],
          submissions: parsedBak.submissions ?? [],
          timerOverrideAuth:
            parsedBak.timerOverrideAuth?.salt && parsedBak.timerOverrideAuth?.hash
              ? parsedBak.timerOverrideAuth
              : { ...DEFAULT_TIMER_OVERRIDE_AUTH },
          timerAuditLog: Array.isArray(parsedBak.timerAuditLog) ? parsedBak.timerAuditLog : [],
        };
        saveDatabase(restoredState);
        return restoredState;
      } catch {
        // Fall through to fresh seed if backup is also unreadable
      }
    }
    const seed = buildSeedData(UPLOADS_DIR);
    const fullSeed: DatabaseState = {
      ...seed,
      timerOverrideAuth: { ...DEFAULT_TIMER_OVERRIDE_AUTH },
      timerAuditLog: [],
    };
    saveDatabase(fullSeed);
    return fullSeed;
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DatabaseState>;
    return {
      exams: parsed.exams ?? [],
      students: parsed.students ?? [],
      submissions: parsed.submissions ?? [],
      timerOverrideAuth:
        parsed.timerOverrideAuth?.salt && parsed.timerOverrideAuth?.hash
          ? parsed.timerOverrideAuth
          : { ...DEFAULT_TIMER_OVERRIDE_AUTH },
      timerAuditLog: Array.isArray(parsed.timerAuditLog) ? parsed.timerAuditLog : [],
    };
  } catch (err) {
    // Preserve corrupt file for diagnostics before attempting backup recovery
    try {
      const corruptPath = `${DB_PATH}.corrupt.${Date.now()}`;
      fs.copyFileSync(DB_PATH, corruptPath);
      console.error(`Corrupt database backed up to ${corruptPath}:`, err);
    } catch {
      // Ignore copy error
    }
    if (fs.existsSync(DB_BACKUP_PATH)) {
      try {
        const bakRaw = fs.readFileSync(DB_BACKUP_PATH, 'utf8');
        const parsedBak = JSON.parse(bakRaw) as Partial<DatabaseState>;
        const recovered: DatabaseState = {
          exams: parsedBak.exams ?? [],
          students: parsedBak.students ?? [],
          submissions: parsedBak.submissions ?? [],
          timerOverrideAuth:
            parsedBak.timerOverrideAuth?.salt && parsedBak.timerOverrideAuth?.hash
              ? parsedBak.timerOverrideAuth
              : { ...DEFAULT_TIMER_OVERRIDE_AUTH },
          timerAuditLog: Array.isArray(parsedBak.timerAuditLog) ? parsedBak.timerAuditLog : [],
        };
        saveDatabase(recovered);
        return recovered;
      } catch {
        // Fall back to seed only if backup also failed
      }
    }
    const seed = buildSeedData(UPLOADS_DIR);
    const fullSeed: DatabaseState = {
      ...seed,
      timerOverrideAuth: { ...DEFAULT_TIMER_OVERRIDE_AUTH },
      timerAuditLog: [],
    };
    saveDatabase(fullSeed);
    return fullSeed;
  }
}

function saveDatabase(state: DatabaseState): void {
  const tmpPath = `${DB_PATH}.tmp`;
  const payload = JSON.stringify(state, null, 2);
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (fs.existsSync(DB_PATH)) {
    try {
      fs.copyFileSync(DB_PATH, DB_BACKUP_PATH);
    } catch {
      // Best-effort rolling backup
    }
  }
  fs.renameSync(tmpPath, DB_PATH);
}

let db: DatabaseState = loadDatabase();

function getReqOwnerUid(req: express.Request): string | null {
  const raw = req.header('x-saffron-owner-uid');
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.length > 0 && cleaned.length <= 128 ? cleaned : null;
}

function assertExamOwnership(exam: Examination, ownerUid: string | null): boolean {
  if (!ownerUid) return true;
  if (!exam.ownerUid) return true;
  return exam.ownerUid === ownerUid;
}

const RUNTIME_TIMER_TOKEN_SECRET =
  process.env.TIMER_TOKEN_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

function hashPasswordScrypt(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString('hex');
}

function verifyTimerOverridePassword(submittedPassword: string): boolean {
  if (!submittedPassword) return false;
  const envPassword = process.env.TIMER_OVERRIDE_PASSWORD?.trim();
  if (envPassword) {
    const ephemSalt = crypto.randomBytes(16).toString('hex');
    const a = crypto.scryptSync(submittedPassword, ephemSalt, 64);
    const b = crypto.scryptSync(envPassword, ephemSalt, 64);
    return crypto.timingSafeEqual(a, b);
  }

  const cred = db.timerOverrideAuth;
  if (!cred?.salt || !cred?.hash) return false;
  try {
    const derived = crypto.scryptSync(submittedPassword, cred.salt, 64);
    const expected = Buffer.from(cred.hash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

interface AdminTimerTokenPayload {
  sub: string;
  scopeExamId: string;
  iat: number;
  exp: number;
}

function createAdminTimerToken(adminName: string, scopeExamId: string): string {
  const now = Date.now();
  const payload: AdminTimerTokenPayload = {
    sub: adminName.trim() || 'Administrator',
    scopeExamId,
    iat: now,
    exp: now + 2 * 60 * 60 * 1000, // 2 hours
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', RUNTIME_TIMER_TOKEN_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyAdminTimerToken(
  authHeader: string | undefined,
  examId: string
): AdminTimerTokenPayload | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', RUNTIME_TIMER_TOKEN_SECRET)
    .update(payloadB64)
    .digest();

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(actualSig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as AdminTimerTokenPayload;
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
      return null;
    }
    if (parsed.scopeExamId !== '*' && parsed.scopeExamId !== examId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function getExamDir(examId: string): string {
  const safeId = examId.replace(/[^a-zA-Z0-9_-]/g, '') || 'default_exam';
  const dir = path.resolve(UPLOADS_DIR, safeId);
  if (!dir.startsWith(UPLOADS_DIR + path.sep)) {
    throw new Error('Invalid examination storage path.');
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const storage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const examId = String(req.params.id || 'temp');
    cb(null, getExamDir(examId));
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const base = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 48);
    const unique = crypto.randomBytes(4).toString('hex');
    cb(null, `${base}_${unique}${ext}`);
  },
});

const pdfUpload = multer({
  storage,
  limits: { fileSize: 120 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const isPdf =
      file.mimetype === 'application/pdf' ||
      file.originalname.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      cb(new Error('Only PDF files are supported for examination documents.'));
      return;
    }
    cb(null, true);
  },
});

const audioUpload = multer({
  storage,
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExt = ['.mp3', '.wav', '.m4a'];
    const allowedMime = [
      'audio/mpeg',
      'audio/mp3',
      'audio/wav',
      'audio/wave',
      'audio/x-wav',
      'audio/mp4',
      'audio/x-m4a',
      'audio/m4a',
      'audio/aac',
    ];
    if (!allowedExt.includes(ext) && !allowedMime.includes(file.mimetype)) {
      cb(new Error('Only MP3, WAV, and M4A audio files are supported.'));
      return;
    }
    cb(null, true);
  },
});

const ocrFileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 40 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExt = ['.pdf', '.png', '.jpg', '.jpeg', '.webp'];
    const allowedMime = [
      'application/pdf',
      'image/png',
      'image/jpeg',
      'image/jpg',
      'image/webp',
    ];
    if (!allowedExt.includes(ext) && !allowedMime.includes(file.mimetype)) {
      cb(new Error('Only PDF, PNG, JPG, and WEBP files are supported for answer keys.'));
      return;
    }
    cb(null, true);
  },
});

const chunkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const recentUploadResults = new Map<string, { ts: number; body: unknown }>();

function getUploadIdempotencyKey(req: express.Request, examId: string): string | null {
  const raw = req.header('x-upload-id') || (typeof req.body?.uploadId === 'string' ? req.body.uploadId : '');
  const cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) return null;
  return `${examId}:${cleaned}`;
}

function getCachedUploadResult(key: string | null): unknown | null {
  if (!key) return null;
  const entry = recentUploadResults.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > 10 * 60 * 1000) {
    recentUploadResults.delete(key);
    return null;
  }
  return entry.body;
}

function setCachedUploadResult(key: string | null, body: unknown): void {
  if (!key) return;
  recentUploadResults.set(key, { ts: Date.now(), body });
  if (recentUploadResults.size > 250) {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of recentUploadResults.entries()) {
      if (v.ts < cutoff) recentUploadResults.delete(k);
    }
  }
}

function removeFileQuietly(examId: string, filename?: string | null): void {
  if (!filename) return;
  const examDir = getExamDir(examId);
  const filePath = path.resolve(examDir, path.basename(filename));
  if (!filePath.startsWith(examDir + path.sep)) return;
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore cleanup failures
    }
  }
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function generateContentWithRetry<T>(
  fn: () => Promise<T>,
  attempts = 3
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient = /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand/i.test(msg);
      if (!isTransient || i === attempts - 1) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200 * (i + 1)));
    }
  }
  throw lastErr;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // Serve uploaded files with byte-range support for audio seeking & PDF streaming
  app.get('/api/files/:examId/:filename', (req, res) => {
    const examId = String(req.params.examId).replace(/[^a-zA-Z0-9_-]/g, '');
    const filename = path.basename(String(req.params.filename));
    const filePath = path.resolve(UPLOADS_DIR, examId, filename);
    if (!filePath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid file path.' });
      return;
    }

    if (!fs.existsSync(filePath)) {
      if (examId === 'exam_cefr_mock_22') {
        try {
          buildSeedData(UPLOADS_DIR);
        } catch {
          // Ignore regeneration error
        }
      } else if (examId.startsWith('exam_cefr_mock_22_')) {
        const seedFallbackPath = path.resolve(UPLOADS_DIR, 'exam_cefr_mock_22', filename);
        if (fs.existsSync(seedFallbackPath)) {
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          try {
            fs.copyFileSync(seedFallbackPath, filePath);
          } catch {
            // Serve directly below if copy fails
          }
        }
      }
      const resolvedPath = fs.existsSync(filePath)
        ? filePath
        : examId.startsWith('exam_cefr_mock_22_')
        ? path.resolve(UPLOADS_DIR, 'exam_cefr_mock_22', filename)
        : filePath;
      if (!fs.existsSync(resolvedPath)) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }
    }

    const ext = path.extname(filename).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.pdf': 'application/pdf',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
    };
    const contentType = mimeMap[ext] || 'application/octet-stream';
    const stat = fs.statSync(filePath);
    const total = stat.size;

    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
      if (isNaN(start) || start >= total || end >= total) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Length': total,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  // List examinations (scoped to ownerUid when provided)
  app.get('/api/exams', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const visibleExams = ownerUid
      ? db.exams.filter((e) => e.ownerUid === ownerUid)
      : db.exams;

    const examsWithStats = visibleExams.map((exam) => ({
      ...exam,
      readiness: evaluateReadiness(exam),
      submissionCount: db.submissions.filter((s) => s.examId === exam.id).length,
    }));
    res.json({ exams: examsWithStats });
  });

  // Create new examination with CEFR MOCK 22 default template
  app.post('/api/exams', (req, res) => {
    const ownerUid = getReqOwnerUid(req) || (typeof req.body?.ownerUid === 'string' ? req.body.ownerUid.replace(/[^a-zA-Z0-9_-]/g, '') : null);
    const name = typeof req.body?.name === 'string' && req.body.name.trim()
      ? req.body.name.trim()
      : `Untitled Examination ${db.exams.length + 1}`;
    const now = new Date().toISOString();
    const id = `exam_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

    const newExam: Examination = {
      id,
      ...(ownerUid ? { ownerUid } : {}),
      revision: 1,
      name,
      status: 'draft',
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
      pdf: null,
      pdfPreviewVerified: false,
      audio: {
        mode: 'separate',
        parts: {},
        continuousFile: null,
        segments: createDefaultSegments(),
      },
      structure: createDefaultStructure(),
      answerKey: {
        listening: {},
        reading: {},
        verified: false,
        verifiedAt: null,
        source: null,
      },
      session: {
        isOpen: false,
        accessCode: generateAccessCode(),
        durationMinutes: 110,
        availableFrom: null,
        availableUntil: null,
        accessMode: 'open',
        allowedStudentIds: [],
      },
    };

    getExamDir(id);
    db.exams.unshift(newExam);
    saveDatabase(db);

    res.status(201).json({ exam: newExam });
  });

  // Get single examination
  app.get('/api/exams/:id', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const exam = db.exams.find((e) => e.id === req.params.id);
    if (!exam) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (exam.id !== 'exam_cefr_mock_22' && !assertExamOwnership(exam, ownerUid)) {
      res.status(403).json({ error: 'Access denied to another administrator’s examination.' });
      return;
    }
    res.json({ exam, readiness: evaluateReadiness(exam) });
  });

  // Update examination fields & publish validation
  app.patch('/api/exams/:id', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }

    const current = db.exams[idx];
    if (!assertExamOwnership(current, ownerUid)) {
      res.status(403).json({ error: 'Access denied to another administrator’s examination.' });
      return;
    }

    const body = req.body ?? {};
    const expectedRevision =
      typeof body.expectedRevision === 'number' ? body.expectedRevision : null;
    const currentRevision = current.revision ?? 1;
    if (expectedRevision !== null && currentRevision > expectedRevision) {
      res.status(409).json({
        error: 'Database has a newer revision of this examination.',
        serverExam: current,
        readiness: evaluateReadiness(current),
      });
      return;
    }

    const next: Examination = {
      ...current,
      ownerUid: current.ownerUid ?? ownerUid ?? undefined,
      revision: currentRevision + 1,
      name: typeof body.name === 'string' ? body.name : current.name,
      pdf: body.pdf !== undefined ? body.pdf : current.pdf,
      pdfPreviewVerified:
        typeof body.pdfPreviewVerified === 'boolean'
          ? body.pdfPreviewVerified
          : current.pdfPreviewVerified,
      audio: body.audio
        ? (() => {
            const { mergeParts, ...audioPatch } = body.audio as Record<string, unknown>;
            return {
              ...current.audio,
              ...audioPatch,
              ...(mergeParts && typeof body.audio.parts === 'object'
                ? { parts: { ...current.audio.parts, ...body.audio.parts } }
                : {}),
            };
          })()
        : current.audio,
      structure: body.structure ? { ...current.structure, ...body.structure } : current.structure,
      answerKey: body.answerKey ? { ...current.answerKey, ...body.answerKey } : current.answerKey,
      session: body.session
        ? {
            ...current.session,
            ...body.session,
            // Timer override fields can only be changed via authenticated timer-override endpoint
            timerDisabled: current.session.timerDisabled,
            timerUpdatedAt: current.session.timerUpdatedAt,
            timerUpdatedBy: current.session.timerUpdatedBy,
            timerOverrideNote: current.session.timerOverrideNote,
          }
        : current.session,
      updatedAt: new Date().toISOString(),
    };

    if (body.status === 'published') {
      const readiness = evaluateReadiness(next);
      if (!readiness.isReady) {
        res.status(400).json({
          error: 'Examination is not ready to publish.',
          readiness,
        });
        return;
      }
      next.status = 'published';
      next.publishedAt = current.publishedAt ?? new Date().toISOString();
      if (body.session?.isOpen === undefined && current.status === 'draft') {
        next.session.isOpen = true;
      }
    } else if (body.status === 'draft' || body.status === 'closed') {
      next.status = body.status;
      if (body.status === 'closed') {
        next.session.isOpen = false;
      }
    }

    db.exams[idx] = next;
    saveDatabase(db);
    res.json({ exam: next, readiness: evaluateReadiness(next) });
  });

  // Synchronize locally cached or cloud-persisted exam back into Express memory/disk
  app.put('/api/exams/:id/sync', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const examId = String(req.params.id || '').trim();
    const incoming = req.body?.exam as Partial<Examination> | undefined;
    const baseUpdatedAt =
      typeof req.body?.baseUpdatedAt === 'string' ? req.body.baseUpdatedAt : null;
    const expectedRevision =
      typeof req.body?.expectedRevision === 'number' ? req.body.expectedRevision : null;
    const force = Boolean(req.body?.force);

    if (!examId || !incoming || typeof incoming !== 'object') {
      res.status(400).json({ error: 'Invalid synchronization payload.' });
      return;
    }

    const idx = db.exams.findIndex((e) => e.id === examId);
    const now = new Date().toISOString();

    if (idx === -1) {
      const restoredId = examId.startsWith('exam_') ? examId : `exam_${examId}`;
      const effectiveOwner =
        ownerUid || (typeof incoming.ownerUid === 'string' ? incoming.ownerUid : undefined);
      const restored: Examination = {
        id: restoredId,
        ...(effectiveOwner ? { ownerUid: effectiveOwner } : {}),
        revision: Math.max(1, Number(incoming.revision) || 1),
        name:
          typeof incoming.name === 'string' && incoming.name.trim()
            ? incoming.name.trim()
            : `Recovered Examination ${db.exams.length + 1}`,
        status: incoming.status === 'published' || incoming.status === 'closed' ? incoming.status : 'draft',
        createdAt: typeof incoming.createdAt === 'string' ? incoming.createdAt : now,
        updatedAt: typeof incoming.updatedAt === 'string' ? incoming.updatedAt : now,
        publishedAt: typeof incoming.publishedAt === 'string' ? incoming.publishedAt : null,
        pdf: incoming.pdf ?? null,
        pdfPreviewVerified: Boolean(incoming.pdfPreviewVerified),
        audio: incoming.audio ?? {
          mode: 'separate',
          parts: {},
          continuousFile: null,
          segments: createDefaultSegments(),
        },
        structure: incoming.structure ?? createDefaultStructure(),
        answerKey: incoming.answerKey ?? {
          listening: {},
          reading: {},
          verified: false,
          verifiedAt: null,
          source: null,
        },
        session: incoming.session
          ? {
              ...incoming.session,
              timerDisabled: Boolean(incoming.session.timerDisabled),
              timerUpdatedAt: incoming.session.timerUpdatedAt ?? null,
              timerUpdatedBy: incoming.session.timerUpdatedBy ?? null,
              timerOverrideNote: incoming.session.timerOverrideNote ?? null,
            }
          : {
              isOpen: false,
              accessCode: generateAccessCode(),
              durationMinutes: 110,
              availableFrom: null,
              availableUntil: null,
              accessMode: 'open',
              allowedStudentIds: [],
            },
      };

      if (restored.status === 'published' && !evaluateReadiness(restored).isReady) {
        restored.status = 'draft';
        restored.session.isOpen = false;
      }

      getExamDir(restoredId);
      db.exams.unshift(restored);
      saveDatabase(db);
      res.json({ exam: restored, readiness: evaluateReadiness(restored), restored: true });
      return;
    }

    const current = db.exams[idx];
    if (!assertExamOwnership(current, ownerUid)) {
      res.status(403).json({ error: 'Access denied to another administrator’s examination.' });
      return;
    }

    const currentRev = current.revision ?? 1;
    if (!force) {
      if (expectedRevision !== null && currentRev > expectedRevision) {
        res.status(409).json({
          error: 'Database has a newer revision.',
          serverExam: current,
          readiness: evaluateReadiness(current),
        });
        return;
      }
      if (baseUpdatedAt) {
        const serverTs = Date.parse(current.updatedAt) || 0;
        const baseTs = Date.parse(baseUpdatedAt) || 0;
        if (serverTs > baseTs + 1000) {
          res.status(409).json({
            error: 'Database has a newer saved version.',
            serverExam: current,
            readiness: evaluateReadiness(current),
          });
          return;
        }
      }
    }

    const next: Examination = {
      ...current,
      ownerUid: current.ownerUid ?? ownerUid ?? (typeof incoming.ownerUid === 'string' ? incoming.ownerUid : undefined),
      revision: Math.max(currentRev + 1, Number(incoming.revision) || 1),
      name: typeof incoming.name === 'string' ? incoming.name : current.name,
      pdf: incoming.pdf !== undefined ? incoming.pdf : current.pdf,
      pdfPreviewVerified:
        typeof incoming.pdfPreviewVerified === 'boolean'
          ? incoming.pdfPreviewVerified
          : current.pdfPreviewVerified,
      audio: incoming.audio ? { ...current.audio, ...incoming.audio } : current.audio,
      structure: incoming.structure ? { ...current.structure, ...incoming.structure } : current.structure,
      answerKey: incoming.answerKey ? { ...current.answerKey, ...incoming.answerKey } : current.answerKey,
      session: incoming.session
        ? {
            ...current.session,
            ...incoming.session,
            timerDisabled: current.session.timerDisabled,
            timerUpdatedAt: current.session.timerUpdatedAt,
            timerUpdatedBy: current.session.timerUpdatedBy,
            timerOverrideNote: current.session.timerOverrideNote,
          }
        : current.session,
      updatedAt: typeof incoming.updatedAt === 'string' && force ? incoming.updatedAt : now,
    };

    if (incoming.status === 'published') {
      const readiness = evaluateReadiness(next);
      if (readiness.isReady) {
        next.status = 'published';
        next.publishedAt = current.publishedAt ?? now;
      }
    } else if (incoming.status === 'draft' || incoming.status === 'closed') {
      next.status = incoming.status;
      if (incoming.status === 'closed') {
        next.session.isOpen = false;
      }
    }

    db.exams[idx] = next;
    saveDatabase(db);
    res.json({ exam: next, readiness: evaluateReadiness(next), restored: false });
  });

  // Rehydrate a persisted PDF/audio binary back onto Express disk (for OCR / streaming after container restart)
  app.post('/api/exams/:id/rehydrate-file', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const exam = db.exams.find((e) => e.id === req.params.id);
    if (!exam) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(exam, ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const rehydrateUpload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: 200 * 1024 * 1024 },
    });
    rehydrateUpload.single('file')(req, res, (err) => {
      if (err || !req.file) {
        res.status(400).json({ error: err?.message || 'Missing file payload.' });
        return;
      }
      const targetName = path.basename(String(req.body?.filename || req.file.originalname || 'file.bin'));
      const examDir = getExamDir(exam.id);
      const destPath = path.resolve(examDir, targetName);
      if (!destPath.startsWith(examDir + path.sep)) {
        res.status(400).json({ error: 'Invalid target filename.' });
        return;
      }
      fs.writeFileSync(destPath, req.file.buffer);
      res.json({ ok: true, filename: targetName });
    });
  });

  // Delete examination and associated files
  app.delete('/api/exams/:id', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(db.exams[idx], ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const examId = db.exams[idx].id;
    db.exams.splice(idx, 1);
    db.submissions = db.submissions.filter((s) => s.examId !== examId);
    saveDatabase(db);

    const safeId = examId.replace(/[^a-zA-Z0-9_-]/g, '');
    const dir = path.resolve(UPLOADS_DIR, safeId);
    if (dir.startsWith(UPLOADS_DIR + path.sep) && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    res.json({ ok: true });
  });

  // Upload or replace examination PDF
  app.post('/api/exams/:id/pdf', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(db.exams[idx], ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const idempotencyKey = getUploadIdempotencyKey(req, db.exams[idx].id);
    const cached = getCachedUploadResult(idempotencyKey);
    if (cached) {
      res.json(cached);
      return;
    }

    pdfUpload.single('file')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'PDF upload failed.' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'No PDF file received.' });
        return;
      }

      const currentIdx = db.exams.findIndex((e) => e.id === req.params.id);
      if (currentIdx === -1) {
        res.status(404).json({ error: 'Examination not found.' });
        return;
      }

      const current = db.exams[currentIdx];
      if (current.pdf?.filename && current.pdf.filename !== req.file.filename) {
        removeFileQuietly(current.id, current.pdf.filename);
      }

      const totalPages = Math.max(1, Number(req.body?.totalPages) || 1);
      const suggested = suggestPageRanges(totalPages);

      const baseMeta = {
        fileId: `pdf_${crypto.randomBytes(4).toString('hex')}`,
        filename: req.file.filename,
        originalName: req.file.originalname,
        size: req.file.size,
        url: `/api/files/${current.id}/${req.file.filename}`,
        totalPages,
        uploadedAt: new Date().toISOString(),
        pageRanges: suggested,
      };
      const initSelection = resolvePdfPageSelection(baseMeta);
      const synced = buildPdfSelectionUpdate(baseMeta, initSelection);
      const pdfMeta = {
        ...baseMeta,
        ...synced,
      };

      const updated: Examination = {
        ...current,
        revision: (current.revision ?? 1) + 1,
        pdf: pdfMeta,
        pdfPreviewVerified: true,
        updatedAt: new Date().toISOString(),
      };
      db.exams[currentIdx] = updated;
      saveDatabase(db);
      const payload = { exam: updated, pdf: pdfMeta };
      setCachedUploadResult(idempotencyKey, payload);
      res.json(payload);
    });
  });

  // Analyze uploaded examination PDF to detect parts, mixed question formats, and page roles
  app.post('/api/exams/:id/analyze-structure', async (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }

    const exam = db.exams[idx];
    if (!assertExamOwnership(exam, ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    if (!exam.pdf?.filename) {
      res.status(400).json({ error: 'Upload an examination PDF first.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'GEMINI_API_KEY is not configured in Secrets. Configure it or edit CEFR Structure manually.',
      });
      return;
    }

    const examPdf = exam.pdf;
    const examPdfPath = path.join(getExamDir(exam.id), examPdf.filename);
    if (!fs.existsSync(examPdfPath)) {
      res.status(404).json({ error: 'Examination PDF file not found on server.' });
      return;
    }

    try {
      const pdfBase64 = fs.readFileSync(examPdfPath).toString('base64');
      const response = await generateContentWithRetry(() =>
        ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: 'application/pdf',
                data: pdfBase64,
              },
            },
            {
              text: `Inspect every page of this ${examPdf.totalPages}-page examination PDF carefully.

Task 1: Classify every page (1 to ${examPdf.totalPages}) into:
- listeningPages: pages containing Listening paper cover/questions
- readingPages: pages containing Reading paper cover/questions
- answerKeyPages: pages containing Answer Sheet / Answer Key
- excludedPages: completely blank pages or filler pages with no exam content

Task 2: Extract the exact Listening parts (typically Parts 1-6) and Reading parts (typically Parts 1-5) from the uploaded PDF.
CRITICAL RULE FOR MIXED FORMATS:
Do NOT assume one part has only one question format! Inspect the instructions and options for EVERY question range inside each part.
For example, if Reading Part 4 has Questions 21-24 as Multiple Choice (A, B, C, D) and Questions 25-29 as True / False / No Information (e.g. "A) True B) False C) No Information" or "T / F / NI"), split Part 4 into TWO questionGroups inside the same Part 4!
Similarly, if Reading Part 5 has Questions 30-33 as Gap Fill and Questions 34-35 as Multiple Choice (A, B, C, D), split Part 5 into TWO questionGroups!

Supported questionType values:
- "multiple_choice": standard options like ["A","B","C"] or ["A","B","C","D"] or ["A","B","C","D","E"]
- "true_false": two-option True/False questions (options ["T","F"] or ["True","False"] or ["A","B"] with optionLabels)
- "tfni": three-option True/False/No Information or True/False/Not Given. If the PDF labels them as A) True, B) False, C) No Information, set options to ["A","B","C"] and optionLabelsList to [{key:"A",label:"True"},{key:"B",label:"False"},{key:"C",label:"No Information"}]. If it uses T/F/NI or T/F/NG directly, set options to ["T","F","NI"] (or ["T","F","NG"]).
- "gap_fill": fill in the gap / note completion / summary completion
- "matching": match speakers/statements/headings/map labels (e.g. ["A","B","C","D","E","F"] or ["A".."H"] or ["A".."J"])
- "short_answer": open short answer

Set uncertain=true and explain uncertaintyReason if any question format or boundary is ambiguous.`,
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              pageClassification: {
                type: Type.OBJECT,
                properties: {
                  listeningPages: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                  readingPages: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                  answerKeyPages: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                  excludedPages: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                },
                required: ['listeningPages', 'readingPages', 'answerKeyPages', 'excludedPages'],
              },
              listeningParts: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    partNumber: { type: Type.INTEGER },
                    startQuestion: { type: Type.INTEGER },
                    endQuestion: { type: Type.INTEGER },
                    groups: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          startQuestion: { type: Type.INTEGER },
                          endQuestion: { type: Type.INTEGER },
                          questionType: { type: Type.STRING },
                          options: { type: Type.ARRAY, items: { type: Type.STRING } },
                          optionLabelsList: {
                            type: Type.ARRAY,
                            items: {
                              type: Type.OBJECT,
                              properties: {
                                key: { type: Type.STRING },
                                label: { type: Type.STRING },
                              },
                              required: ['key', 'label'],
                            },
                          },
                          instruction: { type: Type.STRING },
                          uncertain: { type: Type.BOOLEAN },
                          uncertaintyReason: { type: Type.STRING },
                        },
                        required: ['startQuestion', 'endQuestion', 'questionType'],
                      },
                    },
                  },
                  required: ['partNumber', 'startQuestion', 'endQuestion', 'groups'],
                },
              },
              readingParts: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    partNumber: { type: Type.INTEGER },
                    startQuestion: { type: Type.INTEGER },
                    endQuestion: { type: Type.INTEGER },
                    groups: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          startQuestion: { type: Type.INTEGER },
                          endQuestion: { type: Type.INTEGER },
                          questionType: { type: Type.STRING },
                          options: { type: Type.ARRAY, items: { type: Type.STRING } },
                          optionLabelsList: {
                            type: Type.ARRAY,
                            items: {
                              type: Type.OBJECT,
                              properties: {
                                key: { type: Type.STRING },
                                label: { type: Type.STRING },
                              },
                              required: ['key', 'label'],
                            },
                          },
                          instruction: { type: Type.STRING },
                          uncertain: { type: Type.BOOLEAN },
                          uncertaintyReason: { type: Type.STRING },
                        },
                        required: ['startQuestion', 'endQuestion', 'questionType'],
                      },
                    },
                  },
                  required: ['partNumber', 'startQuestion', 'endQuestion', 'groups'],
                },
              },
              notes: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['pageClassification', 'listeningParts', 'readingParts'],
          },
        },
        })
      );

      const parsed = JSON.parse(response.text || '{}') as {
        pageClassification?: {
          listeningPages?: number[];
          readingPages?: number[];
          answerKeyPages?: number[];
          excludedPages?: number[];
        };
        listeningParts?: Array<{
          partNumber: number;
          startQuestion: number;
          endQuestion: number;
          groups: Array<{
            startQuestion: number;
            endQuestion: number;
            questionType: string;
            options?: string[];
            optionLabelsList?: Array<{ key: string; label: string }>;
            instruction?: string;
            uncertain?: boolean;
            uncertaintyReason?: string;
          }>;
        }>;
        readingParts?: Array<{
          partNumber: number;
          startQuestion: number;
          endQuestion: number;
          groups: Array<{
            startQuestion: number;
            endQuestion: number;
            questionType: string;
            options?: string[];
            optionLabelsList?: Array<{ key: string; label: string }>;
            instruction?: string;
            uncertain?: boolean;
            uncertaintyReason?: string;
          }>;
        }>;
        notes?: string[];
      };

      const normalizeType = (raw: string): QuestionType => {
        const lower = raw.toLowerCase().trim();
        if (lower === 'true_false' || lower === 'true/false' || lower === 'tf') return 'true_false';
        if (lower.includes('tfni') || lower.includes('not_given') || lower.includes('no_info')) return 'tfni';
        if (lower.includes('true') && (lower.includes('not') || lower.includes('no info') || lower.includes('ni'))) return 'tfni';
        if (lower.includes('true') && lower.includes('false')) return 'true_false';
        if (lower.includes('gap') || lower.includes('fill') || lower.includes('blank')) return 'gap_fill';
        if (lower.includes('match')) return 'matching';
        if (lower.includes('short')) return 'short_answer';
        return 'multiple_choice';
      };

      const mapParts = (
        sec: 'L' | 'R',
        rawParts: NonNullable<typeof parsed.listeningParts>
      ): ExamPartConfig[] =>
        rawParts
          .sort((a, b) => a.partNumber - b.partNumber)
          .map((p) => {
            const groups: QuestionGroupConfig[] = (p.groups ?? [])
              .sort((a, b) => a.startQuestion - b.startQuestion)
              .map((g, gIdx) => {
                const qType = normalizeType(g.questionType);
                const labels: Record<string, string> | undefined =
                  g.optionLabelsList && g.optionLabelsList.length > 0
                    ? Object.fromEntries(g.optionLabelsList.map((kv) => [kv.key, kv.label]))
                    : undefined;
                return {
                  id: `${sec}_p${p.partNumber}_g${gIdx + 1}`,
                  startQuestion: g.startQuestion,
                  endQuestion: g.endQuestion,
                  questionType: qType,
                  options: g.options && g.options.length > 0 ? g.options : undefined,
                  optionLabels: labels,
                  instruction: g.instruction,
                  uncertain: Boolean(g.uncertain),
                  uncertaintyReason: g.uncertaintyReason,
                };
              });

            const firstGroup = groups[0];
            return {
              partNumber: p.partNumber,
              title: `Part ${p.partNumber}`,
              startQuestion: p.startQuestion,
              endQuestion: p.endQuestion,
              questionType: firstGroup?.questionType ?? 'multiple_choice',
              options: firstGroup?.options,
              groups,
            };
          });

      const nextStructure = {
        structureSource: 'ocr_detected' as const,
        structureNotes: parsed.notes ?? [],
        listeningParts:
          parsed.listeningParts && parsed.listeningParts.length > 0
            ? mapParts('L', parsed.listeningParts)
            : exam.structure.listeningParts,
        readingParts:
          parsed.readingParts && parsed.readingParts.length > 0
            ? mapParts('R', parsed.readingParts)
            : exam.structure.readingParts,
      };

      let updatedPdf = exam.pdf;
      if (parsed.pageClassification) {
        const synced = buildPdfSelectionUpdate(exam.pdf, {
          listeningPages: parsed.pageClassification.listeningPages ?? [],
          readingPages: parsed.pageClassification.readingPages ?? [],
          answerKeyPages: parsed.pageClassification.answerKeyPages ?? [],
          excludedPages: parsed.pageClassification.excludedPages ?? [],
        });
        updatedPdf = {
          ...exam.pdf,
          ...synced,
        };
      }

      const updated: Examination = {
        ...exam,
        revision: (exam.revision ?? 1) + 1,
        pdf: updatedPdf,
        structure: nextStructure,
        updatedAt: new Date().toISOString(),
      };
      db.exams[idx] = updated;
      saveDatabase(db);

      res.json({ exam: updated, readiness: evaluateReadiness(updated) });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'PDF structure analysis failed.';
      res.status(502).json({ error: `Structure analysis error: ${message}` });
    }
  });

  // Upload single or multiple audio files (supports bulk upload & auto-recognition)
  app.post('/api/exams/:id/audio', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(db.exams[idx], ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const idempotencyKey = getUploadIdempotencyKey(req, db.exams[idx].id);
    const cached = getCachedUploadResult(idempotencyKey);
    if (cached) {
      res.json(cached);
      return;
    }

    audioUpload.array('files', 12)(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Audio upload failed.' });
        return;
      }

      const files = (req.files as Express.Multer.File[]) ?? [];
      if (files.length === 0) {
        res.status(400).json({ error: 'No audio files received.' });
        return;
      }

      const currentIdx = db.exams.findIndex((e) => e.id === req.params.id);
      if (currentIdx === -1) {
        res.status(404).json({ error: 'Examination not found.' });
        return;
      }

      const current = db.exams[currentIdx];
      let durations: number[] = [];
      try {
        if (req.body?.durations) {
          durations = JSON.parse(String(req.body.durations));
        }
      } catch {
        durations = [];
      }

      const explicitPart = req.body?.part ? Number(req.body.part) : null;
      const updatedParts = { ...current.audio.parts };
      const assigned: Array<{ file: AudioFileMetadata; part: ListeningPartNumber }> = [];
      const unassigned: AudioFileMetadata[] = [];
      const skippedDuplicates: string[] = [];

      files.forEach((f, fileIdx) => {
        // Check accidental duplicate against existing assigned files when bulk uploading
        if (!explicitPart) {
          const duplicateEntry = Object.entries(updatedParts).find(
            ([, existing]) =>
              existing &&
              existing.originalName === f.originalname &&
              existing.size === f.size
          );
          if (duplicateEntry && files.length > 1) {
            removeFileQuietly(current.id, f.filename);
            skippedDuplicates.push(f.originalname);
            return;
          }
        }

        const durationSeconds = Number(durations[fileIdx]) || 0;
        const meta: AudioFileMetadata = {
          fileId: `aud_${crypto.randomBytes(4).toString('hex')}`,
          filename: f.filename,
          originalName: f.originalname,
          size: f.size,
          url: `/api/files/${current.id}/${f.filename}`,
          durationSeconds,
          playable: true,
          uploadedAt: new Date().toISOString(),
        };

        const targetPart =
          explicitPart && explicitPart >= 1 && explicitPart <= 6
            ? (explicitPart as ListeningPartNumber)
            : detectListeningPartFromFilename(f.originalname);

        if (targetPart && (!updatedParts[targetPart] || explicitPart)) {
          if (updatedParts[targetPart]?.filename && updatedParts[targetPart]?.filename !== f.filename) {
            removeFileQuietly(current.id, updatedParts[targetPart]?.filename);
          }
          updatedParts[targetPart] = meta;
          assigned.push({ file: meta, part: targetPart });
        } else {
          unassigned.push(meta);
        }
      });

      const updated: Examination = {
        ...current,
        revision: (current.revision ?? 1) + 1,
        audio: {
          ...current.audio,
          mode: 'separate',
          parts: updatedParts,
        },
        updatedAt: new Date().toISOString(),
      };
      db.exams[currentIdx] = updated;
      saveDatabase(db);

      const payload = {
        exam: updated,
        assigned,
        unassigned,
        skippedDuplicates,
      };
      setCachedUploadResult(idempotencyKey, payload);
      res.json(payload);
    });
  });

  // Upload continuous complete listening audio file
  app.post('/api/exams/:id/audio/continuous', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(db.exams[idx], ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const idempotencyKey = getUploadIdempotencyKey(req, db.exams[idx].id);
    const cached = getCachedUploadResult(idempotencyKey);
    if (cached) {
      res.json(cached);
      return;
    }

    audioUpload.single('file')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Audio upload failed.' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'No audio file received.' });
        return;
      }

      const currentIdx = db.exams.findIndex((e) => e.id === req.params.id);
      if (currentIdx === -1) {
        res.status(404).json({ error: 'Examination not found.' });
        return;
      }

      const current = db.exams[currentIdx];
      if (current.audio.continuousFile?.filename && current.audio.continuousFile.filename !== req.file.filename) {
        removeFileQuietly(current.id, current.audio.continuousFile.filename);
      }

      const durationSeconds = Number(req.body?.duration) || 0;
      const meta: AudioFileMetadata = {
        fileId: `aud_cont_${crypto.randomBytes(4).toString('hex')}`,
        filename: req.file.filename,
        originalName: req.file.originalname,
        size: req.file.size,
        url: `/api/files/${current.id}/${req.file.filename}`,
        durationSeconds,
        playable: true,
        uploadedAt: new Date().toISOString(),
      };

      // Evenly partition segments if total duration is known
      const segments = { ...current.audio.segments };
      if (durationSeconds > 10) {
        const slice = Math.floor(durationSeconds / 6);
        for (let p = 1; p <= 6; p++) {
          const partNum = p as ListeningPartNumber;
          segments[partNum] = {
            startSeconds: (p - 1) * slice,
            endSeconds: p === 6 ? Math.ceil(durationSeconds) : p * slice,
          };
        }
      }

      const updated: Examination = {
        ...current,
        revision: (current.revision ?? 1) + 1,
        audio: {
          ...current.audio,
          mode: 'continuous',
          continuousFile: meta,
          segments,
        },
        updatedAt: new Date().toISOString(),
      };
      db.exams[currentIdx] = updated;
      saveDatabase(db);
      const payload = { exam: updated, file: meta };
      setCachedUploadResult(idempotencyKey, payload);
      res.json(payload);
    });
  });

  // Chunked audio upload for large MP3/WAV/M4A files (supports retries without transcoding)
  app.post('/api/exams/:id/audio/chunk', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(db.exams[idx], ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    chunkUpload.single('chunk')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Chunk upload failed.' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'Missing chunk payload.' });
        return;
      }
      const uploadId = String(req.body?.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const chunkIndex = Number(req.body?.chunkIndex);
      if (!uploadId || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
        res.status(400).json({ error: 'Invalid uploadId or chunkIndex.' });
        return;
      }
      const chunkDir = path.join(getExamDir(db.exams[idx].id), '.chunks', uploadId);
      fs.mkdirSync(chunkDir, { recursive: true });
      fs.writeFileSync(path.join(chunkDir, String(chunkIndex)), req.file.buffer);
      res.json({ ok: true, chunkIndex });
    });
  });

  app.post('/api/exams/:id/audio/chunk/complete', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(db.exams[idx], ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const idempotencyKey = getUploadIdempotencyKey(req, db.exams[idx].id);
    const cached = getCachedUploadResult(idempotencyKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const current = db.exams[idx];
    const uploadId = String(req.body?.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const originalName = String(req.body?.originalName || 'audio.mp3');
    const totalChunks = Number(req.body?.totalChunks);
    const durationSeconds = Number(req.body?.durationSeconds) || 0;
    const mode = req.body?.mode === 'continuous' ? 'continuous' : 'separate';
    const explicitPart = req.body?.part ? Number(req.body.part) : null;

    if (!uploadId || !Number.isInteger(totalChunks) || totalChunks < 1) {
      res.status(400).json({ error: 'Invalid chunk assembly request.' });
      return;
    }

    const examDir = getExamDir(current.id);
    const chunkDir = path.join(examDir, '.chunks', uploadId);
    for (let i = 0; i < totalChunks; i++) {
      if (!fs.existsSync(path.join(chunkDir, String(i)))) {
        res.status(400).json({ error: `Missing chunk ${i} during assembly.` });
        return;
      }
    }

    const ext = path.extname(originalName).toLowerCase() || '.mp3';
    const base = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    const finalFilename = `${base}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    const finalPath = path.join(examDir, finalFilename);

    const writeStream = fs.createWriteStream(finalPath);
    for (let i = 0; i < totalChunks; i++) {
      const partBuf = fs.readFileSync(path.join(chunkDir, String(i)));
      writeStream.write(partBuf);
    }
    writeStream.end();

    writeStream.on('finish', () => {
      fs.rmSync(chunkDir, { recursive: true, force: true });
      const latestIdx = db.exams.findIndex((e) => e.id === req.params.id);
      if (latestIdx === -1) {
        res.status(404).json({ error: 'Examination not found.' });
        return;
      }
      const latestExam = db.exams[latestIdx];
      const stat = fs.statSync(finalPath);
      const meta: AudioFileMetadata = {
        fileId: `aud_${crypto.randomBytes(4).toString('hex')}`,
        filename: finalFilename,
        originalName,
        size: stat.size,
        url: `/api/files/${latestExam.id}/${finalFilename}`,
        durationSeconds,
        playable: true,
        uploadedAt: new Date().toISOString(),
      };

      if (mode === 'continuous') {
        if (latestExam.audio.continuousFile?.filename) {
          removeFileQuietly(latestExam.id, latestExam.audio.continuousFile.filename);
        }
        const segments = { ...latestExam.audio.segments };
        if (durationSeconds > 10) {
          const slice = Math.floor(durationSeconds / 6);
          for (let p = 1; p <= 6; p++) {
            const pNum = p as ListeningPartNumber;
            segments[pNum] = {
              startSeconds: (p - 1) * slice,
              endSeconds: p === 6 ? Math.ceil(durationSeconds) : p * slice,
            };
          }
        }
        const updated: Examination = {
          ...latestExam,
          revision: (latestExam.revision ?? 1) + 1,
          audio: { ...latestExam.audio, mode: 'continuous', continuousFile: meta, segments },
          updatedAt: new Date().toISOString(),
        };
        db.exams[latestIdx] = updated;
        saveDatabase(db);
        const payload = { exam: updated, file: meta, assignedPart: null };
        setCachedUploadResult(idempotencyKey, payload);
        res.json(payload);
        return;
      }

      const targetPart =
        explicitPart && explicitPart >= 1 && explicitPart <= 6
          ? (explicitPart as ListeningPartNumber)
          : detectListeningPartFromFilename(originalName);

      const updatedParts = { ...latestExam.audio.parts };
      let assignedPart: ListeningPartNumber | null = null;
      if (targetPart && (!updatedParts[targetPart] || explicitPart)) {
        if (updatedParts[targetPart]?.filename) {
          removeFileQuietly(latestExam.id, updatedParts[targetPart]?.filename);
        }
        updatedParts[targetPart] = meta;
        assignedPart = targetPart;
      }

      const updated: Examination = {
        ...latestExam,
        revision: (latestExam.revision ?? 1) + 1,
        audio: { ...latestExam.audio, mode: 'separate', parts: updatedParts },
        updatedAt: new Date().toISOString(),
      };
      db.exams[latestIdx] = updated;
      saveDatabase(db);
      const payload = { exam: updated, file: meta, assignedPart };
      setCachedUploadResult(idempotencyKey, payload);
      res.json(payload);
    });

    writeStream.on('error', () => {
      res.status(500).json({ error: 'Failed to assemble audio chunks.' });
    });
  });

  // Remove audio file for a specific part or continuous mode
  app.delete('/api/exams/:id/audio/:part', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }

    const current = db.exams[idx];
    if (!assertExamOwnership(current, ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const partParam = String(req.params.part);

    if (partParam === 'continuous') {
      if (current.audio.continuousFile?.filename) {
        removeFileQuietly(current.id, current.audio.continuousFile.filename);
      }
      db.exams[idx] = {
        ...current,
        revision: (current.revision ?? 1) + 1,
        audio: { ...current.audio, continuousFile: null },
        updatedAt: new Date().toISOString(),
      };
      saveDatabase(db);
      res.json({ exam: db.exams[idx] });
      return;
    }

    const partNum = Number(partParam) as ListeningPartNumber;
    if (partNum >= 1 && partNum <= 6) {
      const existing = current.audio.parts[partNum];
      if (existing?.filename) {
        removeFileQuietly(current.id, existing.filename);
      }
      const nextParts = { ...current.audio.parts };
      delete nextParts[partNum];
      db.exams[idx] = {
        ...current,
        revision: (current.revision ?? 1) + 1,
        audio: { ...current.audio, parts: nextParts },
        updatedAt: new Date().toISOString(),
      };
      saveDatabase(db);
      res.json({ exam: db.exams[idx] });
      return;
    }

    res.status(400).json({ error: 'Invalid listening part.' });
  });

  // Step 1 (fast upload): Persist uploaded answer-key PDF or image cleanly before OCR extraction
  app.post('/api/exams/:id/answer-key/upload', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const exam = db.exams.find((e) => e.id === req.params.id);
    if (!exam) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    if (!assertExamOwnership(exam, ownerUid)) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const idempotencyKey = getUploadIdempotencyKey(req, exam.id);
    const cached = getCachedUploadResult(idempotencyKey);
    if (cached) {
      res.json(cached);
      return;
    }

    ocrFileUpload.single('file')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Failed to read uploaded answer-key file.' });
        return;
      }
      if (!req.file || req.file.size === 0) {
        res.status(400).json({ error: 'No non-empty answer-key file received.' });
        return;
      }

      const ext = path.extname(req.file.originalname).toLowerCase() || '.pdf';
      const base = path
        .basename(req.file.originalname, ext)
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 48);
      const savedFilename = `answer_key_${base}_${crypto.randomBytes(4).toString('hex')}${ext}`;
      const examDir = getExamDir(exam.id);
      const destPath = path.resolve(examDir, savedFilename);
      if (!destPath.startsWith(examDir + path.sep)) {
        res.status(400).json({ error: 'Invalid answer-key filename.' });
        return;
      }

      fs.writeFileSync(destPath, req.file.buffer);
      const mimeType =
        ext === '.png' || req.file.mimetype === 'image/png'
          ? 'image/png'
          : ext === '.jpg' || ext === '.jpeg' || req.file.mimetype === 'image/jpeg'
          ? 'image/jpeg'
          : ext === '.webp' || req.file.mimetype === 'image/webp'
          ? 'image/webp'
          : 'application/pdf';

      const payload = {
        ok: true,
        file: {
          fileId: `ak_${crypto.randomBytes(4).toString('hex')}`,
          filename: savedFilename,
          originalName: req.file.originalname,
          size: req.file.size,
          mimeType,
          url: `/api/files/${exam.id}/${savedFilename}`,
          uploadedAt: new Date().toISOString(),
        },
      };
      setCachedUploadResult(idempotencyKey, payload);
      res.json(payload);
    });
  });

  // Step 2 (OCR processing): Extract Answer Key from uploaded file, saved answer-key file, or exam PDF
  app.post('/api/exams/:id/extract-answer-key', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    ocrFileUpload.single('file')(req, res, async (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Failed to read uploaded file.' });
        return;
      }

      const exam = db.exams.find((e) => e.id === req.params.id);
      if (!exam) {
        res.status(404).json({ error: 'Examination not found.' });
        return;
      }
      if (!assertExamOwnership(exam, ownerUid)) {
        res.status(403).json({ error: 'Access denied.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'GEMINI_API_KEY is not configured in Secrets. Configure it or use Paste Answers / Manual Entry.',
        });
        return;
      }

      let fileBase64 = '';
      let mimeType = 'application/pdf';
      let sourceKind: 'ocr_pdf' | 'ocr_image' = 'ocr_pdf';

      const detectKindFromNameAndMime = (name: string, mime?: string) => {
        const ext = path.extname(name).toLowerCase();
        if (ext === '.png' || mime === 'image/png') {
          mimeType = 'image/png';
          sourceKind = 'ocr_image';
        } else if (ext === '.jpg' || ext === '.jpeg' || mime === 'image/jpeg') {
          mimeType = 'image/jpeg';
          sourceKind = 'ocr_image';
        } else if (ext === '.webp' || mime === 'image/webp') {
          mimeType = 'image/webp';
          sourceKind = 'ocr_image';
        } else {
          mimeType = 'application/pdf';
          sourceKind = 'ocr_pdf';
        }
      };

      if (req.file) {
        fileBase64 = req.file.buffer.toString('base64');
        detectKindFromNameAndMime(req.file.originalname, req.file.mimetype);
      } else if (req.body?.uploadedFilename) {
        const safeName = path.basename(String(req.body.uploadedFilename));
        const examDir = getExamDir(exam.id);
        const savedPath = path.resolve(examDir, safeName);
        if (!savedPath.startsWith(examDir + path.sep) || !fs.existsSync(savedPath)) {
          res.status(404).json({ error: 'Uploaded answer-key file not found on server. Please re-upload.' });
          return;
        }
        fileBase64 = fs.readFileSync(savedPath).toString('base64');
        detectKindFromNameAndMime(safeName);
      } else if (req.body?.useExamPdf && exam.pdf?.filename) {
        const examPdfPath = path.join(getExamDir(exam.id), exam.pdf.filename);
        if (!fs.existsSync(examPdfPath)) {
          res.status(404).json({ error: 'Examination PDF file not found on server.' });
          return;
        }
        fileBase64 = fs.readFileSync(examPdfPath).toString('base64');
      } else {
        res.status(400).json({ error: 'Please upload an answer-key PDF or image to extract.' });
        return;
      }

      const akPages = exam.pdf ? resolvePdfPageSelection(exam.pdf).answerKeyPages : [];
      const pageHint =
        sourceKind === 'ocr_pdf' && akPages.length > 0 && req.body?.useExamPdf
          ? `Focus strictly on page(s) ${akPages.join(', ')} which contain the Answer Key.`
          : '';

      try {
        const response = await generateContentWithRetry(() =>
          ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: fileBase64,
                },
              },
              {
                text: `Extract the complete examination answer key from this ${sourceKind === 'ocr_image' ? 'image' : 'PDF'}.
${pageHint}

LAYOUT & EXTRACTION RULES:
1. Answer sheets often use TWO COLUMNS side by side (Listening on the left, Reading on the right) and group questions under "Part 1", "Part 2", etc. Read BOTH columns accurately and do NOT mix Listening and Reading answers!
2. Preserve exact question numbers (typically 1–35 for Listening and 1–35 for Reading).
3. Preserve raw answer notation accurately in rawText, and expand acceptable variants in acceptableAnswers:
   - "the/a period" -> ["the period", "a period"]
   - "arm(s)" -> ["arm", "arms"]
   - "hair(-)dryer" -> ["hairdryer", "hair-dryer", "hair dryer"]
   - "Harbour / Harbor" -> ["Harbour", "Harbor"]
4. Use standard ASCII Latin letters A-Z (never Cyrillic lookalikes like Cyrillic С).
5. Preserve exact answer letters (if the sheet says 25. A, 26. C, return "A", "C" — do not convert A/B/C into T/F/NI unless the sheet literally writes T/F/NI).
6. If any item is blurry, ambiguous, cut off, or cannot be mapped confidently to a section/question number, set confidence="uncertain" with a short note OR place it in unmappedItems. NEVER silently discard an answer or guess blindly.`,
              },
            ],
          },
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                listening: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      questionNumber: { type: Type.INTEGER },
                      rawText: { type: Type.STRING },
                      acceptableAnswers: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      confidence: { type: Type.STRING },
                      note: { type: Type.STRING },
                    },
                    required: ['questionNumber', 'acceptableAnswers'],
                  },
                },
                reading: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      questionNumber: { type: Type.INTEGER },
                      rawText: { type: Type.STRING },
                      acceptableAnswers: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      confidence: { type: Type.STRING },
                      note: { type: Type.STRING },
                    },
                    required: ['questionNumber', 'acceptableAnswers'],
                  },
                },
                unmappedItems: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      rawText: { type: Type.STRING },
                      suggestedSection: { type: Type.STRING },
                      suggestedQuestion: { type: Type.INTEGER },
                      reason: { type: Type.STRING },
                    },
                    required: ['rawText', 'reason'],
                  },
                },
              },
              required: ['listening', 'reading'],
            },
          },
          })
        );

        const parsed = JSON.parse(response.text || '{}') as {
          listening?: Array<{
            questionNumber: number;
            rawText?: string;
            acceptableAnswers: string[];
            confidence?: string;
            note?: string;
          }>;
          reading?: Array<{
            questionNumber: number;
            rawText?: string;
            acceptableAnswers: string[];
            confidence?: string;
            note?: string;
          }>;
          unmappedItems?: Array<{
            rawText: string;
            suggestedSection?: string;
            suggestedQuestion?: number;
            reason: string;
          }>;
        };

        const listening: Record<number, AnswerEntry> = {};
        const reading: Record<number, AnswerEntry> = {};
        const duplicateFlags: Array<{
          section: 'listening' | 'reading';
          questionNumber: number;
          values: string[];
        }> = [];

        const processItems = (
          sec: 'listening' | 'reading',
          items: NonNullable<typeof parsed.listening>,
          target: Record<number, AnswerEntry>
        ) => {
          for (const item of items) {
            if (!item.questionNumber || item.questionNumber < 1) continue;
            const expanded = new Set<string>();
            const sourceTokens = item.acceptableAnswers?.length
              ? item.acceptableAnswers
              : item.rawText
              ? [item.rawText]
              : [];

            for (const tok of sourceTokens) {
              for (const variant of expandAcceptableAnswerVariants(normalizeHomoglyphs(tok))) {
                if (variant) expanded.add(variant);
              }
            }

            if (expanded.size === 0) continue;
            const values = Array.from(expanded);

            if (target[item.questionNumber]) {
              duplicateFlags.push({
                section: sec,
                questionNumber: item.questionNumber,
                values: [...target[item.questionNumber].acceptableAnswers, ...values],
              });
            }

            target[item.questionNumber] = {
              acceptableAnswers: values,
              rawText: item.rawText ? normalizeHomoglyphs(item.rawText) : values.join(' / '),
              confidence: item.confidence === 'uncertain' ? 'uncertain' : 'high',
              note: item.note,
            };
          }
        };

        processItems('listening', parsed.listening ?? [], listening);
        processItems('reading', parsed.reading ?? [], reading);

        const unmappedItems: UnmappedAnswerItem[] = (parsed.unmappedItems ?? []).map(
          (u, i) => ({
            id: `ocr_unmap_${i}`,
            rawText: u.rawText,
            suggestedSection: u.suggestedSection === 'reading' ? 'reading' : 'listening',
            suggestedQuestion: u.suggestedQuestion,
            reason: u.reason,
          })
        );

        res.json({
          source: sourceKind,
          listening,
          reading,
          duplicateFlags,
          unmappedItems,
          extractedCount: Object.keys(listening).length + Object.keys(reading).length,
        });
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : 'OCR extraction failed.';
        res.status(502).json({ error: `Answer key OCR error: ${message}` });
      }
    });
  });

  // Student roster management (scoped per ownerUid when provided)
  app.get('/api/students', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const visibleStudents = ownerUid
      ? db.students.filter((s) => s.ownerUid === ownerUid)
      : db.students;
    res.json({ students: visibleStudents });
  });

  app.put('/api/students/sync', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const incoming = Array.isArray(req.body?.students) ? (req.body.students as Student[]) : [];
    if (!ownerUid) {
      res.status(400).json({ error: 'Owner UID required for roster synchronization.' });
      return;
    }
    const otherStudents = db.students.filter((s) => s.ownerUid !== ownerUid);
    const normalized = incoming.map((s) => ({ ...s, ownerUid }));
    db.students = [...normalized, ...otherStudents];
    saveDatabase(db);
    res.json({ ok: true, count: normalized.length });
  });

  app.post('/api/students', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const fullName = String(req.body?.fullName || '').trim();
    const email = String(req.body?.email || '').trim();
    const studentCode = String(req.body?.studentCode || '').trim().toUpperCase();
    const group = String(req.body?.group || 'General').trim();

    if (!fullName || !studentCode) {
      res.status(400).json({ error: 'Student name and ID code are required.' });
      return;
    }

    const student: Student = {
      id: `stu_${crypto.randomBytes(4).toString('hex')}`,
      ...(ownerUid ? { ownerUid } : {}),
      fullName,
      email,
      studentCode,
      group,
      createdAt: new Date().toISOString(),
    };
    db.students.unshift(student);
    saveDatabase(db);
    res.status(201).json({ student });
  });

  app.delete('/api/students/:id', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const idx = db.students.findIndex((s) => s.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Student not found.' });
      return;
    }
    if (ownerUid && db.students[idx].ownerUid && db.students[idx].ownerUid !== ownerUid) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    db.students.splice(idx, 1);
    saveDatabase(db);
    res.json({ ok: true });
  });

  // Student lookup for active examinations (strips answerKey & hidden page pointers!)
  app.get('/api/student/exams', (_req, res) => {
    const now = Date.now();
    const active = db.exams
      .filter((e) => {
        if (e.status !== 'published' || !e.session.isOpen) return false;
        if (e.session.availableFrom && new Date(e.session.availableFrom).getTime() > now) return false;
        if (e.session.availableUntil && new Date(e.session.availableUntil).getTime() < now) return false;
        return true;
      })
      .map((e) => {
        const sanitizedPdf = e.pdf
          ? (() => {
              const sel = resolvePdfPageSelection(e.pdf);
              return {
                ...e.pdf,
                pageRanges: {
                  listening: e.pdf.pageRanges.listening,
                  reading: e.pdf.pageRanges.reading,
                  answerKey: null,
                },
                pageSelection: {
                  listeningPages: sel.listeningPages,
                  readingPages: sel.readingPages,
                  answerKeyPages: [],
                  excludedPages: [],
                },
              };
            })()
          : null;

        return {
          id: e.id,
          name: e.name,
          pdf: sanitizedPdf,
          audio: e.audio,
          structure: e.structure,
          session: {
            isOpen: e.session.isOpen,
            durationMinutes: e.session.durationMinutes,
            accessMode: e.session.accessMode,
            accessCodeHint: e.session.accessCode.slice(0, 4) + '••••',
            timerDisabled: Boolean(e.session.timerDisabled),
          },
        };
      });
    res.json({ exams: active });
  });

  // Student live session status polling (syncs timer override & open status without leaking answers)
  app.get('/api/student/exams/:id/session-status', (req, res) => {
    const exam = db.exams.find((e) => e.id === req.params.id);
    if (!exam) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }
    res.json({
      isOpen: exam.status === 'published' && exam.session.isOpen,
      durationMinutes: exam.session.durationMinutes,
      timerDisabled: Boolean(exam.session.timerDisabled),
      timerUpdatedAt: exam.session.timerUpdatedAt ?? null,
    });
  });

  // Administrator timer override authentication (server-side scrypt verification)
  app.post('/api/admin/timer-override/verify', (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const adminName =
      typeof req.body?.adminName === 'string' && req.body.adminName.trim()
        ? req.body.adminName.trim().slice(0, 80)
        : 'Administrator';
    const examId =
      typeof req.body?.examId === 'string' && req.body.examId.trim()
        ? req.body.examId.trim()
        : null;

    if (!password) {
      res.status(400).json({ error: 'Override password is required.' });
      return;
    }

    if (!verifyTimerOverridePassword(password)) {
      res.status(401).json({ error: 'Invalid administrator override password.' });
      return;
    }

    if (examId) {
      const targetExam = db.exams.find((e) => e.id === examId);
      if (!targetExam) {
        res.status(404).json({ error: 'Target examination session not found.' });
        return;
      }
    }

    const token = createAdminTimerToken(adminName, examId ?? '*');
    res.json({
      token,
      adminName,
      expiresInSeconds: 7200,
    });
  });

  // Update timer override credential (requires current password; hashed via salted scrypt)
  app.post('/api/admin/timer-override/password', (req, res) => {
    if (process.env.TIMER_OVERRIDE_PASSWORD?.trim()) {
      res.status(400).json({
        error:
          'TIMER_OVERRIDE_PASSWORD is set in server environment Secrets and takes precedence over stored passwords.',
      });
      return;
    }

    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword =
      typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const adminName =
      typeof req.body?.adminName === 'string' && req.body.adminName.trim()
        ? req.body.adminName.trim().slice(0, 80)
        : 'Administrator';

    if (!verifyTimerOverridePassword(currentPassword)) {
      res.status(401).json({ error: 'Current override password is incorrect.' });
      return;
    }

    if (newPassword.trim().length < 4) {
      res.status(400).json({ error: 'New password must be at least 4 characters.' });
      return;
    }

    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPasswordScrypt(newPassword, newSalt);
    const now = new Date().toISOString();

    db.timerOverrideAuth = {
      algorithm: 'scrypt',
      salt: newSalt,
      hash: newHash,
      updatedAt: now,
      updatedBy: adminName,
    };
    db.timerAuditLog.unshift({
      id: `taud_${crypto.randomBytes(5).toString('hex')}`,
      examId: 'system',
      examName: 'System Security Configuration',
      action: 'password_updated',
      adminName,
      timestamp: now,
      note: 'Administrator override password updated',
    });
    saveDatabase(db);

    res.json({ ok: true, updatedAt: now });
  });

  // Apply authorized timer override (disable or re-enable timer for an examination session)
  app.post('/api/exams/:id/timer-override', (req, res) => {
    const idx = db.exams.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }

    const exam = db.exams[idx];
    const tokenPayload = verifyAdminTimerToken(req.headers.authorization, exam.id);
    if (!tokenPayload) {
      res.status(401).json({ error: 'Valid administrator authorization is required for timer overrides.' });
      return;
    }

    if (exam.status === 'closed') {
      res.status(403).json({ error: 'Cannot modify timer on a closed examination session.' });
      return;
    }

    const action = req.body?.action === 'disable' ? 'disable' : req.body?.action === 'enable' ? 'enable' : null;
    if (!action) {
      res.status(400).json({ error: 'Action must be "disable" or "enable".' });
      return;
    }

    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 200)
        : undefined;
    const now = new Date().toISOString();

    const updated: Examination = {
      ...exam,
      session: {
        ...exam.session,
        timerDisabled: action === 'disable',
        timerUpdatedAt: now,
        timerUpdatedBy: tokenPayload.sub,
        timerOverrideNote: reason ?? null,
      },
      updatedAt: now,
    };

    const auditEntry: TimerOverrideAuditEntry = {
      id: `taud_${crypto.randomBytes(5).toString('hex')}`,
      examId: exam.id,
      examName: exam.name,
      action: action === 'disable' ? 'disabled' : 'enabled',
      adminName: tokenPayload.sub,
      timestamp: now,
      note: reason,
    };

    db.exams[idx] = updated;
    db.timerAuditLog.unshift(auditEntry);
    saveDatabase(db);

    res.json({ exam: updated, auditEntry });
  });

  app.get('/api/admin/timer-audit', (_req, res) => {
    res.json({
      logs: db.timerAuditLog.slice(0, 100),
      hasEnvOverride: Boolean(process.env.TIMER_OVERRIDE_PASSWORD?.trim()),
    });
  });

  app.post('/api/student/enter', (req, res) => {
    const accessCode = String(req.body?.accessCode || '').trim().toUpperCase();
    const studentName = String(req.body?.studentName || '').trim();
    const studentCode = String(req.body?.studentCode || '').trim().toUpperCase();

    if (!accessCode || !studentName) {
      res.status(400).json({ error: 'Access code and full name are required.' });
      return;
    }

    const exam = db.exams.find(
      (e) => e.session.accessCode.toUpperCase() === accessCode
    );
    if (!exam) {
      res.status(404).json({ error: 'No examination found for this access code.' });
      return;
    }
    if (exam.status !== 'published' || !exam.session.isOpen) {
      res.status(403).json({ error: 'This examination session is currently closed.' });
      return;
    }

    const now = Date.now();
    if (exam.session.availableFrom && new Date(exam.session.availableFrom).getTime() > now) {
      res.status(403).json({ error: 'This examination session has not opened yet.' });
      return;
    }
    if (exam.session.availableUntil && new Date(exam.session.availableUntil).getTime() < now) {
      res.status(403).json({ error: 'This examination window has expired.' });
      return;
    }

    if (exam.session.accessMode === 'restricted') {
      const allowedStudents = db.students.filter((s) =>
        exam.session.allowedStudentIds.includes(s.id)
      );
      const matched = allowedStudents.find(
        (s) =>
          (studentCode && s.studentCode.toUpperCase() === studentCode) ||
          s.fullName.toLowerCase() === studentName.toLowerCase()
      );
      if (!matched) {
        res.status(403).json({
          error: 'Your student ID is not on the authorized roster for this session.',
        });
        return;
      }
    }

    // Strip answer key AND answer-key/excluded page references from student payload
    const sanitizedPdf = exam.pdf
      ? (() => {
          const sel = resolvePdfPageSelection(exam.pdf);
          return {
            ...exam.pdf,
            pageRanges: {
              listening: exam.pdf.pageRanges.listening,
              reading: exam.pdf.pageRanges.reading,
              answerKey: null,
            },
            pageSelection: {
              listeningPages: sel.listeningPages,
              readingPages: sel.readingPages,
              answerKeyPages: [],
              excludedPages: [],
            },
          };
        })()
      : null;

    const sanitizedExam: Examination = {
      ...exam,
      pdf: sanitizedPdf,
      answerKey: {
        listening: {},
        reading: {},
        verified: exam.answerKey.verified,
        verifiedAt: null,
        source: null,
      },
    };
    res.json({ exam: sanitizedExam });
  });

  // Submissions & Scoring Engine (scoped per ownerUid when provided)
  app.get('/api/submissions', (req, res) => {
    const ownerUid = getReqOwnerUid(req);
    const examId = req.query.examId ? String(req.query.examId) : null;
    let filtered = db.submissions;
    if (ownerUid) {
      filtered = filtered.filter((s) => {
        if (s.ownerUid) return s.ownerUid === ownerUid;
        const parent = db.exams.find((e) => e.id === s.examId);
        return parent?.ownerUid === ownerUid;
      });
    }
    if (examId) {
      filtered = filtered.filter((s) => s.examId === examId);
    }
    res.json({ submissions: filtered });
  });

  app.post('/api/submissions', (req, res) => {
    const examId = String(req.body?.examId || '');
    const exam = db.exams.find((e) => e.id === examId);
    if (!exam) {
      res.status(404).json({ error: 'Examination not found.' });
      return;
    }

    const listeningAnswers = (req.body?.listeningAnswers ?? {}) as Record<number, string>;
    const readingAnswers = (req.body?.readingAnswers ?? {}) as Record<number, string>;
    const scored = scoreExamination(exam, listeningAnswers, readingAnswers);

    const submission: Submission = {
      id: `sub_${crypto.randomBytes(5).toString('hex')}`,
      ...(exam.ownerUid ? { ownerUid: exam.ownerUid } : {}),
      examId: exam.id,
      examName: exam.name,
      studentName: String(req.body?.studentName || 'Candidate').trim(),
      studentCode: String(req.body?.studentCode || 'GUEST').trim().toUpperCase(),
      startedAt: String(req.body?.startedAt || new Date().toISOString()),
      submittedAt: new Date().toISOString(),
      durationUsedSeconds: Math.max(0, Number(req.body?.durationUsedSeconds) || 0),
      listeningAnswers,
      readingAnswers,
      ...scored,
    };

    // Only persist real student submissions (not dry-run admin previews)
    if (!req.body?.isPreview) {
      db.submissions.unshift(submission);
      saveDatabase(db);
    }

    res.status(201).json({ submission });
  });

  // Guarantee /api/* never falls through to Vite SPA HTML (200 OK) or HTML error pages
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (req.path.startsWith('/api')) {
        const status =
          typeof (err as { status?: number })?.status === 'number'
            ? (err as { status: number }).status
            : 500;
        const message =
          err instanceof Error ? err.message : 'Unexpected server API error.';
        if (!res.headersSent) {
          res.status(status).json({ error: message });
        }
        return;
      }
      next(err);
    }
  );

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.get('/@vite/client', async (req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) {
          next();
          return;
        }
        const patchedCode = result.code
          .replace(
            /transport\.connect\(createHMRHandler\(handleMessage\)\);?/g,
            '/* HMR WebSocket disabled */',
          )
          .replace(
            /setupForwardConsoleHandler\(transport,\s*forwardConsole\);?/g,
            '/* Forward console disabled */',
          );
        res.status(200).setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.send(patchedCode);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`SAFFRON server listening on http://0.0.0.0:${PORT}`);
  });
  server.requestTimeout = 5 * 60 * 1000;
  server.headersTimeout = 65 * 1000;
  server.keepAliveTimeout = 65 * 1000;
}

startServer();
