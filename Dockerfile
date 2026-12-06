# 校园资源预约系统 · Campus Resource Booking
#
# One image for the API, the worker and the command line. It also carries the development
# identity provider for test sites, which only runs when started explicitly (docs/deploy.md).
#
#   docker build -t rooms .
#   # Another architecture, e.g. an x86 server from an ARM Mac:
#   docker buildx build --platform linux/amd64 -t rooms .
#   # Where Docker Hub is unreachable, any mirror of the official images will do:
#   docker build --build-arg REGISTRY=public.ecr.aws/docker/library -t rooms .
#
# TypeScript runs as is (Node strips the types), so the image keeps the workspace layout:
# Node refuses to strip types inside node_modules, and the workspace packages are linked from
# there to their real directories.
#
# Everything that runs Node at build time runs on the build machine's own architecture:
# under emulation (QEMU) Node is slow and can crash in libuv. Native modules for the target
# come from pnpm's --os/--cpu/--libc, and the final stage only copies files.

ARG REGISTRY=docker.io/library

# ---- package manifests: dependency layers stay cached until these change ----------------
FROM --platform=$BUILDPLATFORM ${REGISTRY}/node:24-slim AS manifests
ENV CI=true
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY tools/dev-idp/package.json tools/dev-idp/
# The pnpm release pinned by "packageManager" in package.json.
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
 && npm cache clean --force

# ---- the web app (static files served by the API) -----------------------------------------
FROM manifests AS web
RUN pnpm install --frozen-lockfile --filter "@rooms/web..."
COPY tsconfig.base.json ./
COPY packages/shared/ packages/shared/
COPY apps/web/ apps/web/
RUN pnpm --filter @rooms/web run build

# ---- production dependencies of the API, with native modules for the target ---------------
FROM manifests AS prod
ARG TARGETARCH
RUN case "$TARGETARCH" in amd64) cpu=x64 ;; *) cpu="$TARGETARCH" ;; esac \
 && pnpm install --prod --frozen-lockfile --filter "@rooms/api..." \
      --os=linux --cpu="$cpu" --libc=glibc \
 && mkdir -p /out/data/uploads

# ---- runtime ---------------------------------------------------------------------------------
FROM ${REGISTRY}/node:24-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    UPLOAD_DIR=/data/uploads
WORKDIR /app
COPY --from=prod /app/ ./
COPY packages/shared/src/ packages/shared/src/
COPY tools/dev-idp/src/ tools/dev-idp/src/
COPY apps/api/src/ apps/api/src/
COPY apps/api/migrations/ apps/api/migrations/
COPY apps/api/worker-health.mjs apps/api/
COPY --from=web /app/apps/web/dist/ apps/web/dist/
# Uploaded photos live on a volume mounted at /data.
COPY --from=prod --chown=node:node /out/data/ /data/
USER node
WORKDIR /app/apps/api
EXPOSE 3000
# api: this; worker: node src/worker.ts; migrations and admin tasks: node src/cli.ts <command>
CMD ["node", "src/main.ts"]
