FROM rust:1.100.1-bookworm AS browser
WORKDIR /build
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY crates/ crates/
RUN cargo install --locked wasm-bindgen-cli --version 0.2.130
RUN cargo build --locked --release --jobs 2 --package zobrist-browser --target wasm32-unknown-unknown \
    && wasm-bindgen --target web --out-dir /build/browser \
        target/wasm32-unknown-unknown/release/zobrist_browser.wasm

FROM node:26.12.0-bookworm-slim AS web
WORKDIR /build/crates/app/view
COPY crates/app/view/package.json crates/app/view/pnpm-lock.yaml crates/app/view/pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && pnpm install --frozen-lockfile
COPY crates/app/view/ ./
COPY --from=browser /build/browser/ src/web/rust/
RUN pnpm exec vite build --config vite.web.config.ts
RUN chmod -R a+rX /build/target/web

FROM rust:1.100.1-bookworm AS server
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
RUN cargo build --locked --release --jobs 2 --package zobrist-server

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=server /build/target/release/zobrist-server /usr/local/bin/
COPY --from=web /build/target/web/ /opt/zobrist/web/
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/zobrist-server"]
