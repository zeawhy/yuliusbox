/**
 * ============================================================================
 * PRIVACY RED LINE — DO NOT VIOLATE
 * ============================================================================
 * Umami event tracking MUST NEVER send sensitive or identifying data:
 *  - NO file names, file paths, or raw file extensions
 *  - NO file contents, text snippets, or extracted metadata
 *  - NO watermark text or image overlays
 *  - NO AI input / prompt text, paraphrasing inputs, or generated answers
 *  - NO pasted text, SQL queries, regex patterns, or cron inputs
 *  - NO token contents, JWT claims, secret keys, or passwords
 *  - NO exact byte counts or file sizes that could fingerprint files
 *  - NO user-identifying data (IP addresses, usernames, personal info)
 *
 * Only coarse, aggregate metrics are allowed:
 *  - Stable tool slug: e.g. "image-compressor", "pdf-kit"
 *  - Coarse context in `detail`: e.g. "count:3", "mode:merge", "target:/tools/pdf-kit"
 *  - Machine-readable snake_case `errorCode`: e.g. "decode_failed", "wasm_load_failed"
 * ============================================================================
 */

declare global {
    interface Window {
        umami?: {
            track: (event: string, data?: Record<string, string | number | boolean>) => void;
        };
    }
}

export type ToolEventName =
    | "tool_view"
    | "file_selected"
    | "process_started"
    | "process_success"
    | "process_error"
    | "process_abandoned"
    | "download_clicked"
    | "related_tool_clicked";

export interface ToolEventParams {
    tool: string;
    errorCode?: string;
    detail?: string;
}

/**
 * Coarse audio/media duration bucket (privacy-safe: never exposes exact duration).
 */
export function getDurationBucket(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return "unknown";
    if (seconds < 30) return "<30s";
    if (seconds < 60) return "30-60s";
    if (seconds < 300) return "1-5m";
    if (seconds < 600) return "5-10m";
    if (seconds < 1800) return "10-30m";
    if (seconds < 3600) return "30-60m";
    return ">60m";
}

/**
 * Coarse processing elapsed-time bucket (privacy-safe: never exposes exact timing).
 */
export function getElapsedBucket(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return "unknown";
    if (seconds < 5) return "<5s";
    if (seconds < 15) return "5-15s";
    if (seconds < 30) return "15-30s";
    if (seconds < 60) return "30-60s";
    if (seconds < 180) return "1-3m";
    if (seconds < 300) return "3-5m";
    return ">5m";
}

export function formatAudioStartDetail(tier: string, durationSec: number): string {
    return `tier:${tier},dur:${getDurationBucket(durationSec)}`;
}

export function formatElapsedDetail(elapsedSec: number, prefix?: string): string {
    const elapsed = `elapsed:${getElapsedBucket(elapsedSec)}`;
    return prefix ? `${prefix},${elapsed}` : elapsed;
}

export function trackToolEvent(event: ToolEventName, params: ToolEventParams): void {
    if (typeof window === "undefined") {
        return;
    }
    try {
        if (typeof window.umami?.track === "function") {
            const data: Record<string, string | number | boolean> = {
                tool: params.tool,
            };
            if (params.errorCode) {
                data.errorCode = params.errorCode;
            }
            if (params.detail) {
                data.detail = params.detail;
            }
            window.umami.track(event, data);
        }
    } catch {
        // Silently tolerate ad blockers or missing analytics script
    }
}

export function toolViewed(tool: string): void {
    trackToolEvent("tool_view", { tool });
}
