import { toCanvas } from "html-to-image";
import { PDFDocument } from "pdf-lib";

// Standard A4 dimensions in PDF points (72 dpi)
const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
// A4 width at 96 dpi CSS pixels
const A4_WIDTH_PX = 794;
const A4_ASPECT_RATIO = A4_HEIGHT_PT / A4_WIDTH_PT;
const MAX_CAPTURE_HEIGHT_PX = 22000;
const IFRAME_LOAD_TIMEOUT_MS = 8000;
const IMAGE_WAIT_TIMEOUT_MS = 5000;

// 1x1 transparent PNG used if a cross-origin image fails CORS during html-to-image capture
const TRANSPARENT_PIXEL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export interface HtmlToPdfOptions {
    /** Optional wrapper width in CSS px (defaults to A4 width 794px) */
    widthPx?: number;
    /** Optional document padding in CSS px */
    pageMarginPx?: number;
    /** JPEG quality for PDF pages (0..1) */
    jpegQuality?: number;
}

function waitForIframeLoad(iframe: HTMLIFrameElement, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        iframe.addEventListener("load", done, { once: true });
    });
}

async function waitForImages(doc: Document, timeoutMs: number): Promise<void> {
    const imgs = Array.from(doc.images || []);
    if (imgs.length === 0) return;

    const pending = imgs.map(
        (img) =>
            new Promise<void>((resolve) => {
                if (img.complete) {
                    resolve();
                    return;
                }
                const finish = () => resolve();
                img.addEventListener("load", finish, { once: true });
                img.addEventListener("error", finish, { once: true });
            })
    );

    await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
}

/**
 * Wraps a body HTML fragment (e.g. from mammoth) into a clean printable document.
 */
export function wrapDocumentHtml(bodyHtml: string, paddingPx = 48): string {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #111827;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 14px;
    line-height: 1.6;
    -webkit-font-smoothing: antialiased;
  }
  .doc-root {
    padding: ${paddingPx}px;
    width: 100%;
    overflow-wrap: break-word;
  }
  h1, h2, h3, h4, h5, h6 {
    color: #09090b;
    margin-top: 1.25em;
    margin-bottom: 0.5em;
    line-height: 1.3;
  }
  h1 { font-size: 24px; }
  h2 { font-size: 20px; }
  h3 { font-size: 16px; }
  p { margin: 0 0 0.75em; }
  ul, ol { margin: 0 0 0.75em; padding-left: 1.5em; }
  table {
    border-collapse: collapse;
    width: 100%;
    margin: 1em 0;
    font-size: 13px;
  }
  th, td {
    border: 1px solid #d4d4d8;
    padding: 6px 8px;
    text-align: left;
    vertical-align: top;
  }
  th { background: #f4f4f5; font-weight: 600; }
  img { max-width: 100%; height: auto; }
  blockquote {
    margin: 0.75em 0;
    padding-left: 1em;
    border-left: 3px solid #d4d4d8;
    color: #3f3f46;
  }
  pre, code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    background: #f4f4f5;
    border-radius: 4px;
  }
  code { padding: 1px 4px; font-size: 0.9em; }
  pre { padding: 10px 12px; overflow-x: auto; }
</style>
</head>
<body>
  <div class="doc-root">${bodyHtml}</div>
