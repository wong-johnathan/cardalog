FROM node:26.5.1-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json pnpm-lock.yaml ./
RUN npm exec --yes --package=pnpm@10.34.8 -- pnpm install --frozen-lockfile
COPY . .
RUN npm exec --yes --package=pnpm@10.34.8 -- pnpm build

FROM node:26.5.1-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
# PoC deliberately retains pinned tooling and source for admin init and the
# tsx worker graph. No credentials are copied (.env* excluded by .dockerignore).
COPY --from=build --chown=node:node /app ./
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
USER node
EXPOSE 3000
CMD ["node", "server.js"]
# Worker: node --conditions=react-server --import tsx src/worker/index.ts
