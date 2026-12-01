import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type {
  AnswerEntry,
  AudioFileMetadata,
  Examination,
  ListeningPartNumber,
  ReadinessReport,
  Student,
  Submission,
  TimerOverrideAuditEntry,
  UnmappedAnswerItem,
} from '../types/exam';

import { fetchPublishedSessionByCodeFromFirestore } from '../lib/firestoreStore';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export { pdfjsLib };

let activeOwnerUid: string | null = null;

export function setApiOwnerUid(uid: string | null): void {
  activeOwnerUid = uid;
}

export function getApiOwnerUid(): string | null {
  return activeOwnerUid;
}

export function withOwnerHeaders(base?: HeadersInit): Headers {
  const headers = new Headers(base);
  if (activeOwnerUid) {
    headers.set('X-Saffron-Owner-Uid', activeOwnerUid);
  }
  return headers;
}

export interface UploadByteProgress {
  percent: number;
  loadedBytes: number;
  totalBytes: number;
}

export class HttpStatusError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

export function generateUploadId(prefix = 'upl'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseResponsePayload<T>(
  status: number,
  contentType: string | null,
  rawText: string,
  endpointLabel: string
): T {
  const trimmed = rawText.trim();
  const isHttpOk = status >= 200 && status < 300;
  const ct = (contentType || '').toLowerCase();

  if (!trimmed) {
    throw new HttpStatusError(
      isHttpOk
        ? `Server returned an empty HTTP ${status} response for ${endpointLabel}. Please retry.`
        : `Server returned an empty error response (HTTP ${status}) for ${endpointLabel}.`,
      status
    );
  }

  if (ct.includes('text/html') || /^<!doctype/i.test(trimmed) || /^<html/i.test(trimmed)) {
    throw new HttpStatusError(
      `Endpoint ${endpointLabel} returned an HTML page instead of JSON (HTTP ${status}). The API route may have timed out or missed the server.`,
      status
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new HttpStatusError(
      isHttpOk
        ? `Server returned malformed JSON (HTTP ${status}) for ${endpointLabel}.`
        : `Request failed (HTTP ${status}) for ${endpointLabel}: ${trimmed.slice(0, 140)}`,
      status
    );
  }

  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.error === 'string' && rec.error.trim().length > 0 && rec.ok !== true) {
      throw new HttpStatusError(rec.error, status);
    }
  }

  if (!isHttpOk) {
    throw new HttpStatusError(`Request failed (HTTP ${status}) for ${endpointLabel}.`, status);
  }

  return parsed as T;
}

async function fetchJsonSafe<T>(
  url: string,
  init: RequestInit,
  endpointLabel: string
): Promise<T> {
  const headers = withOwnerHeaders(init.headers);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  const res = await fetch(url, { ...init, headers });
  const rawText = await res.text();
  return parseResponsePayload<T>(
    res.status,
    res.headers.get('content-type'),
    rawText,
    endpointLabel
  );
}

export async function inspectPdfFile(
  file: File,
  onPageProgress?: (current: number, total: number) => void
): Promise<{ totalPages: number }> {
  const buffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: buffer });
  try {
    const pdf = await loadingTask.promise;
    const totalPages = Math.max(1, Number(pdf.numPages) || 1);
    onPageProgress?.(totalPages, totalPages);
    return { totalPages };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

export function inspectAudioFile(file: File): Promise<{ durationSeconds: number; playable: boolean }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    let settled = false;

    const finish = (durationSeconds: number, playable: boolean) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve({ durationSeconds, playable });
    };

    const timer = window.setTimeout(() => {
      finish(0, false);
    }, 6000);

    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      window.clearTimeout(timer);
      const duration = Number.isFinite(audio.duration) ? Math.round(audio.duration) : 0;
      finish(duration, duration > 0 || audio.readyState >= 1);
    };
    audio.onerror = () => {
      window.clearTimeout(timer);
      finish(0, false);
    };
    audio.src = url;
  });
}

