import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Clock,
  Headphones,
  BookOpen,
  CheckCircle2,
  XCircle,
  Send,
  ChevronLeft,
  ChevronRight,
  AlertTriangle,
  Layers,
  Lock,
  PauseCircle,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  Examination,
  ListeningPartNumber,
  QuestionGroupConfig,
  QuestionType,
  Submission,
} from '../types/exam';
import {
  formatDuration,
  formatPageList,
  getEffectiveGroupsForPart,
  getQuestionNumbersForParts,
  resolvePdfPageSelection,
} from '../utils/examUtils';
import {
  ApiSyncError,
  applySessionTimerOverride,
  fetchStudentSessionStatus,
  submitExaminationAnswers,
  verifyAdminTimerOverride,
} from '../utils/api';
import { clearRunnerDraft, saveRunnerDraft } from '../utils/examCache';
import { PdfViewer } from './PdfViewer';
import { AudioPreviewPlayer } from './AudioPreviewPlayer';
import { BufferedTextInput, SaveFlushProvider } from './BufferedInputs';

interface ExaminationRunnerProps {
  exam: Examination;
  mode: 'preview' | 'student';
  studentName?: string;
  studentCode?: string;
  onExit: () => void;
  onSubmitted?: (submission: Submission) => void;
  onEnsureExamForSubmit?: (examId: string) => Promise<boolean>;
}

function getOptionGridClass(
  qType: QuestionType,
  optionCount: number,
  hasDescriptiveLabels: boolean
): string {
  if (hasDescriptiveLabels) {
    if (optionCount <= 2) return 'grid-cols-2';
    if (optionCount === 3) return 'grid-cols-1 sm:grid-cols-3';
    return 'grid-cols-1 sm:grid-cols-2';
  }

  if (qType === 'matching') {
    if (optionCount <= 2) return 'grid-cols-2';
    if (optionCount === 3) return 'grid-cols-3';
    if (optionCount === 4) return 'grid-cols-4';
    if (optionCount === 5) return 'grid-cols-5';
    if (optionCount === 6) return 'grid-cols-3 sm:grid-cols-6';
    if (optionCount <= 8) return 'grid-cols-4';
    return 'grid-cols-5';
  }

  // Multiple Choice, True/False, True/False/Not Given — strictly equal 1/N width across full area
  if (optionCount <= 1) return 'grid-cols-1';
  if (optionCount === 2) return 'grid-cols-2';
  if (optionCount === 3) return 'grid-cols-3';
  if (optionCount === 4) return 'grid-cols-4';
  if (optionCount === 5) return 'grid-cols-5';
  if (optionCount === 6) return 'grid-cols-3 sm:grid-cols-6';
  return 'grid-cols-4';
}

function formatOptionButtonText(
  opt: string,
  qType: QuestionType,
  optionLabels?: Record<string, string>
): string {
  const explicitLabel = optionLabels?.[opt];
  if (explicitLabel) {
    return `${opt} · ${explicitLabel}`;
  }
  if (qType === 'tfni' || qType === 'true_false') {
    const upper = opt.trim().toUpperCase();
    if (upper === 'T' || upper === 'TRUE') return 'True';
    if (upper === 'F' || upper === 'FALSE') return 'False';
    if (upper === 'NG' || upper === 'NOT GIVEN') return 'Not Given';
    if (upper === 'NI' || upper === 'NO INFORMATION') return 'No Info';
  }
  return opt;
}

function formatGroupTypeLabel(grp: QuestionGroupConfig): string {
  switch (grp.questionType) {
    case 'multiple_choice':
      return `Multiple Choice (${grp.options?.length ?? 4} options)`;
    case 'true_false':
      return 'True / False';
    case 'tfni':
      return 'True / False / Not Given';
    case 'gap_fill':
      return 'Gap Fill';
    case 'matching':
      return 'Matching';
    case 'short_answer':
      return 'Short Answer';
    default:
      return String(grp.questionType).replace('_', ' ');
  }
}

interface ExamTimerBadgeProps {
  totalDurationSeconds: number;
  timerDisabled: boolean;
  stopped: boolean;
  remainingSecondsRef: React.MutableRefObject<number>;
}

