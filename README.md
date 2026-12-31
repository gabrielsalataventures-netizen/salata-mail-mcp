# Salata Mail connector

Version 4 keeps the original five tools (`list_accounts`, `list_folders`,
`search_mail`, `read_message`, `send_mail`) and adds Gmail-connector-style
drafts, forwarding, batch reads, threads, attachments, flags, folders and
richer search over IMAP/SMTP. It can use several mail accounts at once: your
salataventures.com iCloud mailbox plus Gmail, iCloud, Yahoo, AOL, Fastmail or
any other IMAP account. See "More accounts" below.

Lets Claude (including Claude Duet on your phone) and Grok search, read, draft,
organize and send salataventures.com mail through your iCloud mailbox. It runs
on your own Cloudflare account as a small Worker and connects to iCloud Mail
(imap.mail.me.com port 993 to read, smtp.mail.me.com port 587 to send, both
encrypted).

## What it can and can't do

- **Can:** list folders (with special-use roles and counts), search mail (by
  words, sender, recipient, cc, bcc, subject, dates, unread/read, starred,
  attachments, Message-ID), read one message or up to 20 at once, open an
  attachment, and rebuild threads from Message-ID headers.
- **Can open attachments:** `read_message` lists each file with an `index` and
  `id`. `read_attachment` takes that uid, folder and index, id or filename and
  returns the file. PDFs come back as extracted text for every page, with
  `--- Page N ---` markers, so terms, dates, amounts, addresses and signature
  blocks can be read. If a PDF has no text layer, the tool says so and still
  returns base64. Text, CSV, HTML and DOCX return text. Other types return
  metadata plus base64. Files larger than 5 MB are refused. The connector
  fetches only that MIME part when the server provides BODYSTRUCTURE, and it
  never marks the message as read.
- **Can send:** plain-text or HTML mail, attachments, threaded replies and
  forwards from gabriel@salataventures.com (`send_mail`, `forward_message`,
  `send_draft`). Sending happens the moment the tool is called and can't be
  recalled, so the tool tells the AI to send only what you've approved, and
  marks itself so apps like Claude ask before using it. Up to 25 recipients
  and 25 MB of attachments. To change the address, edit `SEND_FROM` in
  `wrangler.jsonc`; set it to `""` to switch sending off.
- **Drafts:** create, list, read, update, send and delete drafts in the
  account's Drafts folder. Updating a draft saves a new copy and removes the
  old one, because IMAP has no in-place edit.
- **Can organize:** mark read/unread, star, move, archive, trash, restore,
  mark spam, and create or rename user folders. System folders (INBOX, Sent,
  Drafts, Trash, Junk/Spam, Archive) cannot be renamed or deleted.
- **Keeps a copy of what it sends:** each sent message is saved in Sent Messages,
  marked as read, the way Apple Mail does (Bcc line included in your copy only).
  Set `SENT_FOLDER` to `""` to switch it off.
- **Shows why mail went to Junk:** `read_message` with `delivery_headers: true`
  returns the delivery and spam-check headers (DKIM, SPF, DMARC results, spam
  scores, Received lines).
- **Reading stays read-only:** search and read tools still open folders with
  EXAMINE and fetch with BODY.PEEK, so looking at mail never marks it as read.
  Mutating tools use a separate write-capable IMAP client.
- **Can't:** OCR a scanned PDF or turn PDF pages into images (the Worker has no
  canvas). Old `.doc`, `.xls` and `.ppt` files come back as base64, not text.
  Password-protected PDFs return base64 with a parse note. Gmail-only gaps:
  server-side filter rules (`list_filters`), label hex colors and visibility,
  and Gmail's full query grammar have no standard IMAP equivalent. Search uses
  structured IMAP filters instead. User labels map to folders or IMAP keywords,
  plus Gmail `X-GM-LABELS` when the server offers it.
- **Only business mail:** it returns mail sent to, copied to, or sent from a
  salataventures.com address. Your personal iCloud mail in the same mailbox is
  filtered out, and asking for a personal message by its id is refused. The same
  filter applies to threads, attachments, drafts, trash and spam. Change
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
secrets stay as they are, and Claude and Grok stay connected.

A GitHub Action can also deploy `main` after each merge, so the live connector
picks up the change without a Mac. That Action needs a repository secret named
`CLOUDFLARE_API_TOKEN` (Workers Scripts Edit, Workers KV Storage Edit, and
Account Settings Read). Until that secret exists, run `bash scripts/update.sh`
once after merging. The connector address and existing Cloudflare secrets stay
the same either way.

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
- Trash, spam, draft delete and folder delete are marked destructive so apps
  ask first. Confirm those with the user, and leave receipts and travel mail
  out of bulk trash unless they asked to remove them.

## Gmail connector parity

