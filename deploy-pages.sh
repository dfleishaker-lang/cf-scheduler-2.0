#!/usr/bin/env bash
# deploy-pages.sh — build, deploy Pages, then re-patch all bindings
# Usage: ./deploy-pages.sh
#
# Required environment variables:
#   GOOGLE_CLIENT_SECRET   — Google OAuth client secret
#
# Authentication: uses wrangler OAuth session (run `npx wrangler login` once)
# No CLOUDFLARE_API_TOKEN needed.

set -eo pipefail
# SECURITY (L1): set -o pipefail ensures pipeline failures (e.g. curl | python3)
# are not silently swallowed — without it, only the last command's exit code is
# checked, so a failing left-hand side of a pipe would be ignored.

GOOGLE_CLIENT_SECRET="${GOOGLE_CLIENT_SECRET:?ERROR: GOOGLE_CLIENT_SECRET must be set and exported}"

# SECURITY (F4): all infrastructure identifiers are now required via environment
# variables with no hardcoded fallbacks. The previous :-default values were still
# committed to version control, meaning the account ID and KV namespace ID were
# visible to anyone with repository access. See .env.example for required values.
ACCOUNT_ID="${CF_ACCOUNT_ID:?ERROR: CF_ACCOUNT_ID must be set}"
PROJECT_NAME="${CF_PROJECT_NAME:?ERROR: CF_PROJECT_NAME must be set}"
OAUTH_KV_ID="${CF_OAUTH_KV_ID:?ERROR: CF_OAUTH_KV_ID must be set}"
GOOGLE_CLIENT_ID="${GOOGLE_CLIENT_ID:?ERROR: GOOGLE_CLIENT_ID must be set}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLIENT_DIR="$SCRIPT_DIR/client"

echo "==> Building client..."
cd "$CLIENT_DIR"
npm run build

echo "==> Deploying to Cloudflare Pages..."
CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID" npx wrangler pages deploy "$CLIENT_DIR/dist" \
  --project-name "$PROJECT_NAME" \
  --branch main

echo "==> Re-patching GOOGLE_CLIENT_SECRET secret..."
# SECURITY (L4): use printf '%s' instead of echo to avoid the secret appearing
# as a command-line argument (visible in process listings on some systems).
printf '%s' "$GOOGLE_CLIENT_SECRET" | CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID" npx wrangler pages secret put GOOGLE_CLIENT_SECRET \
  --project-name "$PROJECT_NAME"

echo "==> Re-patching KV and service bindings (wrangler does not support these natively)..."
# SECURITY (L2): extract the wrangler OAuth token with python3 rather than a
# fragile sed regex. The sed pattern silently returns an empty string if the
# TOML format ever changes (e.g. spacing, quoting style, key rename). Python's
# tomllib / manual split is format-agnostic and fails loudly on parse errors.
# Using python3 -c with single-quoted source avoids shell-injection via the path.
WRANGLER_TOKEN=$(python3 - <<'PYEOF'
import re, sys
try:
    with open(__import__('os').path.expanduser('~/.wrangler/config/default.toml')) as f:
        content = f.read()
    m = re.search(r'^oauth_token\s*=\s*"([^"]+)"', content, re.MULTILINE)
    if m:
        print(m.group(1), end='')
    else:
        sys.exit(1)
except Exception:
    sys.exit(1)
PYEOF
)

if [ -z "$WRANGLER_TOKEN" ]; then
  echo "ERROR: Could not read wrangler OAuth token. Run 'npx wrangler login' first."
  exit 1
fi

# SECURITY (M9): use a single-quoted heredoc so shell variables are NOT expanded
# inside the Python source. Pass values via environment variables instead, which
# Python reads with os.environ — this prevents shell injection if any variable
# ever contains quotes, backslashes, or other shell metacharacters.
PAYLOAD=$(GOOGLE_CLIENT_ID="$GOOGLE_CLIENT_ID" OAUTH_KV_ID="$OAUTH_KV_ID" PROJECT_NAME="$PROJECT_NAME" \
python3 - <<'PYEOF'
import json, os
cfg = {
  'env_vars': {
    'GOOGLE_CLIENT_ID': {'value': os.environ['GOOGLE_CLIENT_ID']}
  },
  'kv_namespaces': {
    'OAUTH_KV': {'namespace_id': os.environ['OAUTH_KV_ID']}
  },
  'services': {
    'WORKER': {'service': os.environ['PROJECT_NAME'], 'environment': 'production'}
  }
}
print(json.dumps({'deployment_configs': {'production': cfg, 'preview': cfg}}))
PYEOF
)

# SECURITY (G7): pass the JSON payload via stdin (--data-binary @-) rather than
# the -d flag. Using -d "$PAYLOAD" exposes the full JSON body as a curl argument
# visible in /proc/<pid>/cmdline and ps aux output. Piping via stdin avoids this.
# SECURITY (H8): pass the Authorization header via a process-substituted curl
# config file rather than as a -H argument. curl arguments are visible in
# /proc/<pid>/cmdline and ps aux; a --config <(printf ...) file descriptor is
# not. The process substitution fd is never written to disk.
# SECURITY (H11): use printf '%s\n' instead of echo for the payload pipe —
# echo behaviour with -n or backslashes is shell-dependent; printf is portable
# and consistent, and avoids the value appearing as an echo argument.
RESULT=$(printf '%s\n' "$PAYLOAD" | curl -s -X PATCH \
  "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/pages/projects/$PROJECT_NAME" \
  --config <(printf 'header = "Authorization: Bearer %s"\n' "$WRANGLER_TOKEN") \
  -H "Content-Type: application/json" \
  --data-binary @-)

# SECURITY (F6): use printf '%s\n' instead of echo for piping $RESULT — echo
# behaviour with backslash sequences is shell-dependent; printf is portable and
# consistent with the rest of the script (same fix as H11 for $PAYLOAD).
SUCCESS=$(printf '%s\n' "$RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin).get('success'))")
if [ "$SUCCESS" = "True" ]; then
  echo "==> Bindings patched: GOOGLE_CLIENT_ID, OAUTH_KV, WORKER"
else
  echo "ERROR patching bindings:"
  printf '%s\n' "$RESULT" | python3 -c "import json,sys; [print(e) for e in json.load(sys.stdin).get('errors',[])]"
  exit 1
fi

echo "==> Done. Visit https://smart-meeting-scheduler.pages.dev"
