import React, { useState } from 'react';
import {
  Plus,
  Search,
  Eye,
  Pencil,
  Trash2,
  CheckCircle2,
  Clock,
  Lock,
  Download,
  CloudOff,
  RefreshCw,
} from 'lucide-react';
import type { Examination, ReadinessReport } from '../types/exam';

type ExamWithMeta = Examination & {
  readiness: ReadinessReport;
  submissionCount: number;
};

interface ExaminationsViewProps {
  exams: ExamWithMeta[];
  loading: boolean;
  dirtyExamIds?: Set<string>;
  syncingPending?: boolean;
  onSyncPending?: () => void;
  onCreateExam: (name: string) => Promise<void>;
  onSelectExam: (examId: string) => void;
  onPreviewExam: (exam: Examination) => void;
  onDeleteExam: (examId: string) => Promise<void>;
}

export const ExaminationsView: React.FC<ExaminationsViewProps> = ({
  exams,
  loading,
  dirtyExamIds,
  syncingPending,
  onSyncPending,
  onCreateExam,
  onSelectExam,
  onPreviewExam,
  onDeleteExam,
}) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'published' | 'draft' | 'closed'>('all');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const filtered = exams.filter((e) => {
    if (statusFilter !== 'all' && e.status !== statusFilter) return false;
    if (search.trim() && !e.name.toLowerCase().includes(search.trim().toLowerCase())) {
      return false;
    }
    return true;
  });

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      await onCreateExam(newName.trim() || `CEFR Examination ${exams.length + 1}`);
      setNewName('');
      setShowCreateForm(false);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-6 py-8 space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-neutral-900 tracking-tight">
            Examinations
          </h1>
          <p className="text-sm text-neutral-500 mt-1">
            Upload an examination PDF, drop six Listening audio tracks, verify the answer key, and publish.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {dirtyExamIds && dirtyExamIds.size > 0 && onSyncPending && (
            <button
              type="button"
              onClick={onSyncPending}
              disabled={syncingPending}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 bg-amber-50 border border-amber-300 text-amber-900 text-xs font-semibold rounded-lg hover:bg-amber-100 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingPending ? 'animate-spin' : ''}`} />
              {syncingPending ? 'Syncing...' : `Sync Pending (${dirtyExamIds.size})`}
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowCreateForm((v) => !v)}
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-amber-600 text-white text-sm font-semibold rounded-lg hover:bg-amber-700 transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-4 h-4" />
            CREATE NEW EXAMINATION
          </button>
        </div>
      </div>

      {/* Quick Inline Creation Bar */}
      {showCreateForm && (
        <form
          onSubmit={handleCreateSubmit}
          className="bg-white border border-amber-300 rounded-xl p-5 flex flex-col sm:flex-row items-stretch sm:items-end gap-3"
        >
          <div className="flex-1 space-y-1">
            <label htmlFor="new-exam-name" className="text-xs font-semibold text-neutral-800 block">
              Examination Name
            </label>
            <input
              id="new-exam-name"
              type="text"
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g., CEFR MOCK 23 — Academic English"
              className="w-full px-3.5 py-2 text-sm border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
            />
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="px-4 py-2 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-700 hover:bg-neutral-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating}
              className="px-5 py-2 text-xs font-semibold bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
            >
              {creating ? 'Creating...' : 'Create & Upload Files'}
            </button>
          </div>
        </form>
      )}

      {/* Filter & Search Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="inline-flex items-center p-1 bg-neutral-200/60 rounded-lg text-xs self-start">
          {(['all', 'published', 'draft', 'closed'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              className={`px-3 py-1.5 rounded-md capitalize font-medium transition-colors whitespace-nowrap ${
                statusFilter === tab
                  ? 'bg-white text-neutral-900 shadow-sm'
                  : 'text-neutral-600 hover:text-neutral-900'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search examinations..."
            aria-label="Search examinations"
            className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
          />
        </div>
      </div>

      {/* Examinations Table */}
      <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-8 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-11 bg-neutral-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-12 text-center space-y-3">
            <p className="text-sm font-medium text-neutral-900">No examinations found</p>
            <p className="text-xs text-neutral-500">
              Click + CREATE NEW EXAMINATION to configure your first examination in minutes.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600">
                <tr>
                  <th className="py-3 px-4 font-medium">Examination</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium">Readiness</th>
                  <th className="py-3 px-4 font-medium">Access Code</th>
                  <th className="py-3 px-4 font-medium text-right">Duration</th>
                  <th className="py-3 px-4 font-medium text-right">Submissions</th>
                  <th className="py-3 px-4 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {filtered.map((exam) => (
                  <tr key={exam.id} className="hover:bg-neutral-50/70">
                    <td className="py-3.5 px-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectExam(exam.id)}
                          className="text-sm font-semibold text-neutral-900 hover:text-amber-700 text-left transition-colors"
                        >
                          {exam.name}
                        </button>
                        {dirtyExamIds?.has(exam.id) && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-[10px] font-medium text-amber-800 whitespace-nowrap">
                            <CloudOff className="w-2.5 h-2.5" />
                            Local unsynced changes
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-neutral-500 mt-0.5 tabular-nums">
                        {exam.pdf ? `${exam.pdf.totalPages} pages` : 'No PDF'} ·{' '}
                        {exam.audio.mode === 'separate'
                          ? `${Object.keys(exam.audio.parts).length}/6 audio files`
                          : exam.audio.continuousFile
                          ? 'Continuous audio'
                          : 'No audio'}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      {exam.status === 'published' ? (
                        <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {exam.session.isOpen ? 'Published · Open' : 'Published · Paused'}
                        </span>
                      ) : exam.status === 'closed' ? (
                        <span className="inline-flex items-center gap-1.5 font-medium text-neutral-600">
                          <Lock className="w-3.5 h-3.5" /> Closed
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 font-medium text-amber-700">
                          <Clock className="w-3.5 h-3.5" /> Draft
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 tabular-nums">
                      <span
                        className={
                          exam.readiness.isReady
                            ? 'text-emerald-700 font-medium'
                            : 'text-neutral-600'
                        }
                      >
                        {exam.readiness.completedCount}/{exam.readiness.totalCount} ready
                      </span>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-neutral-800 whitespace-nowrap">
                      {exam.session.accessCode}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono tabular-nums text-neutral-700 whitespace-nowrap">
                      {exam.session.durationMinutes} min
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono tabular-nums text-neutral-700">
                      {exam.submissionCount}
                    </td>
                    <td className="py-3.5 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onSelectExam(exam.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-neutral-200 rounded-md text-neutral-700 hover:bg-neutral-100 font-medium"
                        >
                          <Pencil className="w-3 h-3" /> Setup
                        </button>
                        <button
                          type="button"
                          disabled={!exam.pdf}
                          onClick={() => onPreviewExam(exam)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-neutral-200 rounded-md text-neutral-700 hover:bg-neutral-100 disabled:opacity-40 font-medium"
                        >
                          <Eye className="w-3 h-3" /> Preview
                        </button>
                        {confirmDeleteId === exam.id ? (
                          <button
                            type="button"
                            onClick={() => {
                              onDeleteExam(exam.id);
                              setConfirmDeleteId(null);
                            }}
                            className="px-2.5 py-1.5 bg-red-600 text-white rounded-md font-medium hover:bg-red-700"
                          >
                            Confirm
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(exam.id)}
                            aria-label={`Delete ${exam.name}`}
                            className="p-1.5 text-neutral-400 hover:text-red-600 rounded transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Optional Sample Assets Kit for Evaluator Convenience */}
      {exams.some((e) => e.id.startsWith('exam_cefr_mock_22')) && (
        <div className="border border-neutral-200 bg-white rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="text-neutral-600">
            <span className="font-semibold text-neutral-900">Need test files for a new examination?</span>{' '}
            Download the sample CEFR MOCK 22 PDF booklet or Listening WAV tracks to test drag-and-drop & bulk upload.
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <a
              href="/api/files/exam_cefr_mock_22/cefr_mock_22_booklet.pdf"
              download="CEFR_MOCK_22_Booklet.pdf"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-neutral-200 rounded-md hover:bg-neutral-50 text-neutral-700 font-medium"
            >
              <Download className="w-3 h-3" /> Sample PDF
            </a>
            {[1, 2, 3, 4, 5, 6].map((p) => (
              <a
                key={p}
                href={`/api/files/exam_cefr_mock_22/listening_part_${p}.wav`}
                download={`listening_part_${p}.wav`}
                className="inline-flex items-center gap-1 px-2 py-1.5 border border-neutral-200 rounded-md hover:bg-neutral-50 text-neutral-600 font-mono"
              >
                P{p}.wav
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
