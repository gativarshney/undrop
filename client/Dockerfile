# Stage 1: compile the TypeScript to JavaScript the browser can load.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Stage 2: a plain web server with the page, its style and the compiled code.
FROM nginx:1.30-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html styles.css /usr/share/nginx/html/
COPY --from=build /app/dist/js /usr/share/nginx/html/js
EXPOSE 8080
