FROM node:24.11.1-bookworm-slim@sha256:48abc13a19400ca3985071e287bd405a1d99306770eb81d61202fb6b65cf0b57 AS node_runtime
# Existing NAS image provides Python, SSH, Git, tmux and native build tools.
# This creates a separate image/container; no running Workbench is changed.
# Verified local base ID: f0b70c3e21d447624a690894f4ee3921ba0fecf6c3499a2ceb72b5ee392b26b4
FROM hermes-workbench-codex:0.154.0-20260913
USER root
COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node_runtime /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
ENV PATH=/usr/local/bin:/usr/bin:/bin
RUN npm install -g pnpm@12.18.0
WORKDIR /app/runtime
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
ENV PATH=/app/runtime/node_modules/.bin:/usr/local/bin:/usr/bin:/bin DSH_HOME=/data/dsh
WORKDIR /data/workspace
ENTRYPOINT ["python3", "/app/service/run.py"]
