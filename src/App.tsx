/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Component, useCallback, useEffect, useRef, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Plus,
  AlertCircle,
  LogIn,
  LogOut,
  ShieldCheck,
  RefreshCw,
} from 'lucide-react';
import type {
  Examination,
  ReadinessReport,
  Student,
  Submission,
} from './types/exam';
import {
  ApiSyncError,
  createExamination,
  createStudent,
  deleteExamination,
  deleteStudent,
  fetchExams,
  fetchSubmissions,
  fetchTimerAuditLogs,
  runWithConcurrency,
  setApiOwnerUid,
  syncExaminationToDb,
  syncStudentsToServer,
  updateExamination,
} from './utils/api';
import {
  createDefaultSegments,
  createDefaultStructure,
  evaluateReadiness,
  generateAccessCode,
} from './utils/examUtils';
import {
  compareExamFreshness,
  getAllCachedExams,
  getCachedExam,
  markExamSyncedInCache,
  removeCachedExam,
  saveCachedExamDraft,
} from './utils/examCache';
import { auth, signInWithGooglePopup, signOutAdmin } from './lib/firebase';
import {
  deleteExaminationFromFirestore,
  deleteStudentFromFirestore,
  ensureAdminOnboardedAndSeeded,
  listExaminationsFromFirestore,
  listStudentsFromFirestore,
  listSubmissionsFromFirestore,
  saveExaminationToFirestore,
  saveStudentToFirestore,
  saveSubmissionToFirestore,
  saveTimerAuditLogToFirestore,
  syncPublishedSessionToFirestore,
} from './lib/firestoreStore';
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

function formatReadableError(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw || 'An unexpected error occurred.');
  try {
    const parsed = JSON.parse(msg) as { error?: string; operationType?: string };
    if (parsed && typeof parsed.error === 'string') {
      if (/permission-denied|Missing or insufficient permissions/i.test(parsed.error)) {
        return 'Your session lacks permission for this operation. Please verify you are signed in with the right Google account.';
      }
      return parsed.error;
    }
  } catch {
    // Plain error string
  }
  return msg;
}

function buildExamWithMeta(
  exam: Examination,
  submissionList: Submission[]
): ExamWithMeta {
  const submissionCount = submissionList.filter((s) => s.examId === exam.id).length;
  return {
    ...exam,
    readiness: evaluateReadiness(exam),
    submissionCount,
  };
}

