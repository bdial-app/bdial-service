# ── Build stage ──────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /usr/src/app

# yarn.lock must come too: without it yarn resolves every range afresh at
# build time, so a dependency published today can break a build that passed
# yesterday. That is what took production down in November 2026 — a new
# @firebase/database-compat wanted Node >= 24.12 on a Node 22 image.
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile

COPY . .
RUN npm run build

# ── Production stage ─────────────────────────────────────────
FROM node:22-alpine

WORKDIR /usr/src/app

# Run as non-root
RUN addgroup -g 1001 -S appgroup && adduser -S appuser -G appgroup -u 1001

COPY package.json yarn.lock ./
RUN yarn install --production --frozen-lockfile && yarn cache clean

COPY --from=builder /usr/src/app/dist ./dist
COPY sql ./sql

ENV NODE_ENV=production

EXPOSE 3001

USER appuser

# Migrations run automatically on app start via migrationsRun: true
CMD ["node", "dist/src/main.js"]