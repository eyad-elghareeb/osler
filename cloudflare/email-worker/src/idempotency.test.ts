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
  assert.equal(alreadyDelivered("k1", 1_000), false);
  rememberDelivered("k1", 1_000);
  assert.equal(alreadyDelivered("k1", 2_000), true);
  assert.equal(alreadyDelivered("other", 2_000), false);
});

test("a key stops deduping after the TTL", () => {
  resetIdempotencyCache();
  rememberDelivered("k1", 0);
  assert.equal(alreadyDelivered("k1", IDEMPOTENCY_TTL_MS + 1), false);
});

test("absent keys never dedupe and are never remembered", () => {
  resetIdempotencyCache();
  rememberDelivered(null, 0);
  rememberDelivered("", 0);
  assert.equal(alreadyDelivered(null, 0), false);
  assert.equal(alreadyDelivered("", 0), false);
  assert.equal(alreadyDelivered(undefined, 0), false);
});
