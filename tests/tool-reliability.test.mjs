import test from "node:test";
import assert from "node:assert/strict";
import {
    getDurationBucket,
    getElapsedBucket,
    formatAudioStartDetail,
    formatElapsedDetail,
} from "../src/lib/analytics.ts";
import { sanitizeFetchedHtml } from "../src/lib/url-html-sanitize.ts";
import {
    classifyGotenbergError,
    isConverterUnavailableStatus,
    shouldFallbackToBrowser,
    CONVERTER_UNAVAILABLE_CODE,
    CONVERTER_TIMEOUT_CODE,
} from "../src/lib/gotenberg-errors.ts";

test("analytics coarse duration buckets cover boundaries safely", () => {
    assert.equal(getDurationBucket(0), "<30s");
    assert.equal(getDurationBucket(29.9), "<30s");
    assert.equal(getDurationBucket(30), "30-60s");
    assert.equal(getDurationBucket(60), "1-5m");
    assert.equal(getDurationBucket(299), "1-5m");
    assert.equal(getDurationBucket(300), "5-10m");
    assert.equal(getDurationBucket(600), "10-30m");
    assert.equal(getDurationBucket(1800), "30-60m");
    assert.equal(getDurationBucket(3600), ">60m");
    assert.equal(getDurationBucket(-1), "unknown");
    assert.equal(getDurationBucket(Number.NaN), "unknown");
});

test("analytics coarse elapsed buckets cover boundaries safely", () => {
    assert.equal(getElapsedBucket(0), "<5s");
    assert.equal(getElapsedBucket(4.9), "<5s");
    assert.equal(getElapsedBucket(5), "5-15s");
    assert.equal(getElapsedBucket(15), "15-30s");
    assert.equal(getElapsedBucket(30), "30-60s");
    assert.equal(getElapsedBucket(60), "1-3m");
    assert.equal(getElapsedBucket(180), "3-5m");
    assert.equal(getElapsedBucket(300), ">5m");
    assert.equal(getElapsedBucket(-5), "unknown");
});

test("analytics detail formatters produce privacy-safe coarse strings", () => {
    assert.equal(formatAudioStartDetail("base", 125), "tier:base,dur:1-5m");
    assert.equal(formatAudioStartDetail("tiny", 750), "tier:tiny,dur:10-30m");
    assert.equal(formatElapsedDetail(42), "elapsed:30-60s");
    assert.equal(formatElapsedDetail(12, "tier:small"), "tier:small,elapsed:5-15s");
});

test("sanitizeFetchedHtml strips scripts, handlers, meta refresh, and injects base href", () => {
    const raw = `<!doctype html>
<html>
<head>
  <title>Example</title>
  <base href="https://evil.invalid/">
  <meta http-equiv="refresh" content="0;url=https://evil.invalid/">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'">
  <script>alert("xss")</script>
  <script src="/app.js"></script>
</head>
<body onload="evil()">
  <h1>Example Domain</h1>
  <a href="javascript:alert(1)" onclick="steal()">Link</a>
  <img src="/logo.png" onerror="bad()">
</body>
</html>`;

    const clean = sanitizeFetchedHtml(raw, "https://example.com/docs/page.html");

    assert.ok(clean.includes('<base href="https://example.com/docs/page.html" target="_blank">'));
    assert.ok(!clean.includes("evil.invalid"));
    assert.ok(!/<script/i.test(clean));
    assert.ok(!/onload=/i.test(clean));
    assert.ok(!/onclick=/i.test(clean));
    assert.ok(!/onerror=/i.test(clean));
    assert.ok(!/javascript:/i.test(clean));
    assert.ok(!/http-equiv="refresh"/i.test(clean));
    assert.ok(!/Content-Security-Policy/i.test(clean));
    assert.ok(clean.includes("<h1>Example Domain</h1>"));
});

test("sanitizeFetchedHtml handles HTML fragments without <head> or <html>", () => {
    const fragment = `<p>Hello</p><script>bad()</script>`;
    const clean = sanitizeFetchedHtml(fragment, 'https://example.com/?a=1&b="2"');

    assert.ok(clean.includes('<base href="https://example.com/?a=1&amp;b=&quot;2&quot;" target="_blank">'));
    assert.ok(clean.includes("<p>Hello</p>"));
    assert.ok(!/<script/i.test(clean));
});

test("classifyGotenbergError maps network failures to 502 converter_unavailable and timeouts to 504", () => {
    const networkFailure = classifyGotenbergError(new TypeError("fetch failed"));
    assert.equal(networkFailure.status, 502);
    assert.equal(networkFailure.code, CONVERTER_UNAVAILABLE_CODE);

    const timeoutErr = new Error("The operation was aborted");
    timeoutErr.name = "TimeoutError";
    const timeoutFailure = classifyGotenbergError(timeoutErr, "Timed out");
    assert.equal(timeoutFailure.status, 504);
    assert.equal(timeoutFailure.code, CONVERTER_TIMEOUT_CODE);
    assert.equal(timeoutFailure.error, "Timed out");
});

test("isConverterUnavailableStatus treats 404, 405, and 5xx as unavailable and passes through other 4xx", () => {
    assert.equal(isConverterUnavailableStatus(404), true);
    assert.equal(isConverterUnavailableStatus(405), true);
    assert.equal(isConverterUnavailableStatus(500), true);
    assert.equal(isConverterUnavailableStatus(502), true);
    assert.equal(isConverterUnavailableStatus(503), true);
    assert.equal(isConverterUnavailableStatus(504), true);

    assert.equal(isConverterUnavailableStatus(200), false);
    assert.equal(isConverterUnavailableStatus(400), false);
    assert.equal(isConverterUnavailableStatus(401), false);
    assert.equal(isConverterUnavailableStatus(403), false);
    assert.equal(isConverterUnavailableStatus(413), false);
    assert.equal(isConverterUnavailableStatus(415), false);
    assert.equal(isConverterUnavailableStatus(422), false);
    assert.equal(isConverterUnavailableStatus(429), false);
});

test("shouldFallbackToBrowser triggers on 5xx / converter_unavailable and not on 4xx / 429", () => {
    assert.equal(shouldFallbackToBrowser(502, { code: CONVERTER_UNAVAILABLE_CODE }), true);
    assert.equal(shouldFallbackToBrowser(504, { code: CONVERTER_TIMEOUT_CODE }), true);
    assert.equal(shouldFallbackToBrowser(500, {}), true);
    assert.equal(shouldFallbackToBrowser(0, null), true);

    assert.equal(shouldFallbackToBrowser(400, { error: "Invalid URL" }), false);
    assert.equal(shouldFallbackToBrowser(413, { error: "File too large" }), false);
    assert.equal(shouldFallbackToBrowser(429, { error: "Rate limited" }), false);
});
