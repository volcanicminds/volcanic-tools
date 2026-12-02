# volcanic-tools, operational plan

Last updated: 2 December 2026, plan created.

## Context

`@volcanicminds/tools` 5.0.0 on branch `v5`, not published (npm `latest` is 0.1.2). The items
shared by the four packages (publication on npm, the fate of `main`) live in volcanic-backend's
`docs/TASKS_TO_DO.md`, items 1.1 and 1.2. Limits and configuration are in `docs/limits.md`.

### Decisions taken

- Publication on npm is all four packages together, or none (2 December 2026).

## Phase 1, maintenance

- [ ] **1.1 Development majors.** TypeScript 7 (here `^5.9.3`, on npm 7.0.2), ESLint 10
  (`^9.39.2`, 10.16.0), `globals` 17 (`^16.5.0`, 17.15.0); versions read on npm on 2 December
  2026. Verification: lint, type-check, tests, build and publint green.
