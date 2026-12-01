import React, { useEffect, useState } from 'react';
import { ArrowRight, AlertCircle, Clock } from 'lucide-react';
import type { Examination, Submission } from '../types/exam';
import { enterStudentExam, fetchActiveStudentExams } from '../utils/api';
import { ExaminationRunner } from './ExaminationRunner';

interface StudentPortalViewProps {
  onSubmissionCompleted: (submission: Submission) => void;
  onActiveExamChange?: (isActive: boolean) => void;
  onEnsureExamForSubmit?: (examId: string) => Promise<boolean>;
}

export const StudentPortalView: React.FC<StudentPortalViewProps> = ({
  onSubmissionCompleted,
  onActiveExamChange,
  onEnsureExamForSubmit,
}) => {
  const [activeSessions, setActiveSessions] = useState<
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
  >([]);
  const [accessCode, setAccessCode] = useState('SAF-2201');
  const [studentName, setStudentName] = useState('');
  const [studentCode, setStudentCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);

  const [activeExam, setActiveExam] = useState<Examination | null>(null);

  useEffect(() => {
    fetchActiveStudentExams()
      .then(setActiveSessions)
      .catch(() => {});
  }, []);

  const handleEnter = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setJoining(true);
    try {
      const exam = await enterStudentExam({
        accessCode,
        studentName,
        studentCode: studentCode || 'CANDIDATE',
      });
      setActiveExam(exam);
      onActiveExamChange?.(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start examination.');
    } finally {
      setJoining(false);
    }
  };

  if (activeExam) {
    return (
      <ExaminationRunner
        exam={activeExam}
        mode="student"
        studentName={studentName}
        studentCode={studentCode || 'CANDIDATE'}
        onExit={() => {
          setActiveExam(null);
          onActiveExamChange?.(false);
        }}
        onSubmitted={onSubmissionCompleted}
        onEnsureExamForSubmit={onEnsureExamForSubmit}
      />
    );
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-10 grid grid-cols-1 md:grid-cols-12 gap-8 items-start">
      <div className="md:col-span-7 bg-white border border-neutral-200 rounded-xl p-6 space-y-5">
        <div>
          <h1 className="text-xl font-semibold text-neutral-900">
            Candidate Examination Entry
          </h1>
          <p className="text-xs text-neutral-500 mt-1">
            Enter the examination access code provided by your administrator along with your candidate details.
          </p>
        </div>

        {error && (
          <div className="flex items-center gap-2 p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleEnter} className="space-y-4">
          <div className="space-y-1">
            <label htmlFor="portal-access-code" className="text-xs font-medium text-neutral-700 block">
              Session Access Code
            </label>
            <input
              id="portal-access-code"
              type="text"
              required
              value={accessCode}
              onChange={(e) => setAccessCode(e.target.value.toUpperCase())}
              placeholder="SAF-2201"
              className="w-full px-3.5 py-2.5 text-sm font-mono uppercase tracking-wider border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="portal-student-name" className="text-xs font-medium text-neutral-700 block">
                Full Name
              </label>
              <input
                id="portal-student-name"
                type="text"
                required
                value={studentName}
                onChange={(e) => setStudentName(e.target.value)}
                placeholder="Your full name"
                className="w-full px-3.5 py-2 text-sm border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="portal-student-id" className="text-xs font-medium text-neutral-700 block">
                Candidate ID (optional)
              </label>
              <input
                id="portal-student-id"
                type="text"
                value={studentCode}
                onChange={(e) => setStudentCode(e.target.value.toUpperCase())}
                placeholder="STU-1042"
                className="w-full px-3.5 py-2 text-sm font-mono border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={joining}
            className="w-full inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-amber-600 text-white text-sm font-semibold rounded-lg hover:bg-amber-700 disabled:opacity-50 transition-colors"
          >
            {joining ? 'Verifying session...' : 'Start Examination'}
            <ArrowRight className="w-4 h-4" />
          </button>
        </form>
      </div>

      <div className="md:col-span-5 bg-white border border-neutral-200 rounded-xl p-5 space-y-3">
        <h2 className="text-sm font-semibold text-neutral-900">
          Open Examination Sessions
        </h2>
        {activeSessions.length === 0 ? (
          <p className="text-xs text-neutral-500 py-4">
            No open sessions available at the moment.
          </p>
        ) : (
          <div className="divide-y divide-neutral-100">
            {activeSessions.map((item) => (
              <div key={item.id} className="py-3 space-y-1">
                <div className="text-xs font-semibold text-neutral-900">{item.name}</div>
                <div className="flex items-center gap-2 text-[11px] text-neutral-500 tabular-nums">
                  <Clock className="w-3 h-3" />
                  <span>{item.session.durationMinutes} minutes</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {item.session.accessMode === 'open' ? 'Open entry' : 'Roster restricted'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
