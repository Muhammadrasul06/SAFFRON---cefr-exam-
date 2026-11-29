# SAFFRON — Examination Creation & Delivery Platform

**SAFFRON** is a full-stack web platform for creating, configuring, publishing, and delivering CEFR-style Listening and Reading examinations. Administrators upload an original examination PDF booklet, attach Listening audio, configure or OCR-extract the answer key, verify readiness, and publish to a distraction-free Student Portal with automated scoring.

---

## Key Features

### 1. Fast Examination Creation & Management
- **One-Click Creation**: Create new examinations using a pre-configured default CEFR template (6 Listening parts and 5 Reading parts, 35 Listening + 35 Reading questions) without manually authoring 70 individual questions.
- **Examinations Dashboard**: Search and filter examinations by status (`All`, `Published`, `Draft`, `Closed`), inspect readiness checklists (`X/Y ready`), view submission counts, preview exams, or delete drafts and sessions.
- **Included Sample Kit**: Pre-seeded `CEFR MOCK 22` examination with downloadable sample booklet PDF and 6 Listening WAV tracks so workflows can be tested immediately.

### 2. PDF Booklet Upload, Page Visibility & AI Structure Recognition
- **Drag-and-Drop PDF Upload**: Client-side page extraction, byte-level upload progress, and replacement without restarting exam setup.
- **Original Booklet Fidelity**: Renders embedded images, diagrams, maps, and tables via `pdfjs-dist` with continuous vertical scroll and single-page navigation modes.
- **Individual & Non-Contiguous Page Selector**:
  - Assign exact page ranges or toggle individual pages as **Listening**, **Reading**, **Answer Key (hidden)**, or **Excluded**.
  - Supports non-contiguous page selections (for example, Listening on pages `2, 3, 4, 6, 7` while excluding page `5`).
- **Strict Student Visibility Enforcement**:
  - Answer-key and excluded page references are stripped from student API payloads (`/api/student/exams`, `/api/student/enter`).
  - Students only see Listening pages during the Listening section and Reading pages during the Reading section.
- **AI Structure & Mixed-Format Detection**:
  - Uses `@google/genai` on the server (`POST /api/exams/:id/analyze-structure`) to classify page roles and detect Listening/Reading parts, including **mixed question formats within a single part** (e.g., Questions 21–24 Multiple Choice + Questions 25–29 True/False/No Information inside Reading Part 4).
  - Includes a manual CEFR Structure Editor for adjusting question ranges, splitting parts into multiple question groups, and customizing option labels.

### 3. Listening Audio Pipeline
- **Separate 6-Part Mode**:
  - Six dedicated upload cards (Parts 1–6) plus a bulk drag-and-drop uploader running up to 3 parallel uploads concurrently.
  - Automatic part detection from filenames (e.g., `listening_part_1.mp3`), duplicate file protection, and an assignment UI for unrecognized filenames.
- **Continuous Full-Recording Mode**:
  - Upload a single complete Listening audio track and set per-part start/end timestamps using live player time capture.
- **Chunked Uploads & Byte-Range Streaming**:
  - Supports MP3, WAV, and M4A uploads with automatic 2 MB chunked transfers and retries for files over 4 MB.
  - Streams PDF and audio assets via HTTP `206 Partial Content` byte-range responses for smooth audio scrubbing.

### 4. Answer Key Configuration, OCR & Quality Analyzer
- **Three Input Methods**:
  - **Manual Grid**: Format-aware clickable option selectors (`A/B/C/D`, `T/F`, `T/F/NI`, matching letters) and text fields.
  - **AI OCR Extraction**: Extract answers from uploaded images (`PNG`, `JPEG`, `WebP`), standalone PDFs, or the hidden Answer Key pages of the uploaded examination PDF, including two-column Listening/Reading answer sheets.
  - **Smart Paste**: Paste multi-line or two-column answer keys with automatic section/part detection.
- **Acceptable Variant Expansion & Normalization**:
  - Automatically expands answer-key shorthand such as `the/a period`, `arm(s)`, `hair(-)dryer`, and `Harbour / Harbor`.
  - Normalizes Cyrillic/Unicode lookalike characters to standard ASCII Latin.
- **Answer-Key Analyzer & Verification**:
  - Flags missing items, duplicate numbers, uncertain OCR extractions, unmapped lines, and format mismatches with inline fix actions and a final verification lock.

### 5. Responsive Examination Runner & Question Types
- **Adaptive Answer Layout** across every supported question format:
  - **Multiple Choice**: Equal-width `1/N` responsive button grids for 2–6+ options.
  - **True / False**: Two full-width selection buttons.
  - **True / False / Not Given (or No Information)**: Three equal-width selection buttons displaying full option labels.
  - **Matching**: Clean multi-column option selector grids.
  - **Gap Fill & Short Answer**: Full-width text inputs supporting multiple acceptable answer variants.
- **One-Click Dry-Run Preview**: Administrators can launch the exact student interface from the builder or dashboard without saving test submissions.

### 6. Student Portal, Sessions, Timer Override & Scoring
- **Integrated & Direct Student Portal (`Student Portal` tab / `/portal`)**: Opens directly inside the app's main navigation (with `/portal` also supported for direct candidate links), featuring session access-code entry, open session listing, and distraction-free focus mode during active exams.
- **Session Controls & Roster**:
  - Open/pause/close live sessions, configure duration (minutes), set start/end availability windows, copy access codes, and switch between `Open Entry` and `Roster Restricted` access.
  - Manage student rosters (`Full Name`, `Student ID`, `Email`, `Group`).
