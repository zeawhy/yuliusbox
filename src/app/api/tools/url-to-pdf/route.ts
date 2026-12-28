import { NextRequest, NextResponse } from "next/server";
import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { validateSafeUrl, getClientIp } from "@/lib/server-security";
import {
    classifyGotenbergError,
    CONVERTER_UNAVAILABLE_CODE,
    isConverterUnavailableStatus,
} from "@/lib/gotenberg-errors";
import { checkRateLimit } from "@/lib/rate-limit";

let ratelimit: Ratelimit | null = null;
if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    const redis = new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL,
        token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
    ratelimit = new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, "1 m"), // 5 req/min
        analytics: true,
        prefix: "@yuliusbox/url-to-pdf",
    });
}

export async function POST(req: NextRequest) {
    try {
        // 1. Safe Rate Limiting Check (fail-open on error/timeout)
        const ip = getClientIp(req);
        const allowed = await checkRateLimit(ratelimit, `url_pdf_${ip}`);
        if (!allowed) {
            return NextResponse.json(
                { error: "You have reached the conversion limit. Please try again in a minute." },
                { status: 429 }
            );
        }

        const formData = await req.formData();
        const urlParam = formData.get("url");

        if (!urlParam || typeof urlParam !== "string") {
            return NextResponse.json({ error: "No URL provided or invalid format" }, { status: 400 });
        }

        // 2. SSRF Protection: Ensure URL does not point to internal/loopback or metadata IPs
        const validation = await validateSafeUrl(urlParam);
        if (!validation.safe || !validation.parsedUrl) {
            return NextResponse.json(
                { error: validation.error || "The provided URL is forbidden or invalid." },
                { status: 400 }
            );
        }

        const gotenbergUrl = process.env.GOTENBERG_URL;
        if (!gotenbergUrl) {
            console.error("GOTENBERG_URL is not configured.");
            return NextResponse.json(
                {
                    error: "The server conversion backend is not configured.",
                    code: CONVERTER_UNAVAILABLE_CODE,
                },
                { status: 502 }
            );
        }

        // Chromium expects the `url` key in form data
        const gotenbergFormData = new FormData();
        gotenbergFormData.append("url", validation.parsedUrl.toString());

        let response: Response;
        try {
            response = await fetch(`${gotenbergUrl}/forms/chromium/convert/url`, {
                method: "POST",
                body: gotenbergFormData,
                signal: AbortSignal.timeout(45000), // 45s native timeout
            });
        } catch (fetchError: unknown) {
            console.error("Gotenberg URL fetch error:", fetchError);
            const failure = classifyGotenbergError(fetchError, "Webpage rendering timed out.");
            return NextResponse.json(
                { error: failure.error, code: failure.code },
                { status: failure.status }
            );
        }

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`Gotenberg URL API Error (${response.status}):`, errorText);
            if (isConverterUnavailableStatus(response.status)) {
                return NextResponse.json(
                    {
                        error: "The server conversion backend returned an error.",
                        code: CONVERTER_UNAVAILABLE_CODE,
                    },
                    { status: 502 }
                );
            }
            return NextResponse.json(
                { error: "Failed to convert URL to PDF. Please ensure the target website is publicly accessible." },
                { status: response.status }
            );
        }

        const convertedBlob = await response.blob();

        // Extract a safe filename from the URL domain
        let baseName = "website";
        try {
            baseName = validation.parsedUrl.hostname.replace(/[^a-zA-Z0-9_-]/g, "_");
        } catch {
            // fallback to default
        }

        return new NextResponse(convertedBlob, {
            status: 200,
            headers: {
                "Content-Type": "application/pdf",
                "Content-Disposition": `attachment; filename="${encodeURIComponent(baseName)}.pdf"; filename*=UTF-8''${encodeURIComponent(baseName)}.pdf`,
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error: unknown) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
            return NextResponse.json(
                { error: "Webpage rendering timed out.", code: "converter_timeout" },
                { status: 504 }
            );
        }
        console.error("URL to PDF API Error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
