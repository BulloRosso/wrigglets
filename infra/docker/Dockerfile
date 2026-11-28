# syntax=docker/dockerfile:1.7
#
# One Dockerfile, several images (build with --target):
#   agent          – agent container: API/BFF + Temporal worker + Agent Harness (opencode)   [spec §5.1]
#   control-plane  – the "temporal" container: Temporal dev server + Web UI + admin console
#   oauth          – OpenID Connect server (node-oidc-provider) + sign-in pages
#   mcp-gateway    – MCP gateway (tools, kill switch, A2A broker)
#   mcp-demo       – example upstream MCP server
#   mcp-web        – internet access (web search, fetch) as upstream MCP server
#   mcp-wiki       – central company wiki: agents read and propose, people decide (ADR-0035)
#   signals-hub    – Signals connectors (HTTP, IMAP, MQTT) + MCP upstream; optional overlay (ADR-0037)
#   governance-server – data governance and trust relationships on the Agent Governance Toolkit (Python, ADR-0055)
#   governance-test   – the governance server's tests (pytest with the real OPA binary)
# The AI model is LiteLLM (official image, see docker-compose.yml) → OpenAI.
#
# All versions are pinned (spec §13 supply chain).

ARG NODE_IMAGE=node:24.22.1-bookworm-slim
ARG TEMPORAL_CLI_IMAGE=temporalio/temporal:1.9.1
ARG PNPM_VERSION=10.34.8
ARG HARNESS_VERSION=1.19.4
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

# ---------------------------------------------------------------- workspace build
FROM ${NODE_IMAGE} AS build
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm i -g pnpm@${PNPM_VERSION} >/dev/null 2>&1
WORKDIR /src
# manifests first for layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/agent-server/package.json apps/agent-server/
COPY apps/agent-web/package.json apps/agent-web/
COPY apps/admin-server/package.json apps/admin-server/
COPY apps/admin-web/package.json apps/admin-web/
COPY apps/oauth-server/package.json apps/oauth-server/
COPY apps/oauth-web/package.json apps/oauth-web/
COPY apps/mcp-gateway/package.json apps/mcp-gateway/
COPY apps/mcp-demo/package.json apps/mcp-demo/
COPY apps/mcp-web/package.json apps/mcp-web/
COPY apps/mcp-wiki/package.json apps/mcp-wiki/
COPY apps/signals-hub/package.json apps/signals-hub/
COPY apps/ontology-server/package.json apps/ontology-server/
COPY apps/liquid-app-due-diligence/package.json apps/liquid-app-due-diligence/
COPY packages/shared/package.json packages/shared/
COPY packages/workflows/package.json packages/workflows/
COPY packages/signals/package.json packages/signals/
COPY packages/codec/package.json packages/codec/
COPY packages/harness-config/package.json packages/harness-config/
COPY packages/auth-rp/package.json packages/auth-rp/
COPY packages/ui/package.json packages/ui/
COPY packages/secrets/package.json packages/secrets/
COPY packages/extensions/package.json packages/extensions/
COPY packages/lake/package.json packages/lake/
COPY packages/sofa-domain/package.json packages/sofa-domain/
COPY packages/ontology-ir/package.json packages/ontology-ir/
COPY packages/ontology-codegen/package.json packages/ontology-codegen/
COPY packages/ontology-compiler/package.json packages/ontology-compiler/
COPY packages/ontology-sofa/package.json packages/ontology-sofa/
COPY packages/business-workflows/package.json packages/business-workflows/
COPY packages/playbooks/package.json packages/playbooks/
COPY packages/policy-wasm/package.json packages/policy-wasm/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm -r --workspace-concurrency=2 run build
# production-only dependency trees per server (workspace packages are copied in)
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @cw/agent-server deploy --legacy --prod /out/agent && \
    pnpm --filter @cw/admin-server deploy --legacy --prod /out/admin && \
    pnpm --filter @cw/oauth-server deploy --legacy --prod /out/oauth && \
    pnpm --filter @cw/mcp-gateway deploy --legacy --prod /out/mcp-gateway && \
    pnpm --filter @cw/mcp-demo deploy --legacy --prod /out/mcp-demo && \
    pnpm --filter @cw/mcp-web deploy --legacy --prod /out/mcp-web && \
    pnpm --filter @cw/mcp-wiki deploy --legacy --prod /out/mcp-wiki && \
    pnpm --filter @cw/signals-hub deploy --legacy --prod /out/signals-hub && \
    pnpm --filter @cw/ontology-server deploy --legacy --prod /out/ontology-server

