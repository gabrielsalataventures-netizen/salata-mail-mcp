#!/usr/bin/env bash
# Update the connector that's already online. Run from this folder:  bash scripts/update.sh
# It keeps your existing secrets and sign-in storage, so Claude and Grok stay connected.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v node >/dev/null || { echo "Node.js isn't installed. Get the LTS version from nodejs.org, then run this again."; exit 1; }

echo "== 1/4 Installing the connector's packages"
npm install --no-fund --no-audit

echo "== 2/4 Checking your Cloudflare sign-in"
if npx wrangler whoami 2>&1 | grep -qi "not authenticated"; then
  npx wrangler login
fi

if grep -q REPLACE_WITH_KV_NAMESPACE_ID wrangler.jsonc; then
  echo "== 3/4 Finding the storage your connector already uses"
  id="$(npx wrangler kv namespace list 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const start = s.search(/\[\s*(\{|\])/);
      let list = [];
      try { list = JSON.parse(s.slice(start)); } catch {}
      const hits = list.filter((n) => n.title === "OAUTH_KV" || /-OAUTH_KV$/.test(n.title));
      const exact = hits.filter((n) => n.title === "OAUTH_KV" || n.title === "salata-mail-mcp-OAUTH_KV");
      const pick = exact.length === 1 ? exact[0] : hits.length === 1 ? hits[0] : null;
      if (pick) process.stdout.write(pick.id);
    });')"
  if [ -z "$id" ]; then
    echo "Couldn't pick out the storage automatically. Open the wrangler.jsonc from your first setup folder,"
    echo "copy the id next to OAUTH_KV into this folder's wrangler.jsonc in place of REPLACE_WITH_KV_NAMESPACE_ID,"
    echo "then run this again."
    exit 1
  fi
  sed -i '' "s/REPLACE_WITH_KV_NAMESPACE_ID/$id/" wrangler.jsonc 2>/dev/null || sed -i "s/REPLACE_WITH_KV_NAMESPACE_ID/$id/" wrangler.jsonc
  echo "Using storage $id"
else
  echo "== 3/4 Storage already set in wrangler.jsonc"
fi

echo "== 4/4 Putting the new version online"
npx wrangler deploy

echo
echo "Done. Your connector address hasn't changed, and your secrets are the same as before."
echo "OAuth sign-in storage is unchanged. Version 4 caches recent folder headers in that same"
echo "storage under mail-cache:v4: keys (or in MAIL_CACHE if you added that optional binding)."
echo "No new secrets are required. You can add more accounts with: bash scripts/add-account.sh"
