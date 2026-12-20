'use strict';

/**
 * Blueprint step 10: publish package (gate G5).
 *
 * Builds the complete upload pack from locked packaging + storyboard + QC
 * report. The locked title is never SEO-rewritten, chapters are generated
 * from actual scene timings and validated against the real runtime (a
 * 7:20 chapter on a 2:47 video is impossible), and the Short description
 * never carries long-video chapters. Building refuses when QC is not
 * publishable or packaging is unlocked, and publishing still requires
 * Ibrahim's explicit approval flag — nothing auto-publishes.
 */

const { validatePackaging } = require('./schemas');
const { getLockedPackaging } = require('./packaging-stage');
const { buildCaptions } = require('./caption-builder');

const PUBLISH_PACKAGE_VERSION = 'bunnytales-publish-package-v1';
const RELATED_VIDEO_PLACEHOLDER = '{{RELATED_LONG_VIDEO_URL}}';
const MAX_TITLE_CHARS = 100;
const MAX_TAGS = 15;
const MAX_TAG_CHARS = 30;
const MAX_TAGS_TOTAL_CHARS = 400;
const MIN_CHAPTER_GAP_SEC = 10;

function packageError(message, details = {}) {
  const error = new Error(message);
  error.code = 'PUBLISH_PACKAGE_BLOCKED';
  error.status = 409;
  Object.assign(error, details);
  return error;
}

