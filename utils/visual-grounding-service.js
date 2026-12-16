const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { runFFmpeg, getMediaDuration } = require('./ffmpeg');
const { Logger } = require('./logger');

const clamp = (value, min, max, fallback) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Number(Math.max(min, Math.min(max, num)).toFixed(3));
};

class VisualGroundingService {
  constructor(credentials = {}, options = {}) {
    this.logger = options.logger || new Logger('VisualGrounding');
    const resolved = credentials?.credentials || credentials || {};
    const key = options.apiKey || resolved.gemini?.apiKey || process.env.GEMINI_API_KEY;
    this.model = options.model || process.env.GEMINI_VISION_MODEL || 'gemini-flash-lite-latest';
    this.fallbackModels = [
      this.model,
      'gemini-flash-lite-latest',
      'gemini-3.5-flash-lite',
      'gemini-2.0-flash'
    ].filter((model, index, list) => model && list.indexOf(model) === index);
    if (options.gemini) {
      this.gemini = options.gemini;
    } else if (key) {
      try {
        const { GoogleGenAI } = require('@google/genai');
        this.gemini = new GoogleGenAI({ apiKey: key });
      } catch (error) {
        this.logger.warn(`Could not initialize Gemini Vision: ${error.message}`);
      }
    }
  }

  isAvailable() {
    return Boolean(this.gemini);
  }

  async extractSampleFrame(videoPath) {
    let sampleTime = 1.0;
    try {
      const dur = await getMediaDuration(videoPath);
      if (Number.isFinite(dur) && dur > 0.4) sampleTime = Math.min(dur * 0.45, dur - 0.1);
    } catch (_err) { /* default to 1.0s */ }

    const framePath = path.join(os.tmpdir(), `vg_frame_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`);
    await runFFmpeg(['-y', '-ss', sampleTime.toFixed(2), '-i', videoPath, '-frames:v', '1', '-q:v', '3', framePath]);
    return framePath;
  }

  async generateVisionJson(assetPath, assetType, prompt) {
    let imagePath = assetPath;
    let tempFrame = null;
    try {
      if (assetType === 'video') {
        tempFrame = await this.extractSampleFrame(assetPath);
        imagePath = tempFrame;
      }

      const ext = path.extname(imagePath).toLowerCase();
      const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const data = (await fsp.readFile(imagePath)).toString('base64');

      let response = null;
      let lastError = null;
      for (const candidateModel of this.fallbackModels || [this.model]) {
        try {
          response = await this.gemini.models.generateContent({
            model: candidateModel,
            contents: [
              {
                role: 'user',
                parts: [
                  { inlineData: { mimeType, data } },
                  { text: prompt }
                ]
              }
            ]
          });
          if (candidateModel !== this.model) {
            this.logger.info(`Visual grounding succeeded with fallback model ${candidateModel}`);
          }
          break;
        } catch (modelErr) {
          lastError = modelErr;
          const msg = String(modelErr?.message || '');
          if (msg.includes('404') || msg.includes('not found') || msg.includes('NOT_FOUND') || msg.includes('429')) {
            continue;
          }
          throw modelErr;
        }
      }
      if (!response) {
        throw lastError || new Error('Gemini Vision grounding failed across all candidate models');
      }

      const rawText = response.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
      const match = cleaned.match(/\{[\s\S]*\}/);
      return JSON.parse(match ? match[0] : cleaned);
    } finally {
      if (tempFrame) await fsp.unlink(tempFrame).catch(() => {});
    }
  }

