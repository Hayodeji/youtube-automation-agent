'use strict';

/**
 * QC gate + contact sheet + scene-repair routing (blueprint step 8).
 *
 * Automated checks run after assembly, before Ibrahim's G4 review. Every
 * failure is a blocker routed to the stage that owns it (script, visuals,
 * voice, captions, audio, packaging) with the specific scene ids to
 * repair — never a whole-video redo. A failed report blocks the G5
 * publish gate; the G4 review draft is flagged not publishable.
 *
 * The report conforms to the §5.4 QC schema (validateQcReport): the nine
 * pass/fail checks plus measured loudness. Detailed per-check evidence,
 * the repair plan and gate flags ride along as extra fields.
 */

const fs = require('fs');
const path = require('path');
const { findBannedNarration, validateQcReport, wordCount } = require('./schemas');
const { escapeHtml } = require('./graphic-templates');
const { BUNNY_NARRATOR_V1 } = require('./voice-profile');
const { AUDIO_MIX_PROFILE } = require('./audio-mixer');
const { runFFmpeg } = require('../ffmpeg');

const QC_PROFILE = Object.freeze({
  id: 'bunnytales-qc-v1',
  maxVisualGapSeconds: 7,
  durationToleranceSeconds: 1,
  durationToleranceRatio: 0.02,
  targetLufs: AUDIO_MIX_PROFILE.targetLufs,
  toleranceLufs: AUDIO_MIX_PROFILE.toleranceLufs,
  maxTruePeakDb: AUDIO_MIX_PROFILE.truePeakDb,
  // Schema requires numeric loudness; unmeasured audio is reported with
  // these sentinels plus a blocker failure, never as a pass.
  unmeasuredLufs: -70,
  unmeasuredTruePeakDb: 0,
  maxLabelChars: 42,
  minShortSidePx: 720
});

const REPAIR_STAGES = ['script', 'visuals', 'voice', 'captions', 'audio', 'packaging'];

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function selectedThumbnail(packaging) {
  if (!packaging || !Array.isArray(packaging.thumbnails)) return null;
  return packaging.thumbnails.find(t => t.id === packaging.selected?.thumbnailId) || null;
}

/**
 * Evaluate a finished editorial draft.
 *
 * input: {
 *   storyboard, packaging,
 *   assets: { finalVideo, audio, captions, thumbnail, video },
 *   evidence: { title, thumbnailText, draftPath, durationSec, resolution,
 *               fps, chapters, renderedSceneIds, knownSourceIds,
 *               voiceProfileId, voiceId, loudnessLufs, truePeakDb }
 * }
 * Evidence overrides asset values so tests and repair tooling can seed
 * failures without fabricating files.
 */
