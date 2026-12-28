export const CONVERTER_UNAVAILABLE_CODE = "converter_unavailable";
export const CONVERTER_TIMEOUT_CODE = "converter_timeout";

export interface GotenbergFailureResponse {
    status: number;
    code: string;
    error: string;
}

/**
 * Classifies errors thrown when contacting the Gotenberg conversion backend.
 * Unreachable/network failures map to 502 + `converter_unavailable` so clients
 * can distinguish backend outages from invalid user inputs.
 */
export function classifyGotenbergError(
    error: unknown,
    timeoutMessage = "Document conversion timed out."
): GotenbergFailureResponse {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
        return {
            status: 504,
            code: CONVERTER_TIMEOUT_CODE,
            error: timeoutMessage,
        };
    }

    return {
        status: 502,
        code: CONVERTER_UNAVAILABLE_CODE,
        error: "The server conversion backend is currently unavailable.",
    };
}

/**
 * Determines whether an HTTP status code returned by the Gotenberg backend
 * indicates the conversion service is unavailable or misconfigured
 * (5xx errors, or 404/405 when GOTENBERG_URL points to a dead or wrong endpoint).
 */
export function isConverterUnavailableStatus(status: number): boolean {
    return status >= 500 || status === 404 || status === 405;
}

/**
 * Determines whether a client should attempt its local/browser fallback
 * after a server conversion route returns an error response.
 * Rate limits (429) and client validation errors (400/413) must NOT fall back.
 */
export function shouldFallbackToBrowser(
    status: number,
    body?: { code?: string } | null
): boolean {
    if (body?.code === CONVERTER_UNAVAILABLE_CODE || body?.code === CONVERTER_TIMEOUT_CODE) {
        return true;
    }
    if (status === 0 || status >= 500) {
        return true;
    }
    return false;
}
