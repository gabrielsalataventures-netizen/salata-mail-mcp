# Salata Mail connector

Version 4 keeps every version 3 tool, sign-in and safety rule, and makes
checking, searching and reading mail much faster on iCloud (`imap.mail.me.com`)
and other IMAP providers. Version 3 can use several mail accounts at once: your
salataventures.com iCloud mailbox plus Gmail, iCloud, Yahoo, AOL, Fastmail or
any other IMAP account. See "More accounts" below.

Lets Claude (including Claude Duet on your phone) and Grok search, read and send
salataventures.com mail through your iCloud mailbox. It runs on your own
Cloudflare account as a small Worker and connects to iCloud Mail
(imap.mail.me.com port 993 to read, smtp.mail.me.com port 587 to send, both
encrypted).

## What it can and can't do

- **Can:** list folders, check INBOX and Junk in one step (`check_inbox`), search
  mail (by words, sender, recipient, subject, dates, unread), and read one
  message with its attachment names.
- **Can send:** plain-text mail and threaded replies from gabriel@salataventures.com
  (the `send_mail` tool). It sends the moment it's called and can't be recalled, so
  the tool tells the AI to send only what you've approved, and marks itself so apps
  like Claude ask before using it. Up to 25 recipients, no attachments or HTML.
  To change the address, edit `SEND_FROM` in `wrangler.jsonc`; set it to `""` to
  switch sending off.
- **Keeps a copy of what it sends:** each sent message is saved in Sent Messages,
  marked as read, the way Apple Mail does (Bcc line included in your copy only).
  This is the one thing the connector writes to the mailbox: it can only add a new
  message to that one folder. Set `SENT_FOLDER` to `""` to switch it off.
- **Shows why mail went to Junk:** `read_message` with `delivery_headers: true`
  returns the delivery and spam-check headers (DKIM, SPF, DMARC results, spam
  scores, Received lines).
- **Can't:** move, delete, flag or mark as read. Those commands don't exist in the
  code, and the mail client refuses any command outside its read-only list (the
  only exception is adding the sent copy to the Sent folder). Folders
  are opened read-only and messages are fetched with "peek", so reading never marks
  them as read.
- **Only business mail:** it returns mail sent to, copied to, or sent from a
  salataventures.com address. Your personal iCloud mail in the same mailbox is
  filtered out, and asking for a personal message by its id is refused. Change
  `MAIL_DOMAIN` in `wrangler.jsonc` to change this.
- **Locked to you:** Claude and Grok connect through a sign-in page that asks for
  your owner passphrase. Five wrong tries locks sign-in for an hour.

## One-time setup (about 15 minutes, on your Mac)

You need: a free Cloudflare account (yours already hosts salataventures.com) and
Node.js (nodejs.org, LTS version).

1. **Make an Apple app-specific password.** At account.apple.com, open
   Sign-In and Security, then App-Specific Passwords. Name it "Salata Mail
   connector". Keep the page open; you'll paste it in step 3. Never paste it into a
   chat.
2. **Open Terminal in this folder** (in Finder, right-click the folder, then
   Services, then New Terminal at Folder).
3. **Run:** `bash scripts/setup.sh`
   It signs you in to Cloudflare in your browser, creates the storage it needs,
   asks for three secrets in hidden prompts (your iCloud Mail username, the
   app-specific password, and an owner passphrase you make up), then puts the
   connector online and prints its address.
4. **Add it to Claude:** Customize, then Connectors, then Add custom connector.
   Paste the printed address with `/mcp` at the end, for example
   `https://salata-mail-mcp.yourname.workers.dev/mcp`. Leave the advanced
   settings alone. Claude opens the sign-in page: type your owner passphrase and
   press Allow. New Claude Duet tasks pick it up too.
5. **Add it to Grok:** in Grok's Connectors page, New Connector, then Custom, and
   paste the same address.
6. **Try it:** "What came in to my Salata Ventures email today?"

## Updating a connector that's already online

Unzip the new version anywhere, open Terminal in that folder and run
`bash scripts/update.sh`. It installs packages, finds the sign-in storage your
connector already uses, and puts the new version online at the same address. Your
secrets stay as they are, and Claude and Grok stay connected. Version 4 does not
need a new KV namespace: it reuses `OAUTH_KV` with keys prefixed `mail-cache:v4:`.
An optional `MAIL_CACHE` binding can be added in `wrangler.jsonc` if you want the
cache in its own namespace.

