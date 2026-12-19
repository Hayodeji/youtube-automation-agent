const fs = require('fs').promises;
const path = require('path');
const { runFFmpeg } = require('./ffmpeg');
const { Logger } = require('./logger');
const { CaptionAlignmentService } = require('./caption-alignment-service');
const { RemotionRendererService } = require('./remotion-renderer');
const { VisualGroundingService } = require('./visual-grounding-service');
const { scriptScenes } = require('./scene-repair-service');

const LAYOUTS = new Set(['blur', 'crop', 'stacked']);

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || minimum));
}

function sentence(value = '') {
  return String(value).trim().split(/(?<=[.!?])\s+/)[0]?.trim() || '';
}

function truncate(value, maximum) {
  const normalized = String(value || '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= maximum) return normalized;
  return `${normalized.slice(0, Math.max(0, maximum - 1)).trim()}…`;
}

function srtTime(seconds) {
  const milliseconds = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const hours = Math.floor(milliseconds / 3600000);
  const minutes = Math.floor((milliseconds % 3600000) / 60000);
  const secs = Math.floor((milliseconds % 60000) / 1000);
  const millis = milliseconds % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

class ShortsRepurposingService {
  constructor(db, publishing, options = {}) {
    this.db = db;
    this.publishing = publishing;
    this.logger = options.logger || new Logger('ShortsRepurposing');
    this.dataRoot = options.dataRoot || path.join(__dirname, '..', 'data', 'shorts');
    this.width = Number(options.width || 1080);
    this.height = Number(options.height || 1920);
    this.runFFmpeg = options.runFFmpeg || runFFmpeg;
    this.captionAlignment = options.captionAlignment || new CaptionAlignmentService({ logger: this.logger });
    this.remotionRenderer = options.remotionRenderer || new RemotionRendererService({ logger: this.logger });
    this.visualGrounding = options.visualGrounding || new VisualGroundingService({}, { logger: this.logger });
  }

  async propose(productionId, input = {}) {
    const bundle = await this.requireSource(productionId);
    const existing = await this.db.listShortClips(productionId);
    if (existing.length && input.replace !== true) return existing;
    if (existing.some(clip => ['approved', 'scheduled', 'uploading', 'published', 'reconciliation_required'].includes(clip.status))) {
      const error = new Error('Approved, scheduled, or published Shorts cannot be replaced');
      error.status = 409;
      throw error;
    }

    const count = Math.round(clamp(input.count || 3, 1, 5));
    const sourceScenes = bundle.scenes || [];
    const scenes = sourceScenes.filter(scene =>
      scene.assetPath && scene.status === 'ready' &&
      ['current', 'intentional_silence'].includes(scene.narrationStatus)
    );
    if (!scenes.length || scenes.length !== sourceScenes.length) {
      const error = new Error('Every source scene must be rebuilt and current before creating Short drafts');
      error.status = 409;
      throw error;
    }

    const sourceTitle = bundle.editorData?.title || bundle.seo?.title || bundle.script?.title || bundle.strategy?.topic || 'Untitled video';
    const windows = this.selectWindows(scenes, count);
    const baseTime = this.nextPublishBase(bundle);
    const inheritedEvidence = this.inheritedEvidence(bundle);
    const clips = windows.map((window, position) => {
      const lead = window.scenes[0];
      const hook = sentence(lead.scriptText) || lead.label || sourceTitle;
      const baseTitle = count === 1 && sourceTitle.length <= 72 ? sourceTitle : hook;
      const cleanWordTrim = baseTitle.length <= 68
        ? baseTitle
        : baseTitle.slice(0, 68).replace(/\s+\S*$/, '').trim();
      const title = truncate(cleanWordTrim || baseTitle, 96);
      return {
        productionId,
        position,
        title,
        description: truncate(`A quick takeaway from ${sourceTitle}. Watch the full video on this channel. #Shorts`, 5000),
        tags: [...new Set([...(bundle.seo?.tags || []), 'Shorts'])].slice(0, 15),
        sourceSceneIds: window.scenes.map(scene => scene.id),
        startSeconds: window.startSeconds,
        duration: window.duration,
        layout: count === 1 ? 'blur' : (position === 1 ? 'crop' : position === 2 ? 'stacked' : 'blur'),
        rationale: count === 1 && window.scenes.length > 1
          ? `Full-episode story summary across ${window.scenes.map(scene => scene.label).join(' → ')}.`
          : `Selected from ${window.scenes.map(scene => scene.label).join(', ')} as a self-contained vertical excerpt.`,
        status: 'proposed',
        publishTime: new Date(baseTime.getTime() + position * 86400000).toISOString(),
        privacyStatus: 'private',
        inheritedEvidence
      };
    });
    return this.db.replaceShortClips(productionId, clips);
  }

  selectWindows(scenes, requestedCount) {
    const timeline = [];
    let cursor = 0;
    for (const scene of scenes) {
      const duration = clamp(scene.duration || 5, 1, 180);
      timeline.push({ ...scene, startSeconds: cursor, duration });
      cursor += duration;
    }

    // For a single paired vertical Short, build a true end-to-end summary spine:
    // Opening Hook + key turning-point body chapters + Conclusion verdict.
    if (requestedCount === 1 && timeline.length >= 3) {
      const hookScene = timeline[0];
      const conclusionScene = [...timeline].reverse().find(scene =>
        /conclusion|verdict|takeaway|legacy/i.test(String(scene.label || ''))
      );
      const bodyScenes = timeline.filter(scene => {
        if (scene.id === hookScene.id) return false;
        if (conclusionScene && scene.id === conclusionScene.id) return false;
        const label = String(scene.label || '').trim().toLowerCase();
        return !['introduction', 'intro', 'conclusion', 'call to action', 'wrapping up', 'outro'].includes(label);
      });
      const selected = [hookScene];
      if (conclusionScene && (hookScene.duration + conclusionScene.duration) >= 32 && (hookScene.duration + conclusionScene.duration) <= 65) {
        selected.push(conclusionScene);
      } else {
        if (bodyScenes.length >= 4) {
          const idxA = Math.floor(bodyScenes.length * 0.2);
          const idxB = Math.max(idxA + 1, Math.floor(bodyScenes.length * 0.45));
          const idxC = Math.max(idxB + 1, Math.min(bodyScenes.length - 1, Math.floor(bodyScenes.length * 0.72)));
          selected.push(bodyScenes[idxA], bodyScenes[idxB], bodyScenes[idxC]);
        } else if (bodyScenes.length >= 2) {
          selected.push(bodyScenes[Math.floor(bodyScenes.length * 0.3)]);
          selected.push(bodyScenes[Math.floor(bodyScenes.length * 0.65)]);
        } else if (bodyScenes.length === 1) {
          selected.push(bodyScenes[0]);
        }
        if (conclusionScene) selected.push(conclusionScene);
      }
      const rawTotal = selected.reduce((sum, s) => sum + Number(s.duration || 0), 0);
      return [{
        scenes: selected,
        startSeconds: selected[0].startSeconds,
        duration: selected.length === 2
          ? Number(Math.min(58, Math.max(32, rawTotal)).toFixed(2))
          : (selected.length >= 3 ? Number(Math.min(52, Math.max(36, rawTotal)).toFixed(2)) : Math.min(180, rawTotal))
      }];
    }

    const count = Math.min(requestedCount, timeline.length);
    const anchorIndexes = [];
    for (let index = 0; index < count; index++) {
      anchorIndexes.push(Math.min(timeline.length - 1, Math.floor(index * timeline.length / count)));
    }
    return [...new Set(anchorIndexes)].map(anchorIndex => {
      const selected = [timeline[anchorIndex]];
      let total = selected[0].duration;
      let next = anchorIndex + 1;
      while (total < 20 && next < timeline.length && total + timeline[next].duration <= 60) {
        selected.push(timeline[next]);
        total += timeline[next].duration;
        next++;
      }
      let previous = anchorIndex - 1;
      while (total < 15 && previous >= 0 && total + timeline[previous].duration <= 60) {
        selected.unshift(timeline[previous]);
        total += timeline[previous].duration;
        previous--;
      }
      return {
        scenes: selected,
        startSeconds: selected[0].startSeconds,
        duration: Math.min(180, total)
      };
    });
  }

  async update(productionId, clipId, input = {}) {
    const clip = await this.requireClip(productionId, clipId);
    if (['approved', 'scheduled', 'uploading', 'published', 'reconciliation_required'].includes(clip.status)) {
      const error = new Error('This Short is locked after approval');
      error.status = 409;
      throw error;
    }
    const changes = {};
    if (input.title !== undefined) {
      const title = String(input.title).trim();
      if (!title || title.length > 100) throw new Error('Short title must be between 1 and 100 characters');
      changes.title = title;
    }
    if (input.description !== undefined) changes.description = String(input.description).trim().slice(0, 5000);
    if (input.tags !== undefined) {
      const tags = Array.isArray(input.tags) ? input.tags : String(input.tags).split(',');
      changes.tags = [...new Set(tags.map(tag => String(tag).trim()).filter(Boolean))].slice(0, 30);
    }
    if (input.layout !== undefined) {
      if (!LAYOUTS.has(input.layout)) throw new Error('Short layout must be blur, crop, or stacked');
      changes.layout = input.layout;
    }
    if (input.publishTime !== undefined) {
      const date = new Date(input.publishTime);
      if (Number.isNaN(date.getTime())) throw new Error('Short publish time is invalid');
      changes.publishTime = date.toISOString();
    }
    if (input.privacyStatus !== undefined) {
      if (!['private', 'unlisted', 'public'].includes(input.privacyStatus)) throw new Error('Short privacy is invalid');
      changes.privacyStatus = input.privacyStatus;
    }
    if (clip.status === 'rendered' && changes.layout !== undefined && changes.layout !== clip.layout) {
      changes.status = 'proposed';
      changes.outputPath = null;
      changes.captionsPath = null;
    }
    return this.db.updateShortClip(clipId, changes);
  }

  async render(productionId, clipId) {
    const bundle = await this.requireSource(productionId);
    const clip = await this.requireClip(productionId, clipId);
    if (['approved', 'scheduled', 'uploading', 'published', 'reconciliation_required'].includes(clip.status)) {
      const error = new Error('This Short is locked after approval');
      error.status = 409;
      throw error;
    }
    const sourceVideo = bundle.assets?.finalVideo?.path;
    await this.requireFile(sourceVideo, 'The approved source MP4 is missing');
    const sourceScenes = (bundle.scenes || []).filter(scene => clip.sourceSceneIds.includes(scene.id));
    if (!sourceScenes.length) throw new Error('The selected source scenes no longer exist');

    const directory = path.join(this.dataRoot, productionId);
    await fs.mkdir(directory, { recursive: true });
    const outputPath = path.join(directory, `${clip.id}.mp4`);
    const captionsPath = path.join(directory, `${clip.id}.srt`);
    await fs.writeFile(captionsPath, this.buildCaptions(sourceScenes, clip.duration), 'utf8');
    await this.db.updateShortClip(clip.id, { status: 'rendering', error: null });

    try {
      const useRemotion = this.width >= 720
        && process.env.SHORTS_COMPOSITOR !== 'ffmpeg'
        && sourceScenes.every(scene => scene.assetPath && !String(scene.assetPath).endsWith('.info'));

      let renderedWithRemotion = false;
      let renderedDuration = clip.duration;
      const tempAudioFiles = [];
      if (useRemotion) {
        try {
          const allScenesList = bundle.scenes || [];
          const blueprints = scriptScenes(bundle.script || {});
          const bundleSceneBeats = bundle.assets?.video?.sceneBeats || [];
          const bundleSecondaryAssets = bundle.assets?.video?.secondaryAssets || [];
          let enrichedScenes = [];

          // If this Short spans multiple chapters of a long-form video, condense into
          // a tight 38-52s full-story summary reel using exact sentence audio slices.
          const summarySegments = await this.buildSummarySegments({
            directory,
            clipId: clip.id,
            sourceScenes,
            allScenesList,
            blueprints,
            bundleSceneBeats,
            layout: clip.layout
          });
          let shortFadeSeconds = enrichedScenes.length > 1 ? 0.35 : 0;
          if (summarySegments.length >= 2) {
            summarySegments.forEach(s => { if (s.tempAudioPath) tempAudioFiles.push(s.tempAudioPath); });
            enrichedScenes = summarySegments;
            shortFadeSeconds = 0.34;
            const rawSum = summarySegments.reduce((sum, s) => sum + Number(s.duration || 0), 0);
            renderedDuration = Number(Math.max(5, rawSum - Math.max(0, summarySegments.length - 1) * shortFadeSeconds).toFixed(2));
            await fs.writeFile(captionsPath, this.buildCaptions(summarySegments, renderedDuration), 'utf8');
          } else {
            for (const scene of sourceScenes) {
              const scenePos = Number.isFinite(Number(scene.position)) ? Number(scene.position) : 0;
              const bp = blueprints[scenePos] || {};
              const alignPath = scene.audioPath
                ? path.join(path.dirname(scene.audioPath), `scene_${scenePos}_alignment.json`)
                : null;
              const aligned = await this.captionAlignment.alignSceneWords({
                audioPath: scene.audioPath,
                scriptText: scene.scriptText,
                duration: scene.duration,
                alignmentJsonPath: alignPath
              });
              const beatAssetPaths = (Array.isArray(bundleSceneBeats[scenePos]) && bundleSceneBeats[scenePos].length)
                ? bundleSceneBeats[scenePos]
                : [scene.assetPath, bundleSecondaryAssets[scenePos]].filter(Boolean);
              const beatTexts = Array.isArray(bp.beatTexts) ? bp.beatTexts : [];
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
              let callouts = Array.isArray(scene.callouts) ? scene.callouts : [];
              const isRaster = scene.assetPath && !String(scene.assetPath).toLowerCase().endsWith('.mp4');
              const needsGrounding = callouts.some(c => c?.grounded !== true);
              if (callouts.length && needsGrounding && isRaster) {
                const grounded = await this.visualGrounding.groundCallouts({
                  assetPath: scene.assetPath,
                  assetType: scene.assetType || 'image',
                  callouts,
                  sceneLabel: scene.label,
                  scriptText: scene.scriptText
                });
                callouts = grounded.callouts;
              }
              enrichedScenes.push({
                ...scene,
                assetType: scene.assetType === 'video' ? 'video' : 'image',
                fitMode: clip.layout === 'crop' ? 'cover' : 'blur-stack',
                sfx: scene.sfx || bp.sfx || null,
                beatSfx: Array.isArray(bp.beatSfx) ? bp.beatSfx : [],
                beatAssetPaths,
                beatTimings,
                words: aligned.words,
                callouts
              });
            }
          }

          const allHaveAudio = enrichedScenes.every(s => Boolean(s.audioPath));
          await this.remotionRenderer.renderVideo({
            scenes: enrichedScenes,
            audioPath: allHaveAudio ? null : bundle.assets?.audio?.path || null,
            outputPath,
            aspectRatio: '9:16',
            fadeSeconds: shortFadeSeconds,
            relatedVideoCta: { enabled: true, text: 'Tap full video here' }
          });
          renderedWithRemotion = true;
        } catch (remotionErr) {
          this.logger.warn(`Remotion Short render failed, falling back to FFmpeg: ${remotionErr.message}`);
        } finally {
          await Promise.all(tempAudioFiles.map(f => fs.unlink(f).catch(() => {})));
        }
      }

      if (!renderedWithRemotion) {
        const filter = this.videoFilter(clip.layout, captionsPath);
        await this.runFFmpeg([
          '-y', '-ss', String(clip.startSeconds), '-i', sourceVideo, '-t', String(clip.duration),
          '-filter_complex', filter, '-map', '[shortv]', '-map', '0:a:0?',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
          '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-shortest', outputPath
        ]);
      }

      await this.runFFmpeg(['-v', 'error', '-i', outputPath, '-f', 'null', '-']);
      const stats = await fs.stat(outputPath);
      if (!stats.isFile() || stats.size <= 0) throw new Error('Renderer returned an empty Short');
      return this.db.updateShortClip(clip.id, {
        status: 'rendered', outputPath, captionsPath, duration: renderedDuration, error: null,
        renderedAt: new Date().toISOString()
      });
    } catch (error) {
      await this.db.updateShortClip(clip.id, { status: 'failed', error: error.message });
      throw error;
    }
  }

  splitFlowingClauses(text = '') {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
    const clauses = [];
    for (const s of sentences) {
      // Split long compound sentences on natural clause boundaries so each beat runs ~4-7s
      const parts = s.split(/(?:,\s+|\s+)(?=(?:but|while|through)\b)/i);
      if (parts.length === 2 && parts[0].split(/\s+/).length >= 6 && parts[1].split(/\s+/).length >= 5) {
        clauses.push(`${parts[0].trim()},`, parts[1].trim());
      } else {
        clauses.push(s.trim());
      }
    }
    return clauses;
  }

  async buildContinuousTwoActSummary({ directory, clipId, allScenesList = [], blueprints = [], bundleSceneBeats = [], layout = 'crop' }) {
    const hookScene = allScenesList[0];
    const conclusionScene = [...allScenesList].reverse().find(scene =>
      /conclusion|verdict|takeaway|legacy/i.test(String(scene.label || ''))
    );
    if (!hookScene || !conclusionScene || hookScene.id === conclusionScene.id) return [];
    if (!hookScene.audioPath || !conclusionScene.audioPath) return [];
    const combinedRaw = Number(hookScene.duration || 0) + Number(conclusionScene.duration || 0);
    if (combinedRaw < 30 || combinedRaw > 68) return [];

    // Build semantic visual pool from every non-chart asset in the episode
    const isSkipAsset = p => {
      const b = path.basename(p || '').toLowerCase();
      return !b || b.startsWith('motion_') || /_1_1\.|_6_5\.|_3_4\.|thumb|subscribe|tv|ledger|boardroom/.test(b);
    };
    const visualPool = [];
    const seenPath = new Set();
    for (let i = 0; i < allScenesList.length; i++) {
      const sc = allScenesList[i];
      const pos = Number.isFinite(Number(sc.position)) ? Number(sc.position) : i;
      const bp = blueprints[pos] || {};
      const beatTexts = Array.isArray(bp.beatTexts) ? bp.beatTexts : [sc.scriptText];
      const assets = Array.isArray(bundleSceneBeats[pos]) && bundleSceneBeats[pos].length
        ? bundleSceneBeats[pos]
        : [sc.assetPath];
      for (let bi = 0; bi < assets.length; bi++) {
        const assetPath = assets[bi];
        if (!assetPath || seenPath.has(assetPath) || isSkipAsset(assetPath)) continue;
        seenPath.add(assetPath);
        const name = path.basename(assetPath).toLowerCase();
        const kw = [sc.label, beatTexts[bi] || sc.scriptText, name].join(' ').toLowerCase();
        const isWideHero = /contract|boardroom|intro|cta|_3_1_|_6_1_/.test(name);
        visualPool.push({
          assetPath,
          name,
          kw,
          pos,
          bi,
          isCta: /cta/i.test(name) || /call to action/i.test(sc.label || ''),
          isOpenHero: /conclusion/.test(name),
          fitMode: (layout !== 'crop' || isWideHero) ? 'blur-stack' : 'cover',
          objectPosition: /conclusion/.test(name) ? '62% 50%' : '50% 50%'
        });
      }
    }

    const closingCtaEntry = visualPool.find(v => v.isCta) || visualPool[visualPool.length - 1] || null;
    const stopWords = new Set(['their', 'there', 'which', 'where', 'about', 'after', 'every', 'would', 'could', 'first', 'almost', 'built', 'years', 'nearly', 'right', 'people']);
    const pickVisualForClause = (clauseText, usedSet, preferHero = false) => {
      if (preferHero) {
        const hero = visualPool.find(v => v.isOpenHero && !v.isCta && !usedSet.has(v.assetPath));
        if (hero) {
          usedSet.add(hero.assetPath);
          return hero;
        }
      }
      const words = String(clauseText || '').toLowerCase().replace(/[^a-z0-9\s$]/g, ' ').split(/\s+/).filter(w => w.length >= 2 && !stopWords.has(w));
      let best = null;
      let bestScore = -999;
      for (const candidate of visualPool) {
        if (usedSet.has(candidate.assetPath) || candidate.isCta) continue;
        let score = 0;
        for (const w of words) {
          if (w.length < 4 && !/^\$?1$|^ww2$/.test(w)) continue;
          if (candidate.kw.includes(w.slice(0, Math.min(6, w.length)))) score += 3;
        }
        // Prefer rich character/body story assets over generic Hook props (quill, silhouette)
        if (candidate.pos === 0 && candidate.bi > 0) score -= 25;
        if (/intro|pharmac|kettle|syrup|contract|cooler|contour|bottle|ww2|_3_1_|_7_1_|_7_2_|_2_0_|_5_3_/.test(candidate.name)) score += 3;
        if (/intro|7_2|_3_1_|_7_1_|conclusion/.test(candidate.name)) score += 2;
        if (candidate.isOpenHero) score -= 2;
        if (score > bestScore) {
          bestScore = score;
          best = candidate;
        }
      }
      if (!best) best = visualPool.find(v => !usedSet.has(v.assetPath) && !v.isCta) || visualPool[0];
      if (best) usedSet.add(best.assetPath);
      return best;
    };

    const usedVisuals = new Set();
    const actSpecs = [
      { scene: hookScene, isHook: true, leadPad: 0.08, tailPad: 0.24 },
      { scene: conclusionScene, isHook: false, leadPad: 0.24, tailPad: 0.35 }
    ];
    const output = [];

    for (let aIdx = 0; aIdx < actSpecs.length; aIdx++) {
      const spec = actSpecs[aIdx];
      const sc = spec.scene;
      const pos = Number.isFinite(Number(sc.position)) ? Number(sc.position) : aIdx;
      const bp = blueprints[pos] || {};
      const alignPath = path.join(path.dirname(sc.audioPath), `scene_${pos}_alignment.json`);
      const aligned = await this.captionAlignment.alignSceneWords({
        audioPath: sc.audioPath,
        scriptText: sc.scriptText,
        duration: sc.duration,
        alignmentJsonPath: alignPath
      });
      if (!aligned.words.length) return [];

      // Strip trailing bridge line ("Let's rewind...", "Join us...") cleanly on sentence end
      let spokenText = String(sc.scriptText || '').trim();
      let trimEndSec = Number(sc.duration || 26);
      let actWords = aligned.words;
      const sentences = spokenText.split(/(?<=[.!?])\s+/).filter(Boolean);
      const lastSentence = sentences[sentences.length - 1] || '';
      if (spec.isHook && sentences.length >= 3 && /let's rewind|let's explore|join us|in this video|subscribe/i.test(lastSentence)) {
        const dropCount = lastSentence.split(/\s+/).filter(Boolean).length;
        actWords = aligned.words.slice(0, Math.max(1, aligned.words.length - dropCount));
        trimEndSec = Math.min(trimEndSec, Number(actWords[actWords.length - 1]?.end || trimEndSec) + 0.04);
        spokenText = sentences.slice(0, -1).join(' ');
      }

      const clauses = this.splitFlowingClauses(spokenText);
      if (clauses.length < 2 || !actWords.length) return [];

      const rawExtractDur = Number(Math.max(2, trimEndSec).toFixed(3));
      const paddedDur = Number((spec.leadPad + rawExtractDur + spec.tailPad).toFixed(2));
      const segAudioPath = path.join(directory, `${clipId}_act_${aIdx}.wav`);
      const delayMs = Math.round(spec.leadPad * 1000);
      const fadeOutSt = Math.max(0.05, rawExtractDur - 0.03);
      await this.runFFmpeg([
        '-y', '-ss', '0.000', '-t', rawExtractDur.toFixed(3), '-i', sc.audioPath,
        '-af', `afade=t=in:st=0:d=0.02,afade=t=out:st=${fadeOutSt.toFixed(3)}:d=0.025,adelay=${delayMs}:all=1,apad=pad_dur=${spec.tailPad.toFixed(3)}`,
        '-t', paddedDur.toFixed(3),
        '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', segAudioPath
      ]);

      const shiftedWords = actWords.map(w => ({
        word: w.word,
        start: Math.max(0, Number((spec.leadPad + Number(w.start)).toFixed(3))),
        end: Math.min(paddedDur - 0.05, Math.max(0.05, Number((spec.leadPad + Number(w.end)).toFixed(3))))
      }));

      const clauseRanges = this.captionAlignment.alignBeatTimings({
        beatTexts: clauses,
        words: actWords,
        duration: rawExtractDur
      });

      const beatTimings = [];
      for (let ci = 0; ci < clauses.length; ci++) {
        const r = clauseRanges[ci] || { startSec: 0, endSec: rawExtractDur };
        const isVeryFirst = aIdx === 0 && ci === 0;
        const isVeryLast = aIdx === 1 && ci === clauses.length - 1;
        const vis = (isVeryLast && closingCtaEntry)
          ? closingCtaEntry
          : pickVisualForClause(clauses[ci], usedVisuals, isVeryFirst);
        if (!vis) continue;
        const st = ci === 0 ? 0 : Number((spec.leadPad + r.startSec).toFixed(3));
        const en = ci === clauses.length - 1 ? paddedDur : Number((spec.leadPad + r.endSec).toFixed(3));
        beatTimings.push({
          assetPath: vis.assetPath,
          startSec: st,
          endSec: Math.max(st + 0.5, en),
          fitMode: vis.fitMode,
          objectPosition: vis.objectPosition
        });
      }
      if (!beatTimings.length) return [];

      const leadVis = beatTimings[0];
      const ext = path.extname(leadVis.assetPath).toLowerCase();
      output.push({
        id: `${sc.id}_act_${aIdx}`,
        label: sc.label,
        scriptText: spokenText,
        duration: paddedDur,
        assetType: ['.mp4', '.mov', '.webm'].includes(ext) ? 'video' : 'image',
        assetPath: leadVis.assetPath,
        beatAssetPaths: beatTimings.map(b => b.assetPath),
        beatTimings,
        fitMode: leadVis.fitMode,
        objectPosition: leadVis.objectPosition,
        audioPath: segAudioPath,
        tempAudioPath: segAudioPath,
        sfx: bp.sfx || 'whoosh',
        words: shiftedWords,
        callouts: []
      });
    }

    const estTotal = output.reduce((s, o) => s + o.duration, 0) - 0.34;
    if (output.length !== 2 || estTotal < 30 || estTotal > 60) return [];
    return output;
  }

  async buildSummarySegments({ directory, clipId, sourceScenes = [], allScenesList = [], blueprints = [], bundleSceneBeats = [], layout = 'crop' }) {
    if (sourceScenes.length < 2 || !sourceScenes.every(s => s.audioPath)) return [];

    const twoActResult = await this.buildContinuousTwoActSummary({
      directory, clipId, allScenesList, blueprints, bundleSceneBeats, layout
    });
    if (twoActResult.length === 2) return twoActResult;

    // Locate strongest mascot/hero visual across the episode for Beat 0 when Hook[0] is a chart
    const heroScored = [];
    for (let i = 0; i < allScenesList.length; i++) {
      const sc = allScenesList[i];
      const pos = Number.isFinite(Number(sc.position)) ? Number(sc.position) : i;
      const beats = Array.isArray(bundleSceneBeats[pos]) ? bundleSceneBeats[pos] : [sc.assetPath];
      for (let bi = 0; bi < beats.length; bi++) {
        const bpAsset = beats[bi];
        if (!bpAsset) continue;
        const name = path.basename(bpAsset).toLowerCase();
        if (name.startsWith('motion_')) continue;
        let score = 0;
        if (/conclusion/.test(name)) score += 10;
        else if (/intro/.test(name)) score += 7;
        else if (/cta/.test(name)) score += 6;
        else if (/cooler|contour|bottle|pair/.test(name)) score += 4;
        if (/bunny/.test(sc.visualPrompt || '') && beats.length === 1) score += 4;
        if (/subscribe|ledger|tv|boardroom|bottling|ww2/.test(name)) score -= 3;
        if (score > 0) heroScored.push({ path: bpAsset, score });
      }
    }
    heroScored.sort((a, b) => b.score - a.score);
    const heroCandidate = heroScored.map(h => h.path);

    const closingCtaAsset = [...allScenesList]
      .reverse()
      .map((sc, _i, arr) => bundleSceneBeats[sc.position ?? (allScenesList.length - 1 - arr.indexOf(sc))]?.[0] || sc.assetPath)
      .find(p => p && !path.basename(p).toLowerCase().startsWith('motion_')) || null;

    const chosenBeats = [];
    let totalDur = 0;
    const isFillerText = txt => /rewind|subscribe to|like this video|comment below|watch the next/i.test(txt || '');
    const isUnwantedVisual = asset => /motion_|_1_1\.|_6_5\.|_3_4\./i.test(path.basename(asset || ''));

    for (let sIdx = 0; sIdx < sourceScenes.length; sIdx++) {
      const scene = sourceScenes[sIdx];
      const pos = Number.isFinite(Number(scene.position)) ? Number(scene.position) : sIdx;
      const bp = blueprints[pos] || {};
      const beatTexts = Array.isArray(bp.beatTexts) ? bp.beatTexts : [];
      if (!beatTexts.length) continue;

      const alignPath = path.join(path.dirname(scene.audioPath), `scene_${pos}_alignment.json`);
      const aligned = await this.captionAlignment.alignSceneWords({
        audioPath: scene.audioPath,
        scriptText: scene.scriptText,
        duration: scene.duration,
        alignmentJsonPath: alignPath
      });
      const ranges = this.captionAlignment.alignBeatTimings({
        beatTexts,
        words: aligned.words,
        duration: scene.duration
      });
      const visuals = Array.isArray(bundleSceneBeats[pos]) && bundleSceneBeats[pos].length
        ? bundleSceneBeats[pos]
        : [scene.assetPath];

      const isHook = sIdx === 0 || /hook/i.test(scene.label || '');
      const isConclusion = /conclusion|verdict|takeaway|legacy/i.test(scene.label || '') || sIdx === sourceScenes.length - 1;
      let rawIndices;
      if (isHook) {
        rawIndices = [0];
      } else if (isConclusion) {
        rawIndices = beatTexts.map((_, idx) => idx);
      } else {
        // Pick the single strongest turning-point beat per middle chapter
        const candidates = beatTexts
          .map((txt, idx) => {
            if (!String(txt || '').trim() || isFillerText(txt)) return null;
            const r = ranges[idx];
            if (!r) return null;
            const dur = Number(r.endSec || 0) - Number(r.startSec || 0);
            if (dur < 3.0 || dur > 12.5) return null;
            const vis = visuals[idx] || visuals[visuals.length - 1] || scene.assetPath;
            let score = 0;
            if (!isUnwantedVisual(vis)) score += 6;
            if (/\$1|dollar|bottl|contour|dark|copycat|troop|soldier|5 cents|million|secret|breakthrough/i.test(txt)) score += 4;
            if (dur >= 4.5 && dur <= 10.5) score += 2;
            return { idx, score };
          })
          .filter(Boolean)
          .sort((a, b) => b.score - a.score);
        rawIndices = candidates.length ? [candidates[0].idx] : [];
      }

      for (const bIdx of rawIndices) {
        const text = String(beatTexts[bIdx] || '').trim();
        if (!text || isFillerText(text)) continue;
        const r = ranges[bIdx] || ranges[ranges.length - 1];
        if (!r) continue;
        const startSec = Math.max(0, Number(r.startSec || 0));
        const endSec = Math.max(startSec + 1.5, Number(r.endSec || scene.duration));
        const durSec = Number((endSec - startSec).toFixed(2));
        if (!isConclusion && totalDur + durSec > 32) continue;
        if (totalDur + durSec > 54) continue;

        let assetPath = visuals[bIdx] || visuals[visuals.length - 1] || scene.assetPath;
        if (chosenBeats.length === 0 && (path.basename(assetPath).toLowerCase().startsWith('motion_') || !/conclusion|intro|cta/i.test(assetPath)) && heroCandidate[0]) {
          assetPath = heroCandidate[0];
        } else if (path.basename(assetPath).toLowerCase().startsWith('motion_') && heroCandidate[0]) {
          const sceneAlt = visuals.find(v => v && !isUnwantedVisual(v));
          if (sceneAlt) assetPath = sceneAlt;
        }
        chosenBeats.push({
          scene,
          pos,
          bIdx,
          text,
          startSec,
          endSec,
          durSec,
          assetPath,
          words: aligned.words,
          sfx: (Array.isArray(bp.beatSfx) && bp.beatSfx[bIdx]) || bp.sfx || 'whoosh'
        });
        totalDur += durSec;
      }
    }

    if (chosenBeats.length < 3) return [];
    const output = [];
    const usedVisuals = new Set();
    for (let i = 0; i < chosenBeats.length; i++) {
      const item = chosenBeats[i];
      const isLast = i === chosenBeats.length - 1;
      const segAudioPath = path.join(directory, `${clipId}_seg_${i}.wav`);
      const extractStart = Math.max(0, item.startSec - 0.02);
      const extractDur = Number(((item.endSec + 0.04) - extractStart).toFixed(3));
      const leadPad = i === 0 ? 0.08 : 0.24;
      const tailPad = isLast ? 0.35 : 0.22;
      const paddedDur = Number((leadPad + extractDur + tailPad).toFixed(2));
      const delayMs = Math.round(leadPad * 1000);
      const fadeOutSt = Math.max(0.05, extractDur - 0.03);
      await this.runFFmpeg([
        '-y', '-ss', extractStart.toFixed(3), '-t', extractDur.toFixed(3), '-i', item.scene.audioPath,
        '-af', `afade=t=in:st=0:d=0.02,afade=t=out:st=${fadeOutSt.toFixed(3)}:d=0.025,adelay=${delayMs}:all=1,apad=pad_dur=${tailPad.toFixed(3)}`,
        '-t', paddedDur.toFixed(3),
        '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', segAudioPath
      ]);
      const shiftedWords = (item.words || [])
        .filter(w => {
          const mid = (Number(w.start) + Number(w.end)) / 2;
          return mid > item.startSec + 0.01 && mid < item.endSec - 0.01;
        })
        .map(w => ({
          word: w.word,
          start: Math.max(0, Number((leadPad + Number(w.start) - extractStart).toFixed(3))),
          end: Math.min(paddedDur - 0.05, Math.max(0.05, Number((leadPad + Number(w.end) - extractStart).toFixed(3))))
        }));
      let chosenVisual = (isLast && closingCtaAsset) ? closingCtaAsset : item.assetPath;
      if (!isLast && usedVisuals.has(chosenVisual)) {
        const freshHero = heroCandidate.find(c => !usedVisuals.has(c) && c !== closingCtaAsset);
        if (freshHero) chosenVisual = freshHero;
      }
      usedVisuals.add(chosenVisual);
      const baseName = path.basename(chosenVisual).toLowerCase();
      const isMotionChart = baseName.startsWith('motion_');
      const isWideFramedHero = /contract|boardroom|intro|cta|_3_1_|_6_1_/.test(baseName);
      const objectPosition = /conclusion/.test(baseName) ? '62% 50%' : '50% 50%';
      const ext = path.extname(chosenVisual).toLowerCase();
      output.push({
        id: `${item.scene.id}_sum_${i}`,
        label: item.scene.label,
        scriptText: item.text,
        duration: paddedDur,
        assetType: ['.mp4', '.mov', '.webm'].includes(ext) ? 'video' : 'image',
        assetPath: chosenVisual,
        beatAssetPaths: [chosenVisual],
        fitMode: (layout === 'blur' || isMotionChart || isWideFramedHero) ? 'blur-stack' : 'cover',
        objectPosition,
        audioPath: segAudioPath,
        tempAudioPath: segAudioPath,
        sfx: item.sfx,
        words: shiftedWords,
        callouts: []
      });
    }
    return output;
  }

  videoFilter(layout, captionsPath) {
    const escapedCaptions = path.resolve(captionsPath)
      .replaceAll('\\', '/')
      .replace(':', '\\:')
      .replaceAll("'", "\\'");
    const subtitles = `subtitles='${escapedCaptions}':force_style='FontName=Arial,FontSize=18,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=3,Shadow=1,Alignment=2,MarginV=170'`;
    if (layout === 'crop') {
      return `[0:v]scale=${this.width}:${this.height}:force_original_aspect_ratio=increase,crop=${this.width}:${this.height},${subtitles},fps=30,format=yuv420p[shortv]`;
    }
    if (layout === 'stacked') {
      const foregroundHeight = Math.round(this.height * 0.56);
      const y = Math.round(this.height * 0.13);
      return `[0:v]split=2[bg][fg];` +
        `[bg]scale=${this.width}:${this.height}:force_original_aspect_ratio=increase,crop=${this.width}:${this.height},boxblur=28:3[soft];` +
        `[fg]scale=${this.width}:${foregroundHeight}:force_original_aspect_ratio=decrease[front];` +
        `[soft][front]overlay=(W-w)/2:${y},${subtitles},fps=30,format=yuv420p[shortv]`;
    }
    return `[0:v]split=2[bg][fg];` +
      `[bg]scale=${this.width}:${this.height}:force_original_aspect_ratio=increase,crop=${this.width}:${this.height},boxblur=28:3[soft];` +
      `[fg]scale=${this.width}:${this.height}:force_original_aspect_ratio=decrease[front];` +
      `[soft][front]overlay=(W-w)/2:(H-h)/2,${subtitles},fps=30,format=yuv420p[shortv]`;
  }

  buildCaptions(scenes, duration) {
    const chunks = [];
    for (const scene of scenes) {
      const words = String(scene.scriptText || scene.label || '').trim().split(/\s+/).filter(Boolean);
      for (let index = 0; index < words.length; index += 7) chunks.push(words.slice(index, index + 7).join(' '));
    }
    if (!chunks.length) chunks.push('Watch the full video for more.');
    const segment = Number(duration || 1) / chunks.length;
    return chunks.map((text, index) => {
      const start = index * segment;
      const end = Math.min(Number(duration || 1), (index + 1) * segment);
      const captionEnd = Math.min(Number(duration || 1), Math.max(start + 0.5, end));
      return `${index + 1}\n${srtTime(start)} --> ${srtTime(captionEnd)}\n${text}\n`;
    }).join('\n');
  }

  async approve(productionId, clipId, input = {}) {
    if (input.confirmed !== true) {
      const error = new Error('Confirm the inherited evidence and Short schedule before approval');
      error.status = 409;
      error.code = 'SHORT_APPROVAL_REQUIRED';
      throw error;
    }
    const bundle = await this.requireSource(productionId);
    const clip = await this.requireClip(productionId, clipId);
    if (bundle.review_status !== 'approved') {
      const error = new Error('Approve the source production before scheduling its Shorts');
      error.status = 409;
      throw error;
    }
    const evidence = this.inheritedEvidence(bundle);
    if (!evidence.ready) {
      const error = new Error(`Source evidence is incomplete: ${evidence.blockingReasons.join(', ')}`);
      error.status = 409;
      throw error;
    }
    if (clip.status !== 'rendered') {
      const error = new Error('Render the current Short draft before approval');
      error.status = 409;
      throw error;
    }
    await this.requireFile(clip.outputPath, 'The rendered Short MP4 is missing');
    const publishTime = new Date(input.publishTime || clip.publishTime);
    if (Number.isNaN(publishTime.getTime())) throw new Error('Choose a valid Short publish time');
    const privacyStatus = input.privacyStatus || clip.privacyStatus || 'private';
    if (!['private', 'unlisted', 'public'].includes(privacyStatus)) throw new Error('Short privacy is invalid');
    const parentUrl = bundle.schedule?.youtube_url || bundle.schedule?.youtubeUrl;
    const description = parentUrl && !clip.description.includes(parentUrl)
      ? `${clip.description}\n\nWatch the full video: ${parentUrl}`.slice(0, 5000)
      : clip.description;
    const audio = bundle.assets?.audio || {};
    const schedule = await this.publishing.scheduleContent({
      id: clip.id,
      script: { title: clip.title },
      seo: {
        title: clip.title,
        description,
        tags: [...new Set([...(clip.tags || []), 'Shorts'])]
      },
      assets: {
        finalVideo: { path: clip.outputPath, simulated: false, aspectRatio: '9:16', duration: clip.duration, subtitlesBurned: true },
        audio,
        captions: clip.captionsPath ? { path: clip.captionsPath } : null,
        thumbnail: null
      },
      scheduledPublishTime: publishTime.toISOString(),
      priority: 60,
      privacyStatus,
      containsSyntheticMedia: evidence.containsSyntheticMedia,
      contentType: 'short',
      sourceProductionId: productionId,
      shortClipId: clip.id,
      allowRepublish: !clip.youtubeId
    });
    if (!schedule) {
      const error = new Error('The Short could not be scheduled because its rendered media or narration evidence is incomplete');
      error.status = 409;
      throw error;
    }
    return this.db.updateShortClip(clip.id, {
      status: 'scheduled', publishTime: publishTime.toISOString(), privacyStatus,
      inheritedEvidence: evidence, approvedAt: new Date().toISOString(), scheduleId: schedule.id,
      error: null
    });
  }

  inheritedEvidence(bundle) {
    const blockingReasons = [];
    if (bundle.review_status !== 'approved') blockingReasons.push('source approval');
    if (!['verified', 'not_required'].includes(bundle.provenance?.status || 'not_required')) blockingReasons.push('provenance review');
    const unlicensed = (bundle.scenes || []).filter(scene => scene.assetOrigin === 'uploaded' && !scene.rightsConfirmed);
    if (unlicensed.length) blockingReasons.push('media rights');
    const stale = (bundle.scenes || []).filter(scene =>
      !['ready'].includes(scene.status) || !['current', 'intentional_silence'].includes(scene.narrationStatus)
    );
    if (stale.length) blockingReasons.push('current scene evidence');
    return {
      ready: blockingReasons.length === 0,
      blockingReasons,
      sourceReviewStatus: bundle.review_status || 'needs_review',
      provenanceStatus: bundle.provenance?.status || 'not_required',
      rightsConfirmed: unlicensed.length === 0,
      containsSyntheticMedia: bundle.provenance?.containsSyntheticMedia === true,
      capturedAt: new Date().toISOString()
    };
  }

  nextPublishBase(bundle) {
    const sourceTime = new Date(bundle.schedule?.publish_time || bundle.schedule?.published_at || bundle.scheduled_publish_time || Date.now());
    const minimum = new Date(Date.now() + 3600000);
    const candidate = Number.isNaN(sourceTime.getTime()) ? minimum : new Date(sourceTime.getTime() + 86400000);
    return candidate > minimum ? candidate : minimum;
  }

  async requireSource(productionId) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) {
      const error = new Error('Source production not found');
      error.status = 404;
      throw error;
    }
    if (!bundle.assets?.finalVideo?.path || bundle.assets.finalVideo.simulated) {
      const error = new Error('A real source MP4 is required before creating Shorts');
      error.status = 409;
      throw error;
    }
    return bundle;
  }

  async requireClip(productionId, clipId) {
    const clip = await this.db.getShortClip(clipId);
    if (!clip || clip.productionId !== productionId) {
      const error = new Error('Short draft not found');
      error.status = 404;
      throw error;
    }
    return clip;
  }

  async requireFile(filePath, message) {
    try {
      const stats = await fs.stat(filePath);
      if (!stats.isFile() || stats.size <= 0) throw new Error(message);
    } catch (_error) {
      const error = new Error(message);
      error.status = 409;
      throw error;
    }
  }
}

module.exports = { ShortsRepurposingService, LAYOUTS };
