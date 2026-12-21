# Stock Manager

Stock, orders, payments and deliveries for a small shop, built to run from a phone.

- **Staff app** (`/`): photograph items, scan barcodes or type details, set prices, adjust stock.
- **Orders** (`/orders.html`): confirm payments, hand parcels to couriers, track delivery, cancel and refund.
- **Reports** (`/reports.html`): sales, low stock, COD cash owed by couriers, open problems, AI usage, activity log.
- **Online shop** (`/shop/`): customers browse, check out, pay and follow their order.

## Run it

Needs **Node 22.13+** (built-in SQLite: nothing to compile).

```bash
npm install
cp .env.example .env        # then edit
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password' npm start   # first run creates the owner account
npm test                    # 75 tests, payment providers are simulated
```

More staff accounts: sign in as the owner and use `POST /api/users`, or `npm run create-user -- email password staff`.
Data (SQLite + photos) lives in `./data`. Back it up. Settings are environment variables: see `.env.example`.

**HTTPS is required** for real use: payment providers send customers back to `PUBLIC_URL`, and phone browsers only allow the live camera scanner on HTTPS. For a quick phone test use a tunnel (`cloudflared tunnel --url http://localhost:3000`); for real use deploy somewhere with HTTPS and a persistent disk. Set `TRUST_PROXY=1` behind a proxy.

## Money flow

| Method | What happens | Confirmed by |
| --- | --- | --- |
| **eSewa** (ePay v2) | Customer is sent to eSewa with a signed form | Our server checks eSewa's signature, then asks eSewa's status API and compares the amount |
| **Khalti** (ePayment v2) | Customer is sent to Khalti's payment page | Our server calls Khalti's lookup API and compares status and amount |
| **Fonepay / bank QR** | Customer sees your QR and the exact amount | A staff member presses *Confirm payment received* |
| **Cash on delivery** | Order is confirmed straight away | Marked paid when the courier delivers it |
| **Cash (in store)** | Staff-only, for counter sales | Instantly |

Nothing is marked paid because a URL said so: the redirect only triggers a check with the provider. Stock is reserved when an order is placed and released if the order is cancelled or the payment window passes (30 minutes online, 2 hours for QR). Before cancelling an expired order the server asks the provider whether the customer actually paid. A payment that arrives after cancellation is flagged **refund needed** for staff.

Amounts are stored as whole paisa/cents. Prices are set per currency (NPR, USD, INR); an item is only sold in currencies you gave it a price for. eSewa, Khalti, COD and QR are NPR-only, so USD/INR orders are currently staff-entered (cash).

## Deliveries

Hand an order to a courier from the order screen (courier name, tracking number, charge). Statuses: booked, picked up, in transit, out for delivery, delivered, failed, returned, cancelled. Delivered COD parcels move the cash into **Cash couriers owe you** until you tick *Courier handed over the cash*. A returned parcel can be put back in stock.

Couriers can push status updates: `POST /api/shipments/webhook` with JSON `{"tracking_number": "...", "status": "delivered", "courier": "Pathao"}` and header `X-Signature` = hex HMAC-SHA256 of the raw body using `COURIER_WEBHOOK_SECRET`. Common wording ("Out for delivery", "RTO", "delivery_complete"…) is mapped to our statuses; late updates after a final status are ignored.

## Tracking and reports

- **Activity log** (admin): who changed what and when. Passwords and tokens are never stored in it.
- **Issues**: server errors, browser errors, payment problems and "Report a problem" messages from customers collapse into counted items staff can resolve.
- **AI usage**: any AI feature records calls, tokens and cost through `tracker.aiUsage(...)`; the report totals them by feature/model/day. No AI feature exists yet, so it is empty.
- **Accessibility**: `python3 scripts/ui_flow.py` drives the real screens through a full order on a phone-sized browser, runs axe-core on each one and writes `reports/accessibility.md`. Latest: 0 automated violations across 9 screens.

## Security notes

Passwords are scrypt-hashed; sessions are random tokens (only a hash is stored) in HttpOnly SameSite cookies; sign-in is rate limited; cross-site writes are rejected; customers can only see an order with its secret link or their own login; stock levels are never shown exactly to the public. Rate limits are per process.

## Layout

```
server.js            start-up, first admin, expiry sweep
src/app.js           wiring, stock/items API
src/auth.js          accounts, sessions, roles
src/orders.js        order creation, stock reservation, cancel, expiry
src/payments/        providers (eSewa, Khalti, COD, QR, cash) + payment service
src/shipments.js     shipments, courier webhook, COD
src/tracking.js      activity log, issues, AI usage
src/routes/          shop (public) and admin routes
public/              staff app, orders, reports, login; shop/ is the storefront
test/                75 API tests;  scripts/ui_flow.py  browser flow + accessibility
```

## Not done yet (be honest before you go live)

- **Provider live testing.** eSewa and Khalti are built to their published docs and tested against simulations, not against live accounts. Run a real sandbox payment for each (eSewa test credentials work with `ESEWA_ENV=test`; Khalti needs a sandbox key) before taking money.
- **Fonepay** direct integration (needs your merchant agreement and its private docs) and **card payments** (provider not chosen). The QR + staff confirmation method covers Fonepay for now.
- **Courier APIs**: no booking through a courier's own API yet (Pathao, NCM, Upaya...), only manual entry plus the webhook above. Needs each courier's merchant credentials and docs.
- No SMS/email notifications, no tax/VAT lines, no discounts, no counter-sale screen (the API exists), no customer account pages, single server only (SQLite).

## Hosting (online system)

The live system runs entirely on Cloudflare's free plan: `deploy/cloud` puts the app and its SQLite database in one
Durable Object, so no computer has to be on. Publish changes with `cd deploy/cloud && npx wrangler deploy`.

Backups: Team > Backup (admins) downloads one file with everything and can restore it. Tick "This is the backup PC"
on the shop PC to save a copy every day while the app is open. The same file restores into the app running locally
(`npm start`), so the shop PC can take over. Cloudflare can also rewind the database up to 30 days.
