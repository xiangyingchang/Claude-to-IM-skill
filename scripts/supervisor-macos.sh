#!/usr/bin/env bash
# macOS supervisor — launchd-based process management.
# Sourced by daemon.sh; expects CTI_HOME, SKILL_DIR, PID_FILE, STATUS_FILE, LOG_FILE.

LAUNCHD_LABEL="com.claude-to-im.bridge"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_FILE="$PLIST_DIR/$LAUNCHD_LABEL.plist"

# ── launchd helpers ──

# Collect env vars that should be forwarded into the plist.
# We honour clean_env() logic by reading *after* clean_env runs.
build_env_dict() {
  local indent="            "
  local dict=""

  # Always forward basics
  for var in HOME PATH USER SHELL LANG TMPDIR; do
    local val="${!var:-}"
    [ -z "$val" ] && continue
    dict+="${indent}<key>${var}</key>\n${indent}<string>${val}</string>\n"
  done

  # Forward CTI_* vars
  while IFS='=' read -r name val; do
    case "$name" in CTI_*)
      dict+="${indent}<key>${name}</key>\n${indent}<string>${val}</string>\n"
      ;; esac
  done < <(env)

  # Forward runtime-specific API keys
  local runtime
  runtime=$(grep "^CTI_RUNTIME=" "$CTI_HOME/config.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d "'" | tr -d '"' || true)
  runtime="${runtime:-claude}"

  case "$runtime" in
    codex|auto)
      for var in OPENAI_API_KEY CODEX_API_KEY CTI_CODEX_API_KEY CTI_CODEX_BASE_URL; do
        local val="${!var:-}"
        [ -z "$val" ] && continue
        dict+="${indent}<key>${var}</key>\n${indent}<string>${val}</string>\n"
      done
      ;;
  esac
  case "$runtime" in
    claude|auto)
      # Auto-forward all ANTHROPIC_* env vars (sourced from config.env by daemon.sh).
      # Third-party API providers need these to reach the CLI subprocess.
      while IFS='=' read -r name val; do
        case "$name" in ANTHROPIC_*)
          dict+="${indent}<key>${name}</key>\n${indent}<string>${val}</string>\n"
          ;; esac
      done < <(env)
      ;;
  esac
  case "$runtime" in
    pi|auto)
      # Forward PI_* vars + common provider API keys so pi can reach its provider.
      for var in PI_CODING_AGENT_DIR PI_CODING_AGENT_SESSION_DIR PI_PACKAGE_DIR \
                 DEEPSEEK_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN \
                 OPENAI_API_KEY GOOGLE_API_KEY GEMINI_API_KEY MISTRAL_API_KEY \
                 GROQ_API_KEY OPENROUTER_API_KEY XAI_API_KEY; do
        local val="${!var:-}"
        [ -z "$val" ] && continue
        dict+="${indent}<key>${var}</key>\n${indent}<string>${val}</string>\n"
      done
      # Forward all ANTHROPIC_* vars (base URL + auth for anthropic-compatible
      # providers like DeepSeek) — pi needs ANTHROPIC_BASE_URL to reach them.
      while IFS='=' read -r name val; do
        case "$name" in
          ANTHROPIC_*)
            [ -n "$val" ] || continue
            dict+="${indent}<key>${name}</key>\n${indent}<string>${val}</string>\n"
            ;;
        esac
      done < <(env)
      # Also forward any PI_* / *_API_KEY vars present in the environment.
      while IFS='=' read -r name val; do
        case "$name" in
          PI_*|*_API_KEY)
            [ -n "$val" ] || continue
            dict+="${indent}<key>${name}</key>\n${indent}<string>${val}</string>\n"
            ;;
        esac
      done < <(env)
      ;;
  esac

  echo -e "$dict"
}

generate_plist() {
  local node_path
  node_path=$(command -v node)

  # Create wrapper script ONLY if it doesn't already exist.
  # The wrapper handles env -i + config.env sourcing; overwriting it
  # would destroy the user's customisations (CodeBuddy gateway, etc.).
  local wrapper="${CTI_HOME}/start-bridge.sh"
  if [ ! -f "$wrapper" ]; then
    cat > "$wrapper" <<'WRAPPER'
#!/bin/bash
export HOME="/Users/haoshifasheng"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.npm-global/bin"
export LANG="zh_CN.UTF-8"
WRAPPER
    echo "cd \"${SKILL_DIR}\"" >> "$wrapper"
    echo "exec \"${node_path}\" \"${SKILL_DIR}/dist/daemon.mjs\"" >> "$wrapper"
    chmod +x "$wrapper"
  fi

  mkdir -p "$PLIST_DIR"

  # EnvironmentVariables intentionally omitted — start-bridge.sh sources
  # config.env directly (single source of truth) and uses env -i to avoid
  # plist-injected vars conflicting with daemon.mjs's own config parser.
  cat > "$PLIST_FILE" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>

    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${wrapper}</string>
    </array>

    <key>WorkingDirectory</key>
    <string>${SKILL_DIR}</string>

    <key>StandardOutPath</key>
    <string>${LOG_FILE}</string>
    <key>StandardErrorPath</key>
    <string>${LOG_FILE}</string>

    <key>RunAtLoad</key>
    <true/>

    <key>KeepAlive</key>
    <true/>

    <key>ThrottleInterval</key>
    <integer>30</integer>
</dict>
</plist>
PLIST
}

# ── Public interface (called by daemon.sh) ──

supervisor_start() {
  launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null || true
  generate_plist
  launchctl bootstrap "gui/$(id -u)" "$PLIST_FILE"
  # NOTE: Do NOT use `kickstart -k` here.
  # bootstrap + RunAtLoad:true already starts the process.
  # Adding kickstart -k causes a race with KeepAlive:true —
  # kickstart kills the RunAtLoad process, KeepAlive respawns it,
  # AND kickstart spawns its own → two bridge instances → Telegram 409 Conflict.
}

supervisor_stop() {
  launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null || true
  rm -f "$PID_FILE"
}

supervisor_is_managed() {
  launchctl print "gui/$(id -u)/$LAUNCHD_LABEL" &>/dev/null
}

supervisor_status_extra() {
  if supervisor_is_managed; then
    echo "Bridge is registered with launchd ($LAUNCHD_LABEL)"
    # Extract PID from launchctl as the authoritative source
    local lc_pid
    lc_pid=$(launchctl print "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null | grep -m1 'pid = ' | sed 's/.*pid = //' | tr -d ' ')
    if [ -n "$lc_pid" ] && [ "$lc_pid" != "0" ] && [ "$lc_pid" != "-" ]; then
      echo "launchd reports PID: $lc_pid"
    fi
  fi
}

# Override: on macOS, check launchctl first, then fall back to PID file
supervisor_is_running() {
  # Primary: launchctl knows the process
  if supervisor_is_managed; then
    local lc_pid
    lc_pid=$(launchctl print "gui/$(id -u)/$LAUNCHD_LABEL" 2>/dev/null | grep -m1 'pid = ' | sed 's/.*pid = //' | tr -d ' ')
    if [ -n "$lc_pid" ] && [ "$lc_pid" != "0" ] && [ "$lc_pid" != "-" ]; then
      return 0
    fi
  fi
  # Fallback: PID file
  local pid
  pid=$(read_pid)
  pid_alive "$pid"
}