function formatTimestamp(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function truncateTitle(text, max = MAX_TITLE_CHARS) {
  const clean = String(text || '').trim().replace(/\s+/g, ' ');
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function chapterTitleFor(scene, index) {
  const raw = scene.chapterTitle || scene.onScreenText || scene.retentionBeat ||
    scene.narration || `Part ${index + 1}`;
  const clean = String(raw).trim().replace(/\s+/g, ' ');
  // On-screen labels are shouty by design; chapters read better title-cased
  // only when the whole label is uppercase.
  const titled = clean === clean.toUpperCase() && /[A-Z]/.test(clean)
    ? clean.toLowerCase().replace(/(^|[\s•\-–—(])(\p{L})/gu,
      (match, prefix, letter) => prefix + letter.toUpperCase())
    : clean;
  return titled.length > 80 ? `${titled.slice(0, 79).trim()}…` : titled;
}

/**
 * Chapters from scene timings, validated against the real runtime.
 * Throws (coded) if any scene/chapter sits at or beyond the duration —
 * metadata must never promise timestamps the video does not contain.
 */
function buildChapters(storyboard, durationSec) {
  const scenes = storyboard?.scenes || [];
  if (!scenes.length) throw packageError('Publish package blocked: storyboard has no scenes for chapters');
  const duration = Number(durationSec ?? storyboard.targetSeconds ??
    Math.max(...scenes.map(scene => Number(scene.endSec) || 0)));
  if (!Number.isFinite(duration) || duration <= 0) {
    throw packageError('Publish package blocked: a positive video duration is required for chapters');
  }
  for (const scene of scenes) {
    const start = Number(scene.startSec);
    const end = Number(scene.endSec);
    if (!Number.isFinite(start) || start < 0 || start >= duration) {
      throw packageError(
        `Publish package blocked: scene ${scene.sceneId || '?'} starts at ` +
        `${formatTimestamp(start)} but the video is only ${formatTimestamp(duration)} long`,
        { sceneId: scene.sceneId || null, durationSec: duration });
    }
    if (Number.isFinite(end) && end > duration + 1) {
      throw packageError(
        `Publish package blocked: scene ${scene.sceneId || '?'} ends at ` +
        `${formatTimestamp(end)}, beyond the ${formatTimestamp(duration)} runtime`,
        { sceneId: scene.sceneId || null, durationSec: duration });
    }
  }

  const chapters = [];
  scenes.forEach((scene, index) => {
    const startSec = index === 0 ? 0 : Math.floor(Number(scene.startSec));
    const previous = chapters[chapters.length - 1];
    // YouTube chapters need >= 10s each; merge scenes that start too close
    // to the previous chapter instead of emitting invalid chapters.
    if (previous && startSec - previous.startSec < MIN_CHAPTER_GAP_SEC) return;
    if (previous && startSec <= previous.startSec) return;
    chapters.push({
      sceneId: scene.sceneId || null,
      startSec,
      timestamp: formatTimestamp(startSec),
      title: chapterTitleFor(scene, index)
    });
  });
  if (chapters.length && chapters[0].startSec !== 0) chapters[0].startSec = 0;
  if (chapters.length) chapters[0].timestamp = '00:00';
  return validateChapters(chapters, duration);
}

/** Validate caller-supplied or generated chapters against the runtime. */
function validateChapters(chapters, durationSec) {
  const duration = Number(durationSec);
  if (!Array.isArray(chapters) || !chapters.length) {
    throw packageError('Publish package blocked: at least one chapter is required');
  }
  let previous = -1;
  for (const chapter of chapters) {
    const start = Number(chapter.startSec);
    if (!Number.isFinite(start) || start < 0 || start >= duration) {
      throw packageError(
        `Publish package blocked: chapter "${chapter.title || ''}" at ` +
        `${formatTimestamp(start)} is outside the ${formatTimestamp(duration)} runtime`,
        { durationSec: duration });
    }
    if (start <= previous) {
      throw packageError('Publish package blocked: chapter timestamps must strictly increase');
    }
    previous = start;
  }
  if (Number(chapters[0].startSec) !== 0) {
    throw packageError('Publish package blocked: first chapter must start at 00:00');
  }
  return chapters.map(chapter => ({
    sceneId: chapter.sceneId || null,
    startSec: Math.floor(Number(chapter.startSec)),
    timestamp: formatTimestamp(chapter.startSec),
    title: String(chapter.title || '').trim()
  }));
}

function collectSources(topicValidation, storyboards, extraSources = []) {
  const catalogue = new Map();
  for (const source of [...(topicValidation?.sources || []), ...extraSources]) {
    if (source?.id) catalogue.set(source.id, source);
    else if (source?.citation) catalogue.set(source.citation, source);
  }
  const usedIds = [];
  for (const storyboard of storyboards) {
    for (const scene of storyboard?.scenes || []) {
      for (const id of scene.sourceIds || []) {
        if (!usedIds.includes(id)) usedIds.push(id);
      }
    }
  }
  const unknown = usedIds.filter(id => !catalogue.has(id));
  if (unknown.length) {
    throw packageError(
      `Publish package blocked: scenes cite unknown source ids: ${unknown.join(', ')}`,
      { unknownSourceIds: unknown });
  }
  // Only sources actually cited by scenes go in the description; uncited
  // catalogue entries are not fake credits.
  return usedIds.map(id => {
    const source = catalogue.get(id);
    return {
      id,
      citation: source.citation || id,
      doiOrUrl: source.doiOrUrl || source.url || ''
    };
  });
}

function buildTags({ provided = [], topicValidation, locked }) {
  const raw = [...provided];
  if (topicValidation?.pillar) raw.push(topicValidation.pillar);
  raw.push('BunnyTales Studio');
  for (const word of String(locked?.title || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length > 3 && !['really', 'with', 'from', 'that', 'this', 'what', 'when'].includes(word)) {
      raw.push(word);
    }
  }
  const tags = [];
  let total = 0;
  for (const candidate of raw) {
    const tag = String(candidate || '').trim().replace(/\s+/g, ' ').slice(0, MAX_TAG_CHARS);
    if (!tag || tags.some(existing => existing.toLowerCase() === tag.toLowerCase())) continue;
    if (tags.length >= MAX_TAGS || total + tag.length > MAX_TAGS_TOTAL_CHARS) break;
    tags.push(tag);
    total += tag.length;
  }
  return tags;
}

function captionPack(storyboard, provided) {
  if (provided?.srt || provided?.vtt) {
    return {
      srt: provided.srt || null,
      vtt: provided.vtt || null,
      srtPath: provided.srtPath || provided.path || null,
      vttPath: provided.vttPath || null
    };
  }
  if (!storyboard?.scenes?.length) return { srt: null, vtt: null, srtPath: null, vttPath: null };
  const built = buildCaptions(storyboard);
  return { srt: built.srt, vtt: built.vtt, srtPath: null, vttPath: null };
}

function assertQcReady(qcReport, label) {
  if (!qcReport) {
    throw packageError(
      `Publish package blocked: no QC report for the ${label}; ` +
      'run the QC gate (step 8) before building a publish package');
  }
  if (qcReport.verdict !== 'ready-for-ibrahim' || qcReport.publishable === false) {
    const blockers = (qcReport.failures || []).map(f => f.checkId).join(', ') || 'unknown';
    throw packageError(
      `Publish package blocked: ${label} QC verdict is "${qcReport.verdict}" ` +
      `(repair required: ${blockers})`,
      { qcReport });
  }
}

/**
 * Build the complete G5 upload pack. Pure: no uploads, no network.
 * `seo` may contribute tags only — its title is ignored so a locked
 * packaging title can never be SEO-rewritten at publish time.
 */
function buildPublishPackage(input = {}) {
  const {
    packaging,
    storyboard,
    shortStoryboard = null,
    qcReport,
    shortQcReport = null,
    topicValidation = null,
    sources: extraSources = [],
    seo = null,
    tags: providedTags = [],
    durationSec,
    shortDurationSec,
    thumbnailPath = null,
    shortThumbnailPath = null,
    captions = null,
    shortCaptions = null,
    shortTitle = null,
    pinnedComment = null,
    nextVideo = null,
    relatedLongVideoUrl = null,
    settings = {},
    approval = {},
    now = null
  } = input;

  const packagingCheck = validatePackaging(packaging);
  if (!packagingCheck.valid) {
    throw packageError(
      `Publish package blocked: packaging is not locked (${packagingCheck.errors.join('; ')})`,
      { errors: packagingCheck.errors });
  }
  assertQcReady(qcReport, 'long video');
  if (shortStoryboard && shortQcReport) assertQcReady(shortQcReport, 'Short');
  if (!storyboard?.scenes?.length) {
    throw packageError('Publish package blocked: a long-video storyboard is required');
  }

  const locked = getLockedPackaging(packaging);
  const longDuration = Number(durationSec ?? qcReport.durationSec ??
    storyboard.targetSeconds ??
    Math.max(...storyboard.scenes.map(scene => Number(scene.endSec) || 0)));
  const chapters = buildChapters(storyboard, longDuration);
  const sources = collectSources(
    topicValidation, [storyboard, shortStoryboard].filter(Boolean), extraSources);
  const tags = buildTags({
    provided: [...providedTags, ...(seo?.tags || [])], topicValidation, locked
  });

  const hookLine = topicValidation?.viewerPromise || locked.viewerPromise || '';
  const descriptionLines = [hookLine, ''];
  if (topicValidation?.honestVerdict) {
    descriptionLines.push(`The honest verdict: ${topicValidation.honestVerdict}`, '');
  }
  descriptionLines.push('Chapters:');
  for (const chapter of chapters) {
    descriptionLines.push(`${chapter.timestamp} ${chapter.title}`);
  }
  if (sources.length) {
    descriptionLines.push('', 'Sources:');
    for (const source of sources) {
      descriptionLines.push(source.doiOrUrl
        ? `- ${source.citation} — ${source.doiOrUrl}`
        : `- ${source.citation}`);
    }
  }
  // Next-video link only when a real URL exists; never a placeholder link.
  if (nextVideo?.url) {
    descriptionLines.push('', `Watch next: ${nextVideo.title || 'next video'} — ${nextVideo.url}`);
  }
  descriptionLines.push('', 'BunnyTales Studio — surprising origins, mysteries and hidden systems, explained simply.');
  const description = descriptionLines.join('\n').trim();

  const derivedShortTitle = shortTitle || packaging.shortTitle ||
    packaging.titles.find(title => title.text !== locked.title)?.text ||
    locked.title;
  const short = shortStoryboard ? {
    title: truncateTitle(derivedShortTitle),
    // Own hook, #Shorts, related-video placeholder — never long chapters.
    description: [
      shortStoryboard.scenes[0]?.narration || locked.openingHook?.narration || hookLine,
      '',
      `Full story: ${relatedLongVideoUrl || RELATED_VIDEO_PLACEHOLDER}`,
      '',
      '#Shorts #BunnyTalesStudio'
    ].join('\n').trim(),
    relatedVideo: relatedLongVideoUrl || RELATED_VIDEO_PLACEHOLDER,
    relatedVideoIsPlaceholder: !relatedLongVideoUrl,
    thumbnailPath: shortThumbnailPath || packaging.shortThumbnailPath || null,
    thumbnailText: locked.thumbnailText,
    durationSec: Number(shortDurationSec ?? shortQcReport?.durationSec ??
      shortStoryboard.targetSeconds ??
      Math.max(...shortStoryboard.scenes.map(scene => Number(scene.endSec) || 0))),
    captions: captionPack(shortStoryboard, shortCaptions)
  } : null;
  if (short && /\n\d{1,2}:\d{2}\s/.test(short.description)) {
    throw packageError('Publish package blocked: Short description must not contain chapters');
  }

  const selectedThumbnail = packaging.thumbnails.find(
    item => item.id === locked.thumbnailId) || {};
  const aiDisclosureRequired = settings.containsSyntheticMedia !== false;
  const resolvedSettings = {
    privacyStatus: settings.privacyStatus || 'private',
    publishAt: settings.publishAt || null,
    madeForKids: settings.madeForKids === true,
    containsSyntheticMedia: aiDisclosureRequired,
    aiDisclosure: {
      required: aiDisclosureRequired,
      guidance: aiDisclosureRequired
        ? 'Set YouTube altered/synthetic-media disclosure: AI-generated visuals/voice. ' +
          'Disclose in upload settings; do not bury it in the description only.'
        : 'No synthetic-media disclosure flagged; confirm at G5 before publishing.'
    },
    categoryId: settings.categoryId || '27',
    defaultLanguage: settings.defaultLanguage || 'en'
  };

  const uploadChecklist = [
    'Upload long video first with the locked title (do not edit the title at upload)',
    'Set the 16:9 thumbnail file and check it at phone size',
    'Paste the long description; confirm every chapter timestamp is inside the runtime',
    'Upload caption file (SRT/VTT) for the long video',
    'Set synthetic-media disclosure and made-for-kids flags from package settings',
    ...(short ? [
      'Upload the Short with its own title and vertical thumbnail',
      'Paste the Short description (no chapters) and set Related video to the long video',
      `Replace ${RELATED_VIDEO_PLACEHOLDER} with the long-video URL once it exists`
    ] : []),
    'Post and pin the pinned comment',
    'Record publish date; 24h and 7d reviews are due from the learning record'
  ];

  return {
    packageVersion: PUBLISH_PACKAGE_VERSION,
    topicId: locked.topicId,
    createdAt: now ? new Date(now).toISOString() : new Date().toISOString(),
    long: {
      title: locked.title,
      titleLocked: true,
      description,
      chapters,
      durationSec: longDuration,
      thumbnailPath: thumbnailPath || selectedThumbnail.imagePath || null,
      thumbnailText: locked.thumbnailText,
      thumbnailId: locked.thumbnailId,
      captions: captionPack(storyboard, captions)
    },
    short,
    sources,
    tags,
    pinnedComment: pinnedComment ||
      `${topicValidation?.workingQuestion || locked.title} ` +
      'What did you expect before watching? Tell me below — full sources are in the description.',
    settings: resolvedSettings,
    qc: {
      verdict: qcReport.verdict,
      publishable: true,
      shortVerdict: shortQcReport?.verdict || null
    },
    approval: {
      required: true,
      ibrahimApproved: approval.ibrahimApproved === true,
      approvedAt: approval.ibrahimApproved ? (approval.approvedAt || null) : null,
      gate: 'G5'
    },
    uploadChecklist
  };
}

/**
 * G5 approval enforcement: an editorial publish package may only publish
 * when Ibrahim's approval flag is explicitly set (on the package, the
 * schedule entry, or the publish call). Legacy entries without a package
 * are unaffected.
 */
function assertPublishApproved(publishPackage, options = {}) {
  if (!publishPackage) return true;
  const approved = options.ibrahimApproved === true ||
    publishPackage.approval?.ibrahimApproved === true;
  if (!approved) {
    const error = new Error(
      'Publishing is blocked at gate G5: Ibrahim approval flag is not set ' +
      'for this publish package. Nothing auto-publishes.');
    error.code = 'APPROVAL_REQUIRED';
    error.status = 409;
    throw error;
  }
  return true;
}

module.exports = {
  PUBLISH_PACKAGE_VERSION,
  RELATED_VIDEO_PLACEHOLDER,
  formatTimestamp,
  truncateTitle,
  buildChapters,
  validateChapters,
  buildPublishPackage,
  assertPublishApproved
};
