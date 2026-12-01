import type {
  AnswerAnalysisIssue,
  AnswerAnalysisReport,
  AnswerEntry,
  Examination,
  ExamPartConfig,
  ExamStructure,
  ItemResult,
  ListeningPartNumber,
  PageRole,
  PdfMetadata,
  PdfPageSelection,
  QuestionGroupConfig,
  QuestionType,
  ReadinessItem,
  ReadinessReport,
  UnmappedAnswerItem,
} from '../types/exam';

export const LISTENING_PART_NUMBERS: ListeningPartNumber[] = [1, 2, 3, 4, 5, 6];

export function createDefaultStructure(): ExamStructure {
  return {
    structureSource: 'default',
    listeningParts: [
      { partNumber: 1, title: 'Part 1', startQuestion: 1, endQuestion: 8, questionType: 'multiple_choice', options: ['A', 'B', 'C'] },
      { partNumber: 2, title: 'Part 2', startQuestion: 9, endQuestion: 14, questionType: 'gap_fill' },
      { partNumber: 3, title: 'Part 3', startQuestion: 15, endQuestion: 18, questionType: 'matching', options: ['A', 'B', 'C', 'D', 'E', 'F'] },
      { partNumber: 4, title: 'Part 4', startQuestion: 19, endQuestion: 23, questionType: 'matching', options: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] },
      { partNumber: 5, title: 'Part 5', startQuestion: 24, endQuestion: 29, questionType: 'multiple_choice', options: ['A', 'B', 'C'] },
      { partNumber: 6, title: 'Part 6', startQuestion: 30, endQuestion: 35, questionType: 'gap_fill' },
    ],
    readingParts: [
      { partNumber: 1, title: 'Part 1', startQuestion: 1, endQuestion: 6, questionType: 'gap_fill' },
      { partNumber: 2, title: 'Part 2', startQuestion: 7, endQuestion: 14, questionType: 'matching', options: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'] },
      { partNumber: 3, title: 'Part 3', startQuestion: 15, endQuestion: 20, questionType: 'matching', options: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] },
      { partNumber: 4, title: 'Part 4', startQuestion: 21, endQuestion: 29, questionType: 'tfni', options: ['T', 'F', 'NI'] },
      { partNumber: 5, title: 'Part 5', startQuestion: 30, endQuestion: 35, questionType: 'multiple_choice', options: ['A', 'B', 'C', 'D'] },
    ],
  };
}

export function createDefaultSegments(): Record<ListeningPartNumber, { startSeconds: number; endSeconds: number }> {
  return {
    1: { startSeconds: 0, endSeconds: 360 },
    2: { startSeconds: 360, endSeconds: 720 },
    3: { startSeconds: 720, endSeconds: 1080 },
    4: { startSeconds: 1080, endSeconds: 1440 },
    5: { startSeconds: 1440, endSeconds: 1800 },
    6: { startSeconds: 1800, endSeconds: 2160 },
  };
}

export function generateAccessCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `SAF-${suffix}`;
}

/**
 * Resolves explicit individual page lists from PdfMetadata, preserving backwards
 * compatibility with older continuous-range-only exams.
 */
export function resolvePdfPageSelection(pdf: PdfMetadata): PdfPageSelection {
  const total = Math.max(1, pdf.totalPages || 1);

  if (pdf.pageSelection) {
    const clean = (arr: number[]) =>
      Array.from(new Set(arr.filter((n) => Number.isInteger(n) && n >= 1 && n <= total))).sort((a, b) => a - b);

    const listeningPages = clean(pdf.pageSelection.listeningPages ?? []);
    const readingPages = clean(pdf.pageSelection.readingPages ?? []).filter((p) => !listeningPages.includes(p));
    const answerKeyPages = clean(pdf.pageSelection.answerKeyPages ?? []).filter(
      (p) => !listeningPages.includes(p) && !readingPages.includes(p)
    );
    const assignedSet = new Set([...listeningPages, ...readingPages, ...answerKeyPages]);
    const excludedPages: number[] = [];
    for (let p = 1; p <= total; p++) {
      if (!assignedSet.has(p)) excludedPages.push(p);
    }
    return { listeningPages, readingPages, answerKeyPages, excludedPages };
  }

  const listeningPages: number[] = [];
  const readingPages: number[] = [];
  const answerKeyPages: number[] = [];
  const excludedPages: number[] = [];

  const { listening, reading, answerKey } = pdf.pageRanges;
  for (let p = 1; p <= total; p++) {
    if (answerKey && p >= answerKey.start && p <= answerKey.end) {
      answerKeyPages.push(p);
    } else if (p >= listening.start && p <= listening.end) {
      listeningPages.push(p);
    } else if (p >= reading.start && p <= reading.end) {
      readingPages.push(p);
    } else {
      excludedPages.push(p);
    }
  }

  return { listeningPages, readingPages, answerKeyPages, excludedPages };
}