Inbox Wish keeps its original tool names. Gmail names in parentheses are the
connector tools this approximates.

| Gmail connector | Inbox Wish | Notes |
| --- | --- | --- |
| `get_me` | `get_profile`, `get_me` | Email, display name, Inbox counts |
| `list_send_as` | `list_send_as` | Primary address; IMAP has no Gmail alias list |
| `list_labels` | `list_folders`, `list_labels` | Folders plus UNREAD/STARRED system flags |
| `search_emails` | `search_mail` | Structured filters, not Gmail query grammar |
| `read_email` | `read_message` | Same uid + folder model; optional `max_chars` |
| `read_emails` | `read_messages` | Up to 20 unique uids |
| `get_thread` / `get_threads` | `get_thread` / `get_threads` | Built from Message-ID / In-Reply-To / References |
| attachment download | `read_attachment` | PDF/DOCX/text extraction, plus base64; 5 MB cap |
| `create_draft` | `create_draft` | Stored in Drafts; id is the IMAP uid |
| `list_drafts` | `list_drafts` | Newest first, `page_token` pagination |
| `get_draft` | `get_draft` | |
| `update_draft` | `update_draft` | APPEND new + delete old; returns the new uid |
| `delete_draft` | `delete_draft` | Permanent |
| `send_draft` | `send_draft` | SMTP send, Sent copy, remove from Drafts |
| `send_email` | `send_mail` | Adds optional `html_body` and attachments |
| `forward` | `forward_message` | Optional note and original attachments |
| `trash_email` | `trash_messages` | Move to `\Trash` / Deleted Messages |
| `untrash_email` | `untrash_messages` | Restore to INBOX or a named folder |
| `mark_email_spam` | `mark_spam` | Move to `\Junk` |
| `unmark_email_spam` | `unmark_spam` | Restore to INBOX |
| `update_email_labels` | `update_labels`, `update_message_flags` | Flags, folder moves, keywords, X-GM-LABELS |
| mark read / star | `mark_read`, `mark_unread`, `star_message`, `unstar_message` | `\Seen` and `\Flagged` |
| archive | `archive_messages`, `move_messages` | Archive / All Mail / any folder |
| `create_label` | `create_folder`, `create_label` | Creates an IMAP folder |
| `update_label` | `rename_folder`, `update_label` | Rename only; colors are Gmail-only |
| `delete_label` | `delete_folder`, `delete_label` | User folders only |
| `list_filters` | — | No standard IMAP filter API |
| `apply_sensitive_message_label` | `trash_messages`, `mark_spam` | Same mailbox moves |
| `apply_sensitive_thread_label` | `trash_thread`, `mark_thread_spam` | Moves every visible message in the thread |

Special-use folders are detected from IMAP `SPECIAL-USE` / LIST flags, then
from provider names: iCloud (`Sent Messages`, `Drafts`, `Deleted Messages`,
`Junk`, `Archive`), Gmail (`[Gmail]/Sent Mail`, `[Gmail]/Drafts`,
`[Gmail]/Trash`, `[Gmail]/Spam`, `[Gmail]/All Mail`), and common names such as
`Sent`, `Trash` and `Spam`.

## For developers

- `npm test` runs the tests against a stand-in mailbox (no real mail involved),
  including IMAP command-count checks, domain-filter isolation, MIME edge cases,
  timeouts and concurrent reads.
- `npm run dev` runs locally. For a fully local run, start the stand-in mailbox with
  `node --experimental-strip-types scripts/fake-imap-server.ts 14300`, put test
  values in `.dev.vars` (`IMAP_HOST=127.0.0.1`, `IMAP_PORT=14300`,
  `ICLOUD_USERNAME=tester`, `ICLOUD_APP_PASSWORD=app-pass-1234`,
  `OWNER_PASSPHRASE=` any 12+ characters), then `node scripts/e2e.mjs
  http://127.0.0.1:8787 <passphrase>`. To include sending, also run
  `node --experimental-strip-types scripts/fake-smtp-server.ts 2525`, add
  `SMTP_HOST=127.0.0.1` and `SMTP_PORT=2525` to `.dev.vars`, and add `send` at the
  end of the e2e command.
- Code: `src/imap.ts` (IMAP client: read-only by default, write mode for
  organize/draft tools), `src/smtp.ts` (SMTP client with STARTTLS),
  `src/compose.ts` (plain text, HTML and attachments), `src/mail.ts` (search,
  read, send, forward), `src/mime.ts` (BODYSTRUCTURE and transfer decoding),
  `src/extract.ts` (PDF, DOCX and text extraction), `src/drafts.ts`,
  `src/organize.ts`, `src/threads.ts`, `src/folders.ts`, `src/server.ts` (MCP
  tools), `src/index.ts` (OAuth sign-in and the `/mcp` endpoint).
