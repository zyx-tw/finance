import { expect, test } from "bun:test"
import { classify, fromDomain, isBank, verifyOutlookCopy } from "./mail"

// Made-up mail: only the header shapes are real.
const mail = (lines: string[]) => `${lines.join("\r\n")}\r\n\r\nbody\r\n`
const MS =
  "Authentication-Results: mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.1)\r\n smtp.mailfrom=info.examplebank.test; dkim=pass (signature was verified)\r\n header.d=info.esunbank.com;dmarc=pass action=none header.from=info.esunbank.com;compauth=pass reason=100"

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
  expect(
    verifyOutlookCopy(
      mail([MS, "From: <service@info.esunbank.com>", "Subject: x"])
    )
  ).toEqual({ ok: true, domain: "info.esunbank.com" })
})

test("no DMARC record: Microsoft's DKIM pass for the bank's own domain stands in, for listed banks only", () => {
  // Taishin publishes no DMARC record, so Microsoft can only guess.
  const taishin = MS.replaceAll(
    "info.esunbank.com",
    "taishinbank.com.tw"
  ).replace("dmarc=pass", "dmarc=bestguesspass")
  expect(
    verifyOutlookCopy(mail([taishin, "From: <service@taishinbank.com.tw>"]))
  ).toEqual({ ok: true, domain: "taishinbank.com.tw" })
  // A domain not on the bank list gets nothing from the exception, even with its own DKIM pass.
  expect(
    verifyOutlookCopy(
      mail([
        taishin.replaceAll("taishinbank.com.tw", "shop.test"),
        "From: <service@shop.test>",
      ])
    )
  ).toEqual({ ok: false, reason: "not-a-bank" })
  // Another bank's signature does not vouch for Taishin.
  expect(
    verifyOutlookCopy(
      mail([
        taishin.replace("header.d=taishinbank.com.tw", "header.d=esunbank.com"),
        "From: <service@taishinbank.com.tw>",
      ])
    )
  ).toEqual({ ok: false, reason: "dkim" })
})

test("a result lower down, a failed DMARC or another domain is not", () => {
  // A forged result under a real one that fails.
  const failing = MS.replace("dmarc=pass", "dmarc=fail")
  expect(
    verifyOutlookCopy(mail([failing, MS, "From: <service@info.esunbank.com>"]))
  ).toEqual({ ok: false, reason: "dmarc" })
  // A forged result with nothing from Microsoft above it.
  expect(
    verifyOutlookCopy(
      mail([
        "Received: from x",
        MS.replace("mx.microsoft.com", "mx.evil.test"),
        MS,
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "no-receiver-result" })
  // DMARC passed for another domain than the one shown in From.
  expect(
    verifyOutlookCopy(
      mail([
        MS.replaceAll("info.esunbank.com", "mailer.evil.test"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "dmarc-domain" })
  // No DMARC policy: a DKIM signature of the bank's own domain is needed.
  const guess = MS.replace("dmarc=pass", "dmarc=bestguesspass")
  expect(
    verifyOutlookCopy(mail([guess, "From: <service@info.esunbank.com>"]))
  ).toEqual({ ok: true, domain: "info.esunbank.com" })
  expect(
    verifyOutlookCopy(
      mail([
        guess.replace("header.d=info.esunbank.com", "header.d=evil.test"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "dkim" })
  expect(
    verifyOutlookCopy(
      mail([
        guess.replace("dkim=pass", "dkim=fail"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "dkim" })
  // Two results in one header: not one receiver's own.
  expect(
    verifyOutlookCopy(
      mail([
        MS.replace("compauth=pass", "dmarc=pass header.from=info.esunbank.com"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "dmarc" })
  // A pass hidden in a comment, under the real fail.
  expect(
    verifyOutlookCopy(
      mail([
        MS.replace(
          "spf=pass (sender IP is 192.0.2.1)",
          "spf=fail (x; dmarc=pass header.from=info.esunbank.com )"
        ).replace(";dmarc=pass", ";dmarc=fail"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "dmarc" })
  // A pass hidden in a nested comment.
  expect(
    verifyOutlookCopy(
      mail([
        MS.replace(
          "spf=pass (sender IP is 192.0.2.1)",
          "spf=fail ((x); dmarc=pass header.from=info.esunbank.com )"
        ).replace(";dmarc=pass", ";dmarc=fail"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "dmarc" })
  // An unbalanced comment does not parse.
  expect(
    verifyOutlookCopy(
      mail([
        MS.replace("spf=pass (sender IP is 192.0.2.1)", "spf=pass (x"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "malformed" })
  // A bare CR inside the top header must not drop it and let a lower one count.
  expect(
    verifyOutlookCopy(
      mail([
        MS.replace("dmarc=pass", "x\rdmarc=fail"),
        MS,
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "malformed" })
  // A receiver id that only starts like Microsoft's.
  expect(
    verifyOutlookCopy(
      mail([
        MS.replace("mx.microsoft.com 1;", "mx.microsoft.com.evil.test 1;"),
        "From: <service@info.esunbank.com>",
      ])
    )
  ).toEqual({ ok: false, reason: "no-receiver-result" })
  // Not a bank at all, or two From headers.
  expect(verifyOutlookCopy(mail([MS, "From: <a@shop.test>"]))).toEqual({
    ok: false,
    reason: "not-a-bank",
  })
  expect(
    verifyOutlookCopy(
      mail([MS, "From: <service@info.esunbank.com>", "From: <a@shop.test>"])
    )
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
