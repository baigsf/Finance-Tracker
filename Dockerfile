# syntax=docker/dockerfile:1

FROM golang:1.24-alpine AS builder

WORKDIR /src

COPY go.mod ./
COPY *.go ./
COPY public ./public

RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/finance-tracker . && \
    mkdir -p /data && chown 1000:1000 /data

FROM scratch

ENV PORT=8080 \
    DATA_DIR=/data

COPY --from=builder /out/finance-tracker /finance-tracker
COPY --from=builder --chown=1000:1000 /data /data

USER 1000:1000

VOLUME ["/data"]
EXPOSE 8080

STOPSIGNAL SIGTERM

HEALTHCHECK --interval=5s --timeout=2s --start-period=1s --retries=3 \
  CMD ["/finance-tracker", "-healthcheck"]

ENTRYPOINT ["/finance-tracker"]
