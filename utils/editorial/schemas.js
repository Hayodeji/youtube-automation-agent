'use strict';

/**
 * Editorial stage contracts for the BunnyTales pipeline upgrade.
 *
 * The JSON Schema documents below are the portable contract. The hand-rolled
 * validators enforce the same rules (plus cross-field rules JSON Schema cannot
 * express cleanly, such as visual-beat spacing) without adding a dependency.
 */

const SCHEMA_VERSION = '1.0.0';

const VISUAL_BEAT_TYPES = [
  'camera-move', 'label-reveal', 'graph', 'timeline', 'map',
  'comparison', 'process-change', 'bunny-reaction', 'callout'
];
const GRAPHIC_TEMPLATE_NAMES = ['graph', 'timeline', 'map', 'comparison', 'label'];

const BANNED_NARRATION_PATTERNS = [
  { id: 'template-greeting', pattern: /\bhey everyone\b|\bwelcome back to the channel\b|\bwelcome to (?:the|my) channel\b/i },
  { id: 'invented-credibility', pattern: /\bi(?:'ve| have) spent (?:months|years|weeks) researching\b|\bafter working with hundreds of people\b|\btrust me,? i(?:'m| am) an expert\b/i },
  { id: 'section-announcement', pattern: /^\s*section\s+\d+\s*[:.-]/im },
  { id: 'fake-urgency', pattern: /\byou won't believe\b|\bmust watch\b|\bwatch (?:this )?before it(?:'s| is) deleted\b/i }
];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isScore(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10;
}

function wordCount(text) {
  return String(text || '')
    .replace(/[^\p{L}\p{N}'’-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function result(errors) {
  return { valid: errors.length === 0, errors };
}

function requireString(errors, value, path) {
  if (!isNonEmptyString(value)) errors.push(`${path} must be a non-empty string`);
}

function requireStringArray(errors, value, path, { allowEmpty = true } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    errors.push(`${path} must be ${allowEmpty ? 'an' : 'a non-empty'} array of strings`);
    return;
  }
  value.forEach((item, index) => {
    if (!isNonEmptyString(item)) errors.push(`${path}[${index}] must be a non-empty string`);
  });
}

function findBannedNarration(text) {
  return BANNED_NARRATION_PATTERNS
    .filter(({ pattern }) => pattern.test(String(text || '')))
    .map(({ id }) => id);
}

const topicValidationSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'bunnytales/topic-validation/1.0.0',
  type: 'object',
  required: ['topicId', 'pillar', 'workingQuestion', 'viewerPromise', 'honestVerdict', 'audience', 'scores', 'evidence', 'sources', 'claimsGuardrails', 'risks', 'decision'],
  properties: {
    topicId: { type: 'string', minLength: 1 },
    pillar: { enum: ['science', 'history', 'product-history', 'geography', 'technology'] },
    workingQuestion: { type: 'string', minLength: 1 },
    viewerPromise: { type: 'string', minLength: 1 },
    honestVerdict: { type: 'string', minLength: 1 },
    audience: { type: 'string', minLength: 1 },
    scores: { type: 'object' },
    evidence: { type: 'array' },
    sources: { type: 'array', minItems: 1 },
    claimsGuardrails: { type: 'array', minItems: 1, items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
    decision: { enum: ['approve', 'reject', 'revise'] }
  }
};

const packagingSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'bunnytales/packaging/1.0.0',
  type: 'object',
  required: ['topicId', 'viewerPromise', 'titles', 'thumbnails', 'selected', 'openingHook', 'promiseDelivery'],
  properties: {
    topicId: { type: 'string', minLength: 1 },
    viewerPromise: { type: 'string', minLength: 1 },
    titles: { type: 'array', minItems: 10, maxItems: 10 },
    thumbnails: { type: 'array', minItems: 3, maxItems: 3 },
    selected: {
      type: 'object',
      required: ['title', 'thumbnailId'],
      properties: {
        title: { type: 'string', minLength: 1 },
        thumbnailId: { type: 'string', minLength: 1 }
      }
    },
    openingHook: { type: 'object' },
    promiseDelivery: { type: 'string', minLength: 1 },
    shortAngle: { type: 'string' }
  }
};

const storyboardSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'bunnytales/storyboard/1.0.0',
  type: 'object',
  required: ['videoId', 'format', 'aspectRatio', 'targetSeconds', 'voiceProfileId', 'characterBibleId', 'scenes'],
  properties: {
    videoId: { type: 'string', minLength: 1 },
    format: { enum: ['long', 'short'] },
    aspectRatio: { enum: ['16:9', '9:16'] },
    targetSeconds: { type: 'number', exclusiveMinimum: 0 },
    voiceProfileId: { type: 'string', minLength: 1 },
    characterBibleId: { type: 'string', minLength: 1 },
    scenes: { type: 'array', minItems: 1 }
  }
};

const qcReportSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'bunnytales/qc-report/1.0.0',
  type: 'object',
  required: ['videoId', 'draftPath', 'durationSec', 'resolution', 'fps', 'checks', 'frames', 'failures', 'verdict'],
  properties: {
    videoId: { type: 'string', minLength: 1 },
    draftPath: { type: 'string', minLength: 1 },
    durationSec: { type: 'number', exclusiveMinimum: 0 },
    resolution: { type: 'string', pattern: '^\\d+x\\d+$' },
    fps: { type: 'number', exclusiveMinimum: 0 },
    checks: { type: 'object' },
    frames: { type: 'array' },
    failures: { type: 'array' },
    verdict: { enum: ['ready-for-ibrahim', 'repair-required'] }
  }
};

const SCORE_KEYS = [
  'demand', 'outlierEvidence', 'saturation', 'curiosityGap',
  'visualPotential', 'pillarFit', 'packagingPotential'
];

function validateTopicValidation(topic) {
  const errors = [];
  if (!isObject(topic)) return result(['topicValidation must be an object']);

  ['topicId', 'pillar', 'workingQuestion', 'viewerPromise', 'honestVerdict', 'audience']
    .forEach(field => requireString(errors, topic[field], field));
  if (!topicValidationSchema.properties.pillar.enum.includes(topic.pillar)) {
    errors.push(`pillar must be one of: ${topicValidationSchema.properties.pillar.enum.join(', ')}`);
  }
  if (!['approve', 'reject', 'revise'].includes(topic.decision)) {
    errors.push('decision must be approve, reject, or revise');
  }

  if (!isObject(topic.scores)) {
    errors.push('scores must be an object');
  } else {
    let total = 0;
    for (const key of SCORE_KEYS) {
      if (!isScore(topic.scores[key])) errors.push(`scores.${key} must be a number from 0 to 10`);
      else total += topic.scores[key];
    }
    if (typeof topic.scores.total !== 'number' || Math.abs(topic.scores.total - total) > 0.001) {
      errors.push(`scores.total must equal the sum of score components (${total})`);
    }
  }

  if (!Array.isArray(topic.evidence)) errors.push('evidence must be an array');
  if (!Array.isArray(topic.sources) || topic.sources.length === 0) {
    errors.push('sources must be a non-empty array');
  } else {
    topic.sources.forEach((source, index) => {
      if (!isObject(source)) {
        errors.push(`sources[${index}] must be an object`);
        return;
      }
      requireString(errors, source.citation, `sources[${index}].citation`);
      requireString(errors, source.doiOrUrl, `sources[${index}].doiOrUrl`);
      requireStringArray(errors, source.supports, `sources[${index}].supports`);
    });
  }
  requireStringArray(errors, topic.claimsGuardrails, 'claimsGuardrails', { allowEmpty: false });
  requireStringArray(errors, topic.risks, 'risks');
  return result(errors);
}

