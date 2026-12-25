# Spec: PayNow paid straight to the studio, without Stripe

**Question.** How can each studio (Tenant) take PayNow into its own bank account, with no Stripe involved, so it no longer pays [Stripe's 1.3% PayNow fee](https://stripe.com/en-sg/pricing/local-payment-methods)? The studio enters its PayNow details in the staff portal. Our checkout shows a PayNow QR made for that one sale, with the amount and a unique reference. The sale is confirmed once the money is seen.

**Status:** a smaller version is built: the studio uploads its own QR picture and staff confirm each payment (`be/docs/adr/0016-paynow-is-paid-to-the-studio-and-confirmed-by-staff.md`). The per-sale QR, the bank alerts and the bank APIs below are not built. Researched 20 December 2026. Code references are to `staging` at `53a1dfa2`.

**Builds on** [`research-paynow-custom-payment-method.md`](research-paynow-custom-payment-method.md) (17 December 2026), called "the prior research" below. It already covers why not to use a Stripe custom payment method, who can register PayNow Corporate, UEN suffixes, bank fees, the surcharge ban, refunds, "never accept a screenshot", the bank API options, and what our code does today. This spec does not repeat that work. It fills the gaps the prior research left open: the QR field codes, how confirmation can be automated, the regulatory position, the UX, and a design for our codebase.

**Vocabulary:** `be/CONTEXT.md` § Purchase, Balance, Open Purchase, Receipt, Payment Account, Account of Record, Entity. Studio names in examples are made up. `NORTHWIND` is one of the repo's invented test studios.

---

## Short answer

1. **It can be done without Stripe, and most likely without a licence.** The money goes from the member's bank straight to the studio's bank. We only show a QR and record what happened. MAS treats providers that "[process only data (e.g. payment instructions) and not money](https://www.mas.gov.sg/contact-us/faqs/payments-faqs/payments-service-licensing-faqs)" as outsourcing services, not as payment services. This is not legal advice (see [§5](#5-regulatory-and-tax)).
2. **The QR format is EMVCo's, but no public source defines PayNow's own fields.** The outer structure, amount, reference and CRC come from the [EMVCo merchant-presented QR specification](#sources), and our CRC reproduces EMVCo's own worked example. The PayNow part is ID `26` with `SG.PAYNOW`, sub-tags for proxy type (`2` = UEN), proxy, "amount editable" and expiry. Only community code describes those sub-tags. **Unconfirmed** until the studio's bank sends its specification, which DBS says [banks provide](https://www.dbs.com.sg/sme/paynow). Write the generator ourselves (about 80 lines). Do not depend on an npm package.
3. **A PayNow QR is not single-use, and its expiry is only a date.** A member can pay the same QR twice, or pay it late ([community reports](https://gist.github.com/chengkiang/7e1c4899768245570cc49c7d23bc394c)). Only Stripe's PayNow [rejects a second payment](https://docs.stripe.com/payments/paynow). Our app must run its own time limit and handle duplicate, late, wrong-amount and missing-reference payments.
4. **The reference reaches the studio, at least at DBS.** DBS puts the QR's reference, up to 25 characters, on the studio's statement as the [customer reference](https://www.dbs.com.sg/sme/paynow), next to the payer's name and the amount. For UOB and OCBC this is **unconfirmed**.
5. **Confirmation, phase 1: staff mark payments received, from a queue.** The member can tap "I've paid" to push their payment up the queue, and that tap never grants anything. The studio turns on its bank's free alerts for incoming PayNow, so staff know when to look ([UOB](https://www.uob.com.sg/assets/web-resources/business/pdf/digital/uob-ealerts/ealert-maintenance-form.pdf): email alerts are free, real time, and can be limited to incoming PayNow).
6. **Phase 2: the studio forwards its bank's alert emails to an address we give it.** We already do this for ClassPass. Each alert becomes a *suggested match* that staff confirm with one tap. Confirm automatically only once real sample emails prove the sender, the signature, and that the alert shows the reference and account. For a high-volume studio, phase 3 is [DBS RAPID's inward credit notification](https://www.dbs.com.sg/sme/day-to-day/ways-to-bank/rapid/collectsmart). It costs S$100 a month per account, and DBS can deliver it to a third party such as us, on the studio's authorised instruction. It pays for itself above about S$7,700 of PayNow sales a month.
7. **In our code**, PayNow details belong to the Tenant, not the Entity, because an Entity is a catalogue axis and not a legal company. We need three new tables, with `tenant_id` and Row-Level Security as usual. The one hard refactor: the Stripe webhook grants each kind of sale inline, so its grant steps must become one function that both the webhook and "mark received" call. Balance, Receipts, Finance and Refunds read only `stripe_payments` today, so each must learn the new rows. Phase 1 is roughly 3 to 4 developer-weeks.
8. **The saving is Stripe's fee, not tax.** GST is charged on what the studio [sells](https://www.iras.gov.sg/taxes/goods-services-tax-%28gst%29/basics-of-gst/goods-and-services-tax-(gst)-what-it-is-and-how-it-works), however the member pays. Income tax is unchanged too. The studio still may not add a PayNow surcharge (prior research § "No surcharge allowed").

---

## 1. Requirements checklist

### 1.1 What the studio enters in the settings form

The form is at **Admin > Payments > PayNow** in fe-portal. There is one set of details per Tenant (see [§4.1](#41-per-tenant-not-per-entity)).

| Field | Required | Validation | Why | Shown to member? |
|---|---|---|---|---|
| UEN | Yes | Trimmed and upper-cased. Must match one of the three UEN shapes: `^\d{8}[A-Z]$` (business), `^\d{9}[A-Z]$` (local company), `^[TSR]\d{2}[A-Z]{2}\d{4}[A-Z]$` (other entity). Shapes from [python-stdnum](https://sources.debian.org/data/main/p/python-stdnum/2.1-3/stdnum/sg/uen.py) and [a guide](https://www.cleartax.com/sg/en/unique-entity-number-uen); uen.gov.sg refused automated access. Check the check letter as a **warning only**, because its algorithm is not published by ACRA | The PayNow proxy | Yes, with a "Copy UEN" button |
| UEN suffix | No | Empty, or exactly 3 characters `^[A-Z0-9]{3}$`, upper-cased. With the UEN it is at most 13 characters | A separate PayNow ID for online sales ([prior research](research-paynow-custom-payment-method.md) item 3) | Joined to the UEN |
| Account name as the bank shows it | Yes | 1 to 140 characters, printable. Must be **exactly** what the admin's own banking app shows when paying the test QR (see "Verify" below) | Members see this name before they authorise. Telling them what to expect stops them abandoning the payment, and helps them spot a fake | Yes: "You'll see *NORTHWIND YOGA PTE. LTD.*" |
| Name inside the QR | Derived | The first 25 characters of the account name, in the EMVCo character set. Not editable | Tag `59` allows [at most 25 characters](#sources) | No |
| Bank | Yes | One of `dbs_posb`, `uob`, `ocbc`, `other` | Decides the instructions we show and, in phase 2, the alert parser | No |
| Last 4 digits of the receiving account | Phase 2 | `^\d{4}$` | Lets an alert be checked against the right account (see [§3.2](#32-bank-alert-emails-forwarded-to-us)) | No |
| QR time limit | Yes, default 30 minutes | Whole minutes from 15 to 120 | How long the member has to pay. Stripe [uses 1 hour](https://docs.stripe.com/payments/paynow) | Yes, as a countdown |
| Review window | Yes, default 48 hours | Whole hours from 12 to 168 | How long staff have to confirm, during which a capped Promo Code stays held for this member | No |
| Note to members | No | Up to 300 characters, plain text | For example "Payments are confirmed 9am to 9pm" | Yes |
| Enabled | Yes | Can be switched on only after "Verify" passes | Switches the choice on at checkout | No |

**Verify (required before Enabled).** The form generates a S$1.00 QR with a test reference. An admin pays it from their own banking app and types in the name the app showed. They then confirm that the S$1.00 arrived in the business account, with the reference. Any later change to the UEN or suffix switches PayNow off until this is done again, and emails every Admin of the studio. A wrong or hijacked UEN would send members' money to someone else, so changing it must never be quiet.

### 1.2 What the studio does at its bank

These steps come from the prior research § C, plus what this spec adds.

1. Register PayNow Corporate for the UEN, preferably with a new suffix kept for online sales.
2. **Ask the bank for its PayNow QR specification** and send it to us. Our sub-tag codes are unconfirmed until it arrives ([§2.3](#23-paynow-merchant-account-template-id-26)).
3. Turn on alerts for incoming PayNow. **UOB:** eAlerts form TB-77/F, item 4, "Option B: incoming PayNow transactions only". Email alerts are free; SMS costs S$8 a month ([form](https://www.uob.com.sg/assets/web-resources/business/pdf/digital/uob-ealerts/ealert-maintenance-form.pdf)). **DBS:** IDEAL > bell icon > Create/Manage Alerts ([tutorial](https://www.dbs.com/documents/1055266/383725706/DBS+IDEAL+Tutorial-+Alerts-new.pdf)). DBS states that subscribers get "[email confirmation for incoming PayNow transactions](https://www.dbs.com.sg/sme/paynow)". **OCBC:** only in-app alerts through Velocity and OneCollect are confirmed ([OCBC Velocity](https://www.ocbc.com/velocity)). Email is **unconfirmed**.
4. Give front-desk staff a way to see incoming credits. That can be view-only business banking, or the alert emails.
5. For phase 2, send us two or three real alert emails, forwarded as attachments, so we can see their sender, signature and fields.
6. Once PayNow direct is live, **switch off Stripe's PayNow** in the Stripe Dashboard. We will also stop offering it on our side (see [§4.4](#44-checkout-flow)).

### 1.3 What the platform builds

| # | Piece | Phase |
|---|---|---|
| 1 | Settings form, verification flow, and a settings table | 1 |
| 2 | A QR payload builder with test vectors (`be/src/services/paynow/qr.ts`) | 1 |
| 3 | A choice at checkout, "PayNow to the studio" or "Card", plus our own PayNow page (QR, copy buttons, countdown, "I've paid") | 1 |
| 4 | The `paynow_payments` and `paynow_credits` tables, and the state machine | 1 |
| 5 | **One shared grant function**, taken out of the Stripe webhook | 1 |
| 6 | A staff queue: mark received, match a credit, record a duplicate, record a refund | 1 |
| 7 | Balance, Receipts, Finance and Refunds learn PayNow direct payments | 1 |
| 8 | An expiry sweeper and Promo Code Hold rules | 1 |
| 9 | Emails: waiting, confirmed, expired, refund recorded | 1 |
| 10 | Workshops, with a capacity re-check at confirmation | 1b |
| 11 | Inbound bank-alert email, turned into suggested matches | 2 |
| 12 | A per-bank API integration (DBS RAPID first) | 3 |

---

## 2. PayNow QR payload

### 2.1 What is confirmed and what is not

- **Confirmed from a primary source.** We read the general structure in the EMV QR Code Specification for Payment Systems, Merchant-Presented Mode, v1.1 (November 2020). That covers the IDs, lengths, character set, ordering, amount format, tag `62` sub-tags and the CRC. We read a [copy hosted on GitHub](https://mvallim.github.io/emv-qrcode/docs/EMVCo-Merchant-Presented-QR-Specification-v1.1.pdf). The official copy is on emvco.com, behind EMVCo's terms. Section numbers below are that document's.
- **Partly confirmed.** PayNow QR follows SGQR, which [adapts EMVCo](https://www.mas.gov.sg/-/media/MAS/resource/news_room/press_releases/2018/Annex-A-Fact-sheet-on-SGQR.pdf). A QR can carry the PayNow proxy "[with or without the reference number and amount](https://www.dbs.com.sg/sme/paynow)", and the reference is up to 25 characters.
- **Not found in any primary source.** We found no public SGQR, ABS, NETS or bank document with the PayNow sub-tag codes. MAS's [SGQR page](https://www.mas.gov.sg/development/e-payments/sgqr) links to none. The PayNow template below comes from community code: [chengkiang's gist](https://gist.github.com/chengkiang/7e1c4899768245570cc49c7d23bc394c), the [ThunderQuote/DHCertainty PaynowQR](https://github.com/ThunderQuoteTeam/PaynowQR) library, a [Go library](https://github.com/VirgilZhao/paynow), and a [field-by-field article](https://dev.to/kachingqr/how-a-paynow-qr-code-works-the-payload-field-by-field-2h5a). That article is AI-assisted, from a commercial generator, and says it was "checked against PayNow QR codes made by a Singapore bank app". These sources agree with each other, and the codes have been used in production for years. They are still **unconfirmed** until the bank's specification arrives.

### 2.2 Root data objects

| ID | Name | Our value | Format and length | Notes | Source |
|---|---|---|---|---|---|
| `00` | Payload Format Indicator | `01` | N, 2 | Must be first (4.6.1.1). Only `01` is defined (4.7.1.1) | EMVCo |
| `01` | Point of Initiation Method | `12` | N, 2 | `11` = the same code for many transactions (static). `12` = a new code for each transaction (dynamic) (4.7.2.1) | EMVCo |
| `26` | Merchant Account Information, PayNow | template, see [§2.3](#23-paynow-merchant-account-template-id-26) | ans, up to 99 | IDs `26` to `51` are templates for any payment network, and each must start with a Globally Unique Identifier in sub-ID `00` (4.7.9, 4.7.11). PayNow uses `26` | EMVCo; ID `26` for PayNow is community, **unconfirmed** |
| `52` | Merchant Category Code | `0000` | N, 4 | EMVCo says to use an ISO 18245 MCC (4.7.12.1). Every PayNow generator we read sends `0000`. **Unconfirmed** what bank-made codes send: compare with the studio's own bank QR | EMVCo; community |
| `53` | Transaction Currency | `702` | N, 3 | ISO 4217 numeric. SGD is 702 (4.7.5.1) | EMVCo |
| `54` | Transaction Amount | e.g. `180.00` | ans, up to 13 | Not zero. Digits plus at most one `.`. No commas or spaces. Decimals should match the currency's exponent, so SGD takes 2 (4.7.4.1). Leave it out only if the app should ask for an amount, which we never want | EMVCo |
| `58` | Country Code | `SG` | ans, 2 | ISO 3166-1 alpha-2 (4.7.13.1) | EMVCo |
| `59` | Merchant Name | first 25 characters of the account name | ans, up to 25 | Required (Table 3.6). **Unconfirmed** whether payers' apps show this or the name from the PayNow directory. Tell members to expect the bank's account name | EMVCo |
| `60` | Merchant City | `Singapore` | ans, up to 15 | Required (4.7.15.1) | EMVCo |
| `62` | Additional Data Field Template | template, see [§2.4](#24-additional-data-id-62) | S, up to 99 | Optional, but we always send it | EMVCo |
| `63` | CRC | 4 uppercase hex digits | ans, 4 | Must be last (4.6.1.2). CRC per ISO/IEC 13239, polynomial `1021`, initial value `FFFF`, computed over every object before it **including `6304`** (4.7.3.1). Each nibble becomes `0`–`9`/`A`–`F`, so always pad to 4 characters (4.7.3.2). That is CRC-16/CCITT-FALSE: not reflected, no final XOR | EMVCo |

**Character set.** `ans` values may use only EMV's Common Character Set: 96 characters, the digits plus letters and punctuation (§1.4.1, 4.5.2.1). We restrict generated values further (see [§4.7](#47-reference-format)).

**Ordering.** `00` comes first and `63` last. Everything else may come in any order (4.6.1). We emit IDs in ascending order, as every bank-made code we have seen described does.

### 2.3 PayNow merchant account template (ID 26)

| Sub-ID | Name | Our value | Notes | Source |
|---|---|---|---|---|
| `00` | Globally Unique Identifier | `SG.PAYNOW` | A reverse-domain identifier, as 4.7.11.2 allows | Community; **unconfirmed** |
| `01` | Proxy type | `2` | `0` = mobile number, `2` = UEN. ThunderQuote's code comments say "1 is not used". Codes for VPA or NRIC are not known, and a studio does not need them | Community; **unconfirmed** |
| `02` | Proxy value | UEN plus suffix, e.g. `209900001XA01` | A mobile number needs `+65`: DBS digibank failed without it ([gist comments](https://gist.github.com/chengkiang/7e1c4899768245570cc49c7d23bc394c)). We never use mobile | Community; **unconfirmed** |
| `03` | Amount editable | `0` | `1` = the payer may change the amount, `0` = fixed. **Unconfirmed** that every bank app obeys `0` | Community; **unconfirmed** |
| `04` | Expiry date | `YYYYMMDD`, Singapore date of our own deadline | Date only in the sources. One commenter reported that `YYYYMMDDHHmmss` scanned, but nobody confirms that banks enforce the time. **Treat it as advisory.** Our own deadline is the one that counts | Community; **unconfirmed** |

### 2.4 Additional data (ID 62)

| Sub-ID | Name | Our value | Notes | Source |
|---|---|---|---|---|
| `01` | Bill Number | our reference, e.g. `PN7Q3M9XT2` | ans, up to 25 (Table 3.7). PayNow generators all use `01`. DBS shows the QR's reference, 25 characters at most, on the studio's statement as the customer reference ([DBS](https://www.dbs.com.sg/sme/paynow)). The payer [cannot change it](https://www.dbs.com.sg/sme/paynowsgqr) in DBS's SGQR labels, and [community testers](https://gist.github.com/chengkiang/7e1c4899768245570cc49c7d23bc394c) report the same | EMVCo; DBS; sub-ID choice community |
| `05` | Reference Label | not used | Also ans, up to 25. Not used by PayNow generators | EMVCo |

### 2.5 Worked example, with the CRC computed

The inputs are invented. `209900001X` has the shape of a local-company UEN, but its "year" is 2099, so ACRA cannot have issued it. **Never pay this code.**

| Input | Value |
|---|---|
| Proxy | `209900001XA01` (UEN `209900001X`, suffix `A01`) |
| Amount | `180.00` |
| Editable | no (`0`) |
| Expiry | `20261220` |
| Name | `NORTHWIND YOGA PTE. LTD.` (24 characters) |
| Reference | `PN7Q3M9XT2` |

The payload, 166 characters:

```
00020101021226520009SG.PAYNOW010120213209900001XA01030100408202612205204000053037025406180.005802SG5924NORTHWIND YOGA PTE. LTD.6009Singapore62140110PN7Q3M9XT263047032
```

Parsed:

```
00 02 01
01 02 12
26 52 0009SG.PAYNOW010120213209900001XA0103010040820261220
  00 09 SG.PAYNOW
  01 01 2
  02 13 209900001XA01
  03 01 0
  04 08 20261220
52 04 0000
53 03 702
54 06 180.00
58 02 SG
59 24 NORTHWIND YOGA PTE. LTD.
60 09 Singapore
62 14 0110PN7Q3M9XT2
  01 10 PN7Q3M9XT2
63 04 7032
```

**The CRC is `7032`.** It was computed by running the script below with Node. The script first checks its CRC against two known answers, and both passed:

```
check "123456789": 29B1 OK                  <- the standard CRC-16/CCITT-FALSE check value
EMV Annex B.7: A13A stated A13A OK          <- EMVCo's own example payload, from its hex bytes
recheck CRC: 7032 OK
```

The CRC core it used:

```js
// CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no final XOR.
function crc16(bytes) {
  let crc = 0xffff
  for (const b of bytes) {
    crc ^= b << 8
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}
const tlv = (id, value) => id + String(value.length).padStart(2, '0') + value
// payload = '000201' + '010212' + tlv('26', …) + '52040000' + '5303702' + tlv('54', amount)
//         + '5802SG' + tlv('59', name) + '6009Singapore' + tlv('62', tlv('01', ref)) + '6304'
// then append crc16(Buffer.from(payload, 'ascii'))
```

### 2.6 Build it ourselves, or use a package?

| Package | Latest | Licence | Weekly downloads | Notes |
|---|---|---|---|---|
| [`paynowqr`](https://npmjs.com/package/paynowqr) | 1.1.2, published 11 Sep 2020 | ISC on npm. The [GitHub repo](https://github.com/ThunderQuoteTeam/PaynowQR) says Apache-2.0 | about 3,400 | Depends on `dayjs`. With no amount it emits `54` = `0`, which EMVCo forbids (4.7.4.1). The default expiry is 5 years out. It pads the CRC |
| [`@chewhx/paynowqr`](https://www.npmjs.com/package/@chewhx/paynowqr) | 1.1.0, 16 Jun 2022 | ISC | about 2,100 | A TypeScript rewrite of the above |
| [`sgqr-code`](https://www.npmjs.com/package/sgqr-code) | 0.1.0, 20 Jan 2024 | MIT | about 90 | Pre-1.0 |
| [`sg-paynow-code`](https://www.npmjs.com/package/sg-paynow-code) | 1.0.2, 1 May 2023 | MIT | low | |
| [`paynow-generator`](https://www.npmjs.com/package/paynow-generator) | 1.0.7, 22 Apr 2019 | ISC | about 80 | Depends on `crc-full` |

Figures are from the npm registry on 20 December 2026.

**Recommendation: write it ourselves.** None of these packages has been released in over two years. The best known has a conflicting licence and a spec bug. The job is about 80 lines: TLV, CRC and validation. We need it strict anyway: reject an `ans` character outside the set, a field that is too long, or a zero amount. We also want our own test vectors: the EMVCo Annex B example, the worked example above, and one code made by the studio's own bank app, decoded and rebuilt byte for byte.

To draw the QR, fe-client already depends on [`qrcode.react`](https://www.npmjs.com/package/qrcode.react) 4.2.0 (ISC, maintained), used in `fe-client/src/components/account/qr-badge.tsx`. The backend returns the payload string, and the member app draws it.

**Proof that it works.** Our tests check structure only. The real acceptance test is a S$1 payment made by scanning the code with DBS, OCBC, UOB and one wallet app, confirming that each shows the right name and amount, cannot edit the amount, and that the reference lands on the studio's statement. Do this once per bank before launch, and again whenever the payload builder changes.

---

## 3. Knowing a payment arrived, without Stripe

### 3.1 The options compared

| Option | Cost to the studio | Our build | Latency | Reference visible? | Trust | Source |
|---|---|---|---|---|---|---|
| **a. Staff mark received** (baseline) | Staff time | Queue and forms (phase 1) | Minutes to the next morning | Yes on the DBS statement. UOB and OCBC **unconfirmed** | Highest: a person checked the bank | [DBS](https://www.dbs.com.sg/sme/paynow) |
| **b. Bank alert emails forwarded to us** | Free at UOB. DBS IDEAL alert pricing is not published | About 2 weeks, plus one parser per bank | Seconds after the bank emails | **Unconfirmed**: no bank documents what the alert contains | Medium: depends on the sender's signature. See §3.2 | [UOB form](https://www.uob.com.sg/assets/web-resources/business/pdf/digital/uob-ealerts/ealert-maintenance-form.pdf), [DBS](https://www.dbs.com.sg/sme/paynow) |
| **c1. DBS RAPID inward credit notification** | **S$100 a month per account**, through DBS | About 2 weeks once DBS has onboarded us. REST/JSON with PGP. Onboarding "[typically 4 to 6 weeks](https://www.dbs.com.sg/corporate/solutions/rapid)" | Real time | **Unconfirmed**. DBS publishes no field list | High: bank to us directly | [DBS CollectSmart](https://www.dbs.com.sg/sme/day-to-day/ways-to-bank/rapid/collectsmart) |
| **c2. UOB Credit/Debit Notification API** | Not published | Similar | "Instant alerts" | Not stated | High | [UOB](https://www.uob.com.sg/business/digital/uob-api-services.page) |
| **c3. OCBC API** | Not published | Unknown | Unknown | Unknown | High | [OCBC](https://www.ocbc.com/business-banking/accounts-and-services/receiving-payments.html) |
| **d. A payment provider other than Stripe** | 0.6% to 1% plus a fixed fee (table below) | Like Stripe: one integration per provider | Real time, by webhook | Yes, from the provider | High | §3.4 |

### 3.2 Bank alert emails forwarded to us

**How it would work.** This is the ClassPass pattern, reused:

1. The studio sets its bank to email alerts to its own mailbox.
2. The mailbox auto-forwards them to `<token>@<PAYNOW_INBOUND_DOMAIN>`, where `token` is 128 random bits, like `classPassAddress()` in `be/src/services/classpass/settings.ts:98`.
3. Resend calls our existing `POST /webhooks/resend` (`be/src/routes/webhooks/resend.ts`). It verifies Resend's Svix signature and fetches the message, as `resendFetcher` does in `be/src/services/classpass/inbound.ts:44`. It then resolves the Tenant through a SECURITY DEFINER lookup, as `tenant_for_classpass_token` does.

**What we know about the alerts:**

| Bank | Alert for incoming PayNow on a business account? | Sender | Signed (DKIM)? | Fields in the alert |
|---|---|---|---|---|
| DBS / POSB (IDEAL) | Yes: "[email confirmation for incoming PayNow transactions](https://www.dbs.com.sg/sme/paynow)". From March 2025, payment and collection alerts [moved from SMS to email](https://www.dbs.com.sg/sme/day-to-day/ways-to-bank/alerts) | **Unknown.** DBS names only "DBS eAdvice" for statements | **Unknown** | **Unknown.** The statement line has customer reference, payer bank reference, purpose, payer name and amount ([DBS](https://www.dbs.com.sg/sme/paynow)). Whether the alert carries the same is unconfirmed |
| UOB (Infinity / eAlerts) | Yes: "Notify me of incoming PayNow transactions only", real time, "regardless of the amount" ([form TB-77/F, 07.26](https://www.uob.com.sg/assets/web-resources/business/pdf/digital/uob-ealerts/ealert-maintenance-form.pdf)) | **Unknown for business.** A search excerpt of UOB's personal-banking page says alerts come from `unialerts@uobgroup.com`; the page itself redirected when fetched | **Unknown** | **Unknown** |
| OCBC (Velocity / OneCollect) | In-app notification [confirmed](https://www.ocbc.com/business-banking/accounts-and-services/ocbc-onecollect/index.html). Email **unconfirmed** | Unknown | Unknown | OneCollect offers a daily CSV of the previous day's collections |

**Risk of fakes.** Assume an attacker knows the forwarding address.

| Attack | Stopped by |
|---|---|
| A forged email "from" the bank | Resend's `dkim: pass` plus an exact match on the sender address, as `decide()` does in `be/src/services/classpass/receive.ts:98`. Resend exposes no `d=` domain, as the comment there notes. A forwarding mailbox that rewrites the message may break DKIM, so test with the studio's real setup |
| **A genuine, signed alert from the attacker's own account at the same bank.** The attacker pays themselves the right amount with our reference and forwards the real alert | Matching the **last 4 digits of the studio's account** in the alert. The field exists for this reason. If an alert shows no account number, this attack cannot be stopped, and alerts from that bank must never confirm a payment by themselves |
| Replaying an old alert | Deduplicate on the bank's transaction reference and the `Message-ID`, as `classpass_inbound_emails` does |
| The bank changes its email layout | The parser fails closed. An alert we cannot parse is shown to staff as unparsed, and nothing is confirmed |

**How to treat it.** Every parsed alert becomes a `paynow_credits` row with `source = 'email_alert'` and a proposed match. **Phase 2 only suggests.** Staff see "S$180.00 from TAN AH KOW, ref PN7Q3M9XT2: matches Purchase #… [Confirm]". Allow automatic confirmation for one bank only once all of these hold:

1. A real sample proves the sender address and a DKIM pass through the studio's forwarding path.
2. The alert shows the reference and the account's last digits.
3. Amount, reference and account all match exactly.
4. The studio has opted in.

### 3.3 Bank APIs: what is new since the prior research

- **DBS publishes a price and allows a third party.** DBS charges "S$100 a month for the DBS RAPID Inward Credit Notification APIs … on a per corporate banking account basis". "Upon the corporate customers' duly authorized instructions, DBS is able to deliver the ICN service" to their third-party service providers. Corporate customers can also "develop their own PAYNOW QR collections capability" on it ([CollectSmart page](https://www.dbs.com.sg/sme/day-to-day/ways-to-bank/rapid/collectsmart)). So the platform can receive notifications for many studios, one DBS authorisation per studio.
- **Break-even.** S$100 ÷ 1.3% ≈ S$7,700 of PayNow sales a month per studio. Below that, Stripe's PayNow is cheaper than the API, and manual or email confirmation is cheaper still.
- **The fields are still unknown.** DBS's public pages and developer portal list no message fields, so whether the notification carries our QR reference is **unconfirmed**. Ask DBS for the ICN message specification before building.
- **UOB:** "Any corporate (non-individual) client can sign up". The developer portal is [developers.uobgroup.com](https://developers.uobgroup.com/en/). The page says nothing about third parties or price ([UOB](https://www.uob.com.sg/business/digital/uob-api-services.page)).
- **OCBC:** says its API can be embedded in "an online ordering web or app" and generates PayNow QR codes ([OCBC](https://www.ocbc.com/business-banking/accounts-and-services/receiving-payments.html)). No notification specification is public.

### 3.4 Payment providers other than Stripe

| Provider | PayNow fee | Money lands in | Webhook | Source |
|---|---|---|---|---|
| Stripe (today) | 1.3% | Stripe balance, paid out after 1 day | Yes | [Stripe](https://stripe.com/en-sg/pricing/local-payment-methods) |
| HitPay | 0.65% + S$0.30 at S$100 or more. 0.9% (min S$0.20) below S$100. No monthly fee | HitPay balance, T+1, then the bank | Yes | [HitPay](https://www.hitpayapp.com/sg/pricing) |
| Razorpay SG (Airwallex underneath) | 0.60% + S$0.30 | Settled by Airwallex | Yes | [Razorpay](https://razorpay.com/sg/pricing/) |
| Omise | 1.00% + S$0.15 | Omise balance. Transfers to the bank are free | Yes | [Omise](https://www.omise.co/pricing/singapore) |
| Airwallex | Not published. A competitor [claims](https://hitpayapp.com/hitpay-vs-airwallex) 1.00% + S$0.50 | Airwallex wallet | Yes | [Airwallex fees](https://www.airwallex.com/sg/terms/fee-schedule) |
| Aspire | Receiving PayNow "[for FREE](https://help.aspireapp.com/sg/en/articles/11631530-guide-to-receiving-paynow-transfers)" by VPA or QR, **not by UEN** | Aspire account, run by Liquid Group (a Major Payment Institution) | Not documented | Aspire help centre |
| Xendit, 2C2P, Fazz, Nium, Reddot | Not published, or not found | Provider balance | Yes | — |

**None puts the money straight into the studio's own bank account.** Each needs the studio to open an account with the provider, and our code to integrate it. HitPay would save about a third to a half of Stripe's fee: S$1.60 against S$2.60 on a S$200 sale. That is worth noting, but it misses the goal of this spec.

---

## 4. Proposed design for our codebase

### 4.1 Per Tenant, not per Entity

`be/CONTEXT.md:209` defines an Entity as "a line of practice a studio sells packages for … Yoga, Pilates". It is a catalogue and reporting axis, with no payment configuration. Payment accounts are per Tenant (§ Payment Account, `tenant_payment_credentials`). **PayNow details are therefore one set per Tenant.**

A studio whose Entities are separate legal companies needs one PayNow ID per company, because a UEN [cannot be linked to another company's account](https://www.dbs.com.sg/sme/paynow). That is out of scope here. If it comes up, add a `paynow_payees` table and map Entities to payees; this design does not block that.

### 4.2 Data model

These go in migration `0153`, the next number in `be/src/db/migrations/`. They need review by both backend developers, as for every schema change. Every table uses `tenantIdColumn()` (`be/src/db/schema/tenancy.ts:227`). `ensureTenantIsolation` (`be/src/db/roles.ts:159`) then covers them with RLS on the next migrate, with no policy lines needed.

**Not `tenant_settings`.** That table is deliberately exempt from RLS (`UNPOLICED`, `roles.ts:115`). The app role may read only named columns of it (`roles.ts:91`). PayNow details belong in a table RLS protects.

**`tenant_paynow_settings`**: one row per Tenant.

| Column | Type | Notes |
|---|---|---|
| `tenant_id` | uuid PK, `tenantIdColumn()` | |
| `enabled` | boolean NN default false | |
| `uen` | text NN | Validated as in §1.1 |
| `uen_suffix` | text null | 3 characters |
| `account_name` | text NN | ≤ 140 |
| `bank` | `paynow_bank` enum (`dbs_posb`, `uob`, `ocbc`, `other`) | |
| `account_last4` | text null | Phase 2 |
| `qr_minutes` | smallint NN default 30 | 15 to 120 |
| `review_hours` | smallint NN default 48 | 12 to 168 |
| `member_note` | text null | ≤ 300 |
| `verified_at`, `verified_by_staff_id` | timestamptz / uuid null | Cleared when the UEN or suffix changes |
| `alert_address_token` | text null, unique | Phase 2 inbound address |
| `created_at`, `updated_at` | timestamptz | |

**`paynow_payments`**: one row per PayNow attempt at paying a Purchase. It is what we *expect* to receive.

| Column | Type | Notes |
|---|---|---|
| `tenant_id`, `id` | | |
| `purchase_id` | uuid NN, FK restrict | |
| `client_id` | uuid null | Add to `be/src/services/clients/member-tables.ts` |
| `reference` | text NN | **Unique per tenant** (§4.7) |
| `amount_sgd` | numeric(10,2) NN | Exactly the Purchase's outstanding Balance |
| `payee_proxy`, `payee_name` | text NN | A snapshot of where the money was told to go. This is PayNow's version of the Account of Record (ADR 0014): a later UEN change never rewrites history, and a refund is sent from the account that received the money |
| `payload` | text NN | The exact QR string we showed |
| `status` | `paynow_payment_status` enum | See §4.5 |
| `expires_at` | timestamptz NN | Created at + `qr_minutes` |
| `review_until` | timestamptz NN | `expires_at` + `review_hours` |
| `member_says_paid_at` | timestamptz null | The "I've paid" tap. It ranks the queue and grants nothing |
| `received_at` | timestamptz null | The bank's time on the credit, not the time a person clicked |
| `confirmed_at`, `confirmed_by_staff_id`, `confirmed_source` | | `staff`, `email_alert` or `bank_api` |
| `refunded_at`, `refund_bank_reference`, `refunded_by_staff_id` | | |
| `created_at` | | |

**`paynow_credits`**: money seen arriving in the studio's account. It is entered by staff in phase 1 and parsed from alerts in phase 2. Keeping credits apart from expected payments is what makes duplicates, late payments and missing references simple: each is a credit with no expected payment, or with an extra one.

| Column | Type | Notes |
|---|---|---|
| `tenant_id`, `id` | | |
| `source` | `staff`, `email_alert`, `bank_api` | |
| `amount_sgd` | numeric NN | |
| `credited_at` | timestamptz NN | The bank's time |
| `payer_name` | text null | As the bank shows it |
| `reference_seen` | text null | What the bank showed as the reference. It may be missing |
| `bank_transaction_ref` | text null | **Unique per tenant when present.** Stops one credit being used twice |
| `paynow_payment_id` | uuid null, FK | The match |
| `status` | `paynow_credit_status`: `unmatched`, `suggested`, `matched`, `refund_due`, `refunded`, `not_ours` | |
| `inbound_message_id`, `raw` | text / jsonb null | Phase 2: the alert, kept for audit, deduplicated on `(tenant_id, inbound_message_id)` |
| `recorded_by_staff_id`, `created_at` | | |

`paynow_credits` carries no `client_id`, so it needs no `member-tables.ts` entry. `payer_name` is personal data, though, so add it to the member-data-retention review (`docs/md/member-data-retention.md`). The Tenant archive export (`transfer-tables.ts`) picks up all three tables automatically.

### 4.3 API routes by audience

Routes only authenticate, parse with zod, call a service and format the reply (CLAUDE.md). All rules live in a new `be/src/services/paynow/`.

| Audience | Route | Does |
|---|---|---|
| Portal admin | `GET /api/v1/portal/admin/settings/paynow` | Reads settings, status and verification |
| Portal admin | `PUT /api/v1/portal/admin/settings/paynow` | Saves. A changed UEN or suffix clears `verified_at`, sets `enabled = false` and emails all Admins |
| Portal admin | `POST /api/v1/portal/admin/settings/paynow/verify` | Opens a S$1.00 test payment and returns its payload |
| Portal admin | `POST /api/v1/portal/admin/settings/paynow/verify/confirm` | `{ name_shown, received: true }`. Sets `verified_at` |
| Portal admin | `GET /api/v1/portal/admin/paynow/queue?status=…` | Payments that are waiting, "I've paid" first, plus credits not matched |
| Portal admin | `POST /api/v1/portal/admin/paynow/payments/:id/receive` | `{ amount_sgd, credited_at, payer_name?, bank_transaction_ref? }`. Creates a credit, matches it, grants (§4.6) |
| Portal admin | `POST /api/v1/portal/admin/paynow/credits` | Records a credit that matches nothing, such as a duplicate or a payment without a reference |
| Portal admin | `POST /api/v1/portal/admin/paynow/credits/:id/match` | `{ paynow_payment_id }`. Confirms a suggested or manual match |
| Portal admin | `POST /api/v1/portal/admin/paynow/credits/:id/refunded` | `{ refunded_at, bank_reference }`. Money sent back by hand |
| Portal admin | existing refund route for a Purchase | Branches: a PayNow-paid Purchase asks for "refund sent" details, makes no Stripe call, then runs the existing reversal |
| Member | `POST /api/v1/me/checkout/{package,merch,cross-location,workshop}` | Gains `method: 'card' \| 'paynow'`. Same quote logic. `paynow` returns `{ paynow_payment_id }` and no Stripe URL |
| Member | `GET /api/v1/me/paynow/:id` | Payload, amount, reference, payee name, proxy for copying, `expires_at`, status. Polled every 5 seconds while the page is visible |
| Member | `POST /api/v1/me/paynow/:id/paid` | "I've paid". Sets `member_says_paid_at` |
| Member | `POST /api/v1/me/paynow/:id/cancel` | "Pay by card instead". Moves to `cancelled` and releases any hold |
| Webhook (phase 2) | existing `POST /webhooks/resend` | A recipient on `PAYNOW_INBOUND_DOMAIN` goes to `services/paynow/inbound.ts`. The new env var must be added to `.github/workflows/deploy-be.yml`, `be/.env.example` and `be/src/env.ts` together |

**Who may confirm.** Phase 1 allows `requireRole('admin')` only. Front-desk instructors confirming payments would be a new permission under ADR 0012. That is an open question.

### 4.4 Checkout flow

1. The member app shows "PayNow to *the studio's name*" beside "Card" when the Tenant has PayNow enabled and the sale is eligible. Phase 1 eligibility: a full-price class or PT package, Merch, or a standalone Cross-Location Add-On. Workshops follow in phase 1b. Never eligible: Part Payment, corporate packages and saved cards, which are cards-only today (`checkoutSessionParams`, `checkout-session.ts:198`).
2. On `method: 'paynow'`, the service runs the same `begin…Checkout` quote as today. If it is free, it uses `openSettledPurchase` as today. Otherwise it calls `createPayNowPayment`, which does the following:
   - Opens the Purchase (`openPurchase`, status `open`), with the same metadata that carries the grant terms today. `purchases.metadata` already holds the full checkout metadata (`checkout-session.ts:368`), so the grant needs nothing from Stripe.
   - Ends any earlier `awaiting` PayNow payment by the same member for the same item (`cancelled`), like `endEarlierCheckouts`.
   - Inserts `paynow_payments` with a new reference, the snapshot of the payee, the payload, `expires_at` and `review_until`.
   - Extends a capped Promo Code Hold to `review_until` (§4.8).
   - Does **not** call `requireProviderAccount`. A studio may take PayNow direct with no Stripe credentials. See the open questions.
3. **Stop offering Stripe's PayNow while PayNow direct is on.** When the Tenant has PayNow direct enabled, `checkoutSessionParams` forces `payment_method_types: ['card']`. Otherwise a member who picks "Card" could still choose PayNow on Stripe's page and pay the 1.3%.
4. The member app goes to `/checkout/paynow/[id]` (§4.10).

### 4.5 State machine

**`paynow_payments.status`**

```
            ┌──────────── member cancels / starts again ───────────► cancelled
            │
 awaiting ──┼── credit matched, amount exact ────────────────────────► received ──► refunded
            │                                                          ▲
            ├── credit matched, amount differs ──► mismatched ─────────┤ (staff accept)
            │                                         └──► cancelled + credit refund_due
            │
            └── now > expires_at (sweeper) ──► expired ──┬── credit matched ──► received
                                                         └── now > review_until ──► closed
```

| From | Event | To | Side effects |
|---|---|---|---|
| `awaiting` | Matching credit, exact amount | `received` | Grant (§4.6), Receipt, "confirmed" email, hold consumed |
| `awaiting` | Matching credit, wrong amount | `mismatched` | Nothing granted. It sits at the top of the staff queue |
| `mismatched` | Staff accept: an overpayment, or a second credit makes up the difference | `received` | Grant. Any excess becomes a `refund_due` credit |
| `mismatched` | Staff reject | `cancelled` | The credit becomes `refund_due` |
| `awaiting` | `now > expires_at` | `expired` | The member page says "This code has expired. If you already paid, we'll confirm it". The hold is kept |
| `expired` | Matching credit, `credited_at ≤ expires_at` plus 5 minutes grace | `received` | A normal grant. The member paid in time and was confirmed late |
| `expired` | Matching credit, paid after the deadline | `received` after staff choose "Grant", or `cancelled` with `refund_due` after "Refund" | The Purchase froze its terms, so granting late is safe (CONTEXT § Open Purchase). Only a Promo Code cap or a full workshop can stand in the way |
| `expired` | `now > review_until` | `closed` | The hold is released. The Purchase stays `open` with nothing paid. Today such a Purchase is restarted rather than resumed (CONTEXT § Open Purchase) |
| `awaiting`, `expired` | Member cancels, or starts a new PayNow attempt for the same item | `cancelled` | The hold is released |
| `received` | Staff record a refund sent | `refunded` | The existing refund reversal runs with no Stripe call. There is no partial refund (CONTEXT § Receipt, §14) |

**Credits with no expected payment.** A duplicate, a payment with no reference, or a credit that is not ours stays `unmatched`. Staff then match it, mark it `refund_due` and later `refunded`, or mark it `not_ours`. One credit can match at most one payment. One `bank_transaction_ref` can exist only once.

**The sweeper.** Add an `expirePayNowPayments` `tenantJob` every 5 minutes in `be/src/jobs/index.ts`, modelled on `expireStaleSessions` (`be/src/services/pt-sessions/cancel.ts:540`). It moves `awaiting` to `expired` and `expired` to `closed`, with a try/catch for each row.

### 4.6 Granting reuses the Stripe webhook's path

Today every kind of sale is granted inside its own branch of `dispatchStripeEvent` (`be/src/services/billing/webhook-handler.ts:619`). Each branch runs: idempotency check → lock the Purchase → write a `stripe_payments` row → `settleAndMayGrant` → the kind's grant function (`grantPackage`, `recordMerchOrder`, `applyCrossLocationAddOn`, `createCorporateRequest`, `bookWorkshopPaid`) → `bankPayment` → `issueReceipt` → an email after commit. Those branches read the Stripe session's metadata. That metadata is a copy of `purchases.metadata`.

**Refactor first, as its own change, with no behaviour change:**

- Pull the part after the payment row is written into `deliverPaidPurchase(tenantId, purchase, payment)` in `services/billing/deliver.ts`. It reads the grant terms from `purchase.metadata`, recomputes the Balance and, at zero, grants by `purchase.kind`. It then issues the Receipt and queues the email.
- The Stripe webhook calls it after `bankPayment`. "Mark received" and the phase 2/3 matchers call it after setting a PayNow payment to `received`.
- The kind-specific refusal unwind (`returnRefusedSale`, `webhook-handler.ts:356`) must work for both. A refused PayNow grant marks the credit `refund_due` and emails the Admins.
- `bookWorkshopPaid` writes its own `stripe_payments` row by payment intent (`workshops/book.ts:224`). Split the row-writing out of it before workshops join (phase 1b).

**Places that read only `stripe_payments` today and must also read `paynow_payments`:**

| Where | Change |
|---|---|
| `recomputeBalance`, `be/src/services/billing/purchases.ts:318` | Add `received` PayNow amounts |
| `issueReceipt`, `be/src/services/receipts/issue.ts:126` | List PayNow payments as "PayNow (ref PN7Q3M9XT2)" |
| `paymentMethods()`, `be/src/services/finance/list.ts:540`, and `methods.ts` | PayNow direct rows count under the existing `paynow` category |
| Finance Money Events (`docs/md/spec-finance.md` § Money-in sources): workshop money and Refunds come from `stripe_payments` | Add `paynow_payments`, with `refunded_at` as the Refund date |
| `be/src/services/billing/refunds.ts` | Branch on the payment's provider. PayNow takes "refund sent" details and makes no Stripe call |
| Member account page | List Purchases with a PayNow payment that is `awaiting`, `expired` or `mismatched`, as "Waiting for the studio to confirm". Today an Open Purchase with nothing paid is hidden |

### 4.7 Reference format

- `PN` followed by 8 characters of Crockford base32 (`0-9` and `A-Z` without `I L O U`), e.g. `PN7Q3M9XT2`. That is 10 characters, well under the limit of 25.
- It uses only upper-case letters and digits, with no punctuation. Some banking apps might strip or reject symbols, which is **unconfirmed**, and a member typing it by hand should not have to tell `0` from `O`.
- `PN` makes it recognisable among the studio's other credits.
- There are 32⁸ ≈ 1.1 × 10¹² values. A unique index on `(tenant_id, reference)` catches the rare collision: retry on conflict.
- Matching normalises what the bank shows: upper-case it, drop spaces and hyphens, read `O` as `0` and `I`/`L` as `1`. Then compare.
- Never include the member's name or what they bought. It shows on two bank statements.

### 4.8 Expiry and holds

- **The QR time limit** defaults to 30 minutes, the same as `HOLD_MINUTES` (`be/src/services/packages/promo-codes.ts:80`). The code's `04` expiry carries the Singapore date of `expires_at`, but **our** `expires_at` is the deadline that counts.
- **Capped Promo Codes.** A Hold counts against the cap while `held_until > now()`, and nothing sweeps Holds (`promo-redemption.ts:14`). If a Hold lapsed at 30 minutes and staff confirmed hours later, the code's cap might already be gone. So PayNow sets `held_until = review_until`. A PayNow payment that leaves `awaiting`/`expired` without being received sets `held_until = now()`, which releases the Hold.
- **Workshop places (phase 1b).** There is no place hold today. Capacity is checked only at checkout start (`assertWorkshopBookable`, `workshops/checkout.ts:87`). Phase 1b re-checks capacity in `deliverPaidPurchase`. A full workshop refuses the grant, and the credit becomes `refund_due`. Holding a place for up to `review_hours` would be fairer to the payer, but it would block other members, so it is an open question.
- **Packages and Merch** freeze their terms on the Purchase. A late confirmation grants exactly what checkout showed.

### 4.9 Staff screens (fe-portal)

| Screen | Path | Contents |
|---|---|---|
| PayNow settings | `fe-portal/src/app/admin/paynow/page.tsx` | The fields from §1.1, a Verify wizard (show the S$1 QR, "What name did your app show?", "Did S$1.00 arrive with reference PN…?"), the enabled switch, and the phase 2 forwarding address with a copy button (like `admin/classpass/page.tsx:199`) |
| PayNow queue | `fe-portal/src/app/admin/paynow/queue/page.tsx` | Tabs: **To confirm** (`awaiting` and `expired`, "I've paid" first, then oldest), **Problems** (`mismatched`, credits not matched, `refund_due`), **Done**. Each row: reference, member, item, amount, time left, "member says paid at". The main action is **Mark received**: amount pre-filled, the bank's time, payer name, bank reference. A search box matches by amount, payer name or a reference fragment, for payments with no reference |
| Purchase detail and refunds | existing admin Purchase and refund views | A PayNow payment shows its reference and who confirmed it. A refund asks "Refund sent from your bank? Date, reference" |
| Nav badge | admin layout | A count of items to confirm, for "staff attention" (ADR 0015) |

**Rules shown in the UI:** "Mark received only after you see the money in the business account. Never accept a screenshot" (prior research § "Never accept a screenshot").

### 4.10 Member screens (fe-client)

`/checkout/paynow/[id]`, top to bottom:

1. **Amount and countdown.** "S$180.00 · pay within 29:41".
2. **QR**, drawn with `QRCodeSVG` as a real `<img>`/`<svg>` so a long press can save it. Below it:
   - On a phone: **Save QR image**, using the Web Share API with a PNG file, or a download as a fallback. Then: "Open your banking app → Scan → choose the image from your photos". This is the same flow Stripe [tells mobile customers to use](https://docs.stripe.com/payments/paynow) ("saves an image of the QR code, then opens a participating app and uploads the saved image"). DBS's app has a "Photo Library" choice in Scan & Pay, per a [2024 government guide](https://www.digitalforlife.gov.sg/-/media/digital-for-life/resources/documents/2024/01/online-banking).
   - On a computer: "Scan with your banking app".
3. **Pay without scanning:** "PayNow to UEN **209900001XA01**", with copy buttons for UEN, amount (`180.00`) and reference (`PN7Q3M9XT2`), and the line "Put the reference in the reference or comments field, or we can't match your payment".
4. **Who you are paying:** "Your app will show **NORTHWIND YOGA PTE. LTD.** If it shows another name, don't pay."
5. **I've paid** button, then the page says: "Thanks. The studio confirms PayNow payments by checking its bank, usually within *note*. You'll get an email." Status is polled. When it changes to `received`, the page shows the usual confirmation page.
6. **Pay by card instead** link, which cancels this payment.

When the countdown ends and no payment has been confirmed: "This code has expired. If you already paid, don't pay again: we'll confirm it when the studio sees it. Otherwise start again." Starting again cancels the old payment and creates a new one with a new reference.

**Emails:**

- **Waiting**: sent at creation, with a link back to the page, not the QR image, so an old QR cannot be paid days later.
- **Confirmed**: the existing purchase emails.
- **Expired, not seen**: sent when the payment closes.
- **Refund recorded**.

### 4.11 Handling the awkward cases

| Case | What happens |
|---|---|
| Wrong amount | The payment goes to `mismatched`. Staff either refund the credit, or wait for a second credit that makes up the difference and then accept. We never add cents to make amounts unique: that would charge more than the quoted price, close to the [surcharge ban](https://abs.org.sg/docs/library/merchant-surcharge-prohibition-faq_5jun2026.pdf) |
| Missing reference (the member typed the UEN by hand) | Staff record the credit and search the queue by amount, time and payer name. Ask the member if unsure. Never guess between two equal amounts |
| Late payment | Grant if the payment was made in time. If it came after the deadline, staff choose Grant (safe, because terms are frozen) or Refund. Workshops: re-check capacity |
| Duplicate payment | The second credit is `unmatched`, then `refund_due`. The studio sends it back from its bank and records it. The member is emailed. Statements do not show the payer's PayNow ID ([DBS](https://www.dbs.com.sg/sme/paynow)), so staff must ask the member where to send the refund |
| Payer name is not the member (a spouse pays) | Allowed. The reference is what matches |
| A screenshot sent to the front desk | It helps find the credit. It never confirms anything |

---

## 5. Regulatory and tax

- **Payment Services Act.** MAS regulates seven services, including domestic money transfer and merchant acquisition ([MAS FAQ](https://www.mas.gov.sg/contact-us/faqs/payments-faqs/payments-service-licensing-faqs)). In merchant acquisition, the provider "contracts with a merchant to accept and process payment transactions, which results in a transfer of money to the merchant" ([MAS guide to the PS Act](https://www.mas.gov.sg/-/media/mas/regulations-and-financial-stability/regulations-guidance-and-licensing/payment-service-providers/guide-to-the-payment-services-act-2019.pdf), Table 1).
  - In this design the member's bank moves the money over PayNow into the studio's bank. We never hold, receive or route it. MAS says "Service providers that process only data (e.g. payment instructions) and not money are treated as outsourcing services", not as licensable payment services (same FAQ).
  - Receiving a bank's credit notifications on the studio's behalf is data too.
  - **Our reading: no licence is needed.** That would change if we collected into a platform account, held money, split payouts, or refunded from our own funds. This is our reading of MAS's public pages, not legal advice. Have counsel confirm it before launch.
- **GST and income tax.** GST is "a broad-based consumption tax charged on" sales of goods and services, collected by GST-registered businesses ([IRAS](https://www.iras.gov.sg/taxes/goods-services-tax-%28gst%29/basics-of-gst/goods-and-services-tax-(gst)-what-it-is-and-how-it-works)). The payment method does not come into it. A studio owes the same GST and income tax whether the member pays by Stripe, PayNow or cash. Dropping Stripe removes a 1.3% **fee**, which slightly raises taxable profit. It does not avoid tax. Our Receipts show no GST line (CONTEXT § Receipt), so a GST-registered studio's invoicing needs are a separate topic.
- **No surcharge.** The ABS prohibition applies to PayNow with no exemptions. See the prior research § "No surcharge allowed". Both payment choices show the same price.
- **DBS terms.** A business that generates its own QR must follow the bank's latest specification and is "solely responsible for verifying the actual receipt of funds" (prior research, DBS terms 6.6 to 6.7). The verification step in §1.1 and the queue in §4.9 exist to meet this.

---

## 6. Phased delivery

| Phase | Scope | Rough size (one developer) |
|---|---|---|
| **0. Refactor** | `deliverPaidPurchase` taken out of the webhook, no behaviour change. Covered by existing webhook tests | 3 to 5 days. The riskiest part: every kind's grant moves |
| **1. Manual PayNow direct** | Settings and verification; `services/paynow/qr.ts` with vectors; the three tables (migration 0153); checkout `method: 'paynow'` for packages, Merch and add-ons; the member PayNow page; staff queue; Balance, Receipt, Finance and refund branches; sweeper; Promo Hold extension; emails; Stripe's PayNow off when this is on; e2e journey; new IDs in `docs/md/test-scenarios.md` | 3 to 4 weeks |
| **1b. Workshops** | Capacity re-check on grant; split `bookWorkshopPaid` | 3 to 5 days |
| **Pilot** | One studio, one bank. S$1 tests on four payer apps. Collect sample alert emails | 2 weeks elapsed, little build |
| **2. Alert emails, suggested matches** | Inbound address, parser for the pilot bank, `paynow_credits` from email, one-tap confirm, unparsed alerts shown to staff. Automatic confirmation behind a per-studio opt-in, only for a bank whose samples meet §3.2 | 1.5 to 2 weeks per first bank, then 2 to 3 days per further bank |
| **3. Bank API** (only for studios above about S$7,700 a month) | DBS RAPID ICN as a third-party recipient. PGP, webhook endpoint, matcher into `paynow_credits` | About 2 weeks of build, after 4 to 6 weeks of DBS onboarding |

Docs to update with phase 1: `be/CONTEXT.md` (new terms PayNow Payment and PayNow Credit), `docs/md/be-portal.md`, `be-client.md`, `fe-client-features.md`, `admin-restructure.md`, `spec-finance.md` § Money-in sources, and a new ADR in `be/docs/adr/` recording "PayNow direct is confirmed by money seen, never by a screenshot; a payment records the payee it was taken on".

---

## 7. Open questions

**For the product owner**

1. Who may mark a payment received: Admins only, or front-desk instructors through a new permission (ADR 0012)?
2. What confirmation delay is acceptable? It sets `review_hours` and staffing. With manual checking, a member who buys at 11pm may not be able to book until morning.
3. Should a studio with no Stripe credentials be allowed to sell with PayNow direct only? Today `requireProviderAccount` blocks every paid checkout.
4. Should workshops hold a place while a PayNow payment awaits confirmation? Fairer to the payer, but it blocks others.
5. Is automatic confirmation from alert emails wanted at all, or should staff always confirm, given that alerts make confirming one tap?
6. When a studio has Entities that are separate companies, do we need one payee per company?
7. Should a UEN change need super-portal approval as well as Admin emails? It decides where members' money goes.

**For the studio's bank**

8. Please send the PayNow QR specification. Confirm the template ID (`26`), GUID (`SG.PAYNOW`), proxy-type code for UEN (`2`), amount-editable flag (`03`), expiry (`04`, date-only or with time), the MCC to use, and that the reference goes in `62`/`01`.
9. Does your app refuse a QR past its `04` expiry? Does it refuse to let the payer change the amount when `03` is `0`?
10. Do incoming-PayNow alert emails for a business account include the reference, payer name, amount, bank transaction reference and account number (masked)? From what address? Are they DKIM-signed?
11. For API notifications (DBS RAPID ICN, UOB Credit Notification): does the message include the QR's reference? What is the price per account? Can a platform receive them for many client businesses, each with its own authorisation?
12. Is a PayNow payment's reference always shown on the statement as entered, or can it be cut short or changed?

---

## Sources

**Standards and regulators**

- EMVCo, *EMV QR Code Specification for Payment Systems, Merchant-Presented Mode*, v1.1, November 2020. [Copy hosted on GitHub](https://mvallim.github.io/emv-qrcode/docs/EMVCo-Merchant-Presented-QR-Specification-v1.1.pdf). The official copy is at emvco.com.
- MAS, [SGQR](https://www.mas.gov.sg/development/e-payments/sgqr) and the [SGQR fact sheet](https://www.mas.gov.sg/-/media/MAS/resource/news_room/press_releases/2018/Annex-A-Fact-sheet-on-SGQR.pdf).
- MAS, [Payments service licensing FAQs](https://www.mas.gov.sg/contact-us/faqs/payments-faqs/payments-service-licensing-faqs) and the [guide to the Payment Services Act 2019](https://www.mas.gov.sg/-/media/mas/regulations-and-financial-stability/regulations-guidance-and-licensing/payment-service-providers/guide-to-the-payment-services-act-2019.pdf).
- IRAS, [GST: what it is and how it works](https://www.iras.gov.sg/taxes/goods-services-tax-%28gst%29/basics-of-gst/goods-and-services-tax-(gst)-what-it-is-and-how-it-works).
- ABS, [merchant surcharge prohibition FAQ](https://abs.org.sg/docs/library/merchant-surcharge-prohibition-faq_5jun2026.pdf).

**Banks**

- DBS: [PayNow Corporate FAQ](https://www.dbs.com.sg/sme/paynow), [PayNow SGQR](https://www.dbs.com.sg/sme/paynowsgqr), [IDEAL alerts](https://www.dbs.com.sg/sme/day-to-day/ways-to-bank/alerts), [IDEAL alerts tutorial (PDF)](https://www.dbs.com/documents/1055266/383725706/DBS+IDEAL+Tutorial-+Alerts-new.pdf), [CollectSmart / RAPID ICN](https://www.dbs.com.sg/sme/day-to-day/ways-to-bank/rapid/collectsmart), [RAPID](https://www.dbs.com.sg/corporate/solutions/rapid).
- UOB: [eAlerts maintenance form TB-77/F (07.26)](https://www.uob.com.sg/assets/web-resources/business/pdf/digital/uob-ealerts/ealert-maintenance-form.pdf), [API services](https://www.uob.com.sg/business/digital/uob-api-services.page).
- OCBC: [Velocity](https://www.ocbc.com/velocity), [OneCollect](https://www.ocbc.com/business-banking/accounts-and-services/ocbc-onecollect/index.html), [Receiving payments](https://www.ocbc.com/business-banking/accounts-and-services/receiving-payments.html).

**Payment providers**

- Stripe: [PayNow docs](https://docs.stripe.com/payments/paynow), [pricing](https://stripe.com/en-sg/pricing/local-payment-methods).
- [HitPay pricing](https://www.hitpayapp.com/sg/pricing), [Razorpay SG pricing](https://razorpay.com/sg/pricing/), [Omise pricing](https://www.omise.co/pricing/singapore), [Airwallex fee schedule](https://www.airwallex.com/sg/terms/fee-schedule), [HitPay's Airwallex comparison](https://hitpayapp.com/hitpay-vs-airwallex) (a competitor's claim), [Aspire: receiving PayNow](https://help.aspireapp.com/sg/en/articles/11631530-guide-to-receiving-paynow-transfers).

**Community sources (unconfirmed, used only for the PayNow sub-tags and app behaviour)**

- [chengkiang, SG PayNow QR generator gist and comments](https://gist.github.com/chengkiang/7e1c4899768245570cc49c7d23bc394c).
- [ThunderQuoteTeam/PaynowQR](https://github.com/ThunderQuoteTeam/PaynowQR) (npm `paynowqr`), [VirgilZhao/paynow](https://github.com/VirgilZhao/paynow), [poonchuanan/Python-PayNow-QR-Code-Generator](https://github.com/poonchuanan/Python-PayNow-QR-Code-Generator).
- [KachingQR, "How a PayNow QR code works"](https://dev.to/kachingqr/how-a-paynow-qr-code-works-the-payload-field-by-field-2h5a) (AI-assisted, commercial).
- UEN shapes: [python-stdnum `sg/uen.py`](https://sources.debian.org/data/main/p/python-stdnum/2.1-3/stdnum/sg/uen.py), [ClearTax](https://www.cleartax.com/sg/en/unique-entity-number-uen).
- [Digital for Life, online banking guide (2024)](https://www.digitalforlife.gov.sg/-/media/digital-for-life/resources/documents/2024/01/online-banking): the DBS "Photo Library" scan.
- npm registry metadata for the packages in §2.6, read 20 December 2026.

## Source limits

- No public PayNow or SGQR document defines the `26` sub-tags. They are community knowledge until a bank's specification confirms them.
- No bank documents the content, sender or signing of its incoming-PayNow alert emails. Phase 2 cannot be designed in detail until real samples arrive.
- DBS RAPID's message fields are not public. UOB's and OCBC's API prices are not public.
- uen.gov.sg, OCBC's alert pages and UOB's `alertme` page refused or redirected automated access. HSBC's Omni Collect PayNow API page returned 404.
- Fees for Xendit, 2C2P, Fazz, Nium and Reddot were not found.
