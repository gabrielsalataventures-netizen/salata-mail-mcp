#!/usr/bin/env bash
# Add another mail account to the connector. Run from this folder:  bash scripts/add-account.sh
# The password is typed into a hidden prompt and goes straight to Cloudflare as a secret.
# Nothing is saved in this folder. Run it once per account.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v node >/dev/null || { echo "Node.js isn't installed. Get the LTS version from nodejs.org, then run this again."; exit 1; }
[ -d node_modules ] || npm install --no-fund --no-audit

cat <<'MENU'
Which kind of account?
  1) Gmail
  2) iCloud (also: your personal iCloud mail, if the main account only shows business mail)
  3) Yahoo
  4) AOL
  5) Fastmail
  6) Another IMAP mail service
  7) Outlook, Hotmail or Microsoft 365
MENU
read -rp "Number: " choice
case "$choice" in
  1) provider=gmail
     help="Gmail needs an app password: turn on 2-Step Verification, then make one at https://myaccount.google.com/apppasswords (Google Workspace admins can switch app passwords off)." ;;
  2) provider=icloud
     help="iCloud needs an app-specific password from https://account.apple.com (Sign-In and Security, App-Specific Passwords). You can reuse the one the connector already has." ;;
  3) provider=yahoo
     help="Yahoo needs an app password: https://login.yahoo.com/account/security, then Generate app password." ;;
  4) provider=aol
     help="AOL needs an app password: https://login.aol.com/account/security, then Generate app password." ;;
  5) provider=fastmail
     help="Fastmail needs an app password: Settings, Privacy & Security, App passwords (choose IMAP and SMTP)." ;;
  6) provider=imap
     help="Use the password your mail service gives for mail apps (often called an app password)." ;;
  7) echo
     echo "Outlook, Hotmail and Microsoft 365 only let apps sign in through Microsoft's own sign-in (OAuth),"
     echo "not with a password, so the connector can't add them yet."
     exit 1 ;;
  *) echo "Pick a number from 1 to 7."; exit 1 ;;
esac

read -rp "Email address: " email
[[ "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || { echo "That doesn't look like an email address."; exit 1; }
read -rp "Short name for this account, letters and numbers only (for example gmail): " id
[[ "$id" =~ ^[A-Za-z0-9_]{1,40}$ ]] || { echo "Use only letters, numbers or _ (up to 40)."; exit 1; }
ID="$(printf '%s' "$id" | tr '[:lower:]' '[:upper:]')"
read -rp "Label the AI will see [$email]: " label
read -rp "Allow sending from this account? [Y/n]: " send
read -rp "Only show mail to or from one domain? Type it (for example mycompany.com) or press Enter for all mail: " only_domain

imap_host=""; imap_port=""; smtp_host=""; smtp_port=""; sent_folder=""
if [ "$provider" = imap ]; then
  read -rp "IMAP server (for example imap.example.com): " imap_host
  read -rp "IMAP port [993]: " imap_port
  if [[ ! "$send" =~ ^[Nn] ]]; then
    read -rp "SMTP server (for example smtp.example.com): " smtp_host
    read -rp "SMTP port, 587 or 465 [587]: " smtp_port
    read -rp "Folder that keeps sent mail [Sent]: " sent_folder
  fi
fi

echo
echo "$help"
read -rsp "Password for $email (typing is hidden): " pw
echo
[ -n "$pw" ] || { echo "No password typed, nothing saved."; exit 1; }

# The password travels on stdin only (never on a command line), into Cloudflare's secret store.
printf '%s' "$pw" | P="$provider" E="$email" L="$label" S="$send" D="$only_domain" \
  IH="$imap_host" IP="$imap_port" SH="$smtp_host" SP="$smtp_port" SF="$sent_folder" node -e '
let pw = ""; process.stdin.on("data", (d) => (pw += d)).on("end", () => {
  const e = process.env, o = { provider: e.P, email: e.E, password: pw };
  if (e.L) o.label = e.L;
  if (/^[Nn]/.test(e.S || "")) o.send = false;
  if (e.D) o.only_domain = e.D;
  if (e.IH) o.imap_host = e.IH;
  if (e.IP) o.imap_port = Number(e.IP);
  if (e.SH) o.smtp_host = e.SH;
  if (e.SP) o.smtp_port = Number(e.SP);
  if (e.SF) o.sent_folder = e.SF;
  process.stdout.write(JSON.stringify(o));
});' | npx wrangler secret put "ACCOUNT_$ID"
unset pw

echo
echo "Added. The AI can now use this account by the name \"$(printf '%s' "$id" | tr '[:upper:]' '[:lower:]')\"."
echo "Start a new chat in Claude or Grok so it sees the change. To remove it: bash scripts/remove-account.sh $id"
