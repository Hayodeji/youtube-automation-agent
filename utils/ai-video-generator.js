const OpenAI = require('openai');
const Replicate = require('replicate');
const fs = require('fs').promises;
const path = require('path');
const axios = require('axios');
const sharp = require('sharp');
const { Logger } = require('./logger');
const { runFFmpeg, getMediaDuration, checkFFmpeg, ffmpegInstallHint, sanitizeTtsPcmBuffer } = require('./ffmpeg');
const { MediaGenerationService } = require('./media-generation-service');
const { planScriptVisuals } = require('./editorial/visual-planner');
const { escapeHtml, graphicStyles, renderGraphicSlide } = require('./editorial/graphic-templates');
const { resolveVoiceProfile, prepareNarrationForTTS } = require('./editorial/voice-profile');
const { buildCaptions, withBeatCaptions, captionStyles, captionHtml, labelHtml } = require('./editorial/caption-builder');

const OPENAI_IMAGE_MODEL = 'gpt-image-2';

// Turns an image provider SDK error into one readable line that leads with the
// fix when the cause is recognisable. @google/genai puts the raw JSON error
// body in error.message, which is unreadable on a console.
function describeImageProviderError(provider, model, error) {
  const raw = String(error?.message || error || 'Unknown error');
  let status = Number(error?.status) || null;
  let code = String(error?.code || '');
  let detail = raw;
  try {
    const body = JSON.parse(raw.slice(raw.indexOf('{')));
    if (body?.error) {
      status = status || Number(body.error.code) || null;
      code = body.error.status || code;
      detail = body.error.message || raw;
    }
  } catch (_error) { /* not a JSON error body */ }

  const text = `${code} ${detail}`;
  let fix = null;
  if (provider === 'Gemini') {
    if (/limit:\s*0\b/i.test(text) || (status === 429 && /free.?tier/i.test(text))) {
      fix = `this key has no quota for ${model}. Gemini image models are not on the free tier: turn on billing for the Google Cloud project that owns this API key (AI Studio → API keys → Set up billing). A paid account does not help if the key belongs to a different project.`;
    } else if (status === 429 || /RESOURCE_EXHAUSTED/i.test(code)) {
      fix = 'Gemini rate-limited this key. Wait a minute and retry, or raise the project quota.';
    } else if (/API key not valid|API key expired|API_KEY_INVALID/i.test(text)) {
      fix = 'the Gemini API key was rejected. Create a new key in Google AI Studio and save it in Settings.';
    } else if (/location is not supported|user location/i.test(text)) {
      fix = 'Gemini image generation is not available in your region for this key.';
    } else if (status === 404 || /NOT_FOUND|not supported for generateContent/i.test(text)) {
      fix = `${model} is not available to this key. Set GEMINI_IMAGE_MODEL to an image model your key can use (for example gemini-3.1-flash-image).`;
    } else if (status === 403 || /PERMISSION_DENIED|SERVICE_DISABLED/i.test(text)) {
      fix = "this key's Google Cloud project cannot call the Gemini API. Enable the Generative Language API for that project, or create the key in Google AI Studio.";
    }
  } else if (provider === 'OpenAI') {
    if (status === 401 || /invalid_api_key|Incorrect API key/i.test(text)) {
      fix = 'the OpenAI API key was rejected. Check the key in Settings.';
    } else if (/insufficient_quota|billing/i.test(text)) {
      fix = 'the OpenAI account has no remaining credit. Add billing at platform.openai.com.';
    } else if (status === 403 && /verif/i.test(text)) {
      fix = `${model} requires a verified OpenAI organization (platform.openai.com → Settings → Organization → Verify).`;
    } else if (status === 429) {
      fix = 'OpenAI rate-limited this key. Wait a minute and retry.';
    }
  }

  const label = [status, code && code !== String(status) ? code : null].filter(Boolean).join(' ');
  const summary = `${provider} image generation (${model}) failed${label ? ` [${label}]` : ''}.`;
  const shortDetail = detail.replace(/\s+/g, ' ').trim().slice(0, 220);
  return fix ? `${summary} Fix: ${fix} Details: ${shortDetail}` : `${summary} ${shortDetail}`;
}

class AIVideoGenerator {
  constructor(credentials, options = {}) {
    this.logger = new Logger('AIVideoGenerator');
    const resolvedCredentials = credentials?.credentials || credentials || {};
    this.db = options.db || null;
    this.getMediaDuration = options.getMediaDuration || getMediaDuration;
    this.lastVideoResult = null;
    this.lastNarrationResult = null;
    this.lastCloudflareImageAt = 0;
    this.voiceProfileId = options.voiceProfileId || null;
    this.editorialNarration = Boolean(options.editorialNarration);
    
    // Initialize AI services with graceful fallback
    const openaiKey = resolvedCredentials.openai?.apiKey || process.env.OPENAI_API_KEY;
    const replicateKey = resolvedCredentials.replicate?.apiKey || process.env.REPLICATE_API_TOKEN || process.env.REPLICATE_API_KEY;
    
    if (openaiKey) {
      this.openai = new OpenAI({ apiKey: openaiKey });
      this.logger.info('OpenAI service initialized');
    } else {
      this.logger.warn('OpenAI API key not found - AI features will be simulated');
    }
    
    if (replicateKey) {
      this.replicate = new Replicate({ auth: replicateKey });
      this.logger.info('Replicate service initialized');
    } else {
      this.logger.warn('Replicate API key not found - advanced video generation unavailable');
    }

    // Gemini media generation (images + native TTS) — free-tier alternative to OpenAI
    const geminiKey = resolvedCredentials.gemini?.apiKey || process.env.GEMINI_API_KEY;
    if (geminiKey) {
      try {
        const { GoogleGenAI } = require('@google/genai');
        this.gemini = new GoogleGenAI({ apiKey: geminiKey });
        this.logger.info('Gemini media service initialized (images + TTS)');
      } catch (error) {
        this.logger.warn('Failed to initialize Gemini media service:', error.message);
      }
    }
    
    // ElevenLabs configuration
    this.elevenLabsApiKey = resolvedCredentials.elevenLabs?.apiKey || process.env.ELEVENLABS_API_KEY;
    this.elevenLabsVoiceId = resolvedCredentials.elevenLabs?.voiceId || process.env.ELEVENLABS_VOICE_ID;
    this.elevenLabsModel = process.env.ELEVENLABS_TTS_MODEL || 'eleven_v3';
    this.cloudflareAccountId = resolvedCredentials.cloudflare?.accountId || process.env.CLOUDFLARE_ACCOUNT_ID;
    this.cloudflareApiToken = resolvedCredentials.cloudflare?.apiToken || process.env.CLOUDFLARE_API_TOKEN;
    this.cloudflareImageModel = process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
    this.lastGeminiTtsAt = 0;
    
    // Azure Speech configuration
    this.azureSpeechKey = resolvedCredentials.azure?.speechKey || process.env.AZURE_SPEECH_KEY;
    this.azureSpeechRegion = resolvedCredentials.azure?.speechRegion || process.env.AZURE_SPEECH_REGION;
    this.mediaGeneration = options.mediaGeneration || (this.db
      ? new MediaGenerationService(this.db, resolvedCredentials, { logger: this.logger })
      : null);
  }