export function getPageRoleMap(pdf: PdfMetadata): Record<number, PageRole> {
  const sel = resolvePdfPageSelection(pdf);
  const map: Record<number, PageRole> = {};
  for (let p = 1; p <= pdf.totalPages; p++) map[p] = 'excluded';
  sel.listeningPages.forEach((p) => { map[p] = 'listening'; });
  sel.readingPages.forEach((p) => { map[p] = 'reading'; });
  sel.answerKeyPages.forEach((p) => { map[p] = 'answerKey'; });
  return map;
}

export function buildPdfSelectionUpdate(
  pdf: PdfMetadata,
  nextSelection: PdfPageSelection
): Pick<PdfMetadata, 'pageRanges' | 'pageSelection'> {
  const total = Math.max(1, pdf.totalPages || 1);
  const clean = (arr: number[]) =>
    Array.from(new Set(arr.filter((n) => Number.isInteger(n) && n >= 1 && n <= total))).sort((a, b) => a - b);

  const listeningPages = clean(nextSelection.listeningPages);
  const readingPages = clean(nextSelection.readingPages).filter((p) => !listeningPages.includes(p));
  const answerKeyPages = clean(nextSelection.answerKeyPages).filter(
    (p) => !listeningPages.includes(p) && !readingPages.includes(p)
  );
  const assigned = new Set([...listeningPages, ...readingPages, ...answerKeyPages]);
  const excludedPages: number[] = [];
  for (let p = 1; p <= total; p++) {
    if (!assigned.has(p)) excludedPages.push(p);
  }

  return {
    pageSelection: {
      listeningPages,
      readingPages,
      answerKeyPages,
      excludedPages,
    },
    pageRanges: {
      listening: listeningPages.length
        ? { start: listeningPages[0], end: listeningPages[listeningPages.length - 1] }
        : { start: 1, end: 1 },
      reading: readingPages.length
        ? { start: readingPages[0], end: readingPages[readingPages.length - 1] }
        : { start: Math.min(total, 2), end: total },
      answerKey: answerKeyPages.length
        ? { start: answerKeyPages[0], end: answerKeyPages[answerKeyPages.length - 1] }
        : null,
    },
  };
}

