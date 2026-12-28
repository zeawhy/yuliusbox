function escapeHtmlAttr(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/**
 * Sanitizes fetched webpage HTML for static offscreen rendering:
 * - Strips <script> tags and inline on* event handlers
 * - Strips meta refresh / CSP tags that would break offscreen rendering
 * - Replaces any existing <base> tag with <base href="<finalUrl>"> so relative assets resolve
 */
export function sanitizeFetchedHtml(rawHtml: string, finalUrl: string): string {
    let html = rawHtml;

    // 1. Strip <script>...</script> blocks and stray/self-closing <script ...> tags
    html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
    html = html.replace(/<script\b[^>]*\/?>/gi, "");

    // 2. Strip <meta http-equiv="refresh" ...> and <meta http-equiv="Content-Security-Policy" ...>
    html = html.replace(
        /<meta\b[^>]*http-equiv\s*=\s*["']?\s*(?:refresh|content-security-policy)\s*["']?[^>]*>/gi,
        ""
    );

    // 3. Strip inline event handler attributes (e.g. onload="...", onclick='...')
    html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

    // 4. Strip javascript: URLs in href/src attributes
    html = html.replace(
        /(\s(?:href|src)\s*=\s*["'])\s*javascript:[^"']*(["'])/gi,
        "$1#$2"
    );

    // 5. Remove any existing <base ...> tags so our injected <base> takes precedence
    html = html.replace(/<base\b[^>]*>/gi, "");

    // 6. Inject <base href="..."> right after <head ...>, or after <html ...>, or at start
    const baseTag = `<base href="${escapeHtmlAttr(finalUrl)}" target="_blank">`;
    if (/<head\b[^>]*>/i.test(html)) {
        html = html.replace(/<head\b[^>]*>/i, (match) => `${match}\n${baseTag}`);
    } else if (/<html\b[^>]*>/i.test(html)) {
        html = html.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>${baseTag}</head>`);
    } else {
        html = `<!doctype html><html><head>${baseTag}</head><body>${html}</body></html>`;
    }

    return html;
}
