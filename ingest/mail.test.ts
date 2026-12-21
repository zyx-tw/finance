import { expect, test } from "bun:test"
import {
  classify,
  fromDomain,
  isBank,
  NO_PARSER,
  statementEnd,
  verifyOutlookCopy,
} from "./mail"

// Made-up mail: only the header shapes are real. The order is Outlook's,
// as measured on real copies: Microsoft's hops, its result and its SPF line
// above the hop where the mail came in from the internet, the sender's headers
// below, Exchange's own fields last.
const mail = (lines: string[]) => `${lines.join("\r\n")}\r\n\r\nbody\r\n`
const MS =
  "Authentication-Results: mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.1)\r\n smtp.mailfrom=info.examplebank.test; dkim=pass (signature was verified)\r\n header.d=info.esunbank.com;dmarc=pass action=none header.from=info.esunbank.com;compauth=pass reason=100"
/** The same result as Microsoft also writes it, with no receiver id. */
const BARE = MS.replace("mx.microsoft.com 1; ", "")
const INTERNAL =
  "Received: from AB1PR01MB0001.ausprd01.prod.outlook.com (::1) by AB2PR01MB0002.ausprd01.prod.outlook.com with HTTPS; Thu, 10 Dec 2026 07:02:40 +0000"
const SPF =
  "Received-SPF: Pass (protection.outlook.com: domain of info.examplebank.test designates 192.0.2.1 as permitted sender)"
const HOP =
  "Received: from mail.examplebank.test (192.0.2.1) by AB3PEPF00000001.mail.protection.outlook.com (10.0.0.1) with Microsoft SMTP Server id 15.20.1.1 via Frontend Transport"
const EXCHANGE = [
  "X-MS-Exchange-Organization-AuthSource: AB3PEPF00000001.namprd03.prod.outlook.com",
  "X-MS-Exchange-Organization-AuthAs: Anonymous",
]
/** A copy as Outlook stores it: `result` on top, `sender` the headers the sender wrote. */
const outlook = (
  result: string,
  sender: string[] = ["From: <service@info.esunbank.com>"],
  exchange = EXCHANGE
) => mail([INTERNAL, result, SPF, HOP, ...sender, ...exchange])
const FROM = "From: <service@info.esunbank.com>"

test("a bank is its domain or one below it, nothing that only ends the same", () => {
  expect(isBank("info.esunbank.com")).toBe(true)
  expect(isBank("esunbank.com")).toBe(true)
  expect(isBank("fake-esunbank.com")).toBe(false)
  expect(isBank("esunbank.com.evil.test")).toBe(false)
})

test("From must hold exactly one mailbox, read from its angle brackets", () => {
  expect(
    fromDomain('"service@info.esunbank.com" <service@info.esunbank.com>')
  ).toBe("info.esunbank.com")
  expect(fromDomain('"a@info.esunbank.com"@evil.test')).toBeNull()
  expect(fromDomain("service@info.esunbank.com")).toBe("info.esunbank.com")
  expect(fromDomain("玉山銀行 <service@info.esunbank.com>")).toBe(
    "info.esunbank.com"
  )
  expect(fromDomain("a@x.test, b@y.test")).toBeNull()
  expect(fromDomain("a@evil.test, <service@info.esunbank.com>")).toBeNull()
  expect(fromDomain("(x <service@info.esunbank.com>")).toBeNull()
  expect(fromDomain(undefined)).toBeNull()
})

test("Microsoft's own result at the top, passing DMARC for the From domain, is a bank's mail", () => {
  expect(verifyOutlookCopy(outlook(MS, [FROM, "Subject: x"]))).toEqual({
    ok: true,
    domain: "info.esunbank.com",
  })
  // Microsoft also writes the result with no receiver id (seen from 2026-12-03 on).
  expect(verifyOutlookCopy(outlook(BARE, [FROM, "Subject: x"]))).toEqual({
    ok: true,
    domain: "info.esunbank.com",
  })
})

test("no DMARC record: Microsoft's DKIM pass for the bank's own domain stands in, for listed banks only", () => {
  // Taishin publishes no DMARC record, so Microsoft can only guess.
  const taishin = MS.replaceAll(
    "info.esunbank.com",
    "taishinbank.com.tw"
  ).replace("dmarc=pass", "dmarc=bestguesspass")
  expect(
    verifyOutlookCopy(outlook(taishin, ["From: <service@taishinbank.com.tw>"]))
  ).toEqual({ ok: true, domain: "taishinbank.com.tw" })
  // A domain not on the bank list gets nothing from the exception, even with its own DKIM pass.
  expect(
    verifyOutlookCopy(
      outlook(taishin.replaceAll("taishinbank.com.tw", "shop.test"), [
        "From: <service@shop.test>",
      ])
    )
  ).toEqual({ ok: false, reason: "not-a-bank" })
  // Another bank's signature does not vouch for Taishin.
  expect(
    verifyOutlookCopy(
      outlook(
        taishin.replace("header.d=taishinbank.com.tw", "header.d=esunbank.com"),
        ["From: <service@taishinbank.com.tw>"]
      )
    )
  ).toEqual({ ok: false, reason: "dkim" })
})

