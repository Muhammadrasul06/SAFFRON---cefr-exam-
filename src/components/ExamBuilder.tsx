import React, { useMemo, useRef, useState } from 'react';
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
  Examination,
  ExamPartConfig,
  ListeningPartNumber,
  QuestionGroupConfig,
  QuestionType,
  Student,
} from '../types/exam';
import {
  createDefaultStructure,
  evaluateReadiness,
  getEffectiveGroupsForPart,
} from '../utils/examUtils';
import {
  inspectAudioFile,
  updateExamination,
  uploadSingleAudioSmart,
} from '../utils/api';
import { PdfSection } from './PdfSection';
import { AudioSection } from './AudioSection';
import { AnswerKeySection } from './AnswerKeySection';

interface ExamBuilderProps {
  exam: Examination;
  students: Student[];
  onExamUpdated: (exam: Examination) => void;
  onBack: () => void;
  onOpenPreview: () => void;
}

export const ExamBuilder: React.FC<ExamBuilderProps> = ({
  exam,
  students,
  onExamUpdated,
  onBack,
  onOpenPreview,
}) => {
  const inlineAudioInputRef = useRef<HTMLInputElement | null>(null);
  const [inlineTargetPart, setInlineTargetPart] = useState<ListeningPartNumber | null>(null);

  const [nameInput, setNameInput] = useState(exam.name);
  const [showStructureEditor, setShowStructureEditor] = useState(false);
  const [saving, setSaving] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const readiness = useMemo(() => evaluateReadiness(exam), [exam]);

  const patchExam = async (patch: Partial<Examination>) => {
    setSaving(true);
    setPublishError(null);
    try {
      const res = await updateExamination(exam.id, patch);
      onExamUpdated(res.exam);
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Failed to save changes.');
    } finally {
      setSaving(false);
    }
  };

  const handleNameBlur = () => {
    const trimmed = nameInput.trim();
    if (trimmed && trimmed !== exam.name) {
      patchExam({ name: trimmed });
    }
  };

  const handleDirectMissingAudioUpload = async (file: File) => {
    if (!inlineTargetPart) return;
    setSaving(true);
    setPublishError(null);
    try {
      const inspected = await inspectAudioFile(file);
      const res = await uploadSingleAudioSmart(
        exam.id,
        file,
        inspected.durationSeconds,
        { mode: 'separate', part: inlineTargetPart }
      );
      onExamUpdated(res.exam);
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Failed to upload missing audio.');
    } finally {
      setSaving(false);
      setInlineTargetPart(null);
    }
  };

  const handlePublish = async () => {
    setPublishError(null);
    if (!readiness.isReady) {
      setPublishError(readiness.errors[0] || 'Complete all readiness checks before publishing.');
      return;
    }
    await patchExam({
      name: nameInput.trim() || exam.name,
      status: 'published',
      session: {
        ...exam.session,
        isOpen: true,
      },
    });
  };

  const copyAccessCode = () => {
    navigator.clipboard.writeText(exam.session.accessCode).catch(() => {});
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const updatePartConfig = (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    updater: (part: ExamPartConfig) => ExamPartConfig
  ) => {
    const nextParts = exam.structure[section].map((p, idx) =>
      idx === partIdx ? updater(p) : p
    );
    patchExam({
      structure: {
        ...exam.structure,
        structureSource: 'manual',
        [section]: nextParts,
      },
    });
  };

  const updateStructurePart = (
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
            startQuestion: field === 'startQuestion' ? (value as number) : p.groups[0].startQuestion,
            endQuestion: field === 'endQuestion' ? (value as number) : p.groups[0].endQuestion,
            questionType: field === 'questionType' ? (value as QuestionType) : p.groups[0].questionType,
          },
        ];
      }
      return updated;
    });
  };

  const handleSplitPartGroup = (
    section: 'listeningParts' | 'readingParts',
    partIdx: number
  ) => {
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
        options: last.questionType === 'multiple_choice' ? ['A', 'B', 'C'] : ['A', 'B', 'C', 'D'],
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
  };

  const handleUpdateGroup = (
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
  };

  const handleDeleteGroup = (
    section: 'listeningParts' | 'readingParts',
    partIdx: number,
    groupId: string
  ) => {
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
  };

  return (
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
            onClick={onBack}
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
              {saving && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-700 font-medium">Saving...</span>
                </>
              )}
            </div>
            <input
              type="text"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              onBlur={handleNameBlur}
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
            onClick={onOpenPreview}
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
              disabled={!readiness.isReady || saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:bg-neutral-200 disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <Rocket className="w-3.5 h-3.5" />
              PUBLISH EXAMINATION
            </button>
          ) : (
            <button
              type="button"
              onClick={() =>
                patchExam({
                  session: { ...exam.session, isOpen: !exam.session.isOpen },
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
              onClick={() => patchExam({ structure: createDefaultStructure() })}
              className="px-3 py-1.5 text-xs font-medium border border-neutral-200 rounded-md hover:bg-neutral-50 text-neutral-700"
            >
              Reset to CEFR MOCK 22 Default
            </button>
          </div>

          {exam.structure.structureNotes && exam.structure.structureNotes.length > 0 && (
            <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-lg text-xs text-amber-900 space-y-1">
              <div className="font-semibold">PDF Recognition Notes:</div>
              {exam.structure.structureNotes.map((note, idx) => (
                <div key={idx}>• {note}</div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {(
              [
                { key: 'listeningParts' as const, title: `Listening Structure (${exam.structure.listeningParts.length} Parts)` },
                { key: 'readingParts' as const, title: `Reading Structure (${exam.structure.readingParts.length} Parts)` },
              ]
            ).map((sec) => (
              <div key={sec.key} className="border border-neutral-200 rounded-lg overflow-hidden">
                <div className="bg-neutral-50 px-3.5 py-2 border-b border-neutral-200 text-xs font-semibold text-neutral-800">
                  {sec.title}
                </div>
                <div className="divide-y divide-neutral-100">
                  {exam.structure[sec.key].map((part, idx) => {
                    const groups = getEffectiveGroupsForPart(part);
                    return (
                      <div key={part.partNumber} className="p-3 space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-neutral-900">
                            Part {part.partNumber} · Q{part.startQuestion}–{part.endQuestion}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleSplitPartGroup(sec.key, idx)}
                            disabled={part.endQuestion <= part.startQuestion}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium border border-neutral-200 rounded hover:bg-neutral-50 text-neutral-700 disabled:opacity-40"
                          >
                            <Plus className="w-3 h-3" /> Split Format Group
                          </button>
                        </div>

                        <div className="space-y-1.5">
                          {groups.map((grp) => (
                            <div
                              key={grp.id}
                              className={`p-2 rounded border space-y-1.5 ${
                                grp.uncertain
                                  ? 'bg-amber-50/70 border-amber-300'
                                  : 'bg-neutral-50/60 border-neutral-200'
                              }`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-1">
                                  <span className="text-neutral-500">Q</span>
                                  <input
                                    type="number"
                                    min={1}
                                    value={grp.startQuestion}
                                    onChange={(e) =>
                                      groups.length === 1 && !part.groups
                                        ? updateStructurePart(sec.key, idx, 'startQuestion', Number(e.target.value))
                                        : handleUpdateGroup(sec.key, idx, grp.id, {
                                            startQuestion: Math.max(1, Number(e.target.value) || 1),
                                          })
                                    }
                                    className="w-11 px-1 py-0.5 border border-neutral-200 rounded bg-white font-mono tabular-nums text-center"
                                  />
                                  <span>–</span>
                                  <input
                                    type="number"
                                    min={1}
                                    value={grp.endQuestion}
                                    onChange={(e) =>
                                      groups.length === 1 && !part.groups
                                        ? updateStructurePart(sec.key, idx, 'endQuestion', Number(e.target.value))
                                        : handleUpdateGroup(sec.key, idx, grp.id, {
                                            endQuestion: Math.max(1, Number(e.target.value) || 1),
                                          })
                                    }
                                    className="w-11 px-1 py-0.5 border border-neutral-200 rounded bg-white font-mono tabular-nums text-center"
                                  />
                                </div>

                                <select
                                  value={grp.questionType}
                                  onChange={(e) => {
                                    const nextType = e.target.value as QuestionType;
                                    if (groups.length === 1 && !part.groups) {
                                      updateStructurePart(sec.key, idx, 'questionType', nextType);
                                    } else {
                                      handleUpdateGroup(sec.key, idx, grp.id, {
                                        questionType: nextType,
                                        options:
                                          nextType === 'multiple_choice'
                                            ? grp.options?.length ? grp.options : ['A', 'B', 'C', 'D']
                                            : nextType === 'true_false'
                                            ? ['T', 'F']
                                            : nextType === 'tfni'
                                            ? ['T', 'F', 'NI']
                                            : nextType === 'matching'
                                            ? grp.options?.length ? grp.options : ['A', 'B', 'C', 'D', 'E', 'F']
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

                                {groups.length > 1 && (
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteGroup(sec.key, idx, grp.id)}
                                    className="p-1 text-neutral-400 hover:text-red-600"
                                    title="Remove group"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>

                              {(grp.questionType === 'multiple_choice' ||
                                grp.questionType === 'matching' ||
                                grp.questionType === 'true_false' ||
                                grp.questionType === 'tfni') && (
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                  <div className="flex items-center gap-1.5 flex-1 min-w-[160px]">
                                    <span className="text-neutral-500">Options:</span>
                                    <input
                                      type="text"
                                      value={(grp.options ?? []).join(', ')}
                                      onChange={(e) => {
                                        const opts = e.target.value
                                          .split(',')
                                          .map((s) => s.trim().toUpperCase())
                                          .filter(Boolean);
                                        handleUpdateGroup(sec.key, idx, grp.id, { options: opts });
                                      }}
                                      placeholder={grp.questionType === 'tfni' ? 'T, F, NI or A, B, C' : 'A, B, C, D'}
                                      className="flex-1 min-w-0 px-1.5 py-0.5 border border-neutral-200 rounded bg-white font-mono text-[11px]"
                                    />
                                  </div>
                                  {grp.questionType === 'tfni' && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleUpdateGroup(sec.key, idx, grp.id, {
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
                                      handleUpdateGroup(sec.key, idx, grp.id, {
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
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 1. PDF Upload & Page Selector */}
      <PdfSection
        exam={exam}
        onExamUpdated={onExamUpdated}
        onSavePdfMeta={async (nextPdf) => {
          await patchExam({ pdf: nextPdf });
        }}
      />

      {/* 2. Listening Audio Files */}
      <AudioSection
        exam={exam}
        onExamUpdated={onExamUpdated}
        onUpdateAudioConfig={async (audioPatch) => {
          await patchExam({
            audio: { ...exam.audio, ...audioPatch },
          });
        }}
      />

      {/* 3. Answer Key Configuration */}
      <AnswerKeySection
        exam={exam}
        onSaveAnswerKey={async (nextKey) => {
          await patchExam({ answerKey: nextKey });
        }}
      />

      {/* 4. Automatic Validation, Readiness & Quick Publish */}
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
              disabled={!exam.pdf}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold border border-neutral-300 bg-white rounded-lg text-neutral-900 hover:bg-neutral-50 disabled:opacity-40 transition-colors"
            >
              <Eye className="w-3.5 h-3.5 text-amber-600" />
              PREVIEW EXAMINATION
            </button>
            <button
              type="button"
              onClick={handlePublish}
              disabled={!readiness.isReady || saving || exam.status === 'published'}
              className="inline-flex items-center gap-1.5 px-5 py-2 text-xs font-semibold bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:bg-neutral-200 disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors"
            >
              <Rocket className="w-3.5 h-3.5" />
              {exam.status === 'published' ? 'Published' : 'PUBLISH EXAMINATION'}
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
                          onClick={() => {
                            setInlineTargetPart(item.actionPart!);
                            inlineAudioInputRef.current?.click();
                          }}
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
                {exam.session.accessCode}
              </span>
              <button
                type="button"
                onClick={copyAccessCode}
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
            <input
              id="exam-duration-min"
              type="number"
              min={10}
              max={300}
              value={exam.session.durationMinutes}
              onChange={(e) =>
                patchExam({
                  session: {
                    ...exam.session,
                    durationMinutes: Math.max(10, Number(e.target.value) || 110),
                  },
                })
              }
              className="w-full px-2.5 py-1 text-sm font-mono tabular-nums border border-neutral-200 rounded bg-white"
            />
          </div>

          <div className="p-3.5 border border-neutral-200 rounded-lg space-y-1.5">
            <label className="text-xs font-medium text-neutral-600 block" htmlFor="exam-access-mode">
              Student Access Policy
            </label>
            <select
              id="exam-access-mode"
              value={exam.session.accessMode}
              onChange={(e) =>
                patchExam({
                  session: {
                    ...exam.session,
                    accessMode: e.target.value as 'open' | 'restricted',
                  },
                })
              }
              className="w-full px-2.5 py-1 text-xs font-medium border border-neutral-200 rounded bg-white text-neutral-800"
            >
              <option value="open">Open to any candidate with access code</option>
              <option value="restricted">Restricted to selected roster ({students.length} students)</option>
            </select>
          </div>
        </div>

        {exam.session.accessMode === 'restricted' && (
          <div className="border border-neutral-200 rounded-lg p-4 space-y-2.5 bg-neutral-50/50">
            <div className="text-xs font-semibold text-neutral-900">
              Authorized Student Roster ({exam.session.allowedStudentIds.length} selected)
            </div>
            {students.length === 0 ? (
              <p className="text-xs text-neutral-500">
                No students in roster yet. Add students in the Students tab.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                {students.map((stu) => {
                  const checked = exam.session.allowedStudentIds.includes(stu.id);
                  return (
                    <label
                      key={stu.id}
                      className="flex items-center gap-2 p-2 bg-white border border-neutral-200 rounded text-xs cursor-pointer hover:border-neutral-300"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          const nextIds = checked
                            ? exam.session.allowedStudentIds.filter((id) => id !== stu.id)
                            : [...exam.session.allowedStudentIds, stu.id];
                          patchExam({
                            session: { ...exam.session, allowedStudentIds: nextIds },
                          });
                        }}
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
    </div>
  );
};
