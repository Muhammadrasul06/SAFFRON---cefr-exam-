import fs from 'fs';
import path from 'path';
import type { AnswerEntry, Examination, Student, Submission } from '../src/types/exam';
import {
  createDefaultSegments,
  createDefaultStructure,
  scoreExamination,
} from '../src/utils/examUtils';

/**
 * Generates a valid multi-page PDF 1.4 document with vector diagrams, tables, and text
 * using exact byte-offset xref calculation so pdfjs-dist renders every page cleanly.
 */
function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildPageStream(pageNum: number): string {
  const lines: string[] = [];

  // Header bar
  lines.push('0.96 0.96 0.97 rg');
  lines.push('40 770 515 36 re f');
  lines.push('0.85 0.46 0.02 rg');
  lines.push('40 770 6 36 re f');

  lines.push('BT');
  lines.push('/F2 11 Tf');
  lines.push('0.10 0.12 0.16 rg');
  lines.push(`56 784 Td (${escapePdfText(`SAFFRON CEFR MOCK 22 — EXAMINATION BOOKLET   |   PAGE ${pageNum} OF 12`)}) Tj`);
  lines.push('ET');

  const addText = (x: number, y: number, size: number, bold: boolean, text: string, r = 0.12, g = 0.14, b = 0.18) => {
    lines.push('BT');
    lines.push(`${bold ? '/F2' : '/F1'} ${size} Tf`);
    lines.push(`${r} ${g} ${b} rg`);
    lines.push(`${x} ${y} Td (${escapePdfText(text)}) Tj`);
    lines.push('ET');
  };

  if (pageNum <= 5) {
    addText(44, 738, 16, true, `LISTENING COMPREHENSION — PAGE ${pageNum}`);
    if (pageNum === 1) {
      addText(44, 712, 12, true, 'Part 1: Questions 1–8 (Multiple Choice)', 0.85, 0.46, 0.02);
      addText(44, 692, 10, false, 'You will hear some sentences. Choose the best reply (A, B, or C) for each question.');
      const items = [
        '1. A) At half past seven   B) Opposite the library   C) By train',
        '2. A) Yes, I booked yesterday   B) On the second floor   C) Around twenty minutes',
        '3. A) That sounds helpful   B) Only on Tuesdays   C) In the blue folder',
        '4. A) Next to the reception   B) Not until Friday   C) Two bottles of water',
        '5. A) I prefer the morning session   B) About fifteen euros   C) Because of the rain',
        '6. A) Sure, follow me   B) Three years ago   C) Near the station',
        '7. A) On Platform 4   B) Certainly, here it is   C) Every Wednesday',
        '8. A) By credit card   B) Wait by the entrance   C) Almost finished',
      ];
      items.forEach((txt, idx) => addText(48, 660 - idx * 28, 10.5, false, txt));

      // Diagram box demonstrating embedded map/diagram preservation
      lines.push('0.88 0.90 0.92 RG 1 w');
      lines.push('44 330 508 90 re S');
      addText(56, 398, 10.5, true, 'Reference Schedule Diagram — Community Science Center');
      addText(56, 376, 9.5, false, 'Main Hall (09:00)  -->  Robotics Lab (10:30)  -->  Observatory Roof (14:00)');
      addText(56, 354, 9.5, false, 'Visitor Desk: Ground Floor East Wing   |   Audio Guide Station: Gate B');
    } else if (pageNum === 2) {
      addText(44, 712, 12, true, 'Part 2: Questions 9–14 (Note Completion / Gap Fill)', 0.85, 0.46, 0.02);
      addText(44, 690, 10, false, 'Listen to a museum coordinator giving information about a weekend photography workshop.');
      // Table grid
      lines.push('0.85 0.87 0.90 RG 0.8 w');
      lines.push('44 430 508 220 re S');
      lines.push('44 615 m 552 615 l S');
      lines.push('240 430 m 240 650 l S');
      addText(56, 628, 10.5, true, 'Workshop Field');
      addText(254, 628, 10.5, true, 'Details (Write ONE WORD OR A NUMBER)');
      const rows = [
        ['Workshop location:', '9. ______________________ Studio'],
        ['Maximum group size:', '10. ______________________ participants'],
        ['Morning departure time:', '11. ______________________ a.m.'],
        ['Required equipment:', '12. Tripod and ______________________ lens'],
        ['Guest speaker surname:', '13. Dr. ______________________'],
        ['Lunch venue:', '14. The ______________________ Cafe'],
      ];
      rows.forEach(([k, v], idx) => {
        const y = 588 - idx * 28;
        addText(56, y, 10, true, k);
        addText(254, y, 10, false, v);
      });
    } else if (pageNum === 3) {
      addText(44, 712, 12, true, 'Part 3: Questions 15–18 (Speaker Matching)', 0.85, 0.46, 0.02);
      addText(44, 690, 10, false, 'Match each speaker (15–18) with their main reason for joining the urban cycling initiative (A–F).');
      const speakers = [
        '15. Speaker 1   [   ]',
        '16. Speaker 2   [   ]',
        '17. Speaker 3   [   ]',
        '18. Speaker 4   [   ]',
      ];
      speakers.forEach((s, i) => addText(48, 650 - i * 26, 10.5, true, s));
      const opts = [
        'A. To reduce daily commuting costs',
        'B. To improve cardiovascular fitness',
        'C. Recommended by a colleague at work',
        'D. Avoiding afternoon traffic congestion',
        'E. Exploring new neighborhood parks',
        'F. Testing an electric bicycle before buying',
      ];
      opts.forEach((o, i) => addText(260, 650 - i * 24, 10, false, o));
    } else if (pageNum === 4) {
      addText(44, 712, 12, true, 'Part 4: Questions 19–23 (Map & Route Labelling)', 0.85, 0.46, 0.02);
      addText(44, 690, 10, false, 'Listen to a campus guide explaining the Botanical Gardens layout. Choose A, B, C, or D.');
      // Simple vector campus map
      lines.push('0.82 0.85 0.88 RG 1 w');
      lines.push('44 450 508 210 re S');
      lines.push('180 450 m 180 660 l S');
      lines.push('360 450 m 360 660 l S');
      lines.push('44 555 m 552 555 l S');
      addText(66, 610, 10, true, '[Zone A: Glasshouse]');
      addText(210, 610, 10, true, '[Zone B: Pond Walk]');
      addText(395, 610, 10, true, '[Zone C: Herb Garden]');
      addText(210, 495, 10, true, '[Zone D: Visitor Pavilion]');
      const q4 = [
        '19. Where does the morning guided tour begin?',
        '20. Which zone houses the rare alpine collection?',
        '21. Where are visitors asked to store large backpacks?',
        '22. Which area closes early for irrigation maintenance?',
        '23. Where can guests collect printed trail maps?',
      ];
      q4.forEach((q, i) => addText(48, 415 - i * 28, 10.5, false, q));
    } else {
      addText(44, 712, 12, true, 'Part 5 & Part 6: Questions 24–35', 0.85, 0.46, 0.02);
      addText(44, 686, 11, true, 'Part 5: Questions 24–29 (Extracts — Multiple Choice A, B, or C)');
      addText(48, 662, 10, false, 'Extract 1 (Q24–25): Ocean Acoustics Research   |   Extract 2 (Q26–27): Historic Bridges');
      addText(48, 642, 10, false, 'Extract 3 (Q28–29): Regional Weather Forecasting');
      addText(44, 598, 11, true, 'Part 6: Questions 30–35 (Academic Lecture Summary — Gap Fill)');
      const p6 = [
        'The speaker explains how tidal (30) ______________ patterns influence coastal habitats.',
        'Early instruments relied on copper (31) ______________ anchored to the seabed.',
        'Modern sensors transmit data every (32) ______________ minutes via satellite.',
        'Unexpected temperature shifts primarily affect juvenile (33) ______________.',
        'The research team partnered with (34) ______________ universities in Northern Europe.',
        'Full datasets will be archived in the public (35) ______________ next autumn.',
      ];
      p6.forEach((line, i) => addText(48, 566 - i * 28, 10, false, line));
    }
  } else if (pageNum <= 11) {
    addText(44, 738, 16, true, `READING COMPREHENSION — PAGE ${pageNum}`);
    if (pageNum === 6) {
      addText(44, 710, 12, true, 'Part 1: Questions 1–6 (Cloze Passage — One Word Per Gap)', 0.85, 0.46, 0.02);
      const passage = [
        'Urban Rooftop Farming',
        'Across densely populated cities, unused concrete rooftops are steadily being',
        'converted into productive agricultural spaces. Architects note that (1) __________',
        'green roofs help insulate buildings during summer months while capturing',
        'excess rainwater before it enters storm drains. Local restaurants frequently',
        '(2) __________ directly with rooftop growers to source fresh herbs and leafy',
        'vegetables within hours of harvest. Although installation costs remain (3) __________',
        'for older structures that require reinforcement, municipal grants have (4) __________',
        'many community groups to launch pilot plots. Researchers studying yields over',
        'the past (5) __________ found that lightweight soil blends support steady crop',
        'growth without placing excessive (6) __________ on structural beams.',
      ];
      passage.forEach((line, i) => addText(44, 676 - i * 24, i === 0 ? 11.5 : 10.5, i === 0, line));
    } else if (pageNum === 7 || pageNum === 8) {
      addText(44, 710, 12, true, 'Part 2: Questions 7–14 (Information Matching A–J)', 0.85, 0.46, 0.02);
      addText(44, 686, 10, false, `Text Notices & Course Summaries (Page ${pageNum}) — Match statements 7–14 to notices A–J.`);
      const notices = pageNum === 7
        ? [
            'A. Evening Ceramics: Clay and kiln firing included; beginners welcome.',
            'B. Alpine Navigation: Weekend map-reading expedition; bring waterproof boots.',
            'C. Digital Typography: Focuses on grid geometry and variable font design.',
            'D. Harbour Kayaking: Safety briefing mandatory at 08:15; wetsuits supplied.',
            'E. Acoustic Guitar Workshop: Acoustic instruments only; sheet music provided.',
          ]
        : [
            'F. Urban Birdwatching: Early morning walk along the river reserve.',
            'G. Bookbinding Studio: Hand-sewn journals using archival linen thread.',
            'H. Solar Microgrids: Technical seminar for electrical engineering students.',
            'I. Documentary Editing: Bring laptop with 20GB free storage.',
            'J. Botanical Illustration: Watercolor techniques for native flora.',
          ];
      notices.forEach((n, i) => addText(48, 646 - i * 32, 10, false, n));
      if (pageNum === 8) {
        addText(44, 456, 11, true, 'Questions 7–14: Match each requirement to Notice A–J');
        addText(48, 428, 10, false, '7. Requires your own computer hardware   8. Includes protective clothing   9. Outdoor footwear needed');
        addText(48, 404, 10, false, '10. Covers layout rules for print/web   11. Held near a waterway at dawn   12. Uses traditional needlework');
        addText(48, 380, 10, false, '13. Materials baked in a high-temp oven   14. Intended for power-systems specialists');
      }
    } else if (pageNum === 9) {
      addText(44, 710, 12, true, 'Part 3: Questions 15–20 (Paragraph Heading Matching)', 0.85, 0.46, 0.02);
      addText(44, 686, 10, false, 'Article: "How Cold-Water Coral Reefs Thrive in Deep Oceans"');
      const headings = [
        'Headings: A. Unexpected biodiversity   B. Pressure adaptations   C. Mapping challenges',
        'D. Historical misconceptions   E. Conservation agreements   F. Symbiotic feeding',
        'G. Slow annual growth rates   H. Fisheries impact',
      ];
      headings.forEach((h, i) => addText(48, 650 - i * 24, 10, false, h));
      addText(44, 550, 10.5, true, 'Paragraphs 15–20 correspond to Sections I–VI of the marine survey.');
    } else if (pageNum === 10) {
      addText(44, 710, 12, true, 'Part 4: Questions 21–29 (True / False / No Information)', 0.85, 0.46, 0.02);
      addText(44, 686, 10, false, 'Passage: "The Architecture of Railway Termini in the Nineteenth Century"');
      const tfni = [
        '21. Early iron train sheds were designed primarily to vent locomotive smoke.',
        '22. Most city councils funded terminal construction without private investors.',
        '23. Clock towers served both decorative and timetable synchronization roles.',
        '24. Brick facades were imported exclusively from northern quarries.',
        '25. Passenger waiting rooms were originally divided by ticket class.',
        '26. Engineers underestimated the weight of wide-span glass roofs.',
        '27. Several stations incorporated hotels directly above the concourse.',
        '28. Night freight trains were prohibited from entering central termini.',
        '29. Restoration projects today prioritize acoustic insulation alongside heritage.',
      ];
      tfni.forEach((q, i) => addText(48, 650 - i * 28, 10, false, q));
    } else {
      addText(44, 710, 12, true, 'Part 5: Questions 30–35 (Long Passage — Multiple Choice A–D)', 0.85, 0.46, 0.02);
      addText(44, 686, 10, false, 'Passage: "Memory Consolidation During Quiet Wakefulness"');
      const mc = [
        '30. What prompted neuroscientists to re-examine resting brain activity?',
        '31. According to paragraph 2, brief pauses after practice sessions help to...',
        '32. Why does the author mention the piano-sequence experiment?',
        '33. What limitation of earlier sleep-only studies is highlighted?',
        '34. Which factor reduced replay frequency among test participants?',
        '35. What overall conclusion does the author draw in the final paragraph?',
      ];
      mc.forEach((q, i) => addText(48, 650 - i * 32, 10, false, q));
    }
  } else {
    addText(44, 738, 16, true, 'OFFICIAL ANSWER KEY — PAGE 12');
    addText(44, 712, 11, true, 'CEFR MOCK 22 — Reference Key (Listening Q1–35 & Reading Q1–35)', 0.85, 0.46, 0.02);
    addText(44, 682, 10.5, true, 'LISTENING:');
    addText(44, 662, 9.5, false, '1. B   2. A   3. A   4. B   5. A   6. A   7. B   8. C');
    addText(44, 642, 9.5, false, '9. Harbour / Harbor   10. 12   11. 8:30   12. wide   13. Patel   14. Courtyard');
    addText(44, 622, 9.5, false, '15. D   16. A   17. F   18. B');
    addText(44, 602, 9.5, false, '19. D   20. A   21. D   22. C   23. B');
    addText(44, 582, 9.5, false, '24. B   25. C   26. A   27. B   28. C   29. A');
    addText(44, 562, 9.5, false, '30. current   31. cables   32. 15   33. fish   34. four / 4   35. archive');

    addText(44, 520, 10.5, true, 'READING:');
    addText(44, 500, 9.5, false, '1. planted / vegetated   2. partner / work   3. high   4. enabled / helped   5. decade   6. weight / load');
    addText(44, 480, 9.5, false, '7. I   8. D   9. B   10. C   11. F   12. G   13. A   14. H');
    addText(44, 460, 9.5, false, '15. D   16. A   17. C   18. B   19. G   20. E');
    addText(44, 440, 9.5, false, '21. T   22. F   23. T   24. NI   25. T   26. F   27. T   28. NI   29. T');
    addText(44, 420, 9.5, false, '30. B   31. D   32. A   33. C   34. B   35. D');
  }

  return lines.join('\n');
}

