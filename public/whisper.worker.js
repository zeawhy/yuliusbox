import { pipeline, env } from '/transformers.min.js';

// ---- Configurable settings ----
// Versioned R2 model directory: when upgrading/changing models, upload to a new directory (e.g. models/v2/) and update here.
const MODELS_BASE = "https://assets.zypass.dpdns.org/models/v1/";
// Three model tiers (q8 quantized): tiny = fast, base = balanced (default), small = high accuracy (desktop)
const MODEL_TIERS = {
    tiny: "Xenova/whisper-tiny",
    base: "Xenova/whisper-base",
    small: "Xenova/whisper-small",
};
const DEFAULT_TIER = "base";
const USE_QUANTIZED = true;
const SAMPLE_RATE = 16000;
const CHUNK_LENGTH_S = 30;
const STRIDE_LENGTH_S = 5;

// Skip local model checks
// Configure as "local" model to bypass Hugging Face URL structure (resolve/main/...)
env.allowLocalModels = true;
env.allowRemoteModels = false;
env.localModelPath = MODELS_BASE;
env.backends.onnx.wasm.wasmPaths = "https://assets.zypass.dpdns.org/wasm/";

class Whisper {
    static tier = null;
    static instance = null;

    static async getInstance(tier, progress_callback = null) {
        const validTier = MODEL_TIERS[tier] ? tier : DEFAULT_TIER;
        if (this.instance === null || this.tier !== validTier) {
            this.tier = validTier;
            // Store promise so concurrent calls share one load, but reset on failure so retry works
            this.instance = pipeline("automatic-speech-recognition", MODEL_TIERS[validTier], {
                quantized: USE_QUANTIZED,
                progress_callback,
            }).catch((err) => {
                if (this.tier === validTier) {
                    this.instance = null;
                    this.tier = null;
                }
                throw err;
            });
        }
        return this.instance;
    }
}

function estimateChunkCount(audio) {
    if (!audio || typeof audio.length !== "number" || audio.length <= 0) {
        return 0;
    }
    const durationSec = audio.length / SAMPLE_RATE;
    if (durationSec <= CHUNK_LENGTH_S) {
        return 1;
    }
    const step = CHUNK_LENGTH_S - 2 * STRIDE_LENGTH_S; // 20s effective step
    return Math.max(1, Math.ceil((durationSec - 2 * STRIDE_LENGTH_S) / step));
}

self.addEventListener("message", async (event) => {
    const { type, audio, language, model } = event.data;
    const tier = MODEL_TIERS[model] ? model : DEFAULT_TIER;
    const onProgress = (data) => self.postMessage({ type: "progress", data });

    if (type === "load") {
        try {
            await Whisper.getInstance(tier, onProgress);
            self.postMessage({ type: "ready", model: Whisper.tier });
        } catch (error) {
            self.postMessage({
                type: "error",
                stage: "load",
                error: error?.message || "Failed to load speech recognition model.",
            });
        }
    } else if (type === "transcribe") {
        let transcriber;
        try {
            transcriber = await Whisper.getInstance(tier, onProgress);
        } catch (error) {
            // Fall back to base if the requested tier is unavailable
            if (tier !== DEFAULT_TIER) {
                self.postMessage({ type: "model_fallback", requested: tier, used: DEFAULT_TIER });
                try {
                    transcriber = await Whisper.getInstance(DEFAULT_TIER, onProgress);
                } catch (e2) {
                    self.postMessage({
                        type: "error",
                        stage: "load",
                        error: e2?.message || "Failed to load fallback speech recognition model.",
                    });
                    return;
                }
            } else {
                self.postMessage({
                    type: "error",
                    stage: "load",
                    error: error?.message || "Failed to load speech recognition model.",
                });
                return;
            }
        }

        try {
            const chunksTotal = estimateChunkCount(audio);
            let chunksDone = 0;
            let heartbeat = 0;
            let lastCallbackSentAt = 0;

            self.postMessage({
                type: "transcribe_progress",
                chunksDone: 0,
                chunksTotal,
                heartbeat: 0,
            });

            const output = await transcriber(audio, {
                // Explicitly set task to 'transcribe' to prevent translation to English
                task: "transcribe",
                language: language === "auto" ? null : language,
                chunk_length_s: CHUNK_LENGTH_S,
                stride_length_s: STRIDE_LENGTH_S,
                chunk_callback: () => {
                    chunksDone += 1;
                    heartbeat += 1;
                    lastCallbackSentAt = Date.now();
                    self.postMessage({
                        type: "transcribe_progress",
                        chunksDone: Math.min(chunksDone, chunksTotal || chunksDone),
                        chunksTotal,
                        heartbeat,
                    });
                },
                callback_function: (beams) => {
                    heartbeat += 1;
                    const now = Date.now();
                    if (now - lastCallbackSentAt < 750) {
                        return;
                    }
                    lastCallbackSentAt = now;
                    let partialText = "";
                    try {
                        const tokenIds = beams?.[0]?.output_token_ids;
                        if (tokenIds && transcriber?.tokenizer?.decode) {
                            partialText = transcriber.tokenizer.decode(tokenIds, {
                                skip_special_tokens: true,
                            }).trim();
                        }
                    } catch {
                        // Partial decoding is best-effort only
                    }
                    self.postMessage({
                        type: "transcribe_progress",
                        chunksDone,
                        chunksTotal,
                        heartbeat,
                        partialText: partialText || undefined,
                    });
                },
            });

            self.postMessage({ type: "complete", data: output });
        } catch (error) {
            self.postMessage({
                type: "error",
                stage: "transcribe",
                error: error?.message || "Transcription failed.",
            });
        }
    }
});
