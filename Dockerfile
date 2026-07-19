# ---- build stage: install all deps and compile TS -> dist/ ----
FROM node:26-alpine AS build
WORKDIR /app

RUN npm install -g pnpm@11

# Install with the lockfile first so this layer caches across source edits.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

# Strip dev dependencies for the runtime image.
RUN pnpm prune --prod

# ---- runtime stage: minimal image, non-root ----
FROM node:26-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Bind unprivileged ports inside the container; compose maps host 80/443 to them.
ENV HTTP_PORT=8080 \
    PORT=8443 \
    SERVE_DIR=/data \
    TLS_KEY=/certs/key.pem \
    TLS_CERT=/certs/cert.pem

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

USER node
EXPOSE 8080 8443
CMD ["node", "dist/index.js"]
