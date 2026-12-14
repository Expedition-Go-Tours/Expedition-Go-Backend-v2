# Stays marketplace checkout

The Stays vertical now has a public storefront API and its own payment/refund
records. Tour payments are untouched: Stays uses a separate `StayPayment`,
`StayRefund` and webhook pair, even though the merchant account is shared.

## API surface (served by `apps/stays-api`)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/travioghana/stays` | public | live catalogue |
| GET | `/api/travioghana/stays/:slug` | public | property + rooms/rates |
| GET | `/api/travioghana/stays/:slug/availability` | public | live room/rate availability |
| GET | `/api/travioghana/stays/:slug/availability-calendar` | public | per-day room counts/statuses for the booking calendar |
| POST | `/api/travioghana/stays/quote` | public | USD total + policy snapshot |
| POST | `/api/travioghana/stays/bookings` | customer | create a hold / booking |
| GET | `/api/travioghana/stays/bookings` | customer | my marketplace bookings |
| GET | `/api/travioghana/stays/bookings/:id` | customer | booking detail |
| POST | `/api/travioghana/stays/bookings/:id/payment-intent` | customer | Stripe PaymentIntent |
| POST | `/api/travioghana/stays/bookings/:id/paypal-order` | customer | PayPal order |
| POST | `/api/travioghana/stays/bookings/:id/paypal-capture` | customer | capture approved PayPal order |
| POST | `/api/travioghana/stays/bookings/:id/cancel` | customer | cancel + policy refund |
| GET | `/api/travioghana/stays/payments/:token` | customer | resolve a pay-later link |

`/api/v1/...` aliases are mounted too. Guest booking is not supported.

## Payment behaviour

- Marketplace prices are converted to USD using `STAYS_GHS_PER_USD` (default
  `15.5`) and the rate is snapshotted on `StayPayment.fxRate`.
- `Pay now` holds inventory for 30 minutes. `Reserve & Pay Later` is available
  only when check-in is at least 7 days away; the hold expires 7 days before
  check-in. A Stays-local timer sweeps expired unpaid holds every 5 minutes.
- Cancellation uses the rate plan snapshot saved at booking time:
  - before `freeCancellationHours`: full refund
  - after the cutoff: total minus the penalty (first night by default)
  - non-refundable / no-show: no refund
  - supplier cancellation: full refund of the captured amount
- A separate `StayRefund` row is written for every refund event.

## Required deployment configuration

Stays service:

```dotenv
STRIPE_SECRET_KEY=
STAYS_STRIPE_WEBHOOK_SECRET=
STRIPE_PUBLISHABLE_KEY=
PAYPAL_ENABLED=true
PAYPAL_CLIENT_ID=
PAYPAL_CLIENT_SECRET=
PAYPAL_BRANDS=ghana
STAYS_PAYPAL_WEBHOOK_ID=
STAYS_GHS_PER_USD=15.5
```

Stripe webhook endpoint: `https://api.travioghana.com/api/webhooks/stays/stripe`

PayPal webhook endpoint: `https://api.travioghana.com/api/webhooks/stays/paypal`
(the webhook id here is `STAYS_PAYPAL_WEBHOOK_ID`, not the tour webhook).

## Migration and backfill

1. Apply `prisma/migrations/20261205180000_stays_live_checkout`.
2. Run `npm run backfill:stays-slugs` to give legacy properties public URLs.
   New/edited/published properties get a slug automatically, and public lookups
   fall back to the property id until then.
3. Reload Nginx with `deploy/nginx/api-routing.conf`; public Stays, the Stays
   webhooks and `/stays-socket` must reach port 5100.

## Realtime

`stays-api` serves Socket.IO at `/stays-socket`. Anonymous clients join the
public room; signed-in suppliers join their supplier room and the dashboard
invalidates all `["stays"]` queries on any event. Storefront catalogue/detail
views refetch on `stays.changed`, so supplier edits appear without a reload.
