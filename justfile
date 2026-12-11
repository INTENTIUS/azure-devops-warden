# azure-devops-warden task runner. Run `just` to list recipes.

set quiet

default:
    @just --list

# Type-check (no emit)
tsc:
    npx tsc --noEmit

# Run the test suite (optionally: just test <pattern>)
test *args:
    npx vitest run {{args}}

# Build the CLI bundle (dist/cli.js) and the type declarations
build:
    npm run build

# Install dependencies (clean, lockfile-faithful)
install:
    npm ci

# The hermetic end-to-end suite: the mock Azure DevOps on localhost and the built CLI
e2e: build
    npx vitest run --config vitest.e2e.config.ts

# The live suite against a real organization (see e2e/README.md). A person starts it:
# it asks for `run` at a terminal and stops with exit 3 otherwise.
e2e-live:
    @scripts/human-gate.sh e2e-live
    npm run build
    npx vitest run --config vitest.live.config.ts

# The local gate: what CI runs
check: tsc test build e2e

# Build the docs site locally (requires `pip install mkdocs-material`)
docs:
    npm run lint:prose
    ./mkdocs-stage.sh && mkdocs build --strict

# Preview the docs site locally
docs-serve:
    ./mkdocs-stage.sh && mkdocs serve

# Print the next release's label, from the conventional commits since the last release
release-next:
    npx chant release next

# Print what a release of HEAD would record, tag and publish (a dry run; nothing is written)
release-plan label="auto":
    npx chant release cut {{label}} --dry-run --build 'npm run build'

# Start a release: the publish workflow cuts the newest green commit and publishes it to npm
release label="auto":
    gh workflow run publish.yml --repo INTENTIUS/azure-devops-warden -f label={{label}}