# ---------------------------------------------------------------- mcp-gateway (ADR-0021)
FROM ${NODE_IMAGE} AS mcp-gateway
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out/mcp-gateway ./
ENV NODE_ENV=production DATA_DIR=/data PORT=7400
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 7400
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- mcp-demo (example upstream MCP server)
FROM ${NODE_IMAGE} AS mcp-demo
WORKDIR /app
COPY --from=build /out/mcp-demo ./
ENV NODE_ENV=production PORT=7500
USER node
EXPOSE 7500
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- mcp-web (internet access, ADR-0031)
FROM ${NODE_IMAGE} AS mcp-web
WORKDIR /app
COPY --from=build /out/mcp-web ./
ENV NODE_ENV=production PORT=7600
USER node
EXPOSE 7600
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- mcp-wiki (central company wiki, ADR-0035)
FROM ${NODE_IMAGE} AS mcp-wiki
WORKDIR /app
COPY --from=build /out/mcp-wiki ./
ENV NODE_ENV=production PORT=7700 DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 7700
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- ontology-server (Liquid Enterprise, ADR-0040)
# Enterprise core (ADR-0049): event log + lake (DuckLake via embedded DuckDB 2), ontology at runtime, embedded policy,
# business worker (pre-bundled workflows in dist/workflow-bundle.js). The ducklake and postgres extensions are installed at build time,
# so the server never downloads code at runtime.
FROM ${NODE_IMAGE} AS ontology-server
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out/ontology-server ./
ENV NODE_ENV=production PORT=7710 LAKE_DATA_PATH=/lake/
RUN mkdir -p /lake && chown node:node /lake
USER node
RUN node -e "import('@duckdb/node-api').then(async ({ DuckDBInstance }) => { const c = await (await DuckDBInstance.create(':memory:')).connect(); await c.run('INSTALL ducklake; INSTALL postgres;'); console.log('duckdb extensions installed'); })"
VOLUME ["/lake"]
EXPOSE 7710
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- signals-hub (optional Signals module, ADR-0037)
FROM ${NODE_IMAGE} AS signals-hub
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out/signals-hub ./
ENV NODE_ENV=production PORT=7800 DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 7800
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- oauth
FROM ${NODE_IMAGE} AS oauth
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /out/oauth ./
COPY --from=build /src/apps/oauth-web/dist ./web
ENV NODE_ENV=production DATA_DIR=/data WEB_DIST_DIR=/app/web PORT=9000
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 9000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- control-plane ("temporal" container)
FROM ${TEMPORAL_CLI_IMAGE} AS temporal-cli
# pinned static OPA: the control plane checks (opa check/test) and builds (opa build -t wasm) the Liquid policies (ADR-0053)
FROM openpolicyagent/opa:1.22.0-static@sha256:906bfc9904b2693733e7959d71773dd073e6c135cf06f26d955abe94603e82b3 AS opa

