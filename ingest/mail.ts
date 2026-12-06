// Bank mail, read from the local satchel archive, turned into what finance imports.
// Pure functions only: the runner that reads the archive and posts is mail-cli.ts.

/** The banks whose mail may become ledger rows. A sender must be one of these domains or below one. */
export const BANK_DOMAINS = [
  "cathaybk.com.tw",
  "esunbank.com",
  "taishinbank.com.tw",
  "sinopac.com",
  "banksinopac.com.tw",
  "taipeifubon.com.tw",
  "nextbank.com.tw",
  "sinotrade.com.tw",
]

export const isBank = (domain: string) =>
  BANK_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))

/** Header lines in order, folded lines joined, names lower case. Only the header block is read. */
export function headers(raw: string): { name: string; value: string }[] {
  const end = raw.search(/\r?\n\r?\n/)
  const block = (end < 0 ? raw : raw.slice(0, end)).replace(/\r?\n[ \t]+/g, " ")
  return block
    .split(/\r?\n/)
    .map((line) => /^([!-9;-~]+):\s*(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ name: m[1].toLowerCase(), value: m[2].trim() }))
}

/** The domain of the single address in a From header, or null when there is not exactly one. */
export function fromDomain(from: string | undefined): string | null {
  if (!from) return null
  const addresses = from.match(/[^\s<>"@,]+@[^\s<>"@,]+/g) ?? []
  if (addresses.length !== 1) return null
  return addresses[0]
    .split("@")[1]
    .replace(/[>.]+$/, "")
    .toLowerCase()
}

export type Verdict =
  { ok: true; domain: string } | { ok: false; reason: string }

/**
 * Whether a copy fetched from the Outlook mailbox really came from a bank.
 * Microsoft puts its own Authentication-Results at the top when the mail
 * arrives; any such header lower down came with the mail and proves nothing.
 * Its DMARC result must pass for the very domain in From, and that domain must
 * be a bank's. A copy from any other mailbox is not trusted here.
 */
export function verifyOutlookCopy(raw: string): Verdict {
  const all = headers(raw)
  const froms = all.filter((h) => h.name === "from")
  if (froms.length !== 1) return { ok: false, reason: "from" }
  const domain = fromDomain(froms[0].value)
  if (!domain) return { ok: false, reason: "from" }
  if (!isBank(domain)) return { ok: false, reason: "not-a-bank" }
  const top = all.find((h) => h.name === "authentication-results")
  // The receiver's id is the header's first word, exactly; "mx.microsoft.com.other.test" is someone else.
  if (!top || !/^mx\.microsoft\.com(\s+\d+)?\s*;/i.test(top.value))
    return { ok: false, reason: "no-receiver-result" }
  // One result per header: a second dmarc= means the header is not one receiver's own.
  if ((top.value.match(/\bdmarc=/gi) ?? []).length !== 1)
    return { ok: false, reason: "dmarc" }
  const dmarc = /(?:^|;)\s*dmarc=(\w+)[^;]*?header\.from=([^\s;]+)/i.exec(
    top.value
  )
  if (!dmarc) return { ok: false, reason: "dmarc" }
  if (dmarc[2].toLowerCase() !== domain)
    return { ok: false, reason: "dmarc-domain" }
  const result = dmarc[1].toLowerCase()
  if (result === "bestguesspass") {
    // The bank publishes no DMARC policy, so Microsoft guessed. Then a valid DKIM signature
    // of the From domain itself, or of a bank domain it sits under, must vouch for the mail.
    const signer = /(?:^|;)\s*dkim=pass\b[^;]*?header\.d=([^\s;]+)/i
      .exec(top.value)?.[1]
      .toLowerCase()
    if (
      !signer ||
      !isBank(signer) ||
      !(domain === signer || domain.endsWith(`.${signer}`))
    )
      return { ok: false, reason: "dkim" }
  } else if (result !== "pass") return { ok: false, reason: "dmarc" }
  return { ok: true, domain }
}

export type Kind = "statement" | "notice" | "skip"

/**
 * What a bank mail is for the ledger: a statement (its PDF goes to
 * /api/v1/statements), a notice of one or more transactions (read later, in
 * stage 2), or nothing (sign-in alerts, announcements, offers).
 */
export function classify(subject: string, pdfs: number): Kind {
  if (pdfs > 0 && /對帳單|帳單/.test(subject)) return "statement"
  if (
    /消費彙整通知|交易扣款成功|交易即時訊息通知|每日帳務訊息通知|繳款入帳彙整通知/.test(
      subject
    )
  )
    return "notice"
  return "skip"
}
