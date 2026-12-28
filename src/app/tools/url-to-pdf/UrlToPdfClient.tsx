"use client";

import { useState, useRef, useEffect } from "react";
import { CheckCircle, Loader2, AlertCircle, Globe, Link2, Info } from "lucide-react";
import { useLanguage } from "@/context/LanguageContext";
import { trackToolEvent } from "@/lib/analytics";
import { shouldFallbackToBrowser } from "@/lib/gotenberg-errors";
import { htmlToPdfBlob } from "@/lib/html-to-pdf";

function triggerPdfDownload(blob: Blob, filename: string) {
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(objectUrl);
}

export default function UrlToPdfClient() {
    const { language } = useLanguage();

    const [url, setUrl] = useState("");
    const [status, setStatus] = useState<"idle" | "converting" | "success" | "error">("idle");
    const [statusNote, setStatusNote] = useState<string | null>(null);
    const [errorMessage, setErrorMessage] = useState("");
    const [usedFallback, setUsedFallback] = useState(false);

    const hasTrackedView = useRef(false);
    useEffect(() => {
        if (!hasTrackedView.current) {
            hasTrackedView.current = true;
            trackToolEvent("tool_view", { tool: "url-to-pdf" });
        }
    }, []);

    const t = {
        back: { en: "Back to Tools", cn: "Back to Tools" },
        title: { en: "Website to PDF Converter", cn: "Website to PDF Converter" },
        desc: {
            en: "Convert any public URL or website into a PDF document.",
            cn: "Convert any public URL or website into a PDF document.",
        },
        secure: {
            en: "Server Chromium primary with static HTML browser fallback",
            cn: "Server Chromium primary with static HTML browser fallback",
        },
        inputPlaceholder: { en: "https://example.com", cn: "https://example.com" },
        converting: { en: "Converting to PDF...", cn: "Converting to PDF..." },
        convertingFallback: {
            en: "Rendering static HTML in your browser...",
            cn: "Rendering static HTML in your browser...",
        },
        success: {
            en: "Conversion Successful! Download starting...",
            cn: "Conversion Successful! Download starting...",
        },
        fallbackNotice: {
            en: "Converted using the static HTML browser fallback (JavaScript disabled). JavaScript-heavy or interactive pages may look incomplete.",
            cn: "Converted using the static HTML browser fallback (JavaScript disabled). JavaScript-heavy or interactive pages may look incomplete.",
        },
        btnConvert: { en: "Convert to PDF", cn: "Convert to PDF" },
        btnNew: { en: "Convert Another URL", cn: "Convert Another URL" },
    };

    const convertViaFallback = async (validUrl: string): Promise<Blob> => {
        setStatusNote(language === "en" ? t.convertingFallback.en : t.convertingFallback.cn);

        const fallbackForm = new FormData();
        fallbackForm.append("url", validUrl);

        const fbResponse = await fetch("/api/tools/url-to-pdf/fallback", {
            method: "POST",
            body: fallbackForm,
        });

        if (!fbResponse.ok) {
            const errData = await fbResponse.json().catch(() => ({}));
            if (fbResponse.status === 429) {
                throw new Error("You have reached the conversion limit (5 per minute). Please wait a moment.");
            }
            throw new Error(errData.error || `Fallback fetch failed (HTTP ${fbResponse.status}).`);
        }

        const data = (await fbResponse.json()) as { html?: string };
        if (!data?.html) {
            throw new Error("Could not extract webpage HTML for static rendering.");
        }

        return htmlToPdfBlob(data.html);
    };

    const convertUrl = async (e: React.FormEvent) => {
        e.preventDefault();

        let validUrl = url.trim();
        if (!validUrl) return;

        // Auto prepend https if missing
        if (!/^https?:\/\//i.test(validUrl)) {
            validUrl = `https://${validUrl}`;
            setUrl(validUrl);
        }

        setStatus("converting");
        setStatusNote(null);
        setErrorMessage("");
        setUsedFallback(false);
        trackToolEvent("process_started", { tool: "url-to-pdf" });

        // Extract a safe filename from the URL domain
        let baseName = "website";
        try {
            const parsedUrl = new URL(validUrl);
            baseName = parsedUrl.hostname.replace(/[^a-zA-Z0-9_-]/g, "_");
        } catch {
            // fallback to default
        }

        const formData = new FormData();
        formData.append("url", validUrl);

        try {
            let blob: Blob;
            let mode: "server" | "browser" = "server";

            let serverResponse: Response | null = null;
            let serverNetworkError = false;
            try {
                serverResponse = await fetch("/api/tools/url-to-pdf", {
                    method: "POST",
                    body: formData,
                });
            } catch {
                serverNetworkError = true;
            }

            if (serverResponse && serverResponse.ok) {
                blob = await serverResponse.blob();
            } else {
                const errData = serverResponse ? await serverResponse.json().catch(() => ({})) : null;

                if (serverResponse && serverResponse.status === 429) {
                    throw new Error("You have reached the conversion limit (5 per minute). Please wait a moment.");
                }

                const canFallback =
                    serverNetworkError ||
                    (serverResponse !== null && shouldFallbackToBrowser(serverResponse.status, errData));

                if (!canFallback) {
                    throw new Error(
                        errData?.error || `HTTP error! status: ${serverResponse?.status ?? "unknown"}`
                    );
                }

                mode = "browser";
                blob = await convertViaFallback(validUrl);
            }

            triggerPdfDownload(blob, `${baseName}.pdf`);
            setUsedFallback(mode === "browser");
            setStatus("success");
            setStatusNote(null);
            trackToolEvent("process_success", { tool: "url-to-pdf", detail: `mode:${mode}` });
            trackToolEvent("download_clicked", { tool: "url-to-pdf", detail: "format:pdf" });
        } catch (error: unknown) {
            console.error("Conversion failed:", error);
            const message =
                error instanceof Error ? error.message : "Conversion failed. Please verify the URL.";
            setStatus("error");
            setStatusNote(null);
            setErrorMessage(message);
            trackToolEvent("process_error", { tool: "url-to-pdf", errorCode: "conversion_failed" });
        }
    };

    return (
        <div className="w-full">
            <div className="w-full flex flex-col gap-8">
                {/* Mobile Badge */}
                <div className="sm:hidden flex items-center justify-center mb-4 text-green-500/80 text-xs gap-1">
                    <Globe className="w-3.5 h-3.5" />
                    {language === "en" ? t.secure.en : t.secure.cn}
                </div>

                {/* Input Area */}
                <div className="w-full max-w-2xl mx-auto animate-in zoom-in-95 duration-300">
                    {status === "success" ? (
                        <div className="flex flex-col items-center gap-6">
                            <div className="w-full p-6 text-center bg-green-500/10 border border-green-500/20 rounded-2xl flex flex-col items-center gap-3">
                                <div className="w-12 h-12 bg-green-500/20 rounded-full flex items-center justify-center text-green-400">
                                    <CheckCircle className="w-6 h-6" />
                                </div>
                                <p className="text-green-400 font-medium truncate max-w-sm">
                                    {language === "en" ? t.success.en : t.success.cn}
                                </p>
                                {usedFallback && (
                                    <div className="mt-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs flex items-start gap-2 text-left max-w-md">
                                        <Info className="w-4 h-4 shrink-0 mt-0.5" />
                                        <span>
                                            {language === "en" ? t.fallbackNotice.en : t.fallbackNotice.cn}
                                        </span>
                                    </div>
                                )}
                            </div>
                            <button
                                onClick={() => {
                                    setUrl("");
                                    setStatus("idle");
                                    setUsedFallback(false);
                                }}
                                className="px-6 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-white rounded-xl transition-colors font-medium"
                            >
                                {language === "en" ? t.btnNew.en : t.btnNew.cn}
                            </button>
                        </div>
                    ) : (
                        <div className="bg-zinc-900/50 border border-zinc-800 rounded-2xl p-6 sm:p-8">
                            <form onSubmit={convertUrl} className="flex flex-col gap-6">
                                <div className="space-y-4">
                                    <div className="relative">
                                        <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
                                            <Link2 className="h-5 w-5 text-zinc-500" />
                                        </div>
                                        <input
                                            type="text"
                                            value={url}
                                            onChange={(e) => setUrl(e.target.value)}
                                            placeholder={language === "en" ? t.inputPlaceholder.en : t.inputPlaceholder.cn}
                                            className="block w-full pl-11 pr-4 py-4 bg-zinc-950 border border-zinc-800 rounded-xl focus:ring-2 focus:ring-indigo-500/50 focus:border-indigo-500 text-zinc-100 placeholder-zinc-600 outline-none transition-all"
                                            disabled={status === "converting"}
                                            required
                                        />
                                    </div>
                                </div>

                                {status === "error" && (
                                    <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 flex items-start gap-3">
                                        <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
                                        <div className="text-sm">{errorMessage}</div>
                                    </div>
                                )}

                                <div>
                                    {status === "converting" ? (
                                        <div className="w-full py-4 bg-indigo-500/20 text-indigo-400 font-semibold rounded-xl flex items-center justify-center gap-3">
                                            <Loader2 className="w-5 h-5 animate-spin" />
                                            {statusNote || (language === "en" ? t.converting.en : t.converting.cn)}
                                        </div>
                                    ) : (
                                        <button
                                            type="submit"
                                            disabled={!url.trim()}
                                            className="w-full py-4 bg-white text-zinc-950 hover:bg-zinc-200 disabled:opacity-50 disabled:hover:bg-white font-semibold rounded-xl transition-colors flex items-center justify-center"
                                        >
                                            {language === "en" ? t.btnConvert.en : t.btnConvert.cn}
                                        </button>
                                    )}
                                </div>
                            </form>
                        </div>
                    )}
                </div>
            </div>

            {/* How it works Section */}
            <section className="w-full max-w-3xl mt-20 py-10 border-t border-zinc-800">
                <div className="prose prose-invert">
                    <h2 className="text-2xl font-bold mb-4">How it works</h2>
                    <p className="text-zinc-400 mb-6">
                        When available, this tool uses a containerized Chromium renderer (Gotenberg) to load the page with full CSS and JavaScript before printing to PDF. If the Chromium server is unavailable, it automatically falls back to fetching the sanitized static HTML and rendering the PDF in your browser (with JavaScript disabled, so JS-heavy pages may look incomplete).
                    </p>
                </div>
            </section>
        </div>
    );
}
