import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alreadyDelivered,
  rememberDelivered,
  resetIdempotencyCache,
  IDEMPOTENCY_TTL_MS,
} from "./idempotency.ts";

test("a delivered key dedupes its retry inside the TTL", () => {
  resetIdempotencyCache();
  assert.equal(alreadyDelivered("k1", "fp", 1_000), false);
  rememberDelivered("k1", "fp", 1_000);
  assert.equal(alreadyDelivered("k1", "fp", 2_000), true);
  assert.equal(alreadyDelivered("other", "fp", 2_000), false);
});

test("a key stops deduping after the TTL", () => {
  resetIdempotencyCache();
  rememberDelivered("k1", "fp", 0);
  assert.equal(alreadyDelivered("k1", "fp", IDEMPOTENCY_TTL_MS + 1), false);
});

test("absent keys never dedupe and are never remembered", () => {
  resetIdempotencyCache();
  rememberDelivered(null, "fp", 0);
  rememberDelivered("", "fp", 0);
  assert.equal(alreadyDelivered(null, "fp", 0), false);
  assert.equal(alreadyDelivered("", "fp", 0), false);
  assert.equal(alreadyDelivered(undefined, "fp", 0), false);
});

test("a key reused for a different message never suppresses it", () => {
  resetIdempotencyCache();
  rememberDelivered("k1", "student@example.com\nReset", 1_000);
  assert.equal(alreadyDelivered("k1", "other@example.com\nReset", 2_000), false);
  assert.equal(alreadyDelivered("k1", "student@example.com\nVerify", 2_000), false);
  assert.equal(alreadyDelivered("k1", "student@example.com\nReset", 2_000), true);
});

test("an over-long key never dedupes and is never remembered", () => {
  resetIdempotencyCache();
  const huge = "k".repeat(201);
  rememberDelivered(huge, "fp", 1_000);
  assert.equal(alreadyDelivered(huge, "fp", 2_000), false);
});