  async groundCallouts({
    assetPath,
    assetType = 'image',
    callouts = [],
    sceneLabel = '',
    scriptText = ''
  } = {}) {
    if (!Array.isArray(callouts) || callouts.length === 0) {
      return { callouts: [], missingLabels: [], verified: true };
    }
    if (!this.isAvailable() || !assetPath || !fs.existsSync(assetPath)) {
      return { callouts, missingLabels: [], verified: false };
    }

    try {
      const targets = callouts.map((c, index) => ({
        index,
        label: c.label,
        endLabel: c.endLabel || null,
        style: c.style || 'bracket-pointer'
      }));

      const prompt = `You are inspecting a frame for an educational YouTube video ("${sceneLabel}").
Narration: "${scriptText}"
Target HUD callout objects to locate in this exact image:
${JSON.stringify(targets, null, 2)}

For EACH target, check strictly whether that real physical object/phenomenon is clearly visible in the image (do NOT say found:true if it is missing or if only a bunny character/empty background is visible).
If found=true, return normalized coordinates (0.0 to 1.0 from top-left):
- anchor: exact center point ON the target object (x in 0.08..0.92, y in 0.10..0.72).
- labelPos: clean open background spot to place the label badge (x in 0.16..0.84, y in 0.10..0.62, away from any character face and away from the bottom 30% subtitle zone). For "connector" style, anchor is the first object ("label") and labelPos is the second object ("endLabel").

Return ONLY valid JSON:
{
  "results": [
    {
      "index": 0,
      "label": "exact label",
      "found": true,
      "reason": "brief explanation",
      "anchor": { "x": 0.48, "y": 0.54 },
      "labelPos": { "x": 0.70, "y": 0.25 }
    }
  ]
}`;

      const parsed = await this.generateVisionJson(assetPath, assetType, prompt);
      const results = Array.isArray(parsed?.results) ? parsed.results : [];

      const grounded = [];
      const missingLabels = [];
      for (let i = 0; i < callouts.length; i++) {
        const orig = callouts[i];
        const hit = results.find(r => Number(r.index) === i) || results.find(r => String(r.label || '').toLowerCase() === String(orig.label || '').toLowerCase());
        if (!hit) {
          grounded.push(orig);
          continue;
        }
        if (hit.found === true) {
          grounded.push({
            ...orig,
            grounded: true,
            anchor: {
              x: clamp(hit.anchor?.x, 0.08, 0.92, orig.anchor?.x ?? 0.45),
              y: clamp(hit.anchor?.y, 0.10, 0.72, orig.anchor?.y ?? 0.45)
            },
            labelPos: {
              x: clamp(hit.labelPos?.x, 0.16, 0.84, orig.labelPos?.x ?? 0.65),
              y: clamp(hit.labelPos?.y, 0.10, 0.62, orig.labelPos?.y ?? 0.26)
            }
          });
        } else {
          missingLabels.push({
            label: orig.label,
            reason: hit.reason || 'Object not visible in frame'
          });
        }
      }

      return { callouts: grounded, missingLabels, verified: true };
    } catch (error) {
      this.logger.warn(`Vision grounding failed (${error.message}); keeping existing callouts.`);
      return { callouts, missingLabels: [], verified: false };
    }
  }

  async auditSceneVisual({
    assetPath,
    assetType = 'image',
    prompt = '',
    sceneLabel = '',
    scriptText = '',
    topic = ''
  } = {}) {
    if (!this.isAvailable() || !assetPath || !fs.existsSync(assetPath)) {
      return { passed: true, reason: null, improvedPrompt: null, verified: false };
    }
    try {
      const reviewPrompt = `You are a visual quality director for a documentary video about "${topic || sceneLabel}".
Scene chapter: "${sceneLabel}"
Spoken narration: "${String(scriptText || '').slice(0, 500)}"
Intended prompt: "${String(prompt || '').slice(0, 400)}"

Inspect this generated image strictly and check:
1. Does the image clearly show the specific named physical product, silhouette, invention, or brand context from the chapter (for example, a fluted hourglass contour soda bottle rather than a spherical dome or generic crate when contour bottle/packaging is described)?
2. Is the hero subject prominently visible without being blocked by an oversized mascot or replaced by unrelated clutter?
3. Is the image free of distracting garbled gibberish letters, fake news tickers, or broken calendars? Note: clean, accurately spelled brand logos requested by the topic/prompt (such as a crisp "Coca-Cola" emblem on a bottle or plaque) ARE ALLOWED and desired — only reject misspelled/garbled text.

Return ONLY valid JSON:
{
  "passed": true or false,
  "reason": "short concrete explanation of any mismatch",
  "improvedPrompt": "if passed is false, write a crisp 1-sentence hero-object image prompt showing the exact signature silhouette/subject prominently with a small side observer and zero dense paperwork or gibberish text; otherwise null"
}`;
      const parsed = await this.generateVisionJson(assetPath, assetType, reviewPrompt);
      const passed = parsed?.passed !== false;
      return {
        passed,
        reason: parsed?.reason ? String(parsed.reason).trim() : null,
        improvedPrompt: !passed && parsed?.improvedPrompt ? String(parsed.improvedPrompt).trim() : null,
        verified: true
      };
    } catch (error) {
      this.logger.warn(`Scene visual audit skipped (${error.message})`);
      return { passed: true, reason: null, improvedPrompt: null, verified: false };
    }
  }
}

module.exports = { VisualGroundingService };

