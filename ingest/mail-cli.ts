// Runs on kilo after each satchel sync: bank mail from the local archive into finance.
//
//   bun ingest/mail-cli.ts [--since YYYY-MM-DD] [--dry-run] [--url URL] [--no-notify]
//
// It never talks to a mail server: satchel's archive is the only source. Every
// post in one run carries one batch name, so POST /api/v1/batches/<name>/revert
// takes the whole run back. Failures go to the home conversation as counts; the
// details stay in a private local log. Amounts, names and account numbers are
// never printed.
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import PostalMime from "postal-mime"
import {
  classify,
  fromDomain,
  GATE_VERSION,
  isBank,
  verifyOutlookCopy,
} from "./mail"
import { parseNotice } from "./notices"

type Found = { id: string; date: string; from_addr: string; subject: string }
type Copy = { account: string; folder: string; sha: string }
type Entry = {
  status: "done" | "failed" | "retry"
  kind: string
  reason?: string
  attempts: number
  at: string
  told?: boolean
  /** The archived copies when it was last read. */
  copies?: string
  /** When the mail was sent, so mail waiting for its account is read again however old it is. */
  sent?: string
  /** The GATE_VERSION that judged it: a refusal by an older gate is read again. */
  gate?: number
}
type State = { messages: Record<string, Entry> }

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const option = (name: string) =>
  ((i) => (i >= 0 ? args[i + 1] : undefined))(args.indexOf(name))

const STATE_DIR =
  process.env.FINANCE_MAIL_STATE ?? join(homedir(), ".local/state/finance-mail")
const STATE = join(STATE_DIR, "state.json")
const FAILURES = join(STATE_DIR, "failures.log")
const SOCKET = process.env.KILO_SOCKET ?? "/run/kilo/kilo.sock"
const URL_BASE = (
  option("--url") ??
  process.env.FINANCE_URL ??
  "https://finance.zyx.tw"
).replace(/\/$/, "")
const DRY = flag("--dry-run")
const TRIES = 3

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
chmodSync(STATE_DIR, 0o700)
const state: State = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, "utf8"))
  : { messages: {} }
const save = () => {
  if (DRY) return
  writeFileSync(`${STATE}.tmp`, JSON.stringify(state), { mode: 0o600 })
  renameSync(`${STATE}.tmp`, STATE)
}
/** A line for the private log: which mail and why, never its contents. */
const note = (id: string, kind: string, reason: string) => {
  if (!DRY)
    appendFileSync(
      FAILURES,
      `${new Date().toISOString()}\t${kind}\t${reason}\t${id}\n`,
      { mode: 0o600 }
    )
}

// SATCHEL_PEEK: reading bank mail here must not mark it read in the person's mailboxes.
const satchel = (...argv: string[]) =>
  execFileSync("satchel", argv, {
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, SATCHEL_PEEK: "1" },
  })
const token = () =>
  process.env.FINANCE_TOKEN ??
  execFileSync("kilo-secrets", ["get", "finance-token"], {
    encoding: "utf8",
  }).trim()

/**
 * Judged without a verified copy by an older gate, refused or skipped: worth
 * reading again with this one. Each is read again once, as every entry this
 * run writes carries the current GATE_VERSION.
 */
const stale = (e: Entry | undefined) =>
  !!e?.reason?.startsWith("unverified") && (e.gate ?? 1) !== GATE_VERSION

// The last 14 days, and back to the oldest message still waiting: for its account to exist, or for a retry.
// Older mail is looked at only for the messages that wait, so the cutoff holds for everything else.
const waiting = new Map(
  Object.entries(state.messages)
    .filter(([, e]) => e.sent && (e.status === "retry" || stale(e) || (e.status === "failed" && e.reason?.startsWith("unknown-account:"))))
    .map(([id, e]) => [id, new Date(e.sent!).toISOString().slice(0, 10)])
)
const cutoff = option("--since") ?? new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10)
const since = [cutoff, ...waiting.values()].sort()[0]
const found = (
  JSON.parse(
    satchel("find", "--since", since, "-n", "100000", "--json").toString()
  ) as Found[]
).filter((m) => isBank(fromDomain(m.from_addr) ?? "") && (waiting.has(m.id) || new Date(m.date).toISOString().slice(0, 10) >= cutoff))

