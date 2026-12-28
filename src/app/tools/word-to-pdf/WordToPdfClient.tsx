"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { Upload, FileText, CheckCircle, Loader2, ShieldCheck, AlertCircle, Info } from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";
import { useLanguage } from "@/context/LanguageContext";
import { trackToolEvent } from "@/lib/analytics";
import { shouldFallbackToBrowser } from "@/lib/gotenberg-errors";
import { htmlToPdfBlob, wrapDocumentHtml } from "@/lib/html-to-pdf";

function triggerPdfDownload(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

export default function WordToPdfClient() {
    const { language } = useLanguage();

    const [file, setFile] = useState<File | null>(null);
    const [isDragging, setIsDragging] = useState(false);
    const [status, setStatus] = useState<"idle" | "converting" | "success" | "error">("idle");
    const [statusNote, setStatusNote] = useState<string | null>(null);
    const [errorMessage, setErrorMessage] = useState("");
    const [usedFallback, setUsedFallback] = useState(false);

    const hasTrackedView = useRef(false);
    useEffect(() => {
        if (!hasTrackedView.current) {
            hasTrackedView.current = true;
            trackToolEvent("tool_view", { tool: "word-to-pdf" });
        }
    }, []);

    const t = {
        back: { en: "Back to Tools", cn: "Back to Tools" },
        title: { en: "Word to PDF Converter", cn: "Word to PDF Converter" },
        desc: {
            en: "Fast, reliable conversion of Word documents (.doc, .docx) to PDF format.",
            cn: "Fast, reliable conversion of Word documents (.doc, .docx) to PDF format.",
        },
        drop: { en: "Drop document here", cn: "Drop document here" },
        drag: { en: "Drag & drop or click to upload", cn: "Drag & drop or click to upload" },
        limit: {
            en: "Supported formats: .docx (server + in-browser fallback), .doc (server only) — Max 30MB",
            cn: "Supported formats: .docx (server + in-browser fallback), .doc (server only) — Max 30MB",
        },
        secure: {
            en: "Server conversion with automatic in-browser fallback for .docx. Files are never stored.",
            cn: "Server conversion with automatic in-browser fallback for .docx. Files are never stored.",
        },
        converting: { en: "Converting to PDF...", cn: "Converting to PDF..." },
        convertingBrowser: {
            en: "Converting .docx locally in your browser...",
            cn: "Converting .docx locally in your browser...",
        },
        success: {
            en: "Conversion Successful! Download starting...",
            cn: "Conversion Successful! Download starting...",
        },
        fallbackNotice: {
            en: "Converted locally in your browser using the .docx fallback (your file was rendered directly on this device).",
            cn: "Converted locally in your browser using the .docx fallback (your file was rendered directly on this device).",
        },
        btnConvert: { en: "Convert to PDF", cn: "Convert to PDF" },
        btnNew: { en: "Convert Another File", cn: "Convert Another File" },
    };

    const handleFile = (selectedFile: File) => {
        if (!selectedFile.name.match(/\.(doc|docx)$/i)) {
            setStatus("error");
            setErrorMessage("Only .doc and .docx files are supported.");
            return;
        }
        if (selectedFile.size > 30 * 1024 * 1024) {
            setStatus("error");
            setErrorMessage("File size exceeds 30MB limit.");
            return;
        }

        trackToolEvent("file_selected", { tool: "word-to-pdf", detail: "count:1" });
        setFile(selectedFile);
        setStatus("idle");
        setErrorMessage("");
        setUsedFallback(false);
    };

    const handleDrop = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files?.length > 0) {
            handleFile(e.dataTransfer.files[0]);
        }
    }, []);

    const convertDocxInBrowser = async (docxFile: File): Promise<Blob> => {
        setStatusNote(language === "en" ? t.convertingBrowser.en : t.convertingBrowser.cn);
        const mammoth = await import("mammoth");
        const arrayBuffer = await docxFile.arrayBuffer();
        const result = await mammoth.convertToHtml({ arrayBuffer });
        const styledHtml = wrapDocumentHtml(result.value || "<p></p>", 48);
        return htmlToPdfBlob(styledHtml);
    };

    const convertFile = async () => {
        if (!file) return;

        setStatus("converting");
        setStatusNote(null);
        setErrorMessage("");
        setUsedFallback(false);
        trackToolEvent("process_started", { tool: "word-to-pdf" });

        const formData = new FormData();
        formData.append("file", file);

        try {
            let blob: Blob;
            let mode: "server" | "browser" = "server";

            let serverResponse: Response | null = null;
            let serverNetworkError = false;
            try {
                serverResponse = await fetch("/api/tools/word-to-pdf", {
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

                // Legacy .doc cannot be parsed by mammoth in the browser
                if (!/\.docx$/i.test(file.name)) {
                    trackToolEvent("process_error", {
                        tool: "word-to-pdf",
                        errorCode: "legacy_doc_needs_server",
                    });
                    setStatus("error");
                    setStatusNote(null);
                    setErrorMessage(
                        "The server converter is temporarily unavailable. Legacy .doc files require the server converter — please save your document as .docx in Word or LibreOffice and try again to convert it in your browser."
                    );
                    return;
                }

                mode = "browser";
                blob = await convertDocxInBrowser(file);
            }

            trackToolEvent("process_success", { tool: "word-to-pdf", detail: `mode:${mode}` });
            trackToolEvent("download_clicked", { tool: "word-to-pdf", detail: "format:pdf" });

            triggerPdfDownload(blob, `${file.name.replace(/\.[^/.]+$/, "")}.pdf`);
            setUsedFallback(mode === "browser");
            setStatus("success");
            setStatusNote(null);
        } catch (error: unknown) {
            console.error("Conversion failed:", error);
            trackToolEvent("process_error", { tool: "word-to-pdf", errorCode: "convert_failed" });
            setStatus("error");
            setStatusNote(null);
            setErrorMessage(
                error instanceof Error ? error.message : "Conversion failed. Please try again."
            );
        }
    };

    return (
        <div className="w-full">
            <div className="w-full flex flex-col gap-8">
                {/* Upload or Status Area */}
                {!file || status === "success" ? (
                    <div className="flex flex-col items-center gap-6 animate-in zoom-in-95 duration-300">
                        {/* Mobile Secure Badge (visible only on small screens) */}
                        <div className="sm:hidden flex items-center text-green-500/80 text-xs gap-1 text-center">
                            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                            {language === "en" ? t.secure.en : t.secure.cn}
                        </div>

                        {status === "success" && (
                            <div className="w-full p-6 text-center bg-green-500/10 border border-green-500/20 rounded-2xl flex flex-col items-center gap-3">
                                <div className="w-12 h-12 bg-green-500/20 rounded-full flex items-center justify-center text-green-400">
                                    <CheckCircle className="w-6 h-6" />
                                </div>
                                <p className="text-green-400 font-medium">
                                    {language === "en" ? t.success.en : t.success.cn}
                                </p>
                                {usedFallback && (
                                    <div className="mt-1 p-3 rounded-xl bg-zinc-900/70 border border-zinc-800 text-zinc-300 text-xs flex items-start gap-2 text-left max-w-md">
                                        <Info className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
                                        <span>
                                            {language === "en" ? t.fallbackNotice.en : t.fallbackNotice.cn}
                                        </span>
                                    </div>
                                )}
                            </div>
                        )}

                        <div
                            onDrop={handleDrop}
                            onDragOver={(e) => {
                                e.preventDefault();
                                setIsDragging(true);
                            }}
                            onDragLeave={(e) => {
                                e.preventDefault();
                                setIsDragging(false);
                            }}
                            className={cn(
                                "relative w-full h-72 border-2 border-dashed rounded-3xl flex flex-col items-center justify-center transition-all duration-300 cursor-pointer overflow-hidden group",
                                isDragging
                                    ? "border-indigo-500 bg-indigo-500/10 scale-[1.02]"
                                    : "border-zinc-800 bg-zinc-900/50 hover:border-indigo-500/50 hover:bg-zinc-900"
                            )}
                        >
                            <input
                                type="file"
                                accept=".doc,.docx,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                                onChange={(e) => {
                                    if (e.target.files?.length) handleFile(e.target.files[0]);
                                }}
                            />
                            <div className="flex flex-col items-center gap-4 text-zinc-400 pointer-events-none data-active:text-indigo-400 transition-colors px-4 text-center">
                                <div
                                    className={cn(
                                        "p-4 rounded-full bg-zinc-800 transition-colors group-hover:bg-indigo-500/20 group-hover:text-indigo-400",
                                        isDragging && "bg-indigo-500/20 text-indigo-400"
                                    )}
                                >
                                    <Upload className="w-8 h-8" />
                                </div>
                                <p className="text-lg font-medium">
                                    {isDragging
                                        ? language === "en"
                                            ? t.drop.en
                                            : t.drop.cn
                                        : language === "en"
                                            ? t.drag.en
                                            : t.drag.cn}
                                </p>
                                <p className="text-sm text-zinc-500">
                                    {language === "en" ? t.limit.en : t.limit.cn}
                                </p>
                            </div>
                        </div>

                        {status === "success" && (
                            <button
                                onClick={() => {
                                    setFile(null);
                                    setStatus("idle");
                                    setUsedFallback(false);
                                }}
                                className="px-6 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-white rounded-xl transition-colors font-medium"
                            >
                                {language === "en" ? t.btnNew.en : t.btnNew.cn}
                            </button>
                        )}
                    </div>
                ) : (
                    // Processing State (File Selected / Converting)
                    <div className="w-full max-w-xl mx-auto bg-zinc-900/50 border border-zinc-800 rounded-2xl p-6 sm:p-8 animate-in slide-in-from-bottom-8">
                        <div className="flex items-start gap-4 mb-8">
                            <div className="p-3 bg-blue-500/10 text-blue-400 rounded-xl">
                                <FileText className="w-8 h-8" />
                            </div>
                            <div className="min-w-0 flex-1">
                                <h3 className="text-zinc-200 font-medium truncate text-lg">{file.name}</h3>
                                <p className="text-zinc-500 text-sm mt-1">{formatBytes(file.size)}</p>
                            </div>
                        </div>

                        {status === "error" && (
                            <div className="mb-6 p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 flex items-start gap-3">
                                <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
                                <div className="text-sm">{errorMessage}</div>
                            </div>
                        )}

                        <div className="flex items-center gap-4">
                            {status === "idle" || status === "error" ? (
                                <>
                                    <button
                                        onClick={convertFile}
                                        className="flex-1 py-3 bg-white text-zinc-950 hover:bg-zinc-200 font-semibold rounded-xl transition-colors text-center"
                                    >
                                        {language === "en" ? t.btnConvert.en : t.btnConvert.cn}
                                    </button>
                                    <button
                                        onClick={() => {
                                            setFile(null);
                                            setStatus("idle");
                                            setErrorMessage("");
                                        }}
                                        className="p-3 bg-zinc-800 text-zinc-400 hover:bg-zinc-700 hover:text-white rounded-xl transition-colors"
                                    >
                                        <Upload className="w-6 h-6" />
                                    </button>
                                </>
                            ) : (
                                <div className="flex-1 py-3 bg-indigo-500/20 text-indigo-400 font-semibold rounded-xl flex items-center justify-center gap-3">
                                    <Loader2 className="w-5 h-5 animate-spin" />
                                    {statusNote || (language === "en" ? t.converting.en : t.converting.cn)}
                                </div>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