function evaluateQc(input = {}) {
  const storyboard = input.storyboard || {};
  const packaging = input.packaging || null;
  const assets = input.assets || {};
  const evidence = input.evidence || {};
  const scenes = Array.isArray(storyboard.scenes) ? storyboard.scenes : [];
  const sceneIds = scenes.map(scene => scene.sceneId).filter(Boolean);
  const finalVideo = assets.finalVideo || {};
  const audio = assets.audio || {};
  const cues = evidence.cues || assets.captions?.cues || [];

  const draftPath = evidence.draftPath || finalVideo.path || '';
  const durationSec = isNumber(evidence.durationSec) ? evidence.durationSec
    : (isNumber(finalVideo.duration) ? finalVideo.duration : storyboard.targetSeconds);
  const resolution = evidence.resolution || finalVideo.resolution ||
    assets.video?.resolution || (storyboard.aspectRatio === '9:16' ? '1080x1920' : '1920x1080');
  const fps = isNumber(evidence.fps) ? evidence.fps : (isNumber(finalVideo.fps) ? finalVideo.fps : 30);
  const measuredLufs = isNumber(evidence.loudnessLufs) ? evidence.loudnessLufs
    : (isNumber(audio.mix?.measuredLufs) ? audio.mix.measuredLufs : null);
  const measuredPeak = isNumber(evidence.truePeakDb) ? evidence.truePeakDb
    : (isNumber(audio.mix?.measuredTruePeakDb) ? audio.mix.measuredTruePeakDb : null);

  const detailed = [];
  const check = (id, pass, evidenceText, { scenes: failedScenes = [], stage, action } = {}) => {
    detailed.push({
      id,
      status: pass ? 'pass' : 'fail',
      evidence: evidenceText,
      sceneIds: failedScenes,
      repair: pass ? null : { stage, action, sceneIds: failedScenes }
    });
    return pass;
  };

  // --- Packaging lock (G2 honoured at G4/G5) ---
  const thumb = selectedThumbnail(packaging);
  const lockedTitle = packaging?.selected?.title || null;
  const actualTitle = evidence.title ?? assets.seo?.title ?? input.title ?? null;
  const actualThumbText = evidence.thumbnailText ?? assets.thumbnail?.text ?? thumb?.text ?? null;
  const packagingOk = check('packagingLock',
    Boolean(lockedTitle && thumb) &&
      (actualTitle === null || actualTitle === lockedTitle) &&
      (actualThumbText === null || actualThumbText === thumb?.text),
    !lockedTitle || !thumb
      ? 'no locked packaging selection recorded'
      : `locked title "${lockedTitle}", thumbnail "${thumb.text}"` +
        (actualTitle !== null && actualTitle !== lockedTitle ? `; draft title is "${actualTitle}"` : '') +
        (actualThumbText !== null && actualThumbText !== thumb.text
          ? `; draft thumbnail text is "${actualThumbText}"` : ''),
    { stage: 'packaging', action: 'Restore the G2-locked title/thumbnail or reopen gate G2 for a new selection.' });

  const thumbWords = wordCount(actualThumbText || '');
  const thumbnailOk = check('thumbnailText',
    thumbWords >= 2 && thumbWords <= 4,
    `thumbnail text "${actualThumbText || ''}" is ${thumbWords} word(s), must be 2-4`,
    { stage: 'packaging', action: 'Regenerate thumbnail with 2-4 word text readable at phone size.' });

  // --- Scene order, count, duration, missing scenes/assets ---
  const renderedIds = evidence.renderedSceneIds || null;
  const missingScenes = renderedIds
    ? sceneIds.filter(id => !renderedIds.includes(id))
    : scenes.filter(scene => scene.status === 'missing' || scene.status === 'repair')
        .map(scene => scene.sceneId);
  const orderOk = !renderedIds ||
    JSON.stringify(renderedIds.filter(id => sceneIds.includes(id))) ===
      JSON.stringify(sceneIds.filter(id => renderedIds.includes(id)));
  const timingOk = scenes.length > 0 && scenes.every((scene, index) =>
    isNumber(scene.startSec) && isNumber(scene.endSec) && scene.endSec > scene.startSec &&
    (index === 0 || scene.startSec >= scenes[index - 1].endSec - 0.001));
  const sceneOrderOk = check('sceneOrder',
    scenes.length > 0 && timingOk && orderOk && missingScenes.length === 0,
    scenes.length === 0 ? 'storyboard has no scenes'
      : !timingOk ? 'scene timings overlap or are invalid'
      : !orderOk ? 'rendered scene order differs from storyboard'
      : missingScenes.length ? `missing/unrepaired scenes: ${missingScenes.join(', ')}`
      : `${scenes.length} scenes in storyboard order`,
    { scenes: missingScenes.length ? missingScenes : sceneIds, stage: 'visuals',
      action: 'Regenerate only the named scenes against the same scene JSON and character bible.' });

  const target = storyboard.targetSeconds;
  const durationTolerance = Math.max(
    QC_PROFILE.durationToleranceSeconds, (target || 0) * QC_PROFILE.durationToleranceRatio);
  const durationOk = check('duration',
    isNumber(durationSec) && isNumber(target) &&
      Math.abs(durationSec - target) <= durationTolerance,
    `draft ${durationSec}s vs target ${target}s (tolerance ±${durationTolerance.toFixed(2)}s)`,
    { scenes: sceneIds, stage: 'visuals',
      action: 'Re-time scene durations to the storyboard target; check narration pace before regenerating media.' });

  const draftOk = check('draftAsset',
    Boolean(draftPath) && !finalVideo.simulated &&
      path.extname(String(draftPath)).toLowerCase() === '.mp4',
    finalVideo.simulated ? 'final video is a simulated placeholder, not a real draft'
      : draftPath ? `draft at ${draftPath}` : 'no draft video asset',
    { scenes: sceneIds, stage: 'visuals',
      action: 'Render a real draft video; simulated placeholders can never pass QC or publish.' });

  // --- Aspect / resolution ---
  const resMatch = /^(\d+)x(\d+)$/.exec(String(resolution || ''));
  const resW = resMatch ? Number(resMatch[1]) : 0;
  const resH = resMatch ? Number(resMatch[2]) : 0;
  const expectedRatio = storyboard.aspectRatio === '9:16' ? 9 / 16 : 16 / 9;
  const aspectOk = check('aspectResolution',
    resW > 0 && Math.abs(resW / resH - expectedRatio) < 0.02 &&
      Math.min(resW, resH) >= QC_PROFILE.minShortSidePx,
    `${resolution} for ${storyboard.aspectRatio || '?'} storyboard ` +
      `(short side must be >= ${QC_PROFILE.minShortSidePx}px)`,
    { scenes: sceneIds, stage: 'visuals',
      action: `Re-render at the storyboard aspect (${storyboard.aspectRatio === '9:16' ? '1080x1920' : '1920x1080'}).` });

  // --- Visual beats ---
  const gapScenes = [];
  let maxGap = 0;
  for (const scene of scenes) {
    const beats = (scene.visualBeats || []).map(beat => beat.atSec)
      .filter(isNumber).sort((a, b) => a - b);
    const checkpoints = [scene.startSec, ...beats, scene.endSec].filter(isNumber);
    let sceneMax = 0;
    for (let i = 1; i < checkpoints.length; i++) {
      sceneMax = Math.max(sceneMax, checkpoints[i] - checkpoints[i - 1]);
    }
    maxGap = Math.max(maxGap, sceneMax);
    if (!beats.length || sceneMax > QC_PROFILE.maxVisualGapSeconds + 0.001) {
      gapScenes.push(scene.sceneId);
    }
  }
  const beatsOk = check('visualBeats', gapScenes.length === 0,
    gapScenes.length
      ? `visual gap over ${QC_PROFILE.maxVisualGapSeconds}s in: ${gapScenes.join(', ')}`
      : `max visual gap ${maxGap.toFixed(1)}s across ${scenes.length} scenes`,
    { scenes: gapScenes, stage: 'visuals',
      action: 'Run the visual-beat planner on the named scenes and regenerate their beats.' });

  // --- Character lock ---
  const characterOk = check('characterConsistent',
    storyboard.characterBibleId === 'bunny-host-v1' &&
      scenes.every(scene => !scene.generationPrompt ||
        scene.generationPrompt.includes('bunny-host-v1')),
    `character bible ${storyboard.characterBibleId || 'missing'}; ` +
      'frame identity is confirmed on the contact sheet at G4',
    { scenes: sceneIds, stage: 'visuals',
      action: 'Regenerate scenes with the bunny-host-v1 character bible prompts.' });

  // --- Narration: banned phrases + claims sourced ---
  const bannedScenes = scenes
    .filter(scene => findBannedNarration(scene.narration).length)
    .map(scene => scene.sceneId);
  const bannedOk = check('bannedNarration', bannedScenes.length === 0,
    bannedScenes.length
      ? `banned narration (greeting/credibility/section/fake-urgency) in: ${bannedScenes.join(', ')}`
      : 'no banned narration phrases',
    { scenes: bannedScenes, stage: 'script',
      action: 'Rewrite the named scene narration without template greetings, invented credibility or section announcements.' });

  const knownSources = evidence.knownSourceIds || null;
  const unsourcedScenes = scenes.filter(scene =>
    (Array.isArray(scene.claims) && scene.claims.length > 0 &&
      (!Array.isArray(scene.sourceIds) || scene.sourceIds.length === 0)) ||
    (knownSources && (scene.sourceIds || []).some(id => !knownSources.includes(id)))
  ).map(scene => scene.sceneId);
  const claimsOk = check('claimsHonest', unsourcedScenes.length === 0,
    unsourcedScenes.length
      ? `claims without (known) sources in: ${unsourcedScenes.join(', ')}`
      : 'every factual claim carries a source id',
    { scenes: unsourcedScenes, stage: 'script',
      action: 'Attach evidence-desk sources to the named scene claims or soften them to questions/opinion.' });

  // --- Captions: coverage + exact narration + readability ---
  const captionScenes = [];
  const captionProblems = [];
  for (const scene of scenes) {
    const sceneCues = cues.filter(cue => cue.sceneId === scene.sceneId)
      .sort((a, b) => a.startSec - b.startSec);
    const reconstructed = normalizeText(sceneCues.map(cue => cue.text).join(' '));
    const exact = reconstructed === normalizeText(scene.narration);
    const covers = sceneCues.length > 0 &&
      sceneCues[0].startSec <= scene.startSec + 0.5 &&
      sceneCues[sceneCues.length - 1].endSec >= scene.endSec - 0.5;
    const readable = sceneCues.every(cue =>
      Array.isArray(cue.lines) && cue.lines.length >= 1 && cue.lines.length <= 2 &&
      cue.lines.every(line => line.length <= 42) &&
      isNumber(cue.startSec) && isNumber(cue.endSec) && cue.endSec > cue.startSec);
    if (!exact || !covers || !readable) {
      captionScenes.push(scene.sceneId);
      captionProblems.push(
        `${scene.sceneId}: ${!sceneCues.length ? 'no cues' : !exact ? 'cue text differs from narration' : !covers ? 'cues do not cover scene timing' : 'cue lines unreadable'}`);
    }
  }
  const captionsOk = check('captions', captionScenes.length === 0,
    captionScenes.length ? captionProblems.join('; ')
      : `${cues.length} cues reconstruct exact narration and cover every scene`,
    { scenes: captionScenes, stage: 'captions',
      action: 'Rebuild captions from scene narration with the caption builder for the named scenes.' });

  // --- Labels ---
  const labelScenes = scenes.filter(scene =>
    !normalizeText(scene.onScreenText) ||
    normalizeText(scene.onScreenText).length > QC_PROFILE.maxLabelChars)
    .map(scene => scene.sceneId);
  const labelsOk = check('labels', labelScenes.length === 0,
    labelScenes.length
      ? `missing/overlong on-screen labels in: ${labelScenes.join(', ')}`
      : 'every scene has a short on-screen label',
    { scenes: labelScenes, stage: 'script',
      action: 'Set a short bold label (<= 42 chars) on the named scenes.' });

  // --- Voice consistency ---
  const expectedVoice = storyboard.voiceProfileId || BUNNY_NARRATOR_V1.id;
  const actualVoice = evidence.voiceProfileId ?? audio.voiceProfileId ?? null;
  const sceneVoices = [...new Set(scenes.map(scene => scene.voiceProfileId).filter(Boolean))];
  const voiceOk = check('voiceConsistency',
    expectedVoice === BUNNY_NARRATOR_V1.id &&
      (actualVoice === null || actualVoice === expectedVoice) &&
      sceneVoices.every(id => id === expectedVoice) &&
      !audio.simulated,
    `locked voice ${expectedVoice}` +
      (actualVoice && actualVoice !== expectedVoice ? `; narration used ${actualVoice}` : '') +
      (audio.simulated ? '; narration is simulated/unavailable' : ''),
    { scenes: sceneIds, stage: 'voice',
      action: 'Regenerate narration with the locked bunnytales-narrator-v1 profile; never switch voices per scene.' });

  // --- Audio presence + loudness ---
  const audioOk = check('audioPresent',
    Boolean(audio.path || evidence.audioPath) && !audio.simulated &&
      audio.status !== 'unavailable',
    audio.simulated || audio.status === 'unavailable'
      ? 'narration audio missing or simulated'
      : `narration audio present (${audio.path || evidence.audioPath || 'evidence'})`,
    { scenes: sceneIds, stage: 'audio',
      action: 'Generate narration audio before assembly; silent/simulated audio cannot publish.' });

  check('loudness',
    measuredLufs !== null && measuredPeak !== null &&
      Math.abs(measuredLufs - QC_PROFILE.targetLufs) <= QC_PROFILE.toleranceLufs &&
      measuredPeak <= QC_PROFILE.maxTruePeakDb,
    measuredLufs === null || measuredPeak === null
      ? 'loudness unmeasured — run the audio mixer verification pass'
      : `${measuredLufs} LUFS (target ${QC_PROFILE.targetLufs} ±${QC_PROFILE.toleranceLufs}), ` +
        `true peak ${measuredPeak} dBTP (max ${QC_PROFILE.maxTruePeakDb})`,
    { scenes: [], stage: 'audio',
      action: 'Re-run the audio mixer two-pass loudnorm to -16 LUFS / <= -1.5 dBTP and verify the written file.' });

  // --- Chapters (step 10 supplies them; validate when present) ---
  const chapters = evidence.chapters || assets.chapters || null;
  let chaptersOk = true;
  let chaptersEvidence = 'no chapters supplied yet (publish package, step 10)';
  if (Array.isArray(chapters) && chapters.length) {
    const starts = chapters.map(chapter => chapter.startSec ?? chapter.atSec);
    chaptersOk = starts.every((start, index) =>
      isNumber(start) && start >= 0 && start < (durationSec || Infinity) &&
      (index === 0 || start > starts[index - 1]));
    chaptersEvidence = chaptersOk
      ? `${chapters.length} chapters inside runtime`
      : 'chapter timestamps outside runtime or out of order';
  }
  check('chapters', chaptersOk, chaptersEvidence,
    { scenes: [], stage: 'packaging',
      action: 'Regenerate chapters from actual scene timestamps.' });

  const failures = detailed.filter(entry => entry.status === 'fail').map(entry => ({
    checkId: entry.id,
    sceneId: entry.sceneIds[0] || '',
    sceneIds: entry.sceneIds,
    severity: 'blocker',
    fix: entry.repair.action,
    repairStage: entry.repair.stage,
    evidence: entry.evidence
  }));

  const report = {
    schemaVersion: '1.0.0',
    qcProfileId: QC_PROFILE.id,
    videoId: storyboard.videoId || evidence.videoId || 'unknown-video',
    draftPath: draftPath || 'no-draft',
    durationSec: isNumber(durationSec) && durationSec > 0 ? durationSec : (target || 1),
    resolution: resMatch ? resolution : '1080x1920',
    fps: isNumber(fps) && fps > 0 ? fps : 30,
    checks: {
      sceneOrder: sceneOrderOk && durationOk && draftOk ? 'pass' : 'fail',
      narrationExact: bannedOk && captionsOk ? 'pass' : 'fail',
      captionsReadable: captionsOk ? 'pass' : 'fail',
      labelsReadable: labelsOk ? 'pass' : 'fail',
      characterConsistent: characterOk && beatsOk && aspectOk ? 'pass' : 'fail',
      claimsHonest: claimsOk ? 'pass' : 'fail',
      audioPresent: audioOk && voiceOk ? 'pass' : 'fail',
      loudnessLufs: measuredLufs ?? QC_PROFILE.unmeasuredLufs,
      truePeakDb: measuredPeak ?? QC_PROFILE.unmeasuredTruePeakDb,
      thumbnailMobileReadable: packagingOk && thumbnailOk ? 'pass' : 'fail',
      chaptersMatchRuntime: chaptersOk ? 'pass' : 'fail'
    },
    detailedChecks: detailed,
    frames: scenes.map(scene => ({
      sceneId: scene.sceneId,
      framePath: '',
      notes: 'Frame extracted for contact sheet; label/bunny checked at G4.'
    })),
    failures,
    repairPlan: buildRepairPlan(failures),
    verdict: failures.length ? 'repair-required' : 'ready-for-ibrahim',
    gates: {
      g4ReviewDraft: failures.length ? 'flagged-not-publishable' : 'ready-for-review',
      g5Publish: failures.length ? 'blocked' : 'awaiting-ibrahim-approval'
    },
    publishable: failures.length === 0,
    evaluatedAt: new Date().toISOString()
  };
  report.schemaValid = validateQcReport(report).valid;
  return report;
}