  availableVoiceProviders() {
    const available = [];
    if (this.elevenLabsApiKey && this.elevenLabsVoiceId) available.push('elevenlabs');
    if (this.openai) available.push('openai');
    if (this.gemini) available.push('gemini');
    return available;
  }

  // Blueprint step 6: narration resolves through the locked voice profile.
  // Editorial productions fail clearly when the locked voice is unavailable
  // instead of silently switching provider/voice; legacy flows keep the
  // simulation placeholder when nothing is configured.
  resolveNarrationVoice(options = {}) {
    return resolveVoiceProfile({
      voiceProfileId: options.voiceProfileId || this.voiceProfileId || undefined,
      format: options.format || null,
      provider: options.provider || null,
      availableProviders: this.availableVoiceProviders(),
      configuredVoiceIds: { elevenlabs: this.elevenLabsVoiceId },
      editorial: options.editorial ?? this.editorialNarration
    });
  }

  async generateTTSAudio(text, outputPath, options = {}) {
    this.logger.info('Generating TTS audio...');
    this.lastNarrationResult = null;
    let resolution = null;
    let provider = 'simulation';
    let model = null;

    const preferred = String(process.env.TTS_PROVIDER || '').trim().toLowerCase();
    const candidates = [];
    if (this.elevenLabsApiKey && this.elevenLabsVoiceId) {
      candidates.push({
        provider: 'elevenlabs',
        model: this.elevenLabsModel,
        run: () => this.generateElevenLabsTTS(text, outputPath)
      });
    }
    if (this.openai) {
      candidates.push({
        provider: 'openai',
        model: 'gpt-4o-mini-tts',
        run: () => this.generateOpenAITTS(text, outputPath)
      });
    }
    if (this.gemini) {
      candidates.push({
        provider: 'gemini',
        model: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
        run: () => this.generateGeminiTTS(text, outputPath)
      });
    }
    if (process.env.ENABLE_EDGE_TTS !== 'false') {
      candidates.push({
        provider: 'edge-tts',
        model: process.env.EDGE_TTS_VOICE || 'en-US-ChristopherNeural',
        run: async () => {
          const { AudioMasterService } = require('./audio-master-service');
          const svc = new AudioMasterService({ logger: this.logger });
          await svc.synthesizeEdgeTts({
            text,
            outAudioPath: outputPath,
            voice: process.env.EDGE_TTS_VOICE || 'en-US-ChristopherNeural'
          });
          return outputPath;
        }
      });
    }
    if (preferred) {
      candidates.sort((a, b) => (a.provider === preferred ? -1 : b.provider === preferred ? 1 : 0));
    }

    try {
      const editorial = options.editorial ?? this.editorialNarration;
      let generatedPath = null;
      if (editorial) {
      resolution = this.resolveNarrationVoice(options);
      provider = resolution.provider;
      model = resolution.model;
      const spokenText = prepareNarrationForTTS(text, resolution.voiceProfileId);
      if (provider === 'elevenlabs') {
        generatedPath = await this.generateElevenLabsTTS(spokenText, outputPath, resolution);
      } else if (provider === 'openai') {
        generatedPath = await this.generateOpenAITTS(spokenText, outputPath, resolution);
      } else if (provider === 'gemini') {
        generatedPath = await this.generateGeminiTTS(spokenText, outputPath, resolution);
      } else {
        generatedPath = await this.simulateTTSGeneration(spokenText, outputPath);
      }
      } else {
      const errors = [];

      for (const candidate of candidates) {
        try {
          provider = candidate.provider;
          model = candidate.model;
          const result = await candidate.run();
          if (typeof result === 'object' && result?.path) {
            generatedPath = result.path;
            model = result.model || model;
          } else {
            generatedPath = result;
          }
          break;
        } catch (err) {
          const msg = err?.message || String(err);
          errors.push(`${candidate.provider}: ${msg}`);
          this.logger.warn(`TTS provider ${candidate.provider} failed (${msg}); trying next fallback...`);
        }
      }

      if (!generatedPath) {
        if (candidates.length && errors.length) {
          throw new Error(errors.join(' | '));
        }
        provider = 'simulation';
        model = null;
        generatedPath = await this.simulateTTSGeneration(text, outputPath);
      }
      }

      const usable = await this.isUsableAudioFile(generatedPath);
      this.lastNarrationResult = {
        status: usable ? 'ready' : 'unavailable',
        path: generatedPath,
        provider,
        model,
        voiceProfileId: resolution?.voiceProfileId || this.voiceProfileId || null,
        voiceId: resolution?.voiceId || null,
        language: resolution?.language || null,
        externalTaskId: null,
        generatedAt: new Date().toISOString(),
        simulated: !usable,
        cost: { provider, amount: null, currency: null, invoiceRequired: provider !== 'simulation' }
      };
      return generatedPath;
    } catch (error) {
      this.lastNarrationResult = {
        status: 'failed', path: null, provider, model,
        voiceProfileId: resolution?.voiceProfileId || this.voiceProfileId || null,
        voiceId: resolution?.voiceId || null,
        externalTaskId: null,
        generatedAt: new Date().toISOString(), simulated: false, error: error.message,
        errorCode: error.code || null,
        cost: { provider, amount: null, currency: null, invoiceRequired: provider !== 'simulation' }
      };
      this.logger.error('TTS generation failed:', error);
      throw error;
    }
  }

