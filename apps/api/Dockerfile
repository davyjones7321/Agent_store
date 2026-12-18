FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    python3 \
    python3-pip \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

COPY workers/invoice/requirements.txt workers/invoice/requirements.txt
RUN python3 -m pip install --no-cache-dir --break-system-packages --only-binary=:all: -r workers/invoice/requirements.txt

RUN mkdir -p /app/tessdata && \
    curl -fsSL https://github.com/tesseract-ocr/tessdata_fast/raw/4.1.0/eng.traineddata -o /app/tessdata/eng.traineddata && \
    echo '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2  /app/tessdata/eng.traineddata' | sha256sum -c -

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/api/package.json apps/api/package.json
COPY workers/invoice/package.json workers/invoice/package.json

RUN pnpm install --frozen-lockfile --filter @agent-store/shared... --filter @agent-store/api...

COPY packages/shared packages/shared
COPY apps/api apps/api
COPY workers/invoice workers/invoice
COPY db db

RUN pnpm --filter @agent-store/shared build && pnpm --filter @agent-store/api build

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001
ENV TRANSIENT_UPLOAD_DIR=/tmp/agent-store-uploads
ENV TRANSIENT_UPLOAD_GENERATION=11111111-1111-4111-8111-111111111111
ENV APPROVED_INVOICE_ADAPTER=/app/apps/api/dist/python-adapter.js
ENV APPROVED_INVOICE_WORKER_LAUNCHER=/usr/bin/python3
ENV APPROVED_INVOICE_WORKER_ARGS='["-B","/app/workers/invoice/worker.py","--tessdata","/app/tessdata"]'

EXPOSE 3001
CMD ["sh", "-c", "mkdir -p \"$TRANSIENT_UPLOAD_DIR\" && chmod 700 \"$TRANSIENT_UPLOAD_DIR\" && exec node apps/api/dist/server.js"]
