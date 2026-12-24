# The official Playwright image already contains Chromium and everything it
# needs. Its version must match the @playwright/test version in package.json.
FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /tests
COPY package.json package-lock.json ./
RUN npm ci
COPY playwright.config.ts call.spec.ts ./
CMD ["npx", "playwright", "test"]
