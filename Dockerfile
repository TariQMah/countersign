FROM node:22-bookworm-slim

ARG CODEX_VERSION=0.172.0
ARG CLAUDE_CODE_VERSION=2.1.333
ARG PNPM_VERSION=9.15.9

# Image tools: git, the PostgreSQL 16 client programs from the PostgreSQL apt
# repository, and the Codex and Claude Code CLIs at pinned versions.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg git tar \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-16 \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @openai/codex@${CODEX_VERSION} && npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml .npmrc ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build \
 && chmod +x dist/cli/index.js \
 && ln -s /app/dist/cli/index.js /usr/local/bin/countersign

ENV CODEX_HOME=/codex
ENV NODE_ENV=production
CMD ["countersign", "dispatch"]
