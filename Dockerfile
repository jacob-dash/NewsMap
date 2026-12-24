# NewsMap's public tier (server/public-tier): the read-only map for visitors who are not signed in, several pods behind
# the sphere gateway in k3s. The pipeline and the owner's desktop features stay in the Windows server (server/index.js).
#
#   bash sphere-server/k8s/scripts/apply-newsmap.sh      (builds this with buildah and rolls the pods)
#
# Needs at run time: DATABASE_URL (secret pg-newsmap, the direct address: the feed LISTENs), PGSSLROOTCERT or the
# sslrootcert in the URL (/etc/pg-ca/ca.crt), VALKEY_URL (optional cache), WINDOWS_UPSTREAM (hostlink to the Windows
# server's edge), and EDGE_BIND/EDGE_TARGET for the edge in front of the Anubis sidecar.
# Pinned by digest: node:22-alpine, the same index the gateway uses (checked 2026-12-09).
FROM node:22-alpine@sha256:9b3daf9d7e9859e656fbee474011092d9235b866b0f845f6da7134b799d05518 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22-alpine@sha256:9b3daf9d7e9859e656fbee474011092d9235b866b0f845f6da7134b799d05518
ENV NODE_ENV=production NEWSMAP_ROLE=newsmap-public PORT=3001 BIND=127.0.0.1 PROBE_PORT=8081
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server/config.js server/edge.js server/stream.js server/tags.js server/gazetteer.js server/seen.js server/sphere-kit.js server/sphere-errors.js ./server/
COPY server/pg ./server/pg
COPY server/public-tier ./server/public-tier
COPY public ./public
USER node
EXPOSE 8080 8081
CMD ["node", "--max-old-space-size=192", "server/public-tier/server.js"]
# Build identity for /healthz (scripts/build.sh in sphere-server/k8s passes it). It changes with every build, so it
# comes last and busts no cached layer.
ARG SPHERE_BUILD
ENV SPHERE_BUILD=$SPHERE_BUILD
