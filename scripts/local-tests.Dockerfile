# The Linux environment for `pnpm test:local`. It holds tools only: the runner copies the code in for each run.
FROM node:24-bookworm
ARG PNPM_VERSION
ARG PLAYWRIGHT_VERSION
RUN apt-get update \
  && apt-get install --yes --no-install-recommends postgresql-client \
  && rm -rf /var/lib/apt/lists/*
RUN npm install --global "pnpm@${PNPM_VERSION}"
RUN npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium
WORKDIR /repo
