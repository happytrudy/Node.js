#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p dist prebuilt
if [ "$#" -eq 0 ]; then set -- "$(uname -m)"; fi

for cpu do
    case "$cpu" in
        x86_64|amd64) arch=amd64; target=x86_64-unknown-linux-musl ;;
        aarch64|arm64) arch=arm64; target=aarch64-unknown-linux-musl ;;
        *) echo "Unsupported Linux CPU $cpu" >&2; exit 1 ;;
    esac

    cargo build --release --locked --target "$target"
    binary="launcher-linux-$arch"
    archive="Argo_XHTTP_HY2-linux-$arch.tar.gz"
    install -m 755 "${CARGO_TARGET_DIR:-target}/$target/release/launcher" "dist/$binary"
    gzip -n -9 -c "dist/$binary" >"prebuilt/$binary.gz"
    sha256sum "dist/$binary" | cut -d ' ' -f 1 >"prebuilt/$binary.gz.sha256"
    tar -czf "dist/$archive" --transform="s/^$binary$/launcher/" \
        README.md site/index.html index.js package.json system.service argo-xhttp-hy2.env.example \
        -C ../ LICENSE -C "$PWD/dist" "$binary"
done

(cd dist && sha256sum launcher-linux-* Argo_XHTTP_HY2-linux-*.tar.gz > SHA256SUMS)
