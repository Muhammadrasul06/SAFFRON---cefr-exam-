import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Eye,
  Rocket,
  SlidersHorizontal,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Upload,
  Copy,
  Check,
  Lock,
  Unlock,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  AnswerKeyConfig,
  Examination,
  ExamPartConfig,
  ExamStructure,
  ListeningAudioConfig,
  ListeningPartNumber,
  PdfMetadata,
  QuestionGroupConfig,
  QuestionType,
  ReadinessReport,
  Student,
} from '../types/exam';
import {
  createDefaultStructure,
  evaluateReadiness,
  getEffectiveGroupsForPart,
} from '../utils/examUtils';
import {
  ApiSyncError,
  HttpStatusError,
  generateUploadId,
  inspectAudioFile,
  syncExaminationToDb,
  updateExamination,
  uploadSingleAudioSmart,
  withOwnerHeaders,
} from '../utils/api';
import {
  markExamSyncedInCache,
  saveCachedExamDraft,
} from '../utils/examCache';
import {
  RevisionConflictError,
  cacheLocalExamBlob,
  deleteExamFileFromFirestore,
  ensureServerPdfRehydrated,
  isQuotaExceededError,
  saveExaminationToFirestore,
} from '../lib/firestoreStore';
import { PdfSection } from './PdfSection';
import { AudioSection } from './AudioSection';
import { AnswerKeySection } from './AnswerKeySection';
import {
  BufferedNumberInput,
  BufferedTextInput,
  SaveFlushProvider,
} from './BufferedInputs';

interface ExamBuilderProps {
  exam: Examination;
  ownerUid?: string;
  students: Student[];
  onExamUpdated: (exam: Examination) => void;
  onDirtyStateChange?: (examId: string, dirty: boolean) => void;
  onBack: () => void;
  onOpenPreview: () => void;
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'retrying' | 'local_quota' | 'error';

interface SaveStatusBannerProps {
  subscribe: (fn: (status: SaveStatus) => void) => () => void;
  onRetry: () => void;
}

const SaveStatusInline: React.FC<SaveStatusBannerProps> = React.memo(({ subscribe, onRetry }) => {
  const [status, setStatus] = useState<SaveStatus>('idle');

  useEffect(() => subscribe(setStatus), [subscribe]);

  if (status === 'saving') {
    return (
      <>
        <span aria-hidden="true">·</span>
        <span className="text-amber-700 font-medium">Saving...</span>
      </>
    );
  }
  if (status === 'saved') {
    return (
      <>
        <span aria-hidden="true">·</span>
        <span className="text-emerald-700 font-medium">Saved</span>
      </>
    );
  }
  if (status === 'local_quota') {
    return (
      <>
        <span aria-hidden="true">·</span>
        <span className="inline-flex items-center gap-1.5 text-amber-800 font-medium">
          <span>Saved on server & locally (cloud quota reached)</span>
          <button
            type="button"
            onClick={onRetry}
            className="underline hover:text-amber-950 font-semibold"
          >
            Sync Cloud
          </button>
        </span>
      </>
    );
  }
  if (status === 'retrying') {
    return (
      <>
        <span aria-hidden="true">·</span>
        <span className="text-amber-800 font-medium">Saved locally · Retrying sync...</span>
      </>
    );
  }
  if (status === 'error') {
    return (
      <>
        <span aria-hidden="true">·</span>
        <span className="inline-flex items-center gap-1.5 text-red-700 font-medium">
          <span>Saved locally · Sync failed</span>
          <button
            type="button"
            onClick={onRetry}
            className="underline hover:text-red-900 font-semibold"
          >
            Retry
          </button>
        </span>
      </>
    );
  }
  return null;
});

interface StructureGroupRowProps {
  section: 'listeningParts' | 'readingParts';
  partIdx: number;
  grp: QuestionGroupConfig;
  isSingleImplicitGroup: boolean;
  canDelete: boolean;
  onUpdatePartField: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    field: 'startQuestion' | 'endQuestion' | 'questionType',
    value: number | QuestionType
  ) => void;
  onUpdateGroup: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    groupId: string,
    patch: Partial<QuestionGroupConfig>
  ) => void;
  onDeleteGroup: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    groupId: string
  ) => void;
}

