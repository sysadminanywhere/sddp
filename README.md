# SDDP — Spec-Driven Development Platform

![Static Badge](https://img.shields.io/badge/version-1.0-blue)
![License](https://img.shields.io/badge/license-MIT-green)
![Java](https://img.shields.io/badge/java-21-orange)
![Spring Boot](https://img.shields.io/badge/spring%20boot-4-brightgreen)
![Sysadmin Anywhere](https://img.shields.io/docker/pulls/sysadminanywhere/sddp)

> **Design integration topologies and generate Java REST clients from their contracts.**

SDDP is an MIT-licensed platform for **spec-driven integration development**. Define services, JSON Schema contracts, and environment-specific connections. Build a validated intermediate representation (IR) and generate clients for supported connections.

---

## Why SDDP?

| Problem | SDDP Solution |
|---------|---------------|
| **Drift between docs and code** | Single source of truth: JSON Schema + mapping rules → generated clients |
| **Environment-specific config hell** | Per-environment connections with protected promotion (DEV → STAGE → PROD) |
| **Manual client boilerplate** | One-click Java REST client with timeouts, retries, circuit breaker |
| **Invisible integration topology** | Graphical editor with real-time schema validation |
| **Fragile version upgrades** | Backward-compatible API versions; existing connections stay on old versions |

---

## Core Features

### 🎯 **Spec-First Design**
- Services with typed APIs (REQUEST_RESPONSE / PUB_SUB)
- JSON Schema for request/response with field tree editor
- Field-level mapping between source and target APIs (DIRECT_COPY, HARDCODED_VALUE, CONCATENATE)
- Preview and import selected operations from an OpenAPI 3.0 or 3.1 JSON file into an existing service

### 🌍 **Multi-Environment Topology**
- Isolated connection sets per environment (DEV, STAGE, PROD, custom)
- Protected environments (PROD by default) require explicit confirmation
- Visual comparison & promotion: `MERGE` (add missing) / `REPLACE` (full sync)

### 📊 **Graphical Connection Editor**
- Drag-and-drop between services — direction inferred from gesture
- Real-time schema validation: green ✓ / yellow ⚠ / red ✗
- Clickable issue panel with links to fix mappings
- Dagre auto-layout (LR, RL, TB, BT) + MiniMap + persisted node positions

### 🏗 **Intermediate Representation (IR)**
- `POST /api/v1/projects/{projectId}/ir?environment=DEV` builds a validated manifest for the selected environment
- Services, outbound connections, methods, mapping rules — ready for codegen or external tools

### 📦 **Topology Snapshots (v1)**
- Export/import services, API schemas, connections, environment settings, and graph positions
- Versioned JSON for backing up, sharing, and seeding project topology. Import creates a new project.

### ⚡ **Code Generation**
- **Built-in**: Java 21, Spring `RestClient` and Resilience4j for REST `REQUEST_RESPONSE` connections. Imported operations carry the HTTP method and scalar path and query parameters. Existing manual connections default to HTTP `POST`.
- **Extensible**: Docker and Kubernetes executors run registered plugins. gRPC, Kafka, and RabbitMQ are available in the topology model and require a plugin for code generation.
- Generated code includes: timeouts, base URLs, embedded mapping logic, circuit breaker config

### 🔒 **Safety & Governance**
- Delete guards: HTTP 409 if service/API/environment is referenced
- The database stores topology metadata and audit events, including the authenticated actor identifier. Keep secrets and personal data out of schemas and mappings.
- Connection writes in protected environments, promotion into them, and renaming or deleting them require `X-SDDP-Confirm-Protected: true`

---

## Quick Start (local development)

```bash
# 1. Start database
docker compose up -d postgres

# 2. Run application
mvn spring-boot:run
# → http://localhost:8080
```

The default profile is `docker`. Use the `k8s` profile for the Kubernetes executor.

Authentication is disabled by default. For remote browser access, serve the application through an HTTPS gateway and configure browser OIDC or gateway authentication. API clients can use bearer tokens when `SDDP_OIDC_ENABLED=true` and `SDDP_OIDC_ISSUER_URI` are configured. See the callback and access rules in the [Technical Reference](TECHNICAL.md#security-model).

Use **Help** in the top navigation for the guide to projects, the catalog, graph, RFC review, builds and delivery. The guide and page hints follow the interface language. The first-visit tour can be skipped or restarted from Help.

---

## Experimental specification editor

Open a project and select **Specifications**. Choose Feature RFC, ADR, Integration Specification or Change Request. Markdown blocks autosave to PostgreSQL. Select a previous revision to compare changed blocks with the latest revision. Export local edits before reloading after a conflict.

Use **Rich view** for visual editing. Switching views preserves the original Markdown until edited. HTML stays in plain text and Mermaid stays in fenced code blocks. Under **Architecture history**, capture a baseline for the saved revision and compare it with the current project. This comparison does not apply changes.

On an isolated test instance, set `SDDP_ARCHITECTURE_TRIAL_PROJECT` to the UUID of one disposable project. Its `POST /api/v1/projects/{projectId}/change-sets/{id}/trial-apply` endpoint accepts DEV drafts and checks the applied IR against the preview in the same transaction. An empty setting disables the endpoint.

The REST generator accepts OpenAPI's string `Idempotency-Key` header and reuses the caller-provided value across retries. Set `SDDP_ARCHITECTURE_IDEMPOTENCY_PROJECT` to a project UUID to flag imported POST and PATCH operations that do not require this header. The check covers the contract, while replay behavior depends on the target service. The mapping preview accepts sample JSON and supports `RUBLES_TO_KOPECKS` with half-up rounding and a signed 64-bit result.

In the RFC Architecture tab, **Run global checks** shows Architecture Health for the selected environment and revision. Contract diagnostics can link to referenced RFC blocks and graph services.

RFC AI uses an OpenAI-compatible Chat Completions endpoint. Set `SDDP_AI_MODE` to `LOCAL` for a loopback endpoint or `REMOTE` for HTTPS, then set `SDDP_AI_ENDPOINT` to the full completion URL and `SDDP_AI_MODEL` to the model name. An endpoint can require `SDDP_AI_TOKEN`. The default mode is `DISABLED`. The editor shows the destination before sending the selected saved block. Accepting a proposal is an explicit edit.

Remote mode redacts email addresses and known credential patterns. Review the saved block for other sensitive material before sending. The run history records the RFC revision, block ID, skill version, provider and status. Prompt and response text are excluded from the history.

The RFC editor streams AI output into a preview over SSE. Cancel closes the browser request. Accept becomes available once the provider finishes and SDDP verifies the revision.

To try AI-assisted architecture in an existing project, open a saved RFC, select DEV, and capture and compare an architecture baseline. In **Design a DEV integration with AI**, describe two services and their interaction. Edit the service names, API contract, connection settings and assumptions in the preview, then add the design to the Change Set. SDDP validates the projected IR. Apply the design after the normal RFC approvals.

The same preview can also reuse existing objects by UUID. Review the additions, reused objects, changes and conflicts before staging the design. To propose a compatible API version, keep the UUID and name of the base API, then enter the new version and schemas. A matched DEV REST connection can keep its UUID and move to a new or existing version of the same target API. The preview shows the version and connection changes. Applying an approved RFC to a protected environment requires explicit confirmation. Remote matching requires consent to send the prompt and a bounded list of object identifiers and labels.

Use the checkboxes in the RFC preview to accept or reject each service, the target API and the DEV connection. Keep the target service selected to add its API. Keep both services and the API selected to add or update the connection. For example, you can stage a new target service and API while leaving the source and connection out of the Change Set.

Open **Select project sources** before generating a preview to include up to three sources in each list. The lists include saved RFC revisions, API contracts, project glossary entries and standards, and services and connections. API contracts and architecture objects come from the compared baseline. Connections are limited to the selected environment, and their source excerpts contain only topology metadata. Source excerpts are limited to 4,000 characters each and 24,000 in total. With OIDC enabled, source selection requires project read access in addition to design access. Remote generation requires consent to send the selected excerpts.

The preview shows sources and AI assumptions alongside each proposed element. A citation can refer to the request, the compared architecture, or a selected project source with its version. If the AI asks for missing details, answer the questions and select **Continue with clarification** to generate a new preview before staging or confirming it.

Select an environment before generating an RFC design. Each proposal targets one environment. A new project preview lets you choose DEV, STAGE or PROD. The connection preview lets you edit mapping rules as JSON. Leaving the mapping field blank preserves any existing rules. The server checks mappings against the target request schema and requires explicit confirmation when applying an approved RFC in a protected environment.

To start a new project with AI, open **Projects → Design a project with AI**. Describe the project and its integration, then review and edit the name, purpose, two services, REST contract, connection and target environment. Select the confirmation checkbox and click **Create project and draft RFC**. SDDP creates the project and opens a draft RFC with the proposal in its Change Set. Applying that Change Set after RFC approval adds the connection to the selected environment. With OIDC enabled, project creation requires the platform administrator role.

For local DEV with llama.cpp, place `qwen2.5-0.5b-instruct-q4_k_m.gguf` in the folder named by `SDDP_DEV_MODELS_DIR` and run `docker compose -f docker-compose.dev.yml -f docker-compose.dev-llama.yml up -d`. The app and model server share a network namespace and the model endpoint listens on loopback.

For local DEV with Ollama, run `docker compose -f docker-compose.dev.yml -f docker-compose.dev-ai.yml up -d`. With model registry access, preload the default model using `docker compose -f docker-compose.dev.yml -f docker-compose.dev-ai.yml exec ollama ollama pull qwen2.5:0.5b`. The Ollama model volume persists across restarts.

On a disposable DEV stack, set `SDDP_TEST_ORIGIN=http://127.0.0.1:8080` and run `node scripts/test-rfc-local-ai.mjs` to check streaming, run history, and preservation of the saved RFC. Set `SDDP_TEST_AI_MODEL` if you configured a different model. Pass `unavailable` to check the error path when the model cannot answer.

Project knowledge search offers an optional **Semantic** mode. To enable it, set `SDDP_KNOWLEDGE_EMBEDDING_ENDPOINT` to a loopback OpenAI-compatible embeddings endpoint such as `http://127.0.0.1:11435/v1/embeddings` and set `SDDP_KNOWLEDGE_EMBEDDING_MODEL` to the served model alias. In Docker, the model server must share the application's network namespace. The embedding server can run separately from the RFC drafting model.

On the Specifications page, use **Refresh semantic index**, then choose **Semantic** and search. The index covers current saved RFC and ADR blocks, glossary entries, standards, services, APIs, and connections in the selected project. After changing project content, refresh the index again. Reusing an unchanged fragment reuses its stored embedding. Give each model version a distinct alias so changing models triggers reindexing. A project designer or administrator can refresh the index, and project readers can search it. The API exposes `GET` and `POST /api/v1/projects/{projectId}/knowledge/semantic` for status and incremental refresh. Repeat POST until `pending` reaches zero. Use `GET /api/v1/projects/{projectId}/knowledge/search?mode=SEMANTIC&q=...` to search. Vectors are stored in native PostgreSQL arrays and ranked by exact cosine similarity.

PostgreSQL ranks the current fragments, selects the best excerpt per object and returns up to 40 matches. `SDDP_KNOWLEDGE_RANKING=ARRAY` (default) uses native PostgreSQL arrays. For faster exact scoring, install pgvector, enable `CREATE EXTENSION vector` in the application database, ensure its schema is on the application search path and set `SDDP_KNOWLEDGE_RANKING=PGVECTOR` before restarting. With embeddings enabled, this mode checks the extension at startup. Both modes use the same normalized `real[]` cache. Switching rankers requires no reindexing. Neither mode creates an approximate index. The development and production Compose files pass through both settings. Their stock PostgreSQL image supports ARRAY. PGVECTOR requires a PostgreSQL installation that includes the extension binaries. See the [REST comparison](docs/E7_KNOWLEDGE_SEARCH.md#e132-сравнение-ранжирования-в-postgresql).

Refresh runs on the server and survives closing the page. **Stop indexing** preserves completed batches. Use **Refresh semantic index** to resume. **Rebuild index** clears this project's vectors before reindexing. Set `SDDP_KNOWLEDGE_EMBEDDING_REVISION` to a new value when replacing weights under the same model name, including replacements with unchanged dimensions. Use the same revision on all instances.

`POST /api/v1/projects/{projectId}/knowledge/semantic?action=START|CANCEL|REBUILD` controls the background job. GET on the same path returns `jobState` (IDLE, RUNNING or FAILED), `pending` and `total`. Interrupted jobs become eligible for recovery after a 90-second lease. POST without an action still refreshes one batch. Semantic search returns HTTP 409 for an incomplete index and HTTP 422 for incompatible dimensions.

For repository lookup, set `SDDP_MCP_ENDPOINT` to an HTTPS Streamable HTTP endpoint that supports JSON responses and the `read_file` tool. Set `SDDP_MCP_PROJECT` to the project UUID, `SDDP_MCP_REPOSITORY` to the repository name, and `SDDP_MCP_PATH_PREFIX` to a directory such as `docs/`. Use `SDDP_MCP_TOKEN` if required. The RFC editor requires the full commit SHA and displays the file and its source. Enable `SDDP_MCP_SERVER_ENABLED=true` with OIDC for the read-only `/api/v1/projects/{projectId}/mcp` endpoint. Its `get_approved_rfc` tool returns only approved RFC revisions.

Submit an RFC review through `POST /api/v1/projects/{projectId}/rfc-reviews`. Use the project permissions `approve-analyst` and `approve-tech-lead` for two distinct OIDC identities with project read access. Reviews are tied to the candidate hash. A graph change requires a fresh review.

With OIDC enabled, open an RFC and select **Reviews** to submit the baseline selected in **Architecture**. After both approvals, a user with design permission can apply the candidate. Application rechecks the candidate and compares the resulting IR in one transaction. Protected environments require explicit confirmation. **Preview delivery files** shows the approved Markdown and the application record.

To publish the applied review, configure `SDDP_DELIVERY_PROJECT` with its project UUID, `SDDP_DELIVERY_GITLAB_URL` and `SDDP_DELIVERY_YOUTRACK_URL` with HTTPS instance URLs, and `SDDP_DELIVERY_GITLAB_REPOSITORY` with the GitLab project path or ID. Set `SDDP_DELIVERY_GITLAB_BRANCH` if the destination branch differs from `main`. Set `SDDP_DELIVERY_YOUTRACK_PROJECT` to the YouTrack project ID. Supply credentials through `SDDP_DELIVERY_GITLAB_TOKEN` and `SDDP_DELIVERY_YOUTRACK_TOKEN`.

For GitHub and Jira, set `SDDP_DELIVERY_GIT_PROVIDER=GITHUB` and `SDDP_DELIVERY_ISSUE_PROVIDER=JIRA`. Set `SDDP_DELIVERY_REPO_URL` to the GitHub API URL, `SDDP_DELIVERY_REPOSITORY` to `owner/repository`, and `SDDP_DELIVERY_BRANCH` to the target branch. Set `SDDP_DELIVERY_TRACKER_URL` to the Jira HTTPS URL and `SDDP_DELIVERY_TRACKER_PROJECT` to the Jira project key. Supply credentials through `SDDP_DELIVERY_REPO_TOKEN` and `SDDP_DELIVERY_TRACKER_TOKEN`. Set `SDDP_DELIVERY_JIRA_USER` to the Jira account email when using Basic authentication with an API token.

After confirming the delivery plan, a user with the project's `build` permission or an SDDP administrator can use **Download pinned Java build**. The build returns HTTP 409 if the current architecture differs from the applied revision or the pinned generator is unavailable.

With the project `publish` permission, prepare and confirm the delivery plan under **Reviews**. Enter each tracker task on a separate line using `REQ-001 | Task title` to preserve its requirement reference. Run each confirmed action from the plan. **Reconcile** searches for an existing result when the write outcome is uncertain. Inspect the destination if the action stays in `UNKNOWN`.

Use fenced `openapi` blocks with a `paths` mapping in the approved RFC to add or replace operations in an existing root `openapi.yaml`. For a replacement, set the operation's `x-sddp-previous` field to the entire expected current operation. Preparation compares it against the pinned GitLab file and rejects conflicts. The merged file preserves unrelated operations and shared definitions. YAML formatting may change. After confirmation, **Download development package** exports the pinned artifacts and a SHA-256 manifest.

The delivery acceptance fixture runs with a disposable project, the OIDC fixture on port 18745 and SDDP on port 18760. Run `node scripts/fixture-rfc-delivery.mjs <cert.pem> <key.pem>` on port 18759 with a localhost certificate trusted by the SDDP JVM. Configure both delivery URLs to `https://localhost:18759`, both tokens to `delivery-fixture`, the target branch to `main` and the YouTrack project ID to `fixture-pay`. Set `SDDP_TEST_DELIVERY_PROJECT` to the disposable project UUID and `SDDP_TEST_DELIVERY_CHECKPOINT` to a temporary file. Run `node scripts/test-rfc-delivery.mjs prepare`, restart SDDP with the same database, then run `node scripts/test-rfc-delivery.mjs resume`. Keep the HTTPS fixture running across the restart.

For the GitHub/Jira contract test, configure both URLs as `https://127.0.0.1:18781`, both tokens as `delivery-fixture`, the repository as `fixture/billing`, the branch as `main` and the Jira project as `SDDP`. Leave `SDDP_DELIVERY_JIRA_USER` empty for the fixture's bearer authentication. Set `SDDP_TEST_ORIGIN`, `SDDP_TEST_DELIVERY_PROJECT` and `SDDP_TEST_TLS_PFX`, then run `node scripts/test-github-jira-delivery.mjs`. The script starts its own HTTPS fixture using the PKCS#12 certificate with password `changeit`. The SDDP JVM must trust that certificate.

Run `node scripts/test-github-jira-delivery.mjs jira-fixture` with that configuration to exercise Jira reconciliation alone. With a disposable Jira Cloud project and the live Jira settings, run the script with `jira` instead. It confirms an RFC delivery plan with a single Jira task, repeats the action, reads the issue back, and checks that its delivery label matches exactly one Jira issue. The Jira-only plan makes no GitHub request and does not create a PR. SDDP still requires nonempty Git provider settings to enable the delivery panel.

For external acceptance, configure a disposable SDDP project and an initialized GitHub test repository. Pass the same destination settings and tokens to SDDP and the test script through the environment. The `github` argument creates one test PR and checks its base branch, head SHA and idempotent retry. For this run the tracker can use the loopback fixture settings because the confirmed plan has an empty task list. The `live` argument also creates and reads back one Jira task in the configured test project. The script prints the plan ID and links to the created resources.

The **Git specifications** check validates OpenAPI 3.0/3.1 and AsyncAPI 3.0.0 Kafka documents against the SDDP import rules. Use names such as `openapi.yaml`, `billing.openapi.json` or `billing-events.asyncapi.yml` anywhere in the repository. The workflow scans the checkout on pull requests and pushes to `main` and `develop`, daily at 03:23 UTC on the default branch, and on manual runs. Run the same check locally with `mvn -B -Dtest=GitSpecificationsCheck test`. The check needs no SDDP server or database. Changes proposed for the architecture go through RFC review.

For browser acceptance, start a fresh HTTPS fixture and SDDP with browser OIDC on port 18746 as described below. Set `SDDP_TEST_ORIGIN=http://127.0.0.1:18746` and `SDDP_TEST_DELIVERY_ZIP` to the export path. Run `node scripts/test-rfc-delivery.mjs browser-seed` followed by `node scripts/playwright-rfc-delivery.cjs` with Playwright installed.

Set `SDDP_TEST_DROP_COMMIT=true` on the HTTPS fixture to exercise a lost commit response. The next run can finish the merge request after finding the branch and confirming that its original attempt had reached only the commit. If the merge request itself may already have been submitted, the next run searches for it.

For disposable GitLab and YouTrack instances, point the app at their HTTPS URLs and trust their CA in the app JVM. Seed the target GitLab branch with an OpenAPI 3 `openapi.yaml` that has no `POST /pay` operation. Run `node scripts/test-rfc-delivery.mjs live` to create the MR and four tracker issues, or use `gitlab-only` to exercise just the GitLab write.

CI can submit a built contract with `node scripts/report-rfc-ci.mjs build/openapi.yaml`. Set `SDDP_CI_DELIVERY_URL` to the HTTPS URL ending in `/delivery/plans/{plan}/ci`, `SDDP_CI_CANDIDATE` to the candidate hash from the plan, and `SDDP_CI_TESTS_PASSED` from the test result. Supply an OIDC bearer token with the project `verify-ci` permission in `SDDP_CI_TOKEN`. The report uses the GitLab job ID and commit SHA (or the corresponding GitHub Actions values). The delivery view shows the test result, contract status and differing JSON Pointers. Only evidence for the recorded GitLab source commit and approved candidate is accepted.

Pass an optional second file containing a JSON array of test records with `name`, `requirement`, `passed` and `url`. Use a requirement from the confirmed delivery and an HTTPS test or artifact link on the delivery GitLab. The requirement trace shows each reported test with its CI run and result.

Post release and deployment evidence to `/delivery/plans/{plan}/releases` with the same project `verify-ci` permission. Send `runId`, `sha`, `candidate`, `version`, `releaseUrl`, `deploymentId`, `environment`, `status` and `deploymentUrl`. The run must have passing tests and a matching contract for the published SHA. The environment must exist in the project. Use `SUCCEEDED`, `FAILED` or `ROLLED_BACK` and a separate receipt ID for each distinct outcome. The requirement trace links only requirements with passing evidence for that run.

Development packages include separate acceptance criteria, Mermaid diagrams, mapping rules and examples when present. Fence examples as `example-json` or `example-yaml`. Export blocks recognized credential literals, including common tokens and private keys.

Export RFC history using `GET /api/v1/projects/{projectId}/specifications/{specification}/archive`. Submit the JSON to `POST /api/v1/projects/{destinationId}/specifications/archive` to import the revisions into a new local RFC. Add an optional `architectureIds` object mapping source UUIDs to corresponding destination UUIDs. The response includes the new specification ID, per-revision architecture baselines and historical review provenance. References omitted from the mapping are kept as source notes.

For a restore rehearsal, use `pg_dump -Fc` and `pg_restore --exit-on-error` against a separate PostgreSQL database. Start the restored instance with the delivery URLs and tokens unset. Review records, receipts and the delivery queue remain available for inspection.

With OIDC enabled, a JWT can carry a `project_permissions` claim mapping project UUIDs to lists of permissions. Use `read` for project data and exports, `edit` for RFC edits and requirement links, and `design` for topology writes and change sets. When this claim is present, it controls project access. Tokens without it continue to use the existing `projects` claim.

Grant `build` for built-in Java generation, Maven ZIP downloads and pinned RFC builds in that project. Include `read` to open the project and its delivery plan in the browser. SDDP administrators retain build access across projects and can execute registered generator plugins.

For browser sign-in, additionally set `SDDP_OIDC_BROWSER_ENABLED=true`, `SDDP_OIDC_CLIENT_ID` and `SDDP_OIDC_CLIENT_SECRET`. Register the public HTTPS callback URL ending in `/login/oauth2/code/sddp` at the issuer. Include project grants and roles in the ID token for browser users. Session writes require a CSRF token. Browser sign-out clears the local session. Serve production deployments over HTTPS and set `SERVER_SERVLET_SESSION_COOKIE_SECURE=true`.

Administrators can revoke browser sessions for the configured issuer with `POST /api/v1/browser-sessions/revoke` and a JSON `subject` matching the ID token's `sub`. Open RFC editors detect revocation on their next request and keep unsaved text available for export. The editor checks for saved revisions every 1.5 seconds and shows a merge option after concurrent edits to independent blocks.

Select **Join live draft** in an editable RFC to collaborate on a single application instance. This mode uses Yjs and WebSocket for Markdown blocks and journals updates in PostgreSQL. **Save live revision** checkpoints the journal into RFC history and closes the old room. Reload to reconnect to a draft or to join the room for the new revision.

The local browser acceptance fixture uses `node scripts/oidc-test-provider.mjs` on port 18745 and SDDP on port 18746 with issuer `http://127.0.0.1:18745`, client ID `sddp-test`, and client secret `fixture`. Enable OIDC, browser sign-in and specifications on a disposable database, then run `node scripts/playwright-oidc-collaboration.cjs` with Playwright installed.

For a connection whose target operation has multiple versions, compare an unchanged baseline and select **Propose version**. This saves a draft rebind against that baseline. The live connection and snapshot remain unchanged. Use **Discard proposal** to remove a draft. Applying and rebasing proposals are pending.

Documents belong to the project and are deleted with it. Snapshot v1 transfers topology. Use a database backup to preserve RFC revision history.

To test against a disposable local instance, set `SDDP_TEST_ORIGIN` to its origin, then run `node scripts/test-specifications.mjs` and `node scripts/playwright-specifications.cjs` (requires Playwright and Chromium).

## Install

Both options run the same image: Java 21 runtime, non-root user, Flyway migrations applied on startup, HTTP on port 8080. They need a PostgreSQL 16 database with a user that may create tables in the target schema.

### Docker (single host)

Requires Docker Engine with the Compose plugin.

```bash
# Build the image from this checkout and start PostgreSQL + the application
export POSTGRES_PASSWORD="$(openssl rand -base64 24)"
docker compose -f docker-compose.prod.yml up -d --build

# Verify
curl -fsS http://127.0.0.1:8080/actuator/health
docker compose -f docker-compose.prod.yml logs -f app
```

`docker-compose.prod.yml` publishes the application only on `127.0.0.1:8080` and keeps PostgreSQL on an internal network with data in the `sddp-postgres` volume. `POSTGRES_PASSWORD` is required — do not reuse a password from an example.

Pushes and pull requests targeting `develop` or `main` run CI, including RFC API checks against PostgreSQL. The `develop` branch never publishes Docker images.

To install from Docker Hub, select an image tag that has already been published. GitHub Actions pushes images when `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` are configured. Builds from `main` publish `<version>-<sha>`. Git release tags publish the version, minor series, and `latest`. For reproducible deployments, pin the image by digest or use a commit-specific tag.

```bash
export POSTGRES_PASSWORD='<strong password>'
export IMAGE_NAME=docker.io/<owner>/sddp
export IMAGE_TAG=1.0.1   # replace with a published tag

docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d --no-build
```

Upgrades rebuild (`--build`) or pull (`--no-build`) the image and let Flyway migrate on startup; `docker compose down` keeps the database volume, `docker compose down -v` deletes it. Use `SDDP_MAX_REQUEST_BYTES` to change the API body limit, and put [Caddy or another authenticated gateway](TECHNICAL.md#https-gateway-optional) in front of the app before exposing it. Back up the database with the commands in [Technical Reference](TECHNICAL.md#database-backup-and-recovery) before upgrading.

### Kubernetes

[`deploy/kubernetes.yaml`](deploy/kubernetes.yaml) contains a Deployment, Service, ServiceAccount and the namespace-scoped Role the k8s plugin executor needs to create its Jobs.

1. Build and push the image to a registry the cluster can pull from:

   ```bash
   docker build -t registry.example.com/sddp:1.0.1 .
   docker push registry.example.com/sddp:1.0.1
   ```

2. Create the namespace and the database password secret:

   ```bash
   kubectl create namespace sddp
   kubectl -n sddp create secret generic sddp-db --from-literal=password='<strong password>'
   ```

3. Point the manifest at your image and database — `image`, `SddP_DB_URL` and `SddP_DB_USERNAME` in `deploy/kubernetes.yaml`. PostgreSQL is expected to be external (managed service or an operator); the app only needs a reachable JDBC URL and a user allowed to create tables.

4. Apply and wait for the rollout:

   ```bash
   kubectl -n sddp apply -f deploy/kubernetes.yaml
   kubectl -n sddp rollout status deployment/sddp
   ```

5. Reach the API locally, then expose it through an authenticated ingress or gateway:

   ```bash
   kubectl -n sddp port-forward svc/sddp 8080:80
   curl -fsS http://127.0.0.1:8080/actuator/health
   ```

The pod runs as UID 1000 with a read-only root filesystem, no Linux capabilities and `/tmp` on an `emptyDir`. `SDDP_K8S_NAMESPACE` is taken from the pod's namespace, so plugin Jobs and ConfigMaps are created next to the application. The container mounts a service account token because the executor calls the Kubernetes API; plugin Job pods explicitly do not.

Plugin images are started with `imagePullPolicy: IfNotPresent` and no `imagePullSecrets` of their own, so either pre-pull them on the nodes or attach a pull secret to the namespace's `default` service account. The executor polls Job status every `SDDP_K8S_POLL_SECONDS` (default `2`, minimum `0.5`); raise it if many builds run concurrently and the API server rate-limits the application. The application keeps no local state, so additional replicas can be added behind the Service; only the database needs to be shared.

Each plugin Job has limits of 1 CPU, 512 MiB memory and 32 MiB ephemeral storage, with a 16 MiB output volume and a five-minute execution deadline. The cluster administrator must configure pod PID limits at the node level. Large plugin logs can prevent the output archive from being recovered because log reads are capped at 7 MB.

---

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   Project   │────▶│ Environment │────▶│ Connections │
│  (workspace)│     │  (DEV/STAGE)│     │  (edges)    │
└─────────────┘     └─────────────┘     └─────────────┘
       │                   │                   │
       ▼                   ▼                   ▼
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Services   │     │    APIs     │     │   Mapping   │
│ (nodes)     │     │ (schemas)   │     │  (rules)    │
└─────────────┘     └─────────────┘     └─────────────┘
       │                   │                   │
       └───────────────────┼───────────────────┘
                           ▼
              ┌─────────────────────────┐
              │     IR / Snapshot       │
              │   (portable manifest)   │
              └───────────┬─────────────┘
                          ▼
              ┌─────────────────────────┐
              │      Codegen            │
              │  (Java / Plugin / ...)  │
              └─────────────────────────┘
```

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| **Runtime** | Java 21, Spring Boot 4, Spring Data JPA |
| **Database** | PostgreSQL 16 + Flyway migrations |
| **Frontend** | Vanilla JS + React Flow (graph) + dagre (layout) |
| **Build** | Maven, FreeMarker templates |
| **Resilience** | Resilience4j CircuitBreaker |
| **Container** | Multi-stage Dockerfile (temurin:21-jre-alpine, non-root) |
| **Orchestration** | Docker Compose / Kubernetes (Job-based plugin executor) |

---

## Documentation

| Document | Description |
|----------|-------------|
| [Technical Reference](TECHNICAL.md) | API reference, data model, configuration, deployment |
| [Roadmap to 1.0](docs/ROADMAP_1.0.md) | Integration artifacts, isolated delivery, and transport plugins |
| [SDD and architecture implementation plan](docs/SDD_ARCHITECTURE_PLAN.md) | Proposed workflow from requirements and topology changes to review, merge requests, and verification (Russian) |
| [Isolated Docker installation](docs/AIRGAP.md) | Transfer images and build Java artifacts without network access |

---

## Project status

The [0.2.0 release](https://github.com/sysadminanywhere/sddp/releases/tag/v0.2.0) includes the OpenAPI pilot, which uses the [orders example](docs/examples/orders.openapi.json).

The [0.3.0 release](https://github.com/sysadminanywhere/sddp/releases/tag/v0.3.0) adds YAML upload, selection within large OpenAPI contracts, and stable Java names for external operation IDs. See the [import workflow](TECHNICAL.md#openapi-pilot) and [compatibility results](docs/OPENAPI_COMPATIBILITY.md).

The [0.4.0 release](https://github.com/sysadminanywhere/sddp/releases/tag/v0.4.0) adds contract comparison and explicit versioning on re-import, plus request serialization for the tested Stripe Customers and GitLab Issues operations.

The [0.5.0 pilot](https://github.com/sysadminanywhere/sddp/releases/tag/v0.5.0) adds versioned REST Java artifacts, an offline installation kit, and an AsyncAPI 3.0.0 importer and Java generator for the Kafka Orders scenario. Download the REST Maven ZIP from the project's Build tab and import AsyncAPI JSON from the service page. The Kafka pilot covers flat JSON payloads on a plaintext broker in an isolated test network. See the [isolated installation guide](docs/AIRGAP.md).

The [1.0.0 release](https://github.com/sysadminanywhere/sddp/releases/tag/v1.0.0) adds full REST and Kafka integration with isolated installation, AI-assisted architecture design (E13), and complete delivery pipeline with GitHub/Jira integration. All 95 unit tests pass, architectural plan E0-E13 is implemented, and air-gapped offline deployment is verified.

The [1.0.1 release](https://github.com/sysadminanywhere/sddp/releases/tag/v1.0.1) improves semantic search performance and expands CI coverage for upgrades from schema V8, RFC delivery recovery, AI design, and both semantic ranking modes. See the [benchmark results](docs/E7_KNOWLEDGE_SEARCH.md).

### Core features
- ✅ Project creation, viewing, listing, and deletion, plus CRUD for services, API operations, connections, and environments
- ✅ Graph editor with validation & persistence
- ✅ Environment comparison & promotion
- ✅ IR build + Snapshot v1 export/import
- ✅ Java codegen (built-in + plugin framework)
- ✅ Automated unit and integration tests
- ✅ CI/CD: GitHub Actions → Docker Hub when credentials are configured

---

## License

[MIT](LICENSE) — free for commercial use.

---

## Contributing

Issues and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

---

**Made for integration engineers who believe specs should be executable.**
