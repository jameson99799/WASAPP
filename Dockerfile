# ---- build the web app -------------------------------------------------------
FROM node:24-alpine AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json* ./
RUN npm config set registry https://registry.npmmirror.com \
    && npm ci --no-fund --no-audit || npm install --no-fund --no-audit
COPY web/ ./
RUN npm run build

# ---- build the server --------------------------------------------------------
FROM node:24-alpine AS server-build
WORKDIR /app/server
COPY server/package.json server/package-lock.json* ./
RUN npm config set registry https://registry.npmmirror.com \
    && npm ci --no-fund --no-audit || npm install --no-fund --no-audit
COPY server/ ./
RUN npm run build

# ---- runtime -----------------------------------------------------------------
FROM node:24-alpine
WORKDIR /app/server
# `tsx` used to compile TypeScript at boot in production: slower cold start,
# ~100 MB extra RSS, and a devDependency shipped to the runtime. Run the
# compiled output instead.
COPY server/package.json server/package-lock.json* ./
RUN npm config set registry https://registry.npmmirror.com \
    && npm install --omit=dev --no-fund --no-audit
COPY --from=server-build /app/server/dist ./dist
COPY --from=web /app/web/dist /app/web/dist

ENV NODE_ENV=production \
    DATA_DIR=/data
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
