const path = require('path');
const fs = require('fs').promises;
const { Logger } = require('../utils/logger');
const { AIVideoGenerator } = require('../utils/ai-video-generator');
const { SceneRepairService, scriptScenes } = require('../utils/scene-repair-service');
const { VisualGroundingService } = require('../utils/visual-grounding-service');
const { MotionSceneRenderer, VALID_SCENE_TEMPLATES } = require('../utils/motion-scene-renderer');
const { ParallaxService } = require('../utils/parallax-service');
const { ThumbnailDesignerAgent } = require('./thumbnail-designer-agent');
const { runFFmpeg, getMediaDuration } = require('../utils/ffmpeg');
const { planScriptVisuals } = require('../utils/editorial/visual-planner');
const { assertStoryboardVoiceLock } = require('../utils/editorial/voice-profile');
const { buildCaptions, extractNarrationSegments } = require('../utils/editorial/caption-builder');
const { mixAudio, resolveMixSettings } = require('../utils/editorial/audio-mixer');
const {
  evaluateQc, extractContactSheetFrames, buildContactSheet, renderContactSheetHtml
} = require('../utils/editorial/qc-gate');

class ProductionManagementAgent {
  constructor(db, credentials) {
    this.db = db;
    this.credentials = credentials;
    this.logger = new Logger('ProductionManagement');
    this.pipeline = [];
    this.assets = new Map();
    this.aiVideoGenerator = new AIVideoGenerator(credentials, { db });
    this.sceneRepair = new SceneRepairService(db, this.aiVideoGenerator, { logger: this.logger });
    this.visualGrounding = new VisualGroundingService(credentials, { logger: this.logger });
    this.motionRenderer = new MotionSceneRenderer({ logger: this.logger });
    this.parallaxService = new ParallaxService({ logger: this.logger });
    // Blueprint step 7 mixer; injectable for tests.
    this.audioMixer = mixAudio;
    // Blueprint step 8 QC frame extraction; injectable for tests.
    this.qcFrameRunner = null;
  }

  async initialize() {
    this.logger.info('Initializing Production Management Agent...');
    await this.setupDirectories();
    await this.loadPipeline();
    return true;
  }

  async setupDirectories() {
    const dirs = [
      'data/production',
      'data/assets',
      'data/videos',
      'data/audio',
      'data/scripts',
      'temp/processing'
    ];

    for (const dir of dirs) {
      await fs.mkdir(path.join(__dirname, '..', dir), { recursive: true });
    }
  }

  async loadPipeline() {
    try {
      const pipeline = await this.db.getProductionPipeline();
      this.pipeline = pipeline || [];
    } catch (error) {
      this.logger.warn('No existing pipeline found, starting fresh');
    }
  }

  async processContent(contentData) {
    try {
      this.logger.info('Processing content for production...');
      
      const { strategy, thumbnail, seo, jobId = null } = contentData;
      // Blueprint step 5: plan visual beats (change at least every 7s)
      // before any media generation, for storyboard and legacy scripts alike.
      const planned = planScriptVisuals(contentData.script || {});
      const script = planned.script;
      // Blueprint step 6: one locked narrator + exact-narration captions.
      // Editorial (storyboard) productions fail clearly if the locked
      // voice is unavailable instead of silently switching voices.
      const editorial = Boolean(script.storyboard?.scenes?.length);
      const voiceProfile = editorial ? assertStoryboardVoiceLock(script.storyboard) : null;
      this.aiVideoGenerator.editorialNarration = editorial;
      this.aiVideoGenerator.voiceProfileId = voiceProfile?.id || null;
      const captions = buildCaptions(script);
      this.logger.info(
        `Visual plan: ${planned.report.beatCount} beats across ${planned.report.sceneCount} scenes ` +
        `(${planned.report.plannerBeatCount} planner-filled, ${planned.report.graphicBeatCount} graphic, ` +
        `max gap ${planned.report.maxGapSeconds}s)`
      );
      
      // Create production entry
      const productionId = this.generateProductionId();
      
      const productionData = {
        id: productionId,
        strategy,
        script,
        thumbnail,
        seo,
        status: 'processing',
        assets: {
          script: await this.processScript(script),
          thumbnail: await this.processThumbnail(thumbnail, script),
          audio: null, // Will be generated later
          video: null, // Will be generated later
          captions: null // Will be generated later
        },
        timeline: {
          created: new Date().toISOString(),
          scriptReady: new Date().toISOString(),
          thumbnailReady: new Date().toISOString(),
          audioGenerated: null,
          videoGenerated: null,
          captionsGenerated: null,
          readyForUpload: null
        },
        visualPlan: planned.report,
        packaging: contentData.packaging || script.packaging || script.storyboard?.packaging || null,
        voiceProfileId: voiceProfile?.id || null,
        audioMix: contentData.audioMix || script.audioMix || script.storyboard?.audioMix || null,
        captions: { cues: captions.cues, labels: captions.labels, style: captions.style },
        scheduledPublishTime: this.calculatePublishTime(strategy),
        priority: this.calculatePriority(strategy),
        estimatedDuration: script.duration,
        createdAt: new Date().toISOString()
      };
      productionData.jobId = jobId;
      
      // Add to pipeline
      this.pipeline.push(productionData);
      
      // Save to database
      await this.db.saveProductionData(productionData);
      
      // Generate video content
      await this.generateVideoContent(productionData);
      
      // Generate audio narration
      await this.generateAudioNarration(productionData);
      // Blueprint step 7: duck beds under narration + loudness normalise.
      await this.mixProductionAudio(productionData);
      
      // Generate captions
      await this.generateCaptions(productionData);
      
      // Final assembly
      await this.assembleVideo(productionData);

      // Blueprint step 8: QC gate + contact sheet + repair routing.
      // Editorial drafts that fail QC are flagged not publishable (G4)
      // and blocked at publish (G5); legacy flow is unaffected.
      await this.runQcGate(productionData);

      // Persist a scene-addressable production manifest for selective review and repair.
      const savedScenes = await this.sceneRepair.initializeProduction(productionData, this.aiVideoGenerator.lastVideoResult || {});

      // For native 9:16 Shorts (or when Remotion is selected), render the final MP4 with
      // Remotion HUD callouts and word-synced kinetic captions whenever real assets + audio exist
      // (even if the legacy Playwright slideshow assembler failed).
      const aspectRatio = productionData.assets?.video?.aspectRatio || productionData.script?.aspectRatio || '16:9';
      const narrationReady = await this.aiVideoGenerator.isUsableAudioFile(productionData.assets?.audio?.path);
      const shouldBurnSubtitles = aspectRatio === '9:16'
        || process.env.BURN_SUBTITLES_LONGFORM !== 'false'
        || productionData.strategy?.burnSubtitles === true;
      const canRemotionRender = narrationReady
        && savedScenes?.length > 0
        && savedScenes.every(s => s.assetPath && !String(s.assetPath).endsWith('.info'))
        && (aspectRatio === '9:16' || process.env.VIDEO_COMPOSITOR !== 'ffmpeg')
        && process.env.VIDEO_COMPOSITOR !== 'ffmpeg';
      if (canRemotionRender) {
        try {
          const remotionOut = path.join(__dirname, '..', 'data', 'videos', `${productionId}_final.mp4`);
          await this.sceneRepair.renderScenesWithRemotion({
            productionId,
            scenes: savedScenes,
            audioPath: productionData.assets.audio?.path || null,
            outputPath: remotionOut,
            aspectRatio,
            burnSubtitles: shouldBurnSubtitles,
            secondaryAssets: productionData.assets.video?.secondaryAssets || [],
            sceneBeats: productionData.assets.video?.sceneBeats || []
          });
          const stat = await fs.stat(remotionOut);
          productionData.assets.finalVideo = {
            ...(productionData.assets.finalVideo || {}),
            path: remotionOut,
            fileSize: stat.size,
            duration: productionData.estimatedDuration,
            generatedWith: 'AI',
            format: 'mp4',
            simulated: false,
            blockedReason: null,
            aspectRatio,
            resolution: aspectRatio === '9:16' ? '1080x1920' : '1920x1080',
            subtitlesBurned: shouldBurnSubtitles,
            provider: { actualProvider: 'remotion', model: 'remotion-hud', scenes: savedScenes.length }
          };
        } catch (remotionErr) {
          this.logger.warn(`Initial Remotion render fell back to previous finalVideo: ${remotionErr.message}`);
        }
      }

      // Mark as ready — or simulated / repair-required, when not publishable
      const simulated = Boolean(productionData.assets.finalVideo?.simulated);
      if (productionData.assets.qcReport && !productionData.assets.qcReport.publishable) {
        productionData.status = 'repair-required';
        this.logger.warn(
          `Content ${productionId} failed QC: ` +
          `${productionData.assets.qcReport.failures.map(f => f.checkId).join(', ')}. ` +
          'See repair plan; publishing is blocked until QC passes.');
      } else if (simulated) {
        productionData.status = 'simulated';
        this.logger.warn(`Content ${productionId} produced PLACEHOLDER assets only — it will NOT be uploaded. Check your AI provider keys and FFmpeg installation.`);
      } else {
        productionData.status = 'ready';
        productionData.timeline.readyForUpload = new Date().toISOString();
      }

      await this.db.updateProductionData(productionData);

      this.logger.info(`Content processing complete: ${productionId} (status: ${productionData.status})`);
      return productionData;
    } catch (error) {
      this.logger.error('Failed to process content:', error);
      throw error;
    }
  }