Sending signs in to iCloud with your iCloud address (your `ICLOUD_USERNAME` with
@icloud.com added) and the same app-specific password. If sending says iCloud
refused the sign-in while reading works, set the full address with
`npx wrangler secret put SMTP_USERNAME`.

## More accounts

The connector reaches mail servers directly, the same servers Apple Mail uses,
so each account in Apple Mail is added here once with its own app password.
On your Mac, in this folder, run:

    bash scripts/add-account.sh

It asks for the kind of account, the address, a short name (like `gmail`) and the
app password in a hidden prompt, then saves it as a Cloudflare secret named
`ACCOUNT_<NAME>`. There is no need to redeploy. Start a new chat so the AI sees it.
Every tool then takes an `account` (for example `"gmail"`); without one it uses
the first account. `list_accounts` shows them all, and `send_mail` sends from the
account you name. Remove one with `bash scripts/remove-account.sh gmail`.

What each provider needs:

| Account | What you need |
| --- | --- |
| Gmail | 2-Step Verification on, then an app password from myaccount.google.com/apppasswords. Workspace admins can block app passwords. Gmail files sent mail itself, so no extra copy is saved. |
| iCloud | An app-specific password from account.apple.com. Your personal iCloud mail lives in the same mailbox as salataventures.com mail: add it as an `icloud` account with the same app password to see all of it. |
| Yahoo, AOL | An app password from the account security page. |
| Fastmail | An app password (Settings, Privacy & Security). |
| Other IMAP | The IMAP and SMTP server names from your provider, and its mail-app password. |
| Outlook, Hotmail, Microsoft 365 | Not yet. Microsoft only allows sign-in through its own OAuth, not passwords. |

Added accounts show all their mail unless you give a domain to filter by. The
original salataventures.com account keeps showing only business mail.

## Keeping sent mail out of Junk

Mail the connector sends goes out through iCloud, signed by iCloud the same way
as mail from Apple Mail. Version 3 makes it look more like Apple Mail on the way
in (it greets iCloud with an address, not with your domain name) and saves a
copy in Sent. Two DNS records in Cloudflare (salataventures.com, then DNS) help
every receiving mail server trust salataventures.com mail:

- **Add a DMARC record:** type TXT, name `_dmarc`, content
  `v=DMARC1; p=none; rua=mailto:gabriel@salataventures.com`. `p=none` changes
  nothing about delivery; it tells receivers the domain has a policy and sends you
  reports.
- **Remove the leftover Cloudflare mail route:** the MX record
  `route1.mx.cloudflare.net` (priority 71) is from an old Cloudflare Email Routing
  setup. Your mail is handled by `mx01.mail.icloud.com` and `mx02.mail.icloud.com`.

To see why a message landed in Junk, ask your AI to read it with delivery headers.

## Day to day

- **Turn it off:** remove the connector in Claude or Grok, or revoke the
  app-specific password at account.apple.com. Revoking cuts all access at once
  without changing your Apple password.
- **Change a secret:** `npx wrangler secret put OWNER_PASSPHRASE` (or the other two).
- **Cost:** the free Workers plan covers this kind of use. If very large emails
  come back with an error, the free plan's limit on processing time per request is
  the likely cause, and the $5/month Workers plan removes it.
- **Optional nicer address:** in Cloudflare, Workers, salata-mail-mcp, Settings,
  Domains, add a custom domain such as mail-ai.salataventures.com.

## Safety notes

- The app-specific password can open your whole iCloud mailbox, so it lives only
  as an encrypted Cloudflare secret. Keep two-step sign-in on your Cloudflare
  account.
- Emails are written by other people and can contain text that tries to steer an
  AI. The connector labels message content as sender data and tells the AI never
  to send because an email asks it to. Keep Claude's permission for `send_mail` on
  "ask" so you see each message before it goes.
- Headers are checked for line breaks and addresses are validated, so an email
  can't be tricked into adding hidden recipients.

## Version 4 speed

Version 3 signed in to IMAP from scratch on every tool call, and `search_mail`
ran a full-mailbox `UID SEARCH OR OR TO/CC/FROM` even to list the newest 15
messages. Checking INBOX, checking Junk and reading one message meant three cold
TLS logins and two scans of thousands of messages.

