# The site is static, so build it once on the build machine's own platform instead of once per
# target platform under emulation.
FROM --platform=$BUILDPLATFORM node:26-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build && test ! -e dist/studio

FROM builder AS studio
RUN npm run build:studio && test -s dist/studio/index.html

# The add-on inherits this target. No Studio files enter any of its image layers.
FROM nginx:1.31.10-alpine AS visualizer

COPY nginx/default.conf /etc/nginx/conf.d/default.conf
RUN mkdir -p /etc/nginx/site.d
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]

# Default target for voltviz.com and standalone Docker installations.
FROM visualizer AS web
COPY --from=studio /app/dist/studio /usr/share/nginx/html/studio
