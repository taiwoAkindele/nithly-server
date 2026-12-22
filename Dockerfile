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

# The default and last stage: what production runs, unchanged.
FROM build AS production
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
