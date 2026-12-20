'use strict';

/**
 * Blueprint step 7: audio mixer + loudness.
 *
 * Narration is primary. Music and scene sound sit at pilot relative levels
 * (music ~0.10, scene ~0.12) and are sidechain-ducked under speech, with
 * fades in/out. The mix is loudness-normalised in two passes to
 * -16 LUFS integrated, true peak <= -1.5 dBTP.
 *
 * The filtergraph builder and loudnorm measurement parser are pure
 * functions so they can be tested without running ffmpeg. `mixAudio`
 * is the execution wrapper around the existing ffmpeg setup.
 */

const path = require('path');
const { runFFmpeg, checkFFmpeg, ffmpegInstallHint } = require('../ffmpeg');

const AUDIO_MIX_PROFILE = Object.freeze({
  id: 'bunnytales-mix-v1',
  targetLufs: -16,
  truePeakDb: -1.5,
  loudnessRange: 11,
  toleranceLufs: 1
});

const DEFAULT_MIX_SETTINGS = Object.freeze({
  profileId: AUDIO_MIX_PROFILE.id,
  targetLufs: AUDIO_MIX_PROFILE.targetLufs,
  truePeakDb: AUDIO_MIX_PROFILE.truePeakDb,
  loudnessRange: AUDIO_MIX_PROFILE.loudnessRange,
  // Pilot relative levels before normalisation (blueprint section 7).
  musicVolume: 0.10,
  sceneVolume: 0.12,
  narrationVolume: 1,
  // Sidechain ducking: beds dip when narration is present.
  duckThreshold: 0.02,
  duckRatio: 8,
  duckAttackMs: 20,
  duckReleaseMs: 300,
  fadeInSec: 0.8,
  fadeOutSec: 1.5,
  narrationFadeInSec: 0.03,
  narrationFadeOutSec: 0.25,
  loopMusic: true,
  loopSceneSound: false,
  sampleRate: 48000
});

// Beds may never be turned up enough to fight the narration.
const MAX_BED_VOLUME = 0.25;

function mixError(code, message, evidence = null) {
  const error = new Error(message);
  error.code = code;
  if (evidence) error.evidence = evidence;
  return error;
}

function fmt(value) {
  const rounded = Math.round(Number(value) * 10000) / 10000;
  return String(rounded);
}

function resolveMixSettings(overrides = {}) {
  const input = overrides && typeof overrides === 'object' ? overrides : {};
  const settings = { ...DEFAULT_MIX_SETTINGS };
  for (const key of Object.keys(DEFAULT_MIX_SETTINGS)) {
    if (input[key] !== undefined) settings[key] = input[key];
  }
  const numeric = [
    'targetLufs', 'truePeakDb', 'loudnessRange', 'musicVolume', 'sceneVolume',
    'narrationVolume', 'duckThreshold', 'duckRatio', 'duckAttackMs',
    'duckReleaseMs', 'fadeInSec', 'fadeOutSec', 'narrationFadeInSec',
    'narrationFadeOutSec', 'sampleRate'
  ];
  for (const key of numeric) {
    if (!Number.isFinite(Number(settings[key]))) {
      throw mixError('AUDIO_MIX_INVALID', `Mix setting ${key} must be a number`);
    }
    settings[key] = Number(settings[key]);
  }
  if (settings.targetLufs < -24 || settings.targetLufs > -12) {
    throw mixError('AUDIO_MIX_INVALID', 'targetLufs must be between -24 and -12');
  }
  if (settings.truePeakDb > -1 || settings.truePeakDb < -6) {
    throw mixError('AUDIO_MIX_INVALID', 'truePeakDb must be between -6 and -1');
  }
  if (settings.loudnessRange < 1 || settings.loudnessRange > 20) {
    throw mixError('AUDIO_MIX_INVALID', 'loudnessRange must be between 1 and 20');
  }
  for (const key of ['musicVolume', 'sceneVolume']) {
    if (settings[key] < 0 || settings[key] > MAX_BED_VOLUME) {
      throw mixError(
        'AUDIO_MIX_INVALID',
        `${key} must be between 0 and ${MAX_BED_VOLUME} so beds never overpower narration`
      );
    }
  }
  if (settings.narrationVolume <= 0 || settings.narrationVolume > 2) {
    throw mixError('AUDIO_MIX_INVALID', 'narrationVolume must be between 0 and 2');
  }
  if (settings.duckThreshold <= 0 || settings.duckThreshold > 1) {
    throw mixError('AUDIO_MIX_INVALID', 'duckThreshold must be between 0 and 1');
  }
  if (settings.duckRatio < 1 || settings.duckRatio > 20) {
    throw mixError('AUDIO_MIX_INVALID', 'duckRatio must be between 1 and 20');
  }
  if (settings.duckAttackMs < 0.01 || settings.duckAttackMs > 2000 ||
      settings.duckReleaseMs < 0.01 || settings.duckReleaseMs > 9000) {
    throw mixError('AUDIO_MIX_INVALID', 'duck attack/release out of range');
  }
  for (const key of ['fadeInSec', 'fadeOutSec', 'narrationFadeInSec', 'narrationFadeOutSec']) {
    if (settings[key] < 0 || settings[key] > 30) {
      throw mixError('AUDIO_MIX_INVALID', `${key} must be between 0 and 30 seconds`);
    }
  }
  settings.loopMusic = settings.loopMusic !== false;
  settings.loopSceneSound = settings.loopSceneSound === true;
  return settings;
}

