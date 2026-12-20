FROM node:24-bookworm-slim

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

USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
