# Security Specification (Payload-First TDD) — Portal Dokumentasi Prakerin Clasnet

## 1. Data Invariants
1. **Owner Binding**: Every uploaded `Work` document must set `ownerUid == request.auth.uid`, and `ownerUid` and `createdAt` are immutable once created. Every `ParticipantProfile` must bind `uid == request.auth.uid` and `userId == request.auth.uid`.
2. **Profile Isolation (Split-Collection PII)**: `users/{userId}` contains `email` and account PII; only the owning verified user (`request.auth.uid == userId`) may `get` or write it. Public intern/alumni portfolios reside in `/participantProfiles/{userId}` with zero PII (`email`, `whatsapp`, `address`) and are readable publicly only when `isPublic == true`.
3. **Self-Service Publication**: Verified participants can publish, update, or delete their own `works` (`status == 'published'`, `featured == false` on create) and their own `/participantProfiles/{userId}` without any admin/mentor role.
4. **Strict Keys & Volumetric Guards**: All IDs match `^[a-zA-Z0-9_\-]+$` with length `<= 128`, every string has explicit `.size()` bounds, arrays (`technologies`, `memberNames`, `skills`) are capped (`<= 15` / `<= 10`), and server timestamps (`request.time`) are enforced on `createdAt`/`updatedAt`.

## 2. Attack Payloads (All Must Yield `PERMISSION_DENIED`)
1. **Identity Spoofing on Work Create**: Authenticated user A creates `works/wrk-1` with `ownerUid: "user-B"`.
2. **Self-Feature Bypass**: Authenticated student creates `works/wrk-2` with `featured: true`.
3. **Shadow Field Injection**: Student includes extra undeclared key `isVerified: true` in `works/wrk-3` or `email: "a@b.c"` in `participantProfiles/{uid}`.
4. **Self-Admin Role Escalation**: Student registers `users/{uid}` with `role: "admin"`.
5. **Profile Update Role Escalation**: Existing student updates `users/{uid}` changing `role` from `"student"` to `"admin"`.
6. **PII Blanket Read**: Signed-in user A attempts `get` on `users/user-B` or unscoped `list` on `/users`.
7. **Unverified Email Write**: User signs in with `email_verified: false` and attempts to create/update `works` or `participantProfiles`.
8. **Foreign Profile Hijack**: Authenticated user A attempts to create or update `/participantProfiles/user-B` or mutate `uid` / `createdAt`.
9. **Resource Poisoning / Oversized String**: Student submits `bio` > 1200 chars or `title` > 180 chars (or invalid doc ID `../hack`).
10. **Array Flood**: Student submits `skills` or `technologies` array with > 15 items or non-string first element.
11. **Timestamp Forgery**: Student supplies client timestamp for `createdAt` or mutates `createdAt` during an `update`.
12. **Unscoped Public List Scraping**: Visitor queries `/participantProfiles` without filtering `isPublic == true` when private drafts exist.
13. **Registration PII Leakage**: Non-admin or unauthenticated visitor attempts `get` or `list` on `/prakerinRegistrations`.
14. **Forged Registration Approval**: Public applicant submits `/prakerinRegistrations/{code}` with `decisionStatus: "Diterima"` or populated `reviewedBy` / `adminNotes` / `emailSentAt`.
15. **Analytics Counter Tampering**: Public visitor attempts `get`/`list`/`delete` on `/visitDays`, sets `total` to `99999`, or decrements a route counter instead of incrementing by `+1`.

## 3. Additional Data Invariants (Production Persistence)
- `prakerinRegistrations/{registrationCode}` replaces ephemeral `/tmp/clasnet_prakerin_registrations.json`. Public callers may only `create` a strictly validated record with `decisionStatus == 'Menunggu'` and server timestamps; only verified admins (`isAdmin()`) may `get`, `list`, `update` decision/email fields, or `delete`.
- `visitDays/{dateKey}` replaces ephemeral `/tmp/clasnet_visit_stats.json`. One bounded document per `YYYY-MM-DD` date key with zero PII. Public callers may only `create` with `total == 1` or atomically increment counters by `+1`; only verified admins (`isAdmin()`) may `get` or `list`.

