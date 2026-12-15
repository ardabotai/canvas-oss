# Build from the repository root: docker build -f Web/Dockerfile -t nova-canvas .
FROM node:22-bookworm-slim AS development
ENV NEXT_TELEMETRY_DISABLED=1
RUN corepack enable && corepack prepare pnpm@10.0.0 --activate
WORKDIR /app
COPY Canvas/package.json Canvas/pnpm-lock.yaml ./Canvas/
RUN pnpm --dir Canvas install --frozen-lockfile
COPY Web/package.json Web/pnpm-lock.yaml ./Web/
RUN pnpm --dir Web install --frozen-lockfile
COPY Canvas ./Canvas
COPY Web ./Web
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["pnpm", "--dir", "Web", "dev"]

FROM development AS build
ARG NOVA_PUBLIC_ORIGIN
RUN pnpm --dir Web build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOST=0.0.0.0 PORT=3000
WORKDIR /app
# Custom Next server is deliberately not the incompatible standalone output.
COPY --from=build --chown=node:node /app/Web/node_modules ./Web/node_modules
COPY --from=build --chown=node:node /app/Web/.next ./Web/.next
COPY --from=build --chown=node:node /app/Web/public ./Web/public
COPY --from=build --chown=node:node /app/Web/control ./Web/control
COPY --from=build --chown=node:node /app/Web/server.mjs /app/Web/cast-receiver-html.mjs /app/Web/package.json /app/Web/next.config.mjs ./Web/
RUN mkdir -p /var/lib/nova-connectors && chown node:node /var/lib/nova-connectors
USER node
EXPOSE 3000
CMD ["node", "Web/server.mjs"]