- **Administrator-Protected Timer Override**:
  - Server-side salted `scrypt` password verification and session-scoped HMAC-SHA256 Bearer tokens (`POST /api/admin/timer-override/verify`, `POST /api/exams/:id/timer-override`).
  - Administrators can disable or re-enable the countdown timer mid-session (from **Sessions** or discreetly inside the runner), synced every 5 seconds to active candidates (`/api/student/exams/:id/session-status`).
  - Supports password updates via environment Secrets (`TIMER_OVERRIDE_PASSWORD`) or the Sessions security panel, with an audit log (`/api/admin/timer-audit`).
- **Automated Scoring & Submissions Analytics**: Instant Listening/Reading scoring, percentage calculation, CEFR band estimation (`A1`–`C1`), and item-by-item review in **Submissions**.

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons, `pdfjs-dist`
- **Backend**: Node.js (`>= 22.18` native TypeScript execution or `tsx`), Express 4, Multer
- **AI / OCR**: `@google/genai` (server-side only via `/api/*` routes)
- **Persistence**: Local JSON database (`data/db.json`) and filesystem asset storage (`data/uploads/`)

---

## Project Structure

```text
├── server.ts                        # Express server, API routes, Vite dev middleware, static prod serving
├── server/
│   └── sampleAssets.ts              # Seed data and sample CEFR MOCK 22 PDF/WAV generator
├── src/
│   ├── App.tsx                      # Admin workspace & standalone /portal router
│   ├── types/exam.ts                # Shared examination, structure, audio, and submission types
│   ├── utils/
│   │   ├── api.ts                   # Frontend API client & chunked upload manager
│   │   └── examUtils.ts             # Readiness checks, page selection, answer parser, scoring engine
│   └── components/
│       ├── ExaminationsView.tsx     # Exam list, quick creation, and sample assets
│       ├── ExamBuilder.tsx          # 4-step exam setup, readiness checklist, publish controls
│       ├── PdfSection.tsx           # PDF upload, page ranges, and non-contiguous page selector
│       ├── PdfViewer.tsx            # Continuous & single-page PDF renderer (pdfjs-dist)
│       ├── AudioSection.tsx         # 6-part parallel audio upload & continuous timestamp editor
│       ├── AudioPreviewPlayer.tsx   # Streaming audio preview player
│       ├── AnswerKeySection.tsx     # Manual, OCR, and paste answer-key editor + analyzer
│       ├── ExaminationRunner.tsx    # Split-pane exam interface, adaptive inputs, timer & scoring view
│       ├── SessionsSubmissionsViews.tsx # Live sessions, timer override auth/audit, submissions, students
│       └── StudentPortalView.tsx    # Candidate entry portal
└── .env.example                     # Environment variable template
```

---

## Environment Variables

Copy `.env.example` to `.env` for local development or configure these variables in your hosting provider's dashboard:

| Variable | Required | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | Recommended | Enables AI PDF structure/mixed-format detection and OCR answer-key extraction. Manual setup and Smart Paste work without it. |
| `APP_URL` | Optional | Public base URL of the deployed application. |
| `TIMER_OVERRIDE_PASSWORD` | Optional | Sets an administrator password for timer overrides via environment secrets (takes precedence over the stored database hash). |
| `TIMER_TOKEN_SECRET` | Optional | Signing secret for administrator timer override Bearer tokens (auto-generated at runtime if omitted). |
| `NODE_ENV` | Production | Set to `production` when serving the built `dist/` bundle via `npm start`. |
| `PORT` | Production | Port bound in production mode (defaults to `3000`; development always uses `3000`). |

---

## Local Development & Production Build

### Prerequisites
- **Node.js 22.18+** (or Node.js 20+ using `npm run dev` via `tsx`)
- **npm**

### Commands
```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables
cp .env.example .env
# Add your GEMINI_API_KEY inside .env (optional for manual-only workflows)

# 3. Start development server (Express + Vite middleware on http://localhost:3000)
npm run dev

# 4. Type-check
npm run lint

# 5. Build frontend for production
npm run build

# 6. Run production server (serves dist/ and /api/*)
NODE_ENV=production npm start
```

---

## Publishing to GitHub

Runtime data (`data/db.json` and `data/uploads/`) and `.env` files are excluded by `.gitignore` so secrets, student records, and uploaded media are not committed. On first startup, the server automatically initializes `data/` and seeds the `CEFR MOCK 22` demo assets.

```bash
git init
git add .
git commit -m "Initial commit: SAFFRON Examination Platform"
git branch -M main
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

---

## Free Hosting Options

> **Important:** SAFFRON is a **full-stack Node.js + Express application** (`/api/*` file uploads, streaming, scoring, and server-side Gemini calls). Static-only hosts such as **GitHub Pages** or plain static CDNs cannot run `server.ts`.

Deploy the repository to any free full-stack Node.js host using:
- **Build Command**: `npm install && npm run build`
- **Start Command**: `NODE_ENV=production npm start` (or `npx tsx server.ts` if the host runs Node `< 22.18`)
- **Environment Variables**: `NODE_ENV=production`, `GEMINI_API_KEY`, and optionally `TIMER_OVERRIDE_PASSWORD` / `TIMER_TOKEN_SECRET`

Compatible free-tier platforms:
1. **Render (Web Service)** — Connects directly to your GitHub repo and gives a free `https://<app>.onrender.com` subdomain. *(Note: free tier sleeps after inactivity and uses an ephemeral filesystem unless a disk is attached, so uploaded exam files reset on container restarts.)*
2. **Koyeb / Fly.io / Railway** — Deploy directly from GitHub or Docker with free `*.koyeb.app` / `*.fly.dev` / `*.up.railway.app` URLs (`Fly.io` also supports attaching a small persistent volume for `data/`).
3. **Google Cloud Run** — Containerized deployment with generous free tier and a `*.run.app` URL.
