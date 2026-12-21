FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git gh curl python3 python3-venv ripgrep make g++ unzip \
    && rm -rf /var/lib/apt/lists/* && corepack enable
USER node
