import React, { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileScan,
  ClipboardPaste,
  Grid3X3,
  AlertCircle,
  AlertTriangle,
  ShieldCheck,
  Image as ImageIcon,
  RefreshCw,
  Check,
  X,
} from 'lucide-react';
import type {
  AnswerAnalysisIssue,
  AnswerEntry,
  AnswerKeyConfig,
  ExamStructure,
  QuestionType,
  UnmappedAnswerItem,
} from '../types/exam';
import {
  analyzeAnswerKey,
  buildQuestionMetaMap,
  expandAcceptableAnswerVariants,
  formatFileSize,
  getEffectiveGroupsForPart,
  getQuestionNumbersForParts,
  normalizeHomoglyphs,
  parsePastedAnswers,
} from '../utils/examUtils';
import {
  HttpStatusError,
  extractAnswerKeyViaOcr,
  generateUploadId,
  uploadAnswerKeyFile,
  type UploadedAnswerKeyFile,
  type UploadByteProgress,
} from '../utils/api';
import { cacheLocalExamBlob } from '../lib/firestoreStore';
import { BufferedTextInput } from './BufferedInputs';

interface AnswerKeySectionProps {
  examId: string;
  hasExamPdf: boolean;
  structure: ExamStructure;
  answerKey: AnswerKeyConfig;
  onEnsurePdfReady?: () => Promise<void>;
  onEnsureExamOnServer?: () => Promise<void>;
  onSaveAnswerKey: (nextKey: AnswerKeyConfig) => void | Promise<void>;
}

type AnswerKeyStage =
  | 'idle'
  | 'waiting'
  | 'uploading'
  | 'uploaded'
  | 'processing'
  | 'saving'
  | 'ready'
  | 'failed';

const OCR_STAGE_STEPS: Array<{ id: 'upload' | 'ocr' | 'save' | 'ready'; label: string }> = [
  { id: 'upload', label: '1. Upload File' },
  { id: 'ocr', label: '2. OCR Recognition' },
  { id: 'save', label: '3. Save Answer Key' },
  { id: 'ready', label: '4. Ready for Review' },
];

const STAGE_LABEL_TEXT: Record<AnswerKeyStage, string> = {
  idle: '',
  waiting: 'Waiting to upload',
  uploading: 'Uploading',
  uploaded: 'Uploaded successfully',
  processing: 'Processing (OCR)',
  saving: 'Saving answer key',
  ready: 'Ready',
  failed: 'Failed',
};

function validateAnswerKeyFile(file: File): string | null {
  if (file.size <= 0) return `"${file.name}" is empty (0 bytes).`;
  if (file.size > 40 * 1024 * 1024) return `"${file.name}" exceeds the 40 MB answer-key limit.`;
  const lower = file.name.toLowerCase();
  const validExt = /\.(pdf|png|jpe?g|webp)$/i.test(lower);
  const validMime =
    file.type === 'application/pdf' ||
    file.type === 'image/png' ||
    file.type === 'image/jpeg' ||
    file.type === 'image/webp';
  if (!validExt && !validMime) {
    return 'Unsupported answer-key format. Upload a PDF, PNG, JPG, or WEBP file.';
  }
  return null;
}

interface AnswerKeyQuestionCellProps {
  section: 'listening' | 'reading';
  qNum: number;
  entry?: AnswerEntry;
  qType: QuestionType;
  opts: string[];
  optLabels?: Record<string, string>;
  warningKind?: string;
  onUpdateAnswer: (sec: 'listening' | 'reading', qNum: number, rawInput: string) => void;
  onSetSingleOption: (sec: 'listening' | 'reading', qNum: number, opt: string) => void;
}

