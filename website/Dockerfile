# The static output can be copied into either target architecture's image.
FROM --platform=$BUILDPLATFORM node:22.23.4-alpine AS build
WORKDIR /app

# Install only website dependencies instead of the full desktop app node_modules.
COPY website/package*.json ./website/
RUN if [ -f website/package-lock.json ]; then \
      npm --prefix website ci --engine-strict --no-audit --no-fund; \
    else \
      npm --prefix website install --engine-strict --no-audit --no-fund --no-package-lock; \
    fi
COPY website/ ./website/
COPY docs/images/ ./docs/images/
COPY public/device-descriptors/ ./public/device-descriptors/
COPY public/mouse-device.svg ./public/mouse-device.svg
RUN npm --prefix website run build

FROM nginx:stable-alpine AS runtime
COPY website/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/website/dist/ /usr/share/nginx/html/
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1
