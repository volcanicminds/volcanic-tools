# volcanic-tools, operational plan

Last updated: 30 December 2026, 1.1 done but for TypeScript 7, 2.4 closed, the vector store of 2.3 on a PostgreSQL server; 29 December 2026, 2.1, 2.2 and 2.3 closed; 28 December 2026, phase 2 from the code review; 2 December 2026, plan created.

## Context

`@volcanicminds/tools` 5.0.0 on branch `v5`, not published (npm `latest` is 0.1.2). The items
shared by the four packages (publication on npm, the fate of `main`) live in volcanic-backend's
`docs/TASKS_TO_DO.md`, items 1.1 and 1.2. Limits and configuration are in `docs/limits.md`.

### Decisions taken

- Publication on npm is all four packages together, or none (2 December 2026).

## Phase 1, maintenance

- [!] **1.1 Development majors.** TypeScript 7, ESLint 10, `globals` 17. Blocked by: a
  `typescript-eslint` that accepts TypeScript 7. Verification: lint, type-check, tests, build and
  publint green.
  - [x] TypeScript 6.0, ESLint 10.17, `globals` 17.15. 30 December 2026: lint and type-check clean, 253
    tests passing (3 pending), build and publint green.
  - [!] TypeScript 7: `typescript-eslint` 8.79.0 accepts `<6.1.0` (npm, 30 December 2026).

## Phase 2, code review

The codes after each step (`SENT-1`, `TOOLS-3`) are those of the code review of 28 December 2026.
An item closes when the proof script gives the opposite outcome, the case is a test of the package
and the documentation states the rule. Each step names the defect it removes.

- [x] **2.1 Resumable uploads.** An upload belongs to whoever opened it, on disk and on S3, and an
  error never ends the server. Verification: `npm test` green with the new cases.
  - [x] TOOLS-1: `DELETE /files/<name>` removes any file of the local upload directory, another
    user's upload metadata included.
  - [x] TOOLS-2: The owner check fails open when the store cannot be read: another subject gets the
    upload.
  - [x] TOOLS-3: On S3, terminating a finished upload answers 500 and deletes nothing.
  - [x] TOOLS-6: An `async` upload hook that rejects becomes an unhandled rejection (process exit).
  - [x] TOOLS-8: Upload locks are per process: two instances can write the same upload at once.
  - [x] TOOLS-9: Resource limits are absent by default on uploads.
  - [x] TOOLS-10: The S3 driver sends files in cleartext unless `useSSL` is set.
  - [x] TOOLS-11: The S3 expiry sweep aborts multipart uploads that tus did not create.
  - [x] TOOLS-13: Internal error text reaches upload clients.
  - [x] TOOLS-21: S3 upload metadata is cached forever and `removeOwned` reads every upload of the
    bucket.
  - 29 December 2026: `npm test` 151 passing, 3 pending, 0 failing; four planted defects caught. Over
    HTTP on the local store, another subject's `DELETE` on an upload, on its `.json` and on a file of
    the application answers 404 and the directory is unchanged. S3 is covered by the fake bucket of
    the suite; the three pending cases run against a real one with `TRANSFER_S3_URL`.
  - 29 December 2026, TOOLS-12 with item 4.4 of volcanic-backend: an upload answers the origins of the
    server that hosts it, or `allowedOrigins` where the manager stands alone. One planted defect
    caught. No real browser: requests with an `Origin` header, on the backend started for the test.
- [x] **2.2 Object storage on one S3 client.** The storage module runs on the AWS SDK that the
  package already carries. Verification: `npm test` green with the new cases, `npm audit --omit=dev`
  clean.
  - [x] TOOLS-4: `StorageManager.uploadFile` with a stream and no `size` buffers 528 MiB per upload.
  - [x] TOOLS-5: Bulk deletions report success when S3 refused some keys.
  - [x] TOOLS-18: `uploadFile` silently ignores `options.contentType`.
  - [x] TOOLS-20 (with PKG-1): Two S3 clients: `minio` can go.
  - 29 December 2026: `npm test` 176 passing, 3 pending, 0 failing, planted defects all caught;
    `npm audit --omit=dev` 0 vulnerabilities. A stream of unknown length goes in parts of 16 MiB, two
    in memory at most. The storage is tested on the fake bucket of the suite, not on a real one.
