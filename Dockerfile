# build the web app
FROM node:24-alpine AS web
WORKDIR /app/web
COPY web/package.json ./
RUN npm config set registry https://registry.npmmirror.com \
    && npm install --no-fund --no-audit
COPY web/ ./
RUN npm run build

# server runtime
FROM node:24-alpine
WORKDIR /app/server
COPY server/package.json ./
RUN npm config set registry https://registry.npmmirror.com \
    && npm install --no-fund --no-audit
COPY server/ ./
COPY --from=web /app/web/dist /app/web/dist
ENV DATA_DIR=/data
EXPOSE 8787
CMD ["npm", "start"]