function xhrUpload<T>(
  url: string,
  formData: FormData,
  totalFallbackBytes: number,
  options?: {
    onProgress?: (info: UploadByteProgress) => void;
    uploadId?: string;
    timeoutMs?: number;
    endpointLabel?: string;
  }
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.timeout = options?.timeoutMs ?? 120000;
    xhr.setRequestHeader('Accept', 'application/json');
    if (activeOwnerUid) {
      xhr.setRequestHeader('X-Saffron-Owner-Uid', activeOwnerUid);
    }
    if (options?.uploadId) {
      xhr.setRequestHeader('X-Upload-Id', options.uploadId);
    }

    xhr.upload.onprogress = (event) => {
      if (!options?.onProgress) return;
      const total = event.lengthComputable ? event.total : totalFallbackBytes;
      const loaded = Math.min(total, event.loaded);
      const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
      options.onProgress({ percent, loadedBytes: loaded, totalBytes: total });
    };

    xhr.onload = () => {
      if (options?.onProgress) {
        options.onProgress({
          percent: 100,
          loadedBytes: totalFallbackBytes,
          totalBytes: totalFallbackBytes,
        });
      }
      try {
        const parsed = parseResponsePayload<T>(
          xhr.status,
          xhr.getResponseHeader('content-type'),
          xhr.responseText || '',
          options?.endpointLabel || url
        );
        resolve(parsed);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(`Upload failed (${xhr.status})`));
      }
    };

    xhr.ontimeout = () => {
      reject(new Error('Upload request timed out before the server responded. Please retry.'));
    };

    xhr.onabort = () => {
      reject(new Error('Upload was cancelled.'));
    };

    xhr.onerror = () => {
      reject(new Error('Network error while uploading file. Please retry.'));
    };

    xhr.send(formData);
  });
}

export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  });

  await Promise.all(runners);
  return results;
}

export async function fetchExams(): Promise<
  Array<Examination & { readiness: ReadinessReport; submissionCount: number }>
> {
  const res = await fetch('/api/exams', { headers: withOwnerHeaders() });
  if (!res.ok) throw new Error('Failed to load examinations.');
  const data = await res.json();
  return data.exams;
}

