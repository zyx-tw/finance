# Changelog

## [0.2.0](https://github.com/zyx-tw/finance/compare/v0.1.1...v0.2.0) (2026-12-21)


### Features

* home shows the month's spending per account and income by kind ([#73](https://github.com/zyx-tw/finance/issues/73)) ([7322373](https://github.com/zyx-tw/finance/commit/73223735c88169b96bfc63d330af86937242a911))
* **layout:** the zyx.tw frame standard from ui.zyx.tw ([#81](https://github.com/zyx-tw/finance/issues/81)) ([16e5489](https://github.com/zyx-tw/finance/commit/16e5489155804defd89032b5de4244fedcc2920b))
* **ledger:** tag a deposit as stipend, TA pay, assistant pay, travel, reimbursement or refund ([#65](https://github.com/zyx-tw/finance/issues/65)) ([d3b7ee1](https://github.com/zyx-tw/finance/commit/d3b7ee145fda364927d258445efd3778da5c7ac2)), closes [#64](https://github.com/zyx-tw/finance/issues/64)


### Bug fixes

* **corners:** keep the top corners fixed over a solid band on pages that scroll ([#76](https://github.com/zyx-tw/finance/issues/76)) ([f02f595](https://github.com/zyx-tw/finance/commit/f02f5959e98bfa17d830d737941f0df1f9327d67))
* **corners:** scroll the corners away instead of a fixed edge fade ([#74](https://github.com/zyx-tw/finance/issues/74)) ([a067b2f](https://github.com/zyx-tw/finance/commit/a067b2f56c04c3547d02435ed5347d54d9f95d64))
* **ingest:** a payment slip beside an imported statement no longer fails the mail ([#82](https://github.com/zyx-tw/finance/issues/82)) ([8f8867b](https://github.com/zyx-tw/finance/commit/8f8867be9494bc831cd375223aed030d6b435560)), closes [#80](https://github.com/zyx-tw/finance/issues/80)
* **ingest:** read bank mail with SATCHEL_PEEK so it stays unread ([#70](https://github.com/zyx-tw/finance/issues/70)) ([10984aa](https://github.com/zyx-tw/finance/commit/10984aa747850584034c1f0300f662b4485e194b))

## [0.1.1](https://github.com/zyx-tw/finance/compare/v0.1.0...v0.1.1) (2026-12-11)


### Bug fixes

* **ledger:** journal notes copied at settlement and validate a patch before writing ([#62](https://github.com/zyx-tw/finance/issues/62)) ([8c2f8b2](https://github.com/zyx-tw/finance/commit/8c2f8b2cdb165eabf2869d6e28afba296ddacf94)), closes [#59](https://github.com/zyx-tw/finance/issues/59) [#60](https://github.com/zyx-tw/finance/issues/60)

## [0.1.0](https://github.com/zyx-tw/finance/compare/v0.1.0...v0.1.0) (2026-12-10)


### Features

* a whole year as a period for the summary, the flow and the transactions ([#17](https://github.com/zyx-tw/finance/issues/17)) ([de05ba7](https://github.com/zyx-tw/finance/commit/de05ba717b193d18cac30c6282048cc3d8472c05))
* category suggestions from Claude for the inbox ([#4](https://github.com/zyx-tw/finance/issues/4)) ([8a5d815](https://github.com/zyx-tw/finance/commit/8a5d815c843d22c196bdf4cf90c7c5d046e8ac9a))
* import a bank's statement PDF as sent, with finance's own PDF password ([#7](https://github.com/zyx-tw/finance/issues/7)) ([85bad75](https://github.com/zyx-tw/finance/commit/85bad75a2d5f89ab242caeab41f88762b9e2df82))
* **import:** bank notices become provisional rows that statements replace ([#41](https://github.com/zyx-tw/finance/issues/41)) ([ce18fc0](https://github.com/zyx-tw/finance/commit/ce18fc00bc070df577fafa1f5bcfc845a2658a5c))
* ledger, statement import, recurring charges, card cycles and MCP ([#1](https://github.com/zyx-tw/finance/issues/1)) ([af8c00e](https://github.com/zyx-tw/finance/commit/af8c00e3e59091adef1183dcff6a2ec8e44b571d))
* **ledger:** a note on a transaction says what the payment was ([#52](https://github.com/zyx-tw/finance/issues/52)) ([16c02ef](https://github.com/zyx-tw/finance/commit/16c02efb5e0016ba89460e89f0c292178051eb46))
* Maple Mono NF CN replaces Sarasa Mono TC ([#10](https://github.com/zyx-tw/finance/issues/10)) ([e49d1aa](https://github.com/zyx-tw/finance/commit/e49d1aa0e70d253c61c197baad955f7824032d9a))
* no review, every row counts on import and the model files its own answers ([#9](https://github.com/zyx-tw/finance/issues/9)) ([c9f9413](https://github.com/zyx-tw/finance/commit/c9f94134c9e69b351d784e0de1ce9543f0508d2f))
* parsers for Taishin, SinoPac and Fubon savings, the Fubon student loan and SinoPac Securities ([#3](https://github.com/zyx-tw/finance/issues/3)) ([2136226](https://github.com/zyx-tw/finance/commit/213622683bba4ce580ca4f654902fb5209b4cd87))
* preview the 2 candidates for the main chart at ?preview ([#16](https://github.com/zyx-tw/finance/issues/16)) ([5777a63](https://github.com/zyx-tw/finance/commit/5777a636906c93fb8fb68e26e73439489c5e004b))
* revertable import batches and statement PDFs from bank mail ([#35](https://github.com/zyx-tw/finance/issues/35)) ([6c87924](https://github.com/zyx-tw/finance/commit/6c87924c1162fd74b0895888d68949085b7956a9))
* **statements:** CTBC through OCR, several PDF passwords, Taishin debit card ([#19](https://github.com/zyx-tw/finance/issues/19)) ([22d676d](https://github.com/zyx-tw/finance/commit/22d676d86632e4f3c40bc569a142e3385e826eb6))
* tabs one line of text tall, as in ui.zyx.tw ([#13](https://github.com/zyx-tw/finance/issues/13)) ([0df4bd4](https://github.com/zyx-tw/finance/commit/0df4bd4c0e2f5f464f628fc55f3037f19ea76653))
* the interface in Traditional Chinese ([#12](https://github.com/zyx-tw/finance/issues/12)) ([5b3f9d6](https://github.com/zyx-tw/finance/commit/5b3f9d67c04de700808782c38a2148466be64c6c))
* **ui:** a translucent blurred dialog, and field frames in the window frame's color ([#25](https://github.com/zyx-tw/finance/issues/25)) ([7ac6045](https://github.com/zyx-tw/finance/commit/7ac6045df59690f2a50bdf7dffb81da9fdbfe466))
* **ui:** glyph charts and an ascii sign-in for the overview ([#21](https://github.com/zyx-tw/finance/issues/21)) ([d0d1eeb](https://github.com/zyx-tw/finance/commit/d0d1eeb956363025340b1e41d9874ca2f032da6c))
* **ui:** show the site's name after the mark, as ui.zyx.tw does ([#26](https://github.com/zyx-tw/finance/issues/26)) ([d611c24](https://github.com/zyx-tw/finance/commit/d611c24a591338f9efb1e5d48ad2c5415474cc4e))
* use the shared zyx.tw icon ([#27](https://github.com/zyx-tw/finance/issues/27)) ([93e51af](https://github.com/zyx-tw/finance/commit/93e51af6bca0205a2010168d9919e864e7559d69))


### Bug fixes

* center the sign-in block in the viewport ([#6](https://github.com/zyx-tw/finance/issues/6)) ([fcb4a99](https://github.com/zyx-tw/finance/commit/fcb4a99ae367f3d276da685efa55df00da79d7df))
* flow labels never overlap ([#18](https://github.com/zyx-tw/finance/issues/18)) ([0dde65d](https://github.com/zyx-tw/finance/commit/0dde65d906d24c6b26ad94428019fe0f9390d144))
* **ingest:** Taishin card interest and automatic debit payments ([#20](https://github.com/zyx-tw/finance/issues/20)) ([d91932e](https://github.com/zyx-tw/finance/commit/d91932e593271ebee2662820fa5c16eaf99b6513))
* **ledger:** pair as many notices as can pair; mail runner retries ([#48](https://github.com/zyx-tw/finance/issues/48)) ([f4fc833](https://github.com/zyx-tw/finance/commit/f4fc833dba65934c3ed5ecdd69bd97da5bdd67be))
* **ledger:** settle returned notices again and count unmatched over whole cycles ([#49](https://github.com/zyx-tw/finance/issues/49)) ([84b9cb3](https://github.com/zyx-tw/finance/commit/84b9cb3521edd59777087dfc0acfcee62b8993b8))
* **mail:** find Microsoft's result by position, with or without its id ([#53](https://github.com/zyx-tw/finance/issues/53)) ([305d77e](https://github.com/zyx-tw/finance/commit/305d77eec7cd0331fb502ec8664c3d2c9cf0d152))
* money sent to an account number is a transfer, and no row stays uncategorized ([#11](https://github.com/zyx-tw/finance/issues/11)) ([657d455](https://github.com/zyx-tw/finance/commit/657d455d9c01763e70e6fb7bb052f2c0953037e7))
* money sent to an account outside the ledger is spending, not a transfer ([#14](https://github.com/zyx-tw/finance/issues/14)) ([002971b](https://github.com/zyx-tw/finance/commit/002971bcb50f08ff7c200a8ca9ecee6bcada7f30))
* one action on the overview, next dates that never passed, 4 tabs that fit a phone ([#8](https://github.com/zyx-tw/finance/issues/8)) ([c422486](https://github.com/zyx-tw/finance/commit/c422486fe0a53be29d31da5c0b06a755c2facc5c))
* **revert:** keep pairs with handed rows and re-paired deposits; report id conflicts ([#44](https://github.com/zyx-tw/finance/issues/44)) ([0a5da53](https://github.com/zyx-tw/finance/commit/0a5da537d70681f95fe1384878b148f8ace8b54c))
* **sign-in:** English sign-in screen ([#32](https://github.com/zyx-tw/finance/issues/32)) ([e2f3950](https://github.com/zyx-tw/finance/commit/e2f39508326b4959bd0c7fc9fa519d76fb9f0cb4))
* **sign-in:** go straight to auth.zyx.tw when signed out ([#33](https://github.com/zyx-tw/finance/issues/33)) ([0598b11](https://github.com/zyx-tw/finance/commit/0598b115605b9a4878eab4df8eed70421d73a17e))
* text sign-out in the top right corner, no icon buttons ([#2](https://github.com/zyx-tw/finance/issues/2)) ([487d2ce](https://github.com/zyx-tw/finance/commit/487d2cee804b67d8554f8089da9074f2cc9c75d6))
* **theme:** whiter page background ([#30](https://github.com/zyx-tw/finance/issues/30)) ([f01bb7f](https://github.com/zyx-tw/finance/commit/f01bb7f45c8365331a7db422d30ebd4559bb6a4b))
* **ui:** one Finance on the sign-in screen, with no box behind it ([#22](https://github.com/zyx-tw/finance/issues/22)) ([e2694b4](https://github.com/zyx-tw/finance/commit/e2694b4a1731b91f6dafb9a8b023b6c135f89f89))
* **ui:** set the corners 12px in, as ui.zyx.tw does ([#24](https://github.com/zyx-tw/finance/issues/24)) ([565d16a](https://github.com/zyx-tw/finance/commit/565d16a79c9f4532199aca59835e452771620c8a))
* **web:** chart labels in the caption size, drop dark-theme comments ([#34](https://github.com/zyx-tw/finance/issues/34)) ([d6dd0d7](https://github.com/zyx-tw/finance/commit/d6dd0d70cd2d223760ea432015684ac901bc0c03))


### Continuous integration

* align with the house repo standard ([#56](https://github.com/zyx-tw/finance/issues/56)) ([63b425b](https://github.com/zyx-tw/finance/commit/63b425b20d6395d819a2e01f822d18d3b888d7f8))
