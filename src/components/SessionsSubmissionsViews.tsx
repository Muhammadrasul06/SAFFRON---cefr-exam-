import React, { useEffect, useState } from 'react';
import {
  Lock,
  Unlock,
  Copy,
  Check,
  UserPlus,
  Trash2,
  CheckCircle2,
  XCircle,
  ChevronDown,
  ChevronUp,
  Shield,
  PauseCircle,
  PlayCircle,
  KeyRound,
  History,
} from 'lucide-react';
import type {
  Examination,
  Student,
  Submission,
  TimerOverrideAuditEntry,
} from '../types/exam';
import { formatDuration } from '../utils/examUtils';
import {
  applySessionTimerOverride,
  fetchTimerAuditLogs,
  updateTimerOverridePassword,
  verifyAdminTimerOverride,
} from '../utils/api';

interface SessionsViewProps {
  exams: Examination[];
  onUpdateExam: (id: string, patch: Partial<Examination>) => Promise<void>;
  onRefreshExams?: () => Promise<void>;
  onOpenExamBuilder: (id: string) => void;
}

export const SessionsView: React.FC<SessionsViewProps> = ({
  exams,
  onUpdateExam,
  onRefreshExams,
  onOpenExamBuilder,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminName, setAdminName] = useState<string>('Administrator');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState<boolean>(false);

  const [pendingExamAction, setPendingExamAction] = useState<{
    examId: string;
    action: 'disable' | 'enable';
  } | null>(null);
  const [overrideNote, setOverrideNote] = useState<string>('');
  const [overrideError, setOverrideError] = useState<string | null>(null);

  const [auditLogs, setAuditLogs] = useState<TimerOverrideAuditEntry[]>([]);
  const [hasEnvOverride, setHasEnvOverride] = useState<boolean>(false);
  const [showPasswordForm, setShowPasswordForm] = useState<boolean>(false);
  const [currentPwd, setCurrentPwd] = useState<string>('');
  const [newPwd, setNewPwd] = useState<string>('');
  const [pwdStatus, setPwdStatus] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const publishedExams = exams.filter((e) => e.status === 'published' || e.status === 'closed');

  const loadAudit = () => {
    fetchTimerAuditLogs()
      .then((res) => {
        setAuditLogs(res.logs);
        setHasEnvOverride(res.hasEnvOverride);
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadAudit();
  }, []);

  const copyCode = (id: string, code: string) => {
    navigator.clipboard.writeText(code).catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(null), 1500);
  };

  const executeTimerToggle = async (
    examId: string,
    action: 'disable' | 'enable',
    token: string,
    note?: string
  ) => {
    setOverrideError(null);
    await applySessionTimerOverride(examId, token, {
      action,
      reason: note?.trim() || undefined,
    });
    setOverrideNote('');
    setPendingExamAction(null);
    await onRefreshExams?.();
    loadAudit();
  };

  const handleUnlockAndApply = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthBusy(true);
    setAuthError(null);
    try {
      const res = await verifyAdminTimerOverride({
        password: passwordInput,
        adminName: adminName.trim() || 'Administrator',
      });
      setAdminToken(res.token);
      setPasswordInput('');
      if (pendingExamAction) {
        await executeTimerToggle(
          pendingExamAction.examId,
          pendingExamAction.action,
          res.token,
          overrideNote
        );
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authorization failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleRequestTimerToggle = async (
    examId: string,
    action: 'disable' | 'enable'
  ) => {
    if (!adminToken) {
      setPendingExamAction({ examId, action });
      setAuthError(null);
      return;
    }
    setAuthBusy(true);
    setOverrideError(null);
    try {
      await executeTimerToggle(examId, action, adminToken, overrideNote);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Timer override failed.';
      if (/authorization/i.test(msg)) {
        setAdminToken(null);
        setPendingExamAction({ examId, action });
      } else {
        setOverrideError(msg);
      }
    } finally {
      setAuthBusy(false);
    }
  };

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdStatus(null);
    try {
      await updateTimerOverridePassword({
        currentPassword: currentPwd,
        newPassword: newPwd,
        adminName: adminName.trim() || 'Administrator',
      });
      setCurrentPwd('');
      setNewPwd('');
      setPwdStatus({ type: 'ok', text: 'Override password updated and hashed.' });
      loadAudit();
    } catch (err) {
      setPwdStatus({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not update password.',
      });
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-6 py-8 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-neutral-900 tracking-tight">
            Examination Sessions
          </h1>
          <p className="text-sm text-neutral-500 mt-1">
            Open or close published examination sessions, manage duration, timer overrides, and student access codes.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {adminToken ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs font-medium text-emerald-800">
              <Shield className="w-3.5 h-3.5" /> Timer Controls Unlocked ({adminName})
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setPendingExamAction({ examId: '', action: 'disable' })}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-200 bg-white text-xs font-medium text-neutral-700 hover:bg-neutral-50"
            >
              <Shield className="w-3.5 h-3.5 text-amber-600" /> Unlock Timer Controls
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowPasswordForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-200 bg-white text-xs font-medium text-neutral-700 hover:bg-neutral-50"
          >
            <KeyRound className="w-3.5 h-3.5" /> Override Credential
          </button>
        </div>
      </div>

      {overrideError && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
          {overrideError}
        </div>
      )}

      {/* Password Verification Bar for Timer Overrides */}
      {pendingExamAction && !adminToken && (
        <form
          onSubmit={handleUnlockAndApply}
          className="bg-amber-50/70 border border-amber-200 rounded-xl p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-950">
              <Shield className="w-4 h-4 text-amber-700" />
              <span>
                Administrator Password Required
                {pendingExamAction.examId
                  ? ` to ${pendingExamAction.action} session timer`
                  : ' to unlock timer controls'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setPendingExamAction(null);
                setAuthError(null);
                setPasswordInput('');
              }}
              className="text-xs text-neutral-600 hover:text-neutral-900"
            >
              Cancel
            </button>
          </div>

          {authError && (
            <div className="text-xs text-red-700 font-medium">{authError}</div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-neutral-700 block">
                Administrator Name
              </label>
              <input
                type="text"
                required
                value={adminName}
                onChange={(e) => setAdminName(e.target.value)}
                className="w-full px-3 py-1.5 text-xs bg-white border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-neutral-700 block">
                Override Password
              </label>
              <input
                type="password"
                required
                autoFocus
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder="Enter override password"
                className="w-full px-3 py-1.5 text-xs bg-white border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-neutral-700 block">
                Reason (optional)
              </label>
              <input
                type="text"
                value={overrideNote}
                onChange={(e) => setOverrideNote(e.target.value)}
                placeholder="Audit note"
                className="w-full px-3 py-1.5 text-xs bg-white border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
              />
            </div>
            <button
              type="submit"
              disabled={authBusy}
              className="px-4 py-1.5 text-xs font-semibold bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-50"
            >
              {authBusy ? 'Verifying...' : 'Verify & Authorize'}
            </button>
          </div>
        </form>
      )}

      {/* Configurable Override Password Form */}
      {showPasswordForm && (
        <form
          onSubmit={handleUpdatePassword}
          className="bg-white border border-neutral-200 rounded-xl p-5 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-neutral-900">
              Update Timer Override Password
            </h2>
            <button
              type="button"
              onClick={() => setShowPasswordForm(false)}
              className="text-xs text-neutral-500 hover:text-neutral-900"
            >
              Close
            </button>
          </div>
          {hasEnvOverride && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5">
              Environment variable <span className="font-mono">TIMER_OVERRIDE_PASSWORD</span> is configured in server Secrets and overrides stored credentials.
            </p>
          )}
          {pwdStatus && (
            <div
              className={`text-xs p-2.5 rounded-lg border ${
                pwdStatus.type === 'ok'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-red-50 border-red-200 text-red-700'
              }`}
            >
              {pwdStatus.text}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div className="space-y-1">
              <label className="text-xs font-medium text-neutral-600 block">
                Current Password
              </label>
              <input
                type="password"
                required
                value={currentPwd}
                onChange={(e) => setCurrentPwd(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-neutral-600 block">
                New Override Password
              </label>
              <input
                type="password"
                required
                minLength={4}
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
              />
            </div>
            <button
              type="submit"
              disabled={hasEnvOverride}
              className="px-4 py-2 text-xs font-semibold bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-40"
            >
              Save New Password
            </button>
          </div>
        </form>
      )}

      {publishedExams.length === 0 ? (
        <div className="bg-white border border-neutral-200 rounded-xl p-12 text-center text-sm text-neutral-500">
          No published examinations yet. Publish an examination from the builder to manage its live session.
        </div>
      ) : (
        <div className="space-y-4">
          {publishedExams.map((exam) => {
            const timerDisabled = Boolean(exam.session.timerDisabled);
            return (
              <div
                key={exam.id}
                className="bg-white border border-neutral-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5 text-xs text-neutral-500">
                    <span
                      className={`font-semibold ${
                        exam.session.isOpen && exam.status === 'published'
                          ? 'text-emerald-700'
                          : 'text-neutral-600'
                      }`}
                    >
                      {exam.session.isOpen && exam.status === 'published'
                        ? 'Session Open'
                        : 'Session Closed'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{exam.session.durationMinutes} min</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {exam.session.accessMode === 'open'
                        ? 'Open to any candidate'
                        : `Restricted (${exam.session.allowedStudentIds.length} students)`}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={`font-medium ${
                        timerDisabled ? 'text-amber-700' : 'text-neutral-600'
                      }`}
                    >
                      {timerDisabled ? 'Timer Disabled (Admin Override)' : 'Timer Enabled'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenExamBuilder(exam.id)}
                    className="text-base font-semibold text-neutral-900 hover:text-amber-700 text-left"
                  >
                    {exam.name}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="flex items-center gap-2 px-3 py-1.5 bg-neutral-50 border border-neutral-200 rounded-lg text-xs">
                    <span className="text-neutral-500">Code:</span>
                    <span className="font-mono font-semibold text-neutral-900">
                      {exam.session.accessCode}
                    </span>
                    <button
                      type="button"
                      onClick={() => copyCode(exam.id, exam.session.accessCode)}
                      aria-label="Copy access code"
                      className="text-neutral-500 hover:text-neutral-900"
                    >
                      {copiedId === exam.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>

                  <label className="flex items-center gap-1.5 text-xs text-neutral-600">
                    <span>Duration</span>
                    <input
                      type="number"
                      min={10}
                      max={300}
                      value={exam.session.durationMinutes}
                      onChange={(e) =>
                        onUpdateExam(exam.id, {
                          session: {
                            ...exam.session,
                            durationMinutes: Math.max(10, Number(e.target.value) || 110),
                          },
                        })
                      }
                      className="w-16 px-2 py-1.5 border border-neutral-200 rounded-md font-mono tabular-nums bg-white"
                    />
                    <span>min</span>
                  </label>

                  {exam.status !== 'closed' && (
                    <button
                      type="button"
                      disabled={authBusy}
                      onClick={() =>
                        handleRequestTimerToggle(
                          exam.id,
                          timerDisabled ? 'enable' : 'disable'
                        )
                      }
                      className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                        timerDisabled
                          ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
                          : 'bg-white border-neutral-200 text-neutral-700 hover:bg-neutral-50'
                      }`}
                    >
                      {timerDisabled ? (
                        <>
                          <PlayCircle className="w-3.5 h-3.5 text-emerald-700" /> Re-enable Timer
                        </>
                      ) : (
                        <>
                          <PauseCircle className="w-3.5 h-3.5 text-amber-600" /> Disable Timer
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() =>
                      onUpdateExam(exam.id, {
                        status: 'published',
                        session: { ...exam.session, isOpen: !exam.session.isOpen },
                      })
                    }
                    className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                      exam.session.isOpen && exam.status === 'published'
                        ? 'bg-neutral-900 text-white hover:bg-neutral-800'
                        : 'bg-emerald-600 text-white hover:bg-emerald-700'
                    }`}
                  >
                    {exam.session.isOpen && exam.status === 'published' ? (
                      <>
                        <Lock className="w-3.5 h-3.5" /> Close Session
                      </>
                    ) : (
                      <>
                        <Unlock className="w-3.5 h-3.5" /> Open Session
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Timer Override Audit Trail */}
      {auditLogs.length > 0 && (
        <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 bg-neutral-50 border-b border-neutral-200 flex items-center gap-2 text-xs font-semibold text-neutral-800">
            <History className="w-3.5 h-3.5 text-amber-600" />
            <span>Timer Override Audit Log</span>
          </div>
          <div className="overflow-x-auto max-h-60 overflow-y-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-neutral-50/60 border-b border-neutral-200 text-neutral-600">
                <tr>
                  <th className="py-2 px-4 font-medium">Timestamp</th>
                  <th className="py-2 px-4 font-medium">Action</th>
                  <th className="py-2 px-4 font-medium">Examination</th>
                  <th className="py-2 px-4 font-medium">Administrator</th>
                  <th className="py-2 px-4 font-medium">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {auditLogs.map((entry) => (
                  <tr key={entry.id}>
                    <td className="py-2 px-4 font-mono text-[11px] text-neutral-600 whitespace-nowrap">
                      {new Date(entry.timestamp).toLocaleString()}
                    </td>
                    <td className="py-2 px-4 font-medium capitalize">
                      <span
                        className={
                          entry.action === 'disabled'
                            ? 'text-amber-700'
                            : entry.action === 'enabled'
                            ? 'text-emerald-700'
                            : 'text-neutral-700'
                        }
                      >
                        {entry.action.replace('_', ' ')}
                      </span>
                    </td>
                    <td className="py-2 px-4 text-neutral-800">{entry.examName}</td>
                    <td className="py-2 px-4 text-neutral-700">{entry.adminName}</td>
                    <td className="py-2 px-4 text-neutral-500">{entry.note || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

interface SubmissionsViewProps {
  exams: Examination[];
  submissions: Submission[];
}

export const SubmissionsView: React.FC<SubmissionsViewProps> = ({
  exams,
  submissions,
}) => {
  const [selectedExamId, setSelectedExamId] = useState<string>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const filtered =
    selectedExamId === 'all'
      ? submissions
      : submissions.filter((s) => s.examId === selectedExamId);

  return (
    <div className="max-w-6xl mx-auto px-6 py-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-neutral-900 tracking-tight">
            Student Submissions & Results
          </h1>
          <p className="text-sm text-neutral-500 mt-1">
            Review graded examination submissions scored automatically against verified answer keys.
          </p>
        </div>

        <select
          value={selectedExamId}
          onChange={(e) => setSelectedExamId(e.target.value)}
          aria-label="Filter submissions by examination"
          className="px-3 py-2 text-xs font-medium bg-white border border-neutral-200 rounded-lg text-neutral-800"
        >
          <option value="all">All Examinations ({submissions.length})</option>
          {exams.map((ex) => (
            <option key={ex.id} value={ex.id}>
              {ex.name}
            </option>
          ))}
        </select>
      </div>

      <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-12 text-center text-sm text-neutral-500">
            No submissions recorded yet.
          </div>
        ) : (
          <div className="divide-y divide-neutral-200">
            <div className="grid grid-cols-12 gap-3 px-4 py-3 bg-neutral-50 text-xs font-medium text-neutral-600">
              <div className="col-span-3">Candidate</div>
              <div className="col-span-3">Examination</div>
              <div className="col-span-2 text-right">Listening</div>
              <div className="col-span-2 text-right">Reading</div>
              <div className="col-span-2 text-right">Total / CEFR</div>
            </div>

            {filtered.map((sub) => {
              const isExpanded = expandedId === sub.id;
              return (
                <div key={sub.id}>
                  <button
                    type="button"
                    onClick={() => setExpandedId(isExpanded ? null : sub.id)}
                    className="w-full grid grid-cols-12 gap-3 px-4 py-3.5 text-xs text-left items-center hover:bg-neutral-50/70 transition-colors"
                  >
                    <div className="col-span-3 min-w-0">
                      <div className="font-semibold text-neutral-900 truncate">
                        {sub.studentName}
                      </div>
                      <div className="text-[11px] font-mono text-neutral-500">
                        {sub.studentCode} · {formatDuration(sub.durationUsedSeconds)}
                      </div>
                    </div>
                    <div className="col-span-3 truncate text-neutral-700">{sub.examName}</div>
                    <div className="col-span-2 text-right font-mono tabular-nums text-neutral-800">
                      {sub.listeningScore}/{sub.listeningMax}
                    </div>
                    <div className="col-span-2 text-right font-mono tabular-nums text-neutral-800">
                      {sub.readingScore}/{sub.readingMax}
                    </div>
                    <div className="col-span-2 text-right flex items-center justify-end gap-2">
                      <span className="font-mono tabular-nums font-semibold text-neutral-900">
                        {sub.totalScore}/{sub.totalMax} ({sub.percentage}%)
                      </span>
                      <span className="font-semibold text-amber-700">{sub.cefrBand}</span>
                      {isExpanded ? (
                        <ChevronUp className="w-3.5 h-3.5 text-neutral-400" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
                      )}
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="px-4 pb-4 bg-neutral-50/50">
                      <div className="border border-neutral-200 bg-white rounded-lg overflow-hidden max-h-72 overflow-y-auto">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600 sticky top-0">
                            <tr>
                              <th className="py-2 px-3 font-medium">Section</th>
                              <th className="py-2 px-3 font-medium">Q#</th>
                              <th className="py-2 px-3 font-medium">Student Answer</th>
                              <th className="py-2 px-3 font-medium">Accepted Answer</th>
                              <th className="py-2 px-3 font-medium text-right">Status</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-neutral-100">
                            {sub.itemResults.map((item) => (
                              <tr key={`${item.section}_${item.questionNumber}`}>
                                <td className="py-1.5 px-3 capitalize text-neutral-700">
                                  {item.section}
                                </td>
                                <td className="py-1.5 px-3 font-mono tabular-nums">
                                  {item.questionNumber}
                                </td>
                                <td className="py-1.5 px-3 font-mono text-neutral-900">
                                  {item.studentAnswer || '—'}
                                </td>
                                <td className="py-1.5 px-3 font-mono text-neutral-600">
                                  {item.correctAnswers.join(' / ')}
                                </td>
                                <td className="py-1.5 px-3 text-right">
                                  {item.isCorrect ? (
                                    <span className="inline-flex items-center gap-1 text-emerald-700">
                                      <CheckCircle2 className="w-3 h-3" /> Correct
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-red-600">
                                      <XCircle className="w-3 h-3" /> Incorrect
                                    </span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

interface StudentsViewProps {
  students: Student[];
  onAddStudent: (payload: {
    fullName: string;
    email: string;
    studentCode: string;
    group: string;
  }) => Promise<void>;
  onDeleteStudent: (id: string) => Promise<void>;
}

export const StudentsView: React.FC<StudentsViewProps> = ({
  students,
  onAddStudent,
  onDeleteStudent,
}) => {
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [studentCode, setStudentCode] = useState('');
  const [group, setGroup] = useState('Cohort B2');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim() || !studentCode.trim()) return;
    setSubmitting(true);
    try {
      await onAddStudent({
        fullName: fullName.trim(),
        email: email.trim(),
        studentCode: studentCode.trim(),
        group: group.trim() || 'General',
      });
      setFullName('');
      setEmail('');
      setStudentCode('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-6 py-8 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-neutral-900 tracking-tight">
          Student Roster
        </h1>
        <p className="text-sm text-neutral-500 mt-1">
          Manage registered students for restricted examination sessions.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="bg-white border border-neutral-200 rounded-xl p-5 grid grid-cols-1 sm:grid-cols-5 gap-3 items-end"
      >
        <div className="sm:col-span-2 space-y-1">
          <label className="text-xs font-medium text-neutral-600 block">Full Name</label>
          <input
            type="text"
            required
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="e.g., Sofia Alverez"
            className="w-full px-3 py-2 text-xs border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-neutral-600 block">Student ID</label>
          <input
            type="text"
            required
            value={studentCode}
            onChange={(e) => setStudentCode(e.target.value)}
            placeholder="STU-1060"
            className="w-full px-3 py-2 text-xs font-mono border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-neutral-600 block">Email</label>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="student@academy.edu"
            className="w-full px-3 py-2 text-xs border border-neutral-200 rounded-lg focus:outline-none focus:border-amber-600"
          />
        </div>
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-neutral-900 text-white text-xs font-semibold rounded-lg hover:bg-neutral-800 disabled:opacity-50"
        >
          <UserPlus className="w-3.5 h-3.5" /> Add Student
        </button>
      </form>

      <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
        <table className="w-full text-xs text-left">
          <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600">
            <tr>
              <th className="py-3 px-4 font-medium">Student Name</th>
              <th className="py-3 px-4 font-medium">Student ID</th>
              <th className="py-3 px-4 font-medium">Cohort</th>
              <th className="py-3 px-4 font-medium">Email</th>
              <th className="py-3 px-4 font-medium text-right">Remove</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {students.map((stu) => (
              <tr key={stu.id} className="hover:bg-neutral-50/70">
                <td className="py-3 px-4 font-medium text-neutral-900">{stu.fullName}</td>
                <td className="py-3 px-4 font-mono text-neutral-700">{stu.studentCode}</td>
                <td className="py-3 px-4 text-neutral-600">{stu.group}</td>
                <td className="py-3 px-4 text-neutral-600">{stu.email || '—'}</td>
                <td className="py-3 px-4 text-right">
                  <button
                    type="button"
                    onClick={() => onDeleteStudent(stu.id)}
                    aria-label={`Remove ${stu.fullName}`}
                    className="p-1.5 text-neutral-400 hover:text-red-600 rounded transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
