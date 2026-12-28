import test from "node:test";
import assert from "node:assert/strict";
import {
    checkRateLimit,
    DEFAULT_RATE_LIMIT_TIMEOUT_MS,
} from "../src/lib/rate-limit.ts";

test("DEFAULT_RATE_LIMIT_TIMEOUT_MS is 1500ms", () => {
    assert.equal(DEFAULT_RATE_LIMIT_TIMEOUT_MS, 1500);
});

test("checkRateLimit allows requests when limiter is null or undefined", async () => {
    assert.equal(await checkRateLimit(null, "test_key"), true);
    assert.equal(await checkRateLimit(undefined, "test_key"), true);
});

test("checkRateLimit passes through success true and false and forwards key", async () => {
    const seenKeys = [];
    const allowLimiter = {
        async limit(key) {
            seenKeys.push(key);
            return { success: true };
        },
    };
    const denyLimiter = {
        async limit(key) {
            seenKeys.push(key);
            return { success: false };
        },
    };

    assert.equal(await checkRateLimit(allowLimiter, "allow_key"), true);
    assert.equal(await checkRateLimit(denyLimiter, "deny_key"), false);
    assert.deepEqual(seenKeys, ["allow_key", "deny_key"]);
});

test("checkRateLimit fails open and logs when limiter rejects or throws", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => {
        errors.push(args);
    });

    const rejectingLimiter = {
        async limit() {
            throw new Error("Upstash connection refused");
        },
    };
    const throwingLimiter = {
        limit() {
            throw new Error("Synchronous limiter failure");
        },
    };

    assert.equal(await checkRateLimit(rejectingLimiter, "reject_key"), true);
    assert.equal(await checkRateLimit(throwingLimiter, "throw_key"), true);
    assert.equal(errors.length, 2);
});

test("checkRateLimit fails open and logs when limiter hangs past timeout", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => {
        errors.push(args);
    });

    let lateReject;
    const hangingLimiter = {
        limit() {
            return new Promise((_resolve, reject) => {
                lateReject = reject;
            });
        },
    };

    const start = Date.now();
    const allowed = await checkRateLimit(hangingLimiter, "hang_key", 40);
    const elapsed = Date.now() - start;

    assert.equal(allowed, true);
    assert.ok(elapsed >= 30 && elapsed < 500, `Expected timeout near 40ms, got ${elapsed}ms`);
    assert.equal(errors.length, 1);

    // Ensure a late rejection after timeout does not trigger an unhandled rejection
    lateReject(new Error("late failure after timeout"));
    await new Promise((resolve) => setTimeout(resolve, 10));
});
