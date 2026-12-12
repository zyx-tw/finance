# AGENTS.md

## Layout

- `server/`: the Bun server. `app.ts` routes and checks who is asking, `auth.ts` makes sessions from auth.zyx.tw's signed token (`gate.ts` is a copy of `zyx-tw/auth/client/gate.ts`; change it there), `ledger.ts` holds the import, the summary and the detection of recurring charges and card cycles, `categories.ts` the built-in category rules, `mcp.ts` the MCP tools.
- `ingest/`: statement text to an import payload, one parser per bank layout, and the CLI that posts it. `mail.ts` and `mail-cli.ts` read bank mail from kilo's satchel archive; `deploy/kilo/` installs them there. `server/statements.ts` runs the same parsers on a PDF posted to `/api/v1/statements`, after qpdf and pdftotext.
- `src/`: the React app (`finance.tsx`). The shell and `components/ui` come from ui.zyx.tw; do not edit `components/ui`.
- `deploy/`: the release bundle, its smoke test, the start script, the unit hardening and the env file shape.

## Rules

- Money is an integer in cents in the database and a plain number in the API. A negative amount left the account. A card's debt is a negative balance.
- A provisional row (`provisional = 1`, from a bank's notice) counts like any other. `importAll` replaces it with the statement's row and records the pair in `settled`, which `revert` reads to bring either side back.
- An import is safe to repeat. Never insert a transaction outside `importAll`. Every import is a batch: whatever `importAll` changes outside its own rows is written to `batch_undo` first, so `revert` can put it back.
- A parser reports the statement's own total beside the sum of its rows. The CLI does not post a statement whose totals differ. Add a parser only with that check.
- Bank mail counts only when Microsoft's own result passes DMARC for a From domain in `BANK_DOMAINS` (`ingest/mail.ts`). Microsoft's own result is found by position, not by its id (it writes `mx.microsoft.com 1;` or no id at all): the one Authentication-Results above the internet hop, with Exchange's AuthSource naming that hop. The reasoning and the measured header layout are in the comment on `verifyOutlookCopy`; bump `GATE_VERSION` when the gate changes, so the runner reads its earlier refusals again. The one exception is `dmarc=bestguesspass` (the bank has no DMARC record, as Taishin) with an aligned `dkim=pass` of a listed bank domain; it never applies to a domain off the list. The owner approved this on 2026-12-06; keep its tests.
- Real statements and their text never go in git. Tests use made-up statements.
- Nobody reviews rows. Every row counts on import: income or spending by its sign, unless it is a transfer. A transfer is money between the ledger's own accounts (`pairTransfers`); money sent to an account number outside it, a friend's or a landlord's, is spending. A row the model cannot place is Income when money came in and Other when it went out, so no row stays uncategorized.
- A tag (`TAGS` in `server/categories.ts`) says what one deposit was when a payer sends several kinds under one name, as a university does. It holds for its row only, never for the merchant's other rows, and it sets the row's kind: stipend, teaching and assistant are income; travel, reimbursement and refund pay back money spent, so the row is a transfer. A notice row's tag goes to the statement row that stands for it, journaled as kind `tag`. The summary adds tags up per period.
- Two kinds of caller: a browser session from auth.zyx.tw, and the bearer token in `FINANCE_TOKEN` for importers and MCP. `/mcp` takes the token only.
- There is no sign-in screen: a signed-out visit goes straight to auth.zyx.tw (`/auth/start`). The interface is in Traditional Chinese (`lang="zh-TW"`): labels, toasts, account names and the category names shown (`CATEGORY_LABEL`). The API, MCP and the database keep the English category names. The product name stays Finance.
- The top right corner holds text links only (`cornerLink`), never icon buttons. The d key switches light and dark.
- The session cookie has no `Domain`. Sign-in happens only at auth.zyx.tw. Never widen either.
- The model's answer is filed at once (`category_source = 'model'`), after every import and at start. A category set by hand (`user`) is never overwritten, and it replaces the model's answer on the merchant's other rows. The model gets a merchant name, one description, the direction of the money and the kind of account, with numbers scrubbed out by `redact()` in `server/ai.ts`: never an amount, a date or an account number.
- Log events with `log()` from `server/otel.ts`. Send counts, never amounts, merchant names or tokens.
- Install, test and build on the build host, not on a laptop.

## Verify

```sh
bun test server ingest
bun run typecheck && bun run lint
AUDIT_TOKEN=<token> npm run audit -- <url>
```

The audit needs the token: signed out, the top right corner is empty, and the audit counts that as a missing corner.