/**
 * Parse the JSON block ffmpeg's loudnorm filter prints to stderr.
 * Returns null when there is no usable measurement (e.g. silent input,
 * where input_i is -inf).
 */
function parseLoudnormMeasurement(text) {
  if (!text) return null;
  const blocks = String(text).match(/\{\s*"input_i"[\s\S]*?\}/g);
  if (!blocks?.length) return null;
  let parsed = null;
  for (const block of blocks) {
    try {
      parsed = JSON.parse(block);
    } catch (_error) {
      // keep looking for a well-formed block
    }
  }
  if (!parsed) return null;
  const measurement = {
    inputI: Number(parsed.input_i),
    inputTp: Number(parsed.input_tp),
    inputLra: Number(parsed.input_lra),
    inputThresh: Number(parsed.input_thresh),
    outputI: Number(parsed.output_i),
    outputTp: Number(parsed.output_tp),
    outputLra: Number(parsed.output_lra),
    outputThresh: Number(parsed.output_thresh),
    normalizationType: parsed.normalization_type || null,
    targetOffset: Number(parsed.target_offset)
  };
  const required = ['inputI', 'inputTp', 'inputLra', 'inputThresh', 'targetOffset'];
  if (required.some(key => !Number.isFinite(measurement[key]))) return null;
  return measurement;
}

/**
 * loudnorm filter string. With a first-pass measurement this becomes the
 * second pass: measured_* values are fed back and linear mode is used
 * only when the required gain cannot breach the true-peak ceiling.
 */
function buildLoudnormFilter(settings, measurement = null, measureOnly = false) {
  const parts = [
    `loudnorm=I=${fmt(settings.targetLufs)}`,
    `TP=${fmt(settings.truePeakDb)}`,
    `LRA=${fmt(settings.loudnessRange)}`
  ];
  if (measurement) {
    const gainDb = settings.targetLufs - measurement.inputI;
    const linear = measurement.inputTp + gainDb <= settings.truePeakDb;
    parts.push(
      `measured_I=${fmt(measurement.inputI)}`,
      `measured_TP=${fmt(measurement.inputTp)}`,
      `measured_LRA=${fmt(measurement.inputLra)}`,
      `measured_thresh=${fmt(measurement.inputThresh)}`,
      `offset=${fmt(measurement.targetOffset)}`,
      `linear=${linear ? 'true' : 'false'}`
    );
  }
  if (measureOnly) parts.push('print_format=json');
  return parts.join(':');
}

