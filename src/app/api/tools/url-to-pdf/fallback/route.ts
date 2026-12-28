import { NextRequest, NextResponse } from "next/server";
import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { validateSafeUrl, getClientIp } from "@/lib/server-security";
import { sanitizeFetchedHtml } from "@/lib/url-html-sanitize";
import { checkRateLimit } from "@/lib/rate-limit";

let ratelimit: Ratelimit | null = null;
if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    const redis = new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL,
        token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
    ratelimit = new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, "1 m"),
        analytics: true,
        prefix: "@yuliusbox/url-to-pdf-fallback",
    });
}

const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 5 * 1024 * 1024; // 5MB
const FETCH_TIMEOUT_MS = 15000;
const ALLOWED_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "text/plain"];

function isAllowedContentType(headerValue: string | null): boolean {
    if (!headerValue) return false;
    const mime = headerValue.split(";")[0]?.trim().toLowerCase() || "";
    return ALLOWED_CONTENT_TYPES.includes(mime);
}

async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            throw new Error("PAGE_TOO_LARGE");
        }
    }

    if (!response.body) {
        const text = await response.text();
        if (Buffer.byteLength(text, "utf8") > maxBytes) {
            throw new Error("PAGE_TOO_LARGE");
        }
        return text;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
                totalBytes += value.byteLength;
                if (totalBytes > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw new Error("PAGE_TOO_LARGE");
                }
                chunks.push(value);
            }
        }
    } finally {
        reader.releaseLock();
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

export async function POST(req: NextRequest) {
    try {
        return await handlePost(req);
    } catch (error: unknown) {
        // Last-resort guard: never let an uncaught exception produce an HTML error page
        // (the client parses JSON unconditionally).
        console.error("URL to PDF fallback API error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

async function handlePost(req: NextRequest) {
    const ip = getClientIp(req);
    const allowed = await checkRateLimit(ratelimit, `url_pdf_fb_${ip}`);
    if (!allowed) {
        return NextResponse.json(
            { error: "You have reached the conversion limit. Please try again in a minute." },
            { status: 429 }
        );
    }

    let urlParam: string | null = null;
    const contentType = req.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
        const body = await req.json().catch(() => null);
        if (body && typeof body.url === "string") {
            urlParam = body.url;
        }
    } else {
        const formData = await req.formData().catch(() => null);
        const field = formData?.get("url");
        if (typeof field === "string") {
            urlParam = field;
        }
    }

    if (!urlParam || !urlParam.trim()) {
        return NextResponse.json({ error: "No URL provided or invalid format." }, { status: 400 });
    }

    // Initial SSRF validation
    const initialValidation = await validateSafeUrl(urlParam.trim());
    if (!initialValidation.safe || !initialValidation.parsedUrl) {
        return NextResponse.json(
            { error: initialValidation.error || "The provided URL is forbidden or invalid." },
            { status: 400 }
        );
    }

    let currentUrl = initialValidation.parsedUrl.toString();
    let response: Response | null = null;

    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            response = await fetch(currentUrl, {
                method: "GET",
                redirect: "manual",
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                headers: {
                    "User-Agent": "YuliusBox-URL-to-PDF/1.0 (+https://www.yuliusbox.com/tools/url-to-pdf)",
                    Accept: "text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.1",
                },
            });

            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get("location");
                if (!location) {
                    return NextResponse.json(
                        { error: "Target URL returned an invalid redirect." },
                        { status: 502 }
                    );
                }
                if (hop === MAX_REDIRECTS) {
                    return NextResponse.json(
                        { error: "Target URL redirected too many times." },
                        { status: 400 }
                    );
                }
                let nextUrl: string;
                try {
                    nextUrl = new URL(location, currentUrl).toString();
                } catch {
                    return NextResponse.json(
                        { error: "Target URL redirected to an invalid address." },
                        { status: 400 }
                    );
                }
                const redirectValidation = await validateSafeUrl(nextUrl);
                if (!redirectValidation.safe || !redirectValidation.parsedUrl) {
                    return NextResponse.json(
                        { error: redirectValidation.error || "Redirect target is forbidden." },
                        { status: 400 }
                    );
                }
                currentUrl = redirectValidation.parsedUrl.toString();
                continue;
            }

            break;
        }
    } catch (error: unknown) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
            return NextResponse.json(
                { error: "Fetching the target webpage timed out." },
                { status: 504 }
            );
        }
        console.error("URL to PDF fallback fetch error:", error);
        return NextResponse.json(
            { error: "Could not fetch the target webpage. Please check that the URL is publicly reachable." },
            { status: 502 }
        );
    }

    if (!response) {
        return NextResponse.json({ error: "Failed to fetch the target webpage." }, { status: 502 });
    }

    if (!response.ok) {
        return NextResponse.json(
            {
                error: `Target webpage returned HTTP ${response.status}. Please verify the URL is publicly accessible.`,
            },
            { status: response.status >= 500 ? 502 : 400 }
        );
    }

    const respContentType = response.headers.get("content-type");
    if (!isAllowedContentType(respContentType)) {
        return NextResponse.json(
            { error: "Target URL did not return an HTML or text document." },
            { status: 400 }
        );
    }

    let rawHtml: string;
    try {
        rawHtml = await readTextWithLimit(response, MAX_HTML_BYTES);
    } catch (err) {
        if (err instanceof Error && err.message === "PAGE_TOO_LARGE") {
            return NextResponse.json(
                { error: "Target webpage exceeds the 5MB static fallback size limit." },
                { status: 413 }
            );
        }
        if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
            return NextResponse.json(
                { error: "Fetching the target webpage timed out." },
                { status: 504 }
            );
        }
        console.error("URL to PDF fallback read error:", err);
        return NextResponse.json(
            { error: "Could not fetch the target webpage. Please check that the URL is publicly reachable." },
            { status: 502 }
        );
    }

    const sanitizedHtml = sanitizeFetchedHtml(rawHtml, currentUrl);

    return NextResponse.json(
        {
            html: sanitizedHtml,
            finalUrl: currentUrl,
        },
        {
            status: 200,
            headers: {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        }
    );
}
