export type QuestionType =
  | 'multiple_choice'
  | 'gap_fill'
  | 'matching'
  | 'tfni'
  | 'true_false'
  | 'short_answer';

export type ExamStatus = 'draft' | 'published' | 'closed';

export type AudioMode = 'separate' | 'continuous';

export type ListeningPartNumber = 1 | 2 | 3 | 4 | 5 | 6;

export type PageRole = 'listening' | 'reading' | 'answerKey' | 'excluded';

export interface PageRange {
  start: number;
  end: number;
}

export interface PdfPageSelection {
  listeningPages: number[];
  readingPages: number[];
  answerKeyPages: number[];
  excludedPages: number[];
}

export interface PdfMetadata {
  fileId: string;
  filename: string;
  originalName: string;
  size: number;
  url: string;
  totalPages: number;
  uploadedAt: string;
  pageRanges: {
    listening: PageRange;
    reading: PageRange;
    answerKey: PageRange | null;
  };
  pageSelection?: PdfPageSelection;
}

export interface AudioFileMetadata {
  fileId: string;
  filename: string;
  originalName: string;
  size: number;
  url: string;
  durationSeconds: number;
  playable: boolean;
  uploadedAt: string;
}

export interface AudioSegment {
  startSeconds: number;
  endSeconds: number;
}

export interface ListeningAudioConfig {
  mode: AudioMode;
  parts: Partial<Record<ListeningPartNumber, AudioFileMetadata>>;
  continuousFile: AudioFileMetadata | null;
  segments: Record<ListeningPartNumber, AudioSegment>;
}

export interface QuestionGroupConfig {
  id: string;
  startQuestion: number;
  endQuestion: number;
  questionType: QuestionType;
  options?: string[];
  optionLabels?: Record<string, string>;
  instruction?: string;
  uncertain?: boolean;
  uncertaintyReason?: string;
}

export interface ExamPartConfig {
  partNumber: number;
  title: string;
  startQuestion: number;
  endQuestion: number;
  questionType: QuestionType;
  options?: string[];
  groups?: QuestionGroupConfig[];
}

export interface ExamStructure {
  listeningParts: ExamPartConfig[];
  readingParts: ExamPartConfig[];
  structureSource?: 'default' | 'ocr_detected' | 'manual';
  structureNotes?: string[];
}

export interface AnswerEntry {
  acceptableAnswers: string[];
  rawText?: string;
  confidence?: 'high' | 'uncertain';
  note?: string;
}

export interface UnmappedAnswerItem {
  id: string;
  rawText: string;
  suggestedSection?: 'listening' | 'reading';
  suggestedQuestion?: number;
  reason: string;
}

export interface AnswerKeyConfig {
  listening: Record<number, AnswerEntry>;
  reading: Record<number, AnswerEntry>;
  verified: boolean;
  verifiedAt: string | null;
  source: 'manual' | 'ocr_pdf' | 'ocr_image' | 'pasted' | null;
  duplicateFlags?: Array<{ section: 'listening' | 'reading'; questionNumber: number; values: string[] }>;
  unmappedItems?: UnmappedAnswerItem[];
}

export interface AnswerAnalysisIssue {
  section: 'listening' | 'reading';
  questionNumber: number;
  kind: 'missing' | 'duplicate' | 'format_mismatch' | 'uncertain' | 'unmapped';
  message: string;
  currentValue?: string;
}

export interface AnswerAnalysisReport {
  totalExpected: number;
  totalFilled: number;
  missingListening: number[];
  missingReading: number[];
  issues: AnswerAnalysisIssue[];
  isClean: boolean;
}

export interface ExamSessionConfig {
  isOpen: boolean;
  accessCode: string;
  durationMinutes: number;
  availableFrom: string | null;
  availableUntil: string | null;
  accessMode: 'open' | 'restricted';
  allowedStudentIds: string[];
  timerDisabled?: boolean;
  timerUpdatedAt?: string | null;
  timerUpdatedBy?: string | null;
  timerOverrideNote?: string | null;
}

export interface TimerOverrideAuditEntry {
  id: string;
  ownerUid?: string;
  examId: string;
  examName: string;
  action: 'disabled' | 'enabled' | 'password_updated';
  adminName: string;
  timestamp: string;
  note?: string;
}

export interface Examination {
  id: string;
  ownerUid?: string;
  revision?: number;
  name: string;
  status: ExamStatus;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  pdf: PdfMetadata | null;
  pdfPreviewVerified: boolean;
  audio: ListeningAudioConfig;
  structure: ExamStructure;
  answerKey: AnswerKeyConfig;
  session: ExamSessionConfig;
}

export interface ReadinessItem {
  key: string;
  label: string;
  status: 'complete' | 'verified' | 'passed' | 'missing' | 'warning';
  detail?: string;
  actionPart?: ListeningPartNumber;
}

export interface ReadinessReport {
  isReady: boolean;
  items: ReadinessItem[];
  errors: string[];
  warnings: string[];
  completedCount: number;
  totalCount: number;
}

export interface Student {
  id: string;
  ownerUid?: string;
  fullName: string;
  email: string;
  studentCode: string;
  group: string;
  createdAt: string;
}

export interface ItemResult {
  section: 'listening' | 'reading';
  questionNumber: number;
  studentAnswer: string;
  correctAnswers: string[];
  isCorrect: boolean;
}

export interface Submission {
  id: string;
  ownerUid?: string;
  examId: string;
  examName: string;
  studentName: string;
  studentCode: string;
  startedAt: string;
  submittedAt: string;
  durationUsedSeconds: number;
  listeningAnswers: Record<number, string>;
  readingAnswers: Record<number, string>;
  listeningScore: number;
  listeningMax: number;
  readingScore: number;
  readingMax: number;
  totalScore: number;
  totalMax: number;
  percentage: number;
  cefrBand: string;
  itemResults: ItemResult[];
}
