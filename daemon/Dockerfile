FROM oven/bun:1 AS manifests
WORKDIR /app

COPY package.json bun.lock ./
COPY protocol/package.json protocol/
COPY daemon/package.json daemon/
COPY extension/package.json extension/
COPY web/package.json web/
COPY config/package.json config/
COPY cli/package.json cli/

# Bundles the web UI. Everything it depends on is a devDependency of `web`, so none of it is
# installed into the image below, which only receives `web/dist`.
FROM manifests AS web
RUN bun install --frozen-lockfile --filter @know/web
# The page runs the protocol's own parsers (addresses, handles, scope selectors), so its source is bundled.
COPY protocol protocol
COPY web web
WORKDIR /app/web
RUN bun --bun run build

FROM manifests
RUN bun install --frozen-lockfile --production

COPY protocol protocol
COPY daemon daemon
COPY --from=web /app/web/dist web/dist

USER bun
EXPOSE 7575
CMD ["bun", "daemon/src/main.ts"]