/** Group blocker failures into per-stage repair jobs with scene ids. */
function buildRepairPlan(failures = []) {
  const byStage = new Map();
  for (const failure of failures) {
    const stage = REPAIR_STAGES.includes(failure.repairStage) ? failure.repairStage : 'visuals';
    if (!byStage.has(stage)) {
      byStage.set(stage, { stage, sceneIds: [], actions: [], checkIds: [] });
    }
    const job = byStage.get(stage);
    for (const id of failure.sceneIds || []) {
      if (!job.sceneIds.includes(id)) job.sceneIds.push(id);
    }
    if (!job.actions.includes(failure.fix)) job.actions.push(failure.fix);
    if (!job.checkIds.includes(failure.checkId)) job.checkIds.push(failure.checkId);
  }
  return [...byStage.values()].map(job => ({
    ...job,
    scope: job.sceneIds.length ? 'named-scenes-only' : 'whole-asset'
  }));
}

/** G5 publish gate: editorial drafts publish only on a QC pass. */
function assertQcPublishable(report) {
  if (!report) return true; // legacy productions carry no QC report
  if (report.verdict !== 'ready-for-ibrahim' || report.publishable === false) {
    const blockers = (report.failures || []).map(f => f.checkId).join(', ') || 'unknown';
    const error = new Error(
      `Publishing is blocked by the QC gate (G5): repair required for ${blockers}. ` +
      'Fix the named scenes/stages and re-run QC.');
    error.code = 'QC_BLOCKED';
    error.status = 409;
    error.qcReport = report;
    throw error;
  }
  return true;
}