function bedChain(inputIndex, volume, settings, durationSec, label) {
  const filters = [
    `aresample=${settings.sampleRate}:async=1:first_pts=0`,
    'aformat=sample_fmts=fltp:channel_layouts=stereo',
    `volume=${fmt(volume)}`
  ];
  if (settings.fadeInSec > 0) filters.push(`afade=t=in:st=0:d=${fmt(settings.fadeInSec)}`);
  if (durationSec > 0) {
    if (settings.fadeOutSec > 0) {
      const start = Math.max(0, durationSec - settings.fadeOutSec);
      filters.push(`afade=t=out:st=${fmt(start)}:d=${fmt(Math.min(settings.fadeOutSec, durationSec))}`);
    }
    // Pad short beds with silence and trim long ones to the narration span,
    // so silence gaps in the bed never shorten or stretch the mix.
    filters.push(`apad=whole_dur=${fmt(durationSec)}`, `atrim=0:${fmt(durationSec)}`);
  }
  return `[${inputIndex}:a]${filters.join(',')}[${label}]`;
}

/**
 * Pure filtergraph builder. Input 0 is always narration; music and scene
 * sound follow in that order when present. Returns the graph plus the
 * settings/evidence describing it.
 */
function buildMixFiltergraph(options = {}) {
  const settings = resolveMixSettings(options.settings || options);
  const hasMusic = Boolean(options.hasMusic);
  const hasSceneSound = Boolean(options.hasSceneSound);
  const durationSec = Number(options.durationSec) > 0 ? Number(options.durationSec) : null;
  const measurement = options.measurement || null;
  const measureOnly = Boolean(options.measureOnly);
  const beds = [];
  let nextIndex = 1;
  if (hasMusic) beds.push({ kind: 'music', index: nextIndex++, volume: settings.musicVolume });
  if (hasSceneSound) beds.push({ kind: 'scene', index: nextIndex++, volume: settings.sceneVolume });

  const narrationFilters = [
    `aresample=${settings.sampleRate}:async=1:first_pts=0`,
    'aformat=sample_fmts=fltp:channel_layouts=stereo',
    `volume=${fmt(settings.narrationVolume)}`
  ];
  if (settings.narrationFadeInSec > 0) {
    narrationFilters.push(`afade=t=in:st=0:d=${fmt(settings.narrationFadeInSec)}`);
  }
  if (durationSec) {
    if (settings.narrationFadeOutSec > 0) {
      const start = Math.max(0, durationSec - settings.narrationFadeOutSec);
      narrationFilters.push(
        `afade=t=out:st=${fmt(start)}:d=${fmt(Math.min(settings.narrationFadeOutSec, durationSec))}`
      );
    }
    narrationFilters.push(`apad=whole_dur=${fmt(durationSec)}`, `atrim=0:${fmt(durationSec)}`);
  }

  const chains = [];
  if (beds.length) {
    // One narration copy for the mix, one sidechain key per bed.
    const splitLabels = ['[narr]', ...beds.map(bed => `[sc-${bed.kind}]`)].join('');
    chains.push(`[0:a]${narrationFilters.join(',')},asplit=${beds.length + 1}${splitLabels}`);
    for (const bed of beds) {
      chains.push(bedChain(bed.index, bed.volume, settings, durationSec, `${bed.kind}bed`));
      chains.push(
        `[${bed.kind}bed][sc-${bed.kind}]sidechaincompress=` +
        `threshold=${fmt(settings.duckThreshold)}:ratio=${fmt(settings.duckRatio)}:` +
        `attack=${fmt(settings.duckAttackMs)}:release=${fmt(settings.duckReleaseMs)}:` +
        `makeup=1:mix=1[ducked-${bed.kind}]`
      );
    }
    const mixInputs = ['[narr]', ...beds.map(bed => `[ducked-${bed.kind}]`)].join('');
    chains.push(
      `${mixInputs}amix=inputs=${beds.length + 1}:duration=first:dropout_transition=0:normalize=0[mixed]`
    );
  } else {
    chains.push(`[0:a]${narrationFilters.join(',')}[mixed]`);
  }
  chains.push(
    `[mixed]${buildLoudnormFilter(settings, measurement, measureOnly)},` +
    `aresample=${settings.sampleRate}[aout]`
  );

  return {
    filtergraph: chains.join(';'),
    outputLabel: '[aout]',
    settings,
    durationSec,
    beds: beds.map(bed => bed.kind),
    ducking: beds.length ? {
      threshold: settings.duckThreshold,
      ratio: settings.duckRatio,
      attackMs: settings.duckAttackMs,
      releaseMs: settings.duckReleaseMs,
      musicVolume: hasMusic ? settings.musicVolume : null,
      sceneVolume: hasSceneSound ? settings.sceneVolume : null
    } : null,
    loudness: {
      targetLufs: settings.targetLufs,
      truePeakDb: settings.truePeakDb,
      loudnessRange: settings.loudnessRange,
      pass: measureOnly ? 'measure' : (measurement ? 2 : 1),
      linear: measurement
        ? measurement.inputTp + (settings.targetLufs - measurement.inputI) <= settings.truePeakDb
        : null
    }
  };
}

