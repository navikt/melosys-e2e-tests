.PHONY: default
default: | help

.PHONY: help
help: ## Show this help message
	@echo "📖 Melosys E2E Tests - Makefile Commands"
	@echo ""
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-30s\033[0m %s\n", $$1, $$2}'

# ==============================================================================
# Docker Network
# ==============================================================================

.PHONY: network-check
network-check: ## Check/create Docker network
	@docker network inspect melosys.docker-internal >/dev/null 2>&1 || \
	(echo "🌐 Creating melosys.docker-internal network..." && docker network create melosys.docker-internal)

# ==============================================================================
# Service Management
# ==============================================================================

.PHONY: start-all
start-all: network-check ## Start all services (Mac ARM)
	@echo "🚀 Starting all services..."
	MELOSYS_API_TAG=latest docker compose up -d --pull always
	@echo "✅ All services started!"
	@echo ""
	@$(MAKE) urls

.PHONY: start-api-and-web
start-api-and-web: network-check ## Start all services (Mac ARM)
	@echo "🚀 Starting all services..."
	MELOSYS_API_TAG=latest docker compose up -d melosys-api melosys-web --pull always
	@echo "✅ All services started!"
	@echo ""
	@$(MAKE) urls


.PHONY: stop-all
stop-all: ## Stop all services
	@echo "🛑 Stopping all services..."
	@docker compose stop
	@echo "✅ Services stopped"

.PHONY: restart
restart: ## Restart all services
	@echo "🔄 Restarting services..."
	@docker compose restart
	@echo "✅ Services restarted"

.PHONY: down
down: ## Stop and remove all services
	@echo "🗑️  Stopping and removing all services..."
	@docker compose down -v
	@echo "✅ Services removed"

.PHONY: clean-all
clean-all: down ## Stop services and clean up
	@echo "🧹 Cleaning up..."
	@docker compose rm -f -v
	#@docker network rm melosys.docker-internal || true
	@echo "✅ Cleanup complete"

# ==============================================================================
# Service Health & Status
# ==============================================================================

.PHONY: status
status: ## Show service status
	@docker compose ps

.PHONY: logs
logs: ## Show logs from all services
	@docker compose logs -f

.PHONY: logs-api
logs-api: ## Show logs from melosys-api
	@docker compose logs -f melosys-api

.PHONY: logs-web
logs-web: ## Show logs from melosys-web
	@docker compose logs -f melosys-web

.PHONY: logs-unleash
logs-unleash: ## Show logs from Unleash
	@docker compose logs -f unleash

.PHONY: health
health: ## Check health of critical services
	@echo "🏥 Checking service health..."
	@echo ""
	@echo "📊 Oracle Database:"
	@docker inspect --format='{{.State.Health.Status}}' melosys-oracle 2>/dev/null || echo "  ❌ Not running"
	@echo ""
	@echo "📊 Kafka:"
	@docker inspect --format='{{.State.Health.Status}}' kafka 2>/dev/null || echo "  ❌ Not running"
	@echo ""
	@echo "📊 Unleash:"
	@curl -sf http://localhost:4242/health > /dev/null 2>&1 && echo "  ✅ Healthy" || echo "  ❌ Unhealthy"
	@echo ""
	@echo "📊 melosys-api:"
	@curl -sf http://localhost:8080/internal/health > /dev/null 2>&1 && echo "  ✅ Healthy" || echo "  ❌ Unhealthy"
	@echo ""
	@echo "📊 melosys-web:"
	@curl -sf http://localhost:3000/melosys/ > /dev/null 2>&1 && echo "  ✅ Healthy" || echo "  ❌ Unhealthy"

.PHONY: wait-healthy
wait-healthy: ## Wait for all services to be healthy
	@echo "⏳ Waiting for services to be healthy..."
	@max_attempts=60; \
	attempt=0; \
	while [ $$attempt -lt $$max_attempts ]; do \
		attempt=$$((attempt + 1)); \
		echo "   Attempt $$attempt/$$max_attempts"; \
		oracle_health=$$(docker inspect --format='{{.State.Health.Status}}' melosys-oracle 2>/dev/null || echo "unhealthy"); \
		kafka_health=$$(docker inspect --format='{{.State.Health.Status}}' kafka 2>/dev/null || echo "unhealthy"); \
		unleash_health=$$(curl -sf http://localhost:4242/health > /dev/null 2>&1 && echo "healthy" || echo "unhealthy"); \
		api_health=$$(curl -sf http://localhost:8080/internal/health > /dev/null 2>&1 && echo "healthy" || echo "unhealthy"); \
		web_health=$$(curl -sf http://localhost:3000/melosys/ > /dev/null 2>&1 && echo "healthy" || echo "unhealthy"); \
		if [ "$$oracle_health" = "healthy" ] && [ "$$kafka_health" = "healthy" ] && [ "$$unleash_health" = "healthy" ] && [ "$$api_health" = "healthy" ] && [ "$$web_health" = "healthy" ]; then \
			echo "✅ All services healthy!"; \
			break; \
		fi; \
		if [ $$attempt -eq $$max_attempts ]; then \
			echo "❌ Services failed to become healthy"; \
			exit 1; \
		fi; \
		sleep 10; \
	done

# ==============================================================================
# Testing
# ==============================================================================

.PHONY: test
test: ## Run all E2E tests
	@pnpm test

.PHONY: test-ui
test-ui: ## Run tests in UI mode
	@pnpm run test:ui

.PHONY: test-headed
test-headed: ## Run tests with visible browser
	@pnpm run test:headed

.PHONY: test-debug
test-debug: ## Run tests in debug mode
	@pnpm run test:debug

# ==============================================================================
# CI (GitHub Actions)
# ==============================================================================

# Variablene tilsvarer flaggene i scripts/ci-e2e.sh (se docs/ci-cd/KJOR-E2E-PA-CI.md):
# BRANCH=<navn>, ENV=<tagger>, SHARDS=<1–8>, PREVIEW=1, RETRIES=1, VIS_FILTER=1, VIDEO=1, SLOWMO=<ms>, NO_WAIT=1.
# De leses bare fra kommandolinjen, så en BRANCH eller ENV eksportert i skallet ikke styrer CI stille.
fra_kommandolinje = $(if $(filter command line,$(origin $(1))),$($(1)))
BRANCH_ARG = $(call fra_kommandolinje,BRANCH)
ENV_ARG = $(call fra_kommandolinje,ENV)
SHARDS_ARG = $(call fra_kommandolinje,SHARDS)
SLOWMO_ARG = $(call fra_kommandolinje,SLOWMO)
CI_FLAGG = $(if $(BRANCH_ARG),--branch "$(BRANCH_ARG)") \
	$(if $(ENV_ARG),--env "$(ENV_ARG)") \
	$(if $(SHARDS_ARG),--shards "$(SHARDS_ARG)") \
	$(if $(call fra_kommandolinje,PREVIEW),--preview) \
	$(if $(call fra_kommandolinje,RETRIES),--retries) \
	$(if $(call fra_kommandolinje,VIS_FILTER),--vis-filter) \
	$(if $(call fra_kommandolinje,VIDEO),--video) \
	$(if $(SLOWMO_ARG),--slowmo "$(SLOWMO_ARG)") \
	$(if $(call fra_kommandolinje,NO_WAIT),--no-wait)

.PHONY: list-affected
list-affected: ## List spec files affected by your change (import graph, not guesswork), or BRANCH=<name>
	@$(if $(BRANCH_ARG),git fetch --quiet origin "+refs/heads/main:refs/remotes/origin/main" "+refs/heads/$(BRANCH_ARG):refs/remotes/origin/$(BRANCH_ARG)" &&) node scripts/affected-tests.mjs --files $(if $(BRANCH_ARG),--kun-committet --head "origin/$(BRANCH_ARG)")

.PHONY: ci
ci: ## Run the full E2E suite on CI against latest images
	@./scripts/ci-e2e.sh $(CI_FLAGG)

.PHONY: ci-affected
ci-affected: ## Run only the tests your change affects, on CI, e.g. make ci-affected BRANCH=my-branch
	@./scripts/ci-e2e.sh --affected $(CI_FLAGG)

.PHONY: ci-grep
ci-grep: ## Run tests matching GREP=<pattern> on CI, e.g. make ci-grep GREP=8163
	@./scripts/ci-e2e.sh --grep "$(GREP)" $(CI_FLAGG)

# Sjekkes når Makefile leses, så `make ci ci-images` uten ENV ikke starter ci først.
ifneq ($(filter ci-images,$(MAKECMDGOALS)),)
ifeq ($(ENV_ARG),)
$(error ci-images krever ENV=<tagger> på kommandolinjen, for eksempel make ci-images ENV=melosys-api:min-tag)
endif
endif

.PHONY: ci-images
ci-images: ## Run the full suite on CI against your own images, e.g. make ci-images ENV=melosys-api:my-tag
	@./scripts/ci-e2e.sh $(CI_FLAGG)

# PR=<n>, RUN=<id>, LOKAL=1, MAKS=<n>, SLOWMO=<ms>, TORRT=1 — se docs/ci-cd/KJOR-E2E-PA-CI.md.
PR_ARG = $(call fra_kommandolinje,PR)
RUN_ARG = $(call fra_kommandolinje,RUN)
MAKS_ARG = $(call fra_kommandolinje,MAKS)

.PHONY: pr-opptak
pr-opptak: ## Record the tests a PR affects and put the videos in its description, e.g. make pr-opptak PR=397
	$(if $(PR_ARG),,$(error pr-opptak krever PR=<nummer> på kommandolinjen, for eksempel make pr-opptak PR=397))
	@node scripts/pr-opptak.mjs "$(PR_ARG)" \
		$(if $(RUN_ARG),--run "$(RUN_ARG)") \
		$(if $(MAKS_ARG),--maks "$(MAKS_ARG)") \
		$(if $(SLOWMO_ARG),--slowmo "$(SLOWMO_ARG)") \
		$(if $(call fra_kommandolinje,LOKAL),--lokal) \
		$(if $(call fra_kommandolinje,TORRT),--torrt)

# ==============================================================================
# Development
# ==============================================================================

.PHONY: codegen
codegen: ## Record new workflow with Playwright codegen
	@pnpm run codegen

.PHONY: show-report
show-report: ## View HTML test report
	@pnpm run show-report

.PHONY: clean-results
clean-results: ## Clean test results
	@pnpm run clean-results

# ==============================================================================
# Information
# ==============================================================================

.PHONY: urls
urls: ## Show all service URLs
	@echo "🌐 Service URLs:"
	@echo ""
	@echo "  Frontend:"
	@echo "    melosys-web:          http://localhost:3000/melosys/"
	@echo ""
	@echo "  Backend:"
	@echo "    melosys-api:          http://localhost:8080"
	@echo "    melosys-api health:   http://localhost:8080/internal/health"
	@echo ""
	@echo "  Services:"
	@echo "    Unleash UI:           http://localhost:4242 (admin/unleash4all)"
	@echo "    Kafka UI:             http://localhost:8087"
	@echo "    faktureringskomp:     http://localhost:8084"
	@echo "    trygdeavgift:         http://localhost:8095"
	@echo "    dokgen:               http://localhost:8888"
	@echo "    melosys-mock:         http://localhost:8083"
	@echo ""
	@echo "  Infrastructure:"
	@echo "    Oracle:               localhost:1521"
	@echo "    PostgreSQL:           localhost:5432"
	@echo "    Kafka:                localhost:9092, localhost:29092"

.PHONY: quick-start
quick-start: ## Quick start guide
	@echo "🚀 Melosys E2E Tests - Quick Start"
	@echo ""
	@echo "1. Start services (Mac ARM):"
	@echo "   make start"
	@echo ""
	@echo "2. Run tests:"
	@echo "   make test"
	@echo ""
	@echo "3. View Unleash UI:"
	@echo "   make unleash-ui"
	@echo ""
	@echo "4. Stop services:"
	@echo "   make stop"
	@echo ""
	@echo "For Intel/Linux: use 'make start-intel' instead"
	@echo ""
	@echo "For more commands: make help"
