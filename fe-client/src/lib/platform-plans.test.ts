import test from "node:test";
import assert from "node:assert/strict";
import { PLATFORM_PLANS, monthlyPrice, ringgit } from "./platform-plans.ts";

test("CAT-31 a yearly plan shows its monthly equivalent, to the nearest ringgit", () => {
  assert.equal(monthlyPrice({ monthly: 149, yearly: 1490 }, "monthly"), 149);
  assert.equal(monthlyPrice({ monthly: 149, yearly: 1490 }, "yearly"), 124);
  assert.equal(monthlyPrice({ monthly: 549, yearly: 5490 }, "yearly"), 458);
});

test("CAT-31 every priced plan gives two months free on yearly, as the page says", () => {
  for (const { name, price } of PLATFORM_PLANS) {
    if (price) assert.equal(price.yearly, price.monthly * 10, name);
  }
});

test("CAT-31 ringgit is grouped in thousands", () => {
  assert.equal(ringgit(149), "RM 149");
  assert.equal(ringgit(14990), "RM 14,990");
});
