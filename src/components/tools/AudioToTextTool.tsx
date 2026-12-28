"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { Mic, FileAudio, Loader2, Copy, Download, Square, Languages, Cpu, AlertCircle, RotateCcw, AlertTriangle, Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import { LocalTrustNote } from "@/components/tools/LocalTrustNote";
import { setToolComputeStatus } from "@/lib/tool-compute-status";
import { trackToolEvent, formatAudioStartDetail, formatElapsedDetail } from "@/lib/analytics";

const WORKER_URL = "/whisper.worker.js?v=models_v2_reliability";
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const LONG_AUDIO_WARN_SEC = 10 * 60; // 10 minutes
const MAX_AUDIO_DURATION_SEC = 2 * 60 * 60; // 2 hours

type ToolStatus = "idle" | "loading_model" | "ready" | "processing" | "error";

interface TranscribeProgress {
    chunksDone: number;
    chunksTotal: number;
    heartbeat: number;
    partialText?: string;
}

const TIER_LABEL: Record<string, string> = {
    tiny: "Fast",
    base: "Balanced",
    small: "High accuracy",
};

function formatElapsedMmSs(totalSeconds: number): string {
    const mins = Math.floor(totalSeconds / 60);
    const secs = Math.floor(totalSeconds % 60);
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function AudioToTextTool() {
    // State
    const [status, setStatus] = useState<ToolStatus>("idle");
    const [progress, setProgress] = useState<{ status: string; progress: number } | null>(null);
    const [transcribeProgress, setTranscribeProgress] = useState<TranscribeProgress | null>(null);
    const [elapsedSec, setElapsedSec] = useState<number>(0);
    const [transcription, setTranscription] = useState("");
    const [audioFile, setAudioFile] = useState<File | null>(null);
    const [isRecording, setIsRecording] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [canRetryWorker, setCanRetryWorker] = useState(false);
    const [longAudioWarn, setLongAudioWarn] = useState<string | null>(null);

    useEffect(() => {
        setToolComputeStatus(
            "audio-to-text",
            status === "loading_model"
                ? "loading"
                : status === "ready" || status === "processing"
                    ? "ready"
                    : "idle"
        );
    }, [status]);

    // Default language: prefer the user's last choice, else infer from the browser language
    // (auto-detect misfires easily on short clips)
    const getInitialLang = () => {
        if (typeof window !== "undefined") {
            const saved = localStorage.getItem("yuliusbox-audio-lang");
            if (saved) return saved;
            const nav = (navigator.language || "").toLowerCase();
            if (nav.startsWith("zh")) return "zh";
            if (nav.startsWith("en")) return "en";
        }
        return "auto";
    };
    const [selectedLanguage, setSelectedLanguage] = useState<string>(getInitialLang);
    const [shortWarn, setShortWarn] = useState<string | null>(null);
    const [modelTier, setModelTier] = useState<string>(() => {
        if (typeof window !== "undefined") {
            return localStorage.getItem("yuliusbox-audio-model") || "base";
        }
        return "base";
    });
    const [modelNotice, setModelNotice] = useState<string | null>(null);

    // Refs
    const workerRef = useRef<Worker | null>(null);
    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const recordStartRef = useRef<number>(0);
    const audioChunksRef = useRef<Blob[]>([]);
    const hasTrackedView = useRef(false);
    const statusRef = useRef<ToolStatus>("idle");
    const modelTierRef = useRef<string>(modelTier);
    const processStartRef = useRef<number | null>(null);
    const stageStartRef = useRef<number>(Date.now());
    const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const initWorkerRef = useRef<(tierToLoad: string) => void>(() => {});

    useEffect(() => {
        statusRef.current = status;
        stageStartRef.current = Date.now();
    }, [status]);

    useEffect(() => {
        modelTierRef.current = modelTier;
    }, [modelTier]);

    const clearWatchdog = useCallback(() => {
        if (watchdogRef.current) {
            clearTimeout(watchdogRef.current);
            watchdogRef.current = null;
        }
    }, []);

    const getElapsedSeconds = useCallback(() => {
        if (!processStartRef.current) return 0;
        return Math.max(0, (Date.now() - processStartRef.current) / 1000);
    }, []);

    const resetWatchdog = useCallback(() => {
        clearWatchdog();
        watchdogRef.current = setTimeout(() => {
            if (statusRef.current !== "processing") return;
            const elapsed = getElapsedSeconds();
            processStartRef.current = null;
            trackToolEvent("process_error", {
                tool: "audio-to-text",
                errorCode: "transcription_timeout",
                detail: formatElapsedDetail(elapsed, `tier:${modelTierRef.current}`),
            });
            setErrorMessage(
                "Transcription timed out after 5 minutes of inactivity. The worker has been reset — try again or switch to the Fast model tier for long audio."
            );
            setCanRetryWorker(false);
            setTranscribeProgress(null);
            // Terminate and recreate worker so the tool is usable again
            initWorkerRef.current(modelTierRef.current);
        }, INACTIVITY_TIMEOUT_MS);
    }, [clearWatchdog, getElapsedSeconds]);

    const initWorker = useCallback(
        (tierToLoad: string) => {
            clearWatchdog();
            if (workerRef.current) {
                workerRef.current.terminate();
                workerRef.current = null;
            }

            const worker = new Worker(WORKER_URL, { type: "module" });
            workerRef.current = worker;

            const handleCrash = (reason: string) => {
                clearWatchdog();
                const wasProcessing = statusRef.current === "processing";
                const elapsed = wasProcessing ? getElapsedSeconds() : 0;
                processStartRef.current = null;
                trackToolEvent("process_error", {
                    tool: "audio-to-text",
                    errorCode: "worker_crashed",
                    detail: wasProcessing
                        ? formatElapsedDetail(elapsed, `tier:${modelTierRef.current}`)
                        : `stage:${statusRef.current},tier:${modelTierRef.current}`,
                });
                setTranscribeProgress(null);
                setProgress(null);
                setErrorMessage(reason);
                setCanRetryWorker(true);
                setStatus("error");
            };

            worker.onerror = (event) => {
                console.error("Worker crashed:", event);
                handleCrash(
                    "The speech recognition worker crashed (your browser may have run out of memory). Click Retry to reload the model, or try the Fast model tier."
                );
            };

            worker.onmessageerror = (event) => {
                console.error("Worker message error:", event);
                handleCrash(
                    "Lost communication with the speech recognition worker. Click Retry to reload the model."
                );
            };

            worker.onmessage = (event) => {
                const { type, data, error, stage, requested, used, chunksDone, chunksTotal, heartbeat, partialText } =
                    event.data;

                if (type === "progress") {
                    if (statusRef.current === "processing") {
                        resetWatchdog();
                    }
                    if (data?.status === "progress" || data?.status === "initiate") {
                        setProgress({
                            status: data.file || "Loading model files...",
                            progress: typeof data.progress === "number" ? data.progress : 0,
                        });
                    }
                } else if (type === "ready") {
                    setStatus("ready");
                    setProgress(null);
                    setCanRetryWorker(false);
                } else if (type === "transcribe_progress") {
                    if (statusRef.current === "processing") {
                        resetWatchdog();
                    }
                    setTranscribeProgress((prev) => ({
                        chunksDone: typeof chunksDone === "number" ? chunksDone : prev?.chunksDone ?? 0,
                        chunksTotal: typeof chunksTotal === "number" ? chunksTotal : prev?.chunksTotal ?? 0,
                        heartbeat: typeof heartbeat === "number" ? heartbeat : (prev?.heartbeat ?? 0) + 1,
                        partialText: partialText || prev?.partialText,
                    }));
                } else if (type === "complete") {
                    clearWatchdog();
                    const elapsed = getElapsedSeconds();
                    processStartRef.current = null;
                    const text = typeof data?.text === "string" ? data.text.trim() : "";
                    setTranscribeProgress(null);

                    if (!text) {
                        trackToolEvent("process_error", {
                            tool: "audio-to-text",
                            errorCode: "empty_result",
                            detail: formatElapsedDetail(elapsed, `tier:${modelTierRef.current}`),
                        });
                        setTranscription("");
                        setErrorMessage(
                            "No speech detected in this audio. Check that the recording isn't silent, or try selecting the spoken language manually."
                        );
                        setCanRetryWorker(false);
                        setStatus("ready");
                        return;
                    }

                    trackToolEvent("process_success", {
                        tool: "audio-to-text",
                        detail: formatElapsedDetail(elapsed, `tier:${modelTierRef.current}`),
                    });
                    setErrorMessage(null);
                    setTranscription(text);
                    setStatus("ready");
                } else if (type === "model_fallback") {
                    setModelNotice(
                        `The "${TIER_LABEL[requested] || requested}" model files are not available yet — fell back to "${TIER_LABEL[used] || used}" for this transcription.`
                    );
                } else if (type === "error") {
                    clearWatchdog();
                    console.error("Worker error:", error);
                    const isLoadFailure = stage === "load" || statusRef.current === "loading_model";
                    const elapsed = getElapsedSeconds();
                    processStartRef.current = null;
                    setTranscribeProgress(null);
                    setProgress(null);

                    if (isLoadFailure) {
                        trackToolEvent("process_error", {
                            tool: "audio-to-text",
                            errorCode: "model_load_failed",
                            detail: `tier:${modelTierRef.current}`,
                        });
                        setErrorMessage(
                            `Failed to load the ${TIER_LABEL[modelTierRef.current] || modelTierRef.current} speech model: ${error || "network or browser error"}. Check your connection and click Retry.`
                        );
                        setCanRetryWorker(true);
                        setStatus("error");
                    } else {
                        trackToolEvent("process_error", {
                            tool: "audio-to-text",
                            errorCode: "transcription_failed",
                            detail: formatElapsedDetail(elapsed, `tier:${modelTierRef.current}`),
                        });
                        setErrorMessage(`Transcription failed: ${error || "unexpected error"}`);
                        setCanRetryWorker(false);
                        setStatus("ready");
                    }
                }
            };

            setStatus("loading_model");
            setProgress(null);
            worker.postMessage({ type: "load", model: tierToLoad });
        },
        [clearWatchdog, getElapsedSeconds, resetWatchdog]
    );

    useEffect(() => {
        initWorkerRef.current = initWorker;
    }, [initWorker]);

    // Track tool_view once
    useEffect(() => {
        if (!hasTrackedView.current) {
            hasTrackedView.current = true;
            trackToolEvent("tool_view", { tool: "audio-to-text" });
        }
    }, []);

    // Initialize worker on mount
    useEffect(() => {
        initWorker(modelTierRef.current);
        return () => {
            clearWatchdog();
            workerRef.current?.terminate();
            workerRef.current = null;
        };
    }, [initWorker, clearWatchdog]);

    // Elapsed timer while processing
    useEffect(() => {
        if (status !== "processing") {
            return;
        }
        setElapsedSec(0);
        const interval = setInterval(() => {
            if (processStartRef.current) {
                setElapsedSec(Math.floor((Date.now() - processStartRef.current) / 1000));
            }
        }, 1000);
        return () => clearInterval(interval);
    }, [status]);

    // Track abandonment if user leaves while loading_model or processing
    useEffect(() => {
        const handlePageHide = () => {
            const current = statusRef.current;
            if (current === "processing" || current === "loading_model") {
                const elapsed =
                    current === "processing" && processStartRef.current
                        ? (Date.now() - processStartRef.current) / 1000
                        : (Date.now() - stageStartRef.current) / 1000;
                trackToolEvent("process_abandoned", {
                    tool: "audio-to-text",
                    detail: formatElapsedDetail(elapsed, `stage:${current}`),
                });
            }
        };
        window.addEventListener("pagehide", handlePageHide);
        return () => window.removeEventListener("pagehide", handlePageHide);
    }, []);

    // Simple energy VAD: trim leading/trailing silence (keep ~250ms margin on each side),
    // reducing hallucinations on silent segments;
    // if the effective speech is shorter than 0.5s, don't trim, to avoid hurting very short clips
    const trimSilence = (data: Float32Array, sampleRate = 16000): Float32Array => {
        const margin = Math.floor(sampleRate * 0.25);
        const win = Math.floor(sampleRate * 0.02);
        const threshold = 0.02;
        const active = (start: number) => {
            const end = Math.min(start + win, data.length);
            let sum = 0;
            for (let i = start; i < end; i++) sum += Math.abs(data[i]);
            return sum / (end - start) > threshold;
        };
        let s = 0;
        while (s + win < data.length && !active(s)) s += win;
        let e = data.length;
        while (e - win > s && !active(e - win)) e -= win;
        s = Math.max(0, s - margin);
        e = Math.min(data.length, e + margin);
        if (e - s < sampleRate * 0.5) return data;
        return data.slice(s, e);
    };

    const decodeAudio = async (audioBlob: Blob | File): Promise<{ samples: Float32Array; durationSec: number }> => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        const audioContext = new AudioCtx({ sampleRate: 16000 });
        try {
            const arrayBuffer = await audioBlob.arrayBuffer();
            const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
            const durationSec = audioBuffer.duration;
            if (durationSec > MAX_AUDIO_DURATION_SEC) {
                throw new Error("AUDIO_TOO_LONG");
            }
            const samples = trimSilence(audioBuffer.getChannelData(0));
            return { samples, durationSec };
        } finally {
            await audioContext.close().catch(() => {
                /* ignore close error */
            });
        }
    };

    const startTranscription = async (file: File | Blob) => {
        if (!workerRef.current || status === "loading_model" || status === "error") return;

        setErrorMessage(null);
        setCanRetryWorker(false);
        setLongAudioWarn(null);
        setTranscribeProgress(null);
        setTranscription("");
        setStatus("processing");
        processStartRef.current = Date.now();

        try {
            const { samples, durationSec } = await decodeAudio(file);

            if (durationSec > LONG_AUDIO_WARN_SEC) {
                setLongAudioWarn(
                    `This audio is over 10 minutes long (${Math.round(durationSec / 60)} min). On-device transcription may take several minutes — consider switching to the Fast model tier for quicker results.`
                );
            }

            trackToolEvent("process_started", {
                tool: "audio-to-text",
                detail: formatAudioStartDetail(modelTier, durationSec),
            });

            resetWatchdog();
            workerRef.current.postMessage({
                type: "transcribe",
                audio: samples,
                language: selectedLanguage,
                model: modelTier,
            });
        } catch (err) {
            clearWatchdog();
            const elapsed = getElapsedSeconds();
            processStartRef.current = null;
            console.error("Decoding error", err);

            if (err instanceof Error && err.message === "AUDIO_TOO_LONG") {
                trackToolEvent("process_error", {
                    tool: "audio-to-text",
                    errorCode: "audio_too_long",
                    detail: formatElapsedDetail(elapsed, `tier:${modelTier}`),
                });
                setErrorMessage(
                    "This audio file is longer than 2 hours, which can exceed browser memory limits. Please split it into shorter segments before transcribing."
                );
            } else {
                trackToolEvent("process_error", {
                    tool: "audio-to-text",
                    errorCode: "audio_decode_failed",
                    detail: formatElapsedDetail(elapsed, `tier:${modelTier}`),
                });
                setErrorMessage(
                    "Could not decode this audio file. Make sure it is a valid MP3, WAV, M4A, OGG, or WebM recording."
                );
            }
            setStatus("ready");
        }
    };

    const handleRetryWorker = () => {
        setErrorMessage(null);
        setCanRetryWorker(false);
        initWorker(modelTier);
    };

    const changeTier = (tier: string) => {
        if (tier === modelTier || status === "loading_model" || status === "processing") return;
        setModelTier(tier);
        try {
            localStorage.setItem("yuliusbox-audio-model", tier);
        } catch {
            /* ignore */
        }
        setModelNotice(null);
        setErrorMessage(null);
        setCanRetryWorker(false);
        setProgress(null);

        if (!workerRef.current || status === "error") {
            initWorker(tier);
            return;
        }
        setStatus("loading_model");
        workerRef.current.postMessage({ type: "load", model: tier });
    };

    const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (e.target.files?.[0]) {
            const f = e.target.files[0];
            trackToolEvent("file_selected", { tool: "audio-to-text", detail: "count:1" });
            setAudioFile(f);
            setShortWarn(null);
            startTranscription(f);
        }
    };

    const toggleRecording = async () => {
        if (isRecording) {
            mediaRecorderRef.current?.stop();
            setIsRecording(false);
        } else {
            try {
                setErrorMessage(null);
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                const mediaRecorder = new MediaRecorder(stream);
                mediaRecorderRef.current = mediaRecorder;
                audioChunksRef.current = [];

                mediaRecorder.ondataavailable = (event) => {
                    if (event.data.size > 0) {
                        audioChunksRef.current.push(event.data);
                    }
                };

                mediaRecorder.onstop = () => {
                    const durSec = (Date.now() - recordStartRef.current) / 1000;
                    const mimeType = mediaRecorder.mimeType || "audio/webm";
                    const ext = mimeType.includes("mp4") ? "m4a" : mimeType.includes("wav") ? "wav" : "webm";
                    const audioBlob = new Blob(audioChunksRef.current, { type: mimeType });
                    const file = new File([audioBlob], `recording.${ext}`, { type: mimeType });
                    trackToolEvent("file_selected", { tool: "audio-to-text", detail: "count:1" });
                    setAudioFile(file);
                    if (durSec < 3) {
                        setShortWarn(
                            `Recording is only ${durSec.toFixed(1)}s: very short clips transcribe poorly. Try speaking one complete sentence for much better accuracy.`
                        );
                    } else {
                        setShortWarn(null);
                    }
                    startTranscription(file);
                    stream.getTracks().forEach((track) => track.stop());
                };

                mediaRecorder.start();
                recordStartRef.current = Date.now();
                setShortWarn(null);
                setIsRecording(true);
            } catch (err) {
                console.error("Microphone access denied", err);
                trackToolEvent("process_error", {
                    tool: "audio-to-text",
                    errorCode: "microphone_denied",
                });
                setErrorMessage(
                    "Could not access your microphone. Please allow microphone permission in your browser settings and try again."
                );
            }
        }
    };

    const copyToClipboard = () => {
        navigator.clipboard.writeText(transcription);
    };

    const downloadTxt = () => {
        trackToolEvent("download_clicked", { tool: "audio-to-text", detail: "format:txt" });
        const blob = new Blob([transcription], { type: "text/plain" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `transcription-${Date.now()}.txt`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const isInputDisabled = status === "loading_model" || status === "processing" || status === "error";
    const hasDeterministicProgress =
        transcribeProgress && transcribeProgress.chunksTotal > 1 && transcribeProgress.chunksDone > 0;
    const chunkPercent = hasDeterministicProgress
        ? Math.min(98, Math.max(5, Math.round((transcribeProgress.chunksDone / transcribeProgress.chunksTotal) * 100)))
        : null;

    return (
        <div className="w-full flex flex-col gap-8">
            {/* Progress Bar for Model Loading */}
            {status === "loading_model" && (
                <div className="max-w-md w-full mx-auto mt-2 p-4 rounded-xl bg-zinc-900 border border-zinc-800">
                    <div className="flex justify-between text-xs text-zinc-400 mb-2">
                        <span className="truncate max-w-[220px]">
                            {progress?.status || `Loading ${TIER_LABEL[modelTier] || modelTier} model...`}
                        </span>
                        <span>{progress ? `${Math.round(progress.progress)}%` : "..."}</span>
                    </div>
                    <div className="w-full bg-zinc-800 rounded-full h-1.5 overflow-hidden">
                        {progress ? (
                            <div
                                className="bg-emerald-500 h-full transition-all duration-300"
                                style={{ width: `${Math.min(100, Math.max(2, progress.progress))}%` }}
                            />
                        ) : (
                            <div className="bg-emerald-500/80 h-full w-1/3 animate-pulse rounded-full" />
                        )}
                    </div>
                    <p className="text-xs text-zinc-500 mt-2 text-center animate-pulse">
                        Downloading Whisper model into your browser cache...
                    </p>
                </div>
            )}

            {/* Inline Error Banner */}
            {errorMessage && (
                <div
                    role="alert"
                    className="w-full p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                    <div className="flex items-start gap-3">
                        <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
                        <p className="text-sm leading-relaxed">{errorMessage}</p>
                    </div>
                    {canRetryWorker && (
                        <button
                            onClick={handleRetryWorker}
                            className="shrink-0 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-200 text-sm font-medium transition-colors"
                        >
                            <RotateCcw className="w-4 h-4" />
                            Retry
                        </button>
                    )}
                </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 w-full animate-in fade-in slide-in-from-bottom-8">
                {/* Left: Input */}
                <div className="space-y-6">
                    {/* File Upload Area */}
                    <div
                        className={cn(
                            "relative w-full h-48 border-2 border-dashed rounded-2xl flex flex-col items-center justify-center transition-all group",
                            isInputDisabled
                                ? "border-zinc-800 bg-zinc-900/20 opacity-50 cursor-not-allowed"
                                : "border-zinc-800 hover:border-zinc-600 hover:bg-zinc-900/50 cursor-pointer"
                        )}
                    >
                        <input
                            type="file"
                            accept="audio/*"
                            disabled={isInputDisabled}
                            onChange={handleFileUpload}
                            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10 disabled:cursor-not-allowed"
                        />
                        <div className="p-4 rounded-full bg-zinc-800 group-hover:bg-zinc-700 transition-colors mb-4 text-zinc-400 group-hover:text-zinc-200">
                            {status === "processing" ? (
                                <Loader2 className="w-8 h-8 animate-spin text-emerald-500" />
                            ) : (
                                <FileAudio className="w-8 h-8" />
                            )}
                        </div>
                        {audioFile ? (
                            <p className="text-zinc-200 font-medium truncate max-w-[80%]">{audioFile.name}</p>
                        ) : (
                            <>
                                <p className="text-zinc-400 font-medium">Drop Audio File Here</p>
                                <p className="text-xs text-zinc-600 mt-2">Supports MP3, WAV, M4A, OGG, WebM</p>
                            </>
                        )}
                    </div>

                    <LocalTrustNote />

                    <div className="flex items-center gap-4">
                        <div className="h-px bg-zinc-800 flex-1" />
                        <span className="text-xs text-zinc-600 font-medium">OR</span>
                        <div className="h-px bg-zinc-800 flex-1" />
                    </div>

                    {/* Recording Button */}
                    <button
                        onClick={toggleRecording}
                        disabled={isInputDisabled && !isRecording}
                        className={cn(
                            "w-full py-4 rounded-xl font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-50 disabled:cursor-not-allowed",
                            isRecording
                                ? "bg-red-500/10 text-red-500 border border-red-500/20 hover:bg-red-500/20"
                                : "bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800 hover:text-white"
                        )}
                    >
                        {isRecording ? (
                            <>
                                <Square className="w-5 h-5 fill-current" />
                                Stop Recording
                            </>
                        ) : (
                            <>
                                <Mic className="w-5 h-5" />
                                Start Recording
                            </>
                        )}
                    </button>

                    {/* Model tier */}
                    <div className="bg-zinc-900/50 rounded-xl p-4 border border-zinc-800">
                        <div className="flex items-center gap-2 text-zinc-400 text-sm mb-3">
                            <Cpu className="w-4 h-4" />
                            Model
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                            {["tiny", "base", "small"].map((id) => (
                                <button
                                    key={id}
                                    onClick={() => changeTier(id)}
                                    disabled={status === "loading_model" || status === "processing"}
                                    className={cn(
                                        "rounded-lg border px-2 py-2 text-center transition-all disabled:opacity-50",
                                        modelTier === id
                                            ? "border-emerald-500/50 bg-emerald-500/10 text-white"
                                            : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
                                    )}
                                >
                                    <div className="text-sm font-medium">{TIER_LABEL[id]}</div>
                                    <div className="text-[11px] text-zinc-500 font-mono">{id}</div>
                                </button>
                            ))}
                        </div>
                        <p className="text-[11px] text-zinc-600 mt-2">
                            Balanced by default. Fast is best for long recordings or slower devices; High accuracy is best on desktop.
                        </p>
                        {modelNotice && <p className="text-xs text-amber-400 mt-2">{modelNotice}</p>}
                    </div>

                    {/* Settings */}
                    <div className="bg-zinc-900/50 rounded-xl p-4 border border-zinc-800 flex items-center justify-between">
                        <div className="flex items-center gap-2 text-zinc-400 text-sm">
                            <Languages className="w-4 h-4" />
                            Language
                        </div>
                        <select
                            value={selectedLanguage}
                            onChange={(e) => {
                                setSelectedLanguage(e.target.value);
                                try {
                                    localStorage.setItem("yuliusbox-audio-lang", e.target.value);
                                } catch {
                                    /* ignore */
                                }
                            }}
                            className="bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-sm text-zinc-300 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        >
                            <option value="auto">Auto Detect</option>
                            <option value="en">English</option>
                            <option value="zh">Chinese</option>
                        </select>
                    </div>
                </div>

                {/* Right: Output */}
                <div className="flex flex-col h-full min-h-[400px]">
                    <div className="flex-1 bg-zinc-950 rounded-2xl border border-zinc-800 p-6 relative group flex flex-col">
                        {longAudioWarn && (
                            <div className="mb-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400 text-sm flex items-start gap-2.5">
                                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                                <span>{longAudioWarn}</span>
                            </div>
                        )}
                        {shortWarn && (
                            <div className="mb-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400 text-sm">
                                {shortWarn}
                            </div>
                        )}
                        {transcription ? (
                            <div className="text-zinc-300 whitespace-pre-wrap leading-relaxed">{transcription}</div>
                        ) : (
                            <div className="flex-1 flex flex-col items-center justify-center text-zinc-600 select-none">
                                {status === "processing" ? (
                                    <div className="w-full max-w-sm flex flex-col items-center gap-4 text-center">
                                        <Loader2 className="w-8 h-8 animate-spin text-emerald-500" />
                                        <div className="space-y-1">
                                            <p className="text-zinc-200 font-medium">Transcribing audio...</p>
                                            <div className="flex items-center justify-center gap-3 text-xs text-zinc-400 font-mono">
                                                <span className="inline-flex items-center gap-1">
                                                    <Clock className="w-3.5 h-3.5" />
                                                    {formatElapsedMmSs(elapsedSec)}
                                                </span>
                                                {transcribeProgress && transcribeProgress.chunksTotal > 0 ? (
                                                    <span>
                                                        Chunk {Math.min(transcribeProgress.chunksDone + 1, transcribeProgress.chunksTotal)} of{" "}
                                                        {transcribeProgress.chunksTotal}
                                                    </span>
                                                ) : transcribeProgress && transcribeProgress.heartbeat > 0 ? (
                                                    <span>{transcribeProgress.heartbeat} steps processed</span>
                                                ) : null}
                                            </div>
                                        </div>

                                        {/* Chunk-based or indeterminate progress bar */}
                                        <div className="w-full bg-zinc-800 rounded-full h-2 overflow-hidden">
                                            {chunkPercent !== null ? (
                                                <div
                                                    className="bg-emerald-500 h-full transition-all duration-300"
                                                    style={{ width: `${chunkPercent}%` }}
                                                />
                                            ) : (
                                                <div className="bg-emerald-500/80 h-full w-1/3 animate-pulse rounded-full" />
                                            )}
                                        </div>

                                        <p className="text-xs text-zinc-500">
                                            Keep this tab open — long audio can take several minutes on this device.
                                        </p>

                                        {transcribeProgress?.partialText && (
                                            <div className="w-full mt-2 p-3 rounded-xl bg-zinc-900/70 border border-zinc-800 text-left text-xs text-zinc-400 max-h-32 overflow-y-auto whitespace-pre-wrap">
                                                {transcribeProgress.partialText}
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    <p className="text-zinc-700">Transcription will appear here...</p>
                                )}
                            </div>
                        )}

                        <div className="absolute top-4 right-4 flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                                onClick={copyToClipboard}
                                disabled={!transcription}
                                className="p-2 bg-zinc-800 text-zinc-400 rounded-lg hover:text-white hover:bg-zinc-700 transition-colors disabled:opacity-40"
                                title="Copy Text"
                            >
                                <Copy className="w-4 h-4" />
                            </button>
                            <button
                                onClick={downloadTxt}
                                disabled={!transcription}
                                className="p-2 bg-zinc-800 text-zinc-400 rounded-lg hover:text-white hover:bg-zinc-700 transition-colors disabled:opacity-40"
                                title="Export TXT"
                            >
                                <Download className="w-4 h-4" />
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