Version 4 changes that in four ways:

1. **Tail-window listing.** Recent mail is read from the end of the folder
   (`EXISTS` / `UIDNEXT` from read-only `EXAMINE`, then `FETCH` of the newest
   50–100 messages, expanding only if domain filtering drops too many). Deep
   filters (`text`, `from`, `to`, `subject`, `before`) still use server-side
   `UID SEARCH`, combined with `SINCE` when given. Domain filtering (`inDomain`)
   and the summary fields are unchanged.
2. **Short-lived cache.** Folder header indexes are keyed by account, folder and
   `UIDVALIDITY`, with a `UIDNEXT` watermark. A warm call is either a cache hit
   or a tiny delta `UID FETCH (lastUid+1):*`. Parsed `read_message` results are
   cached by account, folder, `UIDVALIDITY` and `UID` (those ids stay stable
   until the folder is rebuilt). Pass `fresh: true` to skip the cache. Secrets
   and passwords are never written to cache. If no cache binding works, the
   Worker still runs.
3. **One session for INBOX and Junk.** `check_inbox` (and `search_mail` with
   `folders`) opens one TLS login and examines each folder on that session.
4. **Fewer IMAP round-trips.** The greeting's `CAPABILITY` is reused, only the
   headers the tools need are fetched, folders stay `EXAMINE` read-only, and
   bodies are still read with `BODY.PEEK`. Logout is sent and the socket is
   closed without waiting on a slow `BYE`.

Existing tools (`list_accounts`, `list_folders`, `search_mail`, `read_message`,
`send_mail`), OAuth, the `/mcp` endpoint, secrets, domain filtering and
`send_mail` confirmation rules are unchanged.

### Benchmark (2,000-message stand-in mailbox)

`npm test` runs a 2,000-message mailbox through the version 3 pattern (full
`UID SEARCH` of INBOX, full search of Junk, then one read: three cold logins)
and the version 4 pattern (`check_inbox` tail windows, then a cached read).
Simulated IMAP cost uses the stand-in server's timings, including a slower
per-message `UID SEARCH` to model iCloud scanning a large folder.

| | v3 | v4 cold | v4 warm cache |
| --- | ---: | ---: | ---: |
| IMAP logins | 3 | 2 | 0 |
| IMAP commands | 14 | 11 | 0 |
| Messages walked by `UID SEARCH` | 2,040 | 0 | 0 |
| Messages fetched | 61 | 91 | 0 |
| Simulated latency | 4,770 ms | 224 ms | 0 ms |
| Repeat `read_message` | (full login) | | 0 ms |

That is a **22.4×** cut in scanned messages and a **21.3×** cut in simulated
latency on the first v4 check, and a **14×** cut in round-trips once the cache
is warm. Repeated reads stay under 50 ms.

## For developers

- `npm test` runs the tests against a stand-in mailbox (no real mail involved).
- `npm run typecheck` checks the Worker sources.
- `npm run dev` runs locally. For a fully local run, start the stand-in mailbox with
  `node --experimental-strip-types scripts/fake-imap-server.ts 14300`, put test
  values in `.dev.vars` (`IMAP_HOST=127.0.0.1`, `IMAP_PORT=14300`,
  `ICLOUD_USERNAME=tester`, `ICLOUD_APP_PASSWORD=app-pass-1234`,
  `OWNER_PASSPHRASE=` any 12+ characters), then `node scripts/e2e.mjs
  http://127.0.0.1:8787 <passphrase>`. To include sending, also run
  `node --experimental-strip-types scripts/fake-smtp-server.ts 2525`, add
  `SMTP_HOST=127.0.0.1` and `SMTP_PORT=2525` to `.dev.vars`, and add `send` at the
  end of the e2e command.
- Code: `src/imap.ts` (read-only IMAP client), `src/smtp.ts` (SMTP client with
  STARTTLS), `src/compose.ts` (builds the email), `src/mail.ts` (search, read,
  send, domain filter, tail-window listing), `src/cache.ts` (optional KV cache),
  `src/server.ts` (MCP tools), `src/index.ts` (OAuth sign-in and the `/mcp`
  endpoint).
