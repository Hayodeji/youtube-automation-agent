'use strict';

const { validateTopicValidation } = require('./schemas');

/**
 * Blueprint step 9: topic-validation outlier scoring.
 *
 * Pure and deterministic: the same candidate + competitor evidence + `now`
 * always produce the same validation record. Evidence comes from an
 * injectable provider (fixtures in tests, a real search/trend service in
 * production); this module never scrapes anything itself.
 *
 * Score semantics (all 0-10, total is their sum, max 70):
 * - demand: audience demand from competitor views / search signal.
 * - outlierEvidence: views relative to channel size (median views when
 *   known, else subscriber count). Raw views alone never pass a topic.
 * - saturation: HEADROOM, not risk. 10 = uncrowded, 0 = every recent
 *   title already says the same thing. (The Mpemba fixture records 4 for
 *   a crowded topic, which only makes sense read this way.)
 * - curiosityGap / visualPotential / pillarFit / packagingPotential:
 *   author estimates when supplied, deterministic heuristics otherwise.
 */

const PILLARS = ['science', 'history', 'product-history', 'geography', 'technology'];

const PILLAR_KEYWORDS = {
  science: ['science', 'physics', 'chemistry', 'biology', 'space', 'nature', 'experiment', 'freeze', 'water', 'brain', 'evolution', 'climate', 'animal', 'planet', 'energy'],
  history: ['history', 'ancient', 'empire', 'war', 'century', 'civilisation', 'civilization', 'roman', 'egypt', 'medieval', 'king', 'queen', 'artifact', 'artefact', 'ruins'],
  'product-history': ['product', 'brand', 'invention', 'invented', 'company', 'cart', 'cola', 'phone history', 'origin of', 'how it was made', 'factory'],
  geography: ['geography', 'island', 'border', 'country', 'countries', 'map', 'river', 'mountain', 'desert', 'ocean', 'continent', 'capital'],
  technology: ['technology', 'internet', 'computer', 'software', 'cable', 'engineering', 'machine', 'robot', 'ai', 'network', 'satellite', 'battery']
};

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are',
  'was', 'were', 'it', 'its', 'this', 'that', 'how', 'why', 'what', 'when', 'can',
  'does', 'do', 'did', 'you', 'your', 'really', 'actually', 'than', 'then', 'into'
]);

const DAY_MS = 24 * 60 * 60 * 1000;

const VERDICTS = ['proceed', 'reframe', 'short-only', 'reject'];
const VERDICT_TO_DECISION = {
  proceed: 'approve',
  reframe: 'revise',
  'short-only': 'revise',
  reject: 'reject'
};