function validatePackaging(packaging) {
  const errors = [];
  if (!isObject(packaging)) return result(['packaging must be an object']);

  requireString(errors, packaging.topicId, 'topicId');
  requireString(errors, packaging.viewerPromise, 'viewerPromise');
  requireString(errors, packaging.promiseDelivery, 'promiseDelivery');

  const titleTexts = [];
  if (!Array.isArray(packaging.titles) || packaging.titles.length !== 10) {
    errors.push('titles must contain exactly 10 title options');
  } else {
    packaging.titles.forEach((title, index) => {
      if (!isObject(title)) {
        errors.push(`titles[${index}] must be an object`);
        return;
      }
      requireString(errors, title.text, `titles[${index}].text`);
      if (isNonEmptyString(title.text)) {
        titleTexts.push(title.text);
        if (title.chars !== undefined && title.chars !== title.text.length) {
          errors.push(`titles[${index}].chars must equal the title length (${title.text.length})`);
        }
      }
      for (const key of ['clarity', 'curiosity', 'honesty', 'searchFit']) {
        if (title[key] !== undefined && !isScore(title[key])) {
          errors.push(`titles[${index}].${key} must be a number from 0 to 10`);
        }
      }
    });
    if (new Set(titleTexts.map(text => text.toLowerCase())).size !== titleTexts.length) {
      errors.push('titles must be unique');
    }
  }

  const thumbnailIds = [];
  if (!Array.isArray(packaging.thumbnails) || packaging.thumbnails.length !== 3) {
    errors.push('thumbnails must contain exactly 3 thumbnail concepts');
  } else {
    packaging.thumbnails.forEach((thumbnail, index) => {
      if (!isObject(thumbnail)) {
        errors.push(`thumbnails[${index}] must be an object`);
        return;
      }
      requireString(errors, thumbnail.id, `thumbnails[${index}].id`);
      requireString(errors, thumbnail.text, `thumbnails[${index}].text`);
      requireString(errors, thumbnail.concept, `thumbnails[${index}].concept`);
      if (isNonEmptyString(thumbnail.id)) thumbnailIds.push(thumbnail.id);
      const words = wordCount(thumbnail.text);
      if (words < 2 || words > 4) {
        errors.push(`thumbnails[${index}].text must be 2-4 words (got ${words})`);
      }
      for (const key of ['clarity', 'curiosity', 'honesty']) {
        if (thumbnail[key] !== undefined && !isScore(thumbnail[key])) {
          errors.push(`thumbnails[${index}].${key} must be a number from 0 to 10`);
        }
      }
    });
    if (new Set(thumbnailIds).size !== thumbnailIds.length) {
      errors.push('thumbnail ids must be unique');
    }
  }

  if (!isObject(packaging.selected)) {
    errors.push('selected must record the locked title and thumbnailId before scripting');
  } else {
    requireString(errors, packaging.selected.title, 'selected.title');
    requireString(errors, packaging.selected.thumbnailId, 'selected.thumbnailId');
    if (isNonEmptyString(packaging.selected.title) && titleTexts.length &&
        !titleTexts.includes(packaging.selected.title)) {
      errors.push('selected.title must be one of the 10 title options');
    }
    if (isNonEmptyString(packaging.selected.thumbnailId) && thumbnailIds.length &&
        !thumbnailIds.includes(packaging.selected.thumbnailId)) {
      errors.push('selected.thumbnailId must be one of the 3 thumbnail concepts');
    }
  }

  if (!isObject(packaging.openingHook)) {
    errors.push('openingHook must be locked before scripting');
  } else {
    requireString(errors, packaging.openingHook.visual, 'openingHook.visual');
    requireString(errors, packaging.openingHook.narration, 'openingHook.narration');
    requireString(errors, packaging.openingHook.onScreenText, 'openingHook.onScreenText');
    if (typeof packaging.openingHook.seconds !== 'number' ||
        packaging.openingHook.seconds <= 0 || packaging.openingHook.seconds > 30) {
      errors.push('openingHook.seconds must be greater than 0 and no more than 30');
    }
    const banned = findBannedNarration(packaging.openingHook.narration);
    if (banned.length) errors.push(`openingHook.narration contains banned narration: ${banned.join(', ')}`);
  }

  return result(errors);
}

