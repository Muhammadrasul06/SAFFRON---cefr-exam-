import type { Examination } from '../types/exam';

const DB_NAME = 'saffron_exam_store';
const DB_VERSION = 2;
const STORE_EXAMS = 'exams';
const STORE_DRAFTS = 'draftAnswers';
const STORE_FILES = 'examFiles';

export interface CachedExamRecord {
  examId: string;
  ownerUid?: string;
  exam: Examination;
  localUpdatedAt: string;
  localRevision: number;
  lastSyncedUpdatedAt: string | null;
  dirty: boolean;
  createdOffline?: boolean;
  lastError?: string | null;
}

export interface CachedRunnerDraft {
  draftKey: string;
  examId: string;
  listeningAnswers: Record<number, string>;
  readingAnswers: Record<number, string>;
  updatedAt: string;
}

export interface CachedExamFile {
  cacheKey: string;
  examId: string;
  fileId: string;
  mimeType: string;
  blob: Blob;
  updatedAt: string;
}

export type FreshnessReason = 'missing_in_db' | 'dirty_local' | 'newer_timestamp' | null;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof window.indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_EXAMS)) {
          db.createObjectStore(STORE_EXAMS, { keyPath: 'examId' });
        }
        if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
          db.createObjectStore(STORE_DRAFTS, { keyPath: 'draftKey' });
        }
        if (!db.objectStoreNames.contains(STORE_FILES)) {
          db.createObjectStore(STORE_FILES, { keyPath: 'cacheKey' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

async function runTx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  executor: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = executor(store);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getCachedExam(examId: string): Promise<CachedExamRecord | null> {
  if (!examId) return null;
  return runTx<CachedExamRecord>(STORE_EXAMS, 'readonly', (store) => store.get(examId));
}

export async function getAllCachedExams(): Promise<CachedExamRecord[]> {
  const result = await runTx<CachedExamRecord[]>(STORE_EXAMS, 'readonly', (store) =>
    store.getAll()
  );
  return Array.isArray(result) ? result : [];
}

export async function saveCachedExamRecord(record: CachedExamRecord): Promise<void> {
  await runTx(STORE_EXAMS, 'readwrite', (store) => store.put(record));
}

export async function saveCachedExamDraft(
  exam: Examination,
  opts: {
    dirty: boolean;
    revision: number;
    ownerUid?: string;
    localUpdatedAt?: string;
    lastSyncedUpdatedAt?: string | null;
    createdOffline?: boolean;
    lastError?: string | null;
  }
): Promise<CachedExamRecord> {
  const existing = await getCachedExam(exam.id);
  const localUpdatedAt = opts.localUpdatedAt ?? new Date().toISOString();
  const nextRecord: CachedExamRecord = {
    examId: exam.id,
    ownerUid: opts.ownerUid ?? exam.ownerUid ?? existing?.ownerUid,
    exam: { ...exam, updatedAt: localUpdatedAt },
    localUpdatedAt,
    localRevision: Math.max(opts.revision, existing?.localRevision ?? 0),
    lastSyncedUpdatedAt:
      opts.lastSyncedUpdatedAt !== undefined
        ? opts.lastSyncedUpdatedAt
        : existing?.lastSyncedUpdatedAt ?? null,
    dirty: opts.dirty,
    createdOffline: opts.createdOffline ?? existing?.createdOffline ?? false,
    lastError: opts.lastError !== undefined ? opts.lastError : existing?.lastError ?? null,
  };
  await saveCachedExamRecord(nextRecord);
  return nextRecord;
}

/**
 * Marks a cached exam as synced ONLY if no newer local edits occurred while the
 * network sync request was in flight. Never overwrites newer local state with
 * an older server response.
 */
export async function markExamSyncedInCache(
  examId: string,
  syncedExam: Examination,
  syncedAtRevision: number
): Promise<CachedExamRecord | null> {
  const existing = await getCachedExam(examId);
  if (existing && existing.localRevision > syncedAtRevision) {
    const updatedMeta: CachedExamRecord = {
      ...existing,
      ownerUid: syncedExam.ownerUid ?? existing.ownerUid,
      lastSyncedUpdatedAt: syncedExam.updatedAt,
      createdOffline: false,
      lastError: null,
    };
    await saveCachedExamRecord(updatedMeta);
    return updatedMeta;
  }

  const cleanRecord: CachedExamRecord = {
    examId: syncedExam.id,
    ownerUid: syncedExam.ownerUid ?? existing?.ownerUid,
    exam: syncedExam,
    localUpdatedAt: syncedExam.updatedAt,
    localRevision: Math.max(syncedAtRevision, existing?.localRevision ?? 0),
    lastSyncedUpdatedAt: syncedExam.updatedAt,
    dirty: false,
    createdOffline: false,
    lastError: null,
  };
  await saveCachedExamRecord(cleanRecord);
  return cleanRecord;
}

export async function removeCachedExam(examId: string): Promise<void> {
  if (!examId) return;
  await runTx(STORE_EXAMS, 'readwrite', (store) => store.delete(examId));
}

export function compareExamFreshness(
  cached: CachedExamRecord | null,
  dbExam: Examination | null
): { hasNewerLocal: boolean; reason: FreshnessReason } {
  if (!cached) {
    return { hasNewerLocal: false, reason: null };
  }
  if (!dbExam) {
    return { hasNewerLocal: true, reason: 'missing_in_db' };
  }

  const localTs = Date.parse(cached.localUpdatedAt) || 0;
  const dbTs = Date.parse(dbExam.updatedAt) || 0;

  // If cached copy has unsynced edits, preserve/recover rather than silently discarding them
  if (cached.dirty) {
    return { hasNewerLocal: true, reason: 'dirty_local' };
  }
  if (localTs > dbTs && cached.lastSyncedUpdatedAt !== dbExam.updatedAt) {
    return { hasNewerLocal: true, reason: 'newer_timestamp' };
  }
  return { hasNewerLocal: false, reason: null };
}

export async function getRunnerDraft(draftKey: string): Promise<CachedRunnerDraft | null> {
  if (!draftKey) return null;
  return runTx<CachedRunnerDraft>(STORE_DRAFTS, 'readonly', (store) => store.get(draftKey));
}

export async function saveRunnerDraft(draft: CachedRunnerDraft): Promise<void> {
  await runTx(STORE_DRAFTS, 'readwrite', (store) => store.put(draft));
}

export async function clearRunnerDraft(draftKey: string): Promise<void> {
  if (!draftKey) return;
  await runTx(STORE_DRAFTS, 'readwrite', (store) => store.delete(draftKey));
}

export async function getCachedExamFile(
  examId: string,
  fileId: string
): Promise<CachedExamFile | null> {
  if (!examId || !fileId) return null;
  return runTx<CachedExamFile>(STORE_FILES, 'readonly', (store) =>
    store.get(`${examId}:${fileId}`)
  );
}

export async function saveCachedExamFile(
  examId: string,
  fileId: string,
  mimeType: string,
  blob: Blob
): Promise<void> {
  if (!examId || !fileId) return;
  const record: CachedExamFile = {
    cacheKey: `${examId}:${fileId}`,
    examId,
    fileId,
    mimeType,
    blob,
    updatedAt: new Date().toISOString(),
  };
  await runTx(STORE_FILES, 'readwrite', (store) => store.put(record));
}

export async function removeCachedExamFile(examId: string, fileId: string): Promise<void> {
  if (!examId || !fileId) return;
  await runTx(STORE_FILES, 'readwrite', (store) => store.delete(`${examId}:${fileId}`));
}