export function generateSampleCefrPdfBuffer(): Buffer {
  const pageCount = 12;
  const objects: string[] = [];

  // 1: Catalog
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // 2: Pages (kids will be 5, 7, 9, ... 27)
  const pageObjIds: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    pageObjIds.push(5 + i * 2);
  }
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`);

  // 3: Helvetica
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  // 4: Helvetica-Bold
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n');

  for (let p = 1; p <= pageCount; p++) {
    const pageId = 5 + (p - 1) * 2;
    const contentId = pageId + 1;
    const stream = buildPageStream(p);
    const streamLen = Buffer.byteLength(stream, 'utf8');

    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamLen} >>\nstream\n${stream}\nendstream\nendobj\n`
    );
  }

  const header = '%PDF-1.4\n';
  const chunks: Buffer[] = [Buffer.from(header, 'utf8')];
  const offsets: number[] = [0];
  let currentOffset = Buffer.byteLength(header, 'utf8');

  for (const obj of objects) {
    offsets.push(currentOffset);
    const buf = Buffer.from(obj, 'utf8');
    chunks.push(buf);
    currentOffset += buf.length;
  }

  const xrefOffset = currentOffset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(Buffer.from(xref, 'utf8'));
  return Buffer.concat(chunks);
}

/**
 * Generates a valid, gentle playable PCM WAV file (16-bit mono 22050 Hz)
 * with soft harmonic chimes so browser <audio> reports real duration and plays smoothly.
 */
