/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { Plus, AlertCircle } from 'lucide-react';
import type {
  Examination,
  ReadinessReport,
  Student,
  Submission,
} from './types/exam';
import {
  createExamination,
  createStudent,
  deleteExamination,
  deleteStudent,
  fetchExamination,
  fetchExams,
  fetchStudents,
  fetchSubmissions,
  updateExamination,
} from './utils/api';
import { ExaminationsView } from './components/ExaminationsView';
import { ExamBuilder } from './components/ExamBuilder';
import { ExaminationRunner } from './components/ExaminationRunner';
import {
  SessionsView,
  StudentsView,
  SubmissionsView,
} from './components/SessionsSubmissionsViews';
import { StudentPortalView } from './components/StudentPortalView';

type AdminTab = 'examinations' | 'sessions' | 'submissions' | 'students' | 'portal';
type ExamWithMeta = Examination & { readiness: ReadinessReport; submissionCount: number };

function detectStandalonePortalMode(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  return window.location.pathname === '/portal' || params.get('view') === 'portal';
}

function StandaloneStudentPortal() {
  const [inActiveExam, setInActiveExam] = useState(false);

  return (
    <div className="min-h-screen flex flex-col bg-[#f8f9fa] text-neutral-900">
      {/* Navigation header is visible on Student Portal landing page and completely removed during active examinations */}
      {!inActiveExam && (
        <header className="bg-white border-b border-neutral-200 px-6 py-3.5 sticky top-0 z-30">
          <div className="max-w-4xl mx-auto flex items-center justify-between gap-4">
            <div className="text-lg font-display font-bold tracking-tight text-neutral-900 whitespace-nowrap flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-sm bg-amber-600 inline-block" aria-hidden="true" />
              <span>SAFFRON</span>
              <span className="text-xs font-sans font-medium text-neutral-500 border-l border-neutral-200 pl-2.5 ml-0.5">
                Student Examination Portal
              </span>
            </div>
            <span className="text-xs font-medium text-neutral-500 whitespace-nowrap">
              Candidate Access
            </span>
          </div>
        </header>
      )}

      <main className="flex-1">
        <StudentPortalView
          onActiveExamChange={setInActiveExam}
          onSubmissionCompleted={() => {}}
        />
      </main>
    </div>
  );
}