  generateProductionId() {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 15);
    const extra = Math.random().toString(36).substring(2, 15);
    return `prod_${timestamp}_${random}_${extra}`;
  }

  async processScript(script) {
    const scriptPath = path.join(__dirname, '..', 'data', 'scripts', `${Date.now()}_script.json`);
    
    // Create formatted script for TTS
    const ttsScript = this.formatScriptForTTS(script);
    
    // Save script files
    await fs.writeFile(scriptPath, JSON.stringify(script, null, 2));
    await fs.writeFile(
      scriptPath.replace('.json', '_tts.txt'), 
      ttsScript
    );
    
    return {
      originalPath: scriptPath,
      ttsPath: scriptPath.replace('.json', '_tts.txt'),
      duration: script.duration,
      sections: script.mainContent?.sections?.length || script.storyboard?.scenes?.length || 0,
      voiceProfileId: script.storyboard?.voiceProfileId || null
    };
  }

  formatScriptForTTS(script) {
    // Development beat scripts keep their exact TTS/scene sync; storyboard
    // and simple legacy scripts use the editorial narration source.
    const hasDevBeats = [script.hook, script.introduction, script.conclusion,
      ...(script.mainContent?.sections || [])].some(block => block?.beats?.length);
    if (script.storyboard?.scenes?.length || !hasDevBeats) {
    // Single narration source shared with the caption builder: storyboard
          // scenes are the exact narration; legacy scripts exclude greetings,
          // invented credibility and section-title announcements.
          return extractNarrationSegments(script)
            .map(segment => segment.narration)
            .join('\n\n') + '\n';
    }
    let ttsText = '';
    
    // Add hook
    if (script.hook) {
      ttsText += `${script.hook.text}\n\n`;
    }
    
    // Add introduction
    if (script.introduction) {
      ttsText += `${script.introduction.greeting}\n`;
      ttsText += `${script.introduction.topicIntro}\n`;
      ttsText += `${script.introduction.valueProposition}\n`;
      ttsText += `${script.introduction.credibility}\n\n`;
    }
    
    // Add main content (omit spoken "Section N:" prefixes so TTS matches scriptScenes 1:1)
    if (script.mainContent && script.mainContent.sections) {
      script.mainContent.sections.forEach((section) => {
        if (Array.isArray(section.content)) {
          section.content.forEach(line => {
            if (typeof line === 'string' && !line.startsWith('[')) {
              ttsText += `${line}\n`;
            }
          });
        } else if (section.steps) {
          section.steps.forEach(step => {
            ttsText += `${step.title}. ${step.description}\n`;
            ttsText += `${step.tip}\n`;
          });
        } else if (section.items) {
          section.items.forEach(item => {
            ttsText += `Number ${item.number}: ${item.title}. ${item.description}\n`;
          });
        } else if (typeof section.content === 'string') {
          ttsText += `${section.content}\n`;
        }
        
        ttsText += '\n';
      });
    }
    
    // Add conclusion
    if (script.conclusion) {
      script.conclusion.recap.forEach(line => {
        if (typeof line === 'string') {
          ttsText += `${line}\n`;
        }
      });
      ttsText += `\n${script.conclusion.finalThought}\n\n`;
    }
    
    // Add CTA
    if (script.callToAction) {
      ttsText += `${script.callToAction.subscribe}\n`;
      if (script.aspectRatio !== '9:16') {
        ttsText += `${script.callToAction.like}\n`;
        ttsText += `${script.callToAction.comment}\n`;
      }
    }
    
    return ttsText;
  }

  async processThumbnail(thumbnail, script) {
    try {
      // Try to generate AI thumbnail first
      const thumbnailScript = thumbnail.script || script || { title: thumbnail.title || 'Untitled Video' };
      const aiThumbnail = await this.aiVideoGenerator.generateThumbnail(thumbnailScript, 'ethereal');

      // generateThumbnail returns a simulated placeholder instead of throwing when
      // no image provider works; the designer's real image beats that placeholder.
      if (!aiThumbnail.simulated) {
        let finalPath = aiThumbnail.path;
        let finalDimensions = aiThumbnail.dimensions;
        let finalSize = aiThumbnail.fileSize;
        if (thumbnail?.concept?.primaryText) {
          try {
            const designer = new ThumbnailDesignerAgent(this.db, this.credentials);
            const overlaid = await designer.addTextOverlay(aiThumbnail.path, thumbnail.concept, 'ai');
            const optimized = await designer.optimizeForYouTube(overlaid, 'ai');
            finalPath = optimized;
            finalDimensions = { width: 1280, height: 720 };
            finalSize = await designer.getFileSize(optimized);
          } catch (overlayErr) {
            this.logger.warn(`Thumbnail text overlay skipped on AI image: ${overlayErr.message}`);
          }
        }
        return {
          path: finalPath,
          originalPath: aiThumbnail.path,
          concept: thumbnail?.concept || null,
          dimensions: finalDimensions,
          fileSize: finalSize,
          generatedWith: 'AI'
        };
      }
    } catch (error) {
      this.logger.error('AI thumbnail generation failed:', error);
    }

    // Fallback to original processing
    const productionThumbnailPath = path.join(
      __dirname, '..', 'data', 'assets',
      `thumbnail_${Date.now()}.jpg`
    );

    if (thumbnail.path && await fs.access(thumbnail.path).then(() => true).catch(() => false)) {
      const originalBuffer = await fs.readFile(thumbnail.path);
      await fs.mkdir(path.dirname(productionThumbnailPath), { recursive: true });
      await fs.writeFile(productionThumbnailPath, originalBuffer);
      return {
        path: productionThumbnailPath,
        originalPath: thumbnail.path,
        dimensions: thumbnail.dimensions || { width: 1792, height: 1024 },
        fileSize: thumbnail.fileSize || 0
      };
    }

    // Create placeholder
    await fs.mkdir(path.dirname(productionThumbnailPath), { recursive: true });
    await fs.writeFile(productionThumbnailPath + '.placeholder', 'Thumbnail placeholder');
    return {
      path: productionThumbnailPath + '.placeholder',
      originalPath: thumbnail.path,
      dimensions: thumbnail.dimensions || { width: 1792, height: 1024 },
      fileSize: 0,
      simulated: true
    };
  }

  calculatePublishTime(strategy) {
    // Use strategy's recommended time or calculate optimal time
    if (strategy.bestPublishTime) {
      return strategy.bestPublishTime;
    }
    
    // Default: next optimal publishing window
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    tomorrow.setHours(14, 0, 0, 0); // 2 PM default
    
    return tomorrow.toISOString();
  }

  calculatePriority(strategy) {
    let priority = 50; // Base priority
    
    // Adjust based on estimated views
    if (strategy.estimatedViews > 100000) priority += 30;
    else if (strategy.estimatedViews > 50000) priority += 20;
    else if (strategy.estimatedViews > 10000) priority += 10;
    
    // Adjust based on trend score
    if (strategy.competitorAnalysis && strategy.competitorAnalysis.length > 0) {
      priority += 10;
    }
    
    // Time sensitivity
    const hoursUntilPublish = (new Date(strategy.bestPublishTime) - new Date()) / (1000 * 60 * 60);
    if (hoursUntilPublish < 24) priority += 20;
    else if (hoursUntilPublish < 48) priority += 10;
    
    return Math.min(100, priority);
  }

  async generateVideoContent(productionData) {
    this.logger.info('Generating AI video content...');
    
    try {
      const { script, strategy } = productionData;
      const aspectRatio = script?.aspectRatio || (strategy?.requestedLengthKey === 'short' ? '9:16' : '16:9');
      const scenePrompts = this.createVisualPromptsFromScript(script);
      const visualAssets = [];
      const secondaryAssets = [];
      const sceneBeats = [];
      const groundedCallouts = [];
      const profile = await this.db.getChannelProfile?.() || {};
      const visualStyle = profile.visual_style || 'ethereal';
      
      for (const spec of scenePrompts) {
        const promptText = typeof spec === 'string' ? spec : spec.prompt;
        const rawPrompt = typeof spec === 'object' && spec.hasCustomPrompt === true;
        const beatSpecs = Array.isArray(spec?.beatSpecs) ? spec.beatSpecs : [];
        const beat0Spec = beatSpecs[0] || {};
        const beat0Template = beat0Spec.motionSpec?.template || (VALID_SCENE_TEMPLATES.has(beat0Spec.visualMode) ? beat0Spec.visualMode : null);
        let chosenAsset = null;

        if (beat0Template) {
          try {
            const motionOut = path.join(__dirname, '..', 'data', 'assets', `motion_${productionData.id}_${visualAssets.length}_0.mp4`);
            chosenAsset = await this.motionRenderer.renderSceneClip({
              spec: beat0Spec.motionSpec || { template: beat0Template, title: spec.label, subtitle: '' },
              outputPath: motionOut,
              aspectRatio,
              duration: 5.0
            });
          } catch (motionErr) {
            this.logger.warn(`Motion scene render fell back to AI visual on "${spec.label}": ${motionErr.message}`);
          }
        }

        if (!chosenAsset) {
          const assets = await this.aiVideoGenerator.generateVisualAssets(promptText, visualStyle, 1, { aspectRatio, rawPrompt });
          chosenAsset = assets[0];
        }

        if (chosenAsset && String(chosenAsset).endsWith('.info') && process.env.DISABLE_MOTION_FALLBACK !== 'true') {
          try {
            const fallbackOut = path.join(__dirname, '..', 'data', 'assets', `motion_${productionData.id}_${visualAssets.length}_fallback.mp4`);
            chosenAsset = await this.motionRenderer.renderSceneClip({
              spec: beat0Spec.motionSpec || { template: 'timeline_flow', title: spec.label || 'Key Turning Point', nodes: [spec.label || 'Origin', 'Turning Point', 'Result'] },
              outputPath: fallbackOut,
              aspectRatio,
              duration: 5.0
            });
          } catch (_fallbackErr) { /* retain .info so assembly check catches if headless unavailable */ }
        }

        let sceneCallouts = Array.isArray(spec?.callouts) ? spec.callouts : [];

        const isRasterAsset = chosenAsset && !String(chosenAsset).endsWith('.info') && !String(chosenAsset).endsWith('.mp4');
        if (sceneCallouts.length && isRasterAsset) {
          let grounded = await this.visualGrounding.groundCallouts({
            assetPath: chosenAsset,
            assetType: 'image',
            callouts: sceneCallouts,
            sceneLabel: spec.label || '',
            scriptText: spec.scriptText || ''
          });

          if (grounded.missingLabels?.length) {
            const targetList = grounded.missingLabels.map(m => m.label).join(', ');
            this.logger.warn(`Scene "${spec.label}" missing callout object(s) (${targetList}); retrying with macro object-only prompt...`);
            const retryPrompt = `Macro 3D educational scientific cutaway clearly showing ${targetList} in crisp detail, ${spec.scriptText || ''}, clean dark studio lighting, NO characters, NO bunny, NO text or labels`;
            const retryAssets = await this.aiVideoGenerator.generateVisualAssets(retryPrompt, visualStyle, 1, { aspectRatio, rawPrompt: true });
            const retryPath = retryAssets[0];
            if (retryPath && !String(retryPath).endsWith('.info')) {
              const regrounded = await this.visualGrounding.groundCallouts({
                assetPath: retryPath,
                assetType: 'image',
                callouts: sceneCallouts,
                sceneLabel: spec.label || '',
                scriptText: spec.scriptText || ''
              });
              if (regrounded.callouts.length >= grounded.callouts.length) {
                chosenAsset = retryPath;
                grounded = regrounded;
              }
            }
          }
          sceneCallouts = grounded.callouts;
        }

        if (chosenAsset && !String(chosenAsset).endsWith('.info') && !String(chosenAsset).endsWith('.mp4') && typeof this.visualGrounding?.auditSceneVisual === 'function') {
          let visualAudit = await this.visualGrounding.auditSceneVisual({
            assetPath: chosenAsset,
            assetType: 'image',
            prompt: promptText,
            sceneLabel: spec.label || '',
            scriptText: spec.scriptText || '',
            topic: spec.topic || strategy?.topic || script?.title || ''
          });
          for (let attempt = 0; attempt < 1 && visualAudit?.passed === false && visualAudit.improvedPrompt; attempt++) {
            this.logger.warn(`Scene "${spec.label}" failed subject visual audit (${visualAudit.reason}); regenerating hero composition (attempt ${attempt + 1})...`);
            const fixedAssets = await this.aiVideoGenerator.generateVisualAssets(
              visualAudit.improvedPrompt,
              visualStyle,
              1,
              { aspectRatio, rawPrompt: true }
            );
            const fixedPath = fixedAssets[0];
            if (!fixedPath || String(fixedPath).endsWith('.info')) break;
            const reAudit = await this.visualGrounding.auditSceneVisual({
              assetPath: fixedPath,
              assetType: 'image',
              prompt: visualAudit.improvedPrompt,
              sceneLabel: spec.label || '',
              scriptText: spec.scriptText || '',
              topic: spec.topic || strategy?.topic || script?.title || ''
            });
            if (reAudit?.passed !== false) {
              chosenAsset = fixedPath;
              if (sceneCallouts.length) {
                const regrounded = await this.visualGrounding.groundCallouts({
                  assetPath: chosenAsset,
                  assetType: 'image',
                  callouts: sceneCallouts,
                  sceneLabel: spec.label || '',
                  scriptText: spec.scriptText || ''
                });
                sceneCallouts = regrounded.callouts;
              }
              break;
            }
            visualAudit = reAudit;
          }
        }

        if (chosenAsset && !String(chosenAsset).endsWith('.info') && !String(chosenAsset).endsWith('.mp4')) {
          if (beat0Spec.visualMode === 'hero_parallax' && process.env.ENABLE_25D_PARALLAX !== 'false') {
            try {
              const pOut = path.join(__dirname, '..', 'data', 'assets', `parallax_${productionData.id}_${visualAssets.length}_0.mp4`);
              chosenAsset = await this.parallaxService.renderHeroParallaxClip({
                imagePath: chosenAsset,
                outputPath: pOut,
                cameraPreset: beat0Spec.camera || 'push_in',
                aspectRatio,
                duration: 5.0
              });
            } catch (pErr) {
              this.logger.warn(`2.5D hero parallax skipped on "${spec.label}": ${pErr.message}`);
            }
          }
        }

        const extraPrompts = aspectRatio !== '9:16'
          ? (Array.isArray(spec?.beatPrompts) && spec.beatPrompts.length > 1
              ? spec.beatPrompts.slice(1, 6)
              : (spec?.secondaryPrompt ? [spec.secondaryPrompt] : []))
          : [];
        const extraBeatPaths = [];
        if (chosenAsset && !String(chosenAsset).endsWith('.info')) {
          for (let bOffset = 0; bOffset < extraPrompts.length; bOffset++) {
            const beatPrompt = extraPrompts[bOffset];
            const bSpec = beatSpecs[bOffset + 1] || {};
            const bTemplate = bSpec.motionSpec?.template || (VALID_SCENE_TEMPLATES.has(bSpec.visualMode) ? bSpec.visualMode : null);
            if (!beatPrompt && !bTemplate) continue;
            try {
              if (bTemplate) {
                const bMotionOut = path.join(__dirname, '..', 'data', 'assets', `motion_${productionData.id}_${visualAssets.length}_${bOffset + 1}.mp4`);
                const clipPath = await this.motionRenderer.renderSceneClip({
                  spec: bSpec.motionSpec || { template: bTemplate, title: bSpec.text || spec.label },
                  outputPath: bMotionOut,
                  aspectRatio,
                  duration: 4.5
                });
                extraBeatPaths.push(clipPath);
              } else {
                const bRoll = await this.aiVideoGenerator.generateVisualAssets(beatPrompt, visualStyle, 1, { aspectRatio, rawPrompt: true });
                if (bRoll?.[0] && !String(bRoll[0]).endsWith('.info')) {
                  extraBeatPaths.push(bRoll[0]);
                }
              }
            } catch (_bRollErr) { /* additional beat is optional enhancement */ }
          }
        }
        const secondaryAsset = extraBeatPaths[0] || null;
        const beatGroup = [chosenAsset, ...extraBeatPaths].filter(p => p && !String(p).endsWith('.info'));

        visualAssets.push(chosenAsset);
        secondaryAssets.push(secondaryAsset);
        sceneBeats.push(beatGroup);
        groundedCallouts.push(sceneCallouts);
      }

      productionData.assets.groundedCallouts = groundedCallouts;
      productionData.assets.video = {
        visualAssets: visualAssets,
        secondaryAssets,
        sceneBeats,
        visualPlan: productionData.visualPlan || null,
        visualBeats: (script.storyboard?.scenes || script.mainContent?.sections || [])
          .flatMap(scene => (scene.visualBeats || []).map(beat => ({ sceneId: scene.sceneId || null, ...beat }))),
        duration: productionData.estimatedDuration,
        format: 'mp4',
        aspectRatio,
        resolution: aspectRatio === '9:16' ? '1080x1920' : '1920x1080',
        fps: 30,
        generatedWith: 'AI'
      };
      
      productionData.timeline.videoGenerated = new Date().toISOString();
      
      return visualAssets;
    } catch (error) {
      this.logger.error('AI video content generation failed:', error);
      // Fallback to placeholder
      return await this.createVideoElements(productionData);
    }
  }

  async createVideoElements(productionData) {
    const { script } = productionData;
    const elements = [];
    
    // Title slide
    elements.push({
      type: 'title_slide',
      content: script.title,
      duration: 3,
      style: 'modern',
      animation: 'fade_in'
    });
    
    // Content sections
    if (script.mainContent && script.mainContent.sections) {
      script.mainContent.sections.forEach((section) => {
        // Section title
        elements.push({
          type: 'section_title',
          content: section.title,
          duration: 2,
          style: 'minimal',
          animation: 'slide_in'
        });
        
        // Content visuals
        if (section.type === 'list_items' && section.items) {
          section.items.forEach(item => {
            elements.push({
              type: 'list_item',
              content: {
                number: item.number,
                title: item.title,
                description: item.description
              },
              duration: 15,
              style: 'countdown',
              animation: 'zoom_in'
            });
          });
        } else if (section.type === 'solution_steps' && section.steps) {
          section.steps.forEach(step => {
            elements.push({
              type: 'step',
              content: {
                number: step.number,
                title: step.title,
                description: step.description
              },
              duration: 20,
              style: 'tutorial',
              animation: 'step_by_step'
            });
          });
        } else {
          // Generic content slide
          elements.push({
            type: 'content_slide',
            content: section.title,
            duration: section.duration || 30,
            style: 'informative',
            animation: 'fade_transition'
          });
        }
      });
    }
    
    // Conclusion slide
    elements.push({
      type: 'conclusion',
      content: 'Key Takeaways',
      duration: 5,
      style: 'summary',
      animation: 'reveal'
    });
    
    // Subscribe reminder
    elements.push({
      type: 'subscribe_reminder',
      content: 'Subscribe for More!',
      duration: 3,
      style: 'call_to_action',
      animation: 'bounce'
    });
    
    return elements;
  }

  async generateAudioNarration(productionData) {
    this.logger.info('Generating AI audio narration...');
    
    try {
      const audioPath = path.join(__dirname, '..', 'data', 'audio', `${productionData.id}_narration.mp3`);
      const blueprints = scriptScenes(productionData.script || {});

      // Generate TTS per scene (when <= 15 scenes) so every scene matches exact spoken boundaries
      // and Remotion plays each scene audio seamlessly with 0.00s drift.
      if (blueprints.length > 0 && blueprints.length <= 15) {
        const sceneDir = path.join(__dirname, '..', 'data', 'audio', 'scenes', productionData.id);
        await fs.mkdir(sceneDir, { recursive: true });
        const sceneAudio = [];
        let perSceneOk = true;
        let lastEvidence = {};

        for (let idx = 0; idx < blueprints.length; idx++) {
          const text = String(blueprints[idx].scriptText || '').trim();
          const outPath = path.join(sceneDir, `${String(idx).padStart(3, '0')}_r1.mp3`);
          try {
            const generated = await this.aiVideoGenerator.generateTTSAudio(text || blueprints[idx].label, outPath);
            const usable = await this.aiVideoGenerator.isUsableAudioFile(generated);
            if (!usable) {
              perSceneOk = false;
              break;
            }
            const evidence = this.aiVideoGenerator.lastNarrationResult || {};
            lastEvidence = evidence;
            let rawDuration = 5;
            try {
              rawDuration = await this.aiVideoGenerator.getMediaDuration(generated);
            } catch (_err) { /* keep default */ }
            // Add 0.75s breathing tail so 0.55s visual crossfade overlaps cleanly in silence after speech ends
            const duration = Number((Math.max(1.5, rawDuration) + 0.75).toFixed(2));
            sceneAudio.push({
              audioPath: generated,
              rawDuration,
              duration,
              provider: evidence.provider || null,
              model: evidence.model || null,
              generatedAt: evidence.generatedAt || new Date().toISOString()
            });
          } catch (sceneErr) {
            this.logger.warn(`Per-scene TTS failed on scene ${idx}: ${sceneErr.message}`);
            perSceneOk = false;
            break;
          }
        }

        if (perSceneOk && sceneAudio.length === blueprints.length) {
          const inputs = sceneAudio.flatMap(item => ['-i', item.audioPath]);
          const filters = sceneAudio.map((item, idx) => `[${idx}:a]aresample=48000,afade=t=in:st=0:d=0.015,apad,atrim=duration=${item.duration.toFixed(2)},asetpts=PTS-STARTPTS[a${idx}]`).join(';')
            + `;${sceneAudio.map((_, idx) => `[a${idx}]`).join('')}concat=n=${sceneAudio.length}:v=0:a=1[aout]`;
          await runFFmpeg(['-y', ...inputs, '-filter_complex', filters, '-map', '[aout]', '-c:a', 'libmp3lame', '-b:a', '192k', audioPath]);

          const totalSec = Math.round(sceneAudio.reduce((sum, item) => sum + item.duration, 0));
          const formattedDur = `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
          productionData.estimatedDuration = formattedDur;
          productionData.assets.sceneAudio = sceneAudio;
          productionData.assets.audio = {
            path: audioPath,
            duration: formattedDur,
            format: 'mp3',
            generatedWith: 'AI',
            quality: 'high',
            status: 'ready',
            simulated: false,
            provider: lastEvidence.provider || 'gemini',
            model: lastEvidence.model || null,
            externalTaskId: null,
            generatedAt: new Date().toISOString(),
            cost: lastEvidence.cost || {},
            error: null,
            intentionalSilence: false
          };
          productionData.timeline.audioGenerated = new Date().toISOString();
          return audioPath;
        }
      }

      // Single-shot fallback
      const ttsText = await fs.readFile(productionData.assets.script.ttsPath, 'utf8');
      
      // Generate audio using AI TTS and retain the provider evidence returned by the generator.
      const generatedPath = await this.aiVideoGenerator.generateTTSAudio(ttsText, audioPath, {
        editorial: Boolean(productionData.script.storyboard?.scenes?.length),
        voiceProfileId: productionData.voiceProfileId || undefined,
        format: productionData.script.storyboard?.format || null
      });
      const evidence = this.aiVideoGenerator.lastNarrationResult || {};
      const usable = await this.aiVideoGenerator.isUsableAudioFile(generatedPath);

      productionData.assets.audio = {
        path: generatedPath,
        duration: productionData.estimatedDuration,
        format: 'mp3',
        generatedWith: 'AI',
        quality: usable ? 'high' : null,
        status: usable ? 'ready' : 'unavailable',
        simulated: !usable,
        provider: evidence.provider || null,
        model: evidence.model || null,
        voiceProfileId: evidence.voiceProfileId || productionData.voiceProfileId || null,
        voiceId: evidence.voiceId || null,
        language: evidence.language || null,
        externalTaskId: evidence.externalTaskId || null,
        generatedAt: evidence.generatedAt || new Date().toISOString(),
        cost: evidence.cost || {},
        error: usable ? null : 'No live narration provider returned usable audio',
        intentionalSilence: false
      };

      if (usable) productionData.timeline.audioGenerated = new Date().toISOString();
      return generatedPath;
    } catch (error) {
      this.logger.error('AI audio generation failed:', error);
      return await this.simulateAudioGeneration(productionData, error);
    }
  }

  async mixProductionAudio(productionData) {
    const audio = productionData.assets.audio;
    if (!audio || audio.simulated || !audio.path) return audio;
    const editorial = Boolean(productionData.script.storyboard?.scenes?.length);
    const config = productionData.audioMix || {};
    const settings = resolveMixSettings(config.settings || config);
    const musicPath = config.musicPath || null;
    const sceneSoundPath = config.sceneSoundPath || null;
    let durationSec = null;
    try {
      durationSec = await getMediaDuration(audio.path);
    } catch (_error) {
      durationSec = Number(productionData.estimatedDuration) || null;
    }
    const mixedPath = path.join(
      __dirname, '..', 'data', 'audio', `${productionData.id}_mixed.mp3`
    );
    try {
      const result = await this.audioMixer({
        narrationPath: audio.path,
        musicPath,
        sceneSoundPath,
        outputPath: mixedPath,
        durationSec,
        settings,
        editorial
      });
      audio.mix = {
        status: result.status,
        profileId: result.profileId,
        settings: result.settings,
        ducking: result.ducking || null,
        beds: result.beds || [],
        musicPath,
        sceneSoundPath,
        targetLufs: result.targetLufs,
        targetTruePeakDb: result.targetTruePeakDb,
        measuredLufs: result.measured?.integratedLufs ?? null,
        measuredTruePeakDb: result.measured?.truePeakDb ?? null,
        loudness: result.loudness || null,
        linear: result.linear ?? null,
        error: result.error || null
      };
      if (result.status === 'ready' && result.path) {
        audio.narrationPath = audio.path;
        audio.path = result.path;
        audio.mixed = true;
        this.logger.info(
          `Audio mixed: ${audio.mix.measuredLufs} LUFS, ${audio.mix.measuredTruePeakDb} dBTP ` +
          `(target ${result.targetLufs} LUFS / <=${result.targetTruePeakDb} dBTP)`
        );
      } else {
        // Legacy/unmeasured: keep the narration file, but say so plainly.
        this.logger.warn(`Audio mix not verified (${result.status}): ${result.error || 'no measurement'}`);
      }
    } catch (error) {
      // Editorial loudness failures block assembly instead of shipping
      // unmeasured audio; narration evidence stays on the asset.
      audio.mix = {
        status: 'failed',
        profileId: settings.profileId,
        settings,
        musicPath,
        sceneSoundPath,
        targetLufs: settings.targetLufs,
        targetTruePeakDb: settings.truePeakDb,
        measuredLufs: error.evidence?.measured?.integratedLufs ?? null,
        measuredTruePeakDb: error.evidence?.measured?.truePeakDb ?? null,
        loudness: error.evidence?.loudness || null,
        errorCode: error.code || null,
        error: error.message
      };
      audio.status = 'loudness-unverified';
      this.logger.error('Audio mix failed loudness verification:', error);
    }
    return audio;
  }

  async generateCaptions(productionData) {
    this.logger.info('Generating captions...');

    const built = buildCaptions(productionData.script);
    const captionsDir = path.join(__dirname, '..', 'data', 'captions');
    const captionsPath = path.join(captionsDir, `${productionData.id}_captions.srt`);
    const vttPath = path.join(captionsDir, `${productionData.id}_captions.vtt`);
    const assPath = path.join(captionsDir, `${productionData.id}_captions.ass`);

    await fs.mkdir(captionsDir, { recursive: true });
    await fs.writeFile(captionsPath, built.srt);
    await fs.writeFile(vttPath, built.vtt);
    await fs.writeFile(assPath, built.ass);

    productionData.assets.captions = {
      path: captionsPath,
      vttPath,
      assPath,
      format: 'srt',
      language: 'en',
      autoGenerated: true,
      cues: built.cues,
      labels: built.labels,
      style: built.style,
      srt: built.srt,
      vtt: built.vtt,
      ass: built.ass
    };
    productionData.captions = {
      cues: built.cues, labels: built.labels, style: built.style
    };

    productionData.timeline.captionsGenerated = new Date().toISOString();

    return captionsPath;
  }

  async createSRTCaptions(productionData) {
    return buildCaptions(productionData.script).srt;
  }

  async assembleVideo(productionData) {
    this.logger.info('Assembling final AI-generated video...');
    
    try {
      const finalVideoPath = path.join(__dirname, '..', 'data', 'videos', `${productionData.id}_final.mp4`);
      const narrationReady = await this.aiVideoGenerator.isUsableAudioFile(productionData.assets.audio?.path);
      if (productionData.assets.audio?.mix?.status === 'failed') {
        this.logger.warn('Final assembly is blocked: editorial audio mix failed loudness verification.');
        return await this.simulateVideoAssembly(productionData, 'Audio loudness not verified');
      }
      if (!narrationReady && productionData.assets.audio?.intentionalSilence !== true) {
        this.logger.warn('Final assembly is blocked until narration succeeds or the operator explicitly confirms an intentional silent video.');
        return await this.simulateVideoAssembly(productionData, 'Narration is missing');
      }

      // Use AI Video Generator to create the final video
      const producedPath = await this.aiVideoGenerator.generateVideo(
        productionData.script,
        productionData.assets.video.visualAssets || [],
        productionData.assets.audio.path,
        finalVideoPath,
        {
          jobId: productionData.jobId,
          productionId: productionData.id,
          estimatedDuration: productionData.estimatedDuration
        }
      );

      // The generator falls back to a placeholder .info file when it cannot render
      if (!producedPath || path.extname(producedPath).toLowerCase() !== '.mp4') {
        return await this.simulateVideoAssembly(productionData);
      }

      // Get file stats
      const stats = await fs.stat(finalVideoPath);
      
      const aspectRatio = productionData.assets.video?.aspectRatio
        || productionData.script?.aspectRatio
        || (productionData.strategy?.requestedLengthKey === 'short' ? '9:16' : '16:9');

      const storyboard = productionData.script.storyboard;
      productionData.assets.finalVideo = {
        path: finalVideoPath,
        fileSize: stats.size,
        duration: productionData.estimatedDuration || storyboard?.targetSeconds || null,
        generatedWith: 'AI',
        aspectRatio,
        resolution: aspectRatio === '9:16' ? '1080x1920' : '1920x1080',
        fps: 30,
        format: 'mp4',
        provider: this.aiVideoGenerator.lastVideoResult || { actualProvider: 'slideshow', model: 'local-ffmpeg' }
      };
      productionData.containsSyntheticMedia = Boolean(
        this.aiVideoGenerator.lastVideoResult?.actualProvider &&
        !['slideshow', 'simulation'].includes(this.aiVideoGenerator.lastVideoResult.actualProvider)
      );
      
      this.logger.info('AI video assembly complete');
      return finalVideoPath;
    } catch (error) {
      this.logger.error('AI video assembly failed:', error);
      // Fallback to simulation
      return await this.simulateVideoAssembly(productionData);
    }
  }

  /**
   * Blueprint step 8: automated QC after assembly. Editorial (storyboard)
   * productions get a schema-conforming QC report, an HTML contact sheet
   * (ffmpeg frames when a real draft exists, labelled placeholders
   * otherwise) and a per-stage scene-repair plan on their assets.
   * Legacy productions skip QC entirely.
   */
  async runQcGate(productionData) {
    const storyboard = productionData.script?.storyboard;
    if (!storyboard?.scenes?.length) return null;

    const packaging = productionData.packaging || productionData.script.packaging || null;
    const report = evaluateQc({
      storyboard,
      packaging,
      assets: productionData.assets,
      evidence: {
        title: productionData.seo?.title || productionData.script.title || null,
        thumbnailText: productionData.assets.thumbnail?.text || null
      }
    });

    const qcDir = path.join(__dirname, '..', 'data', 'qc');
    const framesDir = path.join(qcDir, `${productionData.id}-frames`);
    const finalVideo = productionData.assets.finalVideo || {};
    const frames = await extractContactSheetFrames({
      videoPath: finalVideo.simulated ? null : finalVideo.path,
      storyboard,
      outputDir: framesDir,
      ...(this.qcFrameRunner ? { runner: this.qcFrameRunner } : {})
    }).catch(error => storyboard.scenes.map(scene => ({
      sceneId: scene.sceneId, framePath: '', placeholder: true,
      notes: `Frame extraction failed: ${error.message}`
    })));
    report.frames = frames.map(frame => ({
      sceneId: frame.sceneId,
      framePath: frame.framePath || '',
      notes: frame.notes
    }));

    const sheet = buildContactSheet({
      storyboard, packaging, qcReport: report,
      captions: productionData.assets.captions, frames
    });
    // Frames live in <id>-frames/ beside the sheet HTML.
    for (const scene of sheet.scenes) {
      if (scene.frameSrc) scene.frameSrc = `${productionData.id}-frames/${scene.frameSrc}`;
    }
    const html = renderContactSheetHtml(sheet);
    const contactSheetPath = path.join(qcDir, `${productionData.id}_contact-sheet.html`);
    await fs.mkdir(qcDir, { recursive: true });
    await fs.writeFile(contactSheetPath, html);

    productionData.assets.qcReport = report;
    productionData.assets.contactSheet = { path: contactSheetPath, html, scenes: sheet.scenes };
    productionData.assets.repairPlan = report.repairPlan;
    productionData.qcReport = report;
    productionData.repairPlan = report.repairPlan;
    if (productionData.assets.finalVideo) {
      productionData.assets.finalVideo.publishable = report.publishable;
    }
    this.logger.info(
      `QC verdict: ${report.verdict}` +
      (report.failures.length
        ? ` (blockers: ${report.failures.map(f => f.checkId).join(', ')})`
        : ' — ready for G4 review'));
    return report;
  }

  async getPipelineStatus() {
    return this.pipeline.map(item => ({
      id: item.id,
      title: item.script?.title || 'Untitled',
      status: item.status,
      priority: item.priority,
      scheduledPublishTime: item.scheduledPublishTime,
      progress: this.calculateProgress(item)
    }));
  }

  calculateProgress(productionData) {
    const milestones = [
      'scriptReady',
      'thumbnailReady',
      'audioGenerated',
      'videoGenerated',
      'captionsGenerated',
      'readyForUpload'
    ];
    
    const completed = milestones.filter(milestone => 
      productionData.timeline[milestone] !== null
    ).length;
    
    return Math.round((completed / milestones.length) * 100);
  }

  async getNextReadyContent() {
    const ready = this.pipeline
      .filter(item => item.status === 'ready')
      .sort((a, b) => b.priority - a.priority);
    
    return ready[0] || null;
  }

  // Helper method to create 1-to-1 object-first visual prompts per scene
  createVisualPromptsFromScript(script) {
    // Editorial storyboard: one development-shaped prompt object per scene,
    // carrying planned visual beats so generation follows the beat plan.
    if (script.storyboard?.scenes?.length) {
      return script.storyboard.scenes.map(scene => {
        const beats = (scene.visualBeats || [])
          .map(beat => `${beat.atSec}s ${beat.change}`).join('; ');
        return {
          topic: script?.metadata?.strategy?.topic || script?.title || '',
          label: scene.onScreenText || scene.sceneId,
          scriptText: scene.narration,
          prompt: `${scene.visual || scene.onScreenText || script.title}. ` +
            `Visual beats: ${beats}. Clear visual storytelling, no captions or on-screen text.`,
          secondaryPrompt: null,
          beatPrompts: (scene.visualBeats || []).map(beat => beat.change),
          beatTexts: [scene.narration],
          beatSpecs: scene.visualBeats || [],
          hasCustomPrompt: true,
          callouts: []
        };
      });
    }
    return scriptScenes(script || {}).map(scene => ({
      topic: script?.metadata?.strategy?.topic || script?.title || '',
      label: scene.label,
      scriptText: scene.scriptText,
      prompt: scene.prompt,
      secondaryPrompt: scene.secondaryPrompt || null,
      beatPrompts: Array.isArray(scene.beatPrompts) ? scene.beatPrompts : [],
      beatTexts: Array.isArray(scene.beatTexts) ? scene.beatTexts : [],
      beatSpecs: Array.isArray(scene.beatSpecs) ? scene.beatSpecs : [],
      hasCustomPrompt: Boolean(scene.hasCustomPrompt),
      callouts: Array.isArray(scene.callouts) ? scene.callouts : []
    }));
  }

  // Fallback simulation methods
  async simulateAudioGeneration(productionData, failure = null) {
    const audioPath = path.join(__dirname, '..', 'data', 'audio', `${productionData.id}_narration.mp3`);
    
    await fs.writeFile(audioPath + '.info', JSON.stringify({
      message: 'AI TTS audio would be generated here',
      timestamp: new Date().toISOString()
    }, null, 2));
    
    productionData.assets.audio = {
      path: audioPath + '.info',
      duration: productionData.estimatedDuration,
      format: 'mp3',
      status: 'unavailable',
      simulated: true,
      provider: this.aiVideoGenerator.lastNarrationResult?.provider || 'simulation',
      model: this.aiVideoGenerator.lastNarrationResult?.model || null,
      voiceProfileId: this.aiVideoGenerator.lastNarrationResult?.voiceProfileId || productionData.voiceProfileId || null,
      voiceId: this.aiVideoGenerator.lastNarrationResult?.voiceId || null,
      externalTaskId: this.aiVideoGenerator.lastNarrationResult?.externalTaskId || null,
      generatedAt: this.aiVideoGenerator.lastNarrationResult?.generatedAt || new Date().toISOString(),
      cost: this.aiVideoGenerator.lastNarrationResult?.cost || { billed: false },
      error: failure?.message || this.aiVideoGenerator.lastNarrationResult?.error || 'No live narration provider is configured',
      intentionalSilence: false
    };
    
    return audioPath + '.info';
  }

  async simulateVideoAssembly(productionData, reason = null) {
    const finalVideoPath = path.join(__dirname, '..', 'data', 'videos', `${productionData.id}_final.mp4`);
    
    const assemblyInstructions = {
      message: 'AI video would be assembled here',
      blockedReason: reason,
      assets: productionData.assets,
      timestamp: new Date().toISOString()
    };
    
    await fs.writeFile(
      finalVideoPath + '.assembly.json',
      JSON.stringify(assemblyInstructions, null, 2)
    );
    
    productionData.assets.finalVideo = {
      path: finalVideoPath + '.assembly.json',
      fileSize: 0,
      duration: productionData.estimatedDuration,
      simulated: true,
      blockedReason: reason
    };
    
    return finalVideoPath + '.assembly.json';
  }
}

module.exports = { ProductionManagementAgent };
