# Stage 1: build the page. Copies the static files and compiles the
# TypeScript to JavaScript the browser can load.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json build.mjs ./
COPY static ./static
COPY src ./src
RUN npm run build

# Stage 2: a plain web server with the built page.
FROM nginx:1.30-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
# This copy of the page sits next to a running backend, so it is told so.
COPY docker/config.js /usr/share/nginx/html/config.js
EXPOSE 8080
