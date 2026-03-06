#!/usr/bin/env bash
# deploy-pages.sh — build, deploy Pages, then re-patch all bindings
# Usage: ./deploy-pages.sh
# Requires: CLOUDFLARE_API_TOKEN env var OR uses the hardcoded token below

set -e

ACCOUNT_ID="7d24e6884b8a5d15aaebe3d780fd768e"
PROJECT_NAME="smart-meeting-scheduler"
OAUTH_KV_ID="48141728a4e744b3af57f69363135967"
GOOGLE_CLIENT_ID="1081685803434-sruh12ctf7tn6lgobf15eotugnlcbgdv.apps.googleusercontent.com"
API_TOKEN="${CLOUDFLARE_API_TOKEN:-OAJ0EqHKwzMnHmjckzP27N1XS3TmTZrIKn653Eoh}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLIENT_DIR="$SCRIPT_DIR/client"

# Read GOOGLE_CLIENT_SECRET from server/.env
GOOGLE_CLIENT_SECRET=$(python3 -c "
with open('$SCRIPT_DIR/server/.env') as f:
    for line in f:
        if line.strip().startswith('GOOGLE_CLIENT_SECRET='):
            val = line.strip().split('=',1)[1].strip('\"').strip(\"'\")
            print(val)
            break
")

if [ -z "$GOOGLE_CLIENT_SECRET" ]; then
  echo "ERROR: Could not read GOOGLE_CLIENT_SECRET from server/.env"
  exit 1
fi

echo "==> Building client..."
cd "$CLIENT_DIR"
npm run build

echo "==> Deploying to Cloudflare Pages..."
CLOUDFLARE_API_TOKEN="$API_TOKEN" node - << EOF
const { unstable_pages } = require('/Users/ighai/.npm/_npx/cc252abf1daf2f32/node_modules/wrangler/wrangler-dist/cli.js');
process.env.CLOUDFLARE_API_TOKEN = '$API_TOKEN';
unstable_pages.deploy({
  directory: '$CLIENT_DIR/dist',
  accountId: '$ACCOUNT_ID',
  projectName: '$PROJECT_NAME',
  branch: 'main',
  bundle: true,
}).then(d => console.log('Deployed:', d.url)).catch(err => { console.error(err.message); process.exit(1); });
EOF

echo "==> Re-patching Pages bindings (deploy wipes them)..."
PAYLOAD=$(python3 -c "
import json
cfg = {
  'env_vars': {
    'GOOGLE_CLIENT_ID': {'value': '$GOOGLE_CLIENT_ID'},
    'GOOGLE_CLIENT_SECRET': {'value': '$GOOGLE_CLIENT_SECRET', 'type': 'secret_text'}
  },
  'kv_namespaces': {
    'OAUTH_KV': {'namespace_id': '$OAUTH_KV_ID'}
  },
  'services': {
    'WORKER': {'service': '$PROJECT_NAME', 'environment': 'production'}
  }
}
print(json.dumps({'deployment_configs': {'production': cfg, 'preview': cfg}}))
")

RESULT=$(curl -s -X PATCH \
  "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/pages/projects/$PROJECT_NAME" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD")

SUCCESS=$(echo "$RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin).get('success'))")
if [ "$SUCCESS" = "True" ]; then
  echo "==> Bindings patched: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OAUTH_KV, WORKER"
else
  echo "ERROR patching bindings:"
  echo "$RESULT" | python3 -c "import json,sys; [print(e) for e in json.load(sys.stdin).get('errors',[])]"
  exit 1
fi

echo "==> Done. Visit https://smart-meeting-scheduler.pages.dev"