export function formatPageList(pages: number[]): string {
  if (pages.length === 0) return 'None';
  const sorted = [...pages].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
      start = sorted[i];
      prev = sorted[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
  return ranges.join(', ');
}

export function getEffectiveGroupsForPart(part: ExamPartConfig): QuestionGroupConfig[] {
  if (part.groups && part.groups.length > 0) {
    if (part.groups.length === 1) return part.groups;
    let sorted = true;
    for (let i = 1; i < part.groups.length; i++) {
      if (part.groups[i].startQuestion < part.groups[i - 1].startQuestion) {
        sorted = false;
        break;
      }
    }
    return sorted ? part.groups : [...part.groups].sort((a, b) => a.startQuestion - b.startQuestion);
  }
  return [
    {
      id: `p${part.partNumber}_default`,
      startQuestion: part.startQuestion,
      endQuestion: part.endQuestion,
      questionType: part.questionType,
      options: part.options,
    },
  ];
}

export function getQuestionGroupForNumber(
  parts: ExamPartConfig[],
  qNum: number
): QuestionGroupConfig | undefined {
  for (const part of parts) {
    if (qNum < part.startQuestion || qNum > part.endQuestion) continue;
    const groups = getEffectiveGroupsForPart(part);
    const hit = groups.find((g) => qNum >= g.startQuestion && qNum <= g.endQuestion);
    if (hit) return hit;
    return groups[0];
  }
  return undefined;
}

export function getQuestionNumbersForParts(parts: ExamPartConfig[]): number[] {
  const seen = new Set<number>();
  for (const part of parts) {
    const start = Math.max(1, part.startQuestion);
    const end = Math.max(start, part.endQuestion);
    for (let q = start; q <= end; q++) {
      seen.add(q);
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

export interface QuestionMetaEntry {
  questionType: QuestionType;
  options: string[];
  optionLabels?: Record<string, string>;
  group: QuestionGroupConfig;
}

function defaultOptionsForType(qType: QuestionType): string[] {
  if (qType === 'true_false') return ['T', 'F'];
  if (qType === 'tfni') return ['T', 'F', 'NI'];
  if (qType === 'matching') return ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  return ['A', 'B', 'C', 'D'];
}

export function buildQuestionMetaMap(parts: ExamPartConfig[]): Map<number, QuestionMetaEntry> {
  const map = new Map<number, QuestionMetaEntry>();
  for (const part of parts) {
    const groups = getEffectiveGroupsForPart(part);
    const fallbackGroup = groups[0];
    for (const grp of groups) {
      const qType = grp.questionType ?? part.questionType;
      const options =
        grp.options && grp.options.length > 0
          ? grp.options
          : part.options && part.options.length > 0
          ? part.options
          : defaultOptionsForType(qType);
      const entry: QuestionMetaEntry = {
        questionType: qType,
        options,
        optionLabels: grp.optionLabels,
        group: grp,
      };
      const start = Math.max(1, grp.startQuestion);
      const end = Math.max(start, grp.endQuestion);
      for (let q = start; q <= end; q++) {
        map.set(q, entry);
      }
    }
    if (fallbackGroup) {
      const start = Math.max(1, part.startQuestion);
      const end = Math.max(start, part.endQuestion);
      for (let q = start; q <= end; q++) {
        if (!map.has(q)) {
          const qType = fallbackGroup.questionType ?? part.questionType;
          map.set(q, {
            questionType: qType,
            options:
              fallbackGroup.options && fallbackGroup.options.length > 0
                ? fallbackGroup.options
                : part.options && part.options.length > 0
                ? part.options
                : defaultOptionsForType(qType),
            optionLabels: fallbackGroup.optionLabels,
            group: fallbackGroup,
          });
        }
      }
    }
  }
  return map;
}

export function getQuestionTypeForNumber(parts: ExamPartConfig[], qNum: number): QuestionType {
  const grp = getQuestionGroupForNumber(parts, qNum);
  if (grp) return grp.questionType;
  const match = parts.find((p) => qNum >= p.startQuestion && qNum <= p.endQuestion);
  return match?.questionType ?? 'multiple_choice';
}

export function getPartOptionsForQuestion(parts: ExamPartConfig[], qNum: number): string[] {
  const grp = getQuestionGroupForNumber(parts, qNum);
  if (grp?.options && grp.options.length > 0) return grp.options;
  const match = parts.find((p) => qNum >= p.startQuestion && qNum <= p.endQuestion);
  if (match?.options && match.options.length > 0) return match.options;
  const qType = grp?.questionType ?? match?.questionType ?? 'multiple_choice';
  return defaultOptionsForType(qType);
}

export function getOptionLabelsForQuestion(
  parts: ExamPartConfig[],
  qNum: number
): Record<string, string> | undefined {
  const grp = getQuestionGroupForNumber(parts, qNum);
  return grp?.optionLabels;
}

/**
 * Normalizes Cyrillic lookalike letters commonly produced by OCR into Latin equivalents.
 */
export function normalizeHomoglyphs(input: string): string {
  const map: Record<string, string> = {
    А: 'A', а: 'a',
    В: 'B',
    С: 'C', с: 'c',
    Е: 'E', е: 'e',
    Н: 'H',
    І: 'I', і: 'i',
    К: 'K', к: 'k',
    М: 'M',
    О: 'O', о: 'o',
    Р: 'P', р: 'p',
    Т: 'T',
    Х: 'X', х: 'x',
    У: 'Y', у: 'y',
  };
  return input.replace(/[АаВСсЕеНІіКкМОоРрТХхУу]/g, (ch) => map[ch] ?? ch);
}

/**
 * Expands real answer-sheet notation such as:
 * - "the/a period" -> ["the period", "a period"]
 * - "arm(s)" -> ["arm", "arms"]
 * - "hair(-)dryer" -> ["hairdryer", "hair-dryer", "hair dryer"]
 * - "Harbour / Harbor" -> ["Harbour", "Harbor"]
 * - "four / 4" -> ["four", "4"]
 */
export function expandAcceptableAnswerVariants(rawInput: string): string[] {
  const normalized = normalizeHomoglyphs(rawInput).trim();
  if (!normalized) return [];

  const results = new Set<string>();

  // Split top-level alternatives separated by spaced "/", "|", ";", or " or "
  const chunks = normalized
    .split(/\s+(?:\/|\||;|\bor\b)\s+|\s*;\s*|\s*\|\s*/i)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const chunk of chunks) {
    // Pattern 1: inline slash inside a multi-word phrase, e.g. "the/a period" or "in/at school"
    const inlineSlash = chunk.match(/^([^\s/]+)\/([^\s/]+)\s+(.+)$/);
    if (inlineSlash) {
      results.add(`${inlineSlash[1]} ${inlineSlash[3]}`.trim());
      results.add(`${inlineSlash[2]} ${inlineSlash[3]}`.trim());
      continue;
    }

    // Pattern 2: trailing inline slash, e.g. "color/colour"
    if (/^[^\s/]+\/[^\s/]+$/.test(chunk)) {
      chunk.split('/').forEach((p) => {
        if (p.trim()) results.add(p.trim());
      });
      continue;
    }

    // Pattern 3: optional hyphen "hair(-)dryer"
    if (/\(-\)/.test(chunk)) {
      results.add(chunk.replace(/\(-\)/g, ''));
      results.add(chunk.replace(/\(-\)/g, '-'));
      results.add(chunk.replace(/\(-\)/g, ' '));
      continue;
    }

    // Pattern 4: optional suffix in parentheses, e.g. "arm(s)" or "ticket(s)"
    const optParen = chunk.match(/^(.*)\(([a-zA-Z]+)\)(.*)$/);
    if (optParen) {
      const withoutParen = `${optParen[1]}${optParen[3]}`.replace(/\s+/g, ' ').trim();
      const withParen = `${optParen[1]}${optParen[2]}${optParen[3]}`.replace(/\s+/g, ' ').trim();
      if (withoutParen) results.add(withoutParen);
      if (withParen) results.add(withParen);
      continue;
    }

    results.add(chunk);
  }

  return Array.from(results);
}

/**
 * Automatically recognizes Listening part numbers (1-6) from uploaded filenames.
 */
export function detectListeningPartFromFilename(filename: string): ListeningPartNumber | null {
  const base = filename.replace(/\.[^/.]+$/, '').toLowerCase();

  const explicitPart = base.match(/(?:part|pt|p|track|trk|section|sec)[_\s-]*([1-6])\b/i);
  if (explicitPart) {
    return Number(explicitPart[1]) as ListeningPartNumber;
  }

  const trailingNumber = base.match(/(?:^|[_\s-])0?([1-6])$/);
  if (trailingNumber) {
    return Number(trailingNumber[1]) as ListeningPartNumber;
  }

  const leadingNumber = base.match(/^0?([1-6])(?:[_\s-]|$)/);
  if (leadingNumber) {
    return Number(leadingNumber[1]) as ListeningPartNumber;
  }

  return null;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function suggestPageRanges(totalPages: number): {
  listening: { start: number; end: number };
  reading: { start: number; end: number };
  answerKey: { start: number; end: number } | null;
} {
  if (totalPages <= 1) {
    return {
      listening: { start: 1, end: 1 },
      reading: { start: 1, end: 1 },
      answerKey: null,
    };
  }
  if (totalPages <= 4) {
    const mid = Math.ceil(totalPages / 2);
    return {
      listening: { start: 1, end: mid },
      reading: { start: Math.min(totalPages, mid + 1), end: totalPages },
      answerKey: null,
    };
  }
  const hasKeyAtEnd = totalPages >= 8;
  const contentPages = hasKeyAtEnd ? totalPages - 1 : totalPages;
  const listeningEnd = Math.max(1, Math.round(contentPages * 0.45));
  const readingStart = Math.min(contentPages, listeningEnd + 1);
  return {
    listening: { start: 1, end: listeningEnd },
    reading: { start: readingStart, end: contentPages },
    answerKey: hasKeyAtEnd ? { start: totalPages, end: totalPages } : null,
  };
}

/**
 * Parses pasted answer keys in single-column, two-column, or grouped formats.
 * Preserves duplicates and unmapped lines for administrator verification rather than silently discarding.
 */
export function parsePastedAnswers(
  rawText: string,
  targetSection: 'auto' | 'listening' | 'reading' = 'auto'
): {
  listening: Record<number, AnswerEntry>;
  reading: Record<number, AnswerEntry>;
  parsedCount: number;
  duplicateFlags: Array<{ section: 'listening' | 'reading'; questionNumber: number; values: string[] }>;
  unmappedItems: UnmappedAnswerItem[];
} {
  const listening: Record<number, AnswerEntry> = {};
  const reading: Record<number, AnswerEntry> = {};
  const duplicateFlags: Array<{ section: 'listening' | 'reading'; questionNumber: number; values: string[] }> = [];
  const unmappedItems: UnmappedAnswerItem[] = [];

  let currentSection: 'listening' | 'reading' = targetSection === 'reading' ? 'reading' : 'listening';
  let sawListeningPartOne = false;
  let lastQInSection = 0;
  let parsedCount = 0;

  const lines = rawText.split(/\r?\n/);
  lines.forEach((rawLine, lineIdx) => {
    const line = normalizeHomoglyphs(rawLine).trim();
    if (!line) return;

    // Ignore document title headers
    if (/^(?:answer\s*sheet|answer\s*key|key|answers)$/i.test(line)) {
      return;
    }

    // Two-column header "Listening Reading"
    if (/^listening\s+reading$/i.test(line)) {
      currentSection = 'listening';
      return;
    }

    if (/^listening\b/i.test(line) && !/^\d/.test(line)) {
      currentSection = 'listening';
      lastQInSection = 0;
      return;
    }
    if (/^reading\b/i.test(line) && !/^\d/.test(line)) {
      currentSection = 'reading';
      lastQInSection = 0;
      return;
    }

    // Part headers ("Part 1", "Part 2", etc.)
    const partHeader = line.match(/^part\s+([1-6])$/i);
    if (partHeader) {
      const pNum = Number(partHeader[1]);
      if (targetSection === 'auto' && pNum === 1) {
        if (sawListeningPartOne && Object.keys(listening).length > 0) {
          currentSection = 'reading';
          lastQInSection = 0;
        } else {
          sawListeningPartOne = true;
        }
      }
      return;
    }

    // Match numbered answers on the line (handles side-by-side two-column rows like "1. B   1. taxis")
    const matches = [
      ...line.matchAll(
        /(?:^|\s|;)(\d{1,2})\s*[.):\-–]\s*([^\n;]+?)(?=(?:\s+\d{1,2}\s*[.):\-–])|$)/g
      ),
    ];

    if (matches.length === 0) {
      unmappedItems.push({
        id: `unmap_${lineIdx}`,
        rawText: line,
        suggestedSection: currentSection,
        reason: 'Line has no recognizable question number (expected e.g. "1. B").',
      });
      return;
    }

    // Check if side-by-side two columns on the same line: e.g. "1. B   1. taxis"
    const isSideBySideDualColumn =
      targetSection === 'auto' &&
      matches.length === 2 &&
      Number(matches[1][1]) <= Number(matches[0][1]) + 2 &&
      Number(matches[1][1]) <= 35;

    matches.forEach((m, matchIdx) => {
      const qNum = Number(m[1]);
      const rawVal = m[2].trim();
      if (!Number.isFinite(qNum) || qNum < 1 || qNum > 100 || !rawVal) {
        unmappedItems.push({
          id: `unmap_${lineIdx}_${matchIdx}`,
          rawText: m[0].trim(),
          suggestedSection: currentSection,
          reason: 'Could not extract valid question number or answer.',
        });
        return;
      }

      const acceptableAnswers = expandAcceptableAnswerVariants(rawVal);
      if (acceptableAnswers.length === 0) {
        unmappedItems.push({
          id: `unmap_${lineIdx}_${matchIdx}`,
          rawText: m[0].trim(),
          suggestedSection: currentSection,
          suggestedQuestion: qNum,
          reason: 'Answer value is empty after parsing.',
        });
        return;
      }

      let destSection: 'listening' | 'reading' = currentSection;
      if (targetSection === 'listening') {
        destSection = 'listening';
      } else if (targetSection === 'reading') {
        destSection = 'reading';
      } else if (isSideBySideDualColumn) {
        destSection = matchIdx === 0 ? 'listening' : 'reading';
      } else {
        // Detect reset from e.g. Q35 down to Q1
        if (currentSection === 'listening' && lastQInSection >= 20 && qNum <= 5) {
          currentSection = 'reading';
          destSection = 'reading';
        }
        lastQInSection = qNum;
      }

      const targetMap = destSection === 'listening' ? listening : reading;
      if (targetMap[qNum]) {
        duplicateFlags.push({
          section: destSection,
          questionNumber: qNum,
          values: [...targetMap[qNum].acceptableAnswers, ...acceptableAnswers],
        });
      }

      targetMap[qNum] = {
        acceptableAnswers,
        rawText: rawVal,
        confidence: 'high',
      };
      parsedCount++;
    });
  });

  return { listening, reading, parsedCount, duplicateFlags, unmappedItems };
}

function isTokenCompatibleWithType(
  token: string,
  qType: QuestionType,
  options: string[],
  optionLabels?: Record<string, string>
): boolean {
  const norm = normalizeHomoglyphs(token).trim();
  if (!norm) return false;

  if (qType === 'multiple_choice' || qType === 'matching') {
    const upperOpts = options.map((o) => o.toUpperCase());
    return upperOpts.includes(norm.toUpperCase());
  }

  if (qType === 'true_false') {
    const upper = norm.toUpperCase();
    if (['T', 'F', 'TRUE', 'FALSE', 'YES', 'NO'].includes(upper)) {
      return true;
    }
    if (optionLabels && Object.keys(optionLabels).map((k) => k.toUpperCase()).includes(upper)) {
      return true;
    }
    if (options.map((o) => o.toUpperCase()).includes(upper)) return true;
    return false;
  }

  if (qType === 'tfni') {
    const upper = norm.toUpperCase();
    if (['T', 'F', 'NI', 'NG', 'TRUE', 'FALSE', 'NO INFORMATION', 'NOT GIVEN'].includes(upper)) {
      return true;
    }
    if (optionLabels && Object.keys(optionLabels).map((k) => k.toUpperCase()).includes(upper)) {
      return true;
    }
    // Also allow A, B, C when exam uses A) True, B) False, C) No Information
    if (['A', 'B', 'C'].includes(upper)) return true;
    return false;
  }

  return true;
}

/**
 * Comprehensive Answer Key Analyzer:
 * Detects missing questions, duplicates, unmapped items, low-confidence OCR, and format mismatches.
 */
export function analyzeAnswerKey(exam: Examination): AnswerAnalysisReport {
  const issues: AnswerAnalysisIssue[] = [];
  const missingListening: number[] = [];
  const missingReading: number[] = [];

  const lNums = getQuestionNumbersForParts(exam.structure.listeningParts);
  const rNums = getQuestionNumbersForParts(exam.structure.readingParts);

  const inspectSection = (
    sec: 'listening' | 'reading',
    parts: ExamPartConfig[],
    qNums: number[],
    entries: Record<number, AnswerEntry>,
    missingOut: number[]
  ) => {
    const metaMap = buildQuestionMetaMap(parts);
    for (const qNum of qNums) {
      const entry = entries[qNum];
      if (!entry || entry.acceptableAnswers.length === 0) {
        missingOut.push(qNum);
        issues.push({
          section: sec,
          questionNumber: qNum,
          kind: 'missing',
          message: `${sec === 'listening' ? 'Listening' : 'Reading'} Q${qNum} has no answer configured.`,
        });
        continue;
      }

      if (entry.confidence === 'uncertain') {
        issues.push({
          section: sec,
          questionNumber: qNum,
          kind: 'uncertain',
          currentValue: entry.acceptableAnswers.join(' / '),
          message: `${sec === 'listening' ? 'Listening' : 'Reading'} Q${qNum} was flagged as uncertain during extraction${entry.note ? `: ${entry.note}` : '.'}`,
        });
      }

      const meta = metaMap.get(qNum);
      const qType = meta?.questionType ?? 'multiple_choice';
      const opts = meta?.options ?? ['A', 'B', 'C', 'D'];
      const labels = meta?.optionLabels;

      const incompatible = entry.acceptableAnswers.filter(
        (tok) => !isTokenCompatibleWithType(tok, qType, opts, labels)
      );
      if (incompatible.length > 0) {
        issues.push({
          section: sec,
          questionNumber: qNum,
          kind: 'format_mismatch',
          currentValue: entry.acceptableAnswers.join(' / '),
          message: `${sec === 'listening' ? 'Listening' : 'Reading'} Q${qNum} (${qType.replace('_', ' ')}) has unexpected value "${incompatible.join(', ')}" (expected ${opts.join('/')}).`,
        });
      }
    }
  };

  inspectSection('listening', exam.structure.listeningParts, lNums, exam.answerKey.listening, missingListening);
  inspectSection('reading', exam.structure.readingParts, rNums, exam.answerKey.reading, missingReading);

  for (const dup of exam.answerKey.duplicateFlags ?? []) {
    issues.push({
      section: dup.section,
      questionNumber: dup.questionNumber,
      kind: 'duplicate',
      currentValue: dup.values.join(' vs '),
      message: `Duplicate entry found for ${dup.section === 'listening' ? 'Listening' : 'Reading'} Q${dup.questionNumber}: ${dup.values.join(' / ')}.`,
    });
  }

  for (const unm of exam.answerKey.unmappedItems ?? []) {
    issues.push({
      section: unm.suggestedSection ?? 'listening',
      questionNumber: unm.suggestedQuestion ?? 0,
      kind: 'unmapped',
      currentValue: unm.rawText,
      message: `Unmapped extraction "${unm.rawText}": ${unm.reason}`,
    });
  }

  const totalExpected = lNums.length + rNums.length;
  const totalFilled = totalExpected - missingListening.length - missingReading.length;

  return {
    totalExpected,
    totalFilled,
    missingListening,
    missingReading,
    issues,
    isClean: issues.length === 0,
  };
}

export function evaluateReadiness(exam: Examination): ReadinessReport {
  const items: ReadinessItem[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. Examination PDF
  if (exam.pdf && exam.pdf.totalPages > 0) {
    const sel = resolvePdfPageSelection(exam.pdf);
    if (sel.listeningPages.length === 0 || sel.readingPages.length === 0) {
      items.push({
        key: 'pdf',
        label: 'Examination PDF',
        status: 'warning',
        detail: `${exam.pdf.totalPages} pages · Assign at least 1 Listening and 1 Reading page`,
      });
      errors.push('Assign at least one Listening page and one Reading page in the PDF page selector.');
    } else {
      items.push({
        key: 'pdf',
        label: 'Examination PDF',
        status: 'complete',
        detail: `${exam.pdf.totalPages} pages · Listening p.${formatPageList(sel.listeningPages)}, Reading p.${formatPageList(sel.readingPages)}${sel.excludedPages.length ? ` (${sel.excludedPages.length} excluded)` : ''}`,
      });
    }
  } else {
    items.push({
      key: 'pdf',
      label: 'Examination PDF',
      status: 'missing',
      detail: 'Upload original examination PDF',
    });
    errors.push('Examination PDF is missing.');
  }

  // 2. Listening Audio (Parts 1-6)
  if (exam.audio.mode === 'separate') {
    const seenFileIds = new Map<string, number[]>();
    for (const partNum of LISTENING_PART_NUMBERS) {
      const file = exam.audio.parts[partNum];
      if (file) {
        const list = seenFileIds.get(`${file.originalName}:${file.size}`) ?? [];
        list.push(partNum);
        seenFileIds.set(`${file.originalName}:${file.size}`, list);

        if (!file.playable) {
          items.push({
            key: `listening_${partNum}`,
            label: `Listening Part ${partNum}`,
            status: 'warning',
            detail: `${file.originalName} could not be verified for playback`,
            actionPart: partNum,
          });
          errors.push(`Listening Part ${partNum} audio file cannot be played.`);
        } else {
          items.push({
            key: `listening_${partNum}`,
            label: `Listening Part ${partNum}`,
            status: 'complete',
            detail: `${file.originalName} · ${formatDuration(file.durationSeconds)}`,
            actionPart: partNum,
          });
        }
      } else {
        items.push({
          key: `listening_${partNum}`,
          label: `Listening Part ${partNum}`,
          status: 'missing',
          detail: 'Audio file required',
          actionPart: partNum,
        });
        errors.push(`Listening Part ${partNum} audio is missing.`);
      }
    }

    for (const [key, parts] of seenFileIds.entries()) {
      if (parts.length > 1) {
        const fileName = key.split(':')[0];
        warnings.push(`Duplicate audio assignment: "${fileName}" is assigned to Parts ${parts.join(', ')}.`);
      }
    }
  } else {
    const file = exam.audio.continuousFile;
    if (file && file.playable) {
      for (const partNum of LISTENING_PART_NUMBERS) {
        const seg = exam.audio.segments[partNum];
        const validSeg = seg && seg.endSeconds > seg.startSeconds;
        items.push({
          key: `listening_${partNum}`,
          label: `Listening Part ${partNum}`,
          status: validSeg ? 'complete' : 'warning',
          detail: validSeg
            ? `Segment ${formatDuration(seg.startSeconds)}–${formatDuration(seg.endSeconds)}`
            : 'Invalid segment timestamps',
        });
        if (!validSeg) {
          errors.push(`Listening Part ${partNum} segment timestamps are invalid.`);
        }
      }
    } else {
      for (const partNum of LISTENING_PART_NUMBERS) {
        items.push({
          key: `listening_${partNum}`,
          label: `Listening Part ${partNum}`,
          status: 'missing',
          detail: 'Complete listening audio file required',
        });
      }
      errors.push('Complete Listening audio file is missing.');
    }
  }

  // 3. Answer key & Analyzer check
  const analysis = analyzeAnswerKey(exam);
  const nonMissingIssues = analysis.issues.filter((i) => i.kind !== 'missing');

  if (analysis.totalFilled === analysis.totalExpected && exam.answerKey.verified && nonMissingIssues.length === 0) {
    items.push({
      key: 'answerKey',
      label: 'Answer key',
      status: 'verified',
      detail: `${analysis.totalFilled}/${analysis.totalExpected} answers verified`,
    });
  } else if (analysis.totalFilled < analysis.totalExpected) {
    items.push({
      key: 'answerKey',
      label: 'Answer key',
      status: 'missing',
      detail: `${analysis.totalFilled}/${analysis.totalExpected} answers entered`,
    });
    errors.push(`Answer key is incomplete (${analysis.totalFilled} of ${analysis.totalExpected} questions configured).`);
  } else if (nonMissingIssues.length > 0 && !exam.answerKey.verified) {
    items.push({
      key: 'answerKey',
      label: 'Answer key',
      status: 'warning',
      detail: `${nonMissingIssues.length} answer issue(s) flagged for review`,
    });
    errors.push(`Review and verify ${nonMissingIssues.length} flagged answer key item(s) before publishing.`);
  } else {
    items.push({
      key: 'answerKey',
      label: 'Answer key',
      status: 'warning',
      detail: `${analysis.totalFilled}/${analysis.totalExpected} entered · verification required`,
    });
    errors.push('Answer key must be verified before publishing.');
  }

  // 4. Question configuration
  const lQuestions = getQuestionNumbersForParts(exam.structure.listeningParts);
  const rQuestions = getQuestionNumbersForParts(exam.structure.readingParts);
  const uncertainGroups = [
    ...exam.structure.listeningParts.flatMap((p) => getEffectiveGroupsForPart(p)),
    ...exam.structure.readingParts.flatMap((p) => getEffectiveGroupsForPart(p)),
  ].filter((g) => g.uncertain);

  const hasValidStructure =
    exam.structure.listeningParts.length > 0 &&
    exam.structure.readingParts.length > 0 &&
    lQuestions.length > 0 &&
    rQuestions.length > 0;

  if (!hasValidStructure) {
    items.push({
      key: 'structure',
      label: 'Question configuration',
      status: 'missing',
      detail: 'Invalid part ranges',
    });
    errors.push('Question configuration has invalid part ranges.');
  } else if (uncertainGroups.length > 0) {
    items.push({
      key: 'structure',
      label: 'Question configuration',
      status: 'warning',
      detail: `${uncertainGroups.length} question group(s) flagged for review`,
    });
    warnings.push(`${uncertainGroups.length} question format group(s) were flagged by structure recognition—verify in CEFR Structure.`);
  } else {
    items.push({
      key: 'structure',
      label: 'Question configuration',
      status: 'complete',
      detail: `Listening ${lQuestions.length} Qs (${exam.structure.listeningParts.length} parts) · Reading ${rQuestions.length} Qs (${exam.structure.readingParts.length} parts)`,
    });
  }

  // 5. PDF preview
  if (exam.pdf && exam.pdfPreviewVerified) {
    items.push({
      key: 'pdfPreview',
      label: 'PDF preview',
      status: 'passed',
      detail: 'Rendered and verified',
    });
  } else if (exam.pdf) {
    items.push({
      key: 'pdfPreview',
      label: 'PDF preview',
      status: 'warning',
      detail: 'Waiting for preview render check',
    });
  } else {
    items.push({
      key: 'pdfPreview',
      label: 'PDF preview',
      status: 'missing',
      detail: 'Requires uploaded PDF',
    });
  }

  const completedCount = items.filter(
    (i) => i.status === 'complete' || i.status === 'verified' || i.status === 'passed'
  ).length;

  return {
    isReady: errors.length === 0 && Boolean(exam.name.trim()),
    items,
    errors,
    warnings,
    completedCount,
    totalCount: items.length,
  };
}

function normalizeAnswerToken(
  raw: string,
  questionType: QuestionType,
  optionLabels?: Record<string, string>
): string {
  const cleaned = normalizeHomoglyphs(raw).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!cleaned) return '';

  if (questionType === 'tfni' || questionType === 'true_false') {
    if (cleaned === 't' || cleaned === 'true' || cleaned === 'yes') return 't';
    if (cleaned === 'f' || cleaned === 'false' || cleaned === 'no') return 'f';
    if (
      questionType === 'tfni' &&
      (cleaned === 'ni' || cleaned === 'no information' || cleaned === 'not given' || cleaned === 'ng')
    ) {
      return 'ni';
    }

    // Map A/B/C when optionLabels indicates A=True, B=False, C=No Information / Not Given
    if (optionLabels && optionLabels[cleaned.toUpperCase()]) {
      const mappedLabel = optionLabels[cleaned.toUpperCase()].toLowerCase();
      if (mappedLabel.includes('true')) return 't';
      if (mappedLabel.includes('false')) return 'f';
      if (mappedLabel.includes('no info') || mappedLabel.includes('not given')) return 'ni';
    }
  }
  return cleaned;
}

export function calculateCefrBand(percentage: number): string {
  if (percentage >= 85) return 'C1';
  if (percentage >= 65) return 'B2';
  if (percentage >= 45) return 'B1';
  if (percentage >= 25) return 'A2';
  return 'A1';
}

export function scoreExamination(
  exam: Examination,
  listeningAnswers: Record<number, string>,
  readingAnswers: Record<number, string>
): {
  listeningScore: number;
  listeningMax: number;
  readingScore: number;
  readingMax: number;
  totalScore: number;
  totalMax: number;
  percentage: number;
  cefrBand: string;
  itemResults: ItemResult[];
} {
  const itemResults: ItemResult[] = [];
  let listeningScore = 0;
  let readingScore = 0;

  const lNums = getQuestionNumbersForParts(exam.structure.listeningParts);
  const rNums = getQuestionNumbersForParts(exam.structure.readingParts);

  for (const qNum of lNums) {
    const qType = getQuestionTypeForNumber(exam.structure.listeningParts, qNum);
    const labels = getOptionLabelsForQuestion(exam.structure.listeningParts, qNum);
    const studentRaw = listeningAnswers[qNum] ?? '';
    const acceptable = exam.answerKey.listening[qNum]?.acceptableAnswers ?? [];
    const normStudent = normalizeAnswerToken(studentRaw, qType, labels);
    const isCorrect =
      normStudent.length > 0 &&
      acceptable.some((ans) => normalizeAnswerToken(ans, qType, labels) === normStudent);

    if (isCorrect) listeningScore++;
    itemResults.push({
      section: 'listening',
      questionNumber: qNum,
      studentAnswer: studentRaw,
      correctAnswers: acceptable,
      isCorrect,
    });
  }

  for (const qNum of rNums) {
    const qType = getQuestionTypeForNumber(exam.structure.readingParts, qNum);
    const labels = getOptionLabelsForQuestion(exam.structure.readingParts, qNum);
    const studentRaw = readingAnswers[qNum] ?? '';
    const acceptable = exam.answerKey.reading[qNum]?.acceptableAnswers ?? [];
    const normStudent = normalizeAnswerToken(studentRaw, qType, labels);
    const isCorrect =
      normStudent.length > 0 &&
      acceptable.some((ans) => normalizeAnswerToken(ans, qType, labels) === normStudent);

    if (isCorrect) readingScore++;
    itemResults.push({
      section: 'reading',
      questionNumber: qNum,
      studentAnswer: studentRaw,
      correctAnswers: acceptable,
      isCorrect,
    });
  }

  const listeningMax = lNums.length;
  const readingMax = rNums.length;
  const totalScore = listeningScore + readingScore;
  const totalMax = listeningMax + readingMax;
  const percentage = totalMax > 0 ? Math.round((totalScore / totalMax) * 100) : 0;

  return {
    listeningScore,
    listeningMax,
    readingScore,
    readingMax,
    totalScore,
    totalMax,
    percentage,
    cefrBand: calculateCefrBand(percentage),
    itemResults,
  };
}
