FROM node:26.5.1-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json pnpm-lock.yaml ./
RUN npm exec --yes --package=pnpm@10.34.8 -- pnpm install --frozen-lockfile
COPY . .
RUN npm exec --yes --package=pnpm@10.34.8 -- pnpm build
# Package one portable runtime for Next, TSX worker and guarded admin tools.
# Do not ship Next's build cache, the full dev dependency tree, tests, or docs.
RUN mkdir -p /runtime \
    && cp -a .next/standalone/. /runtime/ \
    && mkdir -p /runtime/.next/static \
    && cp -a .next/static/. /runtime/.next/static/ \
    && node scripts/docker/runtime-deps.mjs /app/node_modules /runtime/node_modules \
    && cp -a src prisma ops finance prisma.config.ts tsconfig.json /runtime/ \
    && if [ -d public ]; then cp -a public /runtime/; fi

FROM node:26.5.1-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
# Single runtime tree, copied once; .env* is excluded at build context creation.
COPY --from=build --chown=node:node /runtime/ ./
USER node
EXPOSE 3000
CMD ["node", "server.js"]
# Worker: node --conditions=react-server --import tsx src/worker/index.ts
