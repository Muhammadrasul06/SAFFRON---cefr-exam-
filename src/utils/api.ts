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

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export { pdfjsLib };

export interface UploadByteProgress {
  percent: number;
  loadedBytes: number;
  totalBytes: number;
}

export async function inspectPdfFile(
  file: File,
  onPageProgress?: (current: number, total: number) => void
): Promise<{ totalPages: number }> {
  const buffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: buffer });
  const pdf = await loadingTask.promise;
  const totalPages = pdf.numPages;

  // Verify page metadata incrementally so the admin sees page-by-page extraction progress
  for (let p = 1; p <= totalPages; p++) {
    await pdf.getPage(p);
    onPageProgress?.(p, totalPages);
  }

  await loadingTask.destroy();
  return { totalPages };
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
  onProgress?: (info: UploadByteProgress) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);

    xhr.upload.onprogress = (event) => {
      if (!onProgress) return;
      const total = event.lengthComputable ? event.total : totalFallbackBytes;
      const loaded = Math.min(total, event.loaded);
      const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
      onProgress({ percent, loadedBytes: loaded, totalBytes: total });
    };

    xhr.onload = () => {
      if (onProgress) {
        onProgress({
          percent: 100,
          loadedBytes: totalFallbackBytes,
          totalBytes: totalFallbackBytes,
        });
      }
      try {
        const parsed = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as T);
        } else {
          reject(new Error(parsed.error || `Upload failed (${xhr.status})`));
        }
      } catch {
        reject(new Error(`Upload failed (${xhr.status})`));
      }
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
  const res = await fetch('/api/exams');
  if (!res.ok) throw new Error('Failed to load examinations.');
  const data = await res.json();
  return data.exams;
}

export async function createExamination(name?: string): Promise<Examination> {
  const res = await fetch('/api/exams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to create examination.');
  return data.exam;
}

