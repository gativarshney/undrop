# Stage 1: install packages, compile TypeScript, run the unit tests.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# If a test fails, no image is produced.
RUN npm run build \
 && npm test \
 && rm dist/*.test.js \
 && npm prune --omit=dev

# Stage 2: the image that runs. Only the compiled code and its two packages.
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8082
CMD ["node", "dist/server.js"]
