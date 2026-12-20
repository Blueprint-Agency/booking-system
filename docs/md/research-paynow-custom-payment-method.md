# Research: PayNow without Stripe's fee, as a Stripe custom payment method

**Question.** The studio wants to take PayNow without paying Stripe's PayNow fee, by adding PayNow to Stripe as a self-managed "custom payment method". What must the studio gather, who does each item go to, and what does the platform have to build?

Researched 17 December 2026 from primary sources only (Stripe, ABS, MAS, the banks). Code references are to `staging` at `53a1dfa2`.

## Short answer

1. **Stripe needs no PayNow details.** A Stripe custom payment method is a name and a logo. The [creation steps](https://docs.stripe.com/changelog/clover/2025-10-29/custom-payment-methods) have no field for a UEN, a QR code or a bank account. Those go to the studio's bank and to our platform.
2. **Yes, Stripe's 1.3% is avoided**, because Stripe never touches the money. It is replaced by whatever the bank charges: currently nothing for a plain incoming PayNow at DBS and UOB (waived to 31 December 2028), or about 0.25% to 0.5% for DBS's merchant products.
3. **The biggest catch is confirmation.** Stripe will not know a payment arrived, so neither will we. Either a person checks the bank account and marks each sale paid, or we integrate with the studio's bank.
4. **It does not work with our checkout today.** We send members to Stripe's hosted Checkout page. Stripe does not show this kind of custom payment method there.
5. **Recommendation: skip the Stripe part.** Offer "PayNow to the studio" on our own checkout page, before the redirect to Stripe. The studio gathers the same details, and we avoid rebuilding card checkout and an unresolved question in Stripe's terms (see [Open questions](#open-questions)).

### What it saves

| Route | Cost on a S$200 sale | Confirms by itself? |
|---|---|---|
| Stripe's own PayNow | S$2.60 ([1.3%](https://stripe.com/en-sg/pricing/local-payment-methods)) | Yes |
| DBS MAX API | S$1.00 ([0.50%](https://www.dbs.com.sg/sme/max), plus a one-time set-up fee) | Expected, but DBS publishes no technical detail |
| DBS MAX app | S$0.50 ([0.25%](https://www.dbs.com.sg/sme/max)) | Notifies staff in the app, not our system |
| Plain PayNow to the studio's account | S$0 during the fee waiver, then possibly S$0.20 | No. Staff check the bank |

## Checklist to hand to the studio

### A. Details to gather

| # | Item | Example format | Who supplies it | Where it goes | Needed? | Source |
|---|---|---|---|---|---|---|
| 1 | UEN (the business's Unique Entity Number) | `201812345X` | Studio | Bank, then our platform | Required | [ABS](https://www.abs.org.sg/consumer-banking/pay-now) |
| 2 | Business bank account in SGD, in the business's own name. Not a personal or subsidiary account | Bank name, account number | Studio | **Bank only.** We do not need the account number | Required | [DBS FAQ](https://www.dbs.com.sg/sme/paynow) |
| 3 | UEN suffix: 3 letters or numbers, so these payments have their own PayNow ID | `A12`, giving `201812345XA12` | Studio chooses, bank registers | Bank, then our platform | Optional, recommended. Required if the plain UEN is already registered elsewhere | [DBS](https://www.dbs.com.sg/sme/paynow), [UOB](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page) |
| 4 | Proof that the PayNow ID is live | Screenshot of "Registered" status, or a S$1 test payment | Studio | Our platform team | Required (our rule) | Status wording from [UOB](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page) |
| 5 | Exact account name as the bank holds it. Members see this name when they pay, and the business cannot choose another | `EXAMPLE WELLNESS PTE. LTD.` | Studio, from the bank | Our platform, to show "check the name is…" | Required (our rule) | [UOB FAQ](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page) |
| 6 | PayNow QR specification. The studio may pass it to a service provider it has engaged to generate QR codes | A document from the bank | Studio asks the bank | Our platform team | Required if we generate a QR per sale | [DBS FAQ](https://www.dbs.com.sg/sme/paynow), [DBS terms 6.6](https://www.dbs.com.sg/documents/1038650/69640416/dbs-paynow-terms-and-conditions.pdf) |
| 7 | The bank's own PayNow QR, downloaded from business banking | Image file | Studio | Our platform team, to compare with ours | Useful. It holds the PayNow ID only, with no amount or reference | [DBS FAQ](https://www.dbs.com.sg/sme/paynow) |
| 8 | How the studio will learn of a payment: bank app, email alert, or bank API | "Email alerts to accounts@…" | Studio | Bank to switch on; our platform to know which | Required | See [section 4](#4-knowing-a-payment-arrived) |
| 9 | Who may mark a sale as paid, and how quickly | "Front desk, within 2 hours, 9am to 9pm" | Studio | Our platform | Required (our rule) | None: an operating decision |
| 10 | Bank's written answer on fees for incoming PayNow for this business type | "Waived until 31 Dec 2028" | Studio asks the bank | Studio's records | Recommended. DBS reserves S$0.20 for "certain use cases and industries" | [DBS pricing guide, p.7](https://www.dbs.com.sg/documents/276102/282855/pricing-guide.pdf/0773e2ea-4475-834e-d328-8aa396d0679b) |
| 11 | Refund process: who sends it and from which account | "Owner, from business banking" | Studio | Our platform (policy text) | Required | See [section 4](#refunds) |
| 12 | Does one UEN cover everything sold? | "Yoga and Pilates are separate companies" | Studio | Our platform | Required if the studio has more than one legal company | A UEN [cannot link to another entity's account](https://www.dbs.com.sg/sme/paynow) |

### B. Only if we also add it to Stripe (not recommended)

| # | Item | Who supplies it | Where it goes | Needed? | Source |
|---|---|---|---|---|---|
| 13 | Display name, e.g. "PayNow (direct to studio)" | Studio | Stripe Dashboard > Settings > Payments > Custom payment methods | Required | [Stripe](https://docs.stripe.com/payments/payment-element/custom-payment-methods) |
| 14 | Logo, readable at 16x16 pixels, and **the right to use it** | Studio, via its bank | Stripe Dashboard | Required | [Stripe logo advice](https://docs.stripe.com/payments/payment-element/custom-payment-methods), [marks rules](https://docs.stripe.com/payments/payment-methods/custom-payment-methods#marks-requirements) |
| 15 | Acceptance of Stripe's custom payment method terms | Studio's Stripe account owner | Stripe Dashboard | Required | [Stripe](https://docs.stripe.com/changelog/clover/2025-10-29/custom-payment-methods) |
| 16 | The type ID Stripe creates, starting `cpmt_` | Studio, after step 13 | Our platform | Required. Stripe has no API to look it up | [Stripe](https://docs.stripe.com/payments/payment-methods/custom-payment-methods) |

### C. Steps for the studio

1. Register PayNow with the bank, with the UEN and (recommended) a new suffix. At DBS: IDEAL > Apply > PayNow & SGQR > Register/manage. At UOB: Infinity > Services > Manage/Register PayNow, or the UOB SME app.
2. Turn on alerts for incoming payments.
3. Ask the bank for the PayNow QR specification and for its fee answer.
4. Send us items 1, 3 to 9, 11 and 12. **Do not send bank logins.**
5. When the new route is live, switch off Stripe's PayNow in the Stripe Dashboard. Otherwise members can still pick it on Stripe's page, and the 1.3% still applies.

## Findings

### 1. Stripe custom payment methods

**What they are.** Payment methods "[processed outside of Stripe](https://docs.stripe.com/payments/payment-methods/custom-payment-methods)". Stripe shows the button. The business processes the payment.

**What Stripe does not do.** Stripe's [disclaimer](https://docs.stripe.com/payments/payment-methods/custom-payment-methods#compliance) says it is not responsible for "any charges, refunds, disputes, settlements, or funds flows", nor for order confirmation and reconciliation. It moves no money and verifies nothing.

**Where they work** ([product support table](https://docs.stripe.com/payments/payment-methods/custom-payment-methods#product-support)):

| Stripe surface | Shown in your own form, you handle payment | Redirect type, through an adapter you host |
|---|---|---|
| Payment Element (Payment Intents API) | Supported | Not supported |
| Payment Element (Checkout Sessions API) | Not supported | Supported |
| **Checkout (what we use)** | **Not supported** | Supported, but [by request only](https://docs.stripe.com/payments/payment-methods/custom-payment-methods/redirect) (private preview) |
| Payment Links | Not supported | Not supported |
| Express Checkout Element | Private preview | Not supported |
| Subscriptions | Supported | Supported |
| Invoicing | Supported, but [not on the hosted invoice page](https://docs.stripe.com/billing/subscriptions/third-party-payment-processing?process-payments-third-party=own-processor) | Saved methods only |

The table does not split Checkout into hosted and embedded. The "embedded" display option inside the Payment Element, which could show a QR in place, is also a [preview on request](https://docs.stripe.com/payments/payment-element/custom-payment-methods).

**Versions.**

- The API for custom payment methods and Payment Records arrived in [`2025-10-29.clover`](https://docs.stripe.com/changelog/clover/2025-10-29/payment-records). Those pages carry no preview label. The server library gained both in [stripe-node 19.2.0](https://github.com/stripe/stripe-node/blob/master/CHANGELOG.md).
- Browser types for `customPaymentMethods` arrived in [@stripe/stripe-js 5.0.0](https://github.com/stripe/stripe-js/releases/tag/v5.0.0). Stripe's guide states no minimum version.
- We run stripe-node 14.25.0 with API `2023-10-16`, which has neither. This matters only if we report payments to Stripe.

**Regions.** Stripe's [Billing integration](https://docs.stripe.com/billing/subscriptions/third-party-payment-processing?process-payments-third-party=own-processor) lists Singapore as a supported business country. The general page lists no country limit for one-off payments.

**Reporting payments to Stripe (optional).** The [Payment Records API](https://docs.stripe.com/payments/payment-records) adds an outside payment to the studio's Stripe records. It needs the amount, the time, the payment method and a processor entry, and accepts the bank reference. It records what we tell it and checks nothing.

**Refunds and disputes.** Refunds [cannot be started from Stripe](https://docs.stripe.com/billing/subscriptions/third-party-payment-processing?process-payments-third-party=own-processor), and disputes cannot be managed there. The studio returns the money itself. We can then [report the refund](https://docs.stripe.com/api/payment-record/report-refund/report).

**Does Stripe charge for it?**

- For a one-off payment outside Billing and Invoicing, Stripe's pricing and docs pages we read state **no fee** for showing the method or creating a Payment Record. They do not say in words that it is free.
- Stripe **does** charge if its other products are used: outside payments [count toward Billing volume](https://docs.stripe.com/billing/subscriptions/third-party-payment-processing?process-payments-third-party=own-processor) ([0.7%](https://stripe.com/en-sg/billing/pricing) pay-as-you-go), and one-off invoices fall under [Invoicing pricing](https://stripe.com/en-sg/invoicing/pricing) (from 0.4%). We use neither.

**May it be used for PayNow, which Stripe already offers?** Not settled.

- The only [prohibited custom methods listed](https://docs.stripe.com/payments/payment-methods/custom-payment-methods#restricted-custom-payment-methods) are crypto-related ones in Indonesia and Thailand. PayNow is not on that list.
- But Stripe's [Orchestrated Services terms](https://stripe.com/en-sg/legal/ssa-services-terms) (last modified 28 September 2026) define a custom payment method as one "**not supported by a User's Stripe integration**… that Stripe permits". Stripe supports PayNow for Singapore accounts, so this wording could be read against us.
- Stripe can remove any custom method at any time, and the business must then take it down immediately.
- Neither the studio nor we may suggest that Stripe processes the payment.

### 2. Stripe's own PayNow, for comparison

| | Stripe's PayNow |
|---|---|
| Fee | [1.3% per successful transfer](https://stripe.com/en-sg/pricing/local-payment-methods), with no fixed part listed |
| Confirmation | [Immediate](https://docs.stripe.com/payments/paynow), sent to our system automatically |
| QR code | Made by Stripe for each payment, valid 1 hour, cannot be paid twice |
| Name members see | `STRIPE PAYMENTS SINGAPORE PTE. LTD.` |
| Limits | S$0.50 to S$200,000 |
| Refunds | Full or partial within 90 days, in up to 5 minutes |
| Fee on refund | [Not returned](https://support.stripe.com/questions/understanding-fees-for-refunded-payments) |
| Disputes | No chargebacks |
| Payout | Available in the Stripe balance after 1 day |

The 1.3% buys automatic confirmation, single-use QR codes, matching to the sale, and one-click refunds. The self-managed route has to replace all four.

### 3. PayNow for businesses (PayNow Corporate)

**Who may register.** "Singapore incorporated entities, government agencies, associations, and societies" with a Singapore UEN and an account at a participating bank ([DBS](https://www.dbs.com.sg/sme/paynow), [UOB](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page)). Neither page names sole proprietorships. If the studio is one, ask the bank.

**Information the bank needs.** Registered name, UEN, account and suffix if any, plus an email address on [DBS's paper form](https://www.dbs.com.sg/iwov-resources/pdf/sgcorp/payments/domestic-funds-transfers/paynow/registration-form.pdf), signed by the authorised signatories.

**PayNow ID types a business can use.**

- **UEN**, or **UEN plus a 3-character suffix**. Each ID links to one account only. One business can hold several IDs, across several banks. UOB says the suffix is uppercase.
- **VPA** (Virtual Payment Address), for accounts at non-bank wallets rather than banks. UOB shows the business form as `UEN12345678X#DASH`. A studio with a bank account does not need one.
- Not a mobile number or NRIC ([Standard Chartered FAQ](https://av.sc.com/sg/content/docs/PayNow_FAQs_External_Circulation.pdf)).

**What goes in a PayNow QR.** PayNow QR follows SGQR, which [adapts EMVCo's merchant-presented standard](https://www.mas.gov.sg/-/media/MAS/resource/news_room/press_releases/2018/Annex-A-Fact-sheet-on-SGQR.pdf).

| Field | What we could confirm |
|---|---|
| PayNow ID (UEN or UEN + suffix) | Required ([DBS](https://www.dbs.com.sg/sme/paynow)) |
| Amount | Optional ([DBS](https://www.dbs.com.sg/sme/paynow)). Include it, so the member cannot mistype |
| Payment or bill reference | Optional, up to 25 characters, and appears on the studio's statement ([DBS](https://www.dbs.com.sg/sme/paynow)). In DBS's SGQR labels the [payer cannot change it](https://www.dbs.com.sg/sme/paynowsgqr) |
| Merchant name | Up to 25 characters on [DBS's SGQR form](https://www.dbs.com.sg/iwov-resources/images/sgcorp/dbscontent/products/paynow-sgqr/registration-form.pdf) |
| ID-type code, "amount editable" flag, expiry date | **No public primary source found.** Tutorials describe them, but the codes must come from the bank's specification (item 6) |

- **Static or dynamic.** A static QR is reused and carries no sale details. A dynamic QR is made for each sale with its amount and reference. Use dynamic: it is what makes matching possible. ABS says SGQR is static by default and to [ask the bank about dynamic](https://abs.org.sg/docs/library/paynow-launch---business-faqs.pdf).
- **Responsibility.** Under DBS's terms, a business that generates its own QR must follow the bank's latest specification and is "[solely responsible for verifying the actual receipt of funds](https://www.dbs.com.sg/documents/1038650/69640416/dbs-paynow-terms-and-conditions.pdf)" (6.7).

**Limits.** S$200,000 per instant payment ([DBS](https://www.dbs.com.sg/sme/paynow), [UOB](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page)). The member's own bank may allow less: in [2020](https://www.abs.org.sg/docs/library/paynow-increases-default-limit-for-ad-hoc-transactions47e3a99f299c69658b7dff00006ed795.pdf) banks' limits ranged from S$5,000 to S$200,000, and customers can set their own. On the minimum, ABS's older SGQR FAQ says S$1 and UOB says none.

**Bank charges for receiving PayNow.**

| Bank | Charge |
|---|---|
| DBS | [Waived to 31 December 2028](https://www.dbs.com.sg/documents/276102/282855/pricing-guide.pdf/0773e2ea-4475-834e-d328-8aa396d0679b) on IDEAL, with a right to charge S$0.20 for certain uses and industries |
| UOB | [S$0.20, waived to 31 December 2028](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page), for instant payments |
| OCBC | S$0.20, waived to 31 December 2028, per a search excerpt of its [pricing guide](https://www.ocbc.com/business-banking/help-and-support/accounts-and-services/business-pricing-guide). **Not confirmed:** OCBC's site blocked us |

**No surcharge allowed.** A business may not charge members extra for PayNow, with [no exemptions](https://abs.org.sg/docs/library/merchant-surcharge-prohibition-faq_5jun2026.pdf). The penalty can be losing PayNow.

### 4. Knowing a payment arrived

| Method | What the studio sets up | What it gives | Suits |
|---|---|---|---|
| **Staff check the bank, then mark paid** | Business banking access for the right staff | Certain, but manual. Statement shows payer name, amount and reference ([DBS](https://www.dbs.com.sg/sme/paynow)) | Starting out, low volume |
| **Bank email alerts** | DBS eAlerts or [UOB eAlerts](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page) | Tells staff when to look | Alongside manual checking |
| **DBS MAX app** | Apply through IDEAL's Merchant Services tab | [In-app notification](https://www.dbs.com.sg/sme/dbs-max-oms/1ms-faq.pdf) and PayNow refunds. 0.25% fee | Front desk |
| **DBS MAX API** | Contact DBS. One-time set-up fee | PayNow QR at online checkout. 0.50% fee | Automatic confirmation |
| **DBS RAPID** | Contact the relationship manager | Inward Credit Confirmation API. [Typically 4 to 6 weeks](https://www.dbs.com.sg/corporate/solutions/rapid); needs REST/JSON and PGP encryption | Automatic, higher volume |
| **UOB API** | Any corporate client may apply, through UOB | [Credit Notification](https://www.uob.com.sg/business/digital/uob-api-services.page), which UOB suggests for e-commerce checkout. Also corporate refunds | Automatic confirmation |
| **OCBC API / OneCollect** | Contact OCBC | Search excerpts describe a PayNow QR API with payment alerts. **Not confirmed:** site blocked or unavailable | Ask OCBC |

None of these banks publishes a full list of onboarding documents, message formats or API prices that we could read. The studio must ask. Each bank is also a separate integration, so this does not scale across studios the way Stripe does.

**Never accept a screenshot as payment.**

- Screenshots are forged. Singapore Police have [described scammers](https://www.police.gov.sg/media-hub/news/2023/20230928_police_advisory_on_scams_targeting_it_equipment_and_accessories_companies) sending businesses fake ones showing deposits that never arrived.
- A real screenshot can be reused for a second purchase, show a payment to someone else, or show the wrong amount.
- DBS tells merchants to [check for payment confirmation](https://www.dbs.com.sg/sme/paynowsgqr) before releasing goods.
- Rule: a sale is paid only when the money is seen in the bank account, with the right amount and reference. A screenshot may help find a payment, never prove it.

#### Refunds

The studio sends the money back from its own bank. Statements show the payer's name but [not their PayNow ID](https://www.dbs.com.sg/sme/paynow), so the studio must ask the member where to send it. Outgoing transfers may cost: UOB lists [S$0.50](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page) per instant PayNow payment.

### 5. What our code does today

- **Checkout is Stripe's hosted page.** `createCheckoutSession` (`be/src/services/billing/checkout-session.ts`) returns a URL and the member app redirects to it. No Stripe script loads in the member app (`fe-client/src/lib/security-headers.ts`).
- **Stripe's PayNow is already supported.** A full-price checkout offers whatever the studio's Stripe Dashboard has switched on. Part payments, corporate packages and "save this card" are cards only.
- **A manual PayNow value exists, but only for imported history.** `offline_payment_method` in `be/src/db/enums.ts` includes `paynow`. Only the Mindbody import writes it. No screen or route lets staff record a PayNow sale.
- **Granting depends on Stripe.** Packages and bookings are granted inside the Stripe webhook handler (`webhook-handler.ts`), from a Stripe session.
- **Payment rows assume Stripe.** `stripe_payments.payment_intent_id` is required, and refunds call Stripe for every payment.
- **Finance is mostly ready.** It already has a PayNow category (`services/finance/methods.ts`).

### 6. What the platform has to build

**Recommended: PayNow on our own checkout page, outside Stripe**

1. **Studio settings.** On/off switch, UEN, suffix and account name, with validation. Decide whether this is per studio or per Entity (item 12).
2. **A choice on our checkout page**: "PayNow to the studio" or "Card". The PayNow path must not show "Secured by Stripe".
3. **A PayNow page.** A QR made to the bank's specification, with the exact amount, a unique reference of up to 25 characters, the name to expect, a time limit, and "we'll confirm once the studio has received it".
4. **A waiting state.** The Purchase stays open and grants nothing. The member and the studio can both see that it is waiting. Today an open Purchase with nothing paid is not listed to the member.
5. **A staff queue.** "Mark received" records the bank reference, the amount, who confirmed and when. It must refuse a reused bank reference and handle wrong amounts, late payments and duplicates.
6. **Payment rows that are not Stripe's**, and one shared grant path used by both the webhook and "Mark received", so the two cannot drift.
7. **Refunds recorded by hand.** Staff send the money, then record it. The existing refund reversal then runs without calling Stripe.
8. **Expiry rules.** A capped Promo Code is held for 30 minutes, which is too short if staff confirm later. Workshop places have the same question.
9. **Receipts, emails and wording** for waiting, confirmed and expired payments.
10. **Later, per bank:** automatic confirmation from a bank notification, feeding the same "received" step.

Start with full-price purchases only. No stripe-node upgrade is needed.

**Alternative: the same thing as a Stripe custom payment method.** All of the above, **plus**:

- Replace hosted Checkout with the Payment Element for cards too, including saved cards, part payment and webhooks.
- Store each studio's publishable key and `cpmt_` ID. We hold no publishable key today.
- Allow Stripe's scripts in the member app's security policy.
- Upgrade stripe-node from 14 to at least 19.2 if we report payments to Stripe.

It adds a PayNow button inside Stripe's form and, optionally, a Stripe record of the sale. It does not add confirmation.

A third route, Stripe's redirect type, could keep hosted Checkout and send members to our PayNow page. It is in private preview, so it should not be planned around.

## Open questions

**For Stripe (ask in writing, only if using a custom payment method)**

1. May a Singapore account add PayNow as a custom payment method when Stripe offers PayNow natively? The terms are unclear (section 1).
2. Is there any fee for a Payment Record on a one-off payment? None is published.
3. Is there a ready-made PayNow preset? The preset list is visible only inside the Dashboard, which we did not open.

**For the studio's bank**

4. Which bank is it? The answer decides fees, alerts and API options.
5. Will incoming PayNow from online sales stay free for this business type, and what happens after 31 December 2028?
6. Will it supply the PayNow QR specification, including the ID-type code, the editable-amount flag and expiry?
7. What are the API's onboarding documents, price and timeline? Does its notification include our payment reference?
8. May the studio show the PayNow logo online, and under what rules? We found no public logo guideline from ABS. DBS's [SGQR terms](https://www.dbs.com.sg/iwov-resources/images/sgcorp/dbscontent/products/paynow-sgqr/terms-and-conditions.pdf) give merchants no rights in the PayNow mark.

**For the product owner**

9. Is the saving worth the staff time? At S$10,000 of PayNow sales a month, Stripe's fee is S$130.
10. How long may a member wait for a package or class after paying? Stripe's PayNow confirms immediately. Manual checking can take until the next morning.

## Source limits

- OCBC's website refused automated access and its API store was unavailable. OCBC facts above come from search excerpts and are marked.
- Some bank and ABS documents are old: the DBS PayNow form (2018), the DBS SGQR form and the ABS SGQR FAQ (2019), and the ABS limits table (2020). Confirm them with the bank.
- The EMVCo and SGQR technical specifications were not read. Nothing here states a QR field code.