- [x] **2.3 Mailer, AI helpers and MCP.** Bounded in time, cancellable, and no internal message to a
  client. Verification: `npm test` green with the new cases.
  - [x] TOOLS-14: `Mailer` cannot require TLS nor bound its timeouts.
  - [x] TOOLS-15: `PgVectorStore` has no index, no filter and writes a batch row by row.
  - [x] TOOLS-16: `PgVectorStore` quotes `schema` and `table` without escaping.
  - [x] TOOLS-17: `ConcurrencyGuard`: a queued call cannot be cancelled, streams are not counted,
    limit `0` means 2.
  - [x] TOOLS-22: AI helpers drop cancellation and options.
  - [x] TOOLS-23: The two samples carry the same security-sensitive MCP glue.
  - [x] TOOLS-24: A tool output that cannot be serialised sends the raw exception to the MCP client
    and skips `onError`.
  - [x] TOOLS-25: Mail text fallback loses links; small mailer edges.
  - [x] TOOLS-26: README drift: an upload snippet that throws and leaves uploads unowned, retired
    model ids.
  - 29 December 2026: `npm test` 241 passing, 3 pending, 0 failing; 31 planted defects caught, one of
    them after a stronger case. A megabyte of hostile HTML becomes text in under 0.1 seconds. The
    vector store runs on PGlite with pgvector 0.8.1 in the suite; the mailer on a fake transport, not
    on a relay with STARTTLS. The samples take the MCP helpers in their own plans.
  - 30 December 2026: the vector store's tests pass on PostgreSQL 18.6 with pgvector 0.8.7. Eight
    stores that create one table together give no error. `upsertMany` writes its rows in id order: in
    the caller's order, two calls on the same rows deadlocked (5 errors in 12 rounds of 8 stores; 0
    in id order). The case is in `test/unit/vector-store.spec.ts` and catches the order taken out.
- [x] **2.4 Package.** A consumer installs what it uses. Verification: `npm run check-all`, `npx
  publint`, install size of a consumer that imports one module.
  - [x] TOOLS-19: Every consumer installs 28 MB of adapters it may never import.
  - [x] PKG-9: Compiler checks that are off and cost nothing (`noImplicitReturns`, `noUnusedLocals`,
    `noImplicitAny`).
  - [x] PKG-11: `SECURITY.md` and, where missing, `LICENSE`.
  - [x] PKG-12: Workflows: `permissions: contents: read`, exact tool versions, an audit that covers
    the optional peers.
  - [!] PKG-12: Actions pinned by hash. Blocked by: the hash of each action, to be read from GitHub.
    They stay at their major version.
  - [x] PKG-13: `@types/node` at the major of the required engine.
  - 30 December 2026: the packages of mailer, MFA, storage and uploads are optional peers. An
    application that installs the packed library alone takes 660 KB (28.4 MB with every adapter as a
    dependency) and loads the root, `/logger`, `/ai` and `/mcp`; the other modules stop with the
    package they miss and the command that installs it. With the packages those commands name, a
    second round creates the mailer, verifies an MFA code and completes an upload over HTTP. The root
    exports `log`, `ai` and `mcp` alone.
  - 30 December 2026: `check-all` 0 errors, 252 tests passing and 3 pending, publint clean, seven
    planted defects each caught by a test. `npm audit`: nothing in what an application installs, 3
    moderate in the development tools (`minimatch` under `glob` and `mocha`). Not run: the S3 store
    on a real bucket.