const AnswerKeyQuestionCell: React.FC<AnswerKeyQuestionCellProps> = React.memo(
  ({
    section,
    qNum,
    entry,
    qType,
    opts,
    optLabels,
    warningKind,
    onUpdateAnswer,
    onSetSingleOption,
  }) => {
    const current = entry?.acceptableAnswers ?? [];
    const displayValue = entry?.rawText || current.join(' / ');
    const hasWarning = Boolean(warningKind);

    const showQuickButtons =
      (qType === 'multiple_choice' ||
        qType === 'true_false' ||
        qType === 'tfni' ||
        qType === 'matching') &&
      opts.length > 0 &&
      opts.length <= 4;

    const handleCommitText = useCallback(
      (nextVal: string) => {
        onUpdateAnswer(section, qNum, nextVal);
      },
      [onUpdateAnswer, section, qNum]
    );

    return (
      <div
        className={`p-2 border rounded-md space-y-1 ${
          hasWarning
            ? 'border-amber-400 bg-amber-50/40'
            : 'border-neutral-200 bg-neutral-50/40'
        }`}
      >
        <div className="flex items-center gap-2">
          <span className="w-6 text-xs font-mono font-semibold text-neutral-700 tabular-nums shrink-0">
            {qNum}.
          </span>

          {showQuickButtons ? (
            <div className="flex items-center gap-1 flex-1">
              {opts.map((opt) => {
                const active = current.some(
                  (a) => a.toUpperCase() === opt.toUpperCase()
                );
                const labelSuffix = optLabels?.[opt];
                return (
                  <button
                    key={opt}
                    type="button"
                    title={labelSuffix ? `${opt} · ${labelSuffix}` : opt}
                    onClick={() => onSetSingleOption(section, qNum, opt)}
                    className={`flex-1 py-1 px-1 rounded text-xs font-semibold border transition-colors truncate ${
                      active
                        ? 'bg-amber-600 border-amber-600 text-white'
                        : 'bg-white border-neutral-200 text-neutral-700 hover:border-neutral-400'
                    }`}
                  >
                    {opt}
                    {labelSuffix && (
                      <span className="ml-1 text-[10px] font-normal opacity-80">
                        {labelSuffix === 'No Information' ? 'NI' : labelSuffix}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <BufferedTextInput
              type="text"
              value={displayValue}
              onCommit={handleCommitText}
              debounceMs={240}
              commitOnEnter
              placeholder={
                qType === 'matching'
                  ? `e.g. ${opts[0] ?? 'A'}`
                  : 'answer1 / answer2'
              }
              aria-label={`Answer key for ${section} question ${qNum}`}
              className="flex-1 min-w-0 px-2 py-1 text-xs font-mono bg-white border border-neutral-200 rounded focus:outline-none focus:border-amber-600"
            />
          )}
        </div>

        {current.length > 1 && !showQuickButtons && (
          <div className="pl-8 text-[10px] font-mono text-neutral-500 truncate">
            Accepts: {current.join(' · ')}
          </div>
        )}
        {warningKind && (
          <div className="pl-8 text-[10px] text-amber-800 font-medium">
            {warningKind.replace('_', ' ')}
          </div>
        )}
      </div>
    );
  }
);

export const AnswerKeySection: React.FC<AnswerKeySectionProps> = React.memo(({
  examId,
  hasExamPdf,
  structure,
  answerKey,
  onEnsurePdfReady,
  onEnsureExamOnServer,
  onSaveAnswerKey,
}) => {
  const ocrInputRef = useRef<HTMLInputElement | null>(null);
  const ocrInFlightRef = useRef<boolean>(false);
  const activeAkUploadIdRef = useRef<{ sig: string; id: string } | null>(null);

  const [method, setMethod] = useState<'manual' | 'ocr' | 'paste'>('manual');
  const [activeSection, setActiveSection] = useState<'listening' | 'reading'>('listening');
  const [ocrDragging, setOcrDragging] = useState(false);

  const [pasteText, setPasteText] = useState('');
  const deferredPasteText = useDeferredValue(pasteText);
  const [pasteTarget, setPasteTarget] = useState<'auto' | 'listening' | 'reading'>('auto');

  const [ocrStage, setOcrStage] = useState<AnswerKeyStage>('idle');
  const [uploadedAkFile, setUploadedAkFile] = useState<UploadedAnswerKeyFile | null>(null);
  const [ocrByteProgress, setOcrByteProgress] = useState<UploadByteProgress | null>(null);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrNotice, setOcrNotice] = useState<string | null>(null);
  const [lastOcrPayload, setLastOcrPayload] = useState<{
    file?: File;
    uploadedFilename?: string;
    useExamPdf?: boolean;
  } | null>(null);

  // Per-unmapped-item inline assignment state
  const [unmapAssign, setUnmapAssign] = useState<
    Record<string, { section: 'listening' | 'reading'; questionNumber: number }>
  >({});

  const answerKeyRef = useRef(answerKey);
  answerKeyRef.current = answerKey;
  const onSaveAnswerKeyRef = useRef(onSaveAnswerKey);
  onSaveAnswerKeyRef.current = onSaveAnswerKey;

  const lNums = useMemo(
    () => getQuestionNumbersForParts(structure.listeningParts),
    [structure.listeningParts]
  );
  const rNums = useMemo(
    () => getQuestionNumbersForParts(structure.readingParts),
    [structure.readingParts]
  );

  const lFilled = useMemo(
    () => lNums.filter((q) => (answerKey.listening[q]?.acceptableAnswers?.length ?? 0) > 0).length,
    [lNums, answerKey.listening]
  );
  const rFilled = useMemo(
    () => rNums.filter((q) => (answerKey.reading[q]?.acceptableAnswers?.length ?? 0) > 0).length,
    [rNums, answerKey.reading]
  );

  const analysis = useMemo(
    () =>
      analyzeAnswerKey({
        id: examId,
        name: '',
        status: 'draft',
        createdAt: '',
        updatedAt: '',
        publishedAt: null,
        pdf: null,
        pdfPreviewVerified: false,
        audio: { mode: 'separate', parts: {}, continuousFile: null, segments: {} as never },
        structure,
        answerKey,
        session: {
          accessCode: '',
          durationMinutes: 110,
          availableFrom: null,
          availableUntil: null,
          isOpen: false,
          accessMode: 'open',
          allowedStudentIds: [],
        },
      }),
    [examId, structure, answerKey]
  );
  const nonMissingIssues = useMemo(
    () => analysis.issues.filter((i) => i.kind !== 'missing'),
    [analysis.issues]
  );

  // Map first non-missing issue warning per `${section}_${qNum}` for cell highlighting
  const warningByQuestion = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of analysis.issues) {
      if (issue.questionNumber <= 0 || issue.kind === 'missing') continue;
      const key = `${issue.section}_${issue.questionNumber}`;
      if (!map.has(key)) map.set(key, issue.kind);
    }
    return map;
  }, [analysis.issues]);

  const updateAnswer = useCallback(
    (sec: 'listening' | 'reading', qNum: number, rawInput: string) => {
      const latestKey = answerKeyRef.current;
      const acceptableAnswers = expandAcceptableAnswerVariants(rawInput);

      const nextSec = { ...latestKey[sec] };
      if (acceptableAnswers.length === 0) {
        delete nextSec[qNum];
      } else {
        nextSec[qNum] = {
          acceptableAnswers,
          rawText: normalizeHomoglyphs(rawInput),
          confidence: 'high',
        };
      }

      const nextDuplicates = (latestKey.duplicateFlags ?? []).filter(
        (d) => !(d.section === sec && d.questionNumber === qNum)
      );

      onSaveAnswerKeyRef.current({
        ...latestKey,
        [sec]: nextSec,
        duplicateFlags: nextDuplicates,
        verified: false,
        verifiedAt: null,
        source: latestKey.source ?? 'manual',
      });
    },
    []
  );

  const setSingleOption = useCallback(
    (sec: 'listening' | 'reading', qNum: number, opt: string) => {
      const latestKey = answerKeyRef.current;
      const nextSec = {
        ...latestKey[sec],
        [qNum]: {
          acceptableAnswers: [opt],
          rawText: opt,
          confidence: 'high' as const,
        },
      };
      const nextDuplicates = (latestKey.duplicateFlags ?? []).filter(
        (d) => !(d.section === sec && d.questionNumber === qNum)
      );

      onSaveAnswerKeyRef.current({
        ...latestKey,
        [sec]: nextSec,
        duplicateFlags: nextDuplicates,
        verified: false,
        verifiedAt: null,
        source: latestKey.source ?? 'manual',
      });
    },
    []
  );

  const confirmUncertainEntry = (sec: 'listening' | 'reading', qNum: number) => {
    const existing = answerKey[sec][qNum];
    if (!existing) return;
    onSaveAnswerKey({
      ...answerKey,
      [sec]: {
        ...answerKey[sec],
        [qNum]: {
          ...existing,
          confidence: 'high',
          note: undefined,
        },
      },
      verified: false,
      verifiedAt: null,
    });
  };

  const dismissDuplicateFlag = (sec: 'listening' | 'reading', qNum: number) => {
    const nextDuplicates = (answerKey.duplicateFlags ?? []).filter(
      (d) => !(d.section === sec && d.questionNumber === qNum)
    );
    onSaveAnswerKey({
      ...answerKey,
      duplicateFlags: nextDuplicates,
      verified: false,
      verifiedAt: null,
    });
  };

  const handleAssignUnmapped = async (item: UnmappedAnswerItem) => {
    const chosen = unmapAssign[item.id] ?? {
      section: item.suggestedSection ?? 'listening',
      questionNumber: item.suggestedQuestion ?? 1,
    };
    if (!chosen.questionNumber || chosen.questionNumber < 1) return;

    const expanded = expandAcceptableAnswerVariants(item.rawText);
    const values = expanded.length > 0 ? expanded : [item.rawText.trim()].filter(Boolean);
    if (values.length === 0) return;

    const targetSec = {
      ...answerKey[chosen.section],
      [chosen.questionNumber]: {
        acceptableAnswers: values,
        rawText: item.rawText,
        confidence: 'high' as const,
      },
    };
    const nextUnmapped = (answerKey.unmappedItems ?? []).filter((u) => u.id !== item.id);

    await onSaveAnswerKey({
      ...answerKey,
      [chosen.section]: targetSec,
      unmappedItems: nextUnmapped,
      verified: false,
      verifiedAt: null,
    });
  };

  const handleDismissUnmapped = async (itemId: string) => {
    const nextUnmapped = (answerKey.unmappedItems ?? []).filter((u) => u.id !== itemId);
    await onSaveAnswerKey({
      ...answerKey,
      unmappedItems: nextUnmapped,
      verified: false,
      verifiedAt: null,
    });
  };

  const parsedPastePreview = useMemo(
    () => parsePastedAnswers(deferredPasteText, pasteTarget),
    [deferredPasteText, pasteTarget]
  );

  const handleApplyPaste = async () => {
    const immediateParsed = parsePastedAnswers(pasteText, pasteTarget);
    const nextListening = { ...answerKey.listening, ...immediateParsed.listening };
    const nextReading = { ...answerKey.reading, ...immediateParsed.reading };

    await onSaveAnswerKey({
      ...answerKey,
      listening: nextListening,
      reading: nextReading,
      duplicateFlags: immediateParsed.duplicateFlags,
      unmappedItems: immediateParsed.unmappedItems,
      verified: false,
      verifiedAt: null,
      source: 'pasted',
    });

    const extraNotes: string[] = [];
    if (immediateParsed.duplicateFlags.length > 0) {
      extraNotes.push(`${immediateParsed.duplicateFlags.length} duplicate(s) flagged`);
    }
    if (immediateParsed.unmappedItems.length > 0) {
      extraNotes.push(`${immediateParsed.unmappedItems.length} unmapped line(s)`);
    }

    setOcrNotice(
      `Distributed ${immediateParsed.parsedCount} answers into the verification grid${
        extraNotes.length ? ` (${extraNotes.join(', ')}).` : '.'
      }`
    );
    setMethod('manual');
  };

  const handleOcrExtract = async (
    file?: File,
    useExamPdf?: boolean,
    retryUploadedFilename?: string
  ) => {
    if (ocrInFlightRef.current) {
      setOcrError('Answer key upload or extraction is already in progress.');
      return;
    }

    if (file) {
      const validationErr = validateAnswerKeyFile(file);
      if (validationErr) {
        setOcrError(validationErr);
        return;
      }
    }

    ocrInFlightRef.current = true;
    setOcrError(null);
    setOcrNotice(null);

    let targetUploadedFilename = retryUploadedFilename;

    try {
      // Step 1: Fast file transfer only (if uploading a new file)
      if (file) {
        setLastOcrPayload({ file });
        setOcrStage('waiting');
        setOcrByteProgress({ percent: 0, loadedBytes: 0, totalBytes: file.size });

        const sig = `${file.name}:${file.size}:${file.lastModified}`;
        const uploadId =
          activeAkUploadIdRef.current?.sig === sig
            ? activeAkUploadIdRef.current.id
            : generateUploadId('ak');
        activeAkUploadIdRef.current = { sig, id: uploadId };

        setOcrStage('uploading');
        let uploadedMeta: UploadedAnswerKeyFile;
        try {
          uploadedMeta = await uploadAnswerKeyFile(
            examId,
            file,
            (info) => setOcrByteProgress(info),
            uploadId
          );
        } catch (err) {
          if (err instanceof HttpStatusError && err.status === 404 && onEnsureExamOnServer) {
            await onEnsureExamOnServer();
            uploadedMeta = await uploadAnswerKeyFile(
              examId,
              file,
              (info) => setOcrByteProgress(info),
              uploadId
            );
          } else {
            throw err;
          }
        }

        activeAkUploadIdRef.current = null;
        targetUploadedFilename = uploadedMeta.filename;
        setUploadedAkFile(uploadedMeta);
        setOcrStage('uploaded');
        setOcrByteProgress({ percent: 100, loadedBytes: file.size, totalBytes: file.size });
        setLastOcrPayload({ uploadedFilename: uploadedMeta.filename });

        await cacheLocalExamBlob(
          examId,
          uploadedMeta.fileId,
          uploadedMeta.mimeType,
          file
        );
      } else if (useExamPdf) {
        setLastOcrPayload({ useExamPdf: true });
        setOcrByteProgress(null);
        await onEnsurePdfReady?.();
      } else if (targetUploadedFilename) {
        setLastOcrPayload({ uploadedFilename: targetUploadedFilename });
        setOcrByteProgress(null);
      }

      // Step 2: OCR extraction (decoupled from upload; retryable without re-uploading file)
      setOcrStage('processing');
      let result;
      try {
        result = await extractAnswerKeyViaOcr(examId, {
          uploadedFilename: targetUploadedFilename,
          useExamPdf,
        });
      } catch (ocrErr) {
        setOcrStage('failed');
        const msg = ocrErr instanceof Error ? ocrErr.message : 'OCR extraction failed.';
        setOcrError(
          targetUploadedFilename
            ? `File uploaded successfully, but OCR processing failed: ${msg}`
            : `OCR processing failed: ${msg}`
        );
        return;
      }

      // Step 3: Persist extracted answers cleanly using latest answerKey ref
      setOcrStage('saving');
      try {
        const latestKey = answerKeyRef.current;
        await onSaveAnswerKeyRef.current({
          ...latestKey,
          listening: { ...latestKey.listening, ...result.listening },
          reading: { ...latestKey.reading, ...result.reading },
          duplicateFlags: result.duplicateFlags,
          unmappedItems: result.unmappedItems,
          verified: false,
          verifiedAt: null,
          source: result.source,
        });
      } catch (saveErr) {
        setOcrStage('failed');
        setOcrError(
          `OCR extracted ${result.extractedCount} answers, but saving failed: ${
            saveErr instanceof Error ? saveErr.message : 'Unknown save error'
          }`
        );
        return;
      }

      setOcrStage('ready');
      const flagsSummary: string[] = [];
      if (result.duplicateFlags.length > 0) {
        flagsSummary.push(`${result.duplicateFlags.length} duplicate(s)`);
      }
      if (result.unmappedItems.length > 0) {
        flagsSummary.push(`${result.unmappedItems.length} unmapped item(s)`);
      }

      setOcrNotice(
        `Uploaded and extracted ${result.extractedCount} answers via ${
          result.source === 'ocr_image' ? 'Image OCR' : 'PDF OCR'
        }${
          flagsSummary.length ? ` (${flagsSummary.join(', ')} flagged below)` : ''
        }. Review the analyzer and verify below before publishing.`
      );
      setMethod('manual');
    } catch (err) {
      setOcrStage('failed');
      setOcrError(err instanceof Error ? err.message : 'Answer key upload failed.');
    } finally {
      ocrInFlightRef.current = false;
    }
  };

  const canVerify =
    analysis.totalFilled === analysis.totalExpected &&
    nonMissingIssues.length === 0;

  const handleVerifyToggle = async () => {
    if (!answerKey.verified && !canVerify) return;
    await onSaveAnswerKey({
      ...answerKey,
      verified: !answerKey.verified,
      verifiedAt: !answerKey.verified ? new Date().toISOString() : null,
    });
  };

  const partsToRender =
    activeSection === 'listening'
      ? structure.listeningParts
      : structure.readingParts;

  const sectionMetaMap = useMemo(
    () => buildQuestionMetaMap(partsToRender),
    [partsToRender]
  );

  const ocrBusy =
    ocrStage === 'waiting' ||
    ocrStage === 'uploading' ||
    ocrStage === 'uploaded' ||
    ocrStage === 'processing' ||
    ocrStage === 'saving';

  const currentStageIndex =
    ocrStage === 'waiting' || ocrStage === 'uploading'
      ? 0
      : ocrStage === 'uploaded' || ocrStage === 'processing'
      ? 1
      : ocrStage === 'saving'
      ? 2
      : ocrStage === 'ready'
      ? 3
      : uploadedAkFile
      ? 1
      : 0;

  return (
    <section className="bg-white border border-neutral-200 rounded-xl p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-neutral-900">
            3. Answer Key Configuration & Analyzer
          </h2>
          <p className="text-xs text-neutral-500 mt-0.5">
            Enter manually, extract from an answer-key PDF or image (PNG/JPG/WEBP), or paste formatted answers. Supports variants like <span className="font-mono">the/a period</span>, <span className="font-mono">arm(s)</span>, and <span className="font-mono">hair(-)dryer</span>.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span className="text-xs font-mono tabular-nums text-neutral-600">
            {analysis.totalFilled}/{analysis.totalExpected} entered
          </span>
          <button
            type="button"
            disabled={!answerKey.verified && !canVerify}
            onClick={handleVerifyToggle}
            title={
              !canVerify && !answerKey.verified
                ? 'Resolve all missing or flagged issues in the analyzer before verifying.'
                : undefined
            }
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap ${
              answerKey.verified
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100'
                : canVerify
                ? 'bg-amber-600 border-amber-600 text-white hover:bg-amber-700'
                : 'bg-neutral-100 border-neutral-200 text-neutral-400 cursor-not-allowed'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            {answerKey.verified ? 'Answer Key Verified' : 'Verify Answer Key'}
          </button>
        </div>
      </div>

      {/* Method Switcher (A, B, C) */}
      <div className="flex flex-wrap items-center gap-2 border-b border-neutral-200 pb-3">
        <button
          type="button"
          onClick={() => setMethod('manual')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
            method === 'manual'
              ? 'bg-neutral-900 text-white'
              : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200/70'
          }`}
        >
          <Grid3X3 className="w-3.5 h-3.5" /> Method A — Verification Grid
        </button>
        <button
          type="button"
          onClick={() => setMethod('ocr')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
            method === 'ocr'
              ? 'bg-neutral-900 text-white'
              : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200/70'
          }`}
        >
          <FileScan className="w-3.5 h-3.5" /> Method B — Upload Answer Sheet (PDF or Image OCR)
        </button>
        <button
          type="button"
          onClick={() => setMethod('paste')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
            method === 'paste'
              ? 'bg-neutral-900 text-white'
              : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200/70'
          }`}
        >
          <ClipboardPaste className="w-3.5 h-3.5" /> Method C — Paste Answers
        </button>
      </div>

      {ocrError && (
        <div className="flex items-center justify-between gap-3 p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{ocrError}</span>
          </div>
          {lastOcrPayload && (
            <button
              type="button"
              disabled={ocrBusy}
              onClick={() =>
                handleOcrExtract(
                  lastOcrPayload.file,
                  lastOcrPayload.useExamPdf,
                  lastOcrPayload.uploadedFilename
                )
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-white border border-red-300 rounded font-medium text-red-800 hover:bg-red-100 whitespace-nowrap disabled:opacity-50"
            >
              <RefreshCw className="w-3 h-3" />{' '}
              {lastOcrPayload.uploadedFilename ? 'Retry OCR' : 'Retry'}
            </button>
          )}
        </div>
      )}

      {ocrNotice && (
        <div className="flex items-center gap-2 p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{ocrNotice}</span>
        </div>
      )}

      {/* Decoupled Answer-Key Upload + OCR + Save Stepper */}
      {ocrStage !== 'idle' && (
        <div className="p-4 border border-neutral-200 bg-neutral-50/70 rounded-xl space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-neutral-900">
              {STAGE_LABEL_TEXT[ocrStage]}
              {uploadedAkFile ? ` · ${uploadedAkFile.originalName}` : ''}
            </span>
            {ocrByteProgress && (
              <span className="font-mono tabular-nums text-neutral-600">
                {formatFileSize(ocrByteProgress.loadedBytes)} /{' '}
                {formatFileSize(ocrByteProgress.totalBytes)} ({ocrByteProgress.percent}%)
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {OCR_STAGE_STEPS.map((st, idx) => {
              const isDone =
                ocrStage === 'ready'
                  ? true
                  : ocrStage === 'failed'
                  ? idx < currentStageIndex
                  : idx < currentStageIndex;
              const isFailedStep = ocrStage === 'failed' && idx === currentStageIndex;
              const isActive =
                ocrStage !== 'ready' && ocrStage !== 'failed' && idx === currentStageIndex;
              return (
                <div
                  key={st.id}
                  className={`px-2.5 py-2 rounded-lg border text-[11px] font-medium flex items-center gap-1.5 transition-colors ${
                    isFailedStep
                      ? 'bg-red-50 border-red-300 text-red-800 font-semibold'
                      : isDone
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : isActive
                      ? 'bg-amber-50 border-amber-300 text-amber-900 font-semibold'
                      : 'bg-white border-neutral-200 text-neutral-400'
                  }`}
                >
                  {isDone ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  ) : isFailedStep ? (
                    <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                  ) : (
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        isActive ? 'bg-amber-600 animate-pulse' : 'bg-neutral-300'
                      }`}
                    />
                  )}
                  <span className="truncate">{st.label}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Method B: PDF or Image OCR Upload */}
      {method === 'ocr' && (
        <div className="border border-neutral-200 rounded-xl p-5 bg-neutral-50/50 space-y-4">
          <input
            ref={ocrInputRef}
            type="file"
            accept=".pdf,application/pdf,.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleOcrExtract(f);
              e.target.value = '';
            }}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setOcrDragging(true);
            }}
            onDragLeave={() => setOcrDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOcrDragging(false);
              const f = e.dataTransfer.files?.[0];
              if (f) handleOcrExtract(f);
            }}
            className={`border-2 border-dashed rounded-xl p-5 transition-colors ${
              ocrDragging
                ? 'border-amber-600 bg-amber-50/60'
                : 'border-neutral-300 bg-white'
            }`}
          >
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-neutral-900 flex items-center gap-2">
                  <ImageIcon className="w-4 h-4 text-amber-600" />
                  Extract Answers from Answer Sheet (PDF or Image)
                </h3>
                <p className="text-xs text-neutral-500">
                  Drag & drop a screenshot/photo (<span className="font-mono">.png</span>,{' '}
                  <span className="font-mono">.jpg</span>, <span className="font-mono">.webp</span>) or an answer-key PDF, or scan your uploaded exam booklet. Automatically reads side-by-side two-column sheets.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {hasExamPdf && (
                  <button
                    type="button"
                    disabled={ocrBusy}
                    onClick={() => handleOcrExtract(undefined, true)}
                    className="px-3.5 py-2 text-xs font-medium border border-neutral-300 bg-white rounded-lg hover:bg-neutral-50 text-neutral-800 disabled:opacity-50 whitespace-nowrap"
                  >
                    {ocrBusy ? 'Scanning...' : 'Scan Exam PDF Key Pages'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={ocrBusy}
                  onClick={() => ocrInputRef.current?.click()}
                  className="px-3.5 py-2 text-xs font-semibold bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:opacity-50 whitespace-nowrap"
                >
                  {ocrBusy ? 'Running OCR...' : 'Upload Image or PDF'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Method C: Paste Answers */}
      {method === 'paste' && (
        <div className="border border-neutral-200 rounded-xl p-5 bg-neutral-50/50 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-neutral-600">
              Paste single-column or two-column answer sheets (with <span className="font-mono">Listening</span> / <span className="font-mono">Reading</span> headers or <span className="font-mono">Part 1..6</span> headings). Variants like <span className="font-mono">30. the/a period</span> or <span className="font-mono">32. arm(s)</span> expand automatically.
            </div>
            <div className="inline-flex p-0.5 bg-neutral-200/70 rounded-md text-xs shrink-0">
              {(['auto', 'listening', 'reading'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setPasteTarget(t)}
                  className={`px-2.5 py-1 rounded capitalize font-medium ${
                    pasteTarget === t ? 'bg-white text-neutral-900 shadow-sm' : 'text-neutral-600'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          <textarea
            rows={8}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={`Listening\nPart 1\n1. B\n2. B\n30. the/a period\n32. arm(s)\n35. hair(-)dryer\n\nReading\nPart 1\n1. taxis\n2. flying`}
            className="w-full p-3 text-xs font-mono border border-neutral-200 rounded-lg bg-white focus:outline-none focus:border-amber-600"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-neutral-600 tabular-nums space-x-3">
              <span>
                Detected <strong className="text-neutral-900">{parsedPastePreview.parsedCount}</strong> answers (
                {Object.keys(parsedPastePreview.listening).length} Listening,{' '}
                {Object.keys(parsedPastePreview.reading).length} Reading)
              </span>
              {parsedPastePreview.duplicateFlags.length > 0 && (
                <span className="text-amber-700 font-medium">
                  · {parsedPastePreview.duplicateFlags.length} duplicate(s)
                </span>
              )}
              {parsedPastePreview.unmappedItems.length > 0 && (
                <span className="text-amber-700 font-medium">
                  · {parsedPastePreview.unmappedItems.length} unmapped line(s)
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={parsedPastePreview.parsedCount === 0}
              onClick={handleApplyPaste}
              className="px-4 py-2 text-xs font-semibold bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-40"
            >
              Distribute into Answer Grid
            </button>
          </div>
        </div>
      )}

      {/* Answer Key Analyzer Summary & Issue Resolver */}
      <div
        className={`rounded-xl border p-4 space-y-3 ${
          analysis.isClean
            ? 'bg-emerald-50/50 border-emerald-200'
            : 'bg-amber-50/60 border-amber-200'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold">
            {analysis.isClean ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                <span className="text-emerald-900">
                  Answer Analyzer: All {analysis.totalExpected} answers are complete and valid.
                </span>
              </>
            ) : (
              <>
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                <span className="text-amber-950">
                  Answer Analyzer: {analysis.missingListening.length + analysis.missingReading.length} missing ·{' '}
                  {nonMissingIssues.length} review item(s)
                </span>
              </>
            )}
          </div>
          {!analysis.isClean && (
            <div className="text-[11px] text-amber-900 font-mono tabular-nums">
              {analysis.missingListening.length > 0 && (
                <span className="mr-3">
                  Missing L: {analysis.missingListening.slice(0, 8).join(', ')}
                  {analysis.missingListening.length > 8 ? '…' : ''}
                </span>
              )}
              {analysis.missingReading.length > 0 && (
                <span>
                  Missing R: {analysis.missingReading.slice(0, 8).join(', ')}
                  {analysis.missingReading.length > 8 ? '…' : ''}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Non-missing flagged issues (format mismatches, duplicates, uncertain OCR) */}
        {nonMissingIssues.filter((i) => i.kind !== 'unmapped').length > 0 && (
          <div className="space-y-1.5">
            {nonMissingIssues
              .filter((i) => i.kind !== 'unmapped')
              .map((issue, idx) => (
                <div
                  key={`${issue.section}_${issue.questionNumber}_${issue.kind}_${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-white border border-amber-200 rounded-lg text-xs"
                >
                  <button
                    type="button"
                    onClick={() => setActiveSection(issue.section)}
                    className="text-left text-neutral-800 hover:underline flex-1 min-w-[220px]"
                  >
                    <span className="font-semibold uppercase text-[10px] text-amber-800 mr-1.5">
                      [{issue.kind.replace('_', ' ')}]
                    </span>
                    {issue.message}
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {issue.kind === 'uncertain' && (
                      <button
                        type="button"
                        onClick={() => confirmUncertainEntry(issue.section, issue.questionNumber)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-emerald-50 border border-emerald-300 text-emerald-800 rounded hover:bg-emerald-100"
                      >
                        <Check className="w-3 h-3" /> Confirm Value
                      </button>
                    )}
                    {issue.kind === 'duplicate' && (
                      <button
                        type="button"
                        onClick={() => dismissDuplicateFlag(issue.section, issue.questionNumber)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-neutral-100 border border-neutral-300 text-neutral-700 rounded hover:bg-neutral-200"
                      >
                        Keep Current
                      </button>
                    )}
                  </div>
                </div>
              ))}
          </div>
        )}

        {/* Unmapped items with inline assignment */}
        {(answerKey.unmappedItems?.length ?? 0) > 0 && (
          <div className="space-y-2 pt-1">
            <div className="text-[11px] font-semibold text-amber-950">
              Unmapped Extracted Lines ({answerKey.unmappedItems!.length}) — Assign to a Question or Dismiss:
            </div>
            {answerKey.unmappedItems!.map((item) => {
              const draft = unmapAssign[item.id] ?? {
                section: item.suggestedSection ?? 'listening',
                questionNumber: item.suggestedQuestion ?? 1,
              };
              return (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-white border border-amber-200 rounded-lg text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-mono font-medium text-neutral-900">
                      "{item.rawText}"
                    </span>
                    <span className="text-neutral-500 ml-2 text-[11px]">{item.reason}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <select
                      value={draft.section}
                      onChange={(e) =>
                        setUnmapAssign((prev) => ({
                          ...prev,
                          [item.id]: {
                            ...draft,
                            section: e.target.value as 'listening' | 'reading',
                          },
                        }))
                      }
                      className="px-2 py-1 border border-neutral-200 rounded bg-white text-xs"
                    >
                      <option value="listening">Listening</option>
                      <option value="reading">Reading</option>
                    </select>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={draft.questionNumber}
                      onChange={(e) =>
                        setUnmapAssign((prev) => ({
                          ...prev,
                          [item.id]: {
                            ...draft,
                            questionNumber: Math.max(1, Number(e.target.value) || 1),
                          },
                        }))
                      }
                      className="w-14 px-2 py-1 border border-neutral-200 rounded font-mono text-xs text-center tabular-nums"
                    />
                    <button
                      type="button"
                      onClick={() => handleAssignUnmapped(item)}
                      className="px-2.5 py-1 bg-neutral-900 text-white rounded text-[11px] font-medium hover:bg-neutral-800"
                    >
                      Assign
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDismissUnmapped(item.id)}
                      className="p-1 text-neutral-400 hover:text-neutral-700"
                      title="Dismiss line"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Answer Grid (Always visible for verification & manual edits, supports mixed groups per part) */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex p-1 bg-neutral-100 rounded-lg text-xs">
            <button
              type="button"
              onClick={() => setActiveSection('listening')}
              className={`px-3 py-1.5 rounded-md font-medium tabular-nums ${
                activeSection === 'listening'
                  ? 'bg-white text-neutral-900 shadow-sm'
                  : 'text-neutral-600 hover:text-neutral-900'
              }`}
            >
              Listening ({lFilled}/{lNums.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('reading')}
              className={`px-3 py-1.5 rounded-md font-medium tabular-nums ${
                activeSection === 'reading'
                  ? 'bg-white text-neutral-900 shadow-sm'
                  : 'text-neutral-600 hover:text-neutral-900'
              }`}
            >
              Reading ({rFilled}/{rNums.length})
            </button>
          </div>

          <span className="text-[11px] text-neutral-500">
            Click quick buttons or edit text directly (use <span className="font-mono">/</span> for multiple acceptable answers)
          </span>
        </div>

        <div className="space-y-4">
          {partsToRender.map((part) => {
            const groups = getEffectiveGroupsForPart(part);

            return (
              <div
                key={`${activeSection}_part_${part.partNumber}`}
                className="border border-neutral-200 rounded-lg p-3.5 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-neutral-900">
                    Part {part.partNumber} · Questions {part.startQuestion}–{part.endQuestion}
                  </span>
                  <span className="text-neutral-500 capitalize">
                    {groups.length > 1
                      ? `Mixed formats (${groups.length} groups)`
                      : groups[0]?.questionType.replace('_', ' ') ?? part.questionType.replace('_', ' ')}
                  </span>
                </div>

                {groups.map((grp) => {
                  const qList: number[] = [];
                  for (let q = grp.startQuestion; q <= grp.endQuestion; q++) qList.push(q);

                  return (
                    <div key={grp.id} className="space-y-2">
                      {groups.length > 1 && (
                        <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 bg-neutral-50 border border-neutral-200/80 rounded text-[11px]">
                          <span className="font-semibold text-neutral-800 capitalize">
                            Q{grp.startQuestion}–{grp.endQuestion} · {grp.questionType.replace('_', ' ')}
                          </span>
                          {grp.instruction && (
                            <span className="text-neutral-500 truncate max-w-md">
                              {grp.instruction}
                            </span>
                          )}
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                        {qList.map((qNum) => {
                          const entry = answerKey[activeSection][qNum];
                          const meta = sectionMetaMap.get(qNum);
                          const qType = meta?.questionType ?? part.questionType;
                          const opts = meta?.options ?? ['A', 'B', 'C', 'D'];
                          const optLabels = meta?.optionLabels;
                          const warningKind = warningByQuestion.get(`${activeSection}_${qNum}`);

                          return (
                            <AnswerKeyQuestionCell
                              key={`${activeSection}_${qNum}`}
                              section={activeSection}
                              qNum={qNum}
                              entry={entry}
                              qType={qType}
                              opts={opts}
                              optLabels={optLabels}
                              warningKind={warningKind}
                              onUpdateAnswer={updateAnswer}
                              onSetSingleOption={setSingleOption}
                            />
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
});