function clamp(value, min = 0, max = 10) {
  return Math.min(max, Math.max(min, value));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function median(values) {
  const sorted = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function tokenize(value) {
  return new Set(
    String(value || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
      .split(/\s+/)
      .map(word => word.replace(/^-+|-+$/g, ''))
      .filter(word => word.length > 2 && !STOP_WORDS.has(word))
  );
}

/** Jaccard similarity of meaningful title tokens, 0..1. */
function titleSimilarity(a, b) {
  const left = tokenize(a);
  const right = tokenize(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / (left.size + right.size - shared);
}

/**
 * Outlier ratio for one competitor video: views against the channel's own
 * baseline. Channel median views is the honest baseline; subscriber count
 * is the fallback. Returns null when neither baseline is known — raw views
 * with no baseline are demand evidence, not outlier evidence.
 */
function outlierRatio(video) {
  if (!isObject(video)) return null;
  const views = numberOrNull(video.views ?? video.viewCount);
  if (!views) return null;
  const baseline = numberOrNull(video.channelMedianViews ?? video.medianViews)
    || numberOrNull(video.channelSubs ?? video.subscribers ?? video.subscriberCount);
  if (!baseline) return null;
  return views / baseline;
}

function normalizeEvidence(evidence) {
  if (!Array.isArray(evidence)) return [];
  return evidence.filter(isObject).map(item => {
    const views = numberOrNull(item.views ?? item.viewCount) || 0;
    const channelSubs = numberOrNull(
      item.channelSubs ?? item.subscribers ?? item.subscriberCount
    ) || 0;
    const channelMedianViews = numberOrNull(item.channelMedianViews ?? item.medianViews) || 0;
    const publishedAt = text(item.publishedAt || item.date || item.published);
    const ratio = outlierRatio({ views, channelSubs, channelMedianViews });
    return {
      title: text(item.title),
      url: text(item.url),
      views,
      channelSubs,
      ...(channelMedianViews ? { channelMedianViews } : {}),
      publishedAt,
      ...(text(item.channel) ? { channel: text(item.channel) } : {}),
      note: text(item.note),
      ...(ratio !== null ? { outlierRatio: round1(ratio * 10) / 10 } : {})
    };
  });
}

function ageDays(publishedAt, now) {
  const time = Date.parse(publishedAt);
  if (!Number.isFinite(time)) return null;
  return Math.max(0, (now.getTime() - time) / DAY_MS);
}

function freshnessScore(evidence, now) {
  const ages = evidence.map(item => ageDays(item.publishedAt, now)).filter(a => a !== null);
  if (!ages.length) return 0;
  const newest = Math.min(...ages);
  if (newest <= 30) return 10;
  if (newest <= 90) return 8.5;
  if (newest <= 180) return 7;
  if (newest <= 365) return 5.5;
  if (newest <= 730) return 4;
  return 2.5;
}

/**
 * Saturation = recent near-identical titles. Compares each evidence title
 * with the working question and with the other evidence titles; only
 * titles from the last year count at full weight.
 */
function detectSaturation(evidence, workingQuestion, now = new Date()) {
  const items = normalizeEvidence(evidence);
  const similar = [];
  items.forEach((item, index) => {
    if (!item.title) return;
    const vsQuestion = titleSimilarity(item.title, workingQuestion);
    const vsPeers = items.reduce((best, peer, peerIndex) => (
      peerIndex === index || !peer.title
        ? best
        : Math.max(best, titleSimilarity(item.title, peer.title))
    ), 0);
    const similarity = Math.max(vsQuestion, vsPeers);
    if (similarity >= 0.45) {
      const age = ageDays(item.publishedAt, now);
      similar.push({
        title: item.title,
        similarity: round1(similarity * 100) / 100,
        publishedAt: item.publishedAt,
        recent: age === null ? false : age <= 365
      });
    }
  });
  const recentSimilar = similar.filter(item => item.recent).length;
  const olderSimilar = similar.length - recentSimilar;
  const penalty = recentSimilar * 1.6 + olderSimilar * 0.7;
  const headroom = items.length ? clamp(9.5 - penalty, 0.5, 10) : 0;
  return {
    headroom: round1(headroom),
    similarCount: similar.length,
    recentSimilarCount: recentSimilar,
    similar
  };
}

function inferPillar(candidate, question) {
  const declared = text(candidate.pillar || candidate.area).toLowerCase().replace(/\s+/g, '-');
  if (PILLARS.includes(declared)) return { pillar: declared, declared: true, fit: 9 };
  const haystack = `${question} ${text(candidate.topic)} ${text(candidate.angle)}`.toLowerCase();
  let best = null;
  for (const pillar of PILLARS) {
    const hits = PILLAR_KEYWORDS[pillar].filter(keyword => haystack.includes(keyword)).length;
    if (hits && (!best || hits > best.hits)) best = { pillar, hits };
  }
  if (best) return { pillar: best.pillar, declared: false, fit: clamp(6 + best.hits, 0, 9) };
  return { pillar: 'science', declared: false, fit: 2 };
}

function heuristicScores(candidate, question) {
  const lower = question.toLowerCase();
  let curiosity = 4;
  if (question.includes('?')) curiosity += 2;
  if (/\bwhy\b|\bhow\b/.test(lower)) curiosity += 1;
  if (/\breally\b|\bactually\b|\bsecret\b|\bhidden\b|\bmystery\b/.test(lower)) curiosity += 1;
  if (/\bvs\b|\bversus\b|\bfaster\b|\bbigger\b|\boldest\b|\bfirst\b/.test(lower)) curiosity += 1;
  if (/\d/.test(question)) curiosity += 0.5;

  let visual = 4;
  if (/\bmap\b|\bisland\b|\bborder\b|\briver\b|\bocean\b/.test(lower)) visual += 2.5;
  if (/\brace\b|\bvs\b|\bversus\b|\bfreez\w*\b|\bmelt\w*\b|\bbuild\w*\b|\bmachine\b/.test(lower)) visual += 2;
  if (/\bancient\b|\bcity\b|\bcities\b|\bcomputer\b|\bcable\b/.test(lower)) visual += 1.5;

  const words = question.split(/\s+/).filter(Boolean).length;
  let packaging = words >= 4 && words <= 10 ? 7 : words <= 14 ? 5.5 : 4;
  if (question.includes('?')) packaging += 1;
  if (/\bwhy\b|\bhow\b|\bcan\b/.test(lower)) packaging += 0.5;

  return {
    curiosityGap: clamp(curiosity),
    visualPotential: clamp(visual),
    packagingPotential: clamp(packaging)
  };
}

function authorScore(candidate, key) {
  const value = candidate[key] ?? (isObject(candidate.scores) ? candidate.scores[key] : undefined);
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value) : null;
}

function slugify(value) {
  return String(value || 'topic')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'topic';
}

function detectInaccurateTitle(candidate, question) {
  if (candidate.titleAccuracy === 'inaccurate' || candidate.titleAccuracy === 'misleading'
      || candidate.inaccurateTitle === true) {
    return true;
  }
  const title = text(candidate.title) || question;
  return /\balways\b|\bnever\b|\bproven\b/i.test(title)
    || /changes countries every/i.test(title);
}

/**
 * Score one candidate topic against competitor evidence.
 *
 * candidate: { topicId?, pillar?, workingQuestion|question|title|topic,
 *   viewerPromise?, honestVerdict?, audience?, angle?, correctedAngle?,
 *   titleAccuracy?, oneFact?, storyDepth?, searchDemand?, sources?,
 *   claimsGuardrails?, risks?, curiosityGap?/visualPotential?/
 *   packagingPotential?/pillarFit? (or scores{...}), evidence? }
 * evidence: competitor videos [{title, url, views, channelSubs,
 *   channelMedianViews?, publishedAt, note?}] — overrides candidate.evidence.
 * options: { now?: Date|string }
 *
 * Returns a topic-validation record (schema-conforming) plus verdict,
 * recommendedAngle, scoreBreakdown and rankScore.
 */
function scoreTopic(candidate, evidence, options = {}) {
  const input = isObject(candidate) ? candidate : { topic: String(candidate || '') };
  const now = options.now ? new Date(options.now) : new Date();
  const question = text(input.workingQuestion || input.question || input.title || input.topic);
  const items = normalizeEvidence(evidence ?? input.evidence ?? input.competitors);
  const risks = Array.isArray(input.risks) ? input.risks.filter(r => text(r)) : [];
  const notes = [];

  const { pillar, declared, fit } = inferPillar(input, question);
  if (!declared) risks.push(`pillar not declared; inferred "${pillar}" from the question`);

  // --- demand ---
  const viewCounts = items.map(item => item.views).filter(v => v > 0);
  let demand = null;
  if (viewCounts.length) {
    demand = clamp(2 * Math.log10(median(viewCounts)) - 4);
  }
  const search = numberOrNull(input.searchDemand ?? input.demandSignal);
  if (search !== null) {
    const searchScore = search <= 10 ? search : clamp(2 * Math.log10(search) - 3);
    demand = demand === null ? searchScore : clamp(demand * 0.7 + searchScore * 0.3);
  }
  if (demand === null) {
    demand = authorScore(input, 'demand');
    if (demand !== null) notes.push('demand taken from recorded editorial assessment; evidence has no view counts');
  }
  if (demand === null) demand = 0;

  // --- outlier evidence ---
  const ratios = items.map(item => item.outlierRatio).filter(r => typeof r === 'number');
  let outlierEvidence = null;
  let bestOutlierRatio = null;
  let medianOutlierRatio = null;
  if (ratios.length) {
    bestOutlierRatio = Math.max(...ratios);
    medianOutlierRatio = median(ratios);
    const blended = Math.sqrt(bestOutlierRatio * Math.max(medianOutlierRatio, 0.1));
    outlierEvidence = clamp(2 + 6.5 * Math.log10(Math.max(blended, 0.05)));
  } else {
    outlierEvidence = authorScore(input, 'outlierEvidence');
    if (outlierEvidence !== null) {
      notes.push('outlier evidence taken from recorded editorial assessment; evidence has no channel baseline');
    }
  }
  if (outlierEvidence === null) outlierEvidence = 0;

  // --- saturation / freshness ---
  const saturationInfo = detectSaturation(items, question, now);
  let saturation = saturationInfo.headroom;
  if (!items.length) {
    const recorded = authorScore(input, 'saturation');
    if (recorded !== null) saturation = recorded;
  } else if (items.filter(item => item.title).length < 3) {
    // Too few competitor titles to measure saturation from; a recorded
    // editorial assessment (e.g. the Mpemba fixture) is more honest than
    // declaring the topic uncrowded from one placeholder entry.
    const recorded = authorScore(input, 'saturation');
    if (recorded !== null) {
      saturation = recorded;
      notes.push('saturation taken from recorded editorial assessment; too few evidence titles to measure');
    }
  }
  const freshness = freshnessScore(items, now);

  // --- editorial sub-scores ---
  const heuristics = heuristicScores(input, question);
  const curiosityGap = authorScore(input, 'curiosityGap') ?? heuristics.curiosityGap;
  const visualPotential = authorScore(input, 'visualPotential') ?? heuristics.visualPotential;
  const packagingPotential = authorScore(input, 'packagingPotential') ?? heuristics.packagingPotential;
  const pillarFit = authorScore(input, 'pillarFit') ?? fit;

  const scores = {
    demand: round1(demand),
    outlierEvidence: round1(outlierEvidence),
    saturation: round1(saturation),
    curiosityGap: round1(curiosityGap),
    visualPotential: round1(visualPotential),
    pillarFit: round1(pillarFit),
    packagingPotential: round1(packagingPotential)
  };
  scores.total = round1(Object.values(scores).reduce((sum, value) => sum + value, 0));

  // --- angle differentiation ---
  const declaredAngle = text(input.angle || input.recommendedAngle);
  const correctedAngle = text(input.correctedAngle || input.correctedTitle);
  const angleOverlap = declaredAngle && items.length
    ? Math.max(...items.map(item => titleSimilarity(declaredAngle, item.title)), 0)
    : null;
  const angleDifferentiation = declaredAngle
    ? round1(clamp(9 - (angleOverlap || 0) * 8))
    : round1(clamp(3 + saturation * 0.4));

  const inaccurateTitle = detectInaccurateTitle(input, question);
  const oneFact = input.oneFact === true
    || (typeof input.storyDepth === 'number' && input.storyDepth <= 1);
  const keywordOnly = !items.length && !text(input.viewerPromise) && !text(input.honestVerdict)
    && authorScore(input, 'demand') === null;

  if (!items.length) risks.push('no competitor evidence recorded; keyword-only topics do not pass G1');
  if (saturation <= 4) risks.push('crowded topic; angle and execution must differentiate');
  if (saturationInfo.recentSimilarCount >= 3) {
    risks.push(`${saturationInfo.recentSimilarCount} near-identical titles in the last year`);
  }
  if (inaccurateTitle) risks.push('working title overclaims or is legally/factually inaccurate; reframe before packaging');
  if (oneFact) risks.push('one-fact topic; not enough story for a long video');
  if (pillarFit < 5) risks.push('weak fit to the five BunnyTales areas for an adult audience');
  if (items.length && !ratios.length && authorScore(input, 'outlierEvidence') === null) {
    risks.push('evidence has views but no channel baseline; outlier strength unproven');
  }

  const minimumsMet = curiosityGap >= 5 && visualPotential >= 5
    && packagingPotential >= 5 && demand >= 4 && outlierEvidence >= 3;

  let verdict;
  if (keywordOnly || pillarFit < 4 || scores.total < 30) {
    verdict = 'reject';
  } else if (oneFact && (saturation <= 6 || scores.total < 48)) {
    verdict = 'short-only';
  } else if (inaccurateTitle) {
    verdict = scores.total >= 34 ? 'reframe' : 'reject';
  } else if (scores.total >= 42 && minimumsMet && saturation >= 3.5) {
    verdict = 'proceed';
  } else if (scores.total >= 34 && demand >= 4) {
    verdict = 'reframe';
  } else {
    verdict = 'reject';
  }

  const recommendedAngle = correctedAngle || declaredAngle
    || (verdict === 'reframe'
      ? `Reframe "${question}" around the honest verdict and a distinct mechanism/story angle competitors have not used`
      : `Investigate "${question}" with an honest verdict, visual proof and the bunny host`);

  const sources = Array.isArray(input.sources) && input.sources.length
    ? input.sources
    : [{ citation: 'No sources recorded yet', doiOrUrl: 'about:blank', supports: [] }];
  if (!Array.isArray(input.sources) || !input.sources.length) {
    risks.push('no sources recorded; evidence desk must supply sources before G1 approval');
  }

  const rankScore = round1(
    scores.total - Math.max(0, 5 - saturation) * 1.5 + freshness * 0.3
    + angleDifferentiation * 0.2
  );

  return {
    topicId: text(input.topicId || input.id) || slugify(question),
    pillar,
    workingQuestion: question || 'Untitled topic',
    viewerPromise: text(input.viewerPromise)
      || 'A surprising question explained simply and visually, with an honest verdict.',
    honestVerdict: text(input.honestVerdict)
      || 'To be established from sources before packaging; do not overclaim.',
    audience: text(input.audience) || 'adults interested in science, history, product history, geography and technology',
    scores,
    evidence: items,
    sources,
    claimsGuardrails: Array.isArray(input.claimsGuardrails) && input.claimsGuardrails.length
      ? input.claimsGuardrails
      : ['Do not claim more than the sources support; answer the title question honestly.'],
    risks: [...new Set(risks)],
    decision: VERDICT_TO_DECISION[verdict],
    verdict,
    recommendedAngle,
    angle: recommendedAngle,
    rankScore,
    scoreBreakdown: {
      demand: scores.demand,
      outlierEvidence: scores.outlierEvidence,
      bestOutlierRatio,
      medianOutlierRatio: medianOutlierRatio === null ? null : round1(medianOutlierRatio * 10) / 10,
      saturationHeadroom: scores.saturation,
      recentSimilarTitles: saturationInfo.recentSimilarCount,
      similarTitles: saturationInfo.similar,
      freshness,
      curiosityGap: scores.curiosityGap,
      visualPotential: scores.visualPotential,
      pillarFit: scores.pillarFit,
      packagingPotential: scores.packagingPotential,
      angleDifferentiation,
      oneFact,
      inaccurateTitle,
      keywordOnly,
      minimumsMet,
      total: scores.total,
      notes
    }
  };
}

/** Rank candidates: verdict tier first, then rankScore (saturation-penalised). */
function rankTopics(candidates, evidenceByCandidate, options = {}) {
  const tier = { proceed: 0, reframe: 1, 'short-only': 2, reject: 3 };
  return (Array.isArray(candidates) ? candidates : [])
    .map((candidate, index) => {
      const evidence = typeof evidenceByCandidate === 'function'
        ? evidenceByCandidate(candidate, index)
        : Array.isArray(evidenceByCandidate) ? evidenceByCandidate[index] : undefined;
      return scoreTopic(candidate, evidence, options);
    })
    .sort((a, b) => tier[a.verdict] - tier[b.verdict] || b.rankScore - a.rankScore);
}

/**
 * Gate G1: editorial packaging may only start from a validated topic whose
 * verdict is proceed/reframe with a recorded angle. A legacy approved
 * topic-validation record (decision approve, no verdict field) is accepted
 * with its viewer promise as the recorded angle. Legacy non-editorial flow
 * never calls this.
 */
function assertTopicReadyForPackaging(topicValidation) {
  const errors = [];
  if (!isObject(topicValidation)) {
    errors.push('topic validation is missing; run topic validation before packaging');
  } else {
    const { valid, errors: schemaErrors } = validateTopicValidation(topicValidation);
    if (!valid) errors.push(...schemaErrors);
    const verdict = text(topicValidation.verdict)
      || (topicValidation.decision === 'approve' ? 'proceed' : '');
    if (!['proceed', 'reframe'].includes(verdict)) {
      errors.push(
        `topic verdict "${verdict || topicValidation.decision || 'unvalidated'}" does not pass gate G1; `
        + 'only proceed/reframe topics may enter packaging'
      );
    }
    const angle = text(topicValidation.recommendedAngle || topicValidation.angle
      || (verdict === 'proceed' ? topicValidation.viewerPromise : ''));
    if (!angle) errors.push('a recorded angle is required before packaging');
    if (!errors.length) {
      return {
        topicId: topicValidation.topicId,
        pillar: topicValidation.pillar,
        verdict,
        angle,
        viewerPromise: topicValidation.viewerPromise,
        honestVerdict: topicValidation.honestVerdict
      };
    }
  }
  const error = new Error(`Topic gate G1 blocked packaging: ${errors.join('; ')}`);
  error.code = 'TOPIC_GATE_BLOCKED';
  error.errors = errors;
  throw error;
}

module.exports = {
  PILLARS,
  VERDICTS,
  titleSimilarity,
  outlierRatio,
  detectSaturation,
  scoreTopic,
  validateTopic: scoreTopic,
  rankTopics,
  assertTopicReadyForPackaging
};