  async generateElevenLabsTTS(text, outputPath, resolution = null) {
    const voiceId = resolution?.voiceId || this.elevenLabsVoiceId;
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`;
    
    const data = {
      text: text,
      model_id: resolution?.model || this.elevenLabsModel,
      voice_settings: {
        stability: resolution?.settings?.stability ?? 0.55,
        similarity_boost: resolution?.settings?.similarityBoost ?? 0.8,
        style: resolution?.settings?.style ?? 0.0,
        use_speaker_boost: resolution?.settings?.speakerBoost ?? true
      }
    };

    const response = await axios({
      method: 'POST',
      url: url,
      data: data,
      headers: {
        'Accept': 'audio/mpeg',
        'Content-Type': 'application/json',
        'xi-api-key': this.elevenLabsApiKey
      },
      responseType: 'stream'
    });

    const writer = require('fs').createWriteStream(outputPath);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on('finish', () => {
        this.logger.info('ElevenLabs TTS generation complete');
        resolve(outputPath);
      });
      writer.on('error', reject);
    });
  }

  async generateOpenAITTS(text, outputPath, resolution = null) {
    const response = await this.openai.audio.speech.create({
      model: resolution?.model || 'gpt-4o-mini-tts',
      voice: resolution?.voiceId || 'coral',
      input: text,
      speed: resolution?.settings?.rate ?? 1.0
    });

    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.writeFile(outputPath, buffer);

    this.logger.info('OpenAI TTS generation complete');
    return outputPath;
  }

  async generateGeminiTTS(text, outputPath, resolution = null) {
    // Editorial: locked voice/model only. Legacy: development model
    // fallback chain, env voice and rate limiting preserved.
    const models = resolution ? [resolution.model || 'gemini-3.8-flash-tts'] : [...new Set([
      process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
      'gemini-3.8-flash-lite-tts',
      'gemini-2.5-flash-preview-tts',
      'gemini-2.5-pro-preview-tts'
    ])];
    const voiceName = resolution?.voiceId || process.env.GEMINI_TTS_VOICE || 'Puck';
    const minIntervalMs = Number(process.env.GEMINI_TTS_MIN_INTERVAL_MS ?? 21000);
    const elapsed = Date.now() - this.lastGeminiTtsAt;
    if (this.lastGeminiTtsAt > 0 && minIntervalMs > 0 && elapsed < minIntervalMs) {
      await new Promise(resolve => setTimeout(resolve, minIntervalMs - elapsed));
    }

    let audioData = null;
    let usedModel = models[0];
    let lastError = null;
    for (const model of models) {
      try {
        this.lastGeminiTtsAt = Date.now();
        const response = await this.gemini.models.generateContent({
          model,
          contents: [{ parts: [{ text }] }],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName }
              }
            }
          }
        });
        audioData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (audioData) {
          usedModel = model;
          break;
        }
      } catch (err) {
        lastError = err;
        this.logger.warn(`Gemini TTS model ${model} failed: ${err?.message?.slice(0, 120)}`);
      }
    }

    if (!audioData) {
      throw new Error(lastError?.message || 'Gemini TTS returned no audio data');
    }

    // Gemini returns raw PCM (24kHz, mono, 16-bit); sanitize boundary bursts/clicks then encode via FFmpeg
    const pcmPath = outputPath + '.pcm';
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const rawPcm = Buffer.from(audioData, 'base64');
    const cleanPcm = sanitizeTtsPcmBuffer(rawPcm, 24000);
    await fs.writeFile(pcmPath, cleanPcm);
    await runFFmpeg(['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', pcmPath, outputPath]);
    await fs.unlink(pcmPath).catch(() => {});

    this.logger.info(`Gemini TTS generation complete (${usedModel}, ${voiceName})`);
    return outputPath;
  }

  hasCloudflareImage() {
    return Boolean(this.cloudflareAccountId && this.cloudflareApiToken);
  }

  async generateVisualAssets(prompt, style = "ethereal", count = 1, options = {}) {
    this.logger.info(`Generating ${count} visual assets with style: ${style}`);

    try {
      if (!this.openai && !this.gemini && !this.hasCloudflareImage()) {
        return await this.simulateVisualAssets(prompt, style, count);
      }

      const aspectRatio = options.aspectRatio === '9:16' ? '9:16' : '16:9';
      const enhancedPrompt = this.enhanceVisualPrompt(prompt, style, aspectRatio, options.rawPrompt === true);
      const localPaths = [];

      for (let i = 0; i < count; i++) {
        const imagePath = path.join(__dirname, '..', 'data', 'assets', `visual_${Date.now()}_${i}.png`);
        await this.generateImage(enhancedPrompt, imagePath, { aspectRatio });
        localPaths.push(imagePath);
      }

      this.logger.info(`Generated ${localPaths.length} visual assets`);
      return localPaths;
    } catch (error) {
      this.logger.error('Visual asset generation failed:', error);
      return await this.simulateVisualAssets(prompt, style, count);
    }
  }

  async generateImage(prompt, imagePath, options = {}) {
    await fs.mkdir(path.dirname(imagePath), { recursive: true });
    const aspectRatio = options.aspectRatio === '9:16' ? '9:16' : '16:9';

    const providers = [];
    if (this.openai) {
      providers.push({ name: 'OpenAI', model: OPENAI_IMAGE_MODEL, run: () => this.generateOpenAIImage(prompt, imagePath, { aspectRatio }) });
    }
    if (this.gemini) {
      providers.push({ name: 'Gemini', model: this.geminiImageModel(), run: () => this.generateGeminiImage(prompt, imagePath, { aspectRatio }) });
    }
    if (this.hasCloudflareImage()) {
      providers.push({ name: 'Cloudflare', model: this.cloudflareImageModel, run: () => this.generateCloudflareImage(prompt, imagePath, { aspectRatio }) });
    }
    const preferred = String(process.env.IMAGE_PROVIDER || '').trim().toLowerCase();
    if (preferred) {
      providers.sort((a, b) => (a.name.toLowerCase() === preferred ? -1 : b.name.toLowerCase() === preferred ? 1 : 0));
    }
    if (!providers.length) {
      throw new Error('No image generation provider configured');
    }

    // Try every configured provider before giving up, so a broken OpenAI/Gemini key
    // does not hide a working Cloudflare or fallback key.
    const failures = [];
    for (const [index, provider] of providers.entries()) {
      try {
        return await provider.run();
      } catch (error) {
        const description = describeImageProviderError(provider.name, provider.model, error);
        failures.push(description);
        if (index < providers.length - 1) {
          this.logger.warn(`${description} Trying ${providers[index + 1].name} instead.`);
        }
      }
    }

    const error = new Error(failures.join(' | '));
    error.providerFailures = failures;
    throw error;
  }

  geminiImageModel() {
    return process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image';
  }

  async generateOpenAIImage(prompt, imagePath, options = {}) {
    const size = options.aspectRatio === '9:16' ? '1024x1536' : '1536x1024';
    const response = await this.openai.images.generate({
      model: OPENAI_IMAGE_MODEL,
      prompt: prompt,
      n: 1,
      size,
      quality: "high",
    });

    if (response.data[0].b64_json) {
      const buffer = Buffer.from(response.data[0].b64_json, 'base64');
      await fs.writeFile(imagePath, buffer);
    } else {
      await this.downloadImage(response.data[0].url, imagePath);
    }

    return imagePath;
  }

  async generateCloudflareImage(prompt, imagePath, options = {}) {
    const isVertical = options.aspectRatio === '9:16';
    const targetWidth = isVertical ? 1080 : 1920;
    const targetHeight = isVertical ? 1920 : 1080;
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.cloudflareAccountId)}/ai/run/${this.cloudflareImageModel}`;

    const body = this.cloudflareImageModel.includes('flux-1-schnell')
      ? { prompt, steps: 6 }
      : { prompt, num_steps: 6, width: isVertical ? 768 : 1344, height: isVertical ? 1344 : 768 };

    const minCfGapMs = Number(process.env.CLOUDFLARE_IMAGE_MIN_INTERVAL_MS ?? 2000);
    const cfElapsed = Date.now() - (this.lastCloudflareImageAt || 0);
    if (this.lastCloudflareImageAt > 0 && minCfGapMs > 0 && cfElapsed < minCfGapMs) {
      await new Promise(resolve => setTimeout(resolve, minCfGapMs - cfElapsed));
    }

    let response;
    const backoffMs = [5000, 15000, 30000, 50000];
    for (let cfAttempt = 0; cfAttempt <= backoffMs.length; cfAttempt++) {
      try {
        this.lastCloudflareImageAt = Date.now();
        response = await axios.post(
          url,
          body,
          {
            headers: {
              Authorization: `Bearer ${this.cloudflareApiToken}`,
              'Content-Type': 'application/json'
            },
            responseType: 'arraybuffer',
            timeout: 60000
          }
        );
        break;
      } catch (cfErr) {
        const status = cfErr?.response?.status;
        const transientCode = ['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EAI_AGAIN'].includes(cfErr?.code);
        const retryable = status === 429 || (status >= 500 && status < 600) || transientCode;
        if (cfAttempt < backoffMs.length && retryable) {
          const retryAfterSec = Number(cfErr?.response?.headers?.['retry-after']);
          const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(90000, Math.max(backoffMs[cfAttempt], retryAfterSec * 1000))
            : backoffMs[cfAttempt];
          const reason = status ? `HTTP ${status}` : (cfErr?.code || 'network error');
          this.logger.warn(`Cloudflare image error (${reason}); waiting ${Math.round(waitMs / 1000)}s for reset (attempt ${cfAttempt + 1}/${backoffMs.length})...`);
          await new Promise(resolve => setTimeout(resolve, waitMs));
          continue;
        }
        throw cfErr;
      }
    }

    const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
    let imageBuffer;
    if (contentType.includes('application/json')) {
      const payload = JSON.parse(Buffer.from(response.data).toString('utf8'));
      if (payload?.success === false) {
        const msg = (payload.errors || []).map(e => e.message).filter(Boolean).join('; ') || 'Cloudflare Workers AI request failed';
        throw new Error(msg);
      }
      const b64 = payload?.result?.image;
      if (!b64) throw new Error('Cloudflare Workers AI returned no image payload');
      imageBuffer = Buffer.from(b64, 'base64');
    } else {
      imageBuffer = Buffer.from(response.data);
    }

    const metadata = await sharp(imageBuffer, { failOn: 'error' }).metadata();
    if (!metadata.width || !metadata.height) {
      throw new Error('Cloudflare Workers AI returned an invalid image asset');
    }

    const extension = path.extname(imagePath).toLowerCase();
    const pipeline = sharp(imageBuffer, { failOn: 'error' }).resize(targetWidth, targetHeight, { fit: 'cover' });
    if (extension === '.jpg' || extension === '.jpeg') {
      await pipeline.jpeg({ quality: 92 }).toFile(imagePath);
    } else if (extension === '.webp') {
      await pipeline.webp({ quality: 92 }).toFile(imagePath);
    } else {
      await pipeline.png().toFile(imagePath);
    }
    return imagePath;
  }

