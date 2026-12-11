<div align="center">

<h1>finance</h1>

<p><strong>A personal finance ledger that reads bank statements and finds what repeats.</strong></p>

[![CI](https://img.shields.io/github/actions/workflow/status/zyx-tw/finance/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/zyx-tw/finance/actions)
[![License](https://img.shields.io/github/license/zyx-tw/finance?style=flat-square)](LICENSE)

**English** | [繁體中文](README.zh-TW.md) | [简体中文](README.zh-CN.md)

</div>

You send it your statements. It shows your net worth, where each month's money went, which subscriptions you pay and when each card is due. An agent reads the same numbers over MCP.

## Features

- **Import by API**: one call takes accounts, balances, card statements and transactions. Sending it twice changes nothing.
- **Statement parsers**: Cathay and Taishin credit cards; Taishin, E.SUN, SinoPac, Fubon and Next Bank savings; the Fubon student loan; SinoPac Securities holdings. Each parser checks its rows against the statement's own total.
- **Recurring charges**: finds subscriptions by merchant, day of month and amount, and gives the next date.
- **Card cycles**: closing day, due day, the day you usually pay, and the next due date.
- **Transfers**: money that leaves one account and reaches another counts once, not as a cost.
- **No review**: every row counts the moment it is imported. Money sent to someone else's account is spending; a row nothing can place is Income or Other by its sign. The built-in rules and Claude give it a category or mark it a transfer; change one row and the merchant's other rows follow. Claude sees the merchant name, one description, whether money came in or went out and the kind of account, with account numbers, dates and amounts scrubbed out.
- **Batches**: every import is one batch, and one call takes a whole batch back: its rows go, and the balances, statements and transfers it changed return to what they were.
- **Bank mail**: on kilo, a runner reads bank mail from the local satchel archive after each sync and posts the statement PDFs. It trusts only mail that Microsoft checked on arrival.
- **Provisional rows**: a bank's notice of a charge or a transfer counts at once, marked provisional in the app. The statement's row for the same account and amount within 3 days replaces it; a notice row the statement does not cover stays and is counted.
- **MCP**: 9 tools at `/mcp` for an agent to read the ledger, import into it and revert an import.

## Quick start

```sh
bun install
bun run build
FINANCE_TOKEN=$(openssl rand -hex 32) bun run start
```

## Usage

Turn a statement PDF into text, then post it:

```sh
qpdf --password-file=<(pbpaste) --decrypt statement.pdf plain.pdf
pdftotext -layout plain.pdf statement.txt
FINANCE_TOKEN=<token> bun ingest/cli.ts --post https://finance.zyx.tw statement.txt
```

The CLI prints one line per file: the parser, the row count and whether the total matches. It does not post a statement whose total does not match.

Any other source posts JSON to `/api/v1/import`:

```json
{
  "source": "my-bank-2026-10",
  "accounts": [{ "id": "my-bank", "name": "My bank", "kind": "deposit" }],
  "balances": [{ "account": "my-bank", "date": "2026-10-31", "amount": 52000 }],
  "transactions": [{ "account": "my-bank", "date": "2026-10-05", "amount": -1200, "description": "Rent" }]
}
```

A negative amount left the account. A card's debt is a negative balance. Dates are `YYYY-MM-DD`. Add `"batch": "<name>"` to name the import; without it the server names it, and every answer returns the name.

A transaction with `"provisional": true` comes from a bank's notice and needs an `external_id`. A statement row of the same account and amount within 3 days replaces it (`replaced`); a notice whose statement row is already in is not added (`settled`). Each import pairs as many rows as it can for the accounts and amounts it brought, one notice per row, so the order rows arrive in does not change the result. A statement row takes no notice dated after the statement's last row, and a row already in the ledger takes only a notice that just arrived. Any row that is not provisional can stand for a notice, a row typed in by hand too, so nothing is counted twice. `unmatched` counts the notice rows left in the days a statement covers, up to 5 days before its closing date (a charge in the last days may be on the next statement). The count starts where the previous statement's count stopped, so those last days are counted on the next statement; the first statement of an account reaches back a month from its closing date (a closing on the 31st reaches back to the 1st). Reverting either side brings the other back as it was, and a notice that comes back settles with another free statement row only where an import would have paired them: a row from an earlier batch, or a later statement whose rows reach the notice's date. A notice whose batch is reverted frees its statement row, and an open notice an import would have paired with it takes it. A category set by hand on a notice moves to its statement row unless that row was set by hand itself, and leaves with the notice.

### Bank mail

`ingest/mail-cli.ts` runs on kilo after each satchel sync and never connects to a mail server:

```sh
deploy/kilo/install.sh                                   # checkout, unit, drop-in after satchel-sync
bun ingest/mail-cli.ts --since 2026-09-01 --dry-run      # counts only, posts nothing
```

It trusts an Outlook copy only when Microsoft's own result at the top passes DMARC for a bank's From domain. One exception: a bank on the list that publishes no DMARC record (Taishin) gets `dmarc=bestguesspass` from Microsoft, and its mail counts only when the same result has `dkim=pass` for the From domain or a listed bank domain it sits under. Statement PDFs go to `/api/v1/statements`; notices (Cathay card charges and payments, Taishin Account Link, E.SUN daily, SinoPac DAWHO) become provisional rows through `/api/v1/import`. Each run posts under one batch named `mail-<time>`. A notice for an account the ledger does not have yet is reported, and read again once the account exists. Mail it cannot import, and notice rows a statement left unmatched, go to the home conversation as counts, with the details in `~/.local/state/finance-mail/failures.log`.

## API

Every route takes `Authorization: Bearer <FINANCE_TOKEN>` or a signed-in browser session.

| Route | Does |
|-------|------|
| `POST /api/v1/import` | adds accounts, balances, statements and transactions; a row whose account and external id are known but whose date, amount or description differ is counted in `conflicts` and left as it was (a notice parsed again with a new description is a conflict too: the row keeps the first description, and goes if the batch that sent it first is reverted) |
| `POST /api/v1/statements?batch=` | takes a bank's statement PDF as sent (`application/pdf`), opens it with `FINANCE_PDF_PASSWORD`, and imports it only when its rows add up to its own total |
| `GET /api/v1/batches` | the imports, newest first, with how many of their rows remain |
| `POST /api/v1/batches/<id>/revert` | takes an import back; a value a later import changed again is kept and counted |
| `GET /api/v1/summary?month=` | net worth, income, spending, savings rate, runway, categories, every month |
| `GET /api/v1/transactions?month=&account=&category=&q=&inbox=1` | lists transactions, newest first; `inbox=1` keeps the rows with no category |
| `PATCH /api/v1/transactions/<id>` | sets `category`, or `kind` to `transfer`; a category on a transfer makes it a cost or an income again; `note` says what the payment really was, on this row only (`""` or `null` clears it), and search matches it |
| `GET /api/v1/recurring` | subscriptions with the next date and the monthly total |
| `GET /api/v1/cards` | each card's cycle and next due date |
| `GET /api/v1/accounts` | accounts with the latest balance |
| `POST /mcp` | MCP over HTTP, token only |

## Configuration

| Key | Sets | Default |
|-----|------|---------|
| `FINANCE_ORIGIN` | the app origin, also the sign-in token audience | `http://localhost:8080` |
| `FINANCE_TOKEN` | the bearer token for importers and MCP, 32 characters or more | off |
| `FINANCE_ANTHROPIC_KEY` | the Anthropic API key for sorting rows into categories | off |
| `FINANCE_PDF_PASSWORD` | the password of the banks' statement PDFs; the host needs `qpdf` and `pdftotext` (poppler-utils) | none |
| `FINANCE_AUTH_ORIGIN` | where sign-in happens | `https://auth.zyx.tw` |
| `FINANCE_DATA` | the folder for the database | `./data` |
| `FINANCE_DIST` | the built web app | `./dist` |
| `FINANCE_PORT` | the listen port | `8080` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | where OTLP/HTTP JSON logs go | off |

## How it works

```mermaid
flowchart LR
  M[Statement mail] --> P[Parser] -->|POST /api/v1/import| S[Bun server]
  B[Browser] -->|session| S
  A[Agent] -->|/mcp| S
  S --> D[(SQLite)]
```

A merge to `main` deploys itself: the pull request builds the bundle (`deploy/release.Dockerfile`), and land ships it to the finance CT, where carrel-deployd runs `deploy/carrel-start.sh`.

## For AI agents

Facts for coding agents and LLM tools. The rules for changing the code are in [AGENTS.md](AGENTS.md).

- **Summary**: Bun server and React app for one person's ledger: it imports bank statements and notices, sorts rows into categories and finds recurring charges.
- **Type**: service
- **Interfaces**: HTTP `https://finance.zyx.tw` (app and `/api/v1`), MCP at `/mcp` (streamable HTTP, bearer token), CLI `bun ingest/cli.ts` and `bun ingest/mail-cli.ts`
- **Install**: `bun install`
- **Run**: `bun run build && FINANCE_TOKEN=$(openssl rand -hex 32) bun run start`
- **Verify**: `bun test server ingest`
- **Config**: `FINANCE_ORIGIN`, `FINANCE_TOKEN`, `FINANCE_ANTHROPIC_KEY`, `FINANCE_PDF_PASSWORD`, `FINANCE_AUTH_ORIGIN`, `FINANCE_DATA`, `FINANCE_DIST`, `FINANCE_PORT`, `OTEL_EXPORTER_OTLP_ENDPOINT`
- **Secrets**: the bearer token, the Anthropic key and the statement PDF password, in the env file on the host. The ledger is the SQLite file in `FINANCE_DATA`.
- **Limits**: one owner. Statement parsers exist only for the banks listed under Features.

## Development

```sh
git clone https://github.com/zyx-tw/finance && cd finance
bun install
bun test server ingest && bun run typecheck && bun run lint
```

CI runs the tests, the typecheck, lint and the build. A merge to main deploys through land.

## License

[MIT](LICENSE)
