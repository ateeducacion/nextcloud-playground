PORT ?= 8085
NC_MAJOR ?= 35
NC_RELEASE ?= latest-35

.PHONY: help up deps build-version prepare bundle bundle-all bundle-30 bundle-31 bundle-32 bundle-33 bundle-34 bundle-35 \
        serve test coverage test-mutation test-e2e lint format clean reset perf-compare

help:
	@printf '%s\n' 'Nextcloud Playground Make targets:' '' \
	  '  make deps        Install npm dependencies' \
	  '  make prepare     Sync browser deps and build the worker bundle' \
	  '  make bundle      Build one Nextcloud bundle (default NC 35)' \
	  '  make bundle-all  Build NC 30, 31, 32, 33, 34 and 35 bundles' \
	  '  make serve       Start the local dev server' \
	  '  make up          Run bundle + serve' \
	  '  make test        Run unit tests' \
	  '  make coverage    Run unit tests with lcov coverage' \
	  '  make test-mutation Run incremental StrykerJS mutation tests (slow)' \
	  '  make test-e2e    Run Playwright browser tests' \
	  '  make lint        Run Biome linter' \
	  '  make format      Auto-fix lint and formatting issues' \
	  '  make clean       Remove generated caches and bundle artifacts' \
	  '  make reset       Alias of clean plus cache reset' \
	  '  make perf-compare  Compare boot performance of two deployments (see docs)' '' \
	  'Common overrides:' \
	  '  PORT=9090 make serve' \
	  '  NC_MAJOR=32 NC_RELEASE=latest-32 make bundle' \
	  '  BASE=... CANDIDATE=... ITERATIONS=5 make perf-compare'

deps:
	npm install

# Build metadata (the deployment Build ID) is generated, never committed.
# CI exports BUILD_VERSION so every invocation in one pipeline run reuses it.
build-version:
	npm run build:version

prepare: deps build-version
	npm run sync-browser-deps
	npm run build-worker
	npm run prepare-runtime

bundle: prepare
	NC_MAJOR=$(NC_MAJOR) NC_RELEASE=$(NC_RELEASE) npm run bundle

bundle-30:
	NC_MAJOR=30 NC_RELEASE=latest-30 npm run bundle

bundle-31:
	NC_MAJOR=31 NC_RELEASE=latest-31 npm run bundle

bundle-32:
	NC_MAJOR=32 NC_RELEASE=latest-32 npm run bundle

bundle-33:
	NC_MAJOR=33 NC_RELEASE=latest-33 npm run bundle

bundle-34:
	NC_MAJOR=34 NC_RELEASE=latest-34 npm run bundle

bundle-35:
	NC_MAJOR=35 NC_RELEASE=latest-35 npm run bundle

bundle-all: prepare bundle-30 bundle-31 bundle-32 bundle-33 bundle-34 bundle-35

# src/generated/build-version.js is generated and git-ignored; several tests
# (and the modules they import) expect it to exist.
test: build-version
	node --test tests/*.test.mjs

coverage: build-version
	npx c8 --all --src . --include='*.js' --include='src/**' --include='lib/**' --include='scripts/**' --include='spike/**' --exclude='src/generated/**' --exclude='**/*.config.*' --exclude='sw.bundle.js' --reporter=lcovonly --reporter=text-summary --report-dir=coverage node --test tests/*.test.mjs

# Mutation testing (StrykerJS): incremental, scoped in stryker.config.json.
# The generated build-version module is required by the tests, so generate it
# before Stryker copies the project into its sandbox. Report in
# reports/mutation/index.html.
test-mutation: build-version
	npx stryker run

test-e2e:
	npm run test:e2e

lint:
	npx @biomejs/biome check

format:
	npx @biomejs/biome check --fix

serve:
	PORT=$(PORT) node ./scripts/dev-server.mjs

up: bundle serve

clean:
	rm -rf .cache
	rm -rf vendor
	rm -rf dist
	rm -rf assets/nextcloud/*
	rm -rf assets/manifests/*
	mkdir -p assets/nextcloud assets/manifests
	touch assets/nextcloud/.gitkeep assets/manifests/.gitkeep

reset: clean
	rm -rf .cache

# Performance comparison helper (boot time of two deployments).
# Primary usage (recommended for full control):
#   node scripts/perf-compare.mjs \
#     --base=https://nextcloud-playground.pages.dev/ \
#     --candidate=https://<your-pr>.nextcloud-playground.pages.dev/ \
#     --iterations=5
#
# Convenience via make (basic case):
#   BASE=... CANDIDATE=... ITERATIONS=5 make perf-compare
perf-compare:
	@if [ -z "$(BASE)" ] || [ -z "$(CANDIDATE)" ]; then \
		echo 'Usage: BASE=<url> CANDIDATE=<url> [ITERATIONS=N] make perf-compare'; \
		echo 'For advanced flags use the node script directly (see docs/development.md).'; \
		exit 1; \
	fi
	node scripts/perf-compare.mjs \
		--base="$(BASE)" \
		--candidate="$(CANDIDATE)" \
		--iterations=$(or $(ITERATIONS),3)

