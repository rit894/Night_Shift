# Coupon Sample Application

This sample module implements a strict 30-minute (1800-second) expiry rule for coupons.

## Expiry Rule
- A coupon is valid when `ageSeconds < 1800` (strictly less than 30 minutes).
- At exactly `30:00` / `1800s` and beyond, the coupon is expired (`isCouponValid` returns `false`).

## Fixed-Clock Boundary Table
Base issued time: `2026-12-22T00:00:00.000Z`

| Offset | Time | Status (`isCouponValid`) |
| --- | --- | --- |
| +1799s | 29:59 | `true` (valid) |
| +1800s | 30:00 | `false` (expired) |
| +1801s | 30:01 | `false` (expired) |

## Notes
- Tests never depend on the system clock (`Date.now()` / `new Date()` with no arguments are prohibited).
- Commands:
  - `npm run sample:setup`
  - `npm run sample:test`
  - `npm run phase2:demo`