function assessLoudness(measurement, settings = resolveMixSettings()) {
  if (!measurement) {
    return { pass: false, reason: 'unmeasured', integratedLufs: null, truePeakDb: null };
  }
  const integratedLufs = measurement.inputI;
  const truePeakDb = measurement.inputTp;
  const withinTolerance = Math.abs(integratedLufs - settings.targetLufs) <= AUDIO_MIX_PROFILE.toleranceLufs;
  const peakOk = truePeakDb <= settings.truePeakDb + 0.05;
  return {
    pass: withinTolerance && peakOk,
    reason: withinTolerance && peakOk ? 'ok' : (!withinTolerance ? 'integrated-out-of-tolerance' : 'true-peak-too-high'),
    integratedLufs,
    truePeakDb,
    loudnessRange: measurement.inputLra,
    targetLufs: settings.targetLufs,
    targetTruePeakDb: settings.truePeakDb,
    toleranceLufs: AUDIO_MIX_PROFILE.toleranceLufs
  };
}

function inputArgs({ narrationPath, musicPath, sceneSoundPath, settings }) {
  const args = ['-i', narrationPath];
  if (musicPath) {
    if (settings.loopMusic) args.push('-stream_loop', '-1');
    args.push('-i', musicPath);
  }
  if (sceneSoundPath) {
    if (settings.loopSceneSound) args.push('-stream_loop', '-1');
    args.push('-i', sceneSoundPath);
  }
  return args;
}

async function measureLoudness(filePath, settings, runner = runFFmpeg) {
  const graph = `[0:a]loudnorm=I=${fmt(settings.targetLufs)}:TP=${fmt(settings.truePeakDb)}:` +
    `LRA=${fmt(settings.loudnessRange)}:print_format=json[aout]`;
  const result = await runner([
    '-i', filePath, '-filter_complex', graph, '-map', '[aout]', '-f', 'null', '-'
  ]);
  return parseLoudnormMeasurement(`${result?.stdout || ''}\n${result?.stderr || ''}`);
}

/**
 * Two-pass mix + loudness normalisation, then a verification measurement
 * of the written file. Editorial mode throws coded errors instead of
 * silently shipping unmeasured or out-of-tolerance audio; legacy mode
 * returns a clearly-labelled unmeasured/warning result.
 */
