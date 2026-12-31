#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# One-command installer for Claude Code Transparent Chinese-English Bridge
# - Pure CPU local HY-MT1.5-1.8B via llama-server (0 MiB GPU VRAM, 0 API Key, 0 429)
# - Local OpenAI-compatible translation bridge with code/path/flag protection
# - Hardened native Claude Code Mod plugin (strict pure-English isolation)
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/share/claude-translate-bridge}"
QUANT="${QUANT:-Q4_K_M}"
BRIDGE_PORT="${BRIDGE_PORT:-18787}"
LLAMA_PORT="${LLAMA_PORT:-18788}"
HF_ENDPOINT="${HF_ENDPOINT:-https://huggingface.co}"
SKIP_PLUGIN=0

NPROC="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
DEFAULT_THREADS=$(( NPROC / 2 ))
if [ "$DEFAULT_THREADS" -lt 2 ]; then DEFAULT_THREADS=2; fi
if [ "$DEFAULT_THREADS" -gt 8 ]; then DEFAULT_THREADS=8; fi
THREADS="${THREADS:-$DEFAULT_THREADS}"

usage() {
  cat <<EOF
Usage: bash install.sh [options]

Options:
  --quant <Q4_K_M|Q6_K|Q8_0>   HY-MT1.5-1.8B quantization (default: Q4_K_M, ~1.13GB)
  --threads <N>                CPU threads for llama-server (default: $DEFAULT_THREADS)
  --bridge-port <PORT>         Local OpenAI bridge port (default: 18787)
  --llama-port <PORT>          Local llama-server port (default: 18788)
  --hf-endpoint <URL>          HuggingFace base URL (default: https://huggingface.co;
                               optional mirror URL, e.g. https://hf-mirror.com)
  --install-dir <DIR>          Install directory (default: ~/.local/share/claude-translate-bridge)
  --skip-plugin                Only install local translation bridge & engine
  -h, --help                   Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --quant) QUANT="$2"; shift 2 ;;
    --threads) THREADS="$2"; shift 2 ;;
    --bridge-port) BRIDGE_PORT="$2"; shift 2 ;;
    --llama-port) LLAMA_PORT="$2"; shift 2 ;;
    --hf-endpoint) HF_ENDPOINT="${2%/}"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --skip-plugin) SKIP_PLUGIN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

HF_ENDPOINT="${HF_ENDPOINT%/}"

info() { printf '\033[1;34m[INFO]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[OK]\033[0m   %s\n' "$*"; }
warn() { printf '\033[1;33m[WARN]\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m[ERR]\033[0m  %s\n' "$*" >&2; exit 1; }

# ------------------------------------------------------------------------------
# 1. Pre-flight dependency checks
# ------------------------------------------------------------------------------
command -v curl >/dev/null 2>&1 || err "curl is required."
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || err "Node.js (>= 20) is required. Please install Node.js first."
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || err "Node.js >= 20 is required (found $("$NODE_BIN" -v))."

CLAUDE_BIN="$(command -v claude || true)"
if [ "$SKIP_PLUGIN" -eq 0 ]; then
  [ -n "$CLAUDE_BIN" ] || err "claude CLI not found in PATH. Install Claude Code (>= 2.1.287) or pass --skip-plugin."
  info "Detected Claude Code: $("$CLAUDE_BIN" --version 2>/dev/null || echo unknown)"
fi

info "Install dir : $INSTALL_DIR"
info "Node.js     : $NODE_BIN ($("$NODE_BIN" -v))"
info "Model quant : HY-MT1.5-1.8B-$QUANT (CPU-only, $THREADS threads, 0 MiB GPU VRAM)"
info "Ports       : bridge=127.0.0.1:$BRIDGE_PORT, llama-server=127.0.0.1:$LLAMA_PORT"

# ------------------------------------------------------------------------------
# 2. Copy bridge and plugin files
# ------------------------------------------------------------------------------
mkdir -p "$INSTALL_DIR/bridge" "$INSTALL_DIR/plugin" "$INSTALL_DIR/llama-bin" "$INSTALL_DIR/models"
cp -r "$SCRIPT_DIR/bridge/." "$INSTALL_DIR/bridge/"
cp -r "$SCRIPT_DIR/plugin/." "$INSTALL_DIR/plugin/"
chmod +x "$INSTALL_DIR/bridge/server.mjs" "$INSTALL_DIR/bridge/test_bridge.mjs"

