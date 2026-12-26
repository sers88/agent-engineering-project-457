FROM node:26-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git make \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g pnpm@12.11.2

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .

# Seed the offline pnpm store with the incident-lab dependency set.
RUN mkdir -p /opt/incident-app /opt/incident-pnpm-store \
    && cp app-template/package.json app-template/pnpm-lock.yaml /opt/incident-app/ \
    && cd /opt/incident-app \
    && pnpm install --frozen-lockfile --ignore-scripts --store-dir /opt/incident-pnpm-store \
    && rm -rf /opt/incident-app

ENV APP_PNPM_STORE=/opt/incident-pnpm-store
ENV HOST=0.0.0.0
ENV PORT=8080
EXPOSE 8080

HEALTHCHECK --interval=2s --timeout=2s --retries=15 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Readiness check of the assembled environment.
RUN node --version && pnpm --version && git --version && make --version \
    && test -d /opt/incident-pnpm-store

CMD ["make", "start"]