  async generateGeminiImage(prompt, imagePath, options = {}) {
    const model = this.geminiImageModel();
    const aspectRatio = options.aspectRatio === '9:16' ? '9:16' : '16:9';

    const response = await this.gemini.models.generateContent({
      model,
      contents: prompt,
      config: {
        responseModalities: ['IMAGE'],
        imageConfig: {
          aspectRatio,
          imageSize: '1K'
        }
      }
    });

    const parts = response.candidates?.[0]?.content?.parts || [];
    const imageParts = parts.filter(part =>
      part.inlineData?.data && (!part.inlineData.mimeType || part.inlineData.mimeType.startsWith('image/'))
    );
    const renderedImages = imageParts.filter(part => part.thought !== true);
    const imagePart = (renderedImages.length ? renderedImages : imageParts).at(-1);
    if (!imagePart) {
      throw new Error('Gemini image generation returned no image data');
    }

    const imageBuffer = Buffer.from(imagePart.inlineData.data, 'base64');
    const metadata = await sharp(imageBuffer, { failOn: 'error' }).metadata();
    if (!metadata.width || !metadata.height) {
      throw new Error('Gemini image generation returned an invalid image asset');
    }

    const extension = path.extname(imagePath).toLowerCase();
    const output = sharp(imageBuffer, { failOn: 'error' });
    if (extension === '.jpg' || extension === '.jpeg') {
      await output.jpeg({ quality: 92 }).toFile(imagePath);
    } else if (extension === '.webp') {
      await output.webp({ quality: 92 }).toFile(imagePath);
    } else {
      await output.png().toFile(imagePath);
    }
    return imagePath;
  }

  enhanceVisualPrompt(prompt, style, aspectRatio = '16:9', rawPrompt = false) {
    const styleEnhancements = {
      ethereal: "ethereal, dreamy, mystical, soft lighting, floating particles, cosmic background",
      modern: "modern, clean, minimalist, professional, sleek design, contemporary",
      animated: "animated style, cartoon, vibrant colors, expressive, dynamic",
      cinematic: "cinematic lighting, dramatic, movie poster style, high contrast",
      abstract: "abstract art, geometric shapes, gradient colors, artistic composition"
    };

    const framing = aspectRatio === '9:16'
      ? '9:16 vertical portrait framing, clear centerpiece hero subject geometry, clean composition without random gibberish letters, dense small-print documents, fake news tickers, or watermarks'
      : '16:9 aspect ratio, clear centerpiece hero subject geometry, clean composition without random gibberish letters, dense small-print documents, fake news tickers, or watermarks';
    const bunnyCanon = /\bbunny\b/i.test(prompt)
      ? ', consistent recurring Bunny Explorer mascot (warm sandy-brown fur, soft cream belly, tall upright ears, expressive amber-brown eyes, olive knit explorer jacket with brass button)'
      : '';
    if (rawPrompt) {
      return `${prompt}${bunnyCanon}, rich detailed 3D Pixar-style cinematic scene, ${framing}`;
    }
    const normalizedStyle = String(style || '').trim().toLowerCase();
    const enhancement = styleEnhancements[normalizedStyle] || String(style || '').trim() || styleEnhancements.ethereal;
    return `${prompt}${bunnyCanon}, ${enhancement}, high quality, ${framing}, digital art`;
  }

