export const COUPON_EXPIRY_SECONDS = 30 * 60;

export interface Coupon {
  code: string;
  issuedAtMs: number;
}

export function getCouponAgeSeconds(coupon: Coupon, nowMs: number): number {
  if (typeof coupon.issuedAtMs !== "number" || !Number.isFinite(coupon.issuedAtMs) ||
      typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new Error("Invalid coupon.issuedAtMs or nowMs: must be finite numbers");
  }
  if (nowMs < coupon.issuedAtMs) {
    throw new Error("nowMs cannot be earlier than coupon.issuedAtMs");
  }
  return (nowMs - coupon.issuedAtMs) / 1000;
}

export function isCouponValid(coupon: Coupon, nowMs: number): boolean {
  const ageSeconds = getCouponAgeSeconds(coupon, nowMs);
  return ageSeconds < COUPON_EXPIRY_SECONDS;
}

export function isCouponExpired(coupon: Coupon, nowMs: number): boolean {
  return !isCouponValid(coupon, nowMs);
}
