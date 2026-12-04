export interface ZoomRange {
  min: number;
  max: number;
  step: number;
}

export interface CameraZoomState {
  supported: boolean;
  range: ZoomRange;
}

function getActiveVideoTrack(video: HTMLVideoElement | null): MediaStreamTrack | null {
  if (!video || !video.srcObject) return null;
  const stream = video.srcObject as MediaStream;
  if (!stream || typeof stream.getVideoTracks !== 'function') return null;
  const tracks = stream.getVideoTracks();
  return tracks.length > 0 ? tracks[0] : null;
}

export function inspectCameraZoomSupport(video: HTMLVideoElement | null): CameraZoomState {
  const track = getActiveVideoTrack(video);
  if (!track || typeof track.getCapabilities !== 'function') {
    return { supported: false, range: { min: 1, max: 4, step: 0.2 } };
  }
  try {
    const caps = track.getCapabilities() as MediaTrackCapabilities & {
      zoom?: { min?: number; max?: number; step?: number };
    };
    if (caps?.zoom && typeof caps.zoom.max === 'number' && caps.zoom.max > 1) {
      const min = typeof caps.zoom.min === 'number' && caps.zoom.min > 0 ? caps.zoom.min : 1;
      const max = Math.min(Math.max(caps.zoom.max, min + 0.5), 6);
      const step = typeof caps.zoom.step === 'number' && caps.zoom.step > 0 ? caps.zoom.step : 0.1;
      return { supported: true, range: { min, max, step } };
    }
  } catch {
    // fallback to digital zoom
  }
  return { supported: false, range: { min: 1, max: 4, step: 0.2 } };
}

export async function applyCameraZoomConstraint(
  video: HTMLVideoElement | null,
  zoom: number
): Promise<boolean> {
  const track = getActiveVideoTrack(video);
  if (!track || typeof track.applyConstraints !== 'function') return false;
  try {
    const caps = (typeof track.getCapabilities === 'function' ? track.getCapabilities() : {}) as MediaTrackCapabilities & {
      zoom?: { min?: number; max?: number };
    };
    if (!caps?.zoom || typeof caps.zoom.max !== 'number' || caps.zoom.max <= 1) {
      return false;
    }
    const min = typeof caps.zoom.min === 'number' ? caps.zoom.min : 1;
    const clamped = Math.max(min, Math.min(caps.zoom.max, zoom));
    await track.applyConstraints({
      advanced: [{ zoom: clamped } as unknown as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Captures the center region of the video onto the canvas proportionally to digitalZoom,
 * upscaling small crops and boosting contrast in grayscale for crisp RG digit recognition.
 */
export function captureZoomedOcrCanvas(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  digitalZoom: number
): void {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const z = Math.max(1, Math.min(6, digitalZoom || 1));

  const cropW = Math.max(160, Math.round(vw / z));
  const cropH = Math.max(120, Math.round(vh / z));
  const sx = Math.max(0, Math.round((vw - cropW) / 2));
  const sy = Math.max(0, Math.round((vh - cropH) / 2));

  // Ensure adequate pixel resolution for Tesseract even when heavily zoomed
  const scale = cropW < 900 ? Math.min(2.5, 1000 / cropW) : 1;
  const outW = Math.round(cropW * scale);
  const outH = Math.round(cropH * scale);

  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, outW, outH);

  // Subtle contrast + luminance stretch in grayscale to separate printed RG digits cleanly
  try {
    const imgData = ctx.getImageData(0, 0, outW, outH);
    const data = imgData.data;
    const contrast = 1.28;
    const intercept = 128 * (1 - contrast);
    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const v = Math.max(0, Math.min(255, Math.round(lum * contrast + intercept)));
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
    }
    ctx.putImageData(imgData, 0, 0);
  } catch {
    // Ignore pixel-read errors if any
  }
}

/**
 * Extracts RG-focused text from raw OCR output:
 * - Ignores purely alphabetic words (0 digits).
 * - Keeps tokens/words containing digits (including alphanumeric codes/RGs).
 * - Prioritizes classic RG patterns (e.g. 9-16 digits with optional -check digit) when present.
 */
export function extractRgFocusedText(rawText: string): string {
  if (!rawText) return '';

  // Normalize common OCR line breaks/delimiters while preserving hyphenated or alphanumeric tokens
  const cleanedRaw = rawText
    .replace(/[|[\]{}()<>«»"'`~^°]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanedRaw) return '';

  // Split into whitespace tokens, trim trailing/leading non-alphanumeric punctuation
  const rawTokens = cleanedRaw
    .split(/\s+/)
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '').trim())
    .filter(Boolean);

  // Rule: ignore complete text/words without any digit; keep words/tokens that contain digits
  const tokensWithDigits = rawTokens.filter((tok) => /\d/.test(tok));
  if (tokensWithDigits.length === 0) {
    return '';
  }

  // Also test joined adjacent digit fragments (e.g. "0001815195 0" or "0001815195 - 0")
  const combinedText = tokensWithDigits.join(' ');
  const hyphenFixMatch = combinedText.match(/\b(\d{7,16})\s*[-–]\s*(\d{1,2})\b/);
  if (hyphenFixMatch) {
    return `${hyphenFixMatch[1]}-${hyphenFixMatch[2]}`;
  }

  // Score each token containing digits to rank strongest RG candidates first
  const scored = tokensWithDigits.map((tok) => {
    const digitsOnly = tok.replace(/\D/g, '');
    let score = 0;

    // Classic RG with check digit: 8-16 digits + "-" + 1-2 digits
    if (/^\d{8,16}-\d{1,2}$/.test(tok)) score += 120;
    // Pure long RG sequence (9 to 16 digits)
    else if (/^\d{9,16}$/.test(tok)) score += 100;
    // Medium numeric sequence (6 to 8 digits)
    else if (/^\d{6,8}$/.test(tok)) score += 70;
    // Alphanumeric code with at least 4 digits (e.g. TE123456, RG0019283, SN99182)
    else if (/^[A-Za-z0-9-]{6,22}$/.test(tok) && digitsOnly.length >= 4) score += 55 + digitsOnly.length;
    // Shorter numeric/alphanumeric token with digits
    else score += digitsOnly.length * 4;

    // Penalize obvious date/time/voltage patterns (e.g. 12/04/2026, 220V, 60Hz, 12V)
    if (/^\d{1,2}[\/.]\d{1,2}[\/.]\d{2,4}$/.test(tok)) score -= 80;
    if (/^\d{2,3}(v|vac|vdc|hz|w|a|ma|kg|mm|cm)$/i.test(tok)) score -= 70;
    if (digitsOnly.length <= 2 && !/^\d{1,2}$/.test(tok)) score -= 25;

    return { tok, digitsLen: digitsOnly.length, score };
  });

  scored.sort((a, b) => b.score - a.score || b.digitsLen - a.digitsLen);

  // If the top candidate has a strong RG score (>= 65), return that clean RG directly
  if (scored[0] && scored[0].score >= 65) {
    return scored[0].tok;
  }

  // Otherwise return useful digit-containing tokens joined (keeping words with numbers, dropping pure words)
  const useful = scored.filter((s) => s.score > 0).map((s) => s.tok);
  return (useful.length > 0 ? useful : tokensWithDigits).slice(0, 4).join(' ');
}