export default function App() {
  const [isPortalWindow] = useState<boolean>(() => detectStandalonePortalMode());

  const [activeTab, setActiveTab] = useState<AdminTab>('examinations');
  const [exams, setExams] = useState<ExamWithMeta[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editingExam, setEditingExam] = useState<Examination | null>(null);
  const [previewExam, setPreviewExam] = useState<Examination | null>(null);
  const [inPortalExam, setInPortalExam] = useState(false);

  const loadAllData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [exList, stuList, subList] = await Promise.all([
        fetchExams(),
        fetchStudents(),
        fetchSubmissions(),
      ]);
      setExams(exList);
      setStudents(stuList);
      setSubmissions(subList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load SAFFRON data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!isPortalWindow) {
      loadAllData();
    }
  }, [isPortalWindow]);

  if (isPortalWindow) {
    return <StandaloneStudentPortal />;
  }

  const refreshExams = async () => {
    const exList = await fetchExams();
    setExams(exList);
  };

  const handleCreateExam = async (name: string) => {
    const created = await createExamination(name);
    await refreshExams();
    setEditingExam(created);
    setActiveTab('examinations');
  };

  const handleSelectExam = async (examId: string) => {
    try {
      const data = await fetchExamination(examId);
      setEditingExam(data.exam);
      setActiveTab('examinations');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open examination.');
    }
  };

  const handleExamUpdated = (updated: Examination) => {
    setEditingExam(updated);
    refreshExams().catch(() => {});
  };

  const handleDeleteExam = async (examId: string) => {
    await deleteExamination(examId);
    if (editingExam?.id === examId) setEditingExam(null);
    await loadAllData();
  };

  const handleQuickCreateFromHeader = async () => {
    try {
      const created = await createExamination(
        `CEFR Examination ${exams.length + 1}`
      );
      await refreshExams();
      setEditingExam(created);
      setActiveTab('examinations');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create examination.');
    }
  };

  // Full-screen One-Click Examination Preview (exact student runner component without navigation header)
  if (previewExam) {
    return (
      <ExaminationRunner
        exam={previewExam}
        mode="preview"
        onExit={() => setPreviewExam(null)}
      />
    );
  }

  const hideHeaderForPortalExam = activeTab === 'portal' && inPortalExam;

  return (
    <div className="min-h-screen flex flex-col bg-[#f8f9fa] text-neutral-900">
      {/* 3-Zone Top Bar Contract (hidden during active student examination for distraction-free focus mode) */}
      {!hideHeaderForPortalExam && (
        <header className="bg-white border-b border-neutral-200 px-6 py-3.5 sticky top-0 z-30">
          <div className="max-w-6xl mx-auto flex items-center justify-between gap-8">
            {/* Zone 1: Single-line Brand Wordmark */}
            <button
              type="button"
              onClick={() => {
                setEditingExam(null);
                setInPortalExam(false);
                setActiveTab('examinations');
              }}
              className="text-lg font-display font-bold tracking-tight text-neutral-900 whitespace-nowrap shrink-0 flex items-center gap-2"
            >
              <span className="w-2.5 h-2.5 rounded-sm bg-amber-600 inline-block" aria-hidden="true" />
              <span>SAFFRON</span>
            </button>

            {/* Zone 2: Clean Single-Line Nav Links */}
            <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-neutral-600">
              {(
                [
                  ['examinations', 'Examinations'],
                  ['sessions', 'Sessions'],
                  ['submissions', 'Submissions'],
                  ['students', 'Students'],
                  ['portal', 'Student Portal'],
                ] as const
              ).map(([id, label]) => {
                const active = activeTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setActiveTab(id);
                      setInPortalExam(false);
                      if (id !== 'examinations') setEditingExam(null);
                    }}
                    className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors ${
                      active
                        ? 'text-neutral-900 border-amber-600 font-semibold'
                        : 'border-transparent hover:text-neutral-900'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </nav>

            {/* Zone 3: Single Primary Action */}
            <div className="flex items-center shrink-0">
              <button
                type="button"
                onClick={handleQuickCreateFromHeader}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-neutral-900 rounded-lg hover:bg-neutral-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5 text-amber-400" />
                Create New Examination
              </button>
            </div>
          </div>

          {/* Mobile Nav Row */}
          <div className="flex md:hidden items-center gap-4 overflow-x-auto pt-2.5 mt-2.5 border-t border-neutral-100 text-xs font-medium text-neutral-600">
            {(
              [
                ['examinations', 'Examinations'],
                ['sessions', 'Sessions'],
                ['submissions', 'Submissions'],
                ['students', 'Students'],
                ['portal', 'Student Portal'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setActiveTab(id);
                  setInPortalExam(false);
                  if (id !== 'examinations') setEditingExam(null);
                }}
                className={`whitespace-nowrap shrink-0 pb-1 border-b-2 ${
                  activeTab === id
                    ? 'text-neutral-900 border-amber-600 font-semibold'
                    : 'border-transparent'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </header>
      )}

      {error && (
        <div className="max-w-6xl mx-auto w-full px-6 pt-4">
          <div className="flex items-center justify-between gap-3 p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              className="text-red-800 font-medium hover:underline"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1">
        {activeTab === 'examinations' && editingExam ? (
          <ExamBuilder
            exam={editingExam}
            students={students}
            onExamUpdated={handleExamUpdated}
            onBack={() => {
              setEditingExam(null);
              refreshExams().catch(() => {});
            }}
            onOpenPreview={() => setPreviewExam(editingExam)}
          />
        ) : activeTab === 'examinations' ? (
          <ExaminationsView
            exams={exams}
            loading={loading}
            onCreateExam={handleCreateExam}
            onSelectExam={handleSelectExam}
            onPreviewExam={(exam) => setPreviewExam(exam)}
            onDeleteExam={handleDeleteExam}
          />
        ) : activeTab === 'sessions' ? (
          <SessionsView
            exams={exams}
            onUpdateExam={async (id, patch) => {
              await updateExamination(id, patch);
              await refreshExams();
            }}
            onRefreshExams={refreshExams}
            onOpenExamBuilder={handleSelectExam}
          />
        ) : activeTab === 'submissions' ? (
          <SubmissionsView exams={exams} submissions={submissions} />
        ) : activeTab === 'portal' ? (
          <StudentPortalView
            onActiveExamChange={setInPortalExam}
            onSubmissionCompleted={(sub) => {
              setSubmissions((prev) => [sub, ...prev]);
              refreshExams().catch(() => {});
            }}
          />
        ) : (
          <StudentsView
            students={students}
            onAddStudent={async (payload) => {
              await createStudent(payload);
              setStudents(await fetchStudents());
            }}
            onDeleteStudent={async (id) => {
              await deleteStudent(id);
              setStudents(await fetchStudents());
            }}
          />
        )}
      </main>
    </div>
  );
}
