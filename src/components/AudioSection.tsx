import React, { useMemo, useRef, useState } from 'react';
import {
  Upload,
  Music,
  Trash2,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  ListMusic,
  RotateCw,
} from 'lucide-react';
import type {
  AudioFileMetadata,
  Examination,
  ListeningPartNumber,
} from '../types/exam';
import {
  LISTENING_PART_NUMBERS,
  detectListeningPartFromFilename,
  formatDuration,
  formatFileSize,
} from '../utils/examUtils';
import {
  deleteExamAudio,
  inspectAudioFile,
  runWithConcurrency,
  uploadSingleAudioSmart,
  type UploadByteProgress,
} from '../utils/api';
import { AudioPreviewPlayer } from './AudioPreviewPlayer';

interface AudioSectionProps {
  exam: Examination;
  onExamUpdated: (exam: Examination) => void;
  onUpdateAudioConfig: (patch: Partial<Examination['audio']>) => Promise<void>;
}

interface BulkUploadTask {
  id: string;
  file: File;
  targetPart: ListeningPartNumber | null;
  status: 'queued' | 'uploading' | 'done' | 'error';
  progress: UploadByteProgress;
  error?: string;
}

export const AudioSection: React.FC<AudioSectionProps> = ({
  exam,
  onExamUpdated,
  onUpdateAudioConfig,
}) => {
  const bulkInputRef = useRef<HTMLInputElement | null>(null);
  const continuousInputRef = useRef<HTMLInputElement | null>(null);

  const [bulkDragging, setBulkDragging] = useState(false);
  const [bulkTasks, setBulkTasks] = useState<BulkUploadTask[]>([]);
  const [partProgress, setPartProgress] = useState<
    Partial<Record<ListeningPartNumber, UploadByteProgress>>
  >({});
  const [partErrors, setPartErrors] = useState<
    Partial<Record<ListeningPartNumber, { message: string; file: File }>>
  >({});
  const [continuousProgress, setContinuousProgress] = useState<UploadByteProgress | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [unassignedFiles, setUnassignedFiles] = useState<AudioFileMetadata[]>([]);
  const [pendingAssignments, setPendingAssignments] = useState<
    Record<string, ListeningPartNumber>
  >({});

  const [continuousCurrentTime, setContinuousCurrentTime] = useState<number>(0);

  const uploadTask = async (task: BulkUploadTask) => {
    setBulkTasks((prev) =>
      prev.map((t) => (t.id === task.id ? { ...t, status: 'uploading', error: undefined } : t))
    );

    try {
      const inspected = await inspectAudioFile(task.file);
      const res = await uploadSingleAudioSmart(
        exam.id,
        task.file,
        inspected.durationSeconds,
        { mode: 'separate', part: task.targetPart ?? undefined },
        (info) => {
          setBulkTasks((prev) =>
            prev.map((t) => (t.id === task.id ? { ...t, progress: info } : t))
          );
          if (task.targetPart) {
            setPartProgress((prev) => ({ ...prev, [task.targetPart!]: info }));
          }
        }
      );

      onExamUpdated(res.exam);
      setBulkTasks((prev) =>
        prev.map((t) =>
          t.id === task.id
            ? {
                ...t,
                status: 'done',
                progress: {
                  percent: 100,
                  loadedBytes: task.file.size,
                  totalBytes: task.file.size,
                },
              }
            : t
        )
      );

      if (task.targetPart) {
        setPartProgress((prev) => {
          const next = { ...prev };
          delete next[task.targetPart!];
          return next;
        });
      }

      if (res.unassigned.length > 0) {
        setUnassignedFiles((prev) => [...prev, ...res.unassigned]);
        setPendingAssignments((prev) => {
          const next = { ...prev };
          const used = new Set(Object.keys(res.exam.audio.parts).map(Number));
          Object.values(next).forEach((p) => used.add(p));
          for (const f of res.unassigned) {
            const openPart = LISTENING_PART_NUMBERS.find((p) => !used.has(p)) ?? 1;
            next[f.fileId] = openPart;
            used.add(openPart);
          }
          return next;
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed.';
      setBulkTasks((prev) =>
        prev.map((t) => (t.id === task.id ? { ...t, status: 'error', error: msg } : t))
      );
      if (task.targetPart) {
        setPartProgress((prev) => {
          const next = { ...prev };
          delete next[task.targetPart!];
          return next;
        });
      }
    }
  };

  const handleBulkFiles = async (fileList: FileList | File[]) => {
    const rawFiles = Array.from(fileList);
    if (rawFiles.length === 0) return;

    setError(null);
    setNotice(null);

    const existingFiles = Object.values(exam.audio.parts).filter(Boolean) as AudioFileMetadata[];
    const skippedDuplicates: string[] = [];
    const seenInBatch = new Set<string>();
    const tasks: BulkUploadTask[] = [];
    const reservedParts = new Set<number>();

    for (const file of rawFiles) {
      const sig = `${file.name}:${file.size}`;
      const alreadyUploaded = existingFiles.some(
        (ex) => ex.originalName === file.name && ex.size === file.size
      );
      if (alreadyUploaded || seenInBatch.has(sig)) {
        skippedDuplicates.push(file.name);
        continue;
      }
      seenInBatch.add(sig);

      let detected = detectListeningPartFromFilename(file.name);
      if (detected && (reservedParts.has(detected) || exam.audio.parts[detected])) {
        // Avoid silent overwrite inside same batch; let user assign if conflict
        detected = null;
      }
      if (detected) reservedParts.add(detected);

      tasks.push({
        id: `tsk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        file,
        targetPart: detected,
        status: 'queued',
        progress: { percent: 0, loadedBytes: 0, totalBytes: file.size },
      });
    }

    if (skippedDuplicates.length > 0) {
      setNotice(
        `Skipped ${skippedDuplicates.length} duplicate audio file${skippedDuplicates.length > 1 ? 's' : ''}: ${skippedDuplicates.join(', ')}.`
      );
    }

    if (tasks.length === 0) return;
    setBulkTasks(tasks);

    // Parallel concurrency = 3 simultaneous uploads for much faster bulk audio throughput
    await runWithConcurrency(tasks, 3, async (task) => {
      await uploadTask(task);
    });
  };

  const handleSinglePartFile = async (part: ListeningPartNumber, file: File) => {
    setError(null);
    setNotice(null);
    setPartErrors((prev) => {
      const next = { ...prev };
      delete next[part];
      return next;
    });
    setPartProgress((prev) => ({
      ...prev,
      [part]: { percent: 2, loadedBytes: 0, totalBytes: file.size },
    }));

    try {
      const inspected = await inspectAudioFile(file);
      const res = await uploadSingleAudioSmart(
        exam.id,
        file,
        inspected.durationSeconds,
        { mode: 'separate', part },
        (info) => setPartProgress((prev) => ({ ...prev, [part]: info }))
      );
      onExamUpdated(res.exam);
    } catch (err) {
      const message = err instanceof Error ? err.message : `Failed to upload Part ${part} audio.`;
      setPartErrors((prev) => ({ ...prev, [part]: { message, file } }));
    } finally {
      setPartProgress((prev) => {
        const next = { ...prev };
        delete next[part];
        return next;
      });
    }
  };

  const handleApplyUnassigned = async () => {
    const nextParts = { ...exam.audio.parts };
    for (const file of unassignedFiles) {
      const targetPart = pendingAssignments[file.fileId];
      if (targetPart) {
        nextParts[targetPart] = file;
      }
    }
    await onUpdateAudioConfig({ mode: 'separate', parts: nextParts });
    setUnassignedFiles([]);
    setPendingAssignments({});
    setNotice('Manual audio assignments saved.');
  };

  const handleContinuousFile = async (file: File) => {
    setError(null);
    setNotice(null);
    setContinuousProgress({ percent: 2, loadedBytes: 0, totalBytes: file.size });

    try {
      const inspected = await inspectAudioFile(file);
      const res = await uploadSingleAudioSmart(
        exam.id,
        file,
        inspected.durationSeconds,
        { mode: 'continuous' },
        (info) => setContinuousProgress(info)
      );
      onExamUpdated(res.exam);
      setNotice('Continuous listening audio uploaded and ready to play.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload continuous audio.');
    } finally {
      setContinuousProgress(null);
    }
  };

  const handleRemovePart = async (part: ListeningPartNumber | 'continuous') => {
    setError(null);
    try {
      const res = await deleteExamAudio(exam.id, part);
      onExamUpdated(res.exam);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove audio.');
    }
  };

  const bulkSummary = useMemo(() => {
    if (bulkTasks.length === 0) return null;
    const totalBytes = bulkTasks.reduce((sum, t) => sum + t.file.size, 0);
    const loadedBytes = bulkTasks.reduce(
      (sum, t) => sum + (t.status === 'done' ? t.file.size : t.progress.loadedBytes),
      0
    );
    const doneCount = bulkTasks.filter((t) => t.status === 'done').length;
    const errCount = bulkTasks.filter((t) => t.status === 'error').length;
    const percent = totalBytes > 0 ? Math.round((loadedBytes / totalBytes) * 100) : 0;
    const active = doneCount + errCount < bulkTasks.length;
    return { totalBytes, loadedBytes, doneCount, errCount, percent, active };
  }, [bulkTasks]);

  const duplicateNames = new Set<string>();
  const seenFiles = new Map<string, number>();
  for (const p of LISTENING_PART_NUMBERS) {
    const f = exam.audio.parts[p];
    if (f) {
      const key = `${f.originalName}:${f.size}`;
      const count = (seenFiles.get(key) ?? 0) + 1;
      seenFiles.set(key, count);
      if (count > 1) duplicateNames.add(f.originalName);
    }
  }

  const uploadedPartCount = LISTENING_PART_NUMBERS.filter((p) => Boolean(exam.audio.parts[p])).length;

  return (
    <section className="bg-white border border-neutral-200 rounded-xl p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-neutral-900">
            2. LISTENING AUDIO FILES
          </h2>
          <p className="text-xs text-neutral-500 mt-0.5">
            Parallel lossless uploads (MP3, WAV, M4A) with automatic filename recognition and chunked recovery for large files.
          </p>
        </div>

        <div className="inline-flex items-center p-1 bg-neutral-100 rounded-lg text-xs">
          <button
            type="button"
            onClick={() => onUpdateAudioConfig({ mode: 'separate' })}
            className={`px-3 py-1.5 rounded-md font-medium transition-colors whitespace-nowrap ${
              exam.audio.mode === 'separate'
                ? 'bg-white text-neutral-900 shadow-sm'
                : 'text-neutral-600 hover:text-neutral-900'
            }`}
          >
            Separate Files (6 Parts)
          </button>
          <button
            type="button"
            onClick={() => onUpdateAudioConfig({ mode: 'continuous' })}
            className={`px-3 py-1.5 rounded-md font-medium transition-colors whitespace-nowrap ${
              exam.audio.mode === 'continuous'
                ? 'bg-white text-neutral-900 shadow-sm'
                : 'text-neutral-600 hover:text-neutral-900'
            }`}
          >
            One Complete Audio File
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-2 p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {duplicateNames.size > 0 && exam.audio.mode === 'separate' && (
        <div className="flex items-center gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
          <span>
            Duplicate assignment warning: {Array.from(duplicateNames).join(', ')} assigned to multiple parts.
          </span>
        </div>
      )}

      {exam.audio.mode === 'separate' ? (
        <div className="space-y-5">
          <input
            ref={bulkInputRef}
            type="file"
            multiple
            accept=".mp3,.wav,.m4a,audio/*"
            className="hidden"
            onChange={(e) => {
              if (e.target.files) handleBulkFiles(e.target.files);
              e.target.value = '';
            }}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setBulkDragging(true);
            }}
            onDragLeave={() => setBulkDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setBulkDragging(false);
              if (e.dataTransfer.files) handleBulkFiles(e.dataTransfer.files);
            }}
            onClick={() => bulkInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                bulkInputRef.current?.click();
              }
            }}
            className={`border-2 border-dashed rounded-xl px-6 py-6 flex flex-col sm:flex-row items-center justify-between gap-4 cursor-pointer transition-colors ${
              bulkDragging
                ? 'border-amber-600 bg-amber-50/70'
                : 'border-neutral-300 bg-neutral-50/50 hover:border-amber-500'
            }`}
          >
            <div className="flex items-center gap-3.5">
              <div className="w-10 h-10 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                <ListMusic className="w-5 h-5" />
              </div>
              <div>
                <div className="text-sm font-semibold text-neutral-900">
                  Bulk Upload All 6 Listening Tracks Simultaneously
                </div>
                <div className="text-xs text-neutral-500 mt-0.5">
                  Uploads run concurrently in parallel. Filenames like <span className="font-mono">listening_part_1.mp3</span> auto-assign immediately.
                </div>
              </div>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <span className="text-xs font-mono tabular-nums text-neutral-600">
                {uploadedPartCount} / 6 ready
              </span>
              <span className="px-3.5 py-2 bg-neutral-900 text-white text-xs font-medium rounded-lg whitespace-nowrap">
                Select Audio Files
              </span>
            </div>
          </div>

          {/* Overall + Per-File Parallel Bulk Upload Progress */}
          {bulkSummary && (
            <div className="p-4 border border-neutral-200 bg-neutral-50/70 rounded-xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-neutral-900">
                  {bulkSummary.active
                    ? `Parallel Upload: ${bulkSummary.doneCount} of ${bulkTasks.length} tracks complete`
                    : bulkSummary.errCount > 0
                    ? `Finished with ${bulkSummary.errCount} failed track(s)`
                    : `All ${bulkTasks.length} tracks uploaded and ready`}
                </span>
                <div className="flex items-center gap-3">
                  <span className="font-mono tabular-nums text-neutral-600">
                    {formatFileSize(bulkSummary.loadedBytes)} / {formatFileSize(bulkSummary.totalBytes)} ({bulkSummary.percent}%)
                  </span>
                  {!bulkSummary.active && (
                    <button
                      type="button"
                      onClick={() => setBulkTasks([])}
                      className="text-[11px] text-neutral-500 hover:text-neutral-900"
                    >
                      Dismiss
                    </button>
                  )}
                </div>
              </div>

              <div className="w-full h-1.5 bg-neutral-200 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-150 ${
                    bulkSummary.errCount > 0
                      ? 'bg-red-500'
                      : !bulkSummary.active
                      ? 'bg-emerald-600'
                      : 'bg-amber-600'
                  }`}
                  style={{ width: `${bulkSummary.percent}%` }}
                />
              </div>

              <div className="divide-y divide-neutral-200/70 border border-neutral-200 bg-white rounded-lg">
                {bulkTasks.map((t) => (
                  <div
                    key={t.id}
                    className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-neutral-900 truncate">
                          {t.file.name}
                        </span>
                        <span className="text-[11px] text-neutral-500 shrink-0">
                          {t.targetPart ? `Part ${t.targetPart}` : 'Manual assign'}
                        </span>
                      </div>
                      <div className="w-full h-1 bg-neutral-100 rounded-full overflow-hidden mt-1.5">
                        <div
                          className={`h-full transition-all duration-150 ${
                            t.status === 'error'
                              ? 'bg-red-500'
                              : t.status === 'done'
                              ? 'bg-emerald-600'
                              : 'bg-amber-600'
                          }`}
                          style={{ width: `${t.progress.percent}%` }}
                        />
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 font-mono tabular-nums text-[11px]">
                      {t.status === 'error' ? (
                        <button
                          type="button"
                          onClick={() => uploadTask(t)}
                          className="inline-flex items-center gap-1 px-2 py-1 bg-red-50 border border-red-200 text-red-700 rounded hover:bg-red-100 font-sans font-medium"
                        >
                          <RotateCw className="w-3 h-3" /> Retry
                        </button>
                      ) : t.status === 'done' ? (
                        <span className="text-emerald-700 font-sans font-medium">
                          Ready
                        </span>
                      ) : (
                        <span className="text-neutral-600">
                          {t.progress.percent}% · {formatFileSize(t.progress.loadedBytes)}/{formatFileSize(t.progress.totalBytes)}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Unrecognized Filename Assignment Interface */}
          {unassignedFiles.length > 0 && (
            <div className="border border-amber-300 bg-amber-50/40 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-xs font-semibold text-neutral-900">
                    Assign Unrecognized Audio Files
                  </h3>
                  <p className="text-xs text-neutral-600">
                    SAFFRON could not detect the Listening part number from these filenames. Choose the target part below.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleApplyUnassigned}
                  className="px-3.5 py-1.5 bg-amber-600 text-white text-xs font-semibold rounded-lg hover:bg-amber-700 whitespace-nowrap"
                >
                  Apply Assignments
                </button>
              </div>
              <div className="border border-neutral-200 bg-white rounded-lg divide-y divide-neutral-100">
                {unassignedFiles.map((file) => (
                  <div key={file.fileId} className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-xs">
                    <div className="min-w-0">
                      <span className="font-mono font-medium text-neutral-900 truncate block">
                        {file.originalName}
                      </span>
                      <span className="text-neutral-500 tabular-nums">
                        {formatDuration(file.durationSeconds)} · {formatFileSize(file.size)}
                      </span>
                    </div>
                    <select
                      value={pendingAssignments[file.fileId] ?? 1}
                      onChange={(e) =>
                        setPendingAssignments((prev) => ({
                          ...prev,
                          [file.fileId]: Number(e.target.value) as ListeningPartNumber,
                        }))
                      }
                      aria-label={`Assign ${file.originalName} to listening part`}
                      className="px-2.5 py-1.5 border border-neutral-200 rounded-md bg-white text-neutral-800 font-medium"
                    >
                      {LISTENING_PART_NUMBERS.map((p) => (
                        <option key={p} value={p}>
                          Part {p}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Six Dedicated Listening Part Upload Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {LISTENING_PART_NUMBERS.map((partNum) => {
              const file = exam.audio.parts[partNum];
              const partConfig = exam.structure.listeningParts.find((p) => p.partNumber === partNum);
              const prog = partProgress[partNum];
              const pErr = partErrors[partNum];

              return (
                <PartAudioCard
                  key={partNum}
                  partNum={partNum}
                  questionRange={
                    partConfig
                      ? `Q${partConfig.startQuestion}–${partConfig.endQuestion}`
                      : ''
                  }
                  file={file}
                  uploadProgress={prog}
                  uploadError={pErr}
                  onUpload={(f) => handleSinglePartFile(partNum, f)}
                  onRemove={() => handleRemovePart(partNum)}
                  onUpdateDuration={(dur, playable) => {
                    if (!file || (file.durationSeconds === dur && file.playable === playable)) return;
                    onUpdateAudioConfig({
                      parts: {
                        ...exam.audio.parts,
                        [partNum]: { ...file, durationSeconds: dur, playable },
                      },
                    });
                  }}
                />
              );
            })}
          </div>
        </div>
      ) : (
        /* Option B: One Complete Audio File + Segment Timestamps */
        <div className="space-y-4">
          <input
            ref={continuousInputRef}
            type="file"
            accept=".mp3,.wav,.m4a,audio/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleContinuousFile(f);
              e.target.value = '';
            }}
          />

          {!exam.audio.continuousFile ? (
            <div
              onClick={() => continuousInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  continuousInputRef.current?.click();
                }
              }}
              className="border-2 border-dashed border-neutral-300 hover:border-amber-500 rounded-xl p-8 text-center cursor-pointer transition-colors"
            >
              <Music className="w-7 h-7 text-amber-600 mx-auto mb-2" />
              <div className="text-sm font-semibold text-neutral-900">
                Upload Complete Continuous Listening Recording
              </div>
              <p className="text-xs text-neutral-500 mt-1">
                MP3, WAV, or M4A (chunked upload supported for large recordings). Configure timestamps for Parts 1–6 below.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="p-4 border border-neutral-200 rounded-xl space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-semibold text-neutral-900">
                      {exam.audio.continuousFile.originalName}
                    </span>
                    <span className="text-neutral-500 tabular-nums">
                      {formatDuration(exam.audio.continuousFile.durationSeconds)} · {formatFileSize(exam.audio.continuousFile.size)}
                    </span>
                    <span className="text-emerald-700 font-medium">· Ready to play</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => continuousInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-neutral-200 rounded-md hover:bg-neutral-50 text-neutral-700"
                    >
                      <RefreshCw className="w-3 h-3" /> Replace
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemovePart('continuous')}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-neutral-200 rounded-md hover:bg-red-50 text-red-600"
                    >
                      <Trash2 className="w-3 h-3" /> Remove
                    </button>
                  </div>
                </div>

                <AudioPreviewPlayer
                  src={exam.audio.continuousFile.url}
                  onTimeCapture={(sec) => setContinuousCurrentTime(sec)}
                />
              </div>

              <div className="border border-neutral-200 rounded-xl overflow-hidden">
                <table className="w-full text-xs text-left">
                  <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600">
                    <tr>
                      <th className="py-2.5 px-3.5 font-medium">Listening Part</th>
                      <th className="py-2.5 px-3.5 font-medium">Start (seconds)</th>
                      <th className="py-2.5 px-3.5 font-medium">End (seconds)</th>
                      <th className="py-2.5 px-3.5 font-medium text-right">Segment</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100">
                    {LISTENING_PART_NUMBERS.map((p) => {
                      const seg = exam.audio.segments[p];
                      return (
                        <tr key={p}>
                          <td className="py-2 px-3.5 font-medium text-neutral-900">Part {p}</td>
                          <td className="py-2 px-3.5">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                min={0}
                                value={seg.startSeconds}
                                onChange={(e) =>
                                  onUpdateAudioConfig({
                                    segments: {
                                      ...exam.audio.segments,
                                      [p]: { ...seg, startSeconds: Math.max(0, Number(e.target.value)) },
                                    },
                                  })
                                }
                                className="w-20 px-2 py-1 border border-neutral-200 rounded font-mono tabular-nums"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  onUpdateAudioConfig({
                                    segments: {
                                      ...exam.audio.segments,
                                      [p]: { ...seg, startSeconds: continuousCurrentTime },
                                    },
                                  })
                                }
                                className="text-[11px] text-amber-700 hover:underline whitespace-nowrap"
                              >
                                Set {formatDuration(continuousCurrentTime)}
                              </button>
                            </div>
                          </td>
                          <td className="py-2 px-3.5">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                min={1}
                                value={seg.endSeconds}
                                onChange={(e) =>
                                  onUpdateAudioConfig({
                                    segments: {
                                      ...exam.audio.segments,
                                      [p]: { ...seg, endSeconds: Math.max(1, Number(e.target.value)) },
                                    },
                                  })
                                }
                                className="w-20 px-2 py-1 border border-neutral-200 rounded font-mono tabular-nums"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  onUpdateAudioConfig({
                                    segments: {
                                      ...exam.audio.segments,
                                      [p]: { ...seg, endSeconds: continuousCurrentTime },
                                    },
                                  })
                                }
                                className="text-[11px] text-amber-700 hover:underline whitespace-nowrap"
                              >
                                Set {formatDuration(continuousCurrentTime)}
                              </button>
                            </div>
                          </td>
                          <td className="py-2 px-3.5 text-right font-mono tabular-nums text-neutral-600">
                            {formatDuration(seg.startSeconds)}–{formatDuration(seg.endSeconds)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {continuousProgress && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-1.5">
              <div className="flex justify-between text-xs font-medium text-neutral-800">
                <span>Uploading continuous audio...</span>
                <span className="font-mono tabular-nums">
                  {formatFileSize(continuousProgress.loadedBytes)} / {formatFileSize(continuousProgress.totalBytes)} ({continuousProgress.percent}%)
                </span>
              </div>
              <div className="w-full h-1.5 bg-neutral-200 rounded-full overflow-hidden">
                <div
                  className="h-full bg-amber-600 transition-all duration-150"
                  style={{ width: `${continuousProgress.percent}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

interface PartAudioCardProps {
  partNum: ListeningPartNumber;
  questionRange: string;
  file?: AudioFileMetadata;
  uploadProgress?: UploadByteProgress;
  uploadError?: { message: string; file: File };
  onUpload: (file: File) => void;
  onRemove: () => void;
  onUpdateDuration: (dur: number, playable: boolean) => void;
}

const PartAudioCard: React.FC<PartAudioCardProps> = ({
  partNum,
  questionRange,
  file,
  uploadProgress,
  uploadError,
  onUpload,
  onRemove,
  onUpdateDuration,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const f = e.dataTransfer.files?.[0];
        if (f) onUpload(f);
      }}
      className={`border rounded-xl p-4 transition-colors ${
        dragging
          ? 'border-amber-600 bg-amber-50/40'
          : file
          ? 'border-neutral-200 bg-white'
          : 'border-dashed border-neutral-300 bg-neutral-50/40'
      }`}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".mp3,.wav,.m4a,audio/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onUpload(f);
          e.target.value = '';
        }}
      />

      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-semibold text-neutral-900">Part {partNum}</span>
          {questionRange && (
            <>
              <span className="text-neutral-400" aria-hidden="true">·</span>
              <span className="text-neutral-500 tabular-nums">{questionRange}</span>
            </>
          )}
          {file && file.playable && !uploadProgress && (
            <>
              <span className="text-neutral-400" aria-hidden="true">·</span>
              <span className="text-emerald-700 font-medium">Ready to play</span>
            </>
          )}
        </div>

        {file ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border border-neutral-200 rounded hover:bg-neutral-50 text-neutral-700"
            >
              <RefreshCw className="w-3 h-3" /> Replace
            </button>
            <button
              type="button"
              onClick={onRemove}
              aria-label={`Remove Part ${partNum} audio`}
              className="p-1 text-neutral-400 hover:text-red-600 rounded transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-white border border-neutral-200 rounded-md hover:border-amber-500 text-neutral-800"
          >
            <Upload className="w-3 h-3 text-amber-600" /> Upload audio
          </button>
        )}
      </div>

      {uploadError && (
        <div className="flex items-center justify-between gap-2 p-2 mb-2 bg-red-50 border border-red-200 rounded text-[11px] text-red-700">
          <span className="truncate">{uploadError.message}</span>
          <button
            type="button"
            onClick={() => onUpload(uploadError.file)}
            className="inline-flex items-center gap-1 px-2 py-0.5 bg-white border border-red-300 rounded font-medium shrink-0"
          >
            <RotateCw className="w-3 h-3" /> Retry
          </button>
        </div>
      )}

      {uploadProgress ? (
        <div className="space-y-1.5 py-2">
          <div className="flex justify-between text-[11px] text-neutral-600">
            <span>Uploading Part {partNum}...</span>
            <span className="font-mono tabular-nums">
              {formatFileSize(uploadProgress.loadedBytes)} / {formatFileSize(uploadProgress.totalBytes)} ({uploadProgress.percent}%)
            </span>
          </div>
          <div className="w-full h-1.5 bg-neutral-200 rounded-full overflow-hidden">
            <div
              className="h-full bg-amber-600 transition-all duration-150"
              style={{ width: `${uploadProgress.percent}%` }}
            />
          </div>
        </div>
      ) : file ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[11px] text-neutral-500">
            <span className="font-mono text-neutral-700 truncate">{file.originalName}</span>
            <span className="tabular-nums shrink-0 ml-2">
              {formatDuration(file.durationSeconds)} · {formatFileSize(file.size)}
            </span>
          </div>
          <AudioPreviewPlayer
            src={file.url}
            compact
            onMetadataReady={onUpdateDuration}
          />
        </div>
      ) : (
        <div
          onClick={() => inputRef.current?.click()}
          className="py-3 text-center text-xs text-neutral-500 cursor-pointer"
        >
          Drag & drop MP3, WAV, or M4A here
        </div>
      )}
    </div>
  );
};