const ExamTimerBadge: React.FC<ExamTimerBadgeProps> = React.memo(
  ({ totalDurationSeconds, timerDisabled, stopped, remainingSecondsRef }) => {
    const [remainingSeconds, setRemainingSeconds] = useState<number>(totalDurationSeconds);

    useEffect(() => {
      remainingSecondsRef.current = remainingSeconds;
    }, [remainingSeconds, remainingSecondsRef]);

    useEffect(() => {
      if (stopped || timerDisabled) return;
      const timer = window.setInterval(() => {
        setRemainingSeconds((prev) => {
          const next = prev > 0 ? prev - 1 : 0;
          remainingSecondsRef.current = next;
          return next;
        });
      }, 1000);
      return () => window.clearInterval(timer);
    }, [stopped, timerDisabled, remainingSecondsRef]);

    return (
      <div
        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-xs font-mono tabular-nums font-medium ${
          timerDisabled
            ? 'bg-amber-50 border-amber-300 text-amber-900'
            : remainingSeconds < 300
            ? 'bg-red-50 border-red-200 text-red-700'
            : 'bg-neutral-50 border-neutral-200 text-neutral-800'
        }`}
      >
        {timerDisabled ? (
          <>
            <PauseCircle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
            <span className="font-sans font-semibold">Timer Disabled (Admin)</span>
          </>
        ) : (
          <>
            <Clock className="w-3.5 h-3.5 shrink-0" />
            <span>{formatDuration(remainingSeconds)}</span>
          </>
        )}
      </div>
    );
  }
);

interface RunnerPdfPaneProps {
  examId: string;
  pdfFileId?: string;
  pdfUrl?: string;
  listeningPages: number[];
  readingPages: number[];
  combinedPdfMode: boolean;
  section: 'listening' | 'reading';
  currentPage: number;
  visibleAllowedPages: number[];
  onToggleCombined: () => void;
  onPageChange: (page: number) => void;
}

const RunnerPdfPane: React.FC<RunnerPdfPaneProps> = React.memo(
  ({
    examId,
    pdfFileId,
    pdfUrl,
    listeningPages,
    readingPages,
    combinedPdfMode,
    section,
    currentPage,
    visibleAllowedPages,
    onToggleCombined,
    onPageChange,
  }) => {
    return (
      <div className="lg:col-span-7 flex flex-col min-h-0 border-b lg:border-b-0 lg:border-r border-neutral-200 bg-neutral-100">
        {pdfUrl ? (
          <div className="flex flex-col h-full min-h-0">
            <div className="bg-white border-b border-neutral-200 px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
              <span className="text-neutral-600 font-medium truncate tabular-nums">
                {combinedPdfMode
                  ? `Combined Paper · Listening p.${formatPageList(listeningPages)} & Reading p.${formatPageList(readingPages)}`
                  : section === 'listening'
                  ? `Listening Paper · Pages ${formatPageList(listeningPages)}`
                  : `Reading Paper · Pages ${formatPageList(readingPages)}`}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={onToggleCombined}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs font-medium transition-colors ${
                    combinedPdfMode
                      ? 'bg-neutral-900 border-neutral-900 text-white'
                      : 'border-neutral-200 text-neutral-700 hover:bg-neutral-50'
                  }`}
                >
                  <Layers className="w-3 h-3" />
                  <span>{combinedPdfMode ? 'Section Only' : 'Combined Paper'}</span>
                </button>
              </div>
            </div>
            <PdfViewer
              url={pdfUrl}
              examId={examId}
              fileId={pdfFileId}
              currentPage={currentPage}
              onPageChange={onPageChange}
              allowedPages={visibleAllowedPages}
              continuousScroll
              allowModeToggle
              className="flex-1 min-h-0 border-0 rounded-none"
            />
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center p-8 text-sm text-neutral-500">
            No examination PDF uploaded yet.
          </div>
        )}
      </div>
    );
  }
);

interface RunnerQuestionRowProps {
  section: 'listening' | 'reading';
  qNum: number;
  currentVal: string;
  qType: QuestionType;
  options: string[];
  optionLabels?: Record<string, string>;
  hasDescriptiveLabels: boolean;
  gridColsClass: string;
  isMultiRowGrid: boolean;
  onSetAnswer: (sec: 'listening' | 'reading', qNum: number, value: string) => void;
}

