import React, { useMemo, useRef, useState } from 'react';
import {
  Upload,
  FileText,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  ScanSearch,
  Ban,
} from 'lucide-react';
import type { Examination, PdfMetadata } from '../types/exam';
import {
  buildPdfSelectionUpdate,
  formatFileSize,
  formatPageList,
  getPageRoleMap,
  resolvePdfPageSelection,
} from '../utils/examUtils';
import {
  HttpStatusError,
  analyzePdfStructure,
  generateUploadId,
  inspectPdfFile,
  uploadExamPdf,
  type UploadByteProgress,
} from '../utils/api';
import { cacheLocalExamBlob } from '../lib/firestoreStore';
import { PdfViewer } from './PdfViewer';
import { BufferedNumberInput } from './BufferedInputs';

interface PdfSectionProps {
  examId: string;
  pdf: PdfMetadata | null;
  onPersistPdfExam: (
    serverExam: Examination,
    options?: { assetField?: 'pdf' | 'structure'; removedFileIds?: string[] }
  ) => Promise<Examination>;
  onEnsurePdfReady: () => Promise<void>;
  onEnsureExamOnServer?: () => Promise<void>;
  onSavePdfMeta: (nextPdf: PdfMetadata) => void | Promise<void>;
  onUploadActivityChange?: (delta: number) => void;
}

type PdfUploadStatus =
  | 'idle'
  | 'waiting'
  | 'uploading'
  | 'uploaded'
  | 'saving'
  | 'ready'
  | 'failed';

type PdfAnalyzeStatus = 'idle' | 'processing' | 'ready' | 'failed';

const UPLOAD_STAGE_LABELS: Record<PdfUploadStatus, string> = {
  idle: '',
  waiting: 'Waiting to upload',
  uploading: 'Uploading',
  uploaded: 'Uploaded successfully',
  saving: 'Saving file reference',
  ready: 'Ready',
  failed: 'Failed',
};