test("a result the sender wrote never counts, with Microsoft's id or without", () => {
  const forged = MS
  const failing = MS.replace("dmarc=pass", "dmarc=fail")
  // Microsoft's real result fails; a passing one injected below it, either shape.
  for (const extra of [MS, BARE])
    expect(verifyOutlookCopy(outlook(failing, [extra, FROM]))).toEqual({
      ok: false,
      reason: "no-receiver-result",
    })
  // Same, with Microsoft's real result also id-less.
  expect(
    verifyOutlookCopy(
      outlook(BARE.replace("dmarc=pass", "dmarc=fail"), [BARE, FROM])
    )
  ).toEqual({ ok: false, reason: "no-receiver-result" })
  // A forged result with no Microsoft hop at all.
  expect(
    verifyOutlookCopy(mail(["Received: from x", forged, FROM, ...EXCHANGE]))
  ).toEqual({ ok: false, reason: "no-ingress" })
  expect(verifyOutlookCopy(mail([BARE, FROM, ...EXCHANGE]))).toEqual({
    ok: false,
    reason: "no-ingress",
  })
  // Real hops on top but no result from Microsoft; the sender's result and a
  // forged internet hop below the real one.
  expect(
    verifyOutlookCopy(
      mail([
        INTERNAL,
        SPF,
        HOP,
        BARE,
        HOP.replace("AB3PEPF00000001", "EVIL0001"),
        FROM,
        ...EXCHANGE,
      ])
    )
  ).toEqual({ ok: false, reason: "no-receiver-result" })
  // A forged hop host that only starts like Microsoft's is not a hop.
  expect(
    verifyOutlookCopy(
      mail([
        BARE,
        HOP.replace(
          ".mail.protection.outlook.com",
          ".mail.protection.outlook.com.evil.test"
        ),
        FROM,
        ...EXCHANGE,
      ])
    )
  ).toEqual({ ok: false, reason: "no-ingress" })
  // A sender's header placed above the hop is not Outlook's layout.
  expect(
    verifyOutlookCopy(mail([INTERNAL, MS, FROM, SPF, HOP, ...EXCHANGE]))
  ).toEqual({ ok: false, reason: "above-ingress" })
  // Exchange's fields must name the same hop, once each, as mail from the internet.
  for (const exchange of [
    [],
    [EXCHANGE[0]],
    [EXCHANGE[1]],
    [EXCHANGE[0].replace("AB3PEPF00000001", "XY9PEPF00000009"), EXCHANGE[1]],
    [...EXCHANGE, EXCHANGE[1].replace("Anonymous", "Internal")],
    [EXCHANGE[0], "X-MS-Exchange-Organization-AuthAs: Internal"],
  ])
    expect(verifyOutlookCopy(outlook(BARE, [FROM], exchange))).toEqual({
      ok: false,
      reason: "not-from-internet",
    })
  // compauth= exactly once: none, or a fake second one.
  expect(
    verifyOutlookCopy(outlook(BARE.replace(";compauth=pass reason=100", ""), [FROM]))
  ).toEqual({ ok: false, reason: "compauth" })
  expect(
    verifyOutlookCopy(
      outlook(BARE.replace("compauth=pass", "compauth=fail;compauth=pass"), [FROM])
    )
  ).toEqual({ ok: false, reason: "compauth" })
  // A second dmarc= in the id-less result.
  expect(
    verifyOutlookCopy(
      outlook(
        BARE.replace("dmarc=pass", "dmarc=fail").replace(
          "compauth=pass",
          "dmarc=pass header.from=info.esunbank.com;compauth=pass"
        ),
        [FROM]
      )
    )
  ).toEqual({ ok: false, reason: "dmarc" })
  // An id that is neither Microsoft's nor absent.
  expect(
    verifyOutlookCopy(outlook(MS.replace("mx.microsoft.com 1;", "mx.evil.test 1;"), [FROM]))
  ).toEqual({ ok: false, reason: "no-receiver-result" })
})