export async function createExamination(name?: string): Promise<Examination> {
  const res = await fetch('/api/exams', {
    method: 'POST',
    headers: withOwnerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to create examination.');
  return data.exam;
}

export async function fetchExamination(
  id: string
): Promise<{ exam: Examination; readiness: ReadinessReport }> {
  const res = await fetch(`/api/exams/${encodeURIComponent(id)}`, {
    headers: withOwnerHeaders(),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load examination.');
  return data;
}

export class ApiSyncError extends Error {
  kind: 'offline' | 'conflict' | 'failed';
  serverExam?: Examination;
  status?: number;

  constructor(
    message: string,
    kind: 'offline' | 'conflict' | 'failed',
    serverExam?: Examination,
    status?: number
  ) {
    super(message);
    this.name = 'ApiSyncError';
    this.kind = kind;
    this.serverExam = serverExam;
    this.status = status;
  }
}

export async function updateExamination(
  id: string,
  patch: Partial<Examination> & { expectedRevision?: number }
): Promise<{ exam: Examination; readiness: ReadinessReport }> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ApiSyncError('Browser is offline. Changes preserved locally.', 'offline');
  }

  let res: Response;
  try {
    res = await fetch(`/api/exams/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: withOwnerHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(patch),
    });
  } catch {
    throw new ApiSyncError(
      'Unable to reach server. Changes are safely preserved locally.',
      'offline'
    );
  }

  let data: { error?: string; exam?: Examination; serverExam?: Examination; readiness?: ReadinessReport } = {};
  try {
    data = await res.json();
  } catch {
    // Non-JSON response
  }

  if (res.status === 409) {
    throw new ApiSyncError(
      data.error || 'Database has a newer revision.',
      'conflict',
      data.serverExam,
      409
    );
  }
  if (!res.ok || !data.exam || !data.readiness) {
    throw new ApiSyncError(
      data.error || `Failed to save examination (${res.status}).`,
      res.status === 502 || res.status === 503 || res.status === 504 ? 'offline' : 'failed',
      undefined,
      res.status
    );
  }
  return { exam: data.exam, readiness: data.readiness };
}

export async function syncExaminationToDb(
  id: string,
  payload: {
    exam: Examination;
    baseUpdatedAt?: string | null;
    expectedRevision?: number;
    force?: boolean;
    keepalive?: boolean;
  }
): Promise<{ exam: Examination; readiness: ReadinessReport; restored?: boolean }> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ApiSyncError('Browser is offline. Changes preserved locally.', 'offline');
  }

  let res: Response;
  try {
    res = await fetch(`/api/exams/${encodeURIComponent(id)}/sync`, {
      method: 'PUT',
      headers: withOwnerHeaders({ 'Content-Type': 'application/json' }),
      keepalive: Boolean(payload.keepalive),
      body: JSON.stringify({
        exam: payload.exam,
        baseUpdatedAt: payload.baseUpdatedAt ?? null,
        ...(payload.expectedRevision !== undefined
          ? { expectedRevision: payload.expectedRevision }
          : {}),
        force: Boolean(payload.force),
      }),
    });
  } catch {
    throw new ApiSyncError(
      'Unable to reach server. Changes are safely preserved locally.',
      'offline'
    );
  }

  let data: { error?: string; exam?: Examination; serverExam?: Examination; readiness?: ReadinessReport; restored?: boolean } = {};
  try {
    data = await res.json();
  } catch {
    // Non-JSON error body (e.g., 502/503 proxy failure)
  }

  if (res.status === 409) {
    throw new ApiSyncError(
      data.error || 'Database has a newer version.',
      'conflict',
      data.serverExam,
      409
    );
  }
  if (!res.ok || !data.exam || !data.readiness) {
    throw new ApiSyncError(
      data.error || `Server save failed (${res.status}).`,
      res.status === 502 || res.status === 503 || res.status === 504 ? 'offline' : 'failed',
      undefined,
      res.status
    );
  }

  return {
    exam: data.exam,
    readiness: data.readiness,
    restored: data.restored,
  };
}

export async function deleteExamination(id: string): Promise<void> {
  const res = await fetch(`/api/exams/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: withOwnerHeaders(),
  });
  if (!res.ok && res.status !== 404) {
    throw new Error('Failed to delete examination.');
  }
}

export async function uploadExamPdf(
  examId: string,
  file: File,
  totalPages: number,
  onProgress?: (info: UploadByteProgress) => void,
  uploadId?: string
): Promise<{ exam: Examination }> {
  const fd = new FormData();
  fd.append('totalPages', String(totalPages));
  fd.append('file', file);
  const data = await xhrUpload<{ exam?: Examination }>(
    `/api/exams/${encodeURIComponent(examId)}/pdf`,
    fd,
    file.size,
    {
      onProgress,
      uploadId: uploadId || generateUploadId('pdf'),
      endpointLabel: 'PDF upload',
    }
  );
  if (!data?.exam?.pdf) {
    throw new Error('Server did not return uploaded PDF metadata.');
  }
  return { exam: data.exam };
}

export async function analyzePdfStructure(
  examId: string
): Promise<{ exam: Examination; readiness: ReadinessReport }> {
  const data = await fetchJsonSafe<{ exam?: Examination; readiness?: ReadinessReport }>(
    `/api/exams/${encodeURIComponent(examId)}/analyze-structure`,
    { method: 'POST' },
    'PDF structure analysis'
  );
  if (!data?.exam || !data?.readiness) {
    throw new Error('PDF structure analysis returned an incomplete response.');
  }
  return { exam: data.exam, readiness: data.readiness };
}

const CHUNK_THRESHOLD_BYTES = 16 * 1024 * 1024; // 16 MB
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB

export async function uploadSingleAudioSmart(
  examId: string,
  file: File,
  durationSeconds: number,
  options: {
    mode: 'separate' | 'continuous';
    part?: ListeningPartNumber;
    uploadId?: string;
  },
  onProgress?: (info: UploadByteProgress) => void
): Promise<{
  exam: Examination;
  assigned: Array<{ file: AudioFileMetadata; part: ListeningPartNumber }>;
  unassigned: AudioFileMetadata[];
  skippedDuplicates: string[];
}> {
  const stableUploadId = options.uploadId || generateUploadId('aud');

  // Direct single-request XHR upload up to 16 MB for optimal throughput
  if (file.size <= CHUNK_THRESHOLD_BYTES) {
    if (options.mode === 'continuous') {
      const fd = new FormData();
      fd.append('duration', String(durationSeconds));
      fd.append('file', file);
      const res = await xhrUpload<{ exam?: Examination; file?: AudioFileMetadata }>(
        `/api/exams/${encodeURIComponent(examId)}/audio/continuous`,
        fd,
        file.size,
        {
          onProgress,
          uploadId: stableUploadId,
          endpointLabel: 'Continuous audio upload',
        }
      );
      if (!res?.exam) {
        throw new Error('Server did not return updated examination after continuous audio upload.');
      }
      return { exam: res.exam, assigned: [], unassigned: [], skippedDuplicates: [] };
    }

    const fd = new FormData();
    if (options.part) fd.append('part', String(options.part));
    fd.append('durations', JSON.stringify([durationSeconds]));
    fd.append('files', file);
    const res = await xhrUpload<{
      exam?: Examination;
      assigned?: Array<{ file: AudioFileMetadata; part: ListeningPartNumber }>;
      unassigned?: AudioFileMetadata[];
      skippedDuplicates?: string[];
    }>(`/api/exams/${encodeURIComponent(examId)}/audio`, fd, file.size, {
      onProgress,
      uploadId: stableUploadId,
      endpointLabel: options.part ? `Part ${options.part} audio upload` : 'Audio upload',
    });
    if (!res?.exam) {
      throw new Error('Server did not return updated examination after audio upload.');
    }
    return {
      exam: res.exam,
      assigned: Array.isArray(res.assigned) ? res.assigned : [],
      unassigned: Array.isArray(res.unassigned) ? res.unassigned : [],
      skippedDuplicates: Array.isArray(res.skippedDuplicates) ? res.skippedDuplicates : [],
    };
  }

  // Large files (>16 MB): resilient chunked upload with automatic per-chunk retry & idempotency
  const safeChunkUploadId = `chk_${stableUploadId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE_BYTES);
  let uploadedBytes = 0;

  for (let i = 0; i < totalChunks; i++) {
    const start = i * CHUNK_SIZE_BYTES;
    const end = Math.min(file.size, start + CHUNK_SIZE_BYTES);
    const slice = file.slice(start, end);

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = new FormData();
        fd.append('uploadId', safeChunkUploadId);
        fd.append('chunkIndex', String(i));
        fd.append('chunk', slice, `${file.name}.part${i}`);

        await xhrUpload(
          `/api/exams/${encodeURIComponent(examId)}/audio/chunk`,
          fd,
          slice.size,
          {
            endpointLabel: `Audio chunk ${i + 1}/${totalChunks}`,
            onProgress: (chunkInfo) => {
              if (!onProgress) return;
              const currentTotal = Math.min(file.size, uploadedBytes + chunkInfo.loadedBytes);
              onProgress({
                percent: Math.min(98, Math.round((currentTotal / file.size) * 100)),
                loadedBytes: currentTotal,
                totalBytes: file.size,
              });
            },
          }
        );
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) {
      throw lastErr instanceof Error ? lastErr : new Error('Chunk upload failed.');
    }
    uploadedBytes += slice.size;
  }

  const completeData = await fetchJsonSafe<{
    exam?: Examination;
    file?: AudioFileMetadata;
    assignedPart?: ListeningPartNumber | null;
  }>(
    `/api/exams/${encodeURIComponent(examId)}/audio/chunk/complete`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Upload-Id': stableUploadId,
      },
      body: JSON.stringify({
        uploadId: safeChunkUploadId,
        originalName: file.name,
        totalChunks,
        durationSeconds,
        mode: options.mode,
        part: options.part,
      }),
    },
    'Audio chunk assembly'
  );

  if (!completeData?.exam || !completeData?.file) {
    throw new Error('Server did not confirm assembled audio file.');
  }

  onProgress?.({ percent: 100, loadedBytes: file.size, totalBytes: file.size });

  if (options.mode === 'continuous') {
    return { exam: completeData.exam, assigned: [], unassigned: [], skippedDuplicates: [] };
  }

  if (completeData.assignedPart) {
    return {
      exam: completeData.exam,
      assigned: [{ file: completeData.file, part: completeData.assignedPart }],
      unassigned: [],
      skippedDuplicates: [],
    };
  }
  return {
    exam: completeData.exam,
    assigned: [],
    unassigned: [completeData.file],
    skippedDuplicates: [],
  };
}

export async function deleteExamAudio(
  examId: string,
  part: ListeningPartNumber | 'continuous'
): Promise<{ exam: Examination }> {
  const data = await fetchJsonSafe<{ exam?: Examination }>(
    `/api/exams/${encodeURIComponent(examId)}/audio/${part}`,
    { method: 'DELETE' },
    'Remove audio'
  );
  if (!data?.exam) {
    throw new Error('Server did not confirm audio removal.');
  }
  return { exam: data.exam };
}

export interface UploadedAnswerKeyFile {
  fileId: string;
  filename: string;
  originalName: string;
  size: number;
  mimeType: string;
  url: string;
  uploadedAt: string;
}

export async function uploadAnswerKeyFile(
  examId: string,
  file: File,
  onProgress?: (info: UploadByteProgress) => void,
  uploadId?: string
): Promise<UploadedAnswerKeyFile> {
  const fd = new FormData();
  fd.append('file', file);
  const data = await xhrUpload<{ ok?: boolean; file?: UploadedAnswerKeyFile }>(
    `/api/exams/${encodeURIComponent(examId)}/answer-key/upload`,
    fd,
    file.size,
    {
      onProgress,
      uploadId: uploadId || generateUploadId('ak'),
      endpointLabel: 'Answer key upload',
    }
  );
  if (!data?.ok || !data?.file?.filename) {
    throw new Error('Answer key file transfer did not return a valid file confirmation.');
  }
  return data.file;
}

export interface AnswerKeyOcrResult {
  source: 'ocr_pdf' | 'ocr_image';
  listening: Record<number, AnswerEntry>;
  reading: Record<number, AnswerEntry>;
  duplicateFlags: Array<{ section: 'listening' | 'reading'; questionNumber: number; values: string[] }>;
  unmappedItems: UnmappedAnswerItem[];
  extractedCount: number;
}

export async function extractAnswerKeyViaOcr(
  examId: string,
  options: {
    file?: File;
    uploadedFilename?: string;
    useExamPdf?: boolean;
    onUploadProgress?: (info: UploadByteProgress) => void;
  }
): Promise<AnswerKeyOcrResult> {
  const url = `/api/exams/${encodeURIComponent(examId)}/extract-answer-key`;
  let data: Partial<AnswerKeyOcrResult>;

  if (options.file) {
    const fd = new FormData();
    fd.append('file', options.file);
    data = await xhrUpload<Partial<AnswerKeyOcrResult>>(url, fd, options.file.size, {
      onProgress: options.onUploadProgress,
      timeoutMs: 180000,
      endpointLabel: 'Answer key OCR',
    });
  } else {
    data = await fetchJsonSafe<Partial<AnswerKeyOcrResult>>(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(options.uploadedFilename ? { uploadedFilename: options.uploadedFilename } : {}),
          ...(options.useExamPdf ? { useExamPdf: true } : {}),
        }),
      },
      'Answer key OCR'
    );
  }

  if (!data || typeof data.listening !== 'object' || typeof data.reading !== 'object') {
    throw new Error('Answer key OCR returned an incomplete payload. Please retry extraction.');
  }

  return {
    source: data.source === 'ocr_image' ? 'ocr_image' : 'ocr_pdf',
    listening: data.listening ?? {},
    reading: data.reading ?? {},
    duplicateFlags: Array.isArray(data.duplicateFlags) ? data.duplicateFlags : [],
    unmappedItems: Array.isArray(data.unmappedItems) ? data.unmappedItems : [],
    extractedCount: Number(data.extractedCount) || 0,
  };
}

export async function fetchStudents(): Promise<Student[]> {
  const res = await fetch('/api/students', { headers: withOwnerHeaders() });
  if (!res.ok) throw new Error('Failed to load students.');
  const data = await res.json();
  return data.students;
}

export async function syncStudentsToServer(students: Student[]): Promise<void> {
  if (!activeOwnerUid) return;
  const res = await fetch('/api/students/sync', {
    method: 'PUT',
    headers: withOwnerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ students }),
  });
  if (!res.ok) throw new Error('Failed to sync student roster.');
}

export async function createStudent(payload: {
  fullName: string;
  email: string;
  studentCode: string;
  group: string;
}): Promise<Student> {
  const res = await fetch('/api/students', {
    method: 'POST',
    headers: withOwnerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to add student.');
  return data.student;
}

export async function deleteStudent(id: string): Promise<void> {
  const res = await fetch(`/api/students/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: withOwnerHeaders(),
  });
  if (!res.ok && res.status !== 404) throw new Error('Failed to delete student.');
}