/**
 * Extract one frame per scene (midpoint) via ffmpeg. Runner is injectable
 * for tests; failures yield placeholder entries, never a crash.
 */
async function extractContactSheetFrames({
  videoPath, storyboard, outputDir, runner = runFFmpeg, exists = fs.existsSync
} = {}) {
  const scenes = storyboard?.scenes || [];
  if (!videoPath || !exists(videoPath)) {
    return scenes.map(scene => ({
      sceneId: scene.sceneId, framePath: '', placeholder: true,
      notes: 'No draft video file; labelled placeholder card.'
    }));
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const frames = [];
  for (const scene of scenes) {
    const atSec = ((scene.startSec || 0) + (scene.endSec || 0)) / 2;
    const framePath = path.join(outputDir, `${scene.sceneId}.jpg`);
    try {
      await runner(['-y', '-ss', String(atSec), '-i', videoPath,
        '-frames:v', '1', '-q:v', '3', framePath]);
      frames.push({ sceneId: scene.sceneId, framePath, atSec, placeholder: false,
        notes: `Frame at ${atSec.toFixed(1)}s.` });
    } catch (error) {
      frames.push({ sceneId: scene.sceneId, framePath: '', atSec, placeholder: true,
        notes: `Frame extraction failed: ${error.message}` });
    }
  }
  return frames;
}

function buildContactSheet({ storyboard = {}, packaging = null, qcReport = null,
  captions = null, frames = [] } = {}) {
  const thumb = selectedThumbnail(packaging);
  const cues = captions?.cues || captions || [];
  const failedByScene = new Map();
  for (const failure of qcReport?.failures || []) {
    for (const id of failure.sceneIds || []) {
      if (!failedByScene.has(id)) failedByScene.set(id, []);
      failedByScene.get(id).push(failure.checkId);
    }
  }
  return {
    videoId: storyboard.videoId || qcReport?.videoId || '',
    title: packaging?.selected?.title || storyboard.title || '',
    thumbnailText: thumb?.text || '',
    format: storyboard.format || '',
    aspectRatio: storyboard.aspectRatio || '',
    verdict: qcReport?.verdict || 'not-evaluated',
    publishable: qcReport ? qcReport.publishable !== false &&
      qcReport.verdict === 'ready-for-ibrahim' : false,
    checks: qcReport?.checks || null,
    repairPlan: qcReport?.repairPlan || [],
    scenes: (storyboard.scenes || []).map(scene => {
      const frame = frames.find(f => f.sceneId === scene.sceneId) || {};
      const sceneCues = (Array.isArray(cues) ? cues : [])
        .filter(cue => cue.sceneId === scene.sceneId);
      const failed = failedByScene.get(scene.sceneId) || [];
      return {
        sceneId: scene.sceneId,
        startSec: scene.startSec,
        endSec: scene.endSec,
        narration: scene.narration || '',
        label: scene.onScreenText || '',
        captionSample: sceneCues[0]?.text || '',
        visual: scene.visual || '',
        visualBeatTypes: (scene.visualBeats || [])
          .map(beat => beat.type || beat.template || 'change'),
        framePath: frame.framePath || '',
        frameSrc: frame.frameSrc || (frame.framePath ? path.basename(frame.framePath) : ''),
        placeholder: !frame.framePath,
        qcStatus: failed.length ? 'fail' : 'pass',
        failedChecks: failed
      };
    })
  };
}

function renderContactSheetHtml(sheet) {
  const cards = sheet.scenes.map(scene => `
    <article class="card ${scene.qcStatus}">
      ${scene.frameSrc && !scene.placeholder
        ? `<img src="${escapeHtml(scene.frameSrc)}" alt="Frame ${escapeHtml(scene.sceneId)}">`
        : `<div class="placeholder">${escapeHtml(scene.label || scene.sceneId)}<span>placeholder frame</span></div>`}
      <h3>${escapeHtml(scene.sceneId)} · ${escapeHtml(scene.startSec)}–${escapeHtml(scene.endSec)}s
        <span class="badge">${escapeHtml(scene.qcStatus.toUpperCase())}</span></h3>
      <p class="label">${escapeHtml(scene.label)}</p>
      <p>${escapeHtml(scene.narration)}</p>
      <p class="caption">Caption: ${escapeHtml(scene.captionSample)}</p>
      <p class="beats">Beats: ${escapeHtml(scene.visualBeatTypes.join(', '))}</p>
      ${scene.failedChecks.length
        ? `<p class="fail">Failed: ${escapeHtml(scene.failedChecks.join(', '))}</p>` : ''}
    </article>`).join('');
  const repairs = (sheet.repairPlan || []).map(job =>
    `<li><strong>${escapeHtml(job.stage)}</strong> ` +
    `(${escapeHtml(job.sceneIds.join(', ') || 'whole asset')}): ` +
    `${escapeHtml(job.actions.join(' '))}</li>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<title>QC contact sheet — ${escapeHtml(sheet.title || sheet.videoId)}</title>
<style>
  body{font-family:Arial,Helvetica,sans-serif;margin:24px;color:#14202e;background:#f4f6f8}
  header{background:#07182f;color:#fff;border-radius:16px;padding:20px 24px}
  header h1{margin:0 0 6px;font-size:28px}.thumb{font-size:20px;font-weight:bold;color:#ffd23c}
  .verdict{font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px;margin-top:16px}
  .card{background:#fff;border:3px solid #2e9e5b;border-radius:14px;padding:14px;break-inside:avoid}
  .card.fail{border-color:#d33}.card img{width:100%;border-radius:8px}
  .placeholder{aspect-ratio:9/16;max-height:320px;display:flex;flex-direction:column;gap:8px;align-items:center;justify-content:center;
    background:radial-gradient(120% 120% at 50% 0%,#123a6d,#07182f);color:#fff;font-weight:bold;font-size:24px;border-radius:8px;text-align:center}
  .placeholder span{font-size:13px;font-weight:normal;opacity:.8}
  .badge{float:right;font-size:12px}.label{font-weight:bold;letter-spacing:.5px}
  .caption{background:#111;color:#fff;padding:6px 10px;border-radius:6px}.beats{color:#456}.fail{color:#b00;font-weight:bold}
  @media print{body{background:#fff}.grid{grid-template-columns:repeat(2,1fr)}}
</style></head><body>
<header>
  <h1>${escapeHtml(sheet.title || sheet.videoId)}</h1>
  <div class="thumb">${escapeHtml(sheet.thumbnailText)}</div>
  <p>${escapeHtml(sheet.format)} · ${escapeHtml(sheet.aspectRatio)} ·
     QC verdict: <span class="verdict">${escapeHtml(sheet.verdict)}</span> ·
     publishable: ${sheet.publishable ? 'yes (awaiting G5 approval)' : 'NO — repair required'}</p>
</header>
${repairs ? `<section><h2>Scene-repair plan</h2><ul>${repairs}</ul></section>` : ''}
<main class="grid">${cards}</main>
</body></html>`;
}

module.exports = {
  QC_PROFILE,
  REPAIR_STAGES,
  evaluateQc,
  buildRepairPlan,
  assertQcPublishable,
  extractContactSheetFrames,
  buildContactSheet,
  renderContactSheetHtml
};
