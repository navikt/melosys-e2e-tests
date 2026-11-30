# Quick Start

Get started with Melosys E2E tests in 5 minutes.

---

## Setup (One Time)

```bash
# 1. Install dependencies
pnpm install --frozen-lockfile
pnpm exec playwright install

# 2. Create .env file
cp .env.example .env
# Edit .env if needed (defaults work for Mac ARM)
```

---

## Running Tests

### Start Services First

```bash
# In melosys-docker-compose directory
cd ../melosys-docker-compose
make dev-eessi

# Wait ~2 minutes for services to start
# Verify services are running:
curl http://localhost:3000/melosys/
```

### Run Tests

```bash
# Back to e2e-tests directory
cd ../melosys-e2e-tests

# Run all tests
pnpm test

# Run in UI mode (best for development)
pnpm run test:ui

# Run specific test
pnpm test tests/example-workflow.spec.ts
```

---

## Recording New Workflows

```bash
# 1. Make sure services are running
cd ../melosys-docker-compose && make dev-eessi

# 2. Start recording
cd ../melosys-e2e-tests
pnpm run codegen

# 3. Perform your workflow in the opened browser
# 4. Copy generated code from Playwright Inspector
# 5. Create new test file and paste code
```

---

## Viewing Results

```bash
# HTML report (after tests run)
pnpm run show-report

# Trace viewer (detailed debugging)
pnpm run show-trace test-results/[path]/trace.zip

# Videos
pnpm run open-videos

# Screenshots
pnpm run open-screenshots
```

---

## Common Commands

```bash
# Development
pnpm run test:ui           # Interactive UI mode
pnpm run test:headed       # See browser while running
pnpm run test:debug        # Step through test
pnpm run codegen           # Record new workflow

# Running
pnpm test                  # Run all tests
pnpm test tests/my-test.spec.ts  # Run specific test

# Results
pnpm run show-report       # View HTML report
pnpm run show-trace        # View trace
pnpm run clean-results     # Clean old results
```

---

## Running Tests on CI

PRs merge through the merge queue (**Merge when ready**), which runs the tests your change affects. To run on CI before that:

```bash
make list-affected    # List spec files your change affects, without running anything
make ci-affected      # Run those tests on CI and wait for the result
make ci               # Run the full suite on CI
```

Details and variables (`BRANCH=`, `ENV=`, `RETRIES=1`, …): `docs/ci-cd/KJOR-E2E-PA-CI.md`

---

## Need Help?

- **Full documentation**: `README.md`
- **Troubleshooting**: `docs/guides/TROUBLESHOOTING.md`
- **Test helpers**: `docs/guides/HELPERS.md`
- **POMs**: see `AGENTS.md` § Page Object Model (POM) Pattern
