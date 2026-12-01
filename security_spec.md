# SAFFRON Firestore Security Specification

## 1. Data Invariants
1. Every examination belongs to exactly one `ownerUid` (`request.auth.uid`), verified via `email_verified == true`.
2. Administrator A cannot `get`, `list`, `create`, `update`, or `delete` Administrator B's examinations, private answer keys, file manifests/chunks, student rosters, submissions, or timer audit logs.
3. Confidential answer keys (`examinations/{examId}/private/answerKey`) are stored separately from examination metadata and `publishedSessions/{accessCode}`, and are never readable by non-owners or unauthenticated candidates.
4. `ownerUid`, `id`, and server creation timestamps (`firestoreCreatedAt`) are immutable after creation; `revision` must be monotonically non-decreasing (`>= existing().revision`) on `examinations` updates.
5. `publishedSessions/{accessCode}` never exposes `answerKey` or student PII (`email`, `fullName`); single-document `get` by exact `accessCode` is allowed only when `status == 'published' && isOpen == true`, while `list` is strictly restricted to the owning administrator.
6. All string fields enforce explicit `.size()` bounds; all array fields enforce `.size() <= MAX` bounds and element type checks; all document IDs enforce `^[a-zA-Z0-9_-]+$` (`<= 128` chars).

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Identity Spoofing on Exam Create**: Authenticated user creates `/examinations/exam_1` with `ownerUid: "victim_uid"`.
2. **Shadow / Ghost Field Injection**: Owner updates `/examinations/exam_1` including unexpected field `isSuperAdmin: true`.
3. **Cross-Admin Read**: Admin B runs `getDoc` or `getDocs(query(collection(db, 'examinations'), where('ownerUid', '==', 'adminA')))`.
4. **Blanket List Query Without Owner Filter**: Signed-in user runs `getDocs(collection(db, 'examinations'))` without `where('ownerUid', '==', uid)`.
5. **Answer Key Leak via Candidate**: Unauthenticated or non-owner user attempts `getDoc(doc(db, 'examinations/exam_1/private/answerKey'))`.
6. **Student PII Leak**: Non-owner or unauthenticated user attempts `getDoc` or `getDocs` on `/students`.
7. **Unverified Email Write**: Authenticated user with `email_verified: false` attempts to create an examination or student.
8. **Immutable Field Tampering**: Owner attempts to update `ownerUid` or `firestoreCreatedAt` or decrement `revision` on `/examinations/exam_1`.
9. **ID Poisoning / 1MB String**: User attempts `setDoc(doc(db, 'examinations', 'invalid/../../id_too_long...'))` or >300-char `name`.
10. **Temporal Integrity Bypass**: Client submits custom past/future `firestoreCreatedAt` instead of `request.time`.
11. **Orphaned Subcollection Write**: Attacker tries to write `/examinations/nonexistent_or_other_exam/fileMeta/f1` where parent exam does not belong to `request.auth.uid`.
12. **Public Session List Scraping**: Unauthenticated user attempts `getDocs(collection(db, 'publishedSessions'))` (`allow list`).