FROM ${NODE_IMAGE} AS control-plane
# git: the Liquid config repository (ADR-0046) is a bare Git repository handled with git plumbing commands
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates git && rm -rf /var/lib/apt/lists/*
# Temporal CLI (contains the dev server and the Temporal Web UI) — unmodified upstream binary.
COPY --from=temporal-cli /usr/local/bin/temporal /usr/local/bin/temporal
COPY --from=opa /opa /usr/local/bin/opa
WORKDIR /app
COPY --from=build /out/admin ./
COPY --from=build /src/apps/admin-web/dist ./web
# Default guiding image for agent portraits (replaceable in the admin console)
COPY assets/agent-reference.png /app/assets/agent-reference.png
# Liquid Enterprise policies (ADR-0044): seed of the config repository; compiled to WASM here (ADR-0049, ADR-0053)
COPY policies/liquid /app/policies/liquid
# Data governance policies (ADR-0055): seed of the config repository's governance/policy/
COPY policies/governance /app/policies/governance
# Liquid Enterprise ontology sources: seed of the config repository (ADR-0046)
COPY ontology /app/ontology
# Liquid Enterprise default playbooks: seed of the config repository (ADR-0047)
COPY playbooks /app/playbooks
ENV NODE_ENV=production DATA_DIR=/data WEB_DIST_DIR=/app/web PORT=8080 TEMPORAL_BIN=/usr/local/bin/temporal TEMPORAL_ADDRESS=127.0.0.1:7233
VOLUME ["/data"]
EXPOSE 7233 8233 8080
# Runs as root: it needs the Docker socket to manage agent containers (local only, see ADR-0003).
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- governance-server (ADR-0055)
# The Agent Governance Toolkit ships its full feature set only for Python, so this one service is Python. Next to it runs
# the same pinned OPA as in the control plane, as a server on the loopback interface (the gate's policy engine).
FROM ${PYTHON_IMAGE} AS governance-server
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --create-home governance
COPY --from=opa /opa /usr/local/bin/opa
WORKDIR /app
COPY apps/governance-server/requirements.txt ./
RUN pip install --no-cache-dir --disable-pip-version-check -r requirements.txt
COPY apps/governance-server/governance_server ./governance_server
# seed rules, also used by the tests (the applied rules come from the config repository)
COPY policies/governance ./policies
ENV PYTHONUNBUFFERED=1 PORT=7900 DATA_DIR=/data OPA_BIN=/usr/local/bin/opa
RUN mkdir -p /data && chown governance:governance /data
USER governance
VOLUME ["/data"]
EXPOSE 7900
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "-m", "governance_server"]

FROM governance-server AS governance-test
USER root
COPY apps/governance-server/requirements-dev.txt ./
RUN pip install --no-cache-dir --disable-pip-version-check -r requirements-dev.txt
COPY apps/governance-server/tests ./tests
COPY apps/governance-server/pytest.ini ./
USER governance
CMD ["python", "-m", "pytest", "-q", "tests"]

# ---------------------------------------------------------------- agent
FROM ${NODE_IMAGE} AS agent
ARG HARNESS_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates tini python3 python3-venv ripgrep util-linux \
    && rm -rf /var/lib/apt/lists/*
# Agent Harness, pinned, unmodified (spec §5.1, §6.1)
RUN npm i -g opencode-ai@${HARNESS_VERSION} && opencode --version
# Pre-warm the harness home (plugin dependencies) so that the container starts without
# npm registry access at runtime (relevant for locked-down egress on Azure, ADR-0007).
ENV HARNESS_HOME=/opt/harness-home
COPY infra/docker/agent/prewarm.sh /usr/local/bin/prewarm-harness
RUN chmod +x /usr/local/bin/prewarm-harness && /usr/local/bin/prewarm-harness && chown -R node:node /opt/harness-home
WORKDIR /app
COPY --from=build /out/agent ./
COPY --from=build /src/apps/agent-web/dist ./web
COPY infra/docker/agent/startup.sh /app/startup.sh
RUN chmod +x /app/startup.sh && mkdir -p /home/workspace /home/artifacts /home/staging /home/.oc && chown -R node:node /home
ENV NODE_ENV=production \
    HOME_ROOT=/home \
    WEB_DIST_DIR=/app/web \
    WORKFLOW_BUNDLE_PATH=/app/dist/workflow-bundle.js \
    HARNESS_CONFIG_PATH=/tmp/harness/opencode.json \
    HARNESS_VERSION=${HARNESS_VERSION} \
    PORT=8080
LABEL cw.image=agent org.opencontainers.image.title="coworking agent"
EXPOSE 8080
# Nothing from the app lives in /home (spec §5.1); /home is the persistent volume.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/startup.sh"]
