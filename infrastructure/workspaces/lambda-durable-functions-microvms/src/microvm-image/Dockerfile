# syntax=docker/dockerfile:1
#
# Sandbox MicroVM for the sandbox job workflow.
#
# Lambda MicroVMs builds this Dockerfile in a build MicroVM, starts the agent, calls its
# /ready and /validate hooks and snapshots the running VM. Every RunMicrovm resumes a copy of
# that snapshot, so the agent is already listening when the /run hook delivers the plan order.
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates curl git iproute2 jq procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/agent
COPY package.json ./
RUN npm install --omit=dev
COPY agent/ ./agent/

# Job commands run here as the unprivileged "node" user (uid 1000) with an empty environment.
# Files written by the plan command are still here after suspend/resume for the apply command.
RUN mkdir -p /workspace && chown node:node /workspace

# Must match Hooks.port of the AWS::Lambda::MicrovmImage and the port in CreateMicrovmAuthToken.
ENV AGENT_PORT=8080
# Region of the durable function (AWS_REGION is a reserved image variable name).
ENV CALLBACK_REGION=""

# The agent runs as root only so that it can start job commands as another user.
ENTRYPOINT ["node", "agent/index.mjs"]