function validateStoryboard(storyboard) {
  const errors = [];
  if (!isObject(storyboard)) return result(['storyboard must be an object']);

  requireString(errors, storyboard.videoId, 'videoId');
  requireString(errors, storyboard.voiceProfileId, 'voiceProfileId');
  requireString(errors, storyboard.characterBibleId, 'characterBibleId');
  if (!['long', 'short'].includes(storyboard.format)) errors.push('format must be long or short');
  if (!['16:9', '9:16'].includes(storyboard.aspectRatio)) errors.push('aspectRatio must be 16:9 or 9:16');
  if (storyboard.format === 'short' && storyboard.aspectRatio !== '9:16') {
    errors.push('short storyboards must use aspectRatio 9:16');
  }
  if (storyboard.format === 'long' && storyboard.aspectRatio !== '16:9') {
    errors.push('long storyboards must use aspectRatio 16:9');
  }
  if (typeof storyboard.targetSeconds !== 'number' || storyboard.targetSeconds <= 0) {
    errors.push('targetSeconds must be a positive number');
  }
  if (!Array.isArray(storyboard.scenes) || storyboard.scenes.length === 0) {
    errors.push('scenes must be a non-empty array');
    return result(errors);
  }

  const sceneIds = new Set();
  let previousEnd = 0;
  storyboard.scenes.forEach((scene, index) => {
    const path = `scenes[${index}]`;
    if (!isObject(scene)) {
      errors.push(`${path} must be an object`);
      return;
    }
    requireString(errors, scene.sceneId, `${path}.sceneId`);
    if (sceneIds.has(scene.sceneId)) errors.push(`${path}.sceneId must be unique`);
    sceneIds.add(scene.sceneId);
    requireString(errors, scene.narration, `${path}.narration`);
    requireString(errors, scene.visual, `${path}.visual`);
    requireString(errors, scene.onScreenText, `${path}.onScreenText`);
    requireString(errors, scene.retentionBeat, `${path}.retentionBeat`);
    requireStringArray(errors, scene.sourceIds, `${path}.sourceIds`);
    if (scene.claims !== undefined) requireStringArray(errors, scene.claims, `${path}.claims`);
    if (Array.isArray(scene.claims) && scene.claims.length > 0 &&
        (!Array.isArray(scene.sourceIds) || scene.sourceIds.length === 0)) {
      errors.push(`${path}.sourceIds must support every factual claim in ${path}.claims`);
    }

    const banned = findBannedNarration(scene.narration);
    if (banned.length) errors.push(`${path}.narration contains banned narration: ${banned.join(', ')}`);

    const { startSec, endSec } = scene;
    if (typeof startSec !== 'number' || typeof endSec !== 'number' || endSec <= startSec) {
      errors.push(`${path} must have numeric startSec/endSec with endSec greater than startSec`);
      return;
    }
    if (startSec < previousEnd - 0.001) errors.push(`${path} overlaps the previous scene`);
    previousEnd = endSec;

    if (!Array.isArray(scene.visualBeats) || scene.visualBeats.length === 0) {
      errors.push(`${path}.visualBeats must be a non-empty array`);
      return;
    }
    const beatTimes = [];
    scene.visualBeats.forEach((beat, beatIndex) => {
      if (!isObject(beat) || typeof beat.atSec !== 'number' || !isNonEmptyString(beat.change)) {
        errors.push(`${path}.visualBeats[${beatIndex}] must have numeric atSec and non-empty change`);
        return;
      }
      if (beat.atSec < startSec || beat.atSec > endSec) {
        errors.push(`${path}.visualBeats[${beatIndex}].atSec must fall inside the scene`);
      }
      if (beat.type !== undefined && !VISUAL_BEAT_TYPES.includes(beat.type)) {
        errors.push(`${path}.visualBeats[${beatIndex}].type must be one of: ${VISUAL_BEAT_TYPES.join(', ')}`);
      }
      if (beat.template !== undefined && !GRAPHIC_TEMPLATE_NAMES.includes(beat.template)) {
        errors.push(`${path}.visualBeats[${beatIndex}].template must be one of: ${GRAPHIC_TEMPLATE_NAMES.join(', ')}`);
      }
      if (beat.data !== undefined && !isObject(beat.data)) {
        errors.push(`${path}.visualBeats[${beatIndex}].data must be an object`);
      }
      beatTimes.push(beat.atSec);
    });
    const sorted = [...beatTimes].sort((a, b) => a - b);
    if (beatTimes.some((time, beatIndex) => time !== sorted[beatIndex])) {
      errors.push(`${path}.visualBeats must be ordered by atSec`);
    }
    const checkpoints = [startSec, ...sorted, endSec];
    for (let i = 1; i < checkpoints.length; i++) {
      if (checkpoints[i] - checkpoints[i - 1] > 7.001) {
        errors.push(`${path} has a visual gap longer than 7 seconds`);
        break;
      }
    }
  });

  if (typeof storyboard.targetSeconds === 'number' &&
      Math.abs(previousEnd - storyboard.targetSeconds) > 1) {
    errors.push('scene timings must end within 1 second of targetSeconds');
  }
  return result(errors);
}

