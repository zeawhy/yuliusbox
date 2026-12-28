import { NextRequest, NextResponse } from "next/server";
import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { getClientIp } from "@/lib/server-security";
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
        limiter: Ratelimit.slidingWindow(5, "1 m"),
        analytics: true,
        prefix: "@yuliusbox/ppt-to-pdf",
    });
}

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB for presentations

export async function POST(req: NextRequest) {
    try {
        const ip = getClientIp(req);
        const allowed = await checkRateLimit(ratelimit, `ppt_pdf_${ip}`);
        if (!allowed) {
            return NextResponse.json(
                { error: "You have reached the conversion limit. Please try again in a minute." },
                { status: 429 }
            );
        }

        const formData = await req.formData();
        const file = formData.get("file");

        if (!file || !(file instanceof Blob)) {
            return NextResponse.json({ error: "No file provided or invalid file format" }, { status: 400 });
        }

        if (file.size > MAX_FILE_SIZE) {
            return NextResponse.json({ error: "File exceeds the 50MB maximum size limit" }, { status: 413 });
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

        const gotenbergFormData = new FormData();
        const originalName = (file as unknown as File).name || "presentation.pptx";
        gotenbergFormData.append("files", file, originalName);

        let response: Response;
        try {
            response = await fetch(`${gotenbergUrl}/forms/libreoffice/convert`, {
                method: "POST",
                body: gotenbergFormData,
                signal: AbortSignal.timeout(60000), // 60s native timeout
            });
        } catch (fetchError: unknown) {
            console.error("Gotenberg PPT fetch error:", fetchError);
            const failure = classifyGotenbergError(fetchError, "Presentation conversion timed out.");
            return NextResponse.json(
                { error: failure.error, code: failure.code },
                { status: failure.status }
            );
        }

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`Gotenberg API Error (${response.status}):`, errorText);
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
                { error: "Presentation conversion failed. Please ensure the file is a valid PowerPoint document." },
                { status: response.status }
            );
        }

        const convertedBlob = await response.blob();
        const baseName = originalName.replace(/\.[^/.]+$/, "");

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
                { error: "Presentation conversion timed out.", code: "converter_timeout" },
                { status: 504 }
            );
        }
        console.error("PPT to PDF API Error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