const StructureGroupRow: React.FC<StructureGroupRowProps> = React.memo(
  ({
    section,
    partIdx,
    grp,
    isSingleImplicitGroup,
    canDelete,
    onUpdatePartField,
    onUpdateGroup,
    onDeleteGroup,
  }) => {
    const optionsText = useMemo(() => (grp.options ?? []).join(', '), [grp.options]);

    const commitStartQuestion = useCallback(
      (num: number) => {
        if (isSingleImplicitGroup) {
          onUpdatePartField(section, partIdx, 'startQuestion', num);
        } else {
          onUpdateGroup(section, partIdx, grp.id, { startQuestion: num });
        }
      },
      [isSingleImplicitGroup, onUpdatePartField, onUpdateGroup, section, partIdx, grp.id]
    );

    const commitEndQuestion = useCallback(
      (num: number) => {
        if (isSingleImplicitGroup) {
          onUpdatePartField(section, partIdx, 'endQuestion', num);
        } else {
          onUpdateGroup(section, partIdx, grp.id, { endQuestion: num });
        }
      },
      [isSingleImplicitGroup, onUpdatePartField, onUpdateGroup, section, partIdx, grp.id]
    );

    const commitOptions = useCallback(
      (raw: string) => {
        const opts = raw
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean);
        onUpdateGroup(section, partIdx, grp.id, { options: opts });
      },
      [onUpdateGroup, section, partIdx, grp.id]
    );

    const showOptionsInput =
      grp.questionType === 'multiple_choice' ||
      grp.questionType === 'matching' ||
      grp.questionType === 'true_false' ||
      grp.questionType === 'tfni';

    return (
      <div
        className={`p-2 rounded border space-y-1.5 ${
          grp.uncertain
            ? 'bg-amber-50/70 border-amber-300'
            : 'bg-neutral-50/60 border-neutral-200'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <span className="text-neutral-500">Q</span>
            <BufferedNumberInput
              min={1}
              fallback={1}
              value={grp.startQuestion}
              onCommit={commitStartQuestion}
              aria-label={`Part ${partIdx + 1} group start question`}
              className="w-11 px-1 py-0.5 border border-neutral-200 rounded bg-white font-mono tabular-nums text-center"
            />
            <span>–</span>
            <BufferedNumberInput
              min={1}
              fallback={1}
              value={grp.endQuestion}
              onCommit={commitEndQuestion}
              aria-label={`Part ${partIdx + 1} group end question`}
              className="w-11 px-1 py-0.5 border border-neutral-200 rounded bg-white font-mono tabular-nums text-center"
            />
          </div>

          <select
            value={grp.questionType}
            onChange={(e) => {
              const nextType = e.target.value as QuestionType;
              if (isSingleImplicitGroup) {
                onUpdatePartField(section, partIdx, 'questionType', nextType);
              } else {
                onUpdateGroup(section, partIdx, grp.id, {
                  questionType: nextType,
                  options:
                    nextType === 'multiple_choice'
                      ? grp.options?.length
                        ? grp.options
                        : ['A', 'B', 'C', 'D']
                      : nextType === 'true_false'
                      ? ['T', 'F']
                      : nextType === 'tfni'
                      ? ['T', 'F', 'NI']
                      : nextType === 'matching'
                      ? grp.options?.length
                        ? grp.options
                        : ['A', 'B', 'C', 'D', 'E', 'F']
                      : undefined,
                  optionLabels: undefined,
                });
              }
            }}
            className="px-2 py-0.5 border border-neutral-200 rounded bg-white text-neutral-800"
          >
            <option value="multiple_choice">Multiple Choice</option>
            <option value="true_false">True / False</option>
            <option value="tfni">True / False / NI</option>
            <option value="gap_fill">Gap Fill</option>
            <option value="matching">Matching</option>
            <option value="short_answer">Short Answer</option>
          </select>

          {canDelete && (
            <button
              type="button"
              onClick={() => onDeleteGroup(section, partIdx, grp.id)}
              className="p-1 text-neutral-400 hover:text-red-600"
              title="Remove group"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {showOptionsInput && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5 flex-1 min-w-[160px]">
              <span className="text-neutral-500">Options:</span>
              <BufferedTextInput
                type="text"
                value={optionsText}
                onCommit={commitOptions}
                commitOnEnter
                debounceMs={240}
                placeholder={
                  grp.questionType === 'tfni' ? 'T, F, NI or A, B, C' : 'A, B, C, D'
                }
                aria-label={`Part ${partIdx + 1} options`}
                className="flex-1 min-w-0 px-1.5 py-0.5 border border-neutral-200 rounded bg-white font-mono text-[11px]"
              />
            </div>
            {grp.questionType === 'tfni' && (
              <button
                type="button"
                onClick={() =>
                  onUpdateGroup(section, partIdx, grp.id, {
                    options: ['A', 'B', 'C'],
                    optionLabels: { A: 'True', B: 'False', C: 'No Information' },
                  })
                }
                className="px-2 py-0.5 border border-neutral-200 rounded bg-white text-neutral-700 hover:bg-neutral-100 whitespace-nowrap"
              >
                Use A=True / B=False / C=No Info
              </button>
            )}
          </div>
        )}

        {grp.uncertain && (
          <div className="flex items-center justify-between gap-2 text-[11px] text-amber-900">
            <span>
              Flagged uncertain{grp.uncertaintyReason ? `: ${grp.uncertaintyReason}` : ''}
            </span>
            <button
              type="button"
              onClick={() =>
                onUpdateGroup(section, partIdx, grp.id, {
                  uncertain: false,
                  uncertaintyReason: undefined,
                })
              }
              className="px-2 py-0.5 bg-white border border-amber-300 rounded font-medium text-amber-900 hover:bg-amber-100 whitespace-nowrap"
            >
              Confirm Format
            </button>
          </div>
        )}
      </div>
    );
  }
);

interface StructurePartCardProps {
  section: 'listeningParts' | 'readingParts';
  partIdx: number;
  part: ExamPartConfig;
  onSplitPartGroup: (section: 'listeningParts' | 'readingParts', partIdx: number) => void;
  onUpdatePartField: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    field: 'startQuestion' | 'endQuestion' | 'questionType',
    value: number | QuestionType
  ) => void;
  onUpdateGroup: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    groupId: string,
    patch: Partial<QuestionGroupConfig>
  ) => void;
  onDeleteGroup: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    groupId: string
  ) => void;
}

const StructurePartCard: React.FC<StructurePartCardProps> = React.memo(
  ({
    section,
    partIdx,
    part,
    onSplitPartGroup,
    onUpdatePartField,
    onUpdateGroup,
    onDeleteGroup,
  }) => {
    const groups = useMemo(() => getEffectiveGroupsForPart(part), [part]);
    const isSingleImplicitGroup = groups.length === 1 && !part.groups;

    return (
      <div className="p-3 space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-neutral-900">
            Part {part.partNumber} · Q{part.startQuestion}–{part.endQuestion}
          </span>
          <button
            type="button"
            onClick={() => onSplitPartGroup(section, partIdx)}
            disabled={part.endQuestion <= part.startQuestion}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium border border-neutral-200 rounded hover:bg-neutral-50 text-neutral-700 disabled:opacity-40"
          >
            <Plus className="w-3 h-3" /> Split Format Group
          </button>
        </div>

        <div className="space-y-1.5">
          {groups.map((grp) => (
            <StructureGroupRow
              key={grp.id}
              section={section}
              partIdx={partIdx}
              grp={grp}
              isSingleImplicitGroup={isSingleImplicitGroup}
              canDelete={groups.length > 1}
              onUpdatePartField={onUpdatePartField}
              onUpdateGroup={onUpdateGroup}
              onDeleteGroup={onDeleteGroup}
            />
          ))}
        </div>
      </div>
    );
  }
);

interface StructureEditorPanelProps {
  structure: ExamStructure;
  onResetDefault: () => void;
  onSplitPartGroup: (section: 'listeningParts' | 'readingParts', partIdx: number) => void;
  onUpdatePartField: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    field: 'startQuestion' | 'endQuestion' | 'questionType',
    value: number | QuestionType
  ) => void;
  onUpdateGroup: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    groupId: string,
    patch: Partial<QuestionGroupConfig>
  ) => void;
  onDeleteGroup: (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    groupId: string
  ) => void;
}

const StructureEditorPanel: React.FC<StructureEditorPanelProps> = React.memo(
  ({
    structure,
    onResetDefault,
    onSplitPartGroup,
    onUpdatePartField,
    onUpdateGroup,
    onDeleteGroup,
  }) => {
    return (
      <section className="bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-neutral-900">
              Examination Question Structure & Mixed Format Groups
            </h2>
            <p className="text-xs text-neutral-500">
              Supports mixed question formats inside any part (e.g., Reading Part 4: Q21–24 Multiple Choice + Q25–29 True/False/No Info).
            </p>
          </div>
          <button
            type="button"
            onClick={onResetDefault}
            className="px-3 py-1.5 text-xs font-medium border border-neutral-200 rounded-md hover:bg-neutral-50 text-neutral-700"
          >
            Reset to CEFR MOCK 22 Default
          </button>
        </div>

        {structure.structureNotes && structure.structureNotes.length > 0 && (
          <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-lg text-xs text-amber-900 space-y-1">
            <div className="font-semibold">PDF Recognition Notes:</div>
            {structure.structureNotes.map((note, idx) => (
              <div key={idx}>• {note}</div>
            ))}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {(
            [
              {
                key: 'listeningParts' as const,
                title: `Listening Structure (${structure.listeningParts.length} Parts)`,
              },
              {
                key: 'readingParts' as const,
                title: `Reading Structure (${structure.readingParts.length} Parts)`,
              },
            ]
          ).map((sec) => (
            <div key={sec.key} className="border border-neutral-200 rounded-lg overflow-hidden">
              <div className="bg-neutral-50 px-3.5 py-2 border-b border-neutral-200 text-xs font-semibold text-neutral-800">
                {sec.title}
              </div>
              <div className="divide-y divide-neutral-100">
                {structure[sec.key].map((part, idx) => (
                  <StructurePartCard
                    key={part.partNumber}
                    section={sec.key}
                    partIdx={idx}
                    part={part}
                    onSplitPartGroup={onSplitPartGroup}
                    onUpdatePartField={onUpdatePartField}
                    onUpdateGroup={onUpdateGroup}
                    onDeleteGroup={onDeleteGroup}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  }
);

interface ReadinessPanelProps {
  hasPdf: boolean;
  status: Examination['status'];
  session: Examination['session'];
  students: Student[];
  readiness: ReadinessReport;
  publishError: string | null;
  copiedCode: boolean;
  onCopyAccessCode: () => void;
  onOpenPreview: () => void;
  onPublish: () => void;
  onRequestMissingAudio: (part: ListeningPartNumber) => void;
  onCommitDuration: (minutes: number) => void;
  onChangeAccessMode: (mode: 'open' | 'restricted') => void;
  onToggleAllowedStudent: (studentId: string, checked: boolean) => void;
}

const ReadinessPanel: React.FC<ReadinessPanelProps> = React.memo(
  ({
    hasPdf,
    status,
    session,
    students,
    readiness,
    publishError,
    copiedCode,
    onCopyAccessCode,
    onOpenPreview,
    onPublish,
    onRequestMissingAudio,
    onCommitDuration,
    onChangeAccessMode,
    onToggleAllowedStudent,
  }) => {
    return (
      <section className="bg-white border border-neutral-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-neutral-900">
              4. EXAMINATION READINESS & QUICK PUBLISH
            </h2>
            <p className="text-xs text-neutral-500 mt-0.5">
              Verify every requirement below, preview the live student examination, and publish with sensible defaults.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onOpenPreview}
              disabled={!hasPdf}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold border border-neutral-300 bg-white rounded-lg text-neutral-900 hover:bg-neutral-50 disabled:opacity-40 transition-colors"
            >
              <Eye className="w-3.5 h-3.5 text-amber-600" />
              PREVIEW EXAMINATION
            </button>
            <button
              type="button"
              onClick={onPublish}
              disabled={!readiness.isReady || status === 'published'}
              className="inline-flex items-center gap-1.5 px-5 py-2 text-xs font-semibold bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:bg-neutral-200 disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors"
            >
              <Rocket className="w-3.5 h-3.5" />
              {status === 'published' ? 'Published' : 'PUBLISH EXAMINATION'}
            </button>
          </div>
        </div>

        {(publishError || readiness.errors.length > 0 || readiness.warnings.length > 0) && (
          <div className="space-y-2">
            {publishError && (
              <div className="flex items-center gap-2 p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{publishError}</span>
              </div>
            )}
            {readiness.errors.map((err, idx) => (
              <div
                key={idx}
                className="flex items-center gap-2 px-3 py-2 bg-red-50/70 border border-red-200 rounded-lg text-xs text-red-700"
              >
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{err}</span>
              </div>
            ))}
            {readiness.warnings.map((warn, idx) => (
              <div
                key={idx}
                className="flex items-center gap-2 px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-700" />
                <span>{warn}</span>
              </div>
            ))}
          </div>
        )}

        {/* Readiness Table */}
        <div className="border border-neutral-200 rounded-lg overflow-hidden">
          <table className="w-full text-xs text-left">
            <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600">
              <tr>
                <th className="py-2.5 px-4 font-medium">Requirement</th>
                <th className="py-2.5 px-4 font-medium">Details</th>
                <th className="py-2.5 px-4 font-medium text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {readiness.items.map((item) => (
                <tr key={item.key} className="hover:bg-neutral-50/60">
                  <td className="py-2.5 px-4 font-medium text-neutral-900">{item.label}</td>
                  <td className="py-2.5 px-4 text-neutral-600 tabular-nums">{item.detail}</td>
                  <td className="py-2.5 px-4 text-right">
                    <div className="inline-flex items-center gap-3 justify-end">
                      {item.status === 'missing' && item.actionPart && (
                        <button
                          type="button"
                          onClick={() => onRequestMissingAudio(item.actionPart!)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-amber-50 border border-amber-300 text-amber-900 rounded font-medium hover:bg-amber-100 whitespace-nowrap"
                        >
                          <Upload className="w-3 h-3" /> Upload Part {item.actionPart}
                        </button>
                      )}
                      {item.status === 'complete' ||
                      item.status === 'verified' ||
                      item.status === 'passed' ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold capitalize">
                          <CheckCircle2 className="w-3.5 h-3.5" /> {item.status}
                        </span>
                      ) : item.status === 'warning' ? (
                        <span className="inline-flex items-center gap-1 text-amber-700 font-semibold">
                          <AlertTriangle className="w-3.5 h-3.5" /> Attention
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-red-600 font-semibold">
                          <AlertCircle className="w-3.5 h-3.5" /> Missing
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Session & Access Settings */}
        <div className="border-t border-neutral-200 pt-5 grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="p-3.5 border border-neutral-200 rounded-lg space-y-1.5">
            <label className="text-xs font-medium text-neutral-600 block">
              Student Access Code
            </label>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-sm font-semibold text-neutral-900 tracking-wider">
                {session.accessCode}
              </span>
              <button
                type="button"
                onClick={onCopyAccessCode}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] border border-neutral-200 rounded hover:bg-neutral-50 text-neutral-700"
              >
                {copiedCode ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                {copiedCode ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          <div className="p-3.5 border border-neutral-200 rounded-lg space-y-1.5">
            <label className="text-xs font-medium text-neutral-600 block" htmlFor="exam-duration-min">
              Examination Duration (minutes)
            </label>
            <BufferedNumberInput
              id="exam-duration-min"
              min={10}
              max={300}
              fallback={110}
              value={session.durationMinutes}
              onCommit={onCommitDuration}
              className="w-full px-2.5 py-1 text-sm font-mono tabular-nums border border-neutral-200 rounded bg-white"
            />
          </div>

          <div className="p-3.5 border border-neutral-200 rounded-lg space-y-1.5">
            <label className="text-xs font-medium text-neutral-600 block" htmlFor="exam-access-mode">
              Student Access Policy
            </label>
            <select
              id="exam-access-mode"
              value={session.accessMode}
              onChange={(e) => onChangeAccessMode(e.target.value as 'open' | 'restricted')}
              className="w-full px-2.5 py-1 text-xs font-medium border border-neutral-200 rounded bg-white text-neutral-800"
            >
              <option value="open">Open to any candidate with access code</option>
              <option value="restricted">Restricted to selected roster ({students.length} students)</option>
            </select>
          </div>
        </div>

        {session.accessMode === 'restricted' && (
          <div className="border border-neutral-200 rounded-lg p-4 space-y-2.5 bg-neutral-50/50">
            <div className="text-xs font-semibold text-neutral-900">
              Authorized Student Roster ({session.allowedStudentIds.length} selected)
            </div>
            {students.length === 0 ? (
              <p className="text-xs text-neutral-500">
                No students in roster yet. Add students in the Students tab.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                {students.map((stu) => {
                  const checked = session.allowedStudentIds.includes(stu.id);
                  return (
                    <label
                      key={stu.id}
                      className="flex items-center gap-2 p-2 bg-white border border-neutral-200 rounded text-xs cursor-pointer hover:border-neutral-300"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => onToggleAllowedStudent(stu.id, checked)}
                        className="accent-amber-600"
                      />
                      <span className="truncate font-medium text-neutral-800">{stu.fullName}</span>
                      <span className="font-mono text-[11px] text-neutral-500 ml-auto">
                        {stu.studentCode}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>
    );
  }
);

export const ExamBuilder: React.FC<ExamBuilderProps> = ({
  exam,
  ownerUid,
  students,
  onExamUpdated,
  onDirtyStateChange,
  onBack,
  onOpenPreview,
}) => {
  const inlineAudioInputRef = useRef<HTMLInputElement | null>(null);
  const [inlineTargetPart, setInlineTargetPart] = useState<ListeningPartNumber | null>(null);
  const [showStructureEditor, setShowStructureEditor] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const examRef = useRef(exam);
  examRef.current = exam;

  const ownerUidRef = useRef(ownerUid);
  ownerUidRef.current = ownerUid;

  const studentsRef = useRef(students);
  studentsRef.current = students;

  const onExamUpdatedRef = useRef(onExamUpdated);
  onExamUpdatedRef.current = onExamUpdated;

  const onDirtyStateChangeRef = useRef(onDirtyStateChange);
  onDirtyStateChangeRef.current = onDirtyStateChange;

  const flushInputsRef = useRef<() => void>(() => {});
  const handleExposeFlushAll = useCallback((fn: () => void) => {
    flushInputsRef.current = fn;
  }, []);

  // Lightweight pub/sub for save status so ExamBuilder does not re-render on save state transitions
  const statusListenersRef = useRef<Set<(s: SaveStatus) => void>>(new Set());
  const emitSaveStatus = useCallback((status: SaveStatus) => {
    statusListenersRef.current.forEach((fn) => fn(status));
  }, []);
  const subscribeSaveStatus = useCallback((fn: (s: SaveStatus) => void) => {
    statusListenersRef.current.add(fn);
    return () => {
      statusListenersRef.current.delete(fn);
    };
  }, []);

  // Coalescing, serialized, non-destructive background save queue + asset sync chain
  const pendingPatchRef = useRef<Partial<Examination>>({});
  const fieldVersionsRef = useRef<Record<string, number>>({});
  const localEditCounterRef = useRef<number>(exam.revision ?? 1);
  const cloudRevisionRef = useRef<number | undefined>(exam.revision);
  const previousAccessCodeRef = useRef<string>(exam.session.accessCode);
  const inFlightPromiseRef = useRef<Promise<void> | null>(null);
  const assetPersistChainRef = useRef<Promise<Examination>>(Promise.resolve(exam));
  const savedHideTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef<number>(0);
  const activeUploadsCountRef = useRef<number>(0);
  const cloudQuotaPausedRef = useRef<boolean>(false);

  const handleUploadActivityChange = useCallback((delta: number) => {
    activeUploadsCountRef.current = Math.max(0, activeUploadsCountRef.current + delta);
  }, []);

  const persistMergedToExpressAndCloud = useCallback(
    async (
      candidate: Examination,
      patchKeys: Partial<Examination>,
      expectedRev: number | undefined,
      isRetryAttempt = false
    ): Promise<{ exam: Examination; cloudQuotaPaused: boolean }> => {
      const uid = ownerUidRef.current;
      const candidateWithOwner = uid ? { ...candidate, ownerUid: uid } : candidate;

      // 1. Always persist to Express server FIRST so Answer Key, Audio, PDF, and edits never vanish
      let expressSaved: Examination;
      try {
        const res = await updateExamination(candidateWithOwner.id, {
          ...patchKeys,
          ...(candidateWithOwner.revision ? { revision: candidateWithOwner.revision } : {}),
        });
        expressSaved = uid ? { ...res.exam, ownerUid: uid } : res.exam;
      } catch (err) {
        const status = err instanceof ApiSyncError ? err.status : undefined;
        if (status === 404 || status === 409) {
          const synced = await syncExaminationToDb(candidateWithOwner.id, {
            exam: candidateWithOwner,
            force: true,
          });
          expressSaved = uid ? { ...synced.exam, ownerUid: uid } : synced.exam;
        } else {
          throw err;
        }
      }

      // 2. Sync metadata to Firestore (skipping redundant answerKey / publishedSession writes)
      if (!uid || cloudQuotaPausedRef.current) {
        return { exam: expressSaved, cloudQuotaPaused: cloudQuotaPausedRef.current };
      }

      const saveAnswerKey = 'answerKey' in patchKeys || isRetryAttempt;
      const syncPublishedSession =
        expressSaved.status !== 'draft' &&
        ('status' in patchKeys ||
          'session' in patchKeys ||
          'structure' in patchKeys ||
          'pdf' in patchKeys ||
          'audio' in patchKeys);

      try {
        const cloudSaved = await saveExaminationToFirestore(expressSaved, uid, {
          expectedRevision: expectedRev,
          students: studentsRef.current,
          previousAccessCode: previousAccessCodeRef.current,
          saveAnswerKey,
          syncPublishedSession,
        });
        cloudRevisionRef.current = cloudSaved.revision;
        previousAccessCodeRef.current = cloudSaved.session.accessCode;
        return {
          exam: { ...expressSaved, revision: cloudSaved.revision, ownerUid: uid },
          cloudQuotaPaused: false,
        };
      } catch (err) {
        if (err instanceof RevisionConflictError && !isRetryAttempt) {
          const mergedOnServer: Examination = {
            ...err.serverExam,
            ...patchKeys,
            updatedAt: new Date().toISOString(),
          };
          const retried = await saveExaminationToFirestore(mergedOnServer, uid, {
            expectedRevision: err.serverExam.revision,
            students: studentsRef.current,
            previousAccessCode: previousAccessCodeRef.current,
            saveAnswerKey,
            syncPublishedSession,
          });
          cloudRevisionRef.current = retried.revision;
          previousAccessCodeRef.current = retried.session.accessCode;
          return {
            exam: { ...expressSaved, revision: retried.revision, ownerUid: uid },
            cloudQuotaPaused: false,
          };
        }
        if (isQuotaExceededError(err)) {
          cloudQuotaPausedRef.current = true;
          return { exam: expressSaved, cloudQuotaPaused: true };
        }
        // Express succeeded; treat non-fatal cloud write errors gracefully without discarding server save
        throw err;
      }
    },
    []
  );

  const drainSaveQueue = useCallback((): Promise<void> => {
    if (inFlightPromiseRef.current) {
      return inFlightPromiseRef.current;
    }

    const runner = (async () => {
      while (Object.keys(pendingPatchRef.current).length > 0) {
        const snapshot = pendingPatchRef.current;
        pendingPatchRef.current = {};

        const sentVersions: Record<string, number> = {};
        for (const key of Object.keys(snapshot)) {
          sentVersions[key] = fieldVersionsRef.current[key] ?? 0;
        }
        const sentLocalRev = localEditCounterRef.current;

        if (savedHideTimerRef.current !== null) {
          window.clearTimeout(savedHideTimerRef.current);
          savedHideTimerRef.current = null;
        }
        if (retryTimerRef.current !== null) {
          window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        emitSaveStatus('saving');

        try {
          const targetId = examRef.current.id;
          const candidate: Examination = {
            ...examRef.current,
            ...snapshot,
          };

          const { exam: saved, cloudQuotaPaused } = await persistMergedToExpressAndCloud(
            candidate,
            snapshot,
            cloudRevisionRef.current
          );
          retryAttemptRef.current = 0;

          if (examRef.current.id === targetId) {
            const latest = examRef.current;
            const merged: Examination = { ...saved };

            // Protect any fields edited locally while this save was in flight
            for (const key of Object.keys(fieldVersionsRef.current) as Array<keyof Examination>) {
              const latestVer = fieldVersionsRef.current[key] ?? 0;
              const sentVer = sentVersions[key] ?? -1;
              if (latestVer > sentVer || key in pendingPatchRef.current) {
                (merged as unknown as Record<string, unknown>)[key] = latest[key];
              }
            }
            onExamUpdatedRef.current(merged);
            await markExamSyncedInCache(targetId, merged, sentLocalRev);
          }

          if (Object.keys(pendingPatchRef.current).length === 0) {
            onDirtyStateChangeRef.current?.(targetId, cloudQuotaPaused);
            if (cloudQuotaPaused) {
              emitSaveStatus('local_quota');
            } else {
              emitSaveStatus('saved');
              savedHideTimerRef.current = window.setTimeout(() => {
                savedHideTimerRef.current = null;
                if (Object.keys(pendingPatchRef.current).length === 0 && !inFlightPromiseRef.current) {
                  emitSaveStatus('idle');
                }
              }, 1500);
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to save changes.';
          // Restore un-superseded snapshot fields back into pendingPatchRef so NOTHING is ever dropped
          const restoredPatch: Partial<Examination> = { ...pendingPatchRef.current };
          for (const [k, v] of Object.entries(snapshot) as Array<[keyof Examination, unknown]>) {
            if (!(k in restoredPatch)) {
              (restoredPatch as Record<string, unknown>)[k] = v;
            }
          }
          pendingPatchRef.current = restoredPatch;

          void saveCachedExamDraft(examRef.current, {
            dirty: true,
            revision: localEditCounterRef.current,
            ownerUid: ownerUidRef.current,
            lastError: message,
          });
          onDirtyStateChangeRef.current?.(examRef.current.id, true);
          setPublishError(message);

          const isOffline =
            (typeof navigator !== 'undefined' && navigator.onLine === false) ||
            (err instanceof ApiSyncError && err.kind === 'offline') ||
            /network|offline|unavailable|fetch/i.test(message);

          if (retryAttemptRef.current < 4 || isOffline) {
            const delay = Math.min(15000, 2000 * Math.pow(2, retryAttemptRef.current));
            retryAttemptRef.current += 1;
            emitSaveStatus('retrying');
            if (retryTimerRef.current === null) {
              retryTimerRef.current = window.setTimeout(() => {
                retryTimerRef.current = null;
                if (Object.keys(pendingPatchRef.current).length > 0) {
                  void drainSaveQueue();
                }
              }, delay);
            }
          } else {
            emitSaveStatus('error');
          }
          break;
        }
      }
    })();

    inFlightPromiseRef.current = runner.finally(() => {
      inFlightPromiseRef.current = null;
      if (Object.keys(pendingPatchRef.current).length > 0 && retryTimerRef.current === null) {
        void drainSaveQueue();
      }
    });

    return inFlightPromiseRef.current;
  }, [emitSaveStatus, persistMergedToExpressAndCloud]);

  const queuePatch = useCallback(
    (patch: Partial<Examination>): Promise<void> => {
      setPublishError(null);

      // Apply optimistic local state immediately
      const current = examRef.current;
      const now = new Date().toISOString();
      const optimistic: Examination = {
        ...current,
        ...patch,
        updatedAt: now,
      };
      examRef.current = optimistic;
      onExamUpdatedRef.current(optimistic);

      localEditCounterRef.current += 1;
      void saveCachedExamDraft(optimistic, {
        dirty: true,
        revision: localEditCounterRef.current,
        ownerUid: ownerUidRef.current,
        localUpdatedAt: now,
        lastError: null,
      });
      onDirtyStateChangeRef.current?.(optimistic.id, true);

      // Record field versions and coalesce patch
      for (const key of Object.keys(patch)) {
        fieldVersionsRef.current[key] = (fieldVersionsRef.current[key] ?? 0) + 1;
      }
      pendingPatchRef.current = {
        ...pendingPatchRef.current,
        ...patch,
      };

      return drainSaveQueue();
    },
    [drainSaveQueue]
  );

  // Serialized asset persistence (PDF / Audio / OCR Structure) so concurrent uploads never overwrite each other or recent typing
  const persistServerAssetExam = useCallback(
    (
      serverExam: Examination,
      options?: {
        assetField?: 'pdf' | 'audio' | 'structure';
        targetAudioPart?: ListeningPartNumber;
        removedFileIds?: string[];
      }
    ): Promise<Examination> => {
      const nextOp = assetPersistChainRef.current
        .catch(() => examRef.current)
        .then(async () => {
          const base = examRef.current;
          const now = new Date().toISOString();
          let merged: Examination = { ...base, updatedAt: now };

          if (options?.assetField === 'pdf') {
            merged = {
              ...merged,
              pdf: serverExam.pdf,
              pdfPreviewVerified: serverExam.pdfPreviewVerified,
            };
          } else if (options?.assetField === 'structure') {
            merged = {
              ...merged,
              structure: serverExam.structure,
              pdf: serverExam.pdf ?? merged.pdf,
            };
          } else if (options?.assetField === 'audio') {
            if (options.targetAudioPart) {
              const nextParts = { ...merged.audio.parts };
              const updatedPartMeta = serverExam.audio.parts[options.targetAudioPart];
              if (updatedPartMeta) {
                nextParts[options.targetAudioPart] = updatedPartMeta;
              } else {
                delete nextParts[options.targetAudioPart];
              }
              merged = {
                ...merged,
                audio: {
                  ...merged.audio,
                  mode: serverExam.audio.mode,
                  parts: nextParts,
                },
              };
            } else {
              merged = {
                ...merged,
                audio: {
                  ...merged.audio,
                  mode: serverExam.audio.mode,
                  continuousFile: serverExam.audio.continuousFile,
                },
              };
            }
          } else {
            merged = { ...serverExam, name: base.name };
          }

          examRef.current = merged;
          onExamUpdatedRef.current(merged);
          localEditCounterRef.current += 1;
          const localRev = localEditCounterRef.current;

          await saveCachedExamDraft(merged, {
            dirty: true,
            revision: localRev,
            ownerUid: ownerUidRef.current,
            localUpdatedAt: now,
            lastError: null,
          });
          onDirtyStateChangeRef.current?.(merged.id, true);

          // Note: Express upload routes already persisted this asset into db.json atomically.
          // Sync metadata to Firestore cleanly without clobbering concurrent Express uploads or failing on Spark quota.
          const uid = ownerUidRef.current;
          let persisted = merged;
          let quotaPaused = cloudQuotaPausedRef.current;
          if (uid && !quotaPaused) {
            try {
              persisted = await saveExaminationToFirestore(merged, uid, {
                expectedRevision: cloudRevisionRef.current,
                students: studentsRef.current,
                previousAccessCode: previousAccessCodeRef.current,
                saveAnswerKey: false,
                syncPublishedSession: merged.status !== 'draft',
              });
              cloudRevisionRef.current = persisted.revision;
              previousAccessCodeRef.current = persisted.session.accessCode;
            } catch (err) {
              if (isQuotaExceededError(err)) {
                cloudQuotaPausedRef.current = true;
                quotaPaused = true;
              } else {
                // Non-fatal: server & IndexedDB already saved the uploaded asset
                console.warn('Cloud metadata sync deferred after asset upload:', err);
              }
            }
          }

          if (options?.removedFileIds?.length && uid && !quotaPaused) {
            void Promise.all(
              options.removedFileIds.map((fid) =>
                deleteExamFileFromFirestore(persisted.id, fid).catch(() => {})
              )
            );
          }

          // Re-apply any newer edits made while persistence was in flight
          const latestAfter = examRef.current;
          const finalDisplay: Examination = {
            ...persisted,
            name: latestAfter.name,
            answerKey: latestAfter.answerKey,
            session: latestAfter.session,
            audio: options?.assetField === 'audio' ? latestAfter.audio : persisted.audio,
          };
          examRef.current = finalDisplay;
          onExamUpdatedRef.current(finalDisplay);
          await markExamSyncedInCache(persisted.id, finalDisplay, localRev);

          if (Object.keys(pendingPatchRef.current).length === 0) {
            onDirtyStateChangeRef.current?.(persisted.id, quotaPaused);
            emitSaveStatus(quotaPaused ? 'local_quota' : 'saved');
          }
          return finalDisplay;
        });

      assetPersistChainRef.current = nextOp;
      return nextOp;
    },
    [emitSaveStatus]
  );

  const ensureServerInflightRef = useRef<Promise<void> | null>(null);
  const handleEnsureExamOnServer = useCallback(async () => {
    if (ensureServerInflightRef.current) {
      await ensureServerInflightRef.current;
      return;
    }
    const task = syncExaminationToDb(examRef.current.id, {
      exam: ownerUidRef.current ? { ...examRef.current, ownerUid: ownerUidRef.current } : examRef.current,
      force: true,
    })
      .then(() => {})
      .finally(() => {
        ensureServerInflightRef.current = null;
      });
    ensureServerInflightRef.current = task;
    await task;
  }, []);

  const handleEnsurePdfReady = useCallback(async () => {
    await ensureServerPdfRehydrated(examRef.current);
  }, []);

  const handleManualRetry = useCallback(() => {
    cloudQuotaPausedRef.current = false;
    retryAttemptRef.current = 0;
    if (Object.keys(pendingPatchRef.current).length === 0) {
      // Trigger a lightweight metadata cloud sync if only cloud was paused
      pendingPatchRef.current = { name: examRef.current.name };
    }
    void drainSaveQueue();
  }, [drainSaveQueue]);

  const flushAllPending = useCallback(async () => {
    flushInputsRef.current();
    await drainSaveQueue();
  }, [drainSaveQueue]);

  // Automatic retry when browser regains connectivity, plus non-destructive pagehide & beforeunload guards
  useEffect(() => {
    const handleOnline = () => {
      if (Object.keys(pendingPatchRef.current).length > 0) {
        retryAttemptRef.current = 0;
        void drainSaveQueue();
      }
    };

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      flushInputsRef.current();
      const hasPending =
        Object.keys(pendingPatchRef.current).length > 0 ||
        inFlightPromiseRef.current !== null ||
        activeUploadsCountRef.current > 0;
      if (hasPending) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    const handlePageHide = () => {
      flushInputsRef.current();
      const latest = examRef.current;
      const hasPending = Object.keys(pendingPatchRef.current).length > 0;
      if (hasPending) {
        // Keep dirty draft in IndexedDB so it is guaranteed recoverable on return!
        void saveCachedExamDraft(latest, {
          dirty: true,
          revision: localEditCounterRef.current,
          ownerUid: ownerUidRef.current,
        });
        try {
          fetch(`/api/exams/${encodeURIComponent(latest.id)}/sync`, {
            method: 'PUT',
            headers: withOwnerHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ exam: latest, force: true }),
            keepalive: true,
          }).catch(() => {});
        } catch {
          // Ignore unload network errors; IndexedDB retains the full draft
        }
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handlePageHide);
      if (savedHideTimerRef.current !== null) {
        window.clearTimeout(savedHideTimerRef.current);
      }
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
      }
      handlePageHide();
    };
  }, [drainSaveQueue]);

  const readiness = useMemo(() => evaluateReadiness(exam), [exam]);

  const handleCommitName = useCallback(
    (rawName: string) => {
      const trimmed = rawName.trim();
      if (trimmed && trimmed !== examRef.current.name) {
        void queuePatch({ name: trimmed });
      }
    },
    [queuePatch]
  );

  const handleDirectMissingAudioUpload = async (file: File) => {
    if (!inlineTargetPart) return;
    const part = inlineTargetPart;
    emitSaveStatus('saving');
    setPublishError(null);
    handleUploadActivityChange(1);
    const oldFileId = examRef.current.audio.parts[part]?.fileId;
    const uploadId = generateUploadId(`aud_p${part}`);
    try {
      const inspected = await inspectAudioFile(file);
      let res;
      try {
        res = await uploadSingleAudioSmart(
          examRef.current.id,
          file,
          inspected.durationSeconds,
          { mode: 'separate', part, uploadId }
        );
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 404) {
          await handleEnsureExamOnServer();
          res = await uploadSingleAudioSmart(
            examRef.current.id,
            file,
            inspected.durationSeconds,
            { mode: 'separate', part, uploadId }
          );
        } else {
          throw err;
        }
      }
      const uploadedMeta = res.assigned[0]?.file ?? res.exam.audio.parts[part];
      if (uploadedMeta) {
        await cacheLocalExamBlob(
          examRef.current.id,
          uploadedMeta.fileId,
          file.type || 'audio/mpeg',
          file
        );
      }
      const removedIds =
        oldFileId && oldFileId !== uploadedMeta?.fileId ? [oldFileId] : undefined;
      await persistServerAssetExam(res.exam, {
        assetField: 'audio',
        targetAudioPart: part,
        removedFileIds: removedIds,
      });
    } catch (err) {
      emitSaveStatus('error');
      setPublishError(err instanceof Error ? err.message : 'Failed to upload missing audio.');
    } finally {
      handleUploadActivityChange(-1);
      setInlineTargetPart(null);
    }
  };

  const handleRequestMissingAudio = useCallback((part: ListeningPartNumber) => {
    setInlineTargetPart(part);
    inlineAudioInputRef.current?.click();
  }, []);

  const handlePublish = useCallback(async () => {
    setPublishError(null);
    await flushAllPending();
    const latest = examRef.current;
    const latestReadiness = evaluateReadiness(latest);
    if (!latestReadiness.isReady) {
      setPublishError(
        latestReadiness.errors[0] || 'Complete all readiness checks before publishing.'
      );
      return;
    }
    await queuePatch({
      status: 'published',
      session: {
        ...latest.session,
        isOpen: true,
      },
    });
  }, [flushAllPending, queuePatch]);

  const handleOpenPreviewSafe = useCallback(async () => {
    await flushAllPending();
    onOpenPreview();
  }, [flushAllPending, onOpenPreview]);

  const handleBackSafe = useCallback(async () => {
    await flushAllPending();
    onBack();
  }, [flushAllPending, onBack]);

  const copyAccessCode = useCallback(() => {
    navigator.clipboard.writeText(examRef.current.session.accessCode).catch(() => {});
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  }, []);

  const updatePartConfig = useCallback(
    (
      section: 'listeningParts' | 'readingParts',
      partIdx: number,
      updater: (part: ExamPartConfig) => ExamPartConfig
    ) => {
      const current = examRef.current;
      const nextParts = current.structure[section].map((p, idx) =>
        idx === partIdx ? updater(p) : p
      );
      void queuePatch({
        structure: {
          ...current.structure,
          structureSource: 'manual',
          [section]: nextParts,
        },
      });
    },
    [queuePatch]
  );

  const updateStructurePart = useCallback(
    (
      section: 'listeningParts' | 'readingParts',
      partIdx: number,
      field: 'startQuestion' | 'endQuestion' | 'questionType',
      value: number | QuestionType
    ) => {
      updatePartConfig(section, partIdx, (p) => {
        const updated = { ...p, [field]: value };
        if (p.groups && p.groups.length === 1) {
          updated.groups = [
            {
              ...p.groups[0],
              startQuestion:
                field === 'startQuestion' ? (value as number) : p.groups[0].startQuestion,
              endQuestion:
                field === 'endQuestion' ? (value as number) : p.groups[0].endQuestion,
              questionType:
                field === 'questionType' ? (value as QuestionType) : p.groups[0].questionType,
            },
          ];
        }
        return updated;
      });
    },
    [updatePartConfig]
  );

  const handleSplitPartGroup = useCallback(
    (section: 'listeningParts' | 'readingParts', partIdx: number) => {
      updatePartConfig(section, partIdx, (p) => {
        const currentGroups = getEffectiveGroupsForPart(p);
        const last = currentGroups[currentGroups.length - 1];
        if (last.endQuestion <= last.startQuestion) return p;
        const mid = Math.floor((last.startQuestion + last.endQuestion) / 2);
        const firstHalf: QuestionGroupConfig = {
          ...last,
          endQuestion: mid,
        };
        const secondHalf: QuestionGroupConfig = {
          id: `p${p.partNumber}_g${Date.now().toString(36)}`,
          startQuestion: mid + 1,
          endQuestion: last.endQuestion,
          questionType: last.questionType === 'multiple_choice' ? 'tfni' : 'multiple_choice',
          options:
            last.questionType === 'multiple_choice'
              ? ['A', 'B', 'C']
              : ['A', 'B', 'C', 'D'],
          optionLabels:
            last.questionType === 'multiple_choice'
              ? { A: 'True', B: 'False', C: 'No Information' }
              : undefined,
        };
        return {
          ...p,
          groups: [...currentGroups.slice(0, -1), firstHalf, secondHalf],
        };
      });
    },
    [updatePartConfig]
  );

  const handleUpdateGroup = useCallback(
    (
      section: 'listeningParts' | 'readingParts',
      partIdx: number,
      groupId: string,
      patch: Partial<QuestionGroupConfig>
    ) => {
      updatePartConfig(section, partIdx, (p) => {
        const groups = getEffectiveGroupsForPart(p).map((g) =>
          g.id === groupId ? { ...g, ...patch } : g
        );
        const minStart = Math.min(...groups.map((g) => g.startQuestion));
        const maxEnd = Math.max(...groups.map((g) => g.endQuestion));
        return {
          ...p,
          startQuestion: minStart,
          endQuestion: maxEnd,
          questionType: groups[0]?.questionType ?? p.questionType,
          options: groups[0]?.options ?? p.options,
          groups,
        };
      });
    },
    [updatePartConfig]
  );

  const handleDeleteGroup = useCallback(
    (section: 'listeningParts' | 'readingParts', partIdx: number, groupId: string) => {
      updatePartConfig(section, partIdx, (p) => {
        const groups = getEffectiveGroupsForPart(p).filter((g) => g.id !== groupId);
        if (groups.length === 0) return p;
        const minStart = Math.min(...groups.map((g) => g.startQuestion));
        const maxEnd = Math.max(...groups.map((g) => g.endQuestion));
        return {
          ...p,
          startQuestion: minStart,
          endQuestion: maxEnd,
          questionType: groups[0].questionType,
          options: groups[0].options,
          groups: groups.length === 1 ? undefined : groups,
        };
      });
    },
    [updatePartConfig]
  );

  const handleResetDefaultStructure = useCallback(() => {
    void queuePatch({ structure: createDefaultStructure() });
  }, [queuePatch]);

  const handleSavePdfMeta = useCallback(
    (nextPdf: PdfMetadata) => queuePatch({ pdf: nextPdf }),
    [queuePatch]
  );

  const handleUpdateAudioConfig = useCallback(
    (audioPatch: Partial<ListeningAudioConfig>) =>
      queuePatch({ audio: { ...examRef.current.audio, ...audioPatch } }),
    [queuePatch]
  );

  const handleSaveAnswerKey = useCallback(
    (nextKey: AnswerKeyConfig) => queuePatch({ answerKey: nextKey }),
    [queuePatch]
  );

  const handleCommitDuration = useCallback(
    (minutes: number) => {
      void queuePatch({
        session: {
          ...examRef.current.session,
          durationMinutes: minutes,
        },
      });
    },
    [queuePatch]
  );

  const handleChangeAccessMode = useCallback(
    (mode: 'open' | 'restricted') => {
      void queuePatch({
        session: {
          ...examRef.current.session,
          accessMode: mode,
        },
      });
    },
    [queuePatch]
  );

  const handleToggleAllowedStudent = useCallback(
    (studentId: string, checked: boolean) => {
      const currentSession = examRef.current.session;
      const nextIds = checked
        ? currentSession.allowedStudentIds.filter((id) => id !== studentId)
        : [...currentSession.allowedStudentIds, studentId];
      void queuePatch({
        session: { ...currentSession, allowedStudentIds: nextIds },
      });
    },
    [queuePatch]
  );

  return (
    <SaveFlushProvider onExposeFlushAll={handleExposeFlushAll}>
      <div className="max-w-6xl mx-auto px-6 py-7 space-y-6">
        {/* Hidden input for inline missing audio fix directly from Readiness table */}
        <input
          ref={inlineAudioInputRef}
          type="file"
          accept=".mp3,.wav,.m4a,audio/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) handleDirectMissingAudioUpload(f);
            e.target.value = '';
          }}
        />

        {/* Top Sticky Action Bar */}
        <div className="bg-white border border-neutral-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={handleBackSafe}
              className="mt-1 p-2 rounded-lg border border-neutral-200 text-neutral-600 hover:text-neutral-900 hover:bg-neutral-50 transition-colors shrink-0"
              aria-label="Back to examinations"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 text-xs text-neutral-500">
                <span className="font-medium capitalize">{exam.status}</span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  Readiness {readiness.completedCount}/{readiness.totalCount}
                </span>
                <SaveStatusInline subscribe={subscribeSaveStatus} onRetry={handleManualRetry} />
              </div>
              <BufferedTextInput
                type="text"
                value={exam.name}
                onCommit={handleCommitName}
                commitOnEnter
                placeholder="Enter examination name (e.g., CEFR MOCK 23)"
                aria-label="Examination name"
                className="w-full text-xl font-semibold text-neutral-900 bg-transparent border-b border-transparent hover:border-neutral-200 focus:border-amber-600 focus:outline-none py-0.5 transition-colors"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowStructureEditor((s) => !s)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-700 hover:bg-neutral-50 transition-colors whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              {showStructureEditor ? 'Hide Structure' : 'CEFR Structure'}
            </button>

            <button
              type="button"
              onClick={handleOpenPreviewSafe}
              disabled={!exam.pdf}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold border border-neutral-300 bg-white rounded-lg text-neutral-900 hover:bg-neutral-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <Eye className="w-3.5 h-3.5 text-amber-600" />
              PREVIEW EXAMINATION
            </button>

            {exam.status !== 'published' ? (
              <button
                type="button"
                onClick={handlePublish}
                disabled={!readiness.isReady}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:bg-neutral-200 disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
              >
                <Rocket className="w-3.5 h-3.5" />
                PUBLISH EXAMINATION
              </button>
            ) : (
              <button
                type="button"
                onClick={() =>
                  void queuePatch({
                    session: { ...examRef.current.session, isOpen: !examRef.current.session.isOpen },
                  })
                }
                className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                  exam.session.isOpen
                    ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                    : 'bg-neutral-900 text-white hover:bg-neutral-800'
                }`}
              >
                {exam.session.isOpen ? (
                  <>
                    <Unlock className="w-3.5 h-3.5" /> Session Open
                  </>
                ) : (
                  <>
                    <Lock className="w-3.5 h-3.5" /> Session Closed
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {/* Optional CEFR Structure & Mixed Question Format Editor */}
        {showStructureEditor && (
          <StructureEditorPanel
            structure={exam.structure}
            onResetDefault={handleResetDefaultStructure}
            onSplitPartGroup={handleSplitPartGroup}
            onUpdatePartField={updateStructurePart}
            onUpdateGroup={handleUpdateGroup}
            onDeleteGroup={handleDeleteGroup}
          />
        )}

        {/* 1. PDF Upload & Page Selector */}
        <PdfSection
          examId={exam.id}
          pdf={exam.pdf}
          onPersistPdfExam={persistServerAssetExam}
          onEnsurePdfReady={handleEnsurePdfReady}
          onEnsureExamOnServer={handleEnsureExamOnServer}
          onSavePdfMeta={handleSavePdfMeta}
          onUploadActivityChange={handleUploadActivityChange}
        />

        {/* 2. Listening Audio Files */}
        <AudioSection
          examId={exam.id}
          audio={exam.audio}
          listeningParts={exam.structure.listeningParts}
          onPersistAudioExam={persistServerAssetExam}
          onUpdateAudioConfig={handleUpdateAudioConfig}
          onEnsureExamOnServer={handleEnsureExamOnServer}
          onUploadActivityChange={handleUploadActivityChange}
        />

        {/* 3. Answer Key Configuration */}
        <AnswerKeySection
          examId={exam.id}
          hasExamPdf={Boolean(exam.pdf)}
          structure={exam.structure}
          answerKey={exam.answerKey}
          onEnsurePdfReady={handleEnsurePdfReady}
          onEnsureExamOnServer={handleEnsureExamOnServer}
          onSaveAnswerKey={handleSaveAnswerKey}
        />

        {/* 4. Automatic Validation, Readiness & Quick Publish */}
        <ReadinessPanel
          hasPdf={Boolean(exam.pdf)}
          status={exam.status}
          session={exam.session}
          students={students}
          readiness={readiness}
          publishError={publishError}
          copiedCode={copiedCode}
          onCopyAccessCode={copyAccessCode}
          onOpenPreview={handleOpenPreviewSafe}
          onPublish={handlePublish}
          onRequestMissingAudio={handleRequestMissingAudio}
          onCommitDuration={handleCommitDuration}
          onChangeAccessMode={handleChangeAccessMode}
          onToggleAllowedStudent={handleToggleAllowedStudent}
        />
      </div>
    </SaveFlushProvider>
  );
};