const now = new Date()
const batch = `mail-${now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`
const reasons: Record<string, number> = {}
const count = {
  bank: found.length,
  statements: 0,
  pdfs: 0,
  inserted: 0,
  duplicates: 0,
  conflicts: 0,
  skipped: 0,
  notices: 0,
  settled: 0,
  replaced: 0,
  unmatched: 0,
  failed: 0,
  retry: 0,
}

type Posted = {
  status: number
  inserted?: number
  duplicates?: number
  conflicts?: number
  settled?: number
  replaced?: number
  unmatched?: number
  error?: string
}

/** A statement PDF to /api/v1/statements, or notice rows to /api/v1/import, in this run's batch. */
async function post(
  what: { pdf: Uint8Array } | { rows: object[] }
): Promise<Posted> {
  const pdf = "pdf" in what
  const res = await fetch(
    pdf
      ? `${URL_BASE}/api/v1/statements?batch=${batch}`
      : `${URL_BASE}/api/v1/import`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token()}`,
        "content-type": pdf ? "application/pdf" : "application/json",
      },
      body: pdf
        ? what.pdf
        : JSON.stringify({ batch, source: "mail", transactions: what.rows }),
      signal: AbortSignal.timeout(180_000),
    }
  ).catch(() => null)
  const body = res ? await res.json().catch(() => ({})) : {}
  return { ...(body as Omit<Posted, "status">), status: res?.status ?? 0 }
}

/** What a response means for the mail: done, worth another try, or no use sending again. */
function outcome(result: Posted): { status: Entry["status"]; reason?: string } {
  if (result.status === 401 || result.status === 403) throw new Refused()
  if (result.status === 200) {
    count.inserted += result.inserted ?? 0
    count.duplicates += result.duplicates ?? 0
    count.conflicts += result.conflicts ?? 0
    count.settled += result.settled ?? 0
    count.replaced += result.replaced ?? 0
    count.unmatched += result.unmatched ?? 0
    return { status: "done" }
  }
  if (
    result.status === 0 ||
    result.status === 408 ||
    result.status === 421 ||
    result.status === 429 ||
    result.status >= 500
  )
    return { status: "retry", reason: `http-${result.status}` }
  const unknown = /^unknown account (\S+)$/.exec(result.error ?? "")?.[1]
  if (result.status === 422 && unknown)
    return { status: "failed", reason: `unknown-account:${unknown}` }
  // 4xx: no parser knows it, the totals differ, the password is wrong, or the account is unknown.
  return {
    status: "failed",
    reason: `http-${result.status}:${result.error ?? ""}`.slice(0, 120),
  }
}

/** The ledger's account ids, read once per run; null when they could not be read. */
let accounts: Set<string> | null | undefined
async function known() {
  if (accounts !== undefined) return accounts
  const res = await fetch(`${URL_BASE}/api/v1/accounts`, {
    headers: { authorization: `Bearer ${token()}` },
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null)
  if (res?.status === 401 || res?.status === 403) throw new Refused()
  // Unread, the server's own check decides for this run.
  const list = res?.ok
    ? ((await res.json().catch(() => null)) as { id: string }[] | null)
    : null
  accounts = Array.isArray(list) ? new Set(list.map((a) => a.id)) : null
  return accounts
}

/** The token was refused: nothing in this run can be imported, and no mail is to blame. */
class Refused extends Error {}

async function handle(m: Found) {
  // A Message-ID comes from the mail itself: never let one read as an option.
  if (m.id.startsWith("-")) throw new Error("bad message id")
  const copies = JSON.parse(
    satchel("where", m.id, "--json").toString()
  ) as Copy[]
  // What the archive holds for this mail; a new copy (Outlook's arriving late) is worth another look.
  const held = copies
    .map((c) => `${c.account}/${c.sha}`)
    .sort()
    .join(",")
  const seen = state.messages[m.id]
  // Looked at again: mail judged without a verified copy once a new copy arrives,
  // and a notice for an account that is in the ledger now.
  const again =
    (seen?.reason?.startsWith("unverified") && seen.copies !== held) ||
    stale(seen) ||
    (seen?.reason?.startsWith("unknown-account:") &&
      (await known())?.has(seen.reason.slice("unknown-account:".length)))
  if ((seen?.status === "done" || seen?.status === "failed") && !again) return
  const attempts = seen?.status === "retry" ? seen.attempts + 1 : 1
  const mark = (status: Entry["status"], kind: string, reason?: string) => {
    const final = status === "retry" && attempts >= TRIES ? "failed" : status
    // The same refusal of the same copies, already reported: not news.
    const told =
      final === "failed" &&
      seen?.status === "failed" &&
      seen.told &&
      seen.reason === reason &&
      seen.copies === held
    state.messages[m.id] = {
      status: final,
      kind,
      reason,
      attempts,
      at: now.toISOString(),
      copies: held,
      sent: m.date,
      gate: GATE_VERSION,
      ...(told ? { told } : {}),
    }
    if (final === "failed" && !told) {
      count.failed++
      const key = `${kind} ${(reason ?? "").split(":").slice(0, 2).join(":")}`
      reasons[key] = (reasons[key] ?? 0) + 1
      note(m.id, kind, reason ?? "")
    }
    if (final === "retry") count.retry++
  }
  const subject = m.subject ?? ""
  const pdfsOf = async (text: string) =>
    (await PostalMime.parse(Buffer.from(text, "latin1"))).attachments.filter(
      (a) =>
        a.mimeType === "application/pdf" || /\.pdf$/i.test(a.filename ?? "")
    )
  // Read the copies the bank sent to Outlook: only those carry Microsoft's own check of the sender.
  let raw: string | null = null
  let sender = ""
  let reason = "no-outlook-copy"
  for (const c of copies.filter((c) => c.account === "outlook")) {
    const text = satchel("show", c.sha).toString("latin1")
    const verdict = verifyOutlookCopy(text)
    if (verdict.ok) {
      raw = text
      sender = verdict.domain
      break
    }
    reason = verdict.reason
  }
  if (!raw) {
    // Mail that would not become a row is not worth a report.
    const any = copies[0]
      ? satchel("show", copies[0].sha).toString("latin1")
      : ""
    const kind = classify(subject, any ? (await pdfsOf(any)).length : 0)
    if (kind === "skip") {
      count.skipped++
      // Judged from a copy nobody verified: a later Outlook copy is read again.
      state.messages[m.id] = {
        status: "done",
        kind,
        reason: "unverified-skip",
        attempts,
        at: now.toISOString(),
        copies: held,
        sent: m.date,
        gate: GATE_VERSION,
      }
      return
    }
    // Outlook's copy can reach the archive a sync after the copy it forwarded elsewhere: wait for it before giving up.
    mark(
      reason === "no-outlook-copy" ? "retry" : "failed",
      kind,
      `unverified:${reason}`
    )
    return
  }
  // Sort by the subject of the copy that passed the check, not the archive's index.
  const verified = await PostalMime.parse(Buffer.from(raw, "latin1"))
  const pdfs = verified.attachments.filter(
    (a) => a.mimeType === "application/pdf" || /\.pdf$/i.test(a.filename ?? "")
  )
  const kind = classify(verified.subject ?? "", pdfs.length)
  if (kind === "skip") {
    count.skipped++
    state.messages[m.id] = {
      status: "done",
      kind,
      attempts,
      at: now.toISOString(),
      copies: held,
    }
    return
  }
  if (kind === "notice") {
    // A notice becomes provisional rows at once; the bank's statement replaces them later.
    const notice = parseNotice(
      sender,
      verified.subject ?? "",
      verified.html ?? "",
      m.id
    )
    if (!notice) {
      mark("failed", kind, "unparsed")
      return
    }
    count.notices++
    // An account the ledger does not have yet: no post, and the mail is read again once it does.
    const list = await known()
    const missing = list && notice.rows.find((r) => !list.has(r.account))
    if (missing) {
      mark("failed", kind, `unknown-account:${missing.account}`)
      return
    }
    if (DRY) return
    const result = await post({
      rows: notice.rows.map((r) => ({ ...r, provisional: true })),
    })
    const end = outcome(result)
    mark(end.status, kind, end.reason)
    return
  }
  count.statements++
  if (DRY) {
    count.pdfs += pdfs.length
    return
  }
  let worst: { status: Entry["status"]; reason?: string } = { status: "done" }
  for (const pdf of pdfs) {
    count.pdfs++
    const end = outcome(
      await post({ pdf: new Uint8Array(pdf.content as ArrayBuffer) })
    )
    // A statement can bring a new account: the next notice reads the list again.
    if (end.status === "done") accounts = undefined
    // A retry wins over a failure: the next run sends every PDF of the mail again, and repeats are skipped.
    if (
      end.status === "retry" ||
      (end.status === "failed" && worst.status === "done")
    )
      worst = end
  }
  mark(worst.status, kind, worst.reason)
}

let refused = false
for (const m of found) {
  try {
    await handle(m)
  } catch (error) {
    if (error instanceof Refused) {
      refused = true
      break
    }
    // One unreadable copy or mail costs that mail one try, not the run.
    const seen = state.messages[m.id]
    // Already imported, or given up on and reported: leave it so, or it would be posted or reported again.
    // An entry an older gate judged is the exception: it goes through the bounded retries below.
    if ((seen?.status === "done" || seen?.status === "failed") && !stale(seen))
      continue
    const attempts = seen?.status === "retry" ? seen.attempts + 1 : 1
    state.messages[m.id] = {
      status: attempts >= TRIES ? "failed" : "retry",
      kind: seen?.kind ?? "unknown",
      reason: "read-error",
      attempts,
      at: now.toISOString(),
      copies: seen?.copies,
      sent: seen?.sent ?? m.date,
      gate: GATE_VERSION,
    }
    if (attempts >= TRIES) {
      count.failed++
      reasons["unknown read-error"] = (reasons["unknown read-error"] ?? 0) + 1
      note(m.id, "unknown", "read-error")
    } else count.retry++
  }
  save()
}
save()

/** Tells home what failed, once per mail; mail not told yet is told on the next run. */
async function tell() {
  if (refused && !DRY && !flag("--no-notify"))
    await send(
      "finance-mail：finance 拒絕了匯入 token(401 或 403)，這輪沒有匯入任何信。下一輪會重試。"
    )
  if (count.unmatched && !DRY && !flag("--no-notify"))
    await send(
      `finance-mail：對帳單期間內有 ${count.unmatched} 筆暫記列沒對到對帳單的列。它們留在帳本裡，標著「暫記」。`
    )
  const untold = Object.entries(state.messages).filter(
    ([, e]) => e.status === "failed" && !e.told
  )
  if (!untold.length || DRY || flag("--no-notify")) return
  const by = new Map<string, number>()
  for (const [, e] of untold) {
    const key = `${e.kind} ${(e.reason ?? "").split(":")[0]}`
    by.set(key, (by.get(key) ?? 0) + 1)
  }
  const text = [
    `finance-mail：${untold.length} 封銀行信沒有記進帳本。`,
    ...[...by].map(([k, n]) => `- ${k}：${n} 封`),
    `明細在 kilo ${FAILURES}(本機，0600)。`,
  ].join("\n")
  if (!(await send(text))) return
  for (const [, e] of untold) e.told = true
  save()
}

/** One message to the home conversation through kilod; false when it was not taken. */
function send(text: string) {
  return new Promise<boolean>((resolve) => {
    let data = ""
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    const socket = connect(SOCKET)
    socket.setTimeout(30_000, () => done(false))
    socket.on("error", () => done(false))
    socket.on("close", () => done(false))
    socket.on("connect", () =>
      socket.write(
        `${JSON.stringify({ notify_home: text, from: "finance" })}\n`
      )
    )
    socket.on("data", (chunk) => {
      data += chunk
      if (!data.includes("\n")) return
      try {
        done(JSON.parse(data.split("\n")[0]).ok === true)
      } catch {
        done(false)
      }
    })
  })
}
await tell()

console.log(
  JSON.stringify({
    event: "mail.run",
    batch,
    dry: DRY,
    refused,
    ...count,
    reasons,
  })
)
