import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import type {
  AnswerKeyConfig,
  AudioFileMetadata,
  Examination,
  ListeningPartNumber,
  PdfMetadata,
  Student,
  Submission,
  TimerOverrideAuditEntry,
} from '../types/exam';
import {
  createDefaultSegments,
  createDefaultStructure,
  resolvePdfPageSelection,
} from '../utils/examUtils';
import {
  getCachedExamFile,
  removeCachedExamFile,
  saveCachedExamFile,
} from '../utils/examCache';

const FIRESTORE_CHUNK_RAW_BYTES = 540 * 1024; // ~720 KB base64 (< 850 KB rule limit)
const MAX_CHUNKS_PER_FILE = 600;

export class RevisionConflictError extends Error {
  serverExam: Examination;
  constructor(message: string, serverExam: Examination) {
    super(message);
    this.name = 'RevisionConflictError';
    this.serverExam = serverExam;
  }
}

export class FirestoreQuotaError extends Error {
  constructor(message = 'Cloud database daily write quota exceeded. Changes remain saved locally and on the server.') {
    super(message);
    this.name = 'FirestoreQuotaError';
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof FirestoreQuotaError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /resource-exhausted|Quota limit exceeded|Free daily write units/i.test(msg);
}

export interface UserProfileDoc {
  uid: string;
  email: string;
  displayName?: string | null;
  seededReferenceExam: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FileMetaDoc {
  fileId: string;
  examId: string;
  ownerUid: string;
  filename: string;
  originalName: string;
  mimeType: string;
  size: number;
  totalChunks: number;
  kind: 'pdf' | 'audio';
  createdAt: string;
}

const memoryBlobCache = new Map<string, Blob>();
const memoryUrlCache = new Map<string, string>();
const inflightBlobRequests = new Map<string, Promise<Blob | null>>();

function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

export function sanitizeFirestoreId(raw: string, fallbackPrefix = 'id'): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return cleaned.length > 0 ? cleaned : `${fallbackPrefix}_${Date.now().toString(36)}`;
}

export function normalizeAccessCodeForFirestore(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (cleaned.length >= 3) return cleaned.slice(0, 32);
  return `SAF-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const sub = bytes.subarray(i, i + step);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function normalizeNumberRecord<T>(
  rec: Record<string | number, T> | undefined
): Record<number, T> {
  const out: Record<number, T> = {};
  if (!rec) return out;
  for (const [k, v] of Object.entries(rec)) {
    const num = Number(k);
    if (Number.isFinite(num)) {
      out[num] = v;
    }
  }
  return out;
}

function toStringKeyRecord<T>(
  rec: Record<number, T> | Record<string, T> | undefined
): Record<string, T> {
  const out: Record<string, T> = {};
  if (!rec) return out;
  for (const [k, v] of Object.entries(rec)) {
    if (v !== undefined) {
      out[String(k)] = stripUndefined(v);
    }
  }
  return out;
}

function sanitizePdfForPublishedSession(pdf: PdfMetadata | null): PdfMetadata | null {
  if (!pdf) return null;
  const sel = resolvePdfPageSelection(pdf);
  return stripUndefined({
    ...pdf,
    pageRanges: {
      listening: pdf.pageRanges.listening,
      reading: pdf.pageRanges.reading,
      answerKey: null,
    },
    pageSelection: {
      listeningPages: sel.listeningPages,
      readingPages: sel.readingPages,
      answerKeyPages: [],
      excludedPages: [],
    },
  });
}

function buildExaminationDocPayload(exam: Examination, ownerUid: string, revision: number) {
  const listeningCount = Object.values(exam.answerKey.listening ?? {}).filter(
    (e) => (e?.acceptableAnswers?.length ?? 0) > 0
  ).length;
  const readingCount = Object.values(exam.answerKey.reading ?? {}).filter(
    (e) => (e?.acceptableAnswers?.length ?? 0) > 0
  ).length;

  const accessCode = normalizeAccessCodeForFirestore(exam.session.accessCode);
  const durationMinutes = Math.max(
    1,
    Math.min(600, Math.round(Number(exam.session.durationMinutes) || 110))
  );

  const normalizedSession = stripUndefined({
    ...exam.session,
    accessCode,
    durationMinutes,
    accessMode: exam.session.accessMode === 'restricted' ? 'restricted' : 'open',
    allowedStudentIds: Array.isArray(exam.session.allowedStudentIds)
      ? exam.session.allowedStudentIds.slice(0, 2000)
      : [],
    isOpen: Boolean(exam.session.isOpen),
  });

  return {
    id: sanitizeFirestoreId(exam.id, 'exam'),
    ownerUid: sanitizeFirestoreId(ownerUid, 'usr'),
    name: (exam.name || 'Untitled Examination').trim().slice(0, 300) || 'Untitled Examination',
    status: exam.status === 'published' || exam.status === 'closed' ? exam.status : 'draft',
    revision: Math.max(1, Math.round(revision)),
    createdAt: (exam.createdAt || new Date().toISOString()).slice(0, 64),
    updatedAt: (exam.updatedAt || new Date().toISOString()).slice(0, 64),
    publishedAt: exam.publishedAt ? exam.publishedAt.slice(0, 64) : null,
    pdf: exam.pdf ? stripUndefined(exam.pdf) : null,
    pdfPreviewVerified: Boolean(exam.pdfPreviewVerified),
    audio: stripUndefined(exam.audio),
    structure: stripUndefined(exam.structure),
    answerKeySummary: {
      listeningCount,
      readingCount,
      verified: Boolean(exam.answerKey.verified),
      verifiedAt: exam.answerKey.verifiedAt ?? null,
      source: exam.answerKey.source ?? null,
    },
    session: normalizedSession,
  };
}

function buildPrivateAnswerKeyPayload(answerKey: AnswerKeyConfig, ownerUid: string) {
  return {
    ownerUid: sanitizeFirestoreId(ownerUid, 'usr'),
    listening: toStringKeyRecord(answerKey.listening),
    reading: toStringKeyRecord(answerKey.reading),
    verified: Boolean(answerKey.verified),
    verifiedAt: answerKey.verifiedAt ? answerKey.verifiedAt.slice(0, 64) : null,
    source: answerKey.source ? String(answerKey.source).slice(0, 32) : null,
    duplicateFlags: Array.isArray(answerKey.duplicateFlags)
      ? stripUndefined(answerKey.duplicateFlags.slice(0, 200))
      : [],
    unmappedItems: Array.isArray(answerKey.unmappedItems)
      ? stripUndefined(answerKey.unmappedItems.slice(0, 200))
      : [],
    updatedAt: new Date().toISOString().slice(0, 64),
  };
}

function hydrateExamFromFirestoreDocs(
  examData: Record<string, unknown>,
  answerKeyData: Record<string, unknown> | null
): Examination {
  const akSummary = (examData.answerKeySummary ?? {}) as Record<string, unknown>;
  const answerKey: AnswerKeyConfig = answerKeyData
    ? {
        listening: normalizeNumberRecord(
          answerKeyData.listening as Record<string, AnswerKeyConfig['listening'][number]>
        ),
        reading: normalizeNumberRecord(
          answerKeyData.reading as Record<string, AnswerKeyConfig['reading'][number]>
        ),
        verified: Boolean(answerKeyData.verified),
        verifiedAt: (answerKeyData.verifiedAt as string | null) ?? null,
        source: (answerKeyData.source as AnswerKeyConfig['source']) ?? null,
        duplicateFlags: Array.isArray(answerKeyData.duplicateFlags)
          ? (answerKeyData.duplicateFlags as AnswerKeyConfig['duplicateFlags'])
          : undefined,
        unmappedItems: Array.isArray(answerKeyData.unmappedItems)
          ? (answerKeyData.unmappedItems as AnswerKeyConfig['unmappedItems'])
          : undefined,
      }
    : {
        listening: {},
        reading: {},
        verified: Boolean(akSummary.verified),
        verifiedAt: (akSummary.verifiedAt as string | null) ?? null,
        source: (akSummary.source as AnswerKeyConfig['source']) ?? null,
      };

  return {
    id: String(examData.id),
    ownerUid: typeof examData.ownerUid === 'string' ? examData.ownerUid : undefined,
    revision: typeof examData.revision === 'number' ? examData.revision : 1,
    name: String(examData.name || 'Untitled Examination'),
    status:
      examData.status === 'published' || examData.status === 'closed'
        ? examData.status
        : 'draft',
    createdAt: String(examData.createdAt || new Date().toISOString()),
    updatedAt: String(examData.updatedAt || new Date().toISOString()),
    publishedAt: (examData.publishedAt as string | null) ?? null,
    pdf: (examData.pdf as PdfMetadata | null) ?? null,
    pdfPreviewVerified: Boolean(examData.pdfPreviewVerified),
    audio: (examData.audio as Examination['audio']) ?? {
      mode: 'separate',
      parts: {},
      continuousFile: null,
      segments: createDefaultSegments(),
    },
    structure: (examData.structure as Examination['structure']) ?? createDefaultStructure(),
    answerKey,
    session: examData.session as Examination['session'],
  };
}

export async function cacheLocalExamBlob(
  examId: string,
  fileId: string,
  mimeType: string,
  blobOrFile: Blob
): Promise<void> {
  const safeExamId = sanitizeFirestoreId(examId, 'exam');
  const safeFileId = sanitizeFirestoreId(fileId, 'file');
  await saveCachedExamFile(safeExamId, safeFileId, mimeType, blobOrFile);
  const cacheKey = `${safeExamId}:${safeFileId}`;
  memoryBlobCache.set(cacheKey, blobOrFile);
  const existingObjUrl = memoryUrlCache.get(cacheKey);
  if (existingObjUrl) {
    URL.revokeObjectURL(existingObjUrl);
  }
  memoryUrlCache.set(cacheKey, URL.createObjectURL(blobOrFile));
}

export async function uploadExamFileToFirestore(
  examId: string,
  ownerUid: string,
  fileId: string,
  blobOrFile: Blob,
  filename: string,
  originalName: string,
  mimeType: string,
  kind: 'pdf' | 'audio',
  onProgress?: (percent: number) => void
): Promise<FileMetaDoc> {
  const safeExamId = sanitizeFirestoreId(examId, 'exam');
  const safeFileId = sanitizeFirestoreId(fileId, kind === 'pdf' ? 'pdf' : 'aud');
  const safeOwner = sanitizeFirestoreId(ownerUid, 'usr');

  const arrayBuffer = await blobOrFile.arrayBuffer();
  const totalBytes = arrayBuffer.byteLength;
  const totalChunks = Math.max(1, Math.ceil(totalBytes / FIRESTORE_CHUNK_RAW_BYTES));

  if (totalChunks > MAX_CHUNKS_PER_FILE) {
    throw new Error('File exceeds maximum cloud persistence size (320 MB).');
  }

  let completedChunks = 0;
  const chunkIndices = Array.from({ length: totalChunks }, (_, i) => i);
  const CONCURRENCY = 4;
  let nextPtr = 0;

  const worker = async () => {
    while (nextPtr < chunkIndices.length) {
      const idx = chunkIndices[nextPtr++];
      const start = idx * FIRESTORE_CHUNK_RAW_BYTES;
      const end = Math.min(totalBytes, start + FIRESTORE_CHUNK_RAW_BYTES);
      const sliceBytes = new Uint8Array(arrayBuffer.slice(start, end));
      const base64Data = sliceBytes.length > 0 ? uint8ToBase64(sliceBytes) : 'AA==';

      const chunkPath = `examinations/${safeExamId}/fileMeta/${safeFileId}/chunks/${idx}`;
      const chunkRef = doc(db, 'examinations', safeExamId, 'fileMeta', safeFileId, 'chunks', String(idx));

      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await setDoc(chunkRef, {
            chunkIndex: idx,
            ownerUid: safeOwner,
            data: base64Data,
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (isQuotaExceededError(err)) break;
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
      if (lastErr) {
        if (isQuotaExceededError(lastErr)) {
          throw new FirestoreQuotaError();
        }
        handleFirestoreError(lastErr, OperationType.WRITE, chunkPath);
      }
      completedChunks++;
      onProgress?.(Math.min(95, Math.round((completedChunks / totalChunks) * 95)));
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, totalChunks) }, () => worker())
  );

  // Only mark file complete AFTER every chunk persisted cleanly
  const now = new Date().toISOString();
  const metaDoc: FileMetaDoc = {
    fileId: safeFileId,
    examId: safeExamId,
    ownerUid: safeOwner,
    filename: filename.slice(0, 255) || `${safeFileId}.${kind === 'pdf' ? 'pdf' : 'mp3'}`,
    originalName: originalName.slice(0, 255) || filename.slice(0, 255),
    mimeType: mimeType.slice(0, 128) || (kind === 'pdf' ? 'application/pdf' : 'audio/mpeg'),
    size: totalBytes,
    totalChunks,
    kind,
    createdAt: now,
  };

  const metaPath = `examinations/${safeExamId}/fileMeta/${safeFileId}`;
  try {
    await setDoc(doc(db, 'examinations', safeExamId, 'fileMeta', safeFileId), {
      ...metaDoc,
      firestoreCreatedAt: serverTimestamp(),
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      throw new FirestoreQuotaError();
    }
    handleFirestoreError(err, OperationType.CREATE, metaPath);
  }

  await cacheLocalExamBlob(safeExamId, safeFileId, metaDoc.mimeType, blobOrFile);

  onProgress?.(100);
  return metaDoc;
}

export async function deleteExamFileFromFirestore(
  examId: string,
  fileId: string
): Promise<void> {
  const safeExamId = sanitizeFirestoreId(examId, 'exam');
  const safeFileId = sanitizeFirestoreId(fileId, 'file');
  const cacheKey = `${safeExamId}:${safeFileId}`;

  memoryBlobCache.delete(cacheKey);
  const oldUrl = memoryUrlCache.get(cacheKey);
  if (oldUrl) {
    URL.revokeObjectURL(oldUrl);
    memoryUrlCache.delete(cacheKey);
  }
  await removeCachedExamFile(safeExamId, safeFileId);

  const metaRef = doc(db, 'examinations', safeExamId, 'fileMeta', safeFileId);
  try {
    const metaSnap = await getDoc(metaRef);
    if (!metaSnap.exists()) return;
    const totalChunks = Number(metaSnap.data().totalChunks) || 0;
    for (let i = 0; i < totalChunks; i += 6) {
      const batchIndices = Array.from(
        { length: Math.min(6, totalChunks - i) },
        (_, offset) => i + offset
      );
      await Promise.all(
        batchIndices.map((idx) =>
          deleteDoc(
            doc(
              db,
              'examinations',
              safeExamId,
              'fileMeta',
              safeFileId,
              'chunks',
              String(idx)
            )
          ).catch(() => {})
        )
      );
    }
    await deleteDoc(metaRef);
  } catch {
    // Non-fatal cleanup
  }
}

export async function downloadExamFileFromFirestore(
  examId: string,
  fileId: string
): Promise<{ blob: Blob; meta: FileMetaDoc } | null> {
  const safeExamId = sanitizeFirestoreId(examId, 'exam');
  const safeFileId = sanitizeFirestoreId(fileId, 'file');
  const metaRef = doc(db, 'examinations', safeExamId, 'fileMeta', safeFileId);

  let metaSnap;
  try {
    metaSnap = await getDoc(metaRef);
  } catch (err) {
    // If file doesn't exist or unauthenticated candidate lacks access, return null cleanly
    const msg = err instanceof Error ? err.message : '';
    if (/permission-denied/i.test(msg)) return null;
    handleFirestoreError(err, OperationType.GET, metaRef.path);
  }

  if (!metaSnap.exists()) return null;
  const meta = metaSnap.data() as FileMetaDoc;
  const totalChunks = Number(meta.totalChunks) || 0;
  if (totalChunks <= 0) return null;

  const chunkParts = new Array<ArrayBuffer>(totalChunks);
  const CONCURRENCY = 6;
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < totalChunks) {
      const idx = nextIdx++;
      const chunkRef = doc(
        db,
        'examinations',
        safeExamId,
        'fileMeta',
        safeFileId,
        'chunks',
        String(idx)
      );
      const snap = await getDoc(chunkRef);
      if (!snap.exists()) {
        throw new Error(`Missing persisted file chunk ${idx} for ${safeFileId}.`);
      }
      const b64 = String(snap.data().data || '');
      const bytes = base64ToUint8(b64);
      const copyBuf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copyBuf).set(bytes);
      chunkParts[idx] = copyBuf;
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, totalChunks) }, () => worker())
    );
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.GET,
      `examinations/${safeExamId}/fileMeta/${safeFileId}/chunks`
    );
  }

  const blob = new Blob(chunkParts, {
    type: meta.mimeType || 'application/octet-stream',
  });
  await saveCachedExamFile(safeExamId, safeFileId, meta.mimeType, blob);
  memoryBlobCache.set(`${safeExamId}:${safeFileId}`, blob);
  return { blob, meta };
}

function inferExamAndFileFromUrl(url: string): { examId?: string; filename?: string } {
  const match = url.match(/\/api\/files\/([^/]+)\/([^/?#]+)/);
  if (!match) return {};
  return {
    examId: decodeURIComponent(match[1]),
    filename: decodeURIComponent(match[2]),
  };
}

/**
 * Resolves a persistent Blob for any examination PDF or Listening audio asset.
 * Order: in-memory Blob -> IndexedDB -> Express `/api/files/...` -> Firestore chunks!
 */
export async function resolvePersistentExamBlob(
  examId: string,
  fileId: string,
  originalUrl?: string,
  mimeType?: string
): Promise<Blob | null> {
  const cacheKey = `${examId}:${fileId}`;
  const mem = memoryBlobCache.get(cacheKey);
  if (mem) return mem;

  const inflight = inflightBlobRequests.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<Blob | null> => {
    const cached = await getCachedExamFile(examId, fileId);
    if (cached?.blob && cached.blob.size > 0) {
      memoryBlobCache.set(cacheKey, cached.blob);
      return cached.blob;
    }

    if (originalUrl) {
      try {
        const res = await fetch(originalUrl);
        if (res.ok) {
          const ct = res.headers.get('content-type') || '';
          if (!ct.includes('application/json')) {
            const blob = await res.blob();
            if (blob.size > 0) {
              const resolvedMime = mimeType || ct || blob.type || 'application/octet-stream';
              await saveCachedExamFile(examId, fileId, resolvedMime, blob);
              memoryBlobCache.set(cacheKey, blob);
              return blob;
            }
          }
        }
      } catch {
        // Express file missing after container restart — fall back to Firestore chunks
      }
    }

    const fromCloud = await downloadExamFileFromFirestore(examId, fileId);
    if (fromCloud) {
      return fromCloud.blob;
    }
    return null;
  })();

  inflightBlobRequests.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightBlobRequests.delete(cacheKey);
  }
}

/**
 * Resolves a playable/renderable URL for PdfViewer and AudioPreviewPlayer.
 * Uses fast Express streaming when available and seamlessly falls back to
 * Firestore-reconstructed Blob URLs if Express container storage reset.
 */
export async function resolveMediaUrl(
  originalUrl: string,
  meta?: { examId?: string; fileId?: string; mimeType?: string }
): Promise<string> {
  if (!originalUrl) return originalUrl;
  if (originalUrl.startsWith('blob:') || originalUrl.startsWith('data:')) {
    return originalUrl;
  }

  const parsed = inferExamAndFileFromUrl(originalUrl);
  const examId = meta?.examId || parsed.examId;
  const fileId = meta?.fileId;

  if (examId && fileId) {
    const cacheKey = `${examId}:${fileId}`;
    const existingObjUrl = memoryUrlCache.get(cacheKey);
    if (existingObjUrl) return existingObjUrl;

    const cachedLocal = await getCachedExamFile(examId, fileId);
    if (cachedLocal?.blob && cachedLocal.blob.size > 0) {
      const objUrl = URL.createObjectURL(cachedLocal.blob);
      memoryUrlCache.set(cacheKey, objUrl);
      memoryBlobCache.set(cacheKey, cachedLocal.blob);
      return objUrl;
    }
  }

  // Probe Express file endpoint quickly with HEAD before pulling full Firestore chunks
  try {
    const headRes = await fetch(originalUrl, { method: 'HEAD' });
    if (headRes.ok) {
      return originalUrl;
    }
  } catch {
    // Offline or container reset -> fall back to Firestore chunks
  }

  if (examId && fileId) {
    const blob = await resolvePersistentExamBlob(examId, fileId, originalUrl, meta?.mimeType);
    if (blob) {
      const cacheKey = `${examId}:${fileId}`;
      const existing = memoryUrlCache.get(cacheKey);
      if (existing) return existing;
      const objUrl = URL.createObjectURL(blob);
      memoryUrlCache.set(cacheKey, objUrl);
      return objUrl;
    }
  }

  return originalUrl;
}

/**
 * Re-uploads an exam PDF from Firestore/IndexedDB back onto Express disk so server-side
 * Gemini OCR can inspect it seamlessly even after a container restart.
 */
export async function ensureServerPdfRehydrated(exam: Examination): Promise<boolean> {
  if (!exam.pdf) return false;
  try {
    const head = await fetch(exam.pdf.url, { method: 'HEAD' });
    if (head.ok) return true;
  } catch {
    // Missing on Express disk
  }

  const blob = await resolvePersistentExamBlob(
    exam.id,
    exam.pdf.fileId,
    exam.pdf.url,
    'application/pdf'
  );
  if (!blob) return false;

  const fd = new FormData();
  fd.append('filename', exam.pdf.filename);
  fd.append('file', blob, exam.pdf.originalName);
  const res = await fetch(`/api/exams/${encodeURIComponent(exam.id)}/rehydrate-file`, {
    method: 'POST',
    headers: exam.ownerUid ? { 'X-Saffron-Owner-Uid': exam.ownerUid } : undefined,
    body: fd,
  });
  return res.ok;
}

export async function syncPublishedSessionToFirestore(
  exam: Examination,
  ownerUid: string,
  students: Student[],
  previousAccessCode?: string | null
): Promise<void> {
  const code = normalizeAccessCodeForFirestore(exam.session.accessCode);
  const oldCode = previousAccessCode ? normalizeAccessCodeForFirestore(previousAccessCode) : null;

  if (oldCode && oldCode !== code) {
    try {
      await deleteDoc(doc(db, 'publishedSessions', oldCode));
    } catch {
      // Ignore if old code didn't exist
    }
  }

  const sessionRef = doc(db, 'publishedSessions', code);
  if (exam.status === 'draft') {
    try {
      await deleteDoc(sessionRef);
    } catch {
      // Ignore if never published
    }
    return;
  }

  const allowedStudentCodes = exam.session.allowedStudentIds
    .map((id) => students.find((s) => s.id === id)?.studentCode.toUpperCase())
    .filter((c): c is string => Boolean(c))
    .slice(0, 2000);

  const payload = {
    accessCode: code,
    examId: sanitizeFirestoreId(exam.id, 'exam'),
    ownerUid: sanitizeFirestoreId(ownerUid, 'usr'),
    name: (exam.name || 'Untitled Examination').trim().slice(0, 300),
    status: exam.status,
    isOpen: Boolean(exam.session.isOpen),
    durationMinutes: Math.max(
      1,
      Math.min(600, Math.round(Number(exam.session.durationMinutes) || 110))
    ),
    availableFrom: exam.session.availableFrom ? exam.session.availableFrom.slice(0, 64) : null,
    availableUntil: exam.session.availableUntil ? exam.session.availableUntil.slice(0, 64) : null,
    accessMode: exam.session.accessMode === 'restricted' ? 'restricted' : 'open',
    allowedStudentCodes,
    pdf: sanitizePdfForPublishedSession(exam.pdf),
    audio: stripUndefined(exam.audio),
    structure: stripUndefined(exam.structure),
    timerDisabled: Boolean(exam.session.timerDisabled),
    timerUpdatedAt: exam.session.timerUpdatedAt ? exam.session.timerUpdatedAt.slice(0, 64) : null,
    updatedAt: new Date().toISOString().slice(0, 64),
    firestoreUpdatedAt: serverTimestamp(),
  };

  try {
    const existingSnap = await getDoc(sessionRef);
    if (!existingSnap.exists()) {
      await setDoc(sessionRef, payload);
    } else {
      const { accessCode: _ac, ownerUid: _ou, ...mutable } = payload;
      await updateDoc(sessionRef, mutable);
    }
  } catch (err) {
    // Catch permission denial on colliding access codes cleanly
    const msg = err instanceof Error ? err.message : '';
    if (!/permission-denied/i.test(msg)) {
      handleFirestoreError(err, OperationType.WRITE, `publishedSessions/${code}`);
    }
  }
}

export async function saveExaminationToFirestore(
  exam: Examination,
  ownerUid: string,
  options?: {
    expectedRevision?: number;
    forceOverwrite?: boolean;
    students?: Student[];
    previousAccessCode?: string | null;
    saveAnswerKey?: boolean;
    syncPublishedSession?: boolean;
  }
): Promise<Examination> {
  const safeExamId = sanitizeFirestoreId(exam.id, 'exam');
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const examRef = doc(db, 'examinations', safeExamId);
  const answerKeyRef = doc(db, 'examinations', safeExamId, 'private', 'answerKey');

  let finalRevision = Math.max(1, Math.round(exam.revision ?? 1));
  let nowIso = new Date().toISOString();

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(examRef);
      nowIso = new Date().toISOString();

      if (!snap.exists()) {
        finalRevision = Math.max(1, Math.round(exam.revision ?? 1));
        const docPayload = buildExaminationDocPayload(
          { ...exam, id: safeExamId, ownerUid: safeOwnerUid, updatedAt: nowIso },
          safeOwnerUid,
          finalRevision
        );
        tx.set(examRef, {
          ...docPayload,
          firestoreCreatedAt: serverTimestamp(),
          firestoreUpdatedAt: serverTimestamp(),
        });
      } else {
        const existingData = snap.data();
        const serverRev = Number(existingData.revision) || 1;
        if (
          !options?.forceOverwrite &&
          options?.expectedRevision !== undefined &&
          serverRev > options.expectedRevision
        ) {
          let serverAkData: Record<string, unknown> | null = null;
          try {
            const akSnap = await getDoc(answerKeyRef);
            if (akSnap.exists()) serverAkData = akSnap.data();
          } catch {
            // Ignore
          }
          throw new RevisionConflictError(
            'A newer version of this examination exists in the database.',
            hydrateExamFromFirestoreDocs(existingData, serverAkData)
          );
        }

        finalRevision = Math.max(serverRev + 1, (exam.revision ?? 1) + 1);
        const docPayload = buildExaminationDocPayload(
          { ...exam, id: safeExamId, ownerUid: safeOwnerUid, updatedAt: nowIso },
          safeOwnerUid,
          finalRevision
        );
        tx.update(examRef, {
          name: docPayload.name,
          status: docPayload.status,
          publishedAt: docPayload.publishedAt,
          pdf: docPayload.pdf,
          pdfPreviewVerified: docPayload.pdfPreviewVerified,
          audio: docPayload.audio,
          structure: docPayload.structure,
          answerKeySummary: docPayload.answerKeySummary,
          session: docPayload.session,
          revision: docPayload.revision,
          updatedAt: docPayload.updatedAt,
          firestoreUpdatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    if (err instanceof RevisionConflictError) throw err;
    if (isQuotaExceededError(err)) throw new FirestoreQuotaError();
    handleFirestoreError(err, OperationType.WRITE, `examinations/${safeExamId}`);
  }

  // Persist private answer key only when answer key data actually changed or requested
  if (options?.saveAnswerKey !== false) {
    const akPayload = buildPrivateAnswerKeyPayload(exam.answerKey, safeOwnerUid);
    try {
      let exists = false;
      try {
        const akSnap = await getDoc(answerKeyRef);
        exists = akSnap.exists();
      } catch {
        exists = false;
      }

      if (!exists) {
        await setDoc(answerKeyRef, {
          ...akPayload,
          firestoreUpdatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(answerKeyRef, {
          listening: akPayload.listening,
          reading: akPayload.reading,
          verified: akPayload.verified,
          verifiedAt: akPayload.verifiedAt,
          source: akPayload.source,
          duplicateFlags: akPayload.duplicateFlags,
          unmappedItems: akPayload.unmappedItems,
          updatedAt: akPayload.updatedAt,
          firestoreUpdatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      if (isQuotaExceededError(err)) throw new FirestoreQuotaError();
      handleFirestoreError(
        err,
        OperationType.WRITE,
        `examinations/${safeExamId}/private/answerKey`
      );
    }
  }

  const savedExam: Examination = {
    ...exam,
    id: safeExamId,
    ownerUid: safeOwnerUid,
    revision: finalRevision,
    updatedAt: nowIso,
    session: {
      ...exam.session,
      accessCode: normalizeAccessCodeForFirestore(exam.session.accessCode),
    },
  };

  if (options?.students && options?.syncPublishedSession !== false && savedExam.status !== 'draft') {
    try {
      await syncPublishedSessionToFirestore(
        savedExam,
        safeOwnerUid,
        options.students,
        options.previousAccessCode
      );
    } catch (err) {
      if (isQuotaExceededError(err)) throw new FirestoreQuotaError();
      throw err;
    }
  }

  return savedExam;
}

export async function ensureExamExistsInFirestore(
  exam: Examination,
  ownerUid: string
): Promise<void> {
  const safeExamId = sanitizeFirestoreId(exam.id, 'exam');
  const safeOwnerUid = sanitizeFirestoreId(ownerUid, 'usr');
  const examRef = doc(db, 'examinations', safeExamId);
  try {
    const snap = await getDoc(examRef);
    if (snap.exists()) return;
  } catch {
    // Fall through to saveExaminationToFirestore
  }
  await saveExaminationToFirestore(exam, safeOwnerUid, { forceOverwrite: true });
}

export async function deleteExaminationFromFirestore(
  exam: Examination
): Promise<void> {
  const safeExamId = sanitizeFirestoreId(exam.id, 'exam');

  // 1. Delete all associated file metadata & chunks while parent exam still exists (Master Gate!)
  try {
    const fileMetaQuery = query(
      collection(db, 'examinations', safeExamId, 'fileMeta'),
      where('ownerUid', '==', exam.ownerUid || auth.currentUser?.uid || '')
    );
    const metaSnaps = await getDocs(fileMetaQuery);
    for (const metaDoc of metaSnaps.docs) {
      await deleteExamFileFromFirestore(safeExamId, metaDoc.id);
    }
  } catch {
    // Fallback: delete known file IDs directly
    const fileIds: string[] = [];
    if (exam.pdf?.fileId) fileIds.push(exam.pdf.fileId);
    if (exam.audio.continuousFile?.fileId) fileIds.push(exam.audio.continuousFile.fileId);
    for (const part of Object.values(exam.audio.parts ?? {})) {
      if (part?.fileId) fileIds.push(part.fileId);
    }
    for (const fid of fileIds) {
      await deleteExamFileFromFirestore(safeExamId, fid);
    }
  }

  // 2. Delete private answer key subdocument while parent still exists
  try {
    await deleteDoc(doc(db, 'examinations', safeExamId, 'private', 'answerKey'));
  } catch {
    // Ignore if absent
  }

  // 3. Delete published session entry if any
  if (exam.session?.accessCode) {
    try {
      await deleteDoc(
        doc(db, 'publishedSessions', normalizeAccessCodeForFirestore(exam.session.accessCode))
      );
    } catch {
      // Ignore if absent
    }
  }

  // 4. Delete parent examination document
  try {
    await deleteDoc(doc(db, 'examinations', safeExamId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `examinations/${safeExamId}`);
  }
}

export async function listExaminationsFromFirestore(
  ownerUid: string
): Promise<Examination[]> {
  const safeOwner = sanitizeFirestoreId(ownerUid, 'usr');
  const q = query(collection(db, 'examinations'), where('ownerUid', '==', safeOwner));
  let snaps;
  try {
    snaps = await getDocs(q);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'examinations');
  }

  const exams = await Promise.all(
    snaps.docs.map(async (d) => {
      const data = d.data();
      let akData: Record<string, unknown> | null = null;
      try {
        const akSnap = await getDoc(doc(db, 'examinations', d.id, 'private', 'answerKey'));
        if (akSnap.exists()) {
          akData = akSnap.data();
        }
      } catch {
        // Missing private answer key document if creation was interrupted mid-step
      }
      return hydrateExamFromFirestoreDocs(data, akData);
    })
  );

  return exams.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export async function listStudentsFromFirestore(ownerUid: string): Promise<Student[]> {
  const safeOwner = sanitizeFirestoreId(ownerUid, 'usr');
  const q = query(collection(db, 'students'), where('ownerUid', '==', safeOwner));
  let snaps;
  try {
    snaps = await getDocs(q);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'students');
  }

  return snaps.docs
    .map((d) => {
      const data = d.data();
      return {
        id: String(data.id),
        ownerUid: String(data.ownerUid),
        fullName: String(data.fullName),
        email: String(data.email || ''),
        studentCode: String(data.studentCode),
        group: String(data.group || 'General'),
        createdAt: String(data.createdAt || new Date().toISOString()),
      } satisfies Student;
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export async function saveStudentToFirestore(
  student: Student,
  ownerUid: string
): Promise<Student> {
  const safeId = sanitizeFirestoreId(student.id, 'stu');
  const safeOwner = sanitizeFirestoreId(ownerUid, 'usr');
  const payload = {
    id: safeId,
    ownerUid: safeOwner,
    fullName: student.fullName.trim().slice(0, 160) || 'Student',
    email: student.email.trim().slice(0, 254),
    studentCode: student.studentCode.trim().toUpperCase().slice(0, 64) || 'STU',
    group: (student.group || 'General').trim().slice(0, 120) || 'General',
    createdAt: (student.createdAt || new Date().toISOString()).slice(0, 64),
    firestoreCreatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, 'students', safeId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `students/${safeId}`);
  }
  return { ...student, id: safeId, ownerUid: safeOwner };
}

export async function deleteStudentFromFirestore(studentId: string): Promise<void> {
  const safeId = sanitizeFirestoreId(studentId, 'stu');
  try {
    await deleteDoc(doc(db, 'students', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `students/${safeId}`);
  }
}

export async function listSubmissionsFromFirestore(
  ownerUid: string
): Promise<Submission[]> {
  const safeOwner = sanitizeFirestoreId(ownerUid, 'usr');
  const q = query(collection(db, 'submissions'), where('ownerUid', '==', safeOwner));
  let snaps;
  try {
    snaps = await getDocs(q);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'submissions');
  }

  return snaps.docs
    .map((d) => {
      const data = d.data();
      return {
        id: String(data.id),
        ownerUid: String(data.ownerUid),
        examId: String(data.examId),
        examName: String(data.examName),
        studentName: String(data.studentName),
        studentCode: String(data.studentCode),
        startedAt: String(data.startedAt),
        submittedAt: String(data.submittedAt),
        durationUsedSeconds: Number(data.durationUsedSeconds) || 0,
        listeningAnswers: normalizeNumberRecord(
          data.listeningAnswers as Record<string, string>
        ),
        readingAnswers: normalizeNumberRecord(
          data.readingAnswers as Record<string, string>
        ),
        listeningScore: Number(data.listeningScore) || 0,
        listeningMax: Number(data.listeningMax) || 0,
        readingScore: Number(data.readingScore) || 0,
        readingMax: Number(data.readingMax) || 0,
        totalScore: Number(data.totalScore) || 0,
        totalMax: Number(data.totalMax) || 0,
        percentage: Number(data.percentage) || 0,
        cefrBand: String(data.cefrBand || 'B1'),
        itemResults: Array.isArray(data.itemResults) ? data.itemResults : [],
      } satisfies Submission;
    })
    .sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt));
}

export async function saveSubmissionToFirestore(
  sub: Submission,
  ownerUid: string
): Promise<void> {
  const safeId = sanitizeFirestoreId(sub.id, 'sub');
  const safeOwner = sanitizeFirestoreId(ownerUid, 'usr');
  const payload = {
    id: safeId,
    ownerUid: safeOwner,
    examId: sanitizeFirestoreId(sub.examId, 'exam'),
    examName: (sub.examName || 'Examination').trim().slice(0, 300),
    studentName: (sub.studentName || 'Candidate').trim().slice(0, 160),
    studentCode: (sub.studentCode || 'GUEST').trim().toUpperCase().slice(0, 64),
    startedAt: (sub.startedAt || new Date().toISOString()).slice(0, 64),
    submittedAt: (sub.submittedAt || new Date().toISOString()).slice(0, 64),
    durationUsedSeconds: Math.max(0, Math.min(86400, Math.round(sub.durationUsedSeconds || 0))),
    listeningAnswers: toStringKeyRecord(sub.listeningAnswers),
    readingAnswers: toStringKeyRecord(sub.readingAnswers),
    listeningScore: Math.max(0, Math.round(sub.listeningScore || 0)),
    listeningMax: Math.max(0, Math.round(sub.listeningMax || 0)),
    readingScore: Math.max(0, Math.round(sub.readingScore || 0)),
    readingMax: Math.max(0, Math.round(sub.readingMax || 0)),
    totalScore: Math.max(0, Math.round(sub.totalScore || 0)),
    totalMax: Math.max(0, Math.round(sub.totalMax || 0)),
    percentage: Math.max(0, Math.min(100, Math.round(sub.percentage || 0))),
    cefrBand: (sub.cefrBand || 'B1').slice(0, 16),
    itemResults: stripUndefined((sub.itemResults || []).slice(0, 300)),
    firestoreCreatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, 'submissions', safeId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `submissions/${safeId}`);
  }
}

export async function saveTimerAuditLogToFirestore(
  entry: TimerOverrideAuditEntry,
  ownerUid: string
): Promise<void> {
  const safeId = sanitizeFirestoreId(entry.id, 'taud');
  const safeOwner = sanitizeFirestoreId(ownerUid, 'usr');
  const payload: Record<string, unknown> = {
    id: safeId,
    ownerUid: safeOwner,
    examId: (entry.examId || 'system').slice(0, 128),
    examName: (entry.examName || 'Examination').slice(0, 300),
    action: entry.action,
    adminName: (entry.adminName || 'Administrator').slice(0, 120),
    timestamp: (entry.timestamp || new Date().toISOString()).slice(0, 64),
    firestoreCreatedAt: serverTimestamp(),
  };
  if (entry.note) {
    payload.note = entry.note.slice(0, 300);
  }

  try {
    await setDoc(doc(db, 'timerAuditLogs', safeId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `timerAuditLogs/${safeId}`);
  }
}

export async function fetchPublishedSessionByCodeFromFirestore(
  accessCode: string,
  studentCode?: string
): Promise<Examination | null> {
  const normalized = normalizeAccessCodeForFirestore(accessCode);
  try {
    const snap = await getDoc(doc(db, 'publishedSessions', normalized));
    if (!snap.exists()) return null;
    const data = snap.data();
    if (data.status !== 'published' || !data.isOpen) {
      throw new Error('This examination session is currently closed.');
    }

    const now = Date.now();
    if (data.availableFrom && new Date(String(data.availableFrom)).getTime() > now) {
      throw new Error('This examination session has not opened yet.');
    }
    if (data.availableUntil && new Date(String(data.availableUntil)).getTime() < now) {
      throw new Error('This examination window has expired.');
    }

    if (data.accessMode === 'restricted') {
      const allowedCodes = Array.isArray(data.allowedStudentCodes)
        ? (data.allowedStudentCodes as string[]).map((c) => c.toUpperCase())
        : [];
      const candidate = (studentCode || '').trim().toUpperCase();
      if (!candidate || !allowedCodes.includes(candidate)) {
        throw new Error('Your student ID is not on the authorized roster for this session.');
      }
    }

    return {
      id: String(data.examId),
      ownerUid: typeof data.ownerUid === 'string' ? data.ownerUid : undefined,
      name: String(data.name),
      status: 'published',
      createdAt: String(data.updatedAt || new Date().toISOString()),
      updatedAt: String(data.updatedAt || new Date().toISOString()),
      publishedAt: String(data.updatedAt || new Date().toISOString()),
      pdf: (data.pdf as PdfMetadata | null) ?? null,
      pdfPreviewVerified: true,
      audio: data.audio as Examination['audio'],
      structure: data.structure as Examination['structure'],
      answerKey: {
        listening: {},
        reading: {},
        verified: true,
        verifiedAt: null,
        source: null,
      },
      session: {
        isOpen: Boolean(data.isOpen),
        accessCode: String(data.accessCode),
        durationMinutes: Number(data.durationMinutes) || 110,
        availableFrom: (data.availableFrom as string | null) ?? null,
        availableUntil: (data.availableUntil as string | null) ?? null,
        accessMode: data.accessMode === 'restricted' ? 'restricted' : 'open',
        allowedStudentIds: [],
        timerDisabled: Boolean(data.timerDisabled),
        timerUpdatedAt: (data.timerUpdatedAt as string | null) ?? null,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    // Anti-enumeration permission denial on missing/closed session -> return null cleanly
    if (/permission-denied|Missing or insufficient permissions/i.test(msg)) {
      return null;
    }
    throw err;
  }
}

/**
 * Ensures the signed-in administrator profile exists in `/users/{uid}` and seeds
 * an isolated copy of the CEFR MOCK 22 reference examination + sample files ONCE per account.
 * If the administrator later deletes the reference exam, it will never be re-created.
 */
export async function ensureAdminOnboardedAndSeeded(user: User): Promise<void> {
  const uid = sanitizeFirestoreId(user.uid, 'usr');
  const userRef = doc(db, 'users', uid);
  const now = new Date().toISOString();

  let profileSnap;
  try {
    profileSnap = await getDoc(userRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }

  let profile: UserProfileDoc | null = profileSnap.exists()
    ? (profileSnap.data() as UserProfileDoc)
    : null;

  if (!profile) {
    profile = {
      uid,
      email: (user.email || `${uid}@saffron.local`).slice(0, 254),
      displayName: user.displayName ? user.displayName.slice(0, 120) : null,
      seededReferenceExam: false,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await setDoc(userRef, {
        ...profile,
        firestoreCreatedAt: serverTimestamp(),
        firestoreUpdatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `users/${uid}`);
    }
  }

  if (profile.seededReferenceExam) {
    return;
  }

  try {
    const existingExams = await listExaminationsFromFirestore(uid);
    if (existingExams.length === 0) {
      // Seed sample students if roster is empty
      const existingStudents = await listStudentsFromFirestore(uid);
      const seededStudents: Student[] = [...existingStudents];
      const seededStudentIds: string[] = [];
      if (existingStudents.length === 0) {
        const resStu = await fetch('/api/students');
        if (resStu.ok) {
          const dataStu = (await resStu.json()) as { students?: Student[] };
          for (const stu of (dataStu.students ?? []).slice(0, 5)) {
            const clonedStu: Student = {
              ...stu,
              id: `${sanitizeFirestoreId(stu.id, 'stu')}_${uid.slice(0, 8)}`,
              ownerUid: uid,
            };
            const savedStu = await saveStudentToFirestore(clonedStu, uid);
            seededStudents.push(savedStu);
            seededStudentIds.push(savedStu.id);
          }
        }
      }

      // Fetch seed reference exam from server
      const seedRes = await fetch('/api/exams/exam_cefr_mock_22');
      if (seedRes.ok) {
        const seedData = (await seedRes.json()) as { exam?: Examination };
        if (seedData.exam) {
          const refExam = seedData.exam;
          const clonedId = `exam_cefr_mock_22_${uid.slice(0, 8)}`;

          // Pick SAF-2201 if not already claimed by another account, otherwise unique code
          let accessCode = 'SAF-2201';
          try {
            const codeSnap = await getDoc(doc(db, 'publishedSessions', 'SAF-2201'));
            if (codeSnap.exists() && codeSnap.data().ownerUid !== uid) {
              accessCode = `SAF-${uid.slice(0, 4).toUpperCase()}22`;
            }
          } catch {
            // Permission-denied means SAF-2201 exists and belongs to someone else
            accessCode = `SAF-${uid.slice(0, 4).toUpperCase()}22`;
          }

          let clonedPdf = refExam.pdf ? { ...refExam.pdf } : null;
          if (clonedPdf) {
            clonedPdf = {
              ...clonedPdf,
              url: `/api/files/${clonedId}/${clonedPdf.filename}`,
            };
          }

          const clonedParts: Partial<Record<ListeningPartNumber, AudioFileMetadata>> = {};
          for (const [partKey, meta] of Object.entries(refExam.audio.parts ?? {})) {
            if (!meta) continue;
            const partNum = Number(partKey) as ListeningPartNumber;
            clonedParts[partNum] = {
              ...meta,
              url: `/api/files/${clonedId}/${meta.filename}`,
            };
          }

          const clonedExam: Examination = {
            ...refExam,
            id: clonedId,
            ownerUid: uid,
            revision: 1,
            pdf: clonedPdf,
            audio: {
              ...refExam.audio,
              parts: clonedParts,
            },
            session: {
              ...refExam.session,
              accessCode,
              allowedStudentIds: seededStudentIds,
            },
          };

          // Save lightweight exam metadata doc (Express serves reference PDF/WAVs via seed fallback without ~70 chunk writes)
          const saved = await saveExaminationToFirestore(clonedExam, uid);
          await syncPublishedSessionToFirestore(saved, uid, seededStudents);
        }
      }
    }

    await updateDoc(userRef, {
      email: (user.email || profile.email).slice(0, 254),
      displayName: user.displayName ? user.displayName.slice(0, 120) : null,
      seededReferenceExam: true,
      updatedAt: new Date().toISOString(),
      firestoreUpdatedAt: serverTimestamp(),
    });
  } catch (err) {
    // Do not block workspace login if optional reference seeding hits a transient error
    console.warn('Reference exam onboarding skipped or incomplete:', err);
  }
}