# ------------------------------------------------------------------------------
# 3. Install or compile pure-CPU llama-server (zero CUDA)
# ------------------------------------------------------------------------------
SERVER_BIN="$INSTALL_DIR/llama-bin/llama-server"

server_works() {
  [ -x "$SERVER_BIN" ] && CUDA_VISIBLE_DEVICES="" "$SERVER_BIN" --version >/dev/null 2>&1
}

if server_works; then
  ok "Existing pure-CPU llama-server is ready."
else
  ARCH="$(uname -m)"
  OS="$(uname -s)"
  if [ "$OS" = "Linux" ] && [ "$ARCH" = "x86_64" ]; then
    info "Trying prebuilt llama.cpp ubuntu-x64 release..."
    PREBUILT_URL="$(curl -fsSL "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=1" \
      | "$NODE_BIN" -e '
        const data = JSON.parse(require("fs").readFileSync(0,"utf8"));
        const assets = (data[0] && data[0].assets) || [];
        const hit = assets.find(a => a.name.includes("ubuntu-x64") && !/vulkan|rocm|sycl|cuda/i.test(a.name) && a.name.endsWith(".tar.gz"));
        if (hit) console.log(hit.browser_download_url);
      ' || true)"
    if [ -n "$PREBUILT_URL" ]; then
      TMP_TGZ="$(mktemp /tmp/llama-prebuilt-XXXXXX.tar.gz)"
      TMP_DIR="$(mktemp -d /tmp/llama-extract-XXXXXX)"
      if curl -fL --retry 3 -o "$TMP_TGZ" "$PREBUILT_URL"; then
        tar -xzf "$TMP_TGZ" -C "$TMP_DIR"
        FOUND_BIN="$(find "$TMP_DIR" -name llama-server -type f | head -n 1 || true)"
        if [ -n "$FOUND_BIN" ]; then
          cp -a "$(dirname "$FOUND_BIN")/." "$INSTALL_DIR/llama-bin/"
          chmod +x "$SERVER_BIN"
        fi
      fi
      rm -rf "$TMP_TGZ" "$TMP_DIR"
    fi
  fi

  if ! server_works; then
    warn "Prebuilt binary unavailable or incompatible (e.g., older GLIBC/OpenSSL). Compiling pure-CPU llama-server..."
    command -v git >/dev/null 2>&1 || err "git is required to compile llama.cpp."
    command -v cmake >/dev/null 2>&1 || err "cmake is required to compile llama.cpp."

    CC_BIN=""
    CXX_BIN=""
    for pair in "gcc-13:g++-13" "gcc-12:g++-12" "gcc-11:g++-11" "gcc-10:g++-10" "gcc-9:g++-9" "gcc-8:g++-8" "clang:clang++" "gcc:g++"; do
      c="${pair%%:*}"
      x="${pair##*:}"
      if command -v "$c" >/dev/null 2>&1 && command -v "$x" >/dev/null 2>&1; then
        CC_BIN="$(command -v "$c")"
        CXX_BIN="$(command -v "$x")"
        break
      fi
    done
    [ -n "$CXX_BIN" ] || err "A C++ compiler (g++ or clang++) is required to build llama-server."
    info "Building with CC=$CC_BIN CXX=$CXX_BIN (-DGGML_CUDA=OFF -DGGML_NATIVE=ON)..."

    EXTRA_CMAKE_FLAGS=()
    CXX_VER="$("$CXX_BIN" -dumpversion 2>/dev/null || echo "")"
    if [[ "$CXX_VER" == 7* ]]; then
      EXTRA_CMAKE_FLAGS+=("-DCMAKE_CXX_FLAGS=-D_mm256_set_m128i(hi,lo)=_mm256_insertf128_si256(_mm256_castsi128_si256(lo),(hi),1)")
    fi

    SRC_DIR="$(mktemp -d /tmp/llama-src-XXXXXX)"
    trap 'rm -rf "$SRC_DIR"' EXIT
    git clone --depth 1 https://github.com/ggml-org/llama.cpp.git "$SRC_DIR"
    cmake -B "$SRC_DIR/build" -S "$SRC_DIR" \
      -DCMAKE_C_COMPILER="$CC_BIN" \
      -DCMAKE_CXX_COMPILER="$CXX_BIN" \
      -DCMAKE_BUILD_TYPE=Release \
      -DGGML_CUDA=OFF \
      -DGGML_VULKAN=OFF \
      -DGGML_NATIVE=ON \
      -DBUILD_SHARED_LIBS=OFF \
      -DLLAMA_BUILD_TESTS=OFF \
      -DLLAMA_BUILD_EXAMPLES=OFF \
      -DLLAMA_BUILD_SERVER=ON \
      -DLLAMA_CURL=OFF \
      -DLLAMA_OPENSSL=OFF \
      "${EXTRA_CMAKE_FLAGS[@]}"
    BUILD_JOBS=$(( NPROC > 12 ? 12 : NPROC ))
    cmake --build "$SRC_DIR/build" --target llama-server -j "$BUILD_JOBS"
    rm -rf "$INSTALL_DIR/llama-bin"
    mkdir -p "$INSTALL_DIR/llama-bin"
    cp "$SRC_DIR/build/bin/llama-server" "$SERVER_BIN"
    chmod +x "$SERVER_BIN"
    rm -rf "$SRC_DIR"
    trap - EXIT
    server_works || err "Compiled llama-server failed sanity check."
    ok "Compiled pure-CPU llama-server successfully."
  else
    ok "Prebuilt llama-server works on this system."
  fi
