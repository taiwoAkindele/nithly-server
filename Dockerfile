FROM node:24-bookworm-slim AS build

WORKDIR /app
ENV COREPACK_HOME=/opt/corepack

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json ./packages/contracts/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.json ./
COPY packages/contracts/ ./packages/contracts/
COPY src/ ./src/
COPY test/ ./test/
RUN pnpm build

# Local development only (compose.yaml builds this stage): the source is mounted from the
# checkout and recompiled on change, so the compiled folders belong to the runtime user.
FROM build AS dev
COPY scripts/ ./scripts/
RUN chown -R node:node /app/dist /app/packages/contracts/dist
USER node
EXPOSE 3000
CMD ["node", "scripts/dev.mjs"]

# The default and last stage: the one image every deployment runs, configured only by its
# environment. Compiled output and production dependencies only: no sources, tests or dev tools.
# The same image serves the API, a separate worker (JOB_RUNNER=on, no public traffic) and the
# maintenance commands (pnpm db:status, pnpm db:migrate, pnpm support:*).
# The image sets no NODE_ENV: Nithly never reads it, and the deployment's environment supplies it
# for the libraries that do. `--prod` below selects production dependencies by itself.
FROM node:24-bookworm-slim AS production
WORKDIR /app
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json ./packages/contracts/package.json
RUN pnpm install --prod --frozen-lockfile --ignore-scripts && pnpm store prune
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