export const PdfSection: React.FC<PdfSectionProps> = React.memo(({
  examId,
  pdf,
  onPersistPdfExam,
  onEnsurePdfReady,
  onEnsureExamOnServer,
  onSavePdfMeta,
  onUploadActivityChange,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadInFlightRef = useRef<boolean>(false);
  const activeUploadIdRef = useRef<{ sig: string; id: string } | null>(null);

  const [dragging, setDragging] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<PdfUploadStatus>('idle');
  const [analyzeStatus, setAnalyzeStatus] = useState<PdfAnalyzeStatus>('idle');
  const [inspectProgress, setInspectProgress] = useState<{ current: number; total: number } | null>(null);
  const [byteProgress, setByteProgress] = useState<UploadByteProgress | null>(null);
  const [structureNotice, setStructureNotice] = useState<string | null>(null);
  const [structureError, setStructureError] = useState<string | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [lastFailedFile, setLastFailedFile] = useState<File | null>(null);

  const [previewPage, setPreviewPage] = useState<number>(1);
  const [assignMode, setAssignMode] = useState<
    'none' | 'listening' | 'reading' | 'answerKey' | 'excluded'
  >('none');

  const selection = useMemo(
    () => (pdf ? resolvePdfPageSelection(pdf) : null),
    [pdf]
  );

  const pageBadges = useMemo(
    () => (pdf ? getPageRoleMap(pdf) : {}),
    [pdf]
  );

  const handleRunStructureRecognition = async () => {
    if (analyzeStatus === 'processing') return;
    setStructureError(null);
    setStructureNotice(null);
    setAnalyzeStatus('processing');
    try {
      await onEnsurePdfReady();
      const res = await analyzePdfStructure(examId);
      await onPersistPdfExam(res.exam, { assetField: 'structure' });
      setAnalyzeStatus('ready');
      setStructureNotice(
        'Detected Listening/Reading parts, mixed question formats, and page classifications from the PDF.'
      );
    } catch (err) {
      setAnalyzeStatus('failed');
      setStructureError(
        err instanceof Error ? err.message : 'PDF structure recognition failed.'
      );
    }
  };

  const handleFile = async (file: File) => {
    if (uploadInFlightRef.current) {
      setError('A PDF upload is already in progress. Please wait for it to finish.');
      return;
    }

    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setError('Please select a valid PDF file (.pdf).');
      return;
    }
    if (file.size <= 0) {
      setError('Selected PDF file is empty (0 bytes).');
      return;
    }
    if (file.size > 150 * 1024 * 1024) {
      setError('PDF exceeds the 150 MB upload limit.');
      return;
    }

    const sig = `${file.name}:${file.size}:${file.lastModified}`;
    const uploadId =
      activeUploadIdRef.current?.sig === sig
        ? activeUploadIdRef.current.id
        : generateUploadId('pdf');
    activeUploadIdRef.current = { sig, id: uploadId };

    uploadInFlightRef.current = true;
    setError(null);
    setStructureNotice(null);
    setStructureError(null);
    setLastFailedFile(null);
    setUploadStatus('waiting');
    setAnalyzeStatus('idle');
    setInspectProgress(null);
    setByteProgress({ percent: 0, loadedBytes: 0, totalBytes: file.size });
    onUploadActivityChange?.(1);

    const prevPdfFileId = pdf?.fileId;

    let uploadedExam: Examination | null = null;
    try {
      const { totalPages } = await inspectPdfFile(file, (current, total) => {
        setInspectProgress({ current, total });
      });

      setUploadStatus('uploading');
      let res: { exam: Examination };
      try {
        res = await uploadExamPdf(
          examId,
          file,
          totalPages,
          (info) => setByteProgress(info),
          uploadId
        );
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 404 && onEnsureExamOnServer) {
          await onEnsureExamOnServer();
          res = await uploadExamPdf(
            examId,
            file,
            totalPages,
            (info) => setByteProgress(info),
            uploadId
          );
        } else {
          throw err;
        }
      }

      uploadedExam = res.exam;
      setUploadStatus('uploaded');
      setByteProgress({ percent: 100, loadedBytes: file.size, totalBytes: file.size });

      if (res.exam.pdf) {
        await cacheLocalExamBlob(examId, res.exam.pdf.fileId, 'application/pdf', file);
      }

      setUploadStatus('saving');
      const removedIds =
        prevPdfFileId && prevPdfFileId !== res.exam.pdf?.fileId ? [prevPdfFileId] : undefined;
      const persisted = await onPersistPdfExam(res.exam, {
        assetField: 'pdf',
        removedFileIds: removedIds,
      });

      setPreviewPage(1);
      setUploadStatus('ready');
      activeUploadIdRef.current = null;
      uploadInFlightRef.current = false;
      onUploadActivityChange?.(-1);

      // Run optional structure & page classification separately after PDF upload is Ready
      setAnalyzeStatus('processing');
      try {
        const analyzed = await analyzePdfStructure(persisted.id);
        await onPersistPdfExam(analyzed.exam, { assetField: 'structure' });
        setAnalyzeStatus('ready');
        setStructureNotice(
          'PDF uploaded and analyzed: page roles and mixed question formats were extracted automatically.'
        );
      } catch (ocrErr) {
        // Never mark a successful PDF upload as failed when optional OCR fails
        setAnalyzeStatus('failed');
        setStructureError(
          ocrErr instanceof Error
            ? `PDF is saved and ready, but automatic format detection failed: ${ocrErr.message}`
            : 'PDF is saved and ready, but automatic format detection failed.'
        );
      }
      return;
    } catch (err) {
      setLastFailedFile(file);
      setUploadStatus('failed');
      setError(
        uploadedExam
          ? `PDF uploaded, but saving file reference failed: ${err instanceof Error ? err.message : 'Unknown error'}`
          : err instanceof Error
          ? err.message
          : 'PDF upload failed.'
      );
    } finally {
      if (uploadInFlightRef.current) {
        uploadInFlightRef.current = false;
        onUploadActivityChange?.(-1);
      }
    }
  };

  const handleRangeApply = (
    section: 'listening' | 'reading' | 'answerKey',
    startVal: number,
    endVal: number
  ) => {
    if (!pdf || !selection) return;
    const max = pdf.totalPages;
    const start = Math.min(Math.max(1, startVal), max);
    const end = Math.min(Math.max(start, endVal), max);

    const rangePages: number[] = [];
    for (let p = start; p <= end; p++) rangePages.push(p);

    const nextSel = {
      listeningPages: selection.listeningPages.filter((p) => !rangePages.includes(p)),
      readingPages: selection.readingPages.filter((p) => !rangePages.includes(p)),
      answerKeyPages: selection.answerKeyPages.filter((p) => !rangePages.includes(p)),
      excludedPages: selection.excludedPages,
    };

    if (section === 'listening') nextSel.listeningPages = rangePages;
    if (section === 'reading') nextSel.readingPages = rangePages;
    if (section === 'answerKey') nextSel.answerKeyPages = rangePages;

    const synced = buildPdfSelectionUpdate(pdf, nextSel);
    onSavePdfMeta({ ...pdf, ...synced });
  };

  const handlePageClick = (page: number) => {
    setPreviewPage(page);
    if (!pdf || !selection || assignMode === 'none') return;

    const currentlyRole = pageBadges[page] ?? 'excluded';
    const nextSel = {
      listeningPages: selection.listeningPages.filter((p) => p !== page),
      readingPages: selection.readingPages.filter((p) => p !== page),
      answerKeyPages: selection.answerKeyPages.filter((p) => p !== page),
      excludedPages: selection.excludedPages.filter((p) => p !== page),
    };

    // Toggle off -> moves to excluded if clicking the same active role
    if (assignMode === 'excluded' || currentlyRole === assignMode) {
      nextSel.excludedPages.push(page);
    } else if (assignMode === 'listening') {
      nextSel.listeningPages.push(page);
    } else if (assignMode === 'reading') {
      nextSel.readingPages.push(page);
    } else if (assignMode === 'answerKey') {
      nextSel.answerKeyPages.push(page);
    }

    const synced = buildPdfSelectionUpdate(pdf, nextSel);
    onSavePdfMeta({ ...pdf, ...synced });
  };

  const isUploading =
    uploadStatus === 'waiting' ||
    uploadStatus === 'uploading' ||
    uploadStatus === 'uploaded' ||
    uploadStatus === 'saving';

  return (
    <section className="bg-white border border-neutral-200 rounded-xl p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-neutral-900">
            1. Examination PDF Booklet & Page Visibility
          </h2>
          <p className="text-xs text-neutral-500 mt-0.5">
            Select individual pages for Listening and Reading. Answer-key and excluded pages are never shown to students.
          </p>
        </div>
        {pdf && (
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 tabular-nums">
              <CheckCircle2 className="w-4 h-4" />
              {pdf.totalPages} pages · {formatFileSize(pdf.size)}
            </span>
            <button
              type="button"
              onClick={handleRunStructureRecognition}
              disabled={isUploading || analyzeStatus === 'processing'}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-800 hover:bg-neutral-50 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <ScanSearch className="w-3.5 h-3.5 text-amber-600" />
              {analyzeStatus === 'processing' ? 'Processing Formats...' : 'Detect Pages & Formats'}
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Replace PDF
            </button>
          </div>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,application/pdf"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFile(f);
          e.target.value = '';
        }}
      />

      {error && (
        <div className="flex items-center justify-between gap-3 p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
          {lastFailedFile && (
            <button
              type="button"
              onClick={() => handleFile(lastFailedFile)}
              className="px-2.5 py-1 bg-white border border-red-300 rounded font-medium text-red-800 hover:bg-red-100 whitespace-nowrap"
            >
              Retry Upload
            </button>
          )}
        </div>
      )}

      {structureNotice && (
        <div className="flex items-center gap-2 p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{structureNotice}</span>
        </div>
      )}

      {structureError && (
        <div className="flex items-center justify-between gap-3 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-amber-700" />
            <span>{structureError}</span>
          </div>
          <button
            type="button"
            onClick={handleRunStructureRecognition}
            disabled={analyzeStatus === 'processing'}
            className="px-2.5 py-1 bg-white border border-amber-300 rounded font-medium text-amber-900 hover:bg-amber-100 whitespace-nowrap"
          >
            Retry Detection
          </button>
        </div>
      )}

      {/* Decoupled PDF Upload + Optional Processing Status */}
      {uploadStatus !== 'idle' && (
        <div className="p-4 border border-neutral-200 bg-neutral-50/70 rounded-lg space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-neutral-900">
              {UPLOAD_STAGE_LABELS[uploadStatus]}
              {analyzeStatus === 'processing' && ' · Processing question formats...'}
            </span>
            {byteProgress && (
              <span className="font-mono tabular-nums text-neutral-600">
                {formatFileSize(byteProgress.loadedBytes)} / {formatFileSize(byteProgress.totalBytes)} ({byteProgress.percent}%)
              </span>
            )}
          </div>

          <div className="w-full h-1.5 bg-neutral-200 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all duration-150 ${
                uploadStatus === 'failed'
                  ? 'bg-red-500'
                  : uploadStatus === 'ready'
                  ? 'bg-emerald-600'
                  : 'bg-amber-600'
              }`}
              style={{
                width: `${byteProgress?.percent ?? (uploadStatus === 'ready' ? 100 : 0)}%`,
              }}
            />
          </div>

          <div className="flex flex-wrap items-center gap-4 text-[11px] text-neutral-600 tabular-nums">
            <span>
              Upload:{' '}
              <strong>
                {UPLOAD_STAGE_LABELS[uploadStatus]}
                {inspectProgress ? ` (${inspectProgress.total} pages)` : ''}
              </strong>
            </span>
            <span>
              Format Detection:{' '}
              <strong>
                {analyzeStatus === 'processing'
                  ? 'Processing'
                  : analyzeStatus === 'ready'
                  ? 'Ready'
                  : analyzeStatus === 'failed'
                  ? 'Failed (optional)'
                  : 'Waiting'}
              </strong>
            </span>
          </div>
        </div>
      )}

      {!pdf ? (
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
            if (f) handleFile(f);
          }}
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          className={`border-2 border-dashed rounded-xl p-10 text-center cursor-pointer transition-colors ${
            dragging
              ? 'border-amber-600 bg-amber-50/60'
              : 'border-neutral-300 hover:border-amber-500 hover:bg-neutral-50/60'
          }`}
        >
          <div className="w-11 h-11 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center mx-auto mb-3">
            <Upload className="w-5 h-5" />
          </div>
          <p className="text-sm font-semibold text-neutral-900">
            UPLOAD EXAMINATION PDF
          </p>
          <p className="text-xs text-neutral-500 mt-1">
            Drag and drop your PDF booklet here, or click to browse files
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Page Range & Individual Inclusion/Exclusion Controls */}
          <div className="lg:col-span-5 space-y-4">
            <div className="p-4 border border-neutral-200 rounded-lg space-y-3.5 bg-neutral-50/60">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-neutral-900">
                  Page Range Configuration
                </h3>
                <span className="text-[11px] text-neutral-500 tabular-nums">
                  Total: {pdf.totalPages} pages
                </span>
              </div>

              {/* Listening Range */}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 rounded-sm bg-amber-500 shrink-0" />
                    <span className="text-xs font-medium text-neutral-800">Listening</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="text-neutral-500">Range</span>
                    <BufferedNumberInput
                      min={1}
                      max={pdf.totalPages}
                      fallback={1}
                      value={pdf.pageRanges.listening.start}
                      onCommit={(val) =>
                        handleRangeApply('listening', val, pdf.pageRanges.listening.end)
                      }
                      className="w-14 px-2 py-1 border border-neutral-200 rounded bg-white text-center font-mono tabular-nums"
                    />
                    <span className="text-neutral-400">–</span>
                    <BufferedNumberInput
                      min={1}
                      max={pdf.totalPages}
                      fallback={pdf.pageRanges.listening.start}
                      value={pdf.pageRanges.listening.end}
                      onCommit={(val) =>
                        handleRangeApply('listening', pdf.pageRanges.listening.start, val)
                      }
                      className="w-14 px-2 py-1 border border-neutral-200 rounded bg-white text-center font-mono tabular-nums"
                    />
                  </div>
                </div>
                {selection && (
                  <div className="text-[11px] text-neutral-500 pl-4 tabular-nums">
                    Active pages ({selection.listeningPages.length}): <span className="font-mono text-neutral-700">{formatPageList(selection.listeningPages)}</span>
                  </div>
                )}
              </div>

              {/* Reading Range */}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 rounded-sm bg-sky-500 shrink-0" />
                    <span className="text-xs font-medium text-neutral-800">Reading</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="text-neutral-500">Range</span>
                    <BufferedNumberInput
                      min={1}
                      max={pdf.totalPages}
                      fallback={1}
                      value={pdf.pageRanges.reading.start}
                      onCommit={(val) =>
                        handleRangeApply('reading', val, pdf.pageRanges.reading.end)
                      }
                      className="w-14 px-2 py-1 border border-neutral-200 rounded bg-white text-center font-mono tabular-nums"
                    />
                    <span className="text-neutral-400">–</span>
                    <BufferedNumberInput
                      min={1}
                      max={pdf.totalPages}
                      fallback={pdf.pageRanges.reading.start}
                      value={pdf.pageRanges.reading.end}
                      onCommit={(val) =>
                        handleRangeApply('reading', pdf.pageRanges.reading.start, val)
                      }
                      className="w-14 px-2 py-1 border border-neutral-200 rounded bg-white text-center font-mono tabular-nums"
                    />
                  </div>
                </div>
                {selection && (
                  <div className="text-[11px] text-neutral-500 pl-4 tabular-nums">
                    Active pages ({selection.readingPages.length}): <span className="font-mono text-neutral-700">{formatPageList(selection.readingPages)}</span>
                  </div>
                )}
              </div>

              {/* Answer Key Range */}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500 shrink-0" />
                    <span className="text-xs font-medium text-neutral-800">Answer key (hidden)</span>
                  </div>
                  {pdf.pageRanges.answerKey ? (
                    <div className="flex items-center gap-1.5 text-xs">
                      <BufferedNumberInput
                        min={1}
                        max={pdf.totalPages}
                        fallback={1}
                        value={pdf.pageRanges.answerKey.start}
                        onCommit={(val) =>
                          handleRangeApply('answerKey', val, pdf.pageRanges.answerKey!.end)
                        }
                        className="w-14 px-2 py-1 border border-neutral-200 rounded bg-white text-center font-mono tabular-nums"
                      />
                      <span className="text-neutral-400">–</span>
                      <BufferedNumberInput
                        min={1}
                        max={pdf.totalPages}
                        fallback={pdf.pageRanges.answerKey.start}
                        value={pdf.pageRanges.answerKey.end}
                        onCommit={(val) =>
                          handleRangeApply('answerKey', pdf.pageRanges.answerKey!.start, val)
                        }
                        className="w-14 px-2 py-1 border border-neutral-200 rounded bg-white text-center font-mono tabular-nums"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        handleRangeApply('answerKey', pdf.totalPages, pdf.totalPages)
                      }
                      className="text-xs font-medium text-amber-700 hover:text-amber-800"
                    >
                      + Set key pages
                    </button>
                  )}
                </div>
                {selection && (
                  <div className="text-[11px] text-neutral-500 pl-4 tabular-nums">
                    Key: <span className="font-mono text-neutral-700">{formatPageList(selection.answerKeyPages)}</span> · Excluded:{' '}
                    <span className="font-mono text-neutral-700">{formatPageList(selection.excludedPages)}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Individual Page Inclusion / Exclusion Selector */}
            <div className="p-4 border border-neutral-200 rounded-lg space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-neutral-900">
                  Individual Page Selector
                </span>
                <span className="text-[11px] text-neutral-500">
                  Non-contiguous supported
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { id: 'none', label: 'Preview Only' },
                  { id: 'listening', label: 'Listening' },
                  { id: 'reading', label: 'Reading' },
                  { id: 'answerKey', label: 'Answer Key' },
                  { id: 'excluded', label: 'Exclude' },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setAssignMode(opt.id as typeof assignMode)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium border transition-colors ${
                      assignMode === opt.id
                        ? 'bg-neutral-900 text-white border-neutral-900'
                        : 'bg-white text-neutral-700 border-neutral-200 hover:border-neutral-400'
                    }`}
                  >
                    {opt.id === 'excluded' && <Ban className="w-3 h-3" />}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-6 gap-1.5 pt-1">
                {Array.from({ length: pdf.totalPages }, (_, i) => i + 1).map((p) => {
                  const role = pageBadges[p] ?? 'excluded';
                  const isCurrent = p === previewPage;
                  let cls = 'bg-neutral-100 border-neutral-200 text-neutral-400 line-through';
                  let suffix = '';
                  if (role === 'listening') {
                    cls = 'bg-amber-50 border-amber-400 text-amber-900';
                    suffix = 'L';
                  } else if (role === 'reading') {
                    cls = 'bg-sky-50 border-sky-400 text-sky-900';
                    suffix = 'R';
                  } else if (role === 'answerKey') {
                    cls = 'bg-emerald-50 border-emerald-400 text-emerald-900';
                    suffix = 'K';
                  }

                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => handlePageClick(p)}
                      title={`Page ${p} (${role})`}
                      className={`py-1.5 px-1 rounded border text-xs font-mono tabular-nums transition-colors flex items-center justify-center gap-0.5 ${cls} ${
                        isCurrent ? 'ring-2 ring-amber-600 ring-offset-1 font-semibold' : ''
                      }`}
                    >
                      <span>{p}</span>
                      {suffix && <span className="text-[9px] font-bold opacity-75">{suffix}</span>}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-2 text-xs text-neutral-500 px-1">
              <FileText className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{pdf.originalName}</span>
            </div>
          </div>

          {/* Admin PDF Preview (Supports both Scroll and Single-Page) */}
          <div className="lg:col-span-7">
            <PdfViewer
              url={pdf.url}
              examId={examId}
              fileId={pdf.fileId}
              currentPage={previewPage}
              onPageChange={setPreviewPage}
              showPageStrip
              allowModeToggle
              pageBadges={pageBadges}
              className="h-[540px]"
            />
          </div>
        </div>
      )}
    </section>
  );
});