export async function fetchSubmissions(examId?: string): Promise<Submission[]> {
  const url = examId
    ? `/api/submissions?examId=${encodeURIComponent(examId)}`
    : '/api/submissions';
  const res = await fetch(url, { headers: withOwnerHeaders() });
  if (!res.ok) throw new Error('Failed to load submissions.');
  const data = await res.json();
  return data.submissions;
}

export async function submitExaminationAnswers(payload: {
  examId: string;
  studentName: string;
  studentCode: string;
  startedAt: string;
  durationUsedSeconds: number;
  listeningAnswers: Record<number, string>;
  readingAnswers: Record<number, string>;
  isPreview?: boolean;
}): Promise<Submission> {
  let res: Response;
  try {
    res = await fetch('/api/submissions', {
      method: 'POST',
      headers: withOwnerHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
  } catch {
    throw new ApiSyncError('Network error while submitting examination.', 'offline');
  }

  let data: { error?: string; submission?: Submission } = {};
  try {
    data = await res.json();
  } catch {
    // Non-JSON response
  }

  if (!res.ok || !data.submission) {
    throw new ApiSyncError(
      data.error || `Submission failed (${res.status}).`,
      res.status >= 502 ? 'offline' : 'failed',
      undefined,
      res.status
    );
  }
  return data.submission;
}

export async function fetchActiveStudentExams(): Promise<
  Array<{
    id: string;
    name: string;
    session: {
      isOpen: boolean;
      durationMinutes: number;
      accessMode: 'open' | 'restricted';
      accessCodeHint: string;
    };
  }>
> {
  const res = await fetch('/api/student/exams');
  if (!res.ok) throw new Error('Failed to load active sessions.');
  const data = await res.json();
  return data.exams;
}

export async function enterStudentExam(payload: {
  accessCode: string;
  studentName: string;
  studentCode: string;
}): Promise<Examination> {
  let res: Response | null = null;
  let data: { error?: string; exam?: Examination } = {};
  try {
    res = await fetch('/api/student/enter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    data = await res.json();
  } catch {
    res = null;
  }

  if (res && res.ok && data.exam) {
    return data.exam;
  }

  if (!res || res.status === 404 || res.status >= 500) {
    const cloudExam = await fetchPublishedSessionByCodeFromFirestore(
      payload.accessCode,
      payload.studentCode
    );
    if (cloudExam) {
      return cloudExam;
    }
  }

  throw new Error(data.error || 'Could not enter examination.');
}

export async function fetchStudentSessionStatus(examId: string): Promise<{
  isOpen: boolean;
  durationMinutes: number;
  timerDisabled: boolean;
  timerUpdatedAt: string | null;
}> {
  const res = await fetch(`/api/student/exams/${encodeURIComponent(examId)}/session-status`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to check session status.');
  return data;
}

export async function verifyAdminTimerOverride(payload: {
  password: string;
  adminName?: string;
  examId?: string;
}): Promise<{ token: string; adminName: string; expiresInSeconds: number }> {
  const res = await fetch('/api/admin/timer-override/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Verification failed.');
  return data;
}

export async function applySessionTimerOverride(
  examId: string,
  token: string,
  payload: { action: 'disable' | 'enable'; reason?: string }
): Promise<{ exam: Examination; auditEntry: TimerOverrideAuditEntry }> {
  const res = await fetch(`/api/exams/${encodeURIComponent(examId)}/timer-override`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Timer override failed.');
  return data;
}

export async function fetchTimerAuditLogs(): Promise<{
  logs: TimerOverrideAuditEntry[];
  hasEnvOverride: boolean;
}> {
  const res = await fetch('/api/admin/timer-audit');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load timer audit log.');
  return data;
}

export async function updateTimerOverridePassword(payload: {
  currentPassword: string;
  newPassword: string;
  adminName?: string;
}): Promise<{ ok: boolean; updatedAt: string }> {
  const res = await fetch('/api/admin/timer-override/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to update override password.');
  return data;
}
