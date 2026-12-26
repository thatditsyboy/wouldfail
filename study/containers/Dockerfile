# Study run containers (plan/study/protocol.md §4). Two targets from one pinned base:
#   docker build --target node -t wouldfail-study-node -f study/containers/Dockerfile .
#   docker build --target py   -t wouldfail-study-py   -f study/containers/Dockerfile .
# Run from the repo root (the build context needs study/runner and study/containers only).
# Every input is pinned: the base by digest, Debian packages by snapshot date, Node and uv by version and
# SHA-256. The resulting image digests are recorded in Addendum B. No credentials are ever baked in.

# debian:bookworm-slim, multi-arch index digest looked up 2026-12-11. OD-2: the study runs on the owner's
# Mac, so under colima the images are linux/arm64; linux/amd64 builds the same pins (TARGETARCH).
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS base
ARG DEBIAN_SNAPSHOT=20261206T000000Z
ARG TARGETARCH
ARG NODE24=v24.24.0
ARG NODE24_SHA256_AMD64=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
ARG NODE24_SHA256_ARM64=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 TZ=UTC
RUN rm -f /etc/apt/sources.list.d/debian.sources \
 && echo "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} bookworm main" > /etc/apt/sources.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git xz-utils python3 procps \
 && rm -rf /var/lib/apt/lists/*
# Node 24 runs wouldfail in both images (the tool is a Node CLI, also for pytest projects).
RUN case "${TARGETARCH}" in amd64) A=x64 S="${NODE24_SHA256_AMD64}" ;; arm64) A=arm64 S="${NODE24_SHA256_ARM64}" ;; *) exit 1 ;; esac \
 && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/${NODE24}/node-${NODE24}-linux-${A}.tar.xz" \
 && echo "${S}  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/node24 && tar -xJf /tmp/node.tar.xz -C /opt/node24 --strip-components=1 && rm /tmp/node.tar.xz
ENV PATH=/opt/node24/bin:$PATH
COPY study/runner/install_plan.py /opt/study/install_plan.py
COPY study/containers/install.sh /opt/study/install.sh
RUN useradd --create-home --uid 1000 runner && mkdir -p /work /out && chown runner:runner /work /out
USER runner
WORKDIR /work

FROM base AS node
ARG TARGETARCH
ARG NODE22=v22.24.0
ARG NODE22_SHA256_AMD64=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
ARG NODE22_SHA256_ARM64=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152
USER root
# build tools for native modules when a baseline needs install scripts (recorded per PR)
RUN apt-get update && apt-get install -y --no-install-recommends make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && case "${TARGETARCH}" in amd64) A=x64 S="${NODE22_SHA256_AMD64}" ;; arm64) A=arm64 S="${NODE22_SHA256_ARM64}" ;; *) exit 1 ;; esac \
 && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/${NODE22}/node-${NODE22}-linux-${A}.tar.xz" \
 && echo "${S}  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/node22 && tar -xJf /tmp/node.tar.xz -C /opt/node22 --strip-components=1 && rm /tmp/node.tar.xz
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/home/runner/.cache/corepack
USER runner

FROM base AS py
ARG TARGETARCH
ARG UV=0.13.14
ARG UV_SHA256_AMD64=7102a7a85acbd33cd847451ead0b1e955ce28029e17ddb6bcc2bbc35f8fa2595
ARG UV_SHA256_ARM64=491d65a789c851fd4c05d7bcd053086bcfd0c949f4bacf80dff267da2d2b16bc
USER root
RUN apt-get update && apt-get install -y --no-install-recommends build-essential pkg-config \
 && rm -rf /var/lib/apt/lists/* \
 && case "${TARGETARCH}" in amd64) T=x86_64 S="${UV_SHA256_AMD64}" ;; arm64) T=aarch64 S="${UV_SHA256_ARM64}" ;; *) exit 1 ;; esac \
 && curl -fsSLo /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/download/${UV}/uv-${T}-unknown-linux-gnu.tar.gz" \
 && echo "${S}  /tmp/uv.tgz" | sha256sum -c - \
 && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components=1 && rm /tmp/uv.tgz
# Interpreters are fixed by the pinned uv release (python-build-standalone builds it lists).
ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python UV_CACHE_DIR=/home/runner/.cache/uv UV_PYTHON_DOWNLOADS=never
RUN UV_PYTHON_DOWNLOADS=automatic uv python install 3.10 3.11 3.12 3.13 && chmod -R a+rX /opt/uv-python
USER runner
