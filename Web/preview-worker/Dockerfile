FROM node:22-bookworm-slim AS build
RUN corepack enable && corepack prepare pnpm@10.0.0 --activate
WORKDIR /app
COPY Canvas/package.json Canvas/pnpm-lock.yaml ./Canvas/
RUN pnpm --dir Canvas install --frozen-lockfile
COPY Web/package.json Web/pnpm-lock.yaml ./Web/
RUN pnpm --dir Web install --frozen-lockfile
COPY Canvas ./Canvas
COPY Web ./Web
RUN pnpm --dir Web prepare:renderer && node Web/preview-worker/build.mjs
FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
ENV HOME=/tmp
COPY --from=build /app/Web/node_modules ./Web/node_modules
COPY --from=build /app/Web/public/renderer ./Web/public/renderer
COPY --from=build /app/Web/preview-worker ./Web/preview-worker
USER pwuser
CMD ["node", "Web/preview-worker/server.mjs"]
