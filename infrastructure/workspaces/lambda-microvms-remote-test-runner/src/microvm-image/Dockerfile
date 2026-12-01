# syntax=docker/dockerfile:1
#
# Remote test runner for the infrastructure/ npm workspaces.
#
# Only the dependency manifests are copied in, so this image changes when package-lock.json
# changes, not when sources change. Lambda MicroVMs snapshots the running agent with
# node_modules on disk and in the page cache; every RunMicrovm resumes from that snapshot.
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates git iproute2 procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/repo/infrastructure
COPY manifests/ ./
# HUSKY=0: the root "prepare" script would try to install Git hooks.
RUN HUSKY=0 npm ci --no-audit --no-fund \
    && sha256sum package-lock.json | cut -d' ' -f1 > /opt/lock.sha256

COPY agent/ /opt/agent/

# Sources sent by the client are written here and owned by the test user (uid 1000).
RUN mkdir -p /opt/repo/infrastructure/common && chown node:node /opt/repo/infrastructure /opt/repo/infrastructure/common

ENV AGENT_PORT=8080
ENTRYPOINT ["node", "/opt/agent/index.mjs"]
