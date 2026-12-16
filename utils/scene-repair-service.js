const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const sharp = require('sharp');
const { getMediaDuration, runFFmpeg } = require('./ffmpeg');
const { ProvenanceService } = require('./provenance-service');
const { CaptionAlignmentService } = require('./caption-alignment-service');
const { RemotionRendererService } = require('./remotion-renderer');
const { VisualGroundingService } = require('./visual-grounding-service');

const VIDEO_EXTENSIONS = new Set(['.mp4']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function textFromSection(section = {}) {
  if (typeof section.content === 'string') return /\[[^\]]*\]/.test(section.content) ? '' : section.content;
  if (Array.isArray(section.content)) return section.content.filter(item => typeof item === 'string' && !/\[[^\]]*\]/.test(item)).join(' ');
  if (Array.isArray(section.items)) return section.items.map(item => `${item.title || ''}. ${item.description || ''}`).join(' ');
  if (Array.isArray(section.steps)) return section.steps.map(item => `${item.title || ''}. ${item.description || ''}`).join(' ');
  return '';
}

function extractBlockBeats(block = {}, fallbackTexts = [], fallbackPrompts = []) {
  if (Array.isArray(block.beats) && block.beats.length) {
    const texts = [];
    const prompts = [];
    const beatSpecs = [];
    for (const item of block.beats.slice(0, 6)) {
      const t = String(item?.text || '').trim();
      const p = String(item?.visualPrompt || '').trim();
      if (t || p) {
        texts.push(t);
        prompts.push(p || fallbackPrompts[0] || '');
        beatSpecs.push({
          text: t,
          visualPrompt: p || fallbackPrompts[0] || '',
          visualMode: item?.visualMode || null,
          sfx: item?.sfx || null,
          camera: item?.camera || null,
          motionSpec: item?.motionSpec || null
        });
      }
    }
    if (prompts.length) return { beatTexts: texts, beatPrompts: prompts, beatSpecs };
  }
  const cleanPrompts = fallbackPrompts.map(p => String(p || '').trim()).filter(Boolean).slice(0, 6);
  const cleanTexts = fallbackTexts.map(t => String(t || '').trim()).filter(Boolean);
  return { beatTexts: cleanTexts, beatPrompts: cleanPrompts, beatSpecs: [] };
}

function scriptScenes(script = {}) {
  const isShort = script.aspectRatio === '9:16' || script.metadata?.strategy?.requestedLengthKey === 'short';
  const scenes = [];
  if (script.hook?.text || script.title) {
    const hookText = script.hook?.text || script.title;
    const rawHookPrompts = Array.isArray(script.hook?.visualBeats)
      ? script.hook.visualBeats
      : (script.hook?.visualPrompt ? [script.hook.visualPrompt] : []);
    const { beatTexts, beatPrompts, beatSpecs } = extractBlockBeats(script.hook, [hookText], rawHookPrompts);
    scenes.push({
      label: 'Hook',
      scriptText: hookText,
      prompt: script.hook?.visualPrompt || beatPrompts[0] || `${hookText}. Cinematic opening shot, clear subject, intentional camera movement, no captions or on-screen text.`,
      secondaryPrompt: beatPrompts[1] || null,
      beatPrompts,
      beatTexts,
      beatSpecs,
      sfx: beatSpecs[0]?.sfx || 'stamp',
      beatSfx: beatSpecs.map(b => b.sfx).filter(Boolean),
      hasCustomPrompt: Boolean(script.hook?.visualPrompt || beatPrompts.length)
    });
  }
  if (script.introduction) {
    const scriptText = [
      script.introduction.greeting,
      script.introduction.topicIntro,
      script.introduction.valueProposition,
      script.introduction.credibility
    ].filter(Boolean).join(' ');
    const { beatTexts, beatPrompts, beatSpecs } = extractBlockBeats(
      script.introduction,
      [script.introduction.greeting, script.introduction.topicIntro, script.introduction.valueProposition, script.introduction.credibility],
      script.introduction.visualPrompt ? [script.introduction.visualPrompt] : []
    );
    if (scriptText) scenes.push({
      label: 'Introduction', scriptText,
      prompt: script.introduction.visualPrompt || beatPrompts[0] || `${scriptText}. Wide establishing diorama, clear subject, coherent lighting, no captions or on-screen text.`,
      beatPrompts,
      beatTexts,
      beatSpecs,
      sfx: beatSpecs[0]?.sfx || 'whoosh',
      beatSfx: beatSpecs.map(b => b.sfx).filter(Boolean),
      hasCustomPrompt: Boolean(script.introduction.visualPrompt || beatPrompts.length)
    });
  }
  for (const [index, section] of (script.mainContent?.sections || []).entries()) {
    const scriptText = textFromSection(section);
    const fallbackPrompts = Array.isArray(section.visualBeats)
      ? section.visualBeats
      : [section.visualPrompt, section.secondaryVisualPrompt];
    const fallbackTexts = Array.isArray(section.content) ? section.content : [scriptText];
    const { beatTexts, beatPrompts, beatSpecs } = extractBlockBeats(section, fallbackTexts, fallbackPrompts);
    scenes.push({
      label: section.title || `Scene ${index + 1}`,
      scriptText,
      callouts: Array.isArray(section.callouts) ? section.callouts : [],
      prompt: section.visualPrompt || beatPrompts[0] || `${section.title || ''}. ${scriptText}`.trim() + '. Cinematic explanatory B-roll, natural motion, coherent lighting, no captions or on-screen text.',
      secondaryPrompt: section.secondaryVisualPrompt ? String(section.secondaryVisualPrompt).trim() : (beatPrompts[1] || null),
      beatPrompts,
      beatTexts,
      beatSpecs,
      sfx: beatSpecs[0]?.sfx || null,
      beatSfx: beatSpecs.map(b => b.sfx).filter(Boolean),
      hasCustomPrompt: Boolean(section.visualPrompt || beatPrompts.length)
    });
  }
  if (script.conclusion) {
    const scriptText = [...(script.conclusion.recap || []), script.conclusion.finalThought].filter(Boolean).join(' ');
    const { beatTexts, beatPrompts, beatSpecs } = extractBlockBeats(
      script.conclusion,
      [...(script.conclusion.recap || []), script.conclusion.finalThought],
      script.conclusion.visualPrompt ? [script.conclusion.visualPrompt] : []
    );
    if (scriptText) scenes.push({
      label: 'Conclusion', scriptText,
      prompt: script.conclusion.visualPrompt || beatPrompts[0] || `${scriptText}. Wide cinematic closing diorama, no captions or on-screen text.`,
      beatPrompts,
      beatTexts,
      beatSpecs,
      sfx: beatSpecs[0]?.sfx || 'chime',
      beatSfx: beatSpecs.map(b => b.sfx).filter(Boolean),
      hasCustomPrompt: Boolean(script.conclusion.visualPrompt || beatPrompts.length)
    });
  }
  if (script.callToAction) {
    const cta = script.callToAction;
    const scriptText = isShort
      ? String(cta.subscribe || '').trim()
      : [cta.subscribe, cta.like, cta.comment, cta.nextVideo].filter(value => typeof value === 'string').join(' ');
    if (scriptText) scenes.push({
      label: 'Call to action', scriptText,
      prompt: cta.visualPrompt || `${scriptText}. Clean closing visual with open composition, no captions or on-screen text.`,
      hasCustomPrompt: Boolean(cta.visualPrompt)
    });
  }
  return scenes.length ? scenes : [{ label: script.title || 'Video', scriptText: script.fullScript || '', prompt: script.title || 'Video scene', hasCustomPrompt: false }];
}

