#!/usr/bin/env bash
# One-time setup on your Mac. Run from this folder:  bash scripts/setup.sh
# You'll type your secrets into hidden prompts here. Nothing is saved in this folder.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v node >/dev/null || { echo "Node.js isn't installed. Get the LTS version from nodejs.org, then run this again."; exit 1; }

echo "== 1/5 Installing the connector's packages"
npm install --no-fund --no-audit

echo "== 2/5 Signing in to Cloudflare (a browser window opens)"
npx wrangler login

if grep -q REPLACE_WITH_KV_NAMESPACE_ID wrangler.jsonc; then
  echo "== 3/5 Creating storage for sign-in tokens"
  out="$(npx wrangler kv namespace create OAUTH_KV 2>&1)"
  echo "$out"
  id="$(printf '%s' "$out" | grep -oE '[0-9a-f]{32}' | head -1)"
  [ -n "$id" ] || { echo "Couldn't read the storage id above. Paste it into wrangler.jsonc by hand, then run this again."; exit 1; }
  sed -i '' "s/REPLACE_WITH_KV_NAMESPACE_ID/$id/" wrangler.jsonc 2>/dev/null || sed -i "s/REPLACE_WITH_KV_NAMESPACE_ID/$id/" wrangler.jsonc
else
  echo "== 3/5 Storage already set up"
fi

echo "== 4/5 Saving your secrets in Cloudflare (typing is hidden)"
echo "First: your iCloud Mail username, the part before @icloud.com of your iCloud Mail address."
echo "(If the connector later says iCloud refused the sign-in, run: npx wrangler secret put ICLOUD_USERNAME and enter the full address instead.)"
npx wrangler secret put ICLOUD_USERNAME
echo "Next: the app-specific password you made at account.apple.com."
npx wrangler secret put ICLOUD_APP_PASSWORD
echo "Last: an owner passphrase you'll type when Claude or Grok connects (12+ characters, not your Apple password)."
npx wrangler secret put OWNER_PASSPHRASE

echo "== 5/5 Putting the connector online"
npx wrangler deploy

echo
echo "Done. Your connector address is the https://...workers.dev address above, with /mcp at the end."
echo "Add it in Claude: Customize > Connectors > Add custom connector."