test("a failed DMARC or another domain is not a bank's mail", () => {
  expect(
    verifyOutlookCopy(outlook(MS.replace("dmarc=pass", "dmarc=fail"), [FROM]))
  ).toEqual({ ok: false, reason: "dmarc" })
  expect(
    verifyOutlookCopy(outlook(BARE.replace("dmarc=pass", "dmarc=fail"), [FROM]))
  ).toEqual({ ok: false, reason: "dmarc" })
  // DMARC passed for another domain than the one shown in From.
  expect(
    verifyOutlookCopy(
      outlook(MS.replaceAll("info.esunbank.com", "mailer.evil.test"), [FROM])
    )
  ).toEqual({ ok: false, reason: "dmarc-domain" })
  // No DMARC policy: a DKIM signature of the bank's own domain is needed.
  const guess = MS.replace("dmarc=pass", "dmarc=bestguesspass")
  expect(verifyOutlookCopy(outlook(guess, [FROM]))).toEqual({
    ok: true,
    domain: "info.esunbank.com",
  })
  expect(
    verifyOutlookCopy(
      outlook(guess.replace("header.d=info.esunbank.com", "header.d=evil.test"), [FROM])
    )
  ).toEqual({ ok: false, reason: "dkim" })
  expect(
    verifyOutlookCopy(outlook(guess.replace("dkim=pass", "dkim=fail"), [FROM]))
  ).toEqual({ ok: false, reason: "dkim" })
  // Two results in one header: not one receiver's own.
  expect(
    verifyOutlookCopy(
      outlook(
        MS.replace("compauth=pass", "dmarc=pass header.from=info.esunbank.com;compauth=pass"),
        [FROM]
      )
    )
  ).toEqual({ ok: false, reason: "dmarc" })
  // A pass hidden in a comment, under the real fail.
  expect(
    verifyOutlookCopy(
      outlook(
        MS.replace(
          "spf=pass (sender IP is 192.0.2.1)",
          "spf=fail (x; dmarc=pass header.from=info.esunbank.com )"
        ).replace(";dmarc=pass", ";dmarc=fail"),
        [FROM]
      )
    )
  ).toEqual({ ok: false, reason: "dmarc" })
  // A pass hidden in a nested comment.
  expect(
    verifyOutlookCopy(
      outlook(
        MS.replace(
          "spf=pass (sender IP is 192.0.2.1)",
          "spf=fail ((x); dmarc=pass header.from=info.esunbank.com )"
        ).replace(";dmarc=pass", ";dmarc=fail"),
        [FROM]
      )
    )
  ).toEqual({ ok: false, reason: "dmarc" })
  // An unbalanced comment does not parse.
  expect(
    verifyOutlookCopy(
      outlook(MS.replace("spf=pass (sender IP is 192.0.2.1)", "spf=pass (x"), [FROM])
    )
  ).toEqual({ ok: false, reason: "malformed" })
  // A bare CR inside the top header must not drop it and let a lower one count.
  expect(
    verifyOutlookCopy(outlook(MS.replace("dmarc=pass", "x\rdmarc=fail"), [MS, FROM]))
  ).toEqual({ ok: false, reason: "malformed" })
  // A receiver id that only starts like Microsoft's.
  expect(
    verifyOutlookCopy(
      outlook(MS.replace("mx.microsoft.com 1;", "mx.microsoft.com.evil.test 1;"), [FROM])
    )
  ).toEqual({ ok: false, reason: "no-receiver-result" })
  // Not a bank at all, or two From headers.
  expect(verifyOutlookCopy(outlook(MS, ["From: <a@shop.test>"]))).toEqual({
    ok: false,
    reason: "not-a-bank",
  })
  expect(
    verifyOutlookCopy(outlook(MS, [FROM, "From: <a@shop.test>"]))
  ).toEqual({ ok: false, reason: "from" })
})

test("a statement needs its PDF; sign-in alerts and offers are skipped", () => {
  expect(classify("某銀行2026年11月綜合對帳單", 1)).toBe("statement")
  expect(classify("某銀行綜合對帳單", 0)).toBe("skip")
  expect(classify("2026年11月信用卡帳單", 1)).toBe("statement")
  expect(classify("某銀行消費彙整通知", 0)).toBe("notice")
  expect(classify("行動銀行成功登入通知", 0)).toBe("skip")
  expect(classify("限時優惠", 1)).toBe("skip")
})

test("a statement mail is done when its statement imports beside a slip no parser knows", () => {
  const slip = { status: "failed" as const, reason: `http-422:${NO_PARSER}` }
  expect(statementEnd([{ status: "done" }, slip])).toEqual({ status: "done" })
  expect(statementEnd([slip, { status: "done" }])).toEqual({ status: "done" })
})

test("a statement mail still fails when nothing imports or a statement is refused", () => {
  const slip = { status: "failed" as const, reason: `http-422:${NO_PARSER}` }
  expect(statementEnd([slip])).toEqual(slip)
  const totals = { status: "failed" as const, reason: "http-422:totals differ" }
  expect(statementEnd([{ status: "done" }, totals])).toEqual(totals)
  const retry = { status: "retry" as const, reason: "http-502" }
  expect(statementEnd([{ status: "done" }, slip, retry])).toEqual(retry)
  expect(statementEnd([])).toEqual({ status: "done" })
})