  async downloadImage(url, outputPath) {
    const response = await axios({
      method: 'GET',
      url: url,
      responseType: 'stream'
    });

    const writer = require('fs').createWriteStream(outputPath);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
    });
  }

  async generateVideo(script, visualAssets, audioPath, outputPath, options = {}) {
    this.logger.info('Generating video from assets...');
    this.lastVideoResult = null;
    try {
      if (this.mediaGeneration && options.productionId) {
        const generated = await this.mediaGeneration.generateClips({
          jobId: options.jobId || null,
          productionId: options.productionId,
          script,
          visualAssets,
          outputDir: path.dirname(outputPath)
        });
        if (generated.clips.length) {
          const produced = await this.generateHybridVideo(
            generated.clips,
            visualAssets,
            audioPath,
            outputPath,
            options.estimatedDuration || this.calculateScriptDuration(script)
          );
          this.lastVideoResult = {
            requestedProvider: generated.requestedProvider,
            actualProvider: generated.actualProvider,
            model: generated.model,
            mode: generated.settings.mode,
            generatedSeconds: generated.clips.reduce((total, clip) => total + clip.duration, 0),
            tasks: generated.clips.map(clip => ({ scene: clip.index, taskId: clip.taskId, provider: clip.provider, model: clip.model })),
            scenes: generated.clips.map(clip => ({
              index: clip.index, label: clip.label, prompt: clip.prompt, duration: clip.duration,
              path: clip.path, taskId: clip.taskId, provider: clip.provider, model: clip.model
            }))
          };
          return produced;
        }
      }

      const produced = await this.generateSlideshowVideo(script, visualAssets, audioPath, outputPath);
      this.lastVideoResult = { requestedProvider: 'slideshow', actualProvider: 'slideshow', model: 'local-ffmpeg', mode: 'slideshow', generatedSeconds: 0, tasks: [], scenes: [] };
      return produced;
    } catch (error) {
      // The Logger's console line only shows the message string, so put the real
      // reason inline. Previously the stack alone went to the file transport and
      // the console printed "Video generation failed:" with no detail.
      const reason = error && error.message ? error.message : String(error);
      this.logger.error(`Video provider generation failed; using the local slideshow: ${reason}`, error);
      try {
        const produced = await this.generateSlideshowVideo(script, visualAssets, audioPath, outputPath);
        this.lastVideoResult = {
          requestedProvider: this.lastVideoResult?.requestedProvider || 'configured-provider',
          actualProvider: 'slideshow', model: 'local-ffmpeg', mode: 'fallback', generatedSeconds: 0,
          fallbackReason: reason, tasks: [], scenes: []
        };
        return produced;
      } catch (fallbackError) {
        this.logger.error(`Local slideshow fallback failed: ${fallbackError.message}`, fallbackError);
        const produced = await this.simulateVideoGeneration(script, visualAssets, audioPath, outputPath);
        this.lastVideoResult = {
          requestedProvider: 'configured-provider', actualProvider: 'simulation', model: null,
          mode: 'simulation', generatedSeconds: 0, fallbackReason: `${reason}; ${fallbackError.message}`, tasks: [], scenes: []
        };
        return produced;
      }
    }
  }

  async generateHybridVideo(clips, visualAssets, audioPath, outputPath, totalDuration) {
    if (!(await checkFFmpeg())) throw new Error(ffmpegInstallHint());
    const validImages = await this.filterLocalImageAssets(visualAssets);
    const segments = clips.map(clip => ({ type: 'video', path: clip.path, duration: clip.duration }));
    const generatedDuration = segments.reduce((sum, item) => sum + item.duration, 0);
    const remaining = Math.max(0, this.parseDurationSeconds(totalDuration) - generatedDuration);
    if (remaining && validImages.length) {
      const perImage = Math.max(2, remaining / validImages.length);
      for (const imagePath of validImages) segments.push({ type: 'image', path: imagePath, duration: perImage });
    }
    if (!segments.length) throw new Error('No usable provider clips or still images were generated');

    const visualPath = outputPath.replace(/\.mp4$/i, '_hybrid_visual.mp4');
    await this.renderMediaTimeline(segments, visualPath);
    await this.addAudioToVideo(visualPath, audioPath, outputPath, { loopVideo: true });
    await fs.unlink(visualPath).catch(() => {});
    return outputPath;
  }

  async renderMediaTimeline(segments, outputPath) {
    const args = ['-y'];
    for (const segment of segments) {
      const duration = Number(segment.duration).toFixed(2);
      if (segment.type === 'image') args.push('-loop', '1', '-t', duration, '-framerate', '30', '-i', segment.path);
      // Loop short clips to fill their slot, but bound the input: an unbounded
      // -stream_loop keeps FFmpeg decoding long after trim has what it needs.
      else args.push('-stream_loop', '-1', '-t', duration, '-i', segment.path);
    }
    const filters = segments.map((segment, index) =>
      `[${index}:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black,fps=30,format=yuv420p,trim=duration=${Number(segment.duration).toFixed(2)},setpts=PTS-STARTPTS[v${index}]`
    );
    filters.push(`${segments.map((_, index) => `[v${index}]`).join('')}concat=n=${segments.length}:v=1:a=0[vout]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outputPath);
    await runFFmpeg(args);
    return outputPath;
  }

  async filterLocalImageAssets(visualAssets = []) {
    const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
    const images = [];
    for (const asset of visualAssets) {
      if (typeof asset !== 'string' || !imageExtensions.has(path.extname(asset).toLowerCase())) continue;
      try {
        await fs.access(asset);
        images.push(asset);
      } catch (_error) { /* ignore missing assets */ }
    }
    return images;
  }

  parseDurationSeconds(value) {
    if (Number.isFinite(Number(value))) return Math.max(0, Number(value));
    const parts = String(value || '').split(':').map(Number);
    if (parts.length === 2 && parts.every(Number.isFinite)) return Math.max(0, parts[0] * 60 + parts[1]);
    if (parts.length === 3 && parts.every(Number.isFinite)) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
    return 0;
  }

  async generateReplicateVideo(script, visualAssets, audioPath, outputPath) {
    const output = await this.replicate.run(
      "wan-video/wan-2.7-i2v",
      {
        input: {
          image: visualAssets[0],
          prompt: script.title || "smooth cinematic motion",
          duration: 5,
          resolution: "720p"
        }
      }
    );

    // Download the generated video
    if (output && output.length > 0) {
      await this.downloadVideo(output[0], outputPath);
      
      // Add audio track
      await this.addAudioToVideo(outputPath, audioPath, outputPath);
    }

    return outputPath;
  }

  async generateSlideshowVideo(script, visualAssets, audioPath, outputPath) {
    this.logger.info('Creating slideshow video...');

    if (!(await checkFFmpeg())) {
      throw new Error(ffmpegInstallHint());
    }

    const { launchLocalChromium } = require('./readcheck-qa');
    let browser;
    try {
      browser = await launchLocalChromium();
    } catch (pwError) {
      const localImages = await this.filterLocalImageAssets(visualAssets);
      if (localImages.length > 0) {
        this.logger.warn(`Playwright Chromium unavailable (${pwError.message}); rendering direct FFmpeg timeline from ${localImages.length} image(s)...`);
        const duration = await this.resolveSlideshowDuration(script, audioPath);
        const perImage = Math.max(2, duration / localImages.length);
        const visualPath = outputPath.replace('.mp4', '_visual.mp4');
        await this.renderMediaTimeline(
          localImages.map(imgPath => ({ type: 'image', path: imgPath, duration: perImage })),
          visualPath
        );
        await this.addAudioToVideo(visualPath, audioPath, outputPath);
        await fs.unlink(visualPath).catch(() => {});
        return outputPath;
      }
      throw pwError;
    }
    const slidesDir = path.join(path.dirname(outputPath), 'slides');

    const portrait = script.storyboard?.aspectRatio === '9:16';
    const viewport = portrait ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
    try {
      const page = await browser.newPage();
      await page.setViewportSize(viewport);

      // Create HTML for slideshow (only real image files can be embedded)
      const imageAssets = await this.filterImageAssets(visualAssets);
      await page.setContent(this.createSlideshowHTML(script, imageAssets));

      // Freeze CSS transitions/animations so each still is captured fully rendered
      await page.addStyleTag({ content: '* { transition: none !important; animation: none !important; }' });
      await page.waitForTimeout(1000); // Wait for assets to load

      // Capture ONE still per slide instead of screenshotting at 30fps —
      // FFmpeg turns the stills into a crossfaded video in seconds.
      const slideCount = await page.evaluate(() => document.querySelectorAll('.slide').length);
      await fs.mkdir(slidesDir, { recursive: true });

      const stills = [];
      for (let i = 0; i < slideCount; i++) {
        await page.evaluate((index) => {
          document.querySelectorAll('.slide').forEach((slide, s) => {
            slide.classList.toggle('active', s === index);
          });
        }, i);

        const stillPath = path.join(slidesDir, `slide_${String(i).padStart(3, '0')}.png`);
        await page.screenshot({ path: stillPath });
        stills.push(stillPath);
      }

      const videoPath = outputPath.replace('.mp4', '_visual.mp4');
      const duration = await this.resolveSlideshowDuration(script, audioPath);
      await this.renderSlidesToVideo(stills, duration, videoPath, {
        ...viewport,
        durations: this.slideshowSlideDurations(script)
      });

      // Add audio
      await this.addAudioToVideo(videoPath, audioPath, outputPath);

      return outputPath;
    } finally {
      await browser.close().catch(() => {});
      await this.cleanupDirectory(slidesDir);
    }
  }

  async resolveSlideshowDuration(script, audioPath) {
    try {
      return (await this.getMediaDuration(audioPath)) + 0.5;
    } catch (error) {
      this.logger.warn(`Could not read narration duration, falling back to word-count estimate: ${error.message}`);
      return this.calculateScriptDuration(script);
    }
  }

  // Per-slide durations from planned visual beats (storyboard) so each beat
  // holds until the next planned change; null for legacy equal splits.
  slideshowSlideDurations(script) {
    if (!script.storyboard?.scenes?.length) return null;
    const { storyboard } = planScriptVisuals(script).script;
    const durations = [];
    for (const scene of storyboard.scenes) {
      scene.visualBeats.forEach((beat, index) => {
        const next = scene.visualBeats[index + 1];
        durations.push(Math.max(0.5, (next ? next.atSec : scene.endSec) - beat.atSec));
      });
    }
    return durations.length ? durations : null;
  }

  async renderSlidesToVideo(stills, totalDuration, videoPath, options = {}) {
    if (stills.length === 0) {
      throw new Error('No slides to render');
    }

    const fade = 0.5;
    const overlapDuration = fade * Math.max(0, stills.length - 1);
    // Beat durations are scaled to the resolved total so narration timing wins.
    let durations;
    if (Array.isArray(options.durations) && options.durations.length === stills.length) {
      const plannedTotal = options.durations.reduce((sum, value) => sum + value, 0) || 1;
      const scale = (totalDuration + overlapDuration) / plannedTotal;
      durations = options.durations.map(value => Math.max(0.5, value * scale));
    } else {
      const perSlide = Math.max(2, (totalDuration + overlapDuration) / stills.length);
      durations = stills.map(() => perSlide);
    }

    const args = ['-y'];
    stills.forEach((still, index) => {
      args.push('-loop', '1', '-t', durations[index].toFixed(2), '-framerate', '30', '-i', still);
    });

    if (stills.length === 1) {
      args.push('-vf', 'format=yuv420p', '-c:v', 'libx264', videoPath);
      await runFFmpeg(args);
      return videoPath;
    }

    // Chain crossfades: transition k starts fade seconds before slide k ends
    const filters = [];
    let prev = '[0:v]';
    let elapsed = durations[0];
    for (let i = 1; i < stills.length; i++) {
      const out = `[v${i}]`;
      const offset = Math.max(0, elapsed - fade * i).toFixed(2);
      filters.push(`${prev}[${i}:v]xfade=transition=fade:duration=${fade}:offset=${offset}${out}`);
      prev = out;
      elapsed += durations[i];
    }
    filters.push(`${prev}format=yuv420p[vfinal]`);

    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[vfinal]',
      '-c:v', 'libx264',
      '-r', '30',
      videoPath
    );

    await runFFmpeg(args);
    return videoPath;
  }

  async filterImageAssets(visualAssets = []) {
    const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
    const mimeTypes = {
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp'
    };
    const images = [];

    for (const asset of visualAssets) {
      if (typeof asset !== 'string' || !imageExtensions.has(path.extname(asset).toLowerCase())) {
        continue;
      }

      try {
        const imageBuffer = await fs.readFile(asset);
        const metadata = await sharp(imageBuffer, { failOn: 'error' }).metadata();
        const mimeType = mimeTypes[metadata.format];
        if (mimeType && metadata.width && metadata.height) {
          images.push(`data:${mimeType};base64,${imageBuffer.toString('base64')}`);
        }
      } catch (_error) {
        // Skip missing or invalid image files
      }
    }

    return images;
  }

  // One slide per planned visual beat: graphic-template beats render their
  // data-driven template; other beats render the scene label over its asset.
  generateBeatSlides(script, visualAssets) {
    const planned = planScriptVisuals(script).script;
    const captions = buildCaptions(planned);
    const storyboard = withBeatCaptions(planned.storyboard, captions);
    const aspectRatio = storyboard.aspectRatio || '16:9';
    const slides = [];
    storyboard.scenes.forEach((scene, sceneIndex) => {
      const asset = visualAssets.length
        ? visualAssets[Math.min(sceneIndex, visualAssets.length - 1)]
        : null;
      for (const beat of scene.visualBeats) {
        if (beat.template) {
          const graphic = renderGraphicSlide(beat.template, beat.data || {}, { aspectRatio });
          // Caption overlay inside the graphic slide; the template title
          // carries the label, captions stay a separate track below it.
          slides.push(graphic.replace(/<\/div>$/, `${captionHtml(beat.caption)}</div>`));
        } else {
          slides.push(`
        <div class="slide" data-scene="${escapeHtml(scene.sceneId)}" data-beat-type="${escapeHtml(beat.type || 'camera-move')}">
            ${asset ? `<img class="background-image" src="${asset}" /><div class="scrim"></div>` : ''}
            ${labelHtml(scene.onScreenText)}
            ${captionHtml(beat.caption)}
        </div>`);
        }
      }
    });
    return slides;
  }

  createSlideshowHTML(script, visualAssets) {
    const portrait = script.storyboard?.aspectRatio === '9:16';
    const beatSlides = script.storyboard?.scenes?.length
      ? this.generateBeatSlides(script, visualAssets)
      : null;
    return `
<!DOCTYPE html>
<html>
<head>
    <style>
        body {
            margin: 0;
            padding: 0;
            width: ${portrait ? 1080 : 1920}px;
            height: ${portrait ? 1920 : 1080}px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            font-family: 'Arial', sans-serif;
            overflow: hidden;
        }
        
        .slide {
            position: absolute;
            width: 100%;
            height: 100%;
            display: flex;
            align-items: center;
            justify-content: center;
            opacity: 0;
            transition: opacity 2s ease-in-out;
        }
        
        .slide.active {
            opacity: 1;
        }
        
        .content {
            position: relative;
            z-index: 2;
            text-align: center;
            color: white;
            max-width: 80%;
        }
        
        h1 {
            font-size: 72px;
            margin-bottom: 30px;
            text-shadow: 2px 2px 4px rgba(0,0,0,0.5);
        }
        
        h2 {
            font-size: 48px;
            margin-bottom: 20px;
            text-shadow: 2px 2px 4px rgba(0,0,0,0.5);
        }
        
        p {
            font-size: 36px;
            line-height: 1.4;
            text-shadow: 1px 1px 2px rgba(0,0,0,0.5);
        }
        
        .background-image {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            object-fit: cover;
            z-index: 0;
        }

        /* Darkens the image just enough to keep the slide text readable */
        .scrim {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: linear-gradient(180deg, rgba(0,0,0,0.15) 0%, rgba(0,0,0,0.6) 100%);
            z-index: 1;
        }

        .particles {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            overflow: hidden;
            z-index: -1;
        }
        
        .particle {
            position: absolute;
            background: rgba(255,255,255,0.8);
            border-radius: 50%;
            animation: float 6s ease-in-out infinite;
        }
        
        @keyframes float {
            0%, 100% { transform: translateY(0px); }
            50% { transform: translateY(-20px); }
        }
        ${graphicStyles()}
        ${captionStyles(portrait ? '9:16' : '16:9')}
    </style>
</head>
<body>
    <div class="particles"></div>
    
    ${beatSlides ? beatSlides.join('') : `
    <!-- Title Slide -->
    <div class="slide active">
        ${visualAssets[0] ? `<img class="background-image" src="${visualAssets[0]}" /><div class="scrim"></div>` : ''}
        <div class="content">
            <h1>${escapeHtml(script.title)}</h1>
        </div>
    </div>

    ${this.generateContentSlides(script, visualAssets).join('')}`}

    <!-- Subscribe Slide -->
    <div class="slide">
        <div class="content">
            <h2>Thanks for watching</h2>
            <p>Subscribe for more videos like this</p>
        </div>
    </div>
    
    <script>
        // Create floating particles
        function createParticles() {
            const container = document.querySelector('.particles');
            for (let i = 0; i < 20; i++) {
                const particle = document.createElement('div');
                particle.className = 'particle';
                particle.style.left = Math.random() * 100 + '%';
                particle.style.top = Math.random() * 100 + '%';
                particle.style.width = (Math.random() * 4 + 2) + 'px';
                particle.style.height = particle.style.width;
                particle.style.animationDelay = Math.random() * 6 + 's';
                container.appendChild(particle);
            }
        }
        
        let currentSlide = 0;
        const slides = document.querySelectorAll('.slide');
        
        function advanceAnimation() {
            slides[currentSlide].classList.remove('active');
            currentSlide = (currentSlide + 1) % slides.length;
            slides[currentSlide].classList.add('active');
        }
        
        window.advanceAnimation = advanceAnimation;
        createParticles();
    </script>
</body>
</html>`;
  }

  generateContentSlides(script, visualAssets) {
    const slides = [];
    
    if (script.mainContent && script.mainContent.sections) {
      script.mainContent.sections.forEach((section, index) => {
        const assetIndex = Math.min(index + 1, visualAssets.length - 1);
        
        slides.push(`
        <div class="slide">
            ${visualAssets[assetIndex] ? `<img class="background-image" src="${visualAssets[assetIndex]}" /><div class="scrim"></div>` : ''}
            <div class="content">
                <h2>${escapeHtml(section.title)}</h2>
                ${this.formatSectionContent(section)}
            </div>
        </div>`);
      });
    }
    
    return slides;
  }

  formatSectionContent(section) {
    if (section.items && Array.isArray(section.items)) {
      return section.items.slice(0, 3).map(item => 
        `<p>${escapeHtml(item.number)}. ${escapeHtml(item.title)}</p>`
      ).join('');
    }
    
    if (section.steps && Array.isArray(section.steps)) {
      return section.steps.slice(0, 3).map(step => 
        `<p>${escapeHtml(step.title)}</p>`
      ).join('');
    }
    
    // Script writers store spoken lines as an array of strings
    if (Array.isArray(section.content)) {
      return section.content
        .filter(line => typeof line === 'string' && line.trim())
        .slice(0, 3)
        .map(line => `<p>${escapeHtml(line.slice(0, 120))}${line.length > 120 ? '...' : ''}</p>`)
        .join('');
    }

    if (typeof section.content === 'string') {
      return `<p>${escapeHtml(section.content.slice(0, 200))}${section.content.length > 200 ? '...' : ''}</p>`;
    }

    return '';
  }

  calculateScriptDuration(script) {
    // Estimate duration based on word count (average 150 words per minute)
    let totalWords = 0;
    
    if (script.hook) totalWords += script.hook.text.split(' ').length;
    if (script.introduction) {
      totalWords += (script.introduction.greeting || '').split(' ').length;
      totalWords += (script.introduction.topicIntro || '').split(' ').length;
    }
    
    if (script.mainContent && script.mainContent.sections) {
      script.mainContent.sections.forEach(section => {
        if (typeof section.content === 'string') {
          totalWords += section.content.split(' ').length;
        }
        if (section.items) {
          section.items.forEach(item => {
            totalWords += (item.title + ' ' + item.description).split(' ').length;
          });
        }
        if (section.steps) {
          section.steps.forEach(step => {
            totalWords += (step.title + ' ' + step.description).split(' ').length;
          });
        }
      });
    }
    
    if (script.conclusion) {
      totalWords += script.conclusion.finalThought.split(' ').length;
    }
    
    // Convert to duration (150 words per minute)
    return Math.max(30, Math.ceil((totalWords / 150) * 60));
  }

  async addAudioToVideo(videoPath, audioPath, outputPath, options = {}) {
    const hasRealAudio = await this.isUsableAudioFile(audioPath);

    if (!hasRealAudio) {
      if (options.allowSilent === true) {
        this.logger.warn('Creating an intentionally silent video from an operator-confirmed override.');
        if (videoPath !== outputPath) await fs.copyFile(videoPath, outputPath);
        return outputPath;
      }
      const error = new Error('Narration audio is required. Regenerate narration or explicitly confirm an intentional silent video.');
      error.code = 'NARRATION_REQUIRED';
      throw error;
    }

    // FFmpeg cannot write to its own input, so mux to a temp file when paths collide
    const muxPath = outputPath === videoPath
      ? outputPath.replace(/\.mp4$/i, '_muxed.mp4')
      : outputPath;

    const videoInput = options.loopVideo ? ['-stream_loop', '-1', '-i', videoPath] : ['-i', videoPath];
    await runFFmpeg(['-y', ...videoInput, '-i', audioPath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-shortest', muxPath]);

    if (muxPath !== outputPath) {
      await fs.rename(muxPath, outputPath);
    }

    this.logger.info('Audio added to video successfully');
    return outputPath;
  }

  async isUsableAudioFile(audioPath) {
    if (typeof audioPath !== 'string' || audioPath.endsWith('.info')) {
      return false;
    }

    try {
      const stats = await fs.stat(audioPath);
      return stats.isFile() && stats.size > 0;
    } catch (error) {
      return false;
    }
  }

  async downloadVideo(url, outputPath) {
    const response = await axios({
      method: 'GET',
      url: url,
      responseType: 'stream'
    });

    const writer = require('fs').createWriteStream(outputPath);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
    });
  }

  async cleanupDirectory(dirPath) {
    try {
      const files = await fs.readdir(dirPath);
      for (const file of files) {
        await fs.unlink(path.join(dirPath, file));
      }
      await fs.rmdir(dirPath);
    } catch (error) {
      this.logger.warn('Cleanup failed:', error.message);
    }
  }

  async generateThumbnail(script, style = "ethereal") {
    this.logger.info('Generating custom thumbnail...');

    try {
      if (!this.openai && !this.gemini && !this.hasCloudflareImage()) {
        return await this.simulateThumbnailGeneration(script, style);
      }

      const prompt = `High-CTR YouTube documentary thumbnail backdrop for "${script.title}", ${style} style, expressive 3D Pixar-style sandy-brown Bunny Explorer mascot in olive jacket looking amazed on the right third beside the iconic physical subject, dramatic chiaroscuro rim lighting, dark clean negative space on the left third, ZERO text, ZERO logos, ZERO watermarks`;
      const thumbnailPath = path.join(__dirname, '..', 'uploads', 'thumbnails', `thumbnail_${Date.now()}.png`);

      await this.generateImage(prompt, thumbnailPath, { aspectRatio: '16:9' });
      const metadata = await sharp(thumbnailPath).metadata();

      return {
        path: thumbnailPath,
        dimensions: { width: metadata.width, height: metadata.height },
        fileSize: await this.getFileSize(thumbnailPath)
      };
    } catch (error) {
      this.logger.error('Thumbnail generation failed:', error);
      return await this.simulateThumbnailGeneration(script, style);
    }
  }

  async getFileSize(filePath) {
    const stats = await fs.stat(filePath);
    return stats.size;
  }

  // Simulation methods for when APIs are not available
  async simulateTTSGeneration(text, outputPath) {
    this.logger.info('Simulating TTS generation...');
    
    const infoPath = outputPath + '.info';
    await fs.writeFile(infoPath, JSON.stringify({
      message: 'AI TTS audio would be generated here',
      text: text.substring(0, 100) + '...',
      timestamp: new Date().toISOString()
    }, null, 2));
    
    return infoPath;
  }

  async simulateVisualAssets(prompt, style, count) {
    this.logger.info(`Simulating ${count} visual assets...`);
    
    const paths = [];
    for (let i = 0; i < count; i++) {
      const assetPath = path.join(__dirname, '..', 'data', 'assets', `visual_sim_${Date.now()}_${i}.info`);
      
      await fs.writeFile(assetPath, JSON.stringify({
        message: 'AI visual asset would be generated here',
        prompt: prompt,
        style: style,
        timestamp: new Date().toISOString()
      }, null, 2));
      
      paths.push(assetPath);
    }
    
    return paths;
  }

  async simulateVideoGeneration(script, visualAssets, audioPath, outputPath) {
    this.logger.info('Simulating video generation...');
    
    const infoPath = outputPath + '.info';
    await fs.writeFile(infoPath, JSON.stringify({
      message: 'AI video would be generated here',
      script: script.title,
      visualAssets: visualAssets.length,
      audioPath: audioPath,
      timestamp: new Date().toISOString()
    }, null, 2));
    
    return infoPath;
  }

  async simulateThumbnailGeneration(script, style) {
    this.logger.info('Simulating thumbnail generation...');
    
    const thumbnailPath = path.join(__dirname, '..', 'uploads', 'thumbnails', `thumbnail_sim_${Date.now()}.info`);
    await fs.mkdir(path.dirname(thumbnailPath), { recursive: true });
    
    await fs.writeFile(thumbnailPath, JSON.stringify({
      message: 'AI thumbnail would be generated here',
      title: script.title,
      style: style,
      timestamp: new Date().toISOString()
    }, null, 2));
    
    return {
      path: thumbnailPath,
      dimensions: { width: 1792, height: 1024 },
      fileSize: 1024,
      simulated: true
    };
  }
}

module.exports = { AIVideoGenerator, describeImageProviderError };