function durationSeconds(value, fallback = 60) {
  if (Number.isFinite(Number(value))) return Math.max(1, Number(value));
  const parts = String(value || '').split(':').map(Number);
  if (parts.length === 2 && parts.every(Number.isFinite)) return Math.max(1, parts[0] * 60 + parts[1]);
  if (parts.length === 3 && parts.every(Number.isFinite)) return Math.max(1, parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return fallback;
}

function buildInitialSceneManifest(production = {}, providerResult = {}) {
  const blueprints = scriptScenes(production.script || {});
  const totalDuration = durationSeconds(production.estimatedDuration || production.assets?.finalVideo?.duration, Math.max(30, blueprints.length * 8));
  const wordCounts = blueprints.map(scene => Math.max(8, scene.scriptText.trim().split(/\s+/).filter(Boolean).length));
  const totalWords = wordCounts.reduce((sum, count) => sum + count, 0);
  const generated = providerResult.scenes || [];
  const visualAssets = (production.assets?.video?.visualAssets || []).filter(Boolean);
  const secondaryAssets = Array.isArray(production.assets?.video?.secondaryAssets) ? production.assets.video.secondaryAssets : [];
  const sceneBeatsByIndex = Array.isArray(production.assets?.video?.sceneBeats) ? production.assets.video.sceneBeats : [];
  const audio = production.assets?.audio || {};
  const sceneAudioMeta = Array.isArray(production.assets?.sceneAudio) ? production.assets.sceneAudio : [];
  const groundedCalloutsByIndex = Array.isArray(production.assets?.groundedCallouts) ? production.assets.groundedCallouts : [];
  const narrationStatus = audio.intentionalSilence === true
    ? 'intentional_silence'
    : audio.simulated || audio.status === 'unavailable' ? 'unavailable' : 'current';

  return blueprints.map((scene, position) => {
    const generatedScene = generated.find(item => String(item.label || '').toLowerCase() === scene.label.toLowerCase()) || generated[position];
    const imagePath = visualAssets[position] || visualAssets[position % Math.max(1, visualAssets.length)] || null;
    const secondaryAssetPath = secondaryAssets[position] || null;
    const rawBeatGroup = Array.isArray(sceneBeatsByIndex[position]) ? sceneBeatsByIndex[position].filter(Boolean) : [];
    const assetPath = generatedScene?.path || imagePath;
    const beatAssetPaths = rawBeatGroup.length ? rawBeatGroup : [assetPath, secondaryAssetPath].filter(Boolean);
    const assetType = assetPath && VIDEO_EXTENSIONS.has(path.extname(String(assetPath)).toLowerCase())
      ? 'video'
      : assetPath ? 'image' : 'missing';
    const provider = generatedScene?.provider || (assetType === 'video' ? 'motion-code' : assetType === 'image' ? 'image-provider' : providerResult.actualProvider || 'slideshow');
    const preSceneAudio = sceneAudioMeta[position] || null;
    const sceneDuration = preSceneAudio?.duration
      ? Math.max(2, Number(preSceneAudio.duration.toFixed(2)))
      : Math.max(2, Number(((wordCounts[position] / totalWords) * totalDuration).toFixed(2)));
    const callouts = Array.isArray(groundedCalloutsByIndex[position])
      ? groundedCalloutsByIndex[position]
      : (Array.isArray(scene.callouts) ? scene.callouts : []);
    return {
      id: `scene_${crypto.randomUUID()}`,
      position,
      ...scene,
      duration: sceneDuration,
      assetType,
      assetOrigin: 'generated',
      assetPath,
      secondaryAssetPath,
      beatAssetPaths,
      audioPath: preSceneAudio?.audioPath || null,
      narrationProvider: preSceneAudio?.provider || audio.provider || null,
      narrationModel: preSceneAudio?.model || audio.model || null,
      narrationTaskId: audio.externalTaskId || null,
      narrationError: audio.error || null,
      narrationGeneratedAt: preSceneAudio?.generatedAt || audio.generatedAt || null,
      narrationCost: audio.cost || {},
      provider,
      model: generatedScene?.model || providerResult.model || null,
      externalTaskId: generatedScene?.taskId || null,
      status: assetPath ? 'ready' : 'missing_asset',
      narrationStatus: preSceneAudio?.audioPath ? 'current' : narrationStatus,
      revision: 1,
      locked: false,
      rightsConfirmed: true,
      provenanceSourceIds: [],
      containsSyntheticMedia: Boolean(generatedScene?.path && !['slideshow', 'simulation'].includes(provider)),
      callouts,
      estimatedCost: generatedScene?.path ? { unit: 'generated_seconds', amount: generatedScene.duration || 0, pricing: 'provider-priced' } : {},
      actualCost: {}
    };
  });
}

class SceneRepairService {
  constructor(db, videoGenerator, options = {}) {
    this.db = db;
    this.videoGenerator = videoGenerator;
    this.mediaGeneration = videoGenerator?.mediaGeneration;
    this.logger = options.logger || { info() {}, warn() {}, error() {} };
    this.dataRoot = options.dataRoot || path.join(__dirname, '..', 'data');
    this.getMediaDuration = options.getMediaDuration || getMediaDuration;
    this.captionAlignment = options.captionAlignment || new CaptionAlignmentService({ logger: this.logger });
    this.remotionRenderer = options.remotionRenderer || new RemotionRendererService({ logger: this.logger });
    this.visualGrounding = options.visualGrounding || new VisualGroundingService({}, { logger: this.logger });
  }

  async ensureManifest(bundle) {
    if (bundle.scenes?.length) return bundle.scenes;
    const scenes = buildInitialSceneManifest(bundle, bundle.assets?.finalVideo?.provider || {});
    await this.initializeAudioSegments(bundle, scenes);
    return this.db.replaceProductionScenes(bundle.id, scenes);
  }

  async initializeProduction(production, providerResult = {}) {
    const scenes = buildInitialSceneManifest(production, providerResult);
    await this.initializeAudioSegments(production, scenes);
    const saved = await this.db.replaceProductionScenes(production.id, scenes);
    const secondaryAssets = Array.isArray(production.assets?.video?.secondaryAssets) ? production.assets.video.secondaryAssets : [];
    const hydrated = saved.map((scene, pos) => ({
      ...scene,
      secondaryAssetPath: scenes[pos]?.secondaryAssetPath || secondaryAssets[pos] || null,
      beatAssetPaths: scenes[pos]?.beatAssetPaths || [],
      beatTexts: scenes[pos]?.beatTexts || []
    }));
    production.assets.sceneManifest = { count: hydrated.length, version: 1, updatedAt: new Date().toISOString() };
    return hydrated;
  }

  async initializeAudioSegments(production, scenes) {
    const audioPath = production.assets?.audio?.path;
    const audio = production.assets?.audio || {};
    if (!await this.videoGenerator?.isUsableAudioFile?.(audioPath)) {
      for (const scene of scenes) {
        scene.narrationStatus = audio.intentionalSilence === true ? 'intentional_silence' : 'unavailable';
        scene.narrationError = audio.intentionalSilence === true ? null : audio.error || 'Narration audio is unavailable';
      }
      return scenes;
    }
    const directory = path.join(this.dataRoot, 'audio', 'scenes', production.id);
    await fs.mkdir(directory, { recursive: true });
    let start = 0;
    for (const scene of scenes) {
      if (scene.audioPath && await this.pathExists(scene.audioPath)) {
        scene.narrationStatus = 'current';
        scene.narrationError = null;
        start += Number(scene.duration);
        continue;
      }
      const output = path.join(directory, `${String(scene.position).padStart(3, '0')}_r1.mp3`);
      try {
        await runFFmpeg(['-y', '-ss', start.toFixed(2), '-t', Number(scene.duration).toFixed(2), '-i', audioPath, '-vn', '-c:a', 'libmp3lame', output]);
        scene.audioPath = output;
        scene.narrationStatus = 'current';
        scene.narrationProvider = audio.provider || null;
        scene.narrationModel = audio.model || null;
        scene.narrationTaskId = audio.externalTaskId || null;
        scene.narrationError = null;
        scene.narrationGeneratedAt = audio.generatedAt || null;
        scene.narrationCost = audio.cost || {};
      } catch (error) {
        this.logger.warn(`Could not split narration for scene ${scene.position + 1}: ${error.message}`);
        scene.audioPath = null;
        scene.narrationStatus = 'unavailable';
        scene.narrationError = `Narration segment could not be prepared: ${error.message}`;
      }
      start += Number(scene.duration);
    }
    return scenes;
  }

  async getEditableBundle(productionId) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) throw this.error('Content not found', 404);
    if (bundle.schedule || bundle.review_status === 'approved') {
      throw this.error('Scene repair is locked after content is approved or scheduled', 409);
    }
    if (!bundle.scenes?.length) {
      bundle.scenes = await this.ensureManifest(bundle);
    }
    return bundle;
  }

  async updateScene(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked && input.locked !== false) throw this.error('Unlock this scene before editing it', 409);

    const verifiedSourceIds = new Set((bundle.provenance?.sources || []).filter(source => source.status === 'verified').map(source => source.id));
    const provenanceSourceIds = input.provenanceSourceIds === undefined
      ? scene.provenanceSourceIds
      : [...new Set(this.array(input.provenanceSourceIds).filter(id => verifiedSourceIds.has(id)))];
    const scriptText = input.scriptText === undefined ? scene.scriptText : this.text(input.scriptText, 10000, 'Scene narration');
    const prompt = input.prompt === undefined ? scene.prompt : this.text(input.prompt, 2000, 'Scene prompt');
    const label = input.label === undefined ? scene.label : this.text(input.label, 120, 'Scene label');
    const duration = input.duration === undefined ? scene.duration : Number(input.duration);
    if (!Number.isFinite(duration) || duration < 2 || duration > 600) throw this.error('Scene duration must be between 2 and 600 seconds', 400);
    let callouts = scene.callouts || [];
    if (input.callouts !== undefined) {
      let parsedCallouts = input.callouts;
      if (typeof parsedCallouts === 'string') {
        try {
          parsedCallouts = JSON.parse(parsedCallouts || '[]');
        } catch (_err) {
          throw this.error('HUD callouts must be valid JSON array', 400);
        }
      }
      if (!Array.isArray(parsedCallouts)) throw this.error('HUD callouts must be an array', 400);
      callouts = parsedCallouts.slice(0, 6).filter(item => item && typeof item.label === 'string' && item.label.trim());
    }
    const calloutsChanged = JSON.stringify(callouts) !== JSON.stringify(scene.callouts || []);
    const scriptChanged = scriptText !== scene.scriptText;
    const promptChanged = prompt !== scene.prompt;
    const durationChanged = duration !== scene.duration;
    const next = await this.db.updateProductionScene(productionId, sceneId, {
      label, scriptText, prompt, duration, provenanceSourceIds, callouts,
      locked: input.locked === undefined ? scene.locked : input.locked === true,
      narrationStatus: scriptChanged ? 'stale' : scene.narrationStatus,
      status: promptChanged ? 'visual_stale' : scriptChanged || durationChanged || calloutsChanged ? 'needs_rebuild' : scene.status,
      revision: scriptChanged || promptChanged || durationChanged || calloutsChanged ? scene.revision + 1 : scene.revision
    });

    if (scriptChanged && input.factualChange !== false) {
      await this.markSceneClaimForReview(bundle, next, verifiedSourceIds);
    }
    await this.db.saveProductionSceneRevision({
      productionId, sceneId, action: 'edit', before: scene, after: next,
      costEvidence: { billed: false }
    });
    return next;
  }

  async markSceneClaimForReview(bundle, scene, verifiedSourceIds) {
    const provenance = bundle.provenance || { sources: [], claims: [], containsSyntheticMedia: false };
    const id = `scene_claim_${scene.id}_r${scene.revision}`;
    const sourceIds = scene.provenanceSourceIds.filter(sourceId => verifiedSourceIds.has(sourceId));
    const claims = [...(provenance.claims || []).filter(claim => !String(claim.id).startsWith(`scene_claim_${scene.id}_`)), {
      id,
      text: scene.scriptText,
      riskLevel: 'standard',
      sourceIds,
      status: sourceIds.length ? 'supported' : 'pending',
      notes: `Narration changed in ${scene.label}; review before approval.`
    }];
    await new ProvenanceService(this.db).review(bundle.id, {
      sources: provenance.sources || [], claims,
      containsSyntheticMedia: provenance.containsSyntheticMedia
    });
  }

  async reorder(productionId, orderedIds) {
    const bundle = await this.getEditableBundle(productionId);
    if (bundle.scenes.some(scene => scene.locked)) throw this.error('Unlock every scene before changing timeline order', 409);
    const before = bundle.scenes;
    const after = await this.db.reorderProductionScenes(productionId, this.array(orderedIds));
    await this.db.saveProductionSceneRevision({
      productionId, sceneId: after[0].id, action: 'reorder', before: { order: before.map(scene => scene.id) },
      after: { order: after.map(scene => scene.id) }, costEvidence: { billed: false }
    });
    return after;
  }

  async regenerateNarration(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked) throw this.error('Unlock this scene before regenerating narration', 409);
    if (input.confirmCost !== true) {
      throw this.error('Confirm that narration regeneration may consume provider credits', 409, 'NARRATION_COST_CONFIRMATION_REQUIRED');
    }

    const before = scene;
    const outputPath = path.join(this.dataRoot, 'audio', 'scenes', productionId, `${String(scene.position).padStart(3, '0')}_r${scene.revision + 1}.mp3`);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    try {
      await this.db.updateProductionScene(productionId, sceneId, {
        narrationStatus: 'generating', narrationError: null
      });
      const generatedPath = await this.videoGenerator.generateTTSAudio(scene.scriptText, outputPath);
      const evidence = this.videoGenerator.lastNarrationResult || {};
      if (!await this.videoGenerator.isUsableAudioFile(generatedPath)) {
        throw this.error('Narration regeneration returned no usable audio; configure a live TTS provider and retry', 422, 'NARRATION_UNAVAILABLE');
      }
      const duration = await this.narrationDuration(generatedPath, scene);
      const cost = evidence.cost || {
        provider: evidence.provider || 'configured-tts', amount: null, currency: null, invoiceRequired: true
      };
      const next = await this.db.updateProductionScene(productionId, sceneId, {
        audioPath: generatedPath,
        duration,
        narrationStatus: 'current',
        narrationProvider: evidence.provider || 'configured-tts',
        narrationModel: evidence.model || null,
        narrationTaskId: evidence.externalTaskId || null,
        narrationError: null,
        narrationGeneratedAt: evidence.generatedAt || new Date().toISOString(),
        narrationCost: cost,
        status: scene.status === 'visual_stale' ? 'visual_stale' : 'needs_rebuild',
        revision: scene.revision + 1
      });
      await this.updateProductionAudioState(bundle, {
        status: 'partial', path: null, simulated: false, intentionalSilence: false,
        error: 'Scene narration changed; rebuild the final narration mix before approval'
      });
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate_narration', before, after: next, costEvidence: cost
      });
      return next;
    } catch (error) {
      const evidence = this.videoGenerator.lastNarrationResult || {};
      await this.db.updateProductionScene(productionId, sceneId, {
        narrationStatus: 'failed', narrationProvider: evidence.provider || scene.narrationProvider,
        narrationModel: evidence.model || scene.narrationModel, narrationTaskId: evidence.externalTaskId || null,
        narrationError: error.message, narrationGeneratedAt: evidence.generatedAt || new Date().toISOString(),
        narrationCost: evidence.cost || scene.narrationCost || {}
      }).catch(() => {});
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate_narration', status: 'failed', before, after: {},
        costEvidence: evidence.cost || {}, error: error.message
      }).catch(() => {});
      throw error;
    }
  }

  async setSilenceOverride(productionId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const enabled = input.enabled === true;
    const reason = String(input.reason || '').trim();
    if (enabled && input.confirmed !== true) {
      throw this.error('Confirm the intentional-silence override before applying it', 409, 'SILENCE_CONFIRMATION_REQUIRED');
    }
    if (enabled && reason.length < 10) {
      throw this.error('Explain why this production is intentionally silent using at least 10 characters', 400);
    }
    const changedAt = new Date().toISOString();
    const audioChanges = enabled
      ? {
          path: null, status: 'intentional_silence', simulated: false, intentionalSilence: true,
          silenceReason: reason, silenceConfirmedAt: changedAt, provider: 'operator-override', model: null,
          externalTaskId: null, generatedAt: changedAt, cost: { billed: false }, error: null
        }
      : {
          path: null, status: 'unavailable', simulated: true, intentionalSilence: false,
          silenceReason: null, silenceConfirmedAt: null, provider: null, model: null,
          externalTaskId: null, generatedAt: changedAt, cost: { billed: false },
          error: 'Narration is required; regenerate every missing scene before approval'
        };
    await this.updateProductionAudioState(bundle, audioChanges);
    const updated = [];
    for (const scene of bundle.scenes) {
      const before = scene;
      const hasAudio = !enabled && scene.audioPath && await this.pathExists(scene.audioPath);
      const next = await this.db.updateProductionScene(productionId, scene.id, {
        audioPath: enabled ? null : scene.audioPath,
        narrationStatus: enabled ? 'intentional_silence' : hasAudio ? 'current' : 'unavailable',
        narrationProvider: enabled ? 'operator-override' : scene.narrationProvider,
        narrationModel: enabled ? null : scene.narrationModel,
        narrationTaskId: enabled ? null : scene.narrationTaskId,
        narrationError: enabled || hasAudio ? null : 'Narration is required for this scene',
        narrationGeneratedAt: changedAt,
        narrationCost: enabled ? { billed: false } : scene.narrationCost,
        status: scene.status === 'visual_stale' ? 'visual_stale' : 'needs_rebuild',
        revision: scene.revision + 1
      });
      await this.db.saveProductionSceneRevision({
        productionId, sceneId: scene.id, action: enabled ? 'confirm_intentional_silence' : 'require_narration',
        before, after: next, costEvidence: { billed: false }
      });
      updated.push(next);
    }
    return { enabled, reason: enabled ? reason : null, scenes: updated };
  }

  async updateProductionAudioState(bundle, changes) {
    const assets = { ...bundle.assets, audio: { ...(bundle.assets?.audio || {}), ...changes } };
    await this.db.updateProductionData({
      id: bundle.id, status: bundle.status, assets, timeline: bundle.timeline,
      scheduledPublishTime: bundle.scheduled_publish_time, priority: bundle.priority
    });
    bundle.assets = assets;
    return assets.audio;
  }

  async regenerationEstimate(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    const settings = await this.mediaGeneration?.settings?.() || { provider: 'slideshow', order: [], clipDuration: scene.duration };
    const requestedProvider = input.provider || (scene.provider && scene.provider !== 'image-provider' ? scene.provider : settings.provider);
    const provider = this.mediaGeneration?.registry?.select(requestedProvider, settings.order, { duration: Math.min(scene.duration, settings.clipDuration || scene.duration) });
    const paid = Boolean(provider && provider.id !== 'slideshow');
    const generatedSeconds = paid ? provider.normalizeRequest({ duration: Math.min(scene.duration, settings.clipDuration || scene.duration) }).duration : 0;
    return {
      provider: provider?.id || 'slideshow', model: provider?.model || 'local-image', paid,
      generatedSeconds, pricing: paid ? 'provider-priced' : 'no video-provider charge',
      warning: paid ? 'This regeneration can consume provider credits. The provider invoice is authoritative.' : null
    };
  }

  async regenerate(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked) throw this.error('Unlock this scene before regenerating it', 409);
    const estimate = await this.regenerationEstimate(productionId, sceneId, input);
    if (estimate.paid && input.confirmPaid !== true) throw this.error('Confirm the paid scene regeneration before starting it', 409, 'PAID_CONFIRMATION_REQUIRED', estimate);

    const before = scene;
    let visual = {};
    let narration = {};
    try {
      await this.db.updateProductionScene(productionId, sceneId, { status: 'generating' });
      if (estimate.paid) {
        const provider = this.mediaGeneration.registry.get(estimate.provider);
        const settings = await this.mediaGeneration.settings();
        const request = provider.normalizeRequest({
          prompt: scene.prompt, duration: estimate.generatedSeconds, resolution: settings.resolution,
          aspectRatio: settings.aspectRatio, generateAudio: false, referenceImages: []
        });
        const outputPath = path.join(this.dataRoot, 'videos', 'scenes', `${productionId}_${scene.id}_r${scene.revision + 1}.mp4`);
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const result = await this.mediaGeneration.generateClip({
          jobId: `repair_${productionId}_${scene.id}_${scene.revision + 1}`,
          productionId, scene: { index: scene.position, prompt: scene.prompt }, provider, outputPath, request
        });
        visual = {
          assetType: 'video', assetOrigin: 'generated', assetPath: result.outputPath,
          provider: provider.id, model: result.task.model, externalTaskId: result.task.external_task_id,
          containsSyntheticMedia: true
        };
      } else {
        const profile = await this.db.getChannelProfile?.() || {};
        const aspectRatio = bundle.assets?.finalVideo?.aspectRatio || bundle.assets?.video?.aspectRatio || bundle.script?.aspectRatio || '16:9';
        const assets = await this.videoGenerator.generateVisualAssets(scene.prompt, profile.visual_style || 'ethereal', 1, { aspectRatio, rawPrompt: true });
        const assetPath = assets[0];
        if (!assetPath || !IMAGE_EXTENSIONS.has(path.extname(assetPath).toLowerCase()) || !await this.pathExists(assetPath)) {
          throw this.error('No real replacement image was generated; configure an image provider or upload an asset', 422, 'SCENE_ASSET_UNAVAILABLE');
        }
        visual = { assetType: 'image', assetOrigin: 'generated', assetPath, provider: 'image-provider', model: null, externalTaskId: null, containsSyntheticMedia: true };
      }

      if (scene.callouts?.length && visual.assetPath) {
        const grounded = await this.visualGrounding.groundCallouts({
          assetPath: visual.assetPath,
          assetType: visual.assetType,
          callouts: scene.callouts,
          sceneLabel: scene.label,
          scriptText: scene.scriptText
        });
        visual.callouts = grounded.callouts;
      }

      if (scene.narrationStatus === 'stale' || input.regenerateNarration === true) {
        const audioPath = path.join(this.dataRoot, 'audio', 'scenes', productionId, `${String(scene.position).padStart(3, '0')}_r${scene.revision + 1}.mp3`);
        await fs.mkdir(path.dirname(audioPath), { recursive: true });
        const generatedPath = await this.videoGenerator.generateTTSAudio(scene.scriptText, audioPath);
        if (!await this.videoGenerator.isUsableAudioFile(generatedPath)) {
          throw this.error('Narration regeneration returned a simulation; configure a live TTS provider before rebuilding edited narration', 422, 'NARRATION_UNAVAILABLE');
        }
        const evidence = this.videoGenerator.lastNarrationResult || {};
        narration = {
          audioPath: generatedPath, duration: await this.narrationDuration(generatedPath, scene), narrationStatus: 'current',
          narrationProvider: evidence.provider || 'configured-tts', narrationModel: evidence.model || null,
          narrationTaskId: evidence.externalTaskId || null, narrationError: null,
          narrationGeneratedAt: evidence.generatedAt || new Date().toISOString(), narrationCost: evidence.cost || {}
        };
      }

      const next = await this.db.updateProductionScene(productionId, sceneId, {
        ...visual, ...narration, status: 'needs_rebuild', revision: scene.revision + 1,
        estimatedCost: estimate,
        actualCost: { generatedSeconds: estimate.generatedSeconds, provider: estimate.provider, amount: null, currency: null, invoiceRequired: estimate.paid }
      });
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate', before, after: next,
        costEvidence: next.actualCost
      });
      return { scene: next, estimate };
    } catch (error) {
      await this.db.updateProductionScene(productionId, sceneId, { status: 'failed' }).catch(() => {});
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate', status: 'failed', before,
        after: {}, costEvidence: estimate, error: error.message
      }).catch(() => {});
      throw error;
    }
  }

  async replaceAsset(productionId, sceneId, file = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked) throw this.error('Unlock this scene before replacing its asset', 409);
    if (file.rightsConfirmed !== true) throw this.error('Confirm that you have rights to the replacement asset', 400, 'RIGHTS_CONFIRMATION_REQUIRED');
    if (!Buffer.isBuffer(file.buffer) || !file.buffer.length) throw this.error('Replacement asset is empty', 400);

    const contentType = String(file.contentType || '').toLowerCase();
    const assetType = contentType.startsWith('image/') ? 'image' : contentType.startsWith('video/') ? 'video' : null;
    if (!assetType) throw this.error('Replacement assets must be an image or video', 415);
    const suppliedExtension = path.extname(String(file.filename || '')).toLowerCase();
    const extension = suppliedExtension || (assetType === 'video' ? '.mp4' : '.png');
    if ((assetType === 'video' && !VIDEO_EXTENSIONS.has(extension)) || (assetType === 'image' && !IMAGE_EXTENSIONS.has(extension))) {
      throw this.error('Replacement asset file type is not supported', 415);
    }
    const directory = path.join(this.dataRoot, 'scene-assets', productionId);
    const outputPath = path.join(directory, `${scene.id}_r${scene.revision + 1}${extension}`);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(outputPath, file.buffer);
    try {
      if (assetType === 'video') {
        if (!await this.mediaGeneration?.isValidVideo?.(outputPath)) throw new Error('Video is not a valid, decodable MP4-compatible asset');
      } else {
        await sharp(outputPath).metadata();
      }
    } catch (error) {
      await fs.unlink(outputPath).catch(() => {});
      throw this.error(error.message || 'Replacement asset is invalid', 422);
    }

    let groundedCallouts = scene.callouts || [];
    if (groundedCallouts.length) {
      const grounded = await this.visualGrounding.groundCallouts({
        assetPath: outputPath,
        assetType,
        callouts: groundedCallouts,
        sceneLabel: scene.label,
        scriptText: scene.scriptText
      });
      groundedCallouts = grounded.callouts;
    }

    const next = await this.db.updateProductionScene(productionId, sceneId, {
      assetType, assetOrigin: 'uploaded', assetPath: outputPath, provider: 'operator-upload', model: null,
      externalTaskId: null, rightsConfirmed: true, containsSyntheticMedia: file.containsSyntheticMedia === true,
      callouts: groundedCallouts,
      status: 'needs_rebuild', revision: scene.revision + 1,
      estimatedCost: {}, actualCost: { billed: false }
    });
    await this.db.saveProductionSceneRevision({
      productionId, sceneId, action: 'replace_asset', before: scene, after: next,
      costEvidence: { billed: false }
    });
    return next;
  }

  async narrationDuration(audioPath, scene) {
    try {
      return Math.max(2, (await this.getMediaDuration(audioPath)) + 0.5);
    } catch (error) {
      this.logger.warn(`Could not measure narration duration for scene ${scene.id}, keeping previous duration: ${error.message}`);
      return scene.duration;
    }
  }

  async rebuild(productionId, options = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scenes = await this.db.listProductionScenes(productionId);
    if (!scenes.length) throw this.error('No scene manifest is available', 409);
    const missing = [];
    const fullNarrationReady = await this.videoGenerator.isUsableAudioFile(bundle.assets?.audio?.path);
    const currentSceneAudio = [];
    for (const scene of scenes) {
      if (!['current', 'intentional_silence'].includes(scene.narrationStatus)) {
        missing.push(`${scene.label}: narration is ${String(scene.narrationStatus || 'unavailable').replaceAll('_', ' ')}`);
      }
      if (scene.narrationStatus === 'current') currentSceneAudio.push(Boolean(scene.audioPath && await this.pathExists(scene.audioPath)));
      if (scene.status === 'visual_stale') missing.push(`${scene.label}: visual prompt changed but the asset was not regenerated or replaced`);
      if (['failed', 'generating', 'missing_asset'].includes(scene.status)) missing.push(`${scene.label}: scene status is ${scene.status.replaceAll('_', ' ')}`);
      if (!scene.assetPath || !await this.pathExists(scene.assetPath) || String(scene.assetPath).toLowerCase().endsWith('.info')) {
        missing.push(`${scene.label}: visual asset is missing or placeholder (.info)`);
      }
      if (scene.audioPath && String(scene.audioPath).toLowerCase().endsWith('.info')) {
        missing.push(`${scene.label}: audio asset is an invalid placeholder (.info)`);
      }
      if (scene.assetOrigin === 'uploaded' && !scene.rightsConfirmed) missing.push(`${scene.label}: media rights are not confirmed`);
    }
    if (currentSceneAudio.some(Boolean) && currentSceneAudio.some(value => !value)) {
      missing.push('The scene narration mix is incomplete; regenerate every missing narration segment');
    } else if (currentSceneAudio.length && currentSceneAudio.every(value => !value) && !fullNarrationReady) {
      missing.push('No usable production or scene narration audio is available');
    }
    if (missing.length) throw this.error(`Cannot rebuild: ${missing.join('; ')}`, 409, 'SCENE_REBUILD_BLOCKED', { blockers: missing });

    const timestamp = Date.now();
    const aspectRatio = options.aspectRatio
      || bundle.assets?.finalVideo?.aspectRatio
      || bundle.assets?.video?.aspectRatio
      || bundle.script?.aspectRatio
      || (bundle.strategy?.requestedLengthKey === 'short' ? '9:16' : '16:9');
    const visualPath = path.join(this.dataRoot, 'videos', `${productionId}_repair_${timestamp}_visual.mp4`);
    const finalPath = path.join(this.dataRoot, 'videos', `${productionId}_repair_${timestamp}.mp4`);
    const captionsPath = path.join(this.dataRoot, 'captions', `${productionId}_repair_${timestamp}.srt`);
    await fs.mkdir(path.dirname(finalPath), { recursive: true });
    await fs.mkdir(path.dirname(captionsPath), { recursive: true });

    const audioPath = await this.rebuildNarration(productionId, scenes, bundle.assets?.audio?.path, timestamp);
    const allIntentionalSilence = scenes.every(scene => scene.narrationStatus === 'intentional_silence');

    if (options.captionsPath && await this.pathExists(options.captionsPath)) {
      const precisionSrt = await fs.readFile(options.captionsPath, 'utf8');
      await fs.writeFile(captionsPath, precisionSrt);
    } else {
      await fs.writeFile(captionsPath, this.buildSRT(scenes, productionId));
    }

    let outputVideoPath = finalPath;
    let subtitlesBurned = false;
    let compositorUsed = 'ffmpeg';
    const shouldBurnSubtitles = options.burnSubtitles !== undefined
      ? Boolean(options.burnSubtitles)
      : (aspectRatio === '9:16' || process.env.BURN_SUBTITLES_LONGFORM !== 'false');
    const useRemotion = options.compositor !== 'ffmpeg' && process.env.VIDEO_COMPOSITOR !== 'ffmpeg';

    if (useRemotion) {
      try {
        const blueprints = scriptScenes(bundle.script || {});
        const rebuildScenes = scenes.map((sc, idx) => ({
          ...sc,
          sfx: sc.sfx || blueprints[idx]?.sfx || null,
          beatSfx: Array.isArray(sc.beatSfx) && sc.beatSfx.length ? sc.beatSfx : (blueprints[idx]?.beatSfx || []),
          beatTexts: Array.isArray(sc.beatTexts) && sc.beatTexts.length
            ? sc.beatTexts
            : (blueprints[idx]?.beatTexts || [])
        }));
        await this.renderScenesWithRemotion({
          productionId,
          scenes: rebuildScenes,
          audioPath: allIntentionalSilence ? null : audioPath,
          outputPath: finalPath,
          aspectRatio,
          burnSubtitles: shouldBurnSubtitles,
          secondaryAssets: bundle.assets?.video?.secondaryAssets || [],
          sceneBeats: bundle.assets?.video?.sceneBeats || []
        });
        outputVideoPath = finalPath;
        subtitlesBurned = shouldBurnSubtitles;
        compositorUsed = 'remotion';
        this.logger.info(`Rendered scene rebuild via Remotion (${aspectRatio}): ${finalPath}`);
      } catch (remotionErr) {
        this.logger.warn(`Remotion render failed; falling back to FFmpeg compositor: ${remotionErr.message}`);
      }
    }

    if (compositorUsed !== 'remotion') {
      await this.videoGenerator.renderMediaTimeline(scenes.map(scene => ({
        type: scene.assetType, path: scene.assetPath, duration: scene.duration
      })), visualPath);
      await this.videoGenerator.addAudioToVideo(visualPath, audioPath, finalPath, { allowSilent: allIntentionalSilence });
      await fs.unlink(visualPath).catch(() => {});

      if (shouldBurnSubtitles) {
        const burnedPath = path.join(this.dataRoot, 'videos', `${productionId}_repair_${timestamp}_burned.mp4`);
        try {
          const escapedCaptions = captionsPath
            .replaceAll('\\', '/')
            .replace(':', '\\:')
            .replaceAll("'", "\\'");
          const subtitleFilter = `subtitles='${escapedCaptions}':force_style='FontName=DejaVu Sans,FontSize=22,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2.5,Shadow=1.5,Alignment=2,MarginV=55'`;
          await runFFmpeg([
            '-y',
            '-i', finalPath,
            '-vf', subtitleFilter,
            '-c:v', 'libx264',
            '-preset', 'fast',
            '-crf', '22',
            '-c:a', 'copy',
            burnedPath
          ]);
          if (await this.pathExists(burnedPath)) {
            outputVideoPath = burnedPath;
            subtitlesBurned = true;
            this.logger.info(`Burned subtitles permanently onto video: ${burnedPath}`);
          }
        } catch (burnErr) {
          this.logger.warn(`Failed to burn subtitles into video; falling back to clean video: ${burnErr.message}`);
        }
      }
    }

    const stats = await fs.stat(outputVideoPath);
    const previousPath = bundle.assets?.finalVideo?.path || null;
    const containsSyntheticMedia = scenes.some(scene => scene.containsSyntheticMedia);
    const assets = {
      ...bundle.assets,
      audio: {
        ...(bundle.assets?.audio || {}), path: audioPath, simulated: false,
        status: allIntentionalSilence ? 'intentional_silence' : 'ready',
        intentionalSilence: allIntentionalSilence,
        provider: allIntentionalSilence ? 'operator-override' : 'scene-mix',
        model: allIntentionalSilence ? null : 'ffmpeg-concat',
        generatedAt: new Date().toISOString(), error: null,
        sceneMixed: scenes.some(scene => scene.audioPath) || scenes.some(scene => scene.narrationStatus === 'intentional_silence'),
        sceneEvidence: scenes.map(scene => ({
          sceneId: scene.id, status: scene.narrationStatus, provider: scene.narrationProvider,
          model: scene.narrationModel, externalTaskId: scene.narrationTaskId, generatedAt: scene.narrationGeneratedAt
        }))
      },
      captions: { path: captionsPath, format: 'srt', language: 'en', autoGenerated: true, sceneAware: true },
      finalVideo: {
        ...(bundle.assets?.finalVideo || {}), path: outputVideoPath, previousPath, fileSize: stats.size,
        duration: scenes.reduce((sum, scene) => sum + scene.duration, 0), simulated: false,
        subtitlesBurned, aspectRatio,
        resolution: aspectRatio === '9:16' ? '1080x1920' : '1920x1080',
        provider: { actualProvider: compositorUsed, model: compositorUsed === 'remotion' ? 'remotion-hud' : 'mixed-assets', scenes: scenes.length }
      },
      sceneManifest: { count: scenes.length, version: 1, updatedAt: new Date().toISOString() }
    };
    const timeline = { ...bundle.timeline, sceneRepairAt: new Date().toISOString(), captionsGenerated: new Date().toISOString(), readyForUpload: new Date().toISOString() };
    await this.db.updateProductionData({
      id: productionId, status: 'ready', assets, timeline,
      scheduledPublishTime: bundle.scheduled_publish_time, priority: bundle.priority
    });
    for (const scene of scenes) await this.db.updateProductionScene(productionId, scene.id, { status: 'ready' });
    if (containsSyntheticMedia && bundle.provenance && !bundle.provenance.containsSyntheticMedia) {
      await this.db.saveContentProvenance(productionId, { ...bundle.provenance, containsSyntheticMedia: true, reviewedAt: null });
    }
    await this.db.saveProductionSceneRevision({
      productionId, sceneId: scenes[0].id, action: 'rebuild', before: { finalVideo: previousPath },
      after: { finalVideo: outputVideoPath, captions: captionsPath },
      costEvidence: { billed: false, reusedScenes: scenes.length }
    });
    return { productionId, finalVideo: outputVideoPath, previousVideo: previousPath, captions: captionsPath, scenes: scenes.length, subtitlesBurned };
  }

  async renderScenesWithRemotion({
    productionId,
    scenes = [],
    audioPath = null,
    outputPath,
    aspectRatio = '16:9',
    burnSubtitles = true,
    secondaryAssets = [],
    sceneBeats = []
  }) {
    const enrichedScenes = [];
    for (let idx = 0; idx < scenes.length; idx++) {
      const scene = scenes[idx];
      const alignPath = path.join(this.dataRoot, 'audio', 'scenes', productionId, `scene_${idx}_alignment.json`);
      const secondaryAssetPath = scene.secondaryAssetPath
        || (Array.isArray(secondaryAssets) ? secondaryAssets[scene.position ?? idx] : null)
        || null;
      const beatsFromManifest = Array.isArray(scene.beatAssetPaths) && scene.beatAssetPaths.length
        ? scene.beatAssetPaths
        : (Array.isArray(sceneBeats) && Array.isArray(sceneBeats[scene.position ?? idx])
            ? sceneBeats[scene.position ?? idx]
            : []);
      const beatAssetPaths = beatsFromManifest.length
        ? beatsFromManifest
        : [scene.assetPath, secondaryAssetPath].filter(Boolean);
      const beatTexts = Array.isArray(scene.beatTexts) ? scene.beatTexts : [];
      const needWordAlignment = burnSubtitles || (beatAssetPaths.length > 1 && beatTexts.length > 1);
      const aligned = needWordAlignment
        ? await this.captionAlignment.alignSceneWords({
            audioPath: scene.audioPath,
            scriptText: scene.scriptText,
            duration: scene.duration,
            alignmentJsonPath: alignPath
          })
        : { source: 'disabled', words: [] };
      let beatTimings = null;
      if (beatAssetPaths.length > 1 && beatTexts.length > 1 && typeof this.captionAlignment.alignBeatTimings === 'function') {
        const slicedTexts = beatTexts.slice(0, beatAssetPaths.length);
        const ranges = this.captionAlignment.alignBeatTimings({
          beatTexts: slicedTexts,
          words: aligned.words,
          duration: scene.duration
        });
        if (ranges.length === slicedTexts.length) {
          beatTimings = beatAssetPaths.map((assetPathItem, bIdx) => {
            const range = ranges[bIdx] || ranges[ranges.length - 1];
            return { assetPath: assetPathItem, startSec: range.startSec, endSec: range.endSec };
          });
        }
      }
      enrichedScenes.push({
        ...scene,
        secondaryAssetPath,
        beatAssetPaths,
        beatTimings,
        words: burnSubtitles ? aligned.words : []
      });
    }
    const allHaveSceneAudio = scenes.length > 0 && scenes.every(s => s.narrationStatus === 'intentional_silence' || Boolean(s.audioPath));
    await this.remotionRenderer.renderVideo({
      scenes: enrichedScenes,
      audioPath: allHaveSceneAudio ? null : audioPath,
      outputPath,
      aspectRatio,
      fadeSeconds: scenes.length > 1 ? (aspectRatio === '9:16' ? 0.45 : 0.55) : 0,
      relatedVideoCta: aspectRatio === '9:16' ? { enabled: true, text: 'Tap full video here' } : null
    });
    return outputPath;
  }

  async rebuildNarration(productionId, scenes, fallbackAudioPath, timestamp) {
    const hasSceneAudio = scenes.some(scene => scene.audioPath && scene.narrationStatus === 'current');
    const allCurrentWithoutSegments = scenes.every(scene => scene.narrationStatus === 'current' && !scene.audioPath);
    if (!hasSceneAudio && allCurrentWithoutSegments) return fallbackAudioPath;
    const outputPath = path.join(this.dataRoot, 'audio', `${productionId}_scene_mix_${timestamp}.m4a`);
    const args = ['-y'];
    for (const scene of scenes) {
      if (scene.narrationStatus === 'intentional_silence') {
        args.push('-f', 'lavfi', '-t', Number(scene.duration).toFixed(2), '-i', 'anullsrc=r=48000:cl=mono');
      } else {
        args.push('-i', scene.audioPath);
      }
    }
    const filters = scenes.map((scene, index) => `[${index}:a]aresample=48000,afade=t=in:st=0:d=0.015,apad,atrim=duration=${Number(scene.duration).toFixed(2)},asetpts=PTS-STARTPTS[a${index}]`);
    filters.push(`${scenes.map((_, index) => `[a${index}]`).join('')}concat=n=${scenes.length}:v=0:a=1[aout]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[aout]', '-c:a', 'aac', outputPath);
    await runFFmpeg(args);
    return outputPath;
  }

  buildSRT(scenes, productionId = null) {
    const time = seconds => {
      const ms = Math.max(0, Math.round(seconds * 1000));
      const hours = Math.floor(ms / 3600000);
      const minutes = Math.floor((ms % 3600000) / 60000);
      const secs = Math.floor((ms % 60000) / 1000);
      const millis = ms % 1000;
      return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
    };
    let cursor = 0;
    let index = 1;
    const blocks = [];
    for (let sceneIdx = 0; sceneIdx < scenes.length; sceneIdx++) {
      const scene = scenes[sceneIdx];
      const duration = Number(scene.duration);

      // Check for alignment JSON from high-precision TTS
      let alignment = null;
      if (productionId) {
        const alignPath = path.join(this.dataRoot, 'audio', 'scenes', productionId, `scene_${sceneIdx}_alignment.json`);
        try {
          if (require('fs').existsSync(alignPath)) {
            alignment = JSON.parse(require('fs').readFileSync(alignPath, 'utf8'));
          }
        } catch (_err) { /* ignore invalid alignment file */ }
      }

      if (alignment && alignment.characters && alignment.character_start_times_seconds) {
        const chars = alignment.characters;
        const starts = alignment.character_start_times_seconds;
        const ends = alignment.character_end_times_seconds;
        const words = [];
        let currentWord = '';
        let wordStart = null;
        let wordEnd = null;

        for (let i = 0; i < chars.length; i++) {
          const c = chars[i];
          if (/\S/.test(c)) {
            if (wordStart === null) wordStart = starts[i];
            wordEnd = ends[i];
            currentWord += c;
          } else if (currentWord) {
            words.push({ word: currentWord, start: wordStart, end: wordEnd });
            currentWord = '';
            wordStart = null;
            wordEnd = null;
          }
        }
        if (currentWord) words.push({ word: currentWord, start: wordStart, end: wordEnd });

        // Group into natural phrases
        let currentGroup = [];
        let currentLength = 0;
        for (let i = 0; i < words.length; i++) {
          const w = words[i];
          const endsWithPunct = /[.!?:;—,]$/.test(w.word);
          currentGroup.push(w);
          currentLength += w.word.length + 1;
          const shouldSplit = (endsWithPunct && currentGroup.length >= 2) ||
                              (currentLength >= 28) ||
                              (currentGroup.length >= 5) ||
                              (i === words.length - 1);
          if (shouldSplit && currentGroup.length > 0) {
            const phrase = currentGroup.map(item => item.word).join(' ');
            const startSec = cursor + currentGroup[0].start;
            const endSec = cursor + currentGroup[currentGroup.length - 1].end;
            blocks.push(`${index++}\n${time(startSec)} --> ${time(Math.max(endSec, startSec + 0.5))}\n${phrase}`);
            currentGroup = [];
            currentLength = 0;
          }
        }
        cursor += duration;
      } else {
        const words = scene.scriptText.trim().split(/\s+/).filter(Boolean);
        const groups = [];
        for (let offset = 0; offset < words.length; offset += 8) groups.push(words.slice(offset, offset + 8).join(' '));
        const perGroup = groups.length ? duration / groups.length : duration;
        for (const group of groups) {
          blocks.push(`${index++}\n${time(cursor)} --> ${time(cursor + perGroup)}\n${group}`);
          cursor += perGroup;
        }
        if (!groups.length) cursor += duration;
      }
    }
    return blocks.join('\n\n') + (blocks.length ? '\n' : '');
  }

  decorateScene(scene, productionId) {
    return {
      ...scene,
      assetUrl: scene.assetPath ? `/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(scene.id)}/asset?v=${scene.revision}` : null
    };
  }

  text(value, limit, label) {
    const output = String(value || '').trim();
    if (!output) throw this.error(`${label} is required`, 400);
    if (output.length > limit) throw this.error(`${label} must be ${limit.toLocaleString()} characters or less`, 400);
    return output;
  }

  array(value) {
    return Array.isArray(value) ? value.map(item => String(item)) : [];
  }

  async pathExists(filePath) {
    try {
      const stat = await fs.stat(filePath);
      return stat.isFile() && stat.size > 0;
    } catch (_error) {
      return false;
    }
  }

  error(message, status = 400, code, details) {
    const error = new Error(message);
    error.status = status;
    if (code) error.code = code;
    if (details) error.details = details;
    return error;
  }
}

module.exports = { SceneRepairService, buildInitialSceneManifest, scriptScenes };