</body>
</html>`;
}

/**
 * Renders an HTML string in a sandboxed offscreen iframe (scripts disabled),
 * captures it at A4 width with html-to-image, slices into A4 pages, and
 * assembles a multi-page PDF Blob with pdf-lib.
 */
export async function htmlToPdfBlob(
    html: string,
    options: HtmlToPdfOptions = {}
): Promise<Blob> {
    const widthPx = options.widthPx ?? A4_WIDTH_PX;
    const jpegQuality = options.jpegQuality ?? 0.92;

    const iframe = document.createElement("iframe");
    // allow-same-origin is required so we can read contentDocument for html-to-image;
    // omitting allow-scripts guarantees scripts inside srcDoc cannot execute.
    iframe.setAttribute("sandbox", "allow-same-origin");
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.position = "fixed";
    iframe.style.left = "-10000px";
    iframe.style.top = "0";
    iframe.style.width = `${widthPx}px`;
    iframe.style.height = "1123px";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";
    iframe.style.background = "#ffffff";

    document.body.appendChild(iframe);

    try {
        const loadPromise = waitForIframeLoad(iframe, IFRAME_LOAD_TIMEOUT_MS);
        iframe.srcdoc = html;
        await loadPromise;

        const doc = iframe.contentDocument;
        if (!doc || !doc.body) {
            throw new Error("Could not render HTML content in browser.");
        }

        // Wait briefly for images to settle
        await waitForImages(doc, IMAGE_WAIT_TIMEOUT_MS);

        // Ensure white background and exact A4 width
        if (!doc.body.style.background && !doc.body.style.backgroundColor) {
            doc.body.style.backgroundColor = "#ffffff";
        }
        doc.documentElement.style.width = `${widthPx}px`;
        doc.body.style.width = `${widthPx}px`;
        doc.body.style.margin = doc.body.style.margin || "0";

        // Measure full rendered height
        const contentHeight = Math.min(
            MAX_CAPTURE_HEIGHT_PX,
            Math.max(
                doc.body.scrollHeight,
                doc.documentElement.scrollHeight,
                Math.round(widthPx * A4_ASPECT_RATIO)
            )
        );
        iframe.style.height = `${contentHeight}px`;

        // Use 2x pixelRatio for sharp text on normal docs, 1x on very tall pages to avoid canvas limits
        const pixelRatio = contentHeight > 8000 ? 1 : 2;

        let fullCanvas: HTMLCanvasElement;
        try {
            fullCanvas = await toCanvas(doc.body, {
                width: widthPx,
                height: contentHeight,
                pixelRatio,
                backgroundColor: "#ffffff",
                imagePlaceholder: TRANSPARENT_PIXEL,
                cacheBust: false,
            });
        } catch {
            // Retry with skipFonts in case external cross-origin stylesheets throw SecurityError
            fullCanvas = await toCanvas(doc.body, {
                width: widthPx,
                height: contentHeight,
                pixelRatio,
                backgroundColor: "#ffffff",
                imagePlaceholder: TRANSPARENT_PIXEL,
                skipFonts: true,
                cacheBust: false,
            });
        }

        const pdfDoc = await PDFDocument.create();
        const pageSliceHeightPx = Math.max(1, Math.floor(fullCanvas.width * A4_ASPECT_RATIO));
        const totalPages = Math.max(1, Math.ceil(fullCanvas.height / pageSliceHeightPx));

        const pageCanvas = document.createElement("canvas");
        pageCanvas.width = fullCanvas.width;
        pageCanvas.height = pageSliceHeightPx;
        const ctx = pageCanvas.getContext("2d");
        if (!ctx) {
            throw new Error("Could not initialize 2D canvas context.");
        }

        for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
            const srcY = pageIdx * pageSliceHeightPx;
            const srcH = Math.min(pageSliceHeightPx, fullCanvas.height - srcY);

            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
            ctx.drawImage(
                fullCanvas,
                0,
                srcY,
                fullCanvas.width,
                srcH,
                0,
                0,
                fullCanvas.width,
                srcH
            );

            const dataUrl = pageCanvas.toDataURL("image/jpeg", jpegQuality);
            const jpgImage = await pdfDoc.embedJpg(dataUrl);
            const page = pdfDoc.addPage([A4_WIDTH_PT, A4_HEIGHT_PT]);
            page.drawImage(jpgImage, {
                x: 0,
                y: 0,
                width: A4_WIDTH_PT,
                height: A4_HEIGHT_PT,
            });
        }

        const pdfBytes = await pdfDoc.save();
        return new Blob([new Uint8Array(pdfBytes)], { type: "application/pdf" });
    } finally {
        iframe.remove();
    }
}