function createOfflineFallbackExam(name: string, ownerUid: string): Examination {
  const now = new Date().toISOString();
  return {
    id: `exam_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ownerUid,
    revision: 1,
    name: name.trim() || 'Untitled Examination',
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    publishedAt: null,
    pdf: null,
    pdfPreviewVerified: false,
    audio: {
      mode: 'separate',
      parts: {},
      continuousFile: null,
      segments: createDefaultSegments(),
    },
    structure: createDefaultStructure(),
    answerKey: {
      listening: {},
      reading: {},
      verified: false,
      verifiedAt: null,
      source: null,
    },
    session: {
      isOpen: false,
      accessCode: generateAccessCode(),
      durationMinutes: 110,
      availableFrom: null,
      availableUntil: null,
      accessMode: 'open',
      allowedStudentIds: [],
      timerDisabled: false,
      timerUpdatedAt: null,
    },
  };
}

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('SAFFRON ErrorBoundary caught error:', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#f8f9fa] px-6 py-12">
          <div className="max-w-md w-full bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
            <div className="flex items-center gap-2.5 text-red-700 font-semibold text-sm">
              <AlertCircle className="w-5 h-5 shrink-0" />
              <span>Workspace Recovery Required</span>
            </div>
            <p className="text-xs text-neutral-600 leading-relaxed">
              {formatReadableError(this.state.error)}
            </p>
            <div className="flex items-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => this.setState({ error: null })}
                className="px-4 py-2 text-xs font-semibold bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 transition-colors"
              >
                Try Again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-4 py-2 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-700 hover:bg-neutral-50 transition-colors"
              >
                Reload Page
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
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

function SaffronWorkspace() {
  const [isPortalWindow] = useState<boolean>(() => detectStandalonePortalMode());

  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<AdminTab>('examinations');
  const [exams, setExams] = useState<ExamWithMeta[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [dirtyExamIds, setDirtyExamIds] = useState<Set<string>>(() => new Set());
  const [syncingPending, setSyncingPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editingExam, setEditingExam] = useState<Examination | null>(null);
  const [previewExam, setPreviewExam] = useState<Examination | null>(null);
  const [inPortalExam, setInPortalExam] = useState(false);

  const examsRef = useRef<ExamWithMeta[]>([]);
  examsRef.current = exams;
  const studentsRef = useRef<Student[]>([]);
  studentsRef.current = students;
  const submissionsRef = useRef<Submission[]>([]);
  submissionsRef.current = submissions;
  const dirtyIdsRef = useRef<Set<string>>(new Set());
  dirtyIdsRef.current = dirtyExamIds;
  const userRef = useRef<User | null>(null);
  userRef.current = user;

  const updateDirtySet = useCallback((examId: string, dirty: boolean) => {
    setDirtyExamIds((prev) => {
      const has = prev.has(examId);
      if (dirty && has) return prev;
      if (!dirty && !has) return prev;
      const next = new Set(prev);
      if (dirty) next.add(examId);
      else next.delete(examId);
      return next;
    });
  }, []);

  const syncDirtyExamsBatch = useCallback(
    async (
      targetIds: string[],
      candidateExams: ExamWithMeta[],
      candidateStudents: Student[],
      ownerUid: string
    ) => {
      if (targetIds.length === 0) return;
      setSyncingPending(true);
      try {
        for (const examId of targetIds) {
          const cached = await getCachedExam(examId);
          const inMemory = candidateExams.find((e) => e.id === examId);
          const examToSync = cached?.exam ?? inMemory;
          if (!examToSync) {
            updateDirtySet(examId, false);
            continue;
          }

          try {
            const savedCloud = await saveExaminationToFirestore(examToSync, ownerUid, {
              forceOverwrite: true,
              students: candidateStudents,
            });

            let finalExam = savedCloud;
            try {
              const serverSynced = await syncExaminationToDb(savedCloud.id, {
                exam: savedCloud,
                force: true,
              });
              finalExam = {
                ...savedCloud,
                revision: Math.max(savedCloud.revision ?? 1, serverSynced.exam.revision ?? 1),
              };
            } catch {
              // Express sync is secondary to durable Firestore persistence
            }

            await markExamSyncedInCache(
              finalExam.id,
              finalExam,
              cached?.localRevision ?? finalExam.revision ?? 1
            );
            updateDirtySet(finalExam.id, false);
            setExams((prev) =>
              prev.map((item) =>
                item.id === finalExam.id
                  ? buildExamWithMeta(finalExam, submissionsRef.current)
                  : item
              )
            );
            setEditingExam((curr) => (curr && curr.id === finalExam.id ? finalExam : curr));
          } catch {
            // Retain in dirtyExamIds + IndexedDB for automatic retry
          }
        }
      } finally {
        setSyncingPending(false);
      }
    },
    [updateDirtySet]
  );

  const handleSyncPending = useCallback(async () => {
    const currUser = userRef.current;
    if (!currUser || dirtyIdsRef.current.size === 0) return;
    await syncDirtyExamsBatch(
      Array.from(dirtyIdsRef.current),
      examsRef.current,
      studentsRef.current,
      currUser.uid
    );
  }, [syncDirtyExamsBatch]);

  const loadWorkspaceForUser = useCallback(
    async (signedInUser: User) => {
      setLoading(true);
      setError(null);
      setApiOwnerUid(signedInUser.uid);

      try {
        await ensureAdminOnboardedAndSeeded(signedInUser);

        const [cloudExams, expressExams, cloudStudents, cloudSubmissions, cachedRecords] = await Promise.all([
          listExaminationsFromFirestore(signedInUser.uid),
          fetchExams().catch(() => [] as ExamWithMeta[]),
          listStudentsFromFirestore(signedInUser.uid),
          listSubmissionsFromFirestore(signedInUser.uid),
          getAllCachedExams(),
        ]);

        const cloudExamMap = new Map(cloudExams.map((e) => [e.id, e]));
        const expressExamMap = new Map(
          expressExams
            .filter((e) => !e.ownerUid || e.ownerUid === signedInUser.uid)
            .map((e) => [e.id, e])
        );
        const mergedMap = new Map<string, Examination>();
        for (const ce of cloudExams) {
          mergedMap.set(ce.id, ce);
        }

        const recoveredDirtyIds = new Set<string>();

        // Reconcile any newer Express server copies (e.g., saved during Firestore quota pause)
        for (const [examId, srvExam] of expressExamMap.entries()) {
          if (examId === 'exam_cefr_mock_22') continue;
          const cloudMatch = cloudExamMap.get(examId);
          if (!cloudMatch) {
            mergedMap.set(examId, { ...srvExam, ownerUid: signedInUser.uid });
            recoveredDirtyIds.add(examId);
            continue;
          }
          const srvRev = srvExam.revision ?? 0;
          const cloudRev = cloudMatch.revision ?? 0;
          const srvTime = Date.parse(srvExam.updatedAt || '') || 0;
          const cloudTime = Date.parse(cloudMatch.updatedAt || '') || 0;
          if (srvRev > cloudRev || (srvRev === cloudRev && srvTime > cloudTime + 1000)) {
            mergedMap.set(examId, { ...srvExam, ownerUid: signedInUser.uid });
            recoveredDirtyIds.add(examId);
          }
        }

        for (const rec of cachedRecords) {
          // Strict multi-admin isolation for local cache
          const belongsToUser =
            rec.ownerUid === signedInUser.uid ||
            (!rec.ownerUid && (cloudExamMap.has(rec.examId) || expressExamMap.has(rec.examId)));
          if (!belongsToUser) continue;

          const baseline = mergedMap.get(rec.examId) ?? null;
          const { hasNewerLocal } = compareExamFreshness(rec, baseline);
          if (hasNewerLocal) {
            mergedMap.set(rec.examId, {
              ...rec.exam,
              ownerUid: signedInUser.uid,
            });
            recoveredDirtyIds.add(rec.examId);
          }
        }

        // Import any submissions created in Express (e.g., via Student Portal before reload)
        let mergedSubmissions = [...cloudSubmissions];
        try {
          const expressSubs = await fetchSubmissions();
          const knownSubIds = new Set(mergedSubmissions.map((s) => s.id));
          for (const sub of expressSubs) {
            if (!knownSubIds.has(sub.id) && mergedMap.has(sub.examId)) {
              const stampedSub: Submission = { ...sub, ownerUid: signedInUser.uid };
              await saveSubmissionToFirestore(stampedSub, signedInUser.uid).catch(() => {});
              mergedSubmissions.push(stampedSub);
              knownSubIds.add(sub.id);
            }
          }
          mergedSubmissions.sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt));
        } catch {
          // Express offline or unreachable
        }

        const mergedExamList = Array.from(mergedMap.values())
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .map((ex) => buildExamWithMeta(ex, mergedSubmissions));

        setStudents(cloudStudents);
        setSubmissions(mergedSubmissions);
        setExams(mergedExamList);
        setDirtyExamIds(recoveredDirtyIds);

        // Hydrate Express runtime store only for exams missing or older on Express
        void syncStudentsToServer(cloudStudents).catch(() => {});
        const examsNeedingExpressSync = mergedExamList.filter((ex) => {
          const srv = expressExamMap.get(ex.id);
          if (!srv) return true;
          const exRev = ex.revision ?? 0;
          const srvRev = srv.revision ?? 0;
          const exTime = Date.parse(ex.updatedAt || '') || 0;
          const srvTime = Date.parse(srv.updatedAt || '') || 0;
          return exRev > srvRev || exTime > srvTime + 1000;
        });
        if (examsNeedingExpressSync.length > 0) {
          void runWithConcurrency(examsNeedingExpressSync, 4, async (ex) => {
            try {
              await syncExaminationToDb(ex.id, { exam: ex, force: true });
            } catch {
              // Non-blocking
            }
          });
        }

        // Automatically flush any locally recovered dirty drafts back to cloud + server
        if (recoveredDirtyIds.size > 0) {
          void syncDirtyExamsBatch(
            Array.from(recoveredDirtyIds),
            mergedExamList,
            cloudStudents,
            signedInUser.uid
          );
        }
      } catch (err) {
        setError(formatReadableError(err));
      } finally {
        setLoading(false);
      }
    },
    [syncDirtyExamsBatch]
  );

  useEffect(() => {
    if (isPortalWindow) return;

    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);

      if (firebaseUser) {
        void loadWorkspaceForUser(firebaseUser);
      } else {
        setApiOwnerUid(null);
        setExams([]);
        setStudents([]);
        setSubmissions([]);
        setEditingExam(null);
        setPreviewExam(null);
        setDirtyExamIds(new Set());
        setLoading(false);
      }
    });

    return () => unsubscribe();
  }, [isPortalWindow, loadWorkspaceForUser]);

  useEffect(() => {
    if (isPortalWindow) return;
    const handleOnline = () => {
      if (userRef.current && dirtyIdsRef.current.size > 0) {
        void handleSyncPending();
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [isPortalWindow, handleSyncPending]);

  const refreshExams = useCallback(async () => {
    const currUser = userRef.current;
    if (!currUser) return;

    try {
      const [cloudExams, expressExams, auditRes] = await Promise.all([
        listExaminationsFromFirestore(currUser.uid),
        fetchExams().catch(() => [] as ExamWithMeta[]),
        fetchTimerAuditLogs().catch(() => ({ logs: [], hasEnvOverride: false })),
      ]);

      const expressMap = new Map(expressExams.map((e) => [e.id, e]));
      const reconciled: Examination[] = [];

      for (const cloudExam of cloudExams) {
        const srv = expressMap.get(cloudExam.id);
        // Sync live timer override changes triggered via Express /timer-override into Firestore
        if (
          srv &&
          srv.session.timerUpdatedAt &&
          srv.session.timerUpdatedAt !== cloudExam.session.timerUpdatedAt
        ) {
          const updatedExam: Examination = {
            ...cloudExam,
            session: {
              ...cloudExam.session,
              timerDisabled: srv.session.timerDisabled,
              timerUpdatedAt: srv.session.timerUpdatedAt,
            },
          };
          const saved = await saveExaminationToFirestore(updatedExam, currUser.uid, {
            forceOverwrite: true,
            students: studentsRef.current,
          }).catch(() => updatedExam);
          reconciled.push(saved);
        } else {
          reconciled.push(cloudExam);
        }
      }

      // Preserve any locally dirty drafts ahead of cloud state
      for (const dirtyId of dirtyIdsRef.current) {
        const cached = await getCachedExam(dirtyId);
        if (cached && (!cached.ownerUid || cached.ownerUid === currUser.uid)) {
          const idx = reconciled.findIndex((e) => e.id === dirtyId);
          if (idx >= 0) reconciled[idx] = { ...cached.exam, ownerUid: currUser.uid };
          else reconciled.unshift({ ...cached.exam, ownerUid: currUser.uid });
        }
      }

      // Persist recent timer override audit log entries for this admin
      const ownedIds = new Set(reconciled.map((e) => e.id));
      for (const entry of auditRes.logs.slice(0, 15)) {
        if (ownedIds.has(entry.examId) || entry.examId === 'system') {
          void saveTimerAuditLogToFirestore(entry, currUser.uid).catch(() => {});
        }
      }

      const sorted = reconciled
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map((ex) => buildExamWithMeta(ex, submissionsRef.current));
      setExams(sorted);
    } catch (err) {
      setError(formatReadableError(err));
    }
  }, []);

  const handleGoogleSignIn = async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      await signInWithGooglePopup();
    } catch (err) {
      setAuthError(formatReadableError(err));
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    if (dirtyIdsRef.current.size > 0) {
      await handleSyncPending();
    }
    await signOutAdmin();
  };

  const handleCreateExam = async (name: string) => {
    const currUser = userRef.current;
    if (!currUser) return;

    const cleanName = name.trim() || `CEFR Examination ${exams.length + 1}`;
    let created: Examination;
    try {
      created = await createExamination(cleanName);
    } catch {
      created = createOfflineFallbackExam(cleanName, currUser.uid);
    }

    const stamped: Examination = {
      ...created,
      ownerUid: currUser.uid,
      revision: created.revision ?? 1,
    };

    let finalExam = stamped;
    try {
      finalExam = await saveExaminationToFirestore(stamped, currUser.uid, {
        students: studentsRef.current,
      });
      await markExamSyncedInCache(finalExam.id, finalExam, finalExam.revision ?? 1);
      await syncExaminationToDb(finalExam.id, { exam: finalExam, force: true }).catch(() => {});
    } catch {
      await saveCachedExamDraft(stamped, {
        dirty: true,
        revision: 1,
        ownerUid: currUser.uid,
        createdOffline: true,
      });
      updateDirtySet(stamped.id, true);
    }

    setExams((prev) => [
      buildExamWithMeta(finalExam, submissionsRef.current),
      ...prev.filter((item) => item.id !== finalExam.id),
    ]);
    setEditingExam(finalExam);
    setActiveTab('examinations');
  };

  const handleSelectExam = useCallback(async (examId: string) => {
    try {
      // If local IndexedDB holds unsynced edits, open that copy first so nothing is lost
      if (dirtyIdsRef.current.has(examId)) {
        const cached = await getCachedExam(examId);
        if (cached) {
          setEditingExam(cached.exam);
          setActiveTab('examinations');
          return;
        }
      }

      const existing = examsRef.current.find((e) => e.id === examId);
      if (existing) {
        await syncExaminationToDb(existing.id, { exam: existing, force: true }).catch(() => {});
        setEditingExam(existing);
        setActiveTab('examinations');
        return;
      }

      setError('Examination could not be found in your workspace.');
    } catch (err) {
      setError(formatReadableError(err));
    }
  }, []);

  const handleExamUpdated = useCallback((updated: Examination) => {
    setEditingExam(updated);
    setExams((prev) =>
      prev.map((item) =>
        item.id === updated.id
          ? {
              ...updated,
              readiness: evaluateReadiness(updated),
              submissionCount: item.submissionCount,
            }
          : item
      )
    );
  }, []);

  const handleBackFromBuilder = useCallback(() => {
    setEditingExam(null);
    refreshExams().catch(() => {});
  }, [refreshExams]);

  const handleOpenBuilderPreview = useCallback(() => {
    setEditingExam((curr) => {
      if (curr) setPreviewExam(curr);
      return curr;
    });
  }, []);

  const handleDeleteExam = async (examId: string) => {
    const target = examsRef.current.find((e) => e.id === examId);
    if (target) {
      await deleteExaminationFromFirestore(target);
    }
    await deleteExamination(examId).catch(() => {});
    await removeCachedExam(examId);
    updateDirtySet(examId, false);
    if (editingExam?.id === examId) setEditingExam(null);
    setExams((prev) => prev.filter((item) => item.id !== examId));
  };

  const handleQuickCreateFromHeader = async () => {
    try {
      await handleCreateExam(`CEFR Examination ${exams.length + 1}`);
    } catch (err) {
      setError(formatReadableError(err));
    }
  };

  const handleEnsureExamForSubmit = useCallback(async (examId: string): Promise<boolean> => {
    const match = examsRef.current.find((e) => e.id === examId);
    if (match) {
      try {
        await syncExaminationToDb(match.id, { exam: match, force: true });
        return true;
      } catch {
        return false;
      }
    }
    const currUser = userRef.current;
    if (!currUser) return false;
    try {
      const cloudExams = await listExaminationsFromFirestore(currUser.uid);
      const found = cloudExams.find((e) => e.id === examId);
      if (!found) return false;
      await syncExaminationToDb(found.id, { exam: found, force: true });
      return true;
    } catch {
      return false;
    }
  }, []);

  if (isPortalWindow) {
    return <StandaloneStudentPortal />;
  }

  // Full-screen One-Click Examination Preview (exact student runner component without navigation header)
  if (previewExam) {
    return (
      <ExaminationRunner
        exam={previewExam}
        mode="preview"
        onExit={() => setPreviewExam(null)}
        onEnsureExamForSubmit={handleEnsureExamForSubmit}
      />
    );
  }

  const hideHeaderForPortalExam = activeTab === 'portal' && inPortalExam;
  const requiresAuthGate = activeTab !== 'portal' && (!authReady || !user);

  return (
    <div className="min-h-screen flex flex-col bg-[#f8f9fa] text-neutral-900">
      {/* 3-Zone Top Bar Contract (hidden during active student examination for distraction-free focus mode) */}
      {!hideHeaderForPortalExam && (
        <header className="bg-white border-b border-neutral-200 px-6 py-3.5 sticky top-0 z-30">
          <div className="max-w-6xl mx-auto flex items-center justify-between gap-6">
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

            {/* Zone 3: Admin Status + Primary Action */}
            <div className="flex items-center gap-3 shrink-0">
              {user ? (
                <>
                  <span
                    className="hidden lg:inline-flex items-center gap-1.5 text-xs text-neutral-600 max-w-[180px] truncate"
                    title={user.email ?? undefined}
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span className="truncate">{user.email}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleSignOut()}
                    title="Sign out"
                    aria-label="Sign out"
                    className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-neutral-600 border border-neutral-200 rounded-lg hover:bg-neutral-50 transition-colors whitespace-nowrap"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Sign Out</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleQuickCreateFromHeader}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-neutral-900 rounded-lg hover:bg-neutral-800 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5 text-amber-400" />
                    Create New Examination
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleGoogleSignIn()}
                  disabled={signingIn}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-neutral-900 rounded-lg hover:bg-neutral-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <LogIn className="w-3.5 h-3.5 text-amber-400" />
                  {signingIn ? 'Signing in...' : 'Admin Sign In'}
                </button>
              )}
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
        {activeTab === 'portal' ? (
          <StudentPortalView
            onActiveExamChange={setInPortalExam}
            onEnsureExamForSubmit={handleEnsureExamForSubmit}
            onSubmissionCompleted={(sub) => {
              const currUser = userRef.current;
              const stampedSub: Submission = currUser
                ? { ...sub, ownerUid: currUser.uid }
                : sub;
              setSubmissions((prev) => [stampedSub, ...prev]);
              setExams((prev) =>
                prev.map((item) =>
                  item.id === stampedSub.examId
                    ? { ...item, submissionCount: item.submissionCount + 1 }
                    : item
                )
              );
              if (currUser) {
                void saveSubmissionToFirestore(stampedSub, currUser.uid).catch(() => {});
              }
            }}
          />
        ) : requiresAuthGate ? (
          !authReady ? (
            <div className="max-w-md mx-auto px-6 py-20 text-center space-y-3">
              <RefreshCw className="w-5 h-5 text-amber-600 animate-spin mx-auto" />
              <p className="text-sm font-medium text-neutral-700">
                Checking administrator session...
              </p>
            </div>
          ) : (
            <div className="max-w-md mx-auto px-6 py-16">
              <div className="bg-white border border-neutral-200 rounded-xl p-7 space-y-5 text-center">
                <div className="w-11 h-11 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-center mx-auto">
                  <ShieldCheck className="w-5 h-5 text-amber-700" />
                </div>
                <div className="space-y-1.5">
                  <h1 className="text-lg font-semibold text-neutral-900">
                    Sign in to SAFFRON Workspace
                  </h1>
                  <p className="text-xs text-neutral-500 leading-relaxed">
                    Sign in with Google to permanently store and manage your examinations, uploaded PDFs, Listening audio tracks, answer keys, and student results in your private cloud workspace.
                  </p>
                </div>

                {authError && (
                  <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 text-left">
                    {authError}
                  </div>
                )}

                <div className="space-y-2.5 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleGoogleSignIn()}
                    disabled={signingIn}
                    className="w-full inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-neutral-900 text-white text-sm font-semibold rounded-lg hover:bg-neutral-800 disabled:opacity-50 transition-colors"
                  >
                    <LogIn className="w-4 h-4 text-amber-400" />
                    {signingIn ? 'Opening Google Sign-In...' : 'Sign in with Google'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('portal')}
                    className="w-full px-4 py-2 text-xs font-medium border border-neutral-200 rounded-lg text-neutral-700 hover:bg-neutral-50 transition-colors"
                  >
                    Enter Student Examination Portal Instead
                  </button>
                </div>
              </div>
            </div>
          )
        ) : activeTab === 'examinations' && editingExam ? (
          <ExamBuilder
            key={editingExam.id}
            exam={editingExam}
            ownerUid={user?.uid}
            students={students}
            onExamUpdated={handleExamUpdated}
            onDirtyStateChange={updateDirtySet}
            onBack={handleBackFromBuilder}
            onOpenPreview={handleOpenBuilderPreview}
          />
        ) : activeTab === 'examinations' ? (
          <ExaminationsView
            exams={exams}
            loading={loading}
            dirtyExamIds={dirtyExamIds}
            syncingPending={syncingPending}
            onSyncPending={() => void handleSyncPending()}
            onCreateExam={handleCreateExam}
            onSelectExam={handleSelectExam}
            onPreviewExam={(exam) => setPreviewExam(exam)}
            onDeleteExam={handleDeleteExam}
          />
        ) : activeTab === 'sessions' ? (
          <SessionsView
            exams={exams}
            onUpdateExam={async (id, patch) => {
              const currUser = userRef.current;
              const existing = examsRef.current.find((e) => e.id === id);
              const previousAccessCode = existing?.session.accessCode ?? null;

              let updatedExam: Examination;
              try {
                const res = await updateExamination(id, {
                  ...patch,
                  expectedRevision: existing?.revision,
                });
                updatedExam = res.exam;
              } catch (err) {
                if (err instanceof ApiSyncError && err.kind === 'conflict' && err.serverExam) {
                  updatedExam = {
                    ...err.serverExam,
                    ...patch,
                    session: patch.session
                      ? { ...err.serverExam.session, ...patch.session }
                      : err.serverExam.session,
                  };
                } else if (existing) {
                  updatedExam = {
                    ...existing,
                    ...patch,
                    session: patch.session
                      ? { ...existing.session, ...patch.session }
                      : existing.session,
                    updatedAt: new Date().toISOString(),
                  };
                } else {
                  throw err;
                }
              }

              if (currUser) {
                const saved = await saveExaminationToFirestore(updatedExam, currUser.uid, {
                  forceOverwrite: true,
                  students: studentsRef.current,
                  previousAccessCode,
                });
                await markExamSyncedInCache(saved.id, saved, saved.revision ?? 1);
                await syncExaminationToDb(saved.id, { exam: saved, force: true }).catch(() => {});
                updatedExam = saved;
              }

              setExams((prev) =>
                prev.map((item) =>
                  item.id === updatedExam.id
                    ? buildExamWithMeta(updatedExam, submissionsRef.current)
                    : item
                )
              );
            }}
            onRefreshExams={refreshExams}
            onOpenExamBuilder={handleSelectExam}
          />
        ) : activeTab === 'submissions' ? (
          <SubmissionsView exams={exams} submissions={submissions} />
        ) : (
          <StudentsView
            students={students}
            onAddStudent={async (payload) => {
              const currUser = userRef.current;
              let created: Student;
              try {
                created = await createStudent(payload);
              } catch {
                created = {
                  id: `stu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                  ownerUid: currUser?.uid,
                  fullName: payload.fullName,
                  email: payload.email,
                  studentCode: payload.studentCode.trim().toUpperCase(),
                  group: payload.group || 'General',
                  createdAt: new Date().toISOString(),
                };
              }

              let savedStudent = created;
              if (currUser) {
                savedStudent = await saveStudentToFirestore(created, currUser.uid);
              }
              const nextList = [savedStudent, ...studentsRef.current.filter((s) => s.id !== savedStudent.id)];
              setStudents(nextList);
              void syncStudentsToServer(nextList).catch(() => {});

              if (currUser) {
                for (const ex of examsRef.current) {
                  if (ex.status !== 'draft' && ex.session.accessMode === 'restricted') {
                    void syncPublishedSessionToFirestore(ex, currUser.uid, nextList).catch(() => {});
                  }
                }
              }
            }}
            onDeleteStudent={async (id) => {
              const currUser = userRef.current;
              await deleteStudent(id).catch(() => {});
              if (currUser) {
                await deleteStudentFromFirestore(id);
              }
              const nextList = studentsRef.current.filter((s) => s.id !== id);
              setStudents(nextList);
              void syncStudentsToServer(nextList).catch(() => {});

              if (currUser) {
                for (const ex of examsRef.current) {
                  if (ex.status !== 'draft' && ex.session.accessMode === 'restricted') {
                    void syncPublishedSessionToFirestore(ex, currUser.uid, nextList).catch(() => {});
                  }
                }
              }
            }}
          />
        )}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <SaffronWorkspace />
    </ErrorBoundary>
  );
}