async function mixAudio(options = {}) {
  const settings = resolveMixSettings(options.settings || {});
  const editorial = Boolean(options.editorial);
  const runner = options.runner || runFFmpeg;
  const { narrationPath, musicPath = null, sceneSoundPath = null, outputPath } = options;
  if (!narrationPath || !outputPath) {
    throw mixError('AUDIO_MIX_INVALID', 'mixAudio requires narrationPath and outputPath');
  }
  const baseEvidence = {
    profileId: settings.profileId,
    settings,
    targetLufs: settings.targetLufs,
    targetTruePeakDb: settings.truePeakDb,
    musicPath,
    sceneSoundPath,
    narrationPath
  };

  const ffmpegReady = options.ffmpegAvailable !== undefined
    ? Boolean(options.ffmpegAvailable)
    : await checkFFmpeg();
  if (!ffmpegReady) {
    const message = `Audio mix cannot be measured: ${ffmpegInstallHint()}`;
    if (editorial) throw mixError('AUDIO_MIX_UNMEASURED', message, { ...baseEvidence, status: 'unmeasured' });
    return { ...baseEvidence, status: 'unmeasured', path: null, error: message, measured: null };
  }

  const graphOptions = {
    settings,
    hasMusic: Boolean(musicPath),
    hasSceneSound: Boolean(sceneSoundPath),
    durationSec: options.durationSec || null
  };
  const inputs = inputArgs({ narrationPath, musicPath, sceneSoundPath, settings });

  let firstMeasurement = null;
  try {
    const measureGraph = buildMixFiltergraph({ ...graphOptions, measureOnly: true });
    const measured = await runner([
      ...inputs, '-filter_complex', measureGraph.filtergraph,
      '-map', measureGraph.outputLabel, '-f', 'null', '-'
    ]);
    firstMeasurement = parseLoudnormMeasurement(`${measured?.stdout || ''}\n${measured?.stderr || ''}`);
  } catch (error) {
    if (editorial) {
      throw mixError('AUDIO_MIX_UNMEASURED',
        `Loudness measurement failed: ${error.message}`,
        { ...baseEvidence, status: 'unmeasured' });
    }
    return { ...baseEvidence, status: 'unmeasured', path: null, error: error.message, measured: null };
  }
  if (!firstMeasurement) {
    const message = 'Loudness measurement returned no usable values (silent or unreadable narration?)';
    if (editorial) throw mixError('AUDIO_MIX_UNMEASURED', message, { ...baseEvidence, status: 'unmeasured' });
    return { ...baseEvidence, status: 'unmeasured', path: null, error: message, measured: null };
  }

  const renderGraph = buildMixFiltergraph({ ...graphOptions, measurement: firstMeasurement });
  const isMp3 = path.extname(outputPath).toLowerCase() === '.mp3';
  await runner([
    '-y', ...inputs, '-filter_complex', renderGraph.filtergraph,
    '-map', renderGraph.outputLabel,
    '-c:a', isMp3 ? 'libmp3lame' : 'aac', '-b:a', '192k',
    '-ar', String(settings.sampleRate), outputPath
  ]);

  let verification = null;
  try {
    verification = await measureLoudness(outputPath, settings, runner);
  } catch (_error) {
    verification = null;
  }
  const assessment = assessLoudness(verification, settings);
  const evidence = {
    ...baseEvidence,
    path: outputPath,
    ducking: renderGraph.ducking,
    beds: renderGraph.beds,
    firstPass: firstMeasurement,
    measured: verification ? {
      integratedLufs: verification.inputI,
      truePeakDb: verification.inputTp,
      loudnessRange: verification.inputLra
    } : null,
    loudness: assessment,
    linear: renderGraph.loudness.linear
  };
  if (!assessment.pass) {
    const message = verification
      ? `Mixed audio measured ${fmt(assessment.integratedLufs)} LUFS / ${fmt(assessment.truePeakDb)} dBTP, ` +
        `outside ${fmt(settings.targetLufs)}±${AUDIO_MIX_PROFILE.toleranceLufs} LUFS / <=${fmt(settings.truePeakDb)} dBTP`
      : 'Mixed audio could not be verified after rendering';
    if (editorial) throw mixError('LOUDNESS_NOT_ACHIEVED', message, { ...evidence, status: 'failed' });
    return { ...evidence, status: 'loudness-warning', error: message };
  }
  return { ...evidence, status: 'ready', error: null };
}

module.exports = {
  AUDIO_MIX_PROFILE,
  DEFAULT_MIX_SETTINGS,
  MAX_BED_VOLUME,
  resolveMixSettings,
  parseLoudnormMeasurement,
  buildLoudnormFilter,
  buildMixFiltergraph,
  assessLoudness,
  measureLoudness,
  mixAudio
};