export async function fetchExamination(
  id: string
): Promise<{ exam: Examination; readiness: ReadinessReport }> {
  const res = await fetch(`/api/exams/${encodeURIComponent(id)}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load examination.');
  return data;
}

export async function updateExamination(
  id: string,
  patch: Partial<Examination>
): Promise<{ exam: Examination; readiness: ReadinessReport }> {
  const res = await fetch(`/api/exams/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save examination.');
  return data;
}

export async function deleteExamination(id: string): Promise<void> {
  const res = await fetch(`/api/exams/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error('Failed to delete examination.');
}

export async function uploadExamPdf(
  examId: string,
  file: File,
  totalPages: number,
  onProgress?: (info: UploadByteProgress) => void
): Promise<{ exam: Examination }> {
  const fd = new FormData();
  fd.append('totalPages', String(totalPages));
  fd.append('file', file);
  return xhrUpload<{ exam: Examination }>(
    `/api/exams/${encodeURIComponent(examId)}/pdf`,
    fd,
    file.size,
    onProgress
  );
}

export async function analyzePdfStructure(
  examId: string
): Promise<{ exam: Examination; readiness: ReadinessReport }> {
  const res = await fetch(`/api/exams/${encodeURIComponent(examId)}/analyze-structure`, {
    method: 'POST',
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'PDF structure recognition failed.');
  return data;
}

const CHUNK_THRESHOLD_BYTES = 4 * 1024 * 1024; // 4 MB
const CHUNK_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB

export async function uploadSingleAudioSmart(
  examId: string,
  file: File,
  durationSeconds: number,
  options: {
    mode: 'separate' | 'continuous';
    part?: ListeningPartNumber;
  },
  onProgress?: (info: UploadByteProgress) => void
): Promise<{
  exam: Examination;
  assigned: Array<{ file: AudioFileMetadata; part: ListeningPartNumber }>;
  unassigned: AudioFileMetadata[];
  skippedDuplicates: string[];
}> {
  // Small/medium files: fast direct XHR upload
  if (file.size <= CHUNK_THRESHOLD_BYTES) {
    if (options.mode === 'continuous') {
      const fd = new FormData();
      fd.append('duration', String(durationSeconds));
      fd.append('file', file);
      const res = await xhrUpload<{ exam: Examination; file: AudioFileMetadata }>(
        `/api/exams/${encodeURIComponent(examId)}/audio/continuous`,
        fd,
        file.size,
        onProgress
      );
      return { exam: res.exam, assigned: [], unassigned: [], skippedDuplicates: [] };
    }

    const fd = new FormData();
    if (options.part) fd.append('part', String(options.part));
    fd.append('durations', JSON.stringify([durationSeconds]));
    fd.append('files', file);
    return xhrUpload(
      `/api/exams/${encodeURIComponent(examId)}/audio`,
      fd,
      file.size,
      onProgress
    );
  }

  // Large files: resilient chunked upload with automatic per-chunk retry
  const uploadId = `chk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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
        fd.append('uploadId', uploadId);
        fd.append('chunkIndex', String(i));
        fd.append('chunk', slice, `${file.name}.part${i}`);

        await xhrUpload(
          `/api/exams/${encodeURIComponent(examId)}/audio/chunk`,
          fd,
          slice.size,
          (chunkInfo) => {
            if (!onProgress) return;
            const currentTotal = Math.min(file.size, uploadedBytes + chunkInfo.loadedBytes);
            onProgress({
              percent: Math.min(98, Math.round((currentTotal / file.size) * 100)),
              loadedBytes: currentTotal,
              totalBytes: file.size,
            });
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

  const completeRes = await fetch(
    `/api/exams/${encodeURIComponent(examId)}/audio/chunk/complete`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadId,
        originalName: file.name,
        totalChunks,
        durationSeconds,
        mode: options.mode,
        part: options.part,
      }),
    }
  );
  const completeData = await completeRes.json();
  if (!completeRes.ok) {
    throw new Error(completeData.error || 'Failed to assemble audio chunks.');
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
  const res = await fetch(
    `/api/exams/${encodeURIComponent(examId)}/audio/${part}`,
    { method: 'DELETE' }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to remove audio.');
  return data;
}

export async function extractAnswerKeyViaOcr(
  examId: string,
  file?: File,
  useExamPdf?: boolean,
  onUploadProgress?: (info: UploadByteProgress) => void
): Promise<{
  source: 'ocr_pdf' | 'ocr_image';
  listening: Record<number, AnswerEntry>;
  reading: Record<number, AnswerEntry>;
  duplicateFlags: Array<{ section: 'listening' | 'reading'; questionNumber: number; values: string[] }>;
  unmappedItems: UnmappedAnswerItem[];
  extractedCount: number;
}> {
  const fd = new FormData();
  if (file) {
    fd.append('file', file);
    return xhrUpload(
      `/api/exams/${encodeURIComponent(examId)}/extract-answer-key`,
      fd,
      file.size,
      onUploadProgress
    );
  }

  if (useExamPdf) {
    fd.append('useExamPdf', 'true');
  }
  const res = await fetch(
    `/api/exams/${encodeURIComponent(examId)}/extract-answer-key`,
    {
      method: 'POST',
      body: fd,
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Answer key extraction failed.');
  return data;
}

export async function fetchStudents(): Promise<Student[]> {
  const res = await fetch('/api/students');
  if (!res.ok) throw new Error('Failed to load students.');
  const data = await res.json();
  return data.students;
}

export async function createStudent(payload: {
  fullName: string;
  email: string;
  studentCode: string;
  group: string;
}): Promise<Student> {
  const res = await fetch('/api/students', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to add student.');
  return data.student;
}

export async function deleteStudent(id: string): Promise<void> {
  const res = await fetch(`/api/students/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error('Failed to delete student.');
}

export async function fetchSubmissions(examId?: string): Promise<Submission[]> {
  const url = examId
    ? `/api/submissions?examId=${encodeURIComponent(examId)}`
    : '/api/submissions';
  const res = await fetch(url);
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
  const res = await fetch('/api/submissions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Submission failed.');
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
  const res = await fetch('/api/student/enter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not enter examination.');
  return data.exam;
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