fi

# ------------------------------------------------------------------------------
# 4. Download HY-MT1.5-1.8B GGUF model (resumable)
# ------------------------------------------------------------------------------
MODEL_FILE="HY-MT1.5-1.8B-${QUANT}.gguf"
MODEL_PATH="$INSTALL_DIR/models/$MODEL_FILE"
MODEL_URL="${HF_ENDPOINT}/tencent/HY-MT1.5-1.8B-GGUF/resolve/main/${MODEL_FILE}"

if [ -f "$MODEL_PATH" ] && [ "$(wc -c < "$MODEL_PATH")" -gt 900000000 ]; then
  ok "Model already exists: $MODEL_PATH"
else
  info "Downloading $MODEL_FILE from $MODEL_URL ..."
  curl -fL -C - --retry 5 -o "${MODEL_PATH}.part" "$MODEL_URL"
  mv "${MODEL_PATH}.part" "$MODEL_PATH"
  ok "Model downloaded: $MODEL_PATH"
fi

# ------------------------------------------------------------------------------
# 5. Generate helper start/stop scripts & systemd --user services
# ------------------------------------------------------------------------------
cat > "$INSTALL_DIR/start.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$INSTALL_DIR/logs"
if ! curl -sf "http://127.0.0.1:${LLAMA_PORT}/health" >/dev/null 2>&1; then
  CUDA_VISIBLE_DEVICES="" nohup "$SERVER_BIN" \\
    --host 127.0.0.1 --port ${LLAMA_PORT} -m "$MODEL_PATH" \\
    -ngl 0 -t ${THREADS} -c 4096 --parallel 2 --cont-batching --no-webui \\
    >"$INSTALL_DIR/logs/hy-mt-cpu.log" 2>&1 &
  echo \$! > "$INSTALL_DIR/hy-mt-cpu.pid"
fi
if ! curl -sf "http://127.0.0.1:${BRIDGE_PORT}/health" >/dev/null 2>&1; then
  TRANSLATE_BRIDGE_HOST=127.0.0.1 TRANSLATE_BRIDGE_PORT=${BRIDGE_PORT} HYMT_SERVER_URL="http://127.0.0.1:${LLAMA_PORT}" \\
    nohup "$NODE_BIN" "$INSTALL_DIR/bridge/server.mjs" \\
    >"$INSTALL_DIR/logs/translate-bridge.log" 2>&1 &
  echo \$! > "$INSTALL_DIR/translate-bridge.pid"
fi
EOF

cat > "$INSTALL_DIR/stop.sh" <<EOF
#!/usr/bin/env bash
for f in "$INSTALL_DIR/translate-bridge.pid" "$INSTALL_DIR/hy-mt-cpu.pid"; do
  if [ -f "\$f" ]; then
    kill "\$(cat "\$f")" 2>/dev/null || true
    rm -f "\$f"
  fi
done
EOF
chmod +x "$INSTALL_DIR/start.sh" "$INSTALL_DIR/stop.sh"

