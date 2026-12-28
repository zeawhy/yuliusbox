import type { Ratelimit } from "@upstash/ratelimit";

export const DEFAULT_RATE_LIMIT_TIMEOUT_MS = 1500;

export type RateLimiterLike = Pick<Ratelimit, "limit">;

/**
 * Checks a rate-limit key against an Upstash Ratelimit instance.
 * Always fails open (returns `true`) when:
 * - `ratelimit` is null/undefined (rate limiting not configured),
 * - `ratelimit.limit()` throws or rejects, or
 * - `ratelimit.limit()` does not settle within `timeoutMs`.
 */
export async function checkRateLimit(
    ratelimit: RateLimiterLike | null | undefined,
    key: string,
    timeoutMs: number = DEFAULT_RATE_LIMIT_TIMEOUT_MS
): Promise<boolean> {
    if (!ratelimit) {
        return true;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutSentinel = Symbol("rate_limit_timeout");

    try {
        const limitPromise = Promise.resolve().then(() => ratelimit.limit(key));
        // Prevent an unhandled rejection if limitPromise rejects after a timeout wins the race.
        limitPromise.catch(() => {});

        const timeoutPromise = new Promise<typeof timeoutSentinel>((resolve) => {
            timer = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
            if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
                timer.unref();
            }
        });

        const result = await Promise.race([limitPromise, timeoutPromise]);

        if (result === timeoutSentinel) {
            console.error(
                `Rate limit check timed out after ${timeoutMs}ms for key "${key}"; failing open.`
            );
            return true;
        }

        return Boolean(result.success);
    } catch (error) {
        console.error(`Rate limit check failed for key "${key}"; failing open:`, error);
        return true;
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}