const RunnerQuestionRow: React.FC<RunnerQuestionRowProps> = React.memo(
  ({
    section,
    qNum,
    currentVal,
    qType,
    options,
    optionLabels,
    hasDescriptiveLabels,
    gridColsClass,
    isMultiRowGrid,
    onSetAnswer,
  }) => {
    const commitText = useCallback(
      (next: string) => {
        onSetAnswer(section, qNum, next);
      },
      [onSetAnswer, section, qNum]
    );

    return (
      <div
        className={`flex gap-3 p-3 border border-neutral-200 rounded-xl bg-white ${
          isMultiRowGrid ? 'items-start' : 'items-center'
        }`}
      >
        <div className={`shrink-0 ${isMultiRowGrid ? 'pt-0.5' : ''}`}>
          <span className="w-8 h-8 rounded-lg bg-neutral-100 text-neutral-900 font-mono text-xs font-semibold tabular-nums flex items-center justify-center border border-neutral-200/70">
            {qNum}
          </span>
        </div>

        {qType === 'gap_fill' || qType === 'short_answer' ? (
          <div className="flex-1 min-w-0">
            <BufferedTextInput
              type="text"
              value={currentVal}
              onCommit={commitText}
              debounceMs={140}
              commitOnEnter
              placeholder={
                qType === 'short_answer'
                  ? 'Write your answer...'
                  : 'Type word or number...'
              }
              aria-label={`Question ${qNum} answer`}
              className="w-full min-h-[40px] px-3.5 py-2 text-sm border border-neutral-300 rounded-lg bg-neutral-50/40 focus:bg-white focus:outline-none focus:ring-2 focus:ring-amber-600/20 focus:border-amber-600 text-neutral-900 placeholder:text-neutral-400"
            />
          </div>
        ) : (
          <div className={`flex-1 min-w-0 grid gap-2 ${gridColsClass}`}>
            {options.map((opt) => {
              const selected = currentVal.toUpperCase() === opt.toUpperCase();
              const labelText = formatOptionButtonText(opt, qType, optionLabels);
              return (
                <button
                  key={opt}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onSetAnswer(section, qNum, selected ? '' : opt)}
                  className={`w-full min-w-0 min-h-[40px] px-2.5 py-2 rounded-lg border text-xs font-semibold leading-tight transition-colors flex items-center ${
                    hasDescriptiveLabels && qType === 'matching'
                      ? 'justify-start text-left'
                      : 'justify-center text-center'
                  } ${
                    selected
                      ? 'bg-amber-600 border-amber-600 text-white shadow-xs'
                      : 'bg-white border-neutral-200 text-neutral-800 hover:border-amber-400 hover:bg-amber-50/40'
                  }`}
                >
                  <span className="break-words">{labelText}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }
);

export const ExaminationRunner: React.FC<ExaminationRunnerProps> = ({
  exam,
  mode,
  studentName = 'Administrator Preview',
  studentCode = 'PREVIEW',
  onExit,
  onSubmitted,
  onEnsureExamForSubmit,
}) => {
  const pageSelection = useMemo(
    () => (exam.pdf ? resolvePdfPageSelection(exam.pdf) : null),
    [exam.pdf]
  );

  const [section, setSection] = useState<'listening' | 'reading'>('listening');
  const [partIndex, setPartIndex] = useState<number>(0);
  const [combinedPdfMode, setCombinedPdfMode] = useState<boolean>(false);
  const [currentPage, setCurrentPage] = useState<number>(
    pageSelection?.listeningPages[0] ?? 1
  );

  const [listeningAnswers, setListeningAnswers] = useState<Record<number, string>>({});
  const [readingAnswers, setReadingAnswers] = useState<Record<number, string>>({});
  const listeningAnswersRef = useRef<Record<number, string>>({});
  const readingAnswersRef = useRef<Record<number, string>>({});

  const flushInputsRef = useRef<() => void>(() => {});
  const handleExposeFlushAll = useCallback((fn: () => void) => {
    flushInputsRef.current = fn;
  }, []);

  const [startedAt] = useState<string>(() => new Date().toISOString());
  const totalDurationSeconds = (exam.session.durationMinutes || 110) * 60;
  const remainingSecondsRef = useRef<number>(totalDurationSeconds);
  const [timerDisabled, setTimerDisabled] = useState<boolean>(
    Boolean(exam.session.timerDisabled)
  );

  // Discreet administrator-only timer override modal (password verified on server)
  const [showAdminModal, setShowAdminModal] = useState<boolean>(false);
  const [adminNameInput, setAdminNameInput] = useState<string>('Administrator');
  const [adminPasswordInput, setAdminPasswordInput] = useState<string>('');
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminReasonInput, setAdminReasonInput] = useState<string>('');
  const [adminBusy, setAdminBusy] = useState<boolean>(false);
  const [adminError, setAdminError] = useState<string | null>(null);

  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<Submission | null>(null);

  // Sync live session timer status from server during active student examination
  useEffect(() => {
    if (mode !== 'student' || result) return;
    let active = true;
    const poll = () => {
      fetchStudentSessionStatus(exam.id)
        .then((status) => {
          if (!active) return;
          setTimerDisabled(Boolean(status.timerDisabled));
        })
        .catch(() => {});
    };
    const interval = window.setInterval(poll, 5000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [exam.id, mode, result]);

  const handleVerifyAdminPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminBusy(true);
    setAdminError(null);
    try {
      const verified = await verifyAdminTimerOverride({
        password: adminPasswordInput,
        adminName: adminNameInput.trim() || 'Administrator',
        examId: exam.id,
      });
      setAdminToken(verified.token);
      setAdminPasswordInput('');
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setAdminBusy(false);
    }
  };

  const handleToggleTimerOverride = async (action: 'disable' | 'enable') => {
    if (!adminToken) return;
    setAdminBusy(true);
    setAdminError(null);
    try {
      const res = await applySessionTimerOverride(exam.id, adminToken, {
        action,
        reason: adminReasonInput.trim() || undefined,
      });
      setTimerDisabled(Boolean(res.exam.session.timerDisabled));
      setAdminReasonInput('');
      setShowAdminModal(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Timer override failed.';
      setAdminError(msg);
      if (/authorization/i.test(msg)) {
        setAdminToken(null);
      }
    } finally {
      setAdminBusy(false);
    }
  };

  const closeAdminModal = () => {
    setShowAdminModal(false);
    setAdminPasswordInput('');
    setAdminError(null);
    setAdminToken(null);
  };

  const activeParts =
    section === 'listening'
      ? exam.structure.listeningParts
      : exam.structure.readingParts;
  const currentPart = activeParts[partIndex] ?? activeParts[0];

  // Strictly only Listening pages during Listening, Reading pages during Reading (never Answer Key or Excluded pages!)
  const visibleAllowedPages = useMemo(() => {
    if (!pageSelection) return [];
    if (combinedPdfMode) {
      return [...pageSelection.listeningPages, ...pageSelection.readingPages];
    }
    return section === 'listening'
      ? pageSelection.listeningPages
      : pageSelection.readingPages;
  }, [pageSelection, section, combinedPdfMode]);

  const handleSwitchSection = (nextSection: 'listening' | 'reading') => {
    flushInputsRef.current();
    setSection(nextSection);
    setPartIndex(0);
    if (pageSelection) {
      const targetPage =
        nextSection === 'listening'
          ? pageSelection.listeningPages[0]
          : pageSelection.readingPages[0];
      if (targetPage) setCurrentPage(targetPage);
    }
  };

  const partGroups = useMemo(
    () => (currentPart ? getEffectiveGroupsForPart(currentPart) : []),
    [currentPart]
  );

  const allListeningNums = useMemo(
    () => getQuestionNumbersForParts(exam.structure.listeningParts),
    [exam.structure.listeningParts]
  );
  const allReadingNums = useMemo(
    () => getQuestionNumbersForParts(exam.structure.readingParts),
    [exam.structure.readingParts]
  );

  const listeningAnsweredCount = useMemo(
    () =>
      allListeningNums.filter((q) => (listeningAnswers[q] ?? '').trim().length > 0).length,
    [allListeningNums, listeningAnswers]
  );
  const readingAnsweredCount = useMemo(
    () =>
      allReadingNums.filter((q) => (readingAnswers[q] ?? '').trim().length > 0).length,
    [allReadingNums, readingAnswers]
  );

  const setAnswer = useCallback(
    (sec: 'listening' | 'reading', qNum: number, value: string) => {
      if (sec === 'listening') {
        const next = { ...listeningAnswersRef.current, [qNum]: value };
        listeningAnswersRef.current = next;
        setListeningAnswers(next);
      } else {
        const next = { ...readingAnswersRef.current, [qNum]: value };
        readingAnswersRef.current = next;
        setReadingAnswers(next);
      }
    },
    []
  );

  const handleToggleCombinedPdf = useCallback(() => {
    setCombinedPdfMode((v) => !v);
  }, []);

  const handleSubmit = async () => {
    flushInputsRef.current();
    setSubmitting(true);
    setSubmitError(null);
    const usedSeconds = Math.max(1, totalDurationSeconds - remainingSecondsRef.current);
    const payload = {
      examId: exam.id,
      studentName,
      studentCode,
      startedAt,
      durationUsedSeconds: usedSeconds,
      listeningAnswers: listeningAnswersRef.current,
      readingAnswers: readingAnswersRef.current,
      isPreview: mode === 'preview',
    };
    const draftKey = `pending_submit_${exam.id}_${studentCode}`;

    try {
      let sub: Submission;
      try {
        sub = await submitExaminationAnswers(payload);
      } catch (err) {
        if (
          err instanceof ApiSyncError &&
          err.status === 404 &&
          onEnsureExamForSubmit
        ) {
          const restored = await onEnsureExamForSubmit(exam.id);
          if (restored) {
            sub = await submitExaminationAnswers(payload);
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      await clearRunnerDraft(draftKey);
      setResult(sub);
      setConfirmSubmit(false);
      onSubmitted?.(sub);
    } catch (err) {
      await saveRunnerDraft({
        draftKey,
        examId: exam.id,
        listeningAnswers: listeningAnswersRef.current,
        readingAnswers: readingAnswersRef.current,
        updatedAt: new Date().toISOString(),
      });
      const baseMsg = err instanceof Error ? err.message : 'Submission failed.';
      setSubmitError(`${baseMsg} Your responses have been saved locally.`);
    } finally {
      setSubmitting(false);
    }
  };

  const activeListeningPartNum = (currentPart?.partNumber ?? 1) as ListeningPartNumber;
  const partAudio =
    exam.audio.mode === 'separate'
      ? exam.audio.parts[activeListeningPartNum]
      : exam.audio.continuousFile;
  const partSegment =
    exam.audio.mode === 'continuous'
      ? exam.audio.segments[activeListeningPartNum]
      : undefined;

  if (result) {
    return (
      <div className="min-h-screen bg-neutral-50 py-8 px-6">
        <div className="max-w-4xl mx-auto bg-white border border-neutral-200 rounded-xl overflow-hidden">
          <div className="px-6 py-5 border-b border-neutral-200 flex items-center justify-between gap-4">
            <div>
              <p className="text-xs font-medium text-neutral-500">
                {mode === 'preview' ? 'Preview Dry-Run Result' : 'Examination Submitted'} · {result.studentCode}
              </p>
              <h1 className="text-xl font-semibold text-neutral-900 mt-0.5">{result.examName}</h1>
            </div>
            <button
              type="button"
              onClick={onExit}
              className="px-4 py-2 text-sm font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 transition-colors whitespace-nowrap"
            >
              {mode === 'preview' ? 'Return to Builder' : 'Exit Examination'}
            </button>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 divide-y md:divide-y-0 md:divide-x divide-neutral-200 border-b border-neutral-200">
            <div className="p-5">
              <div className="text-xs text-neutral-500">Total Score</div>
              <div className="text-2xl font-semibold text-neutral-900 tabular-nums mt-1">
                {result.totalScore} / {result.totalMax}
              </div>
              <div className="text-xs text-neutral-600 tabular-nums mt-0.5">
                {result.percentage}% overall
              </div>
            </div>
            <div className="p-5">
              <div className="text-xs text-neutral-500">CEFR Band</div>
              <div className="text-2xl font-semibold text-amber-700 tabular-nums mt-1">
                {result.cefrBand}
              </div>
              <div className="text-xs text-neutral-600 mt-0.5">Estimated level</div>
            </div>
            <div className="p-5">
              <div className="text-xs text-neutral-500">Listening</div>
              <div className="text-2xl font-semibold text-neutral-900 tabular-nums mt-1">
                {result.listeningScore} / {result.listeningMax}
              </div>
              <div className="text-xs text-neutral-600 tabular-nums mt-0.5">
                {exam.structure.listeningParts.length} parts assessed
              </div>
            </div>
            <div className="p-5">
              <div className="text-xs text-neutral-500">Reading</div>
              <div className="text-2xl font-semibold text-neutral-900 tabular-nums mt-1">
                {result.readingScore} / {result.readingMax}
              </div>
              <div className="text-xs text-neutral-600 tabular-nums mt-0.5">
                {exam.structure.readingParts.length} parts assessed
              </div>
            </div>
          </div>

          <div className="p-6">
            <h2 className="text-sm font-semibold text-neutral-900 mb-3">
              Item-by-Item Verification
            </h2>
            <div className="border border-neutral-200 rounded-lg overflow-hidden max-h-[420px] overflow-y-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600 sticky top-0">
                  <tr>
                    <th className="py-2.5 px-3 font-medium">Section</th>
                    <th className="py-2.5 px-3 font-medium">Q#</th>
                    <th className="py-2.5 px-3 font-medium">Response</th>
                    <th className="py-2.5 px-3 font-medium">Accepted Answer(s)</th>
                    <th className="py-2.5 px-3 font-medium text-right">Result</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100">
                  {result.itemResults.map((item) => (
                    <tr key={`${item.section}_${item.questionNumber}`} className="hover:bg-neutral-50/70">
                      <td className="py-2 px-3 capitalize text-neutral-700">{item.section}</td>
                      <td className="py-2 px-3 font-mono tabular-nums font-medium text-neutral-900">
                        {item.questionNumber}
                      </td>
                      <td className="py-2 px-3 font-mono text-neutral-800">
                        {item.studentAnswer || <span className="text-neutral-400 italic">blank</span>}
                      </td>
                      <td className="py-2 px-3 font-mono text-neutral-600">
                        {item.correctAnswers.join(' / ') || '—'}
                      </td>
                      <td className="py-2 px-3 text-right">
                        {item.isCorrect ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" /> Correct
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-red-600 font-medium">
                            <XCircle className="w-3.5 h-3.5" /> Incorrect
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <SaveFlushProvider onExposeFlushAll={handleExposeFlushAll}>
    <div className="h-screen flex flex-col bg-neutral-100 overflow-hidden">
      {/* Distraction-Free Examination Top Bar */}
      <header className="bg-white border-b border-neutral-200 px-4 sm:px-5 py-2.5 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 sm:gap-4 min-w-0">
          <button
            type="button"
            onClick={onExit}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-200 rounded-md text-neutral-700 hover:bg-neutral-50 transition-colors whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            {mode === 'preview' ? 'Exit Preview' : 'Leave'}
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-neutral-500">
              <span className="font-semibold text-neutral-900 truncate">{exam.name}</span>
              <span aria-hidden="true" className="hidden sm:inline">·</span>
              <span className="whitespace-nowrap hidden sm:inline">
                {mode === 'preview' ? 'Administrator Preview' : `${studentName} (${studentCode})`}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2.5 sm:gap-3.5 shrink-0">
          <div className="hidden md:flex items-center gap-3 text-xs text-neutral-600 tabular-nums">
            <span>
              Listening: <strong className="text-neutral-900">{listeningAnsweredCount}/{allListeningNums.length}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Reading: <strong className="text-neutral-900">{readingAnsweredCount}/{allReadingNums.length}</strong>
            </span>
          </div>

          <div className="flex items-center gap-1">
            <ExamTimerBadge
              totalDurationSeconds={totalDurationSeconds}
              timerDisabled={timerDisabled}
              stopped={Boolean(result)}
              remainingSecondsRef={remainingSecondsRef}
            />

            <button
              type="button"
              onClick={() => setShowAdminModal(true)}
              aria-label="Administrator timer override"
              title="Administrator"
              className="p-1.5 rounded-md text-neutral-400 hover:text-neutral-700 hover:bg-neutral-100 transition-colors"
            >
              <Lock className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              flushInputsRef.current();
              setConfirmSubmit(true);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-1.5 text-xs font-semibold bg-amber-600 text-white rounded-md hover:bg-amber-700 transition-colors whitespace-nowrap shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
            {mode === 'preview' ? 'Test Submit & Score' : 'Submit Examination'}
          </button>
        </div>
      </header>

      {/* Discreet Administrator Timer Override Modal */}
      {showAdminModal && (
        <div
          className="fixed inset-0 z-50 bg-neutral-900/40 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-timer-override-title"
        >
          <div className="bg-white border border-neutral-200 rounded-xl shadow-lg w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 border-b border-neutral-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-amber-600" />
                <h2 id="admin-timer-override-title" className="text-sm font-semibold text-neutral-900">
                  Administrator Timer Override
                </h2>
              </div>
              <button
                type="button"
                onClick={closeAdminModal}
                aria-label="Close dialog"
                className="p-1 text-neutral-400 hover:text-neutral-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {adminError && (
                <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                  {adminError}
                </div>
              )}

              {!adminToken ? (
                <form onSubmit={handleVerifyAdminPassword} className="space-y-3.5">
                  <p className="text-xs text-neutral-600">
                    Enter administrator credentials to authorize disabling or re-enabling the examination timer for this session.
                  </p>
                  <div className="space-y-1">
                    <label htmlFor="runner-admin-name" className="text-xs font-medium text-neutral-700 block">
                      Administrator Name
                    </label>
                    <input
                      id="runner-admin-name"
                      type="text"
                      required
                      value={adminNameInput}
                      onChange={(e) => setAdminNameInput(e.target.value)}
                      className="w-full px-3 py-2 text-xs border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="runner-admin-password" className="text-xs font-medium text-neutral-700 block">
                      Override Password
                    </label>
                    <input
                      id="runner-admin-password"
                      type="password"
                      required
                      autoFocus
                      value={adminPasswordInput}
                      onChange={(e) => setAdminPasswordInput(e.target.value)}
                      placeholder="Enter override password"
                      className="w-full px-3 py-2 text-xs border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={closeAdminModal}
                      className="px-3.5 py-2 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-700 hover:bg-neutral-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={adminBusy}
                      className="px-4 py-2 text-xs font-semibold bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-50"
                    >
                      {adminBusy ? 'Verifying...' : 'Verify & Unlock'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="space-y-4">
                  <div className="p-3 rounded-lg bg-neutral-50 border border-neutral-200 text-xs flex items-center justify-between">
                    <span className="text-neutral-600">Current Timer State:</span>
                    <span
                      className={`font-semibold ${
                        timerDisabled ? 'text-amber-700' : 'text-emerald-700'
                      }`}
                    >
                      {timerDisabled ? 'Disabled (Paused)' : 'Active Countdown'}
                    </span>
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="runner-override-reason" className="text-xs font-medium text-neutral-700 block">
                      Audit Note (optional)
                    </label>
                    <input
                      id="runner-override-reason"
                      type="text"
                      value={adminReasonInput}
                      onChange={(e) => setAdminReasonInput(e.target.value)}
                      placeholder="e.g., Technical accommodation or proctor pause"
                      className="w-full px-3 py-2 text-xs border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
                    />
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={closeAdminModal}
                      className="px-3.5 py-2 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-700 hover:bg-neutral-50"
                    >
                      Close
                    </button>
                    {timerDisabled ? (
                      <button
                        type="button"
                        disabled={adminBusy}
                        onClick={() => handleToggleTimerOverride('enable')}
                        className="px-4 py-2 text-xs font-semibold bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {adminBusy ? 'Updating...' : 'Re-enable Timer'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={adminBusy}
                        onClick={() => handleToggleTimerOverride('disable')}
                        className="px-4 py-2 text-xs font-semibold bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:opacity-50"
                      >
                        {adminBusy ? 'Updating...' : 'Disable Timer'}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Inline Submit Confirmation Bar */}
      {confirmSubmit && (
        <div className="bg-amber-50 border-b border-amber-200 px-5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs shrink-0">
          <div className="flex items-center gap-2 text-amber-900">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>
              You have answered{' '}
              <strong className="tabular-nums">
                {listeningAnsweredCount + readingAnsweredCount} of{' '}
                {allListeningNums.length + allReadingNums.length}
              </strong>{' '}
              questions. {mode === 'preview' ? 'Run test scoring now?' : 'Finalize and submit your answers?'}
            </span>
            {submitError && <span className="text-red-700 font-medium ml-2">{submitError}</span>}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmSubmit(false)}
              className="px-3 py-1 border border-amber-300 bg-white rounded text-neutral-700 hover:bg-neutral-50 font-medium"
            >
              Keep Reviewing
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={handleSubmit}
              className="px-3 py-1 bg-neutral-900 text-white rounded hover:bg-neutral-800 font-medium disabled:opacity-50"
            >
              {submitting ? 'Scoring...' : mode === 'preview' ? 'Score Preview' : 'Confirm Submit'}
            </button>
          </div>
        </div>
      )}

      {/* Split-Screen Examination Workspace */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12">
        {/* Left Pane: Continuous Scrollable PDF (strictly filtered to visibleAllowedPages) */}
        <RunnerPdfPane
          examId={exam.id}
          pdfFileId={exam.pdf?.fileId}
          pdfUrl={exam.pdf && pageSelection ? exam.pdf.url : undefined}
          listeningPages={pageSelection?.listeningPages ?? []}
          readingPages={pageSelection?.readingPages ?? []}
          combinedPdfMode={combinedPdfMode}
          section={section}
          currentPage={currentPage}
          visibleAllowedPages={visibleAllowedPages}
          onToggleCombined={handleToggleCombinedPdf}
          onPageChange={setCurrentPage}
        />

        {/* Right Pane: Independent Scroll Answer Panel & Audio Player */}
        <div className="lg:col-span-5 flex flex-col min-h-0 bg-white">
          {/* Section & Part Controls */}
          <div className="p-4 border-b border-neutral-200 space-y-3 shrink-0">
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-neutral-100 rounded-lg">
              <button
                type="button"
                onClick={() => handleSwitchSection('listening')}
                className={`flex items-center justify-center gap-2 py-2 px-3 rounded-md text-xs font-semibold transition-colors ${
                  section === 'listening'
                    ? 'bg-white text-neutral-900 shadow-sm'
                    : 'text-neutral-600 hover:text-neutral-900'
                }`}
              >
                <Headphones className="w-3.5 h-3.5 text-amber-600" />
                <span>Listening ({listeningAnsweredCount}/{allListeningNums.length})</span>
              </button>
              <button
                type="button"
                onClick={() => handleSwitchSection('reading')}
                className={`flex items-center justify-center gap-2 py-2 px-3 rounded-md text-xs font-semibold transition-colors ${
                  section === 'reading'
                    ? 'bg-white text-neutral-900 shadow-sm'
                    : 'text-neutral-600 hover:text-neutral-900'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5 text-amber-600" />
                <span>Reading ({readingAnsweredCount}/{allReadingNums.length})</span>
              </button>
            </div>

            {/* Part Selector Tabs */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {activeParts.map((part, idx) => {
                const isSelected = idx === partIndex;
                return (
                  <button
                    key={part.partNumber}
                    type="button"
                    onClick={() => {
                      flushInputsRef.current();
                      setPartIndex(idx);
                    }}
                    className={`px-3 py-1.5 rounded-md border text-xs font-medium whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                      isSelected
                        ? 'bg-neutral-900 border-neutral-900 text-white'
                        : 'bg-white border-neutral-200 text-neutral-700 hover:border-neutral-400'
                    }`}
                  >
                    Part {part.partNumber} ({part.startQuestion}–{part.endQuestion})
                  </button>
                );
              })}
            </div>

            {/* Integrated Listening Audio Player */}
            {section === 'listening' && (
              <div>
                {partAudio ? (
                  <AudioPreviewPlayer
                    src={partAudio.url}
                    examId={exam.id}
                    fileId={partAudio.fileId}
                    label={`Listening Part ${activeListeningPartNum} · ${partAudio.originalName}`}
                    segmentStart={partSegment?.startSeconds}
                    segmentEnd={partSegment?.endSeconds}
                  />
                ) : (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                    No audio file assigned to Listening Part {activeListeningPartNum}.
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Responsive Question Answer Sheet */}
          <div className="flex-1 overflow-y-auto p-4 space-y-5">
            {partGroups.map((grp) => {
              const qNums: number[] = [];
              for (let q = grp.startQuestion; q <= grp.endQuestion; q++) qNums.push(q);

              const qType = grp.questionType;
              const options =
                grp.options && grp.options.length > 0
                  ? grp.options
                  : qType === 'true_false'
                  ? ['T', 'F']
                  : qType === 'tfni'
                  ? ['T', 'F', 'NI']
                  : qType === 'matching'
                  ? ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
                  : ['A', 'B', 'C', 'D'];

              const hasDescriptiveLabels = Boolean(
                grp.optionLabels && Object.keys(grp.optionLabels).length > 0
              );
              const gridColsClass = getOptionGridClass(
                qType,
                options.length,
                hasDescriptiveLabels
              );
              const isMultiRowGrid =
                (qType === 'matching' && options.length > 5) ||
                (hasDescriptiveLabels && options.length > 2);

              return (
                <div key={grp.id} className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs text-neutral-500 border-b border-neutral-100 pb-1.5">
                    <span className="font-semibold text-neutral-800 tabular-nums">
                      {section === 'listening' ? 'Listening' : 'Reading'} Part {currentPart?.partNumber} · Q{grp.startQuestion}–{grp.endQuestion}
                    </span>
                    <span className="text-neutral-500">{formatGroupTypeLabel(grp)}</span>
                  </div>

                  {grp.instruction && (
                    <p className="text-xs text-neutral-600 leading-relaxed">{grp.instruction}</p>
                  )}

                  {qNums.map((qNum) => {
                    const currentVal =
                      section === 'listening'
                        ? listeningAnswers[qNum] ?? ''
                        : readingAnswers[qNum] ?? '';

                    return (
                      <RunnerQuestionRow
                        key={`${section}_${qNum}`}
                        section={section}
                        qNum={qNum}
                        currentVal={currentVal}
                        qType={qType}
                        options={options}
                        optionLabels={grp.optionLabels}
                        hasDescriptiveLabels={hasDescriptiveLabels}
                        gridColsClass={gridColsClass}
                        isMultiRowGrid={isMultiRowGrid}
                        onSetAnswer={setAnswer}
                      />
                    );
                  })}
                </div>
              );
            })}
          </div>

          {/* Part Navigation Footer */}
          <div className="p-3 border-t border-neutral-200 bg-neutral-50 flex items-center justify-between gap-2 shrink-0">
            <button
              type="button"
              disabled={partIndex === 0 && section === 'listening'}
              onClick={() => {
                flushInputsRef.current();
                if (partIndex > 0) {
                  setPartIndex(partIndex - 1);
                } else if (section === 'reading') {
                  setSection('listening');
                  setPartIndex(exam.structure.listeningParts.length - 1);
                  if (pageSelection?.listeningPages[0]) {
                    setCurrentPage(pageSelection.listeningPages[0]);
                  }
                }
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-neutral-200 bg-white rounded-md text-neutral-700 hover:bg-neutral-100 disabled:opacity-40"
            >
              <ChevronLeft className="w-3.5 h-3.5" /> Previous Part
            </button>

            <span className="text-xs text-neutral-500 tabular-nums">
              Part {partIndex + 1} of {activeParts.length}
            </span>

            <button
              type="button"
              disabled={
                section === 'reading' &&
                partIndex >= exam.structure.readingParts.length - 1
              }
              onClick={() => {
                flushInputsRef.current();
                if (partIndex < activeParts.length - 1) {
                  setPartIndex(partIndex + 1);
                } else if (section === 'listening') {
                  handleSwitchSection('reading');
                }
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-neutral-200 bg-white rounded-md text-neutral-700 hover:bg-neutral-100 disabled:opacity-40"
            >
              Next Part <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
    </SaveFlushProvider>
  );
};