render_template() {
  local src="$1" dst="$2"
  "$NODE_BIN" -e '
    const fs = require("fs");
    let s = fs.readFileSync(process.argv[1], "utf8");
    const map = {
      "{{INSTALL_DIR}}": process.argv[3],
      "{{NODE_BIN}}": process.argv[4],
      "{{MODEL_PATH}}": process.argv[5],
      "{{THREADS}}": process.argv[6],
      "{{BRIDGE_PORT}}": process.argv[7],
      "{{LLAMA_PORT}}": process.argv[8],
    };
    for (const [k, v] of Object.entries(map)) s = s.split(k).join(v);
    fs.writeFileSync(process.argv[2], s, "utf8");
  ' "$src" "$dst" "$INSTALL_DIR" "$NODE_BIN" "$MODEL_PATH" "$THREADS" "$BRIDGE_PORT" "$LLAMA_PORT"
}

USE_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && systemctl --user list-units >/dev/null 2>&1; then
  USE_SYSTEMD=1
  SVC_DIR="$HOME/.config/systemd/user"
  mkdir -p "$SVC_DIR"
  render_template "$INSTALL_DIR/bridge/claude-hy-mt-cpu.service.template" "$SVC_DIR/claude-hy-mt-cpu.service"
  render_template "$INSTALL_DIR/bridge/claude-translate-bridge.service.template" "$SVC_DIR/claude-translate-bridge.service"
  systemctl --user daemon-reload
  systemctl --user enable claude-hy-mt-cpu.service claude-translate-bridge.service
  systemctl --user restart claude-hy-mt-cpu.service
  systemctl --user restart claude-translate-bridge.service
  ok "Enabled and started systemd --user services."
else
  warn "systemd --user is not available in this session; starting background services via start.sh..."
  bash "$INSTALL_DIR/start.sh"
fi

# ------------------------------------------------------------------------------
# 6. Wait for health & run automated integration test
# ------------------------------------------------------------------------------
info "Waiting for local HY-MT1.5-1.8B server on 127.0.0.1:${LLAMA_PORT}..."
READY=0
for _ in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:${LLAMA_PORT}/health" | grep -q '"ok"'; then
    READY=1
    break
  fi
  sleep 1
done
[ "$READY" -eq 1 ] || err "HY-MT1.5 server did not become ready in 30s."
ok "Local HY-MT1.5-1.8B CPU engine is ready (0 MiB GPU VRAM)."

sleep 1
curl -sf "http://127.0.0.1:${BRIDGE_PORT}/health" >/dev/null || err "Bridge server failed to start on 127.0.0.1:${BRIDGE_PORT}."
ok "Local OpenAI translation bridge is ready at http://127.0.0.1:${BRIDGE_PORT}/v1."

info "Running bridge self-test..."
BRIDGE_URL="http://127.0.0.1:${BRIDGE_PORT}/v1" "$NODE_BIN" "$INSTALL_DIR/bridge/test_bridge.mjs"

# ------------------------------------------------------------------------------
# 7. Install hardened Claude Code Mod plugin
# ------------------------------------------------------------------------------
if [ "$SKIP_PLUGIN" -eq 0 ]; then
  info "Installing hardened translate-bridge plugin into Claude Code..."
  "$CLAUDE_BIN" plugin install translate-bridge \
    --marketplace "$INSTALL_DIR/plugin" \
    --config language="Simplified Chinese" \
    --config baseUrl="http://127.0.0.1:${BRIDGE_PORT}/v1" \
    --config model="free-translate" \
    --config apiKey="local-free-bridge" \
    -y
  ok "Claude Code plugin installed."
fi

cat <<EOF

========================================================================
 Installation Complete!
========================================================================
 1. Start (or restart) Claude Code:
      claude
    Or inside an open session, run:
      /reload-plugins

 2. Recommended commands inside Claude Code:
      /translate status             # Check active bridge status
      /translate translation-first  # Show Simplified Chinese on top
      /translate only               # Show Simplified Chinese only
      /translate off / on           # Pause or resume anytime

 3. Service management:
EOF
if [ "$USE_SYSTEMD" -eq 1 ]; then
  cat <<EOF
      systemctl --user status claude-hy-mt-cpu.service claude-translate-bridge.service
      curl -s http://127.0.0.1:${BRIDGE_PORT}/health
EOF
else
  cat <<EOF
      bash "$INSTALL_DIR/start.sh"
      bash "$INSTALL_DIR/stop.sh"
      curl -s http://127.0.0.1:${BRIDGE_PORT}/health
EOF
fi
echo "========================================================================"
