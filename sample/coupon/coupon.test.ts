import test from "node:test";
import assert from "node:assert/strict";
import { isCouponValid } from "./coupon.js";

const ISSUED_AT_MS = Date.parse("2026-12-22T00:00:00.000Z");
const COUPON = { code: "NIGHTSHIFT30", issuedAtMs: ISSUED_AT_MS };

test("29:59 (1799s) - valid", () => {
  assert.equal(isCouponValid(COUPON, ISSUED_AT_MS + 1799 * 1000), true);
});

test("30:00 (1800s) - expired", () => {
  assert.equal(isCouponValid(COUPON, ISSUED_AT_MS + 1800 * 1000), false);
});

test("30:01 (1801s) - expired", () => {
  assert.equal(isCouponValid(COUPON, ISSUED_AT_MS + 1801 * 1000), false);
});
