# syntax=docker/dockerfile:1.7
# One image, two ways to use it:
#   stdio MCP:   docker run -i --rm -e THERMOWORKS_API_KEY thermoworks-mcp thermoworks-mcp
#   full stack:  docker compose up -d   (recorder + OIDC-protected Streamable HTTP on :8791/mcp)

FROM node:22-bookworm-slim AS node-build
RUN npm install -g pnpm@12.5.1 && npm cache clean --force
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "thermoworks-mcp..." \
    && pnpm --filter thermoworks-sdk build \
    && pnpm --filter thermoworks-mcp build \
    && pnpm --filter thermoworks-mcp deploy --prod --legacy /out \
    && test -f /out/dist/cli.js

FROM python:3.12.12-slim-bookworm AS py-build
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/opt/venv
RUN python -m pip install --no-cache-dir "uv==0.9.21"
WORKDIR /app
COPY remote/pyproject.toml remote/uv.lock ./
COPY remote/src ./src
RUN uv sync --frozen --no-dev --no-editable

FROM python:3.12.12-slim-bookworm AS runtime
LABEL org.opencontainers.image.source="https://github.com/jweingardt12/thermoworks" \
      org.opencontainers.image.description="ThermoWorks Cloud MCP server (stdio + OIDC remote gateway)" \
      org.opencontainers.image.licenses="MIT"
ENV PATH=/opt/venv/bin:/usr/local/bin:$PATH PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY --from=node-build /usr/local/bin/node /usr/local/bin/node
COPY --from=node-build /out /app/mcp
COPY --from=py-build /opt/venv /opt/venv
RUN printf '#!/bin/sh\nexec /usr/local/bin/node /app/mcp/dist/cli.js "$@"\n' > /usr/local/bin/thermoworks-mcp \
    && chmod 0755 /usr/local/bin/thermoworks-mcp \
    && groupadd --gid 10001 app \
    && useradd --uid 10001 --gid app --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin app \
    && install -d -o app -g app -m 0700 /var/lib/thermoworks-mcp/oauth \
    && install -d -o app -g app -m 0700 /data
USER 10001:10001
WORKDIR /app
EXPOSE 8791
CMD ["thermoworks-mcp-remote"]