const QC_PASS_FAIL_CHECKS = [
  'sceneOrder', 'narrationExact', 'captionsReadable', 'labelsReadable',
  'characterConsistent', 'claimsHonest', 'audioPresent',
  'thumbnailMobileReadable', 'chaptersMatchRuntime'
];

function validateQcReport(report) {
  const errors = [];
  if (!isObject(report)) return result(['qcReport must be an object']);

  requireString(errors, report.videoId, 'videoId');
  requireString(errors, report.draftPath, 'draftPath');
  requireString(errors, report.resolution, 'resolution');
  if (isNonEmptyString(report.resolution) && !/^\d+x\d+$/.test(report.resolution)) {
    errors.push('resolution must look like 1080x1920');
  }
  if (typeof report.durationSec !== 'number' || report.durationSec <= 0) {
    errors.push('durationSec must be a positive number');
  }
  if (typeof report.fps !== 'number' || report.fps <= 0) errors.push('fps must be a positive number');
  if (!['ready-for-ibrahim', 'repair-required'].includes(report.verdict)) {
    errors.push('verdict must be ready-for-ibrahim or repair-required');
  }

  let hasFailure = false;
  if (!isObject(report.checks)) {
    errors.push('checks must be an object');
  } else {
    for (const key of QC_PASS_FAIL_CHECKS) {
      if (!['pass', 'fail'].includes(report.checks[key])) {
        errors.push(`checks.${key} must be pass or fail`);
      } else if (report.checks[key] === 'fail') {
        hasFailure = true;
      }
    }
    if (typeof report.checks.loudnessLufs !== 'number') errors.push('checks.loudnessLufs must be a number');
    if (typeof report.checks.truePeakDb !== 'number') errors.push('checks.truePeakDb must be a number');
    if (typeof report.checks.truePeakDb === 'number' && report.checks.truePeakDb > -1.5) hasFailure = true;
  }

  if (!Array.isArray(report.frames)) errors.push('frames must be an array');
  if (!Array.isArray(report.failures)) {
    errors.push('failures must be an array');
  } else {
    report.failures.forEach((failure, index) => {
      if (!isObject(failure) || !['blocker', 'minor'].includes(failure.severity) ||
          !isNonEmptyString(failure.fix)) {
        errors.push(`failures[${index}] must have severity blocker|minor and a fix`);
      } else if (failure.severity === 'blocker') {
        hasFailure = true;
      }
    });
  }

  if (hasFailure && report.verdict === 'ready-for-ibrahim') {
    errors.push('verdict must be repair-required when a check fails or a blocker exists');
  }
  if (!hasFailure && report.verdict === 'repair-required') {
    errors.push('verdict must be ready-for-ibrahim when no check fails and no blocker exists');
  }
  return result(errors);
}

module.exports = {
  SCHEMA_VERSION,
  BANNED_NARRATION_PATTERNS,
  VISUAL_BEAT_TYPES,
  GRAPHIC_TEMPLATE_NAMES,
  topicValidationSchema,
  packagingSchema,
  storyboardSchema,
  qcReportSchema,
  wordCount,
  findBannedNarration,
  validateTopicValidation,
  validatePackaging,
  validateStoryboard,
  validateQcReport
};
