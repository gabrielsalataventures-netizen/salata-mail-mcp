#!/usr/bin/env bash
# Remove an account you added with add-account.sh. Run from this folder:  bash scripts/remove-account.sh gmail
set -euo pipefail
cd "$(dirname "$0")/.."
id="${1:-}"
[[ "$id" =~ ^[A-Za-z0-9_]{1,40}$ ]] || { echo "Usage: bash scripts/remove-account.sh <short name>"; npx wrangler secret list 2>/dev/null | grep -o '"ACCOUNT_[A-Z0-9_]*"' | tr -d '"' | sed 's/^ACCOUNT_/  /' | tr '[:upper:]' '[:lower:]' || true; exit 1; }
npx wrangler secret delete "ACCOUNT_$(printf '%s' "$id" | tr '[:lower:]' '[:upper:]')"
echo "Removed. The connector no longer reaches that account."
