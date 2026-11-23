FROM oven/bun:1
WORKDIR /app

COPY package.json bun.lock ./
COPY protocol/package.json protocol/
COPY daemon/package.json daemon/
COPY extension/package.json extension/
RUN bun install --frozen-lockfile --production

COPY protocol protocol
COPY daemon daemon

USER bun
EXPOSE 7575
CMD ["bun", "daemon/src/main.ts"]