export function generateSampleWavBuffer(partNumber: number, durationSeconds = 8): Buffer {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * durationSeconds);
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM
  buffer.writeUInt16LE(1, 20); // Linear PCM
  buffer.writeUInt16LE(1, 22); // Mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  const baseFreq = 261.63 + partNumber * 35; // Distinct gentle pitch per part
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Play 3 soft bell pulses across the clip
    const pulsePos = (t % 2.4);
    const env = pulsePos < 1.2 ? Math.exp(-pulsePos * 3.5) * Math.min(1, pulsePos * 40) : 0.02;
    const tone =
      Math.sin(2 * Math.PI * baseFreq * t) * 0.6 +
      Math.sin(2 * Math.PI * baseFreq * 1.5 * t) * 0.25;
    const sample = Math.max(-1, Math.min(1, tone * env * 0.35));
    buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }

  return buffer;
}

export function buildSeedData(uploadsDir: string): {
  exams: Examination[];
  students: Student[];
  submissions: Submission[];
} {
  const examId = 'exam_cefr_mock_22';
  const examDir = path.join(uploadsDir, examId);
  fs.mkdirSync(examDir, { recursive: true });

  const pdfFilename = 'cefr_mock_22_booklet.pdf';
  const pdfPath = path.join(examDir, pdfFilename);
  const pdfBuf = generateSampleCefrPdfBuffer();
  fs.writeFileSync(pdfPath, pdfBuf);

  const audioParts: Examination['audio']['parts'] = {};
  const durations = [8, 9, 7, 8, 9, 10];
  for (let p = 1; p <= 6; p++) {
    const partNum = p as 1 | 2 | 3 | 4 | 5 | 6;
    const filename = `listening_part_${partNum}.wav`;
    const wavBuf = generateSampleWavBuffer(partNum, durations[p - 1]);
    fs.writeFileSync(path.join(examDir, filename), wavBuf);
    audioParts[partNum] = {
      fileId: `aud_seed_${partNum}`,
      filename,
      originalName: filename,
      size: wavBuf.length,
      url: `/api/files/${examId}/${filename}`,
      durationSeconds: durations[p - 1],
      playable: true,
      uploadedAt: new Date('2026-11-20T09:00:00Z').toISOString(),
    };
  }

  const listeningKey: Record<number, AnswerEntry> = {
    1: { acceptableAnswers: ['B'] },
    2: { acceptableAnswers: ['A'] },
    3: { acceptableAnswers: ['A'] },
    4: { acceptableAnswers: ['B'] },
    5: { acceptableAnswers: ['A'] },
    6: { acceptableAnswers: ['A'] },
    7: { acceptableAnswers: ['B'] },
    8: { acceptableAnswers: ['C'] },
    9: { acceptableAnswers: ['Harbour', 'Harbor'] },
    10: { acceptableAnswers: ['12', 'twelve'] },
    11: { acceptableAnswers: ['8:30', '8.30'] },
    12: { acceptableAnswers: ['wide'] },
    13: { acceptableAnswers: ['Patel'] },
    14: { acceptableAnswers: ['Courtyard'] },
    15: { acceptableAnswers: ['D'] },
    16: { acceptableAnswers: ['A'] },
    17: { acceptableAnswers: ['F'] },
    18: { acceptableAnswers: ['B'] },
    19: { acceptableAnswers: ['D'] },
    20: { acceptableAnswers: ['A'] },
    21: { acceptableAnswers: ['D'] },
    22: { acceptableAnswers: ['C'] },
    23: { acceptableAnswers: ['B'] },
    24: { acceptableAnswers: ['B'] },
    25: { acceptableAnswers: ['C'] },
    26: { acceptableAnswers: ['A'] },
    27: { acceptableAnswers: ['B'] },
    28: { acceptableAnswers: ['C'] },
    29: { acceptableAnswers: ['A'] },
    30: { acceptableAnswers: ['current'] },
    31: { acceptableAnswers: ['cables'] },
    32: { acceptableAnswers: ['15', 'fifteen'] },
    33: { acceptableAnswers: ['fish'] },
    34: { acceptableAnswers: ['four', '4'] },
    35: { acceptableAnswers: ['archive'] },
  };

  const readingKey: Record<number, AnswerEntry> = {
    1: { acceptableAnswers: ['planted', 'vegetated'] },
    2: { acceptableAnswers: ['partner', 'work'] },
    3: { acceptableAnswers: ['high'] },
    4: { acceptableAnswers: ['enabled', 'helped'] },
    5: { acceptableAnswers: ['decade'] },
    6: { acceptableAnswers: ['weight', 'load'] },
    7: { acceptableAnswers: ['I'] },
    8: { acceptableAnswers: ['D'] },
    9: { acceptableAnswers: ['B'] },
    10: { acceptableAnswers: ['C'] },
    11: { acceptableAnswers: ['F'] },
    12: { acceptableAnswers: ['G'] },
    13: { acceptableAnswers: ['A'] },
    14: { acceptableAnswers: ['H'] },
    15: { acceptableAnswers: ['D'] },
    16: { acceptableAnswers: ['A'] },
    17: { acceptableAnswers: ['C'] },
    18: { acceptableAnswers: ['B'] },
    19: { acceptableAnswers: ['G'] },
    20: { acceptableAnswers: ['E'] },
    21: { acceptableAnswers: ['T'] },
    22: { acceptableAnswers: ['F'] },
    23: { acceptableAnswers: ['T'] },
    24: { acceptableAnswers: ['NI'] },
    25: { acceptableAnswers: ['T'] },
    26: { acceptableAnswers: ['F'] },
    27: { acceptableAnswers: ['T'] },
    28: { acceptableAnswers: ['NI'] },
    29: { acceptableAnswers: ['T'] },
    30: { acceptableAnswers: ['B'] },
    31: { acceptableAnswers: ['D'] },
    32: { acceptableAnswers: ['A'] },
    33: { acceptableAnswers: ['C'] },
    34: { acceptableAnswers: ['B'] },
    35: { acceptableAnswers: ['D'] },
  };

  const sampleExam: Examination = {
    id: examId,
    name: 'CEFR MOCK 22 — Reference Examination',
    status: 'published',
    createdAt: '2026-11-20T09:00:00Z',
    updatedAt: '2026-11-20T09:15:00Z',
    publishedAt: '2026-11-20T09:15:00Z',
    pdf: {
      fileId: 'pdf_seed_22',
      filename: pdfFilename,
      originalName: 'CEFR_MOCK_22_Booklet.pdf',
      size: pdfBuf.length,
      url: `/api/files/${examId}/${pdfFilename}`,
      totalPages: 12,
      uploadedAt: '2026-11-20T09:02:00Z',
      pageRanges: {
        listening: { start: 1, end: 5 },
        reading: { start: 6, end: 11 },
        answerKey: { start: 12, end: 12 },
      },
    },
    pdfPreviewVerified: true,
    audio: {
      mode: 'separate',
      parts: audioParts,
      continuousFile: null,
      segments: createDefaultSegments(),
    },
    structure: createDefaultStructure(),
    answerKey: {
      listening: listeningKey,
      reading: readingKey,
      verified: true,
      verifiedAt: '2026-11-20T09:14:00Z',
      source: 'manual',
    },
    session: {
      isOpen: true,
      accessCode: 'SAF-2201',
      durationMinutes: 110,
      availableFrom: null,
      availableUntil: null,
      accessMode: 'open',
      allowedStudentIds: [],
    },
  };

  const students: Student[] = [
    {
      id: 'stu_1',
      fullName: 'Amira Karimova',
      email: 'a.karimova@saffron-academy.edu',
      studentCode: 'STU-1042',
      group: 'Cohort B2-Morning',
      createdAt: '2026-11-15T08:00:00Z',
    },
    {
      id: 'stu_2',
      fullName: 'Daniel Okafor',
      email: 'd.okafor@saffron-academy.edu',
      studentCode: 'STU-1048',
      group: 'Cohort B2-Morning',
      createdAt: '2026-11-15T08:05:00Z',
    },
    {
      id: 'stu_3',
      fullName: 'Elena Novak',
      email: 'e.novak@saffron-academy.edu',
      studentCode: 'STU-1053',
      group: 'Cohort C1-Intensive',
      createdAt: '2026-11-16T10:20:00Z',
    },
  ];

  // Build 2 realistic submissions scored by the actual scoring engine
  const s1L: Record<number, string> = {};
  const s1R: Record<number, string> = {};
  for (let i = 1; i <= 35; i++) {
    s1L[i] = i % 7 === 0 ? 'C' : listeningKey[i].acceptableAnswers[0];
    s1R[i] = i % 6 === 0 ? 'X' : readingKey[i].acceptableAnswers[0];
  }
  const scored1 = scoreExamination(sampleExam, s1L, s1R);

  const s2L: Record<number, string> = {};
  const s2R: Record<number, string> = {};
  for (let i = 1; i <= 35; i++) {
    s2L[i] = i % 4 === 0 ? 'D' : listeningKey[i].acceptableAnswers[0];
    s2R[i] = i % 3 === 0 ? 'NI' : readingKey[i].acceptableAnswers[0];
  }
  const scored2 = scoreExamination(sampleExam, s2L, s2R);

  const submissions: Submission[] = [
    {
      id: 'sub_seed_1',
      examId: sampleExam.id,
      examName: sampleExam.name,
      studentName: 'Amira Karimova',
      studentCode: 'STU-1042',
      startedAt: '2026-11-24T09:00:00Z',
      submittedAt: '2026-11-24T10:42:00Z',
      durationUsedSeconds: 6120,
      listeningAnswers: s1L,
      readingAnswers: s1R,
      ...scored1,
    },
    {
      id: 'sub_seed_2',
      examId: sampleExam.id,
      examName: sampleExam.name,
      studentName: 'Daniel Okafor',
      studentCode: 'STU-1048',
      startedAt: '2026-11-24T09:02:00Z',
      submittedAt: '2026-11-24T10:49:00Z',
      durationUsedSeconds: 6420,
      listeningAnswers: s2L,
      readingAnswers: s2R,
      ...scored2,
    },
  ];

  return {
    exams: [sampleExam],
    students,
    submissions,
  };
}
