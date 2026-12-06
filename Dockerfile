# One image for every service, worker and tool (target "app"); Compose picks the command.
# A second target builds the web interface and serves it with nginx (target "web").
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY services/registration/package.json services/registration/
COPY services/exam/package.json services/exam/
COPY services/evaluation/package.json services/evaluation/
COPY services/cards/package.json services/cards/
COPY services/public/package.json services/public/
COPY services/notifications/package.json services/notifications/
COPY simulators/package.json simulators/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund

FROM deps AS app
COPY --chown=node:node . .
RUN mkdir -p node_modules/.vite && chown node:node node_modules/.vite
USER node
ENV NODE_ENV=production

FROM deps AS web-build
COPY web web
RUN npm run build -w @parikshahub/web

FROM nginx:1.27-alpine AS web
COPY --from=web-build /app/web/dist /usr/share/nginx/html
COPY web/nginx.conf /etc/nginx/conf.d/default.conf
