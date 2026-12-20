'use strict';

/**
 * Blueprint step 10: learning loop.
 *
 * One outcome record per published video: topic scores, packaging choice
 * and QC verdict captured at publish time, then 24h / 7d metrics recorded
 * through an injectable provider (no live scraping here). Review summaries
 * are pure functions that turn metrics into structured lessons — packaging
 * vs CTR, retention drop scene, Short-to-long traffic — which feed the
 * next topic/packaging decisions. Review scheduling is data (due
 * timestamps), not real cron.
 */

const LEARNING_RECORD_VERSION = 'bunnytales-learning-v1';
const REVIEW_WINDOWS = [
  { window: '24h', offsetMs: 24 * 60 * 60 * 1000 },
  { window: '7d', offsetMs: 7 * 24 * 60 * 60 * 1000 }
];

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round(value, places = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function reviewsFor(publishedAt) {
  const base = publishedAt ? new Date(publishedAt).getTime() : null;
  return REVIEW_WINDOWS.map(({ window, offsetMs }) => ({
    window,
    dueAt: base && Number.isFinite(base) ? new Date(base + offsetMs).toISOString() : null,
    status: 'pending',
    completedAt: null,
    metrics: null
  }));
}

function createOutcomeRecord(input = {}) {
  const {
    videoId = null,
    shortVideoId = null,
    topicValidation = null,
    packaging = null,
    publishPackage = null,
    qcReport = null,
    publishedAt = null,
    now = null
  } = input;
  const lockedTitle = publishPackage?.long?.title ||
    packaging?.selected?.title || null;
  return {
    recordVersion: LEARNING_RECORD_VERSION,
    videoId,
    shortVideoId,
    topicId: topicValidation?.topicId || publishPackage?.topicId ||
      packaging?.topicId || null,
    pillar: topicValidation?.pillar || null,
    topicScores: topicValidation?.scores ? { ...topicValidation.scores } : null,
    topicVerdict: topicValidation?.verdict || topicValidation?.decision || null,
    packaging: {
      title: lockedTitle,
      thumbnailId: publishPackage?.long?.thumbnailId ||
        packaging?.selected?.thumbnailId || null,
      thumbnailText: publishPackage?.long?.thumbnailText || null,
      shortTitle: publishPackage?.short?.title || null
    },
    qcVerdict: qcReport?.verdict || publishPackage?.qc?.verdict || null,
    publishedAt: publishedAt ? new Date(publishedAt).toISOString() : null,
    createdAt: now ? new Date(now).toISOString() : new Date().toISOString(),
    reviews: reviewsFor(publishedAt),
    lessons: []
  };
}

/** Stamp the real publish moment and (re)compute 24h/7d due times. */
function markPublished(record, publishedAt) {
  const at = new Date(publishedAt || Date.now()).toISOString();
  const completed = new Map(
    (record.reviews || []).filter(r => r.status === 'complete').map(r => [r.window, r]));
  return {
    ...record,
    publishedAt: at,
    reviews: reviewsFor(at).map(review => completed.get(review.window) || review)
  };
}

function normalizeMetrics(metrics = {}) {
  const views = num(metrics.views);
  const impressions = num(metrics.impressions);
  const ctr = num(metrics.ctr ?? metrics.clickThroughRate) ??
    (views !== null && impressions ? (views / impressions) * 100 : null);
  const shortViews = num(metrics.shortViews);
  const shortToLong = num(metrics.shortToLongTraffic ??
    metrics.shortToLongClicks ?? metrics.shortToLongViews);
  return {
    views,
    impressions,
    ctr: round(ctr),
    avgViewDurationSec: num(metrics.avgViewDurationSec ?? metrics.averageViewDuration),
    retentionPercent: num(metrics.retentionPercent ?? metrics.averageViewPercentage),
    comments: num(metrics.comments),
    likes: num(metrics.likes),
    subscribersGained: num(metrics.subscribersGained),
    shortViews,
    shortToLongTraffic: shortToLong,
    shortToLongRatePercent: round(
      shortViews && shortToLong !== null ? (shortToLong / shortViews) * 100 : null),
    sceneRetention: Array.isArray(metrics.sceneRetention)
      ? metrics.sceneRetention.map(point => ({
        sceneId: point.sceneId || null,
        startSec: num(point.startSec),
        retentionPercent: num(point.retentionPercent ?? point.retention)
      }))
      : []
  };
}

/** Pure: returns a new record with the window's metrics recorded. */
function recordReviewMetrics(record, window, metrics, options = {}) {
  if (!REVIEW_WINDOWS.some(entry => entry.window === window)) {
    const error = new Error(`Unknown review window "${window}" (expected 24h or 7d)`);
    error.code = 'LEARNING_WINDOW_INVALID';
    throw error;
  }
  const completedAt = options.now
    ? new Date(options.now).toISOString() : new Date().toISOString();
  const reviews = (record.reviews || reviewsFor(record.publishedAt)).map(review =>
    review.window === window
      ? { ...review, status: 'complete', completedAt, metrics: normalizeMetrics(metrics) }
      : review);
  const next = { ...record, reviews };
  next.lessons = summarizeReview(next).lessons;
  return next;
}

/**
 * Fetch metrics through an injectable provider (function or
 * {getMetrics|fetchMetrics}); no live scraping in this module.
 */
async function fetchReviewMetrics(record, provider, window, options = {}) {
  const fetchFn = typeof provider === 'function'
    ? provider
    : provider?.getMetrics || provider?.fetchMetrics;
  if (!fetchFn) {
    const error = new Error('A metrics provider function is required for the learning loop');
    error.code = 'LEARNING_PROVIDER_MISSING';
    throw error;
  }
  const metrics = await fetchFn.call(provider, {
    videoId: record.videoId,
    shortVideoId: record.shortVideoId,
    topicId: record.topicId,
    window
  });
  return recordReviewMetrics(record, window, metrics || {}, options);
}

/** Pending reviews whose due time has arrived, as data. */
function dueReviews(records, now = new Date()) {
  const at = new Date(now).getTime();
  const due = [];
  for (const record of records || []) {
    for (const review of record.reviews || []) {
      if (review.status === 'pending' && review.dueAt &&
          new Date(review.dueAt).getTime() <= at) {
        due.push({ videoId: record.videoId, topicId: record.topicId, ...review });
      }
    }
  }
  return due.sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
}

function retentionDropScene(sceneRetention = []) {
  let worst = null;
  for (let i = 1; i < sceneRetention.length; i += 1) {
    const before = sceneRetention[i - 1].retentionPercent;
    const after = sceneRetention[i].retentionPercent;
    if (before === null || after === null) continue;
    const drop = round(before - after);
    if (!worst || drop > worst.dropPercent) {
      worst = { sceneId: sceneRetention[i].sceneId, dropPercent: drop };
    }
  }
  return worst && worst.dropPercent > 0 ? worst : null;
}

/**
 * Pure review summary: headline math plus structured lessons that feed
 * back into topic validation and packaging. Thresholds are deliberately
 * plain so lessons stay evidence-based, not vibes.
 */
function summarizeReview(record) {
  const byWindow = {};
  for (const review of record.reviews || []) {
    if (review.metrics) byWindow[review.window] = review.metrics;
  }
  const latest = byWindow['7d'] || byWindow['24h'] || null;
  const lessons = [];

  if (latest) {
    if (latest.ctr !== null) {
      if (latest.ctr < 3) {
        lessons.push({
          area: 'packaging',
          signal: 'weak-ctr',
          note: `CTR ${latest.ctr}% is weak for "${record.packaging?.title || 'this title'}"; ` +
            'test a clearer title/thumbnail conflict before blaming the topic.',
          evidence: { ctr: latest.ctr, impressions: latest.impressions }
        });
      } else if (latest.ctr >= 6) {
        lessons.push({
          area: 'packaging',
          signal: 'strong-ctr',
          note: `CTR ${latest.ctr}%: packaging promise is working; ` +
            'reuse this title/thumbnail pattern for similar topics.',
          evidence: { ctr: latest.ctr, impressions: latest.impressions }
        });
      }
    }
    if (latest.retentionPercent !== null && latest.retentionPercent < 30) {
      lessons.push({
        area: 'retention',
        signal: 'weak-retention',
        note: `Average retention ${latest.retentionPercent}%: hook or pacing is losing viewers; ` +
          'tighten the first 30 seconds promise delivery next time.',
        evidence: { retentionPercent: latest.retentionPercent }
      });
    }
    const drop = retentionDropScene(latest.sceneRetention);
    if (drop && drop.dropPercent >= 10) {
      lessons.push({
        area: 'retention',
        signal: 'scene-drop',
        note: `Biggest retention drop (${drop.dropPercent} pts) lands at scene ` +
          `${drop.sceneId}; review that scene's visual/label before reusing the pattern.`,
        evidence: drop
      });
    }
    if (latest.shortViews && latest.shortToLongRatePercent !== null &&
        latest.shortToLongRatePercent < 1) {
      lessons.push({
        area: 'shorts',
        signal: 'weak-short-to-long',
        note: `Only ${latest.shortToLongRatePercent}% of Short viewers reached the long video; ` +
          'check Related video is set and the Short ends on an open loop.',
        evidence: {
          shortViews: latest.shortViews,
          shortToLongTraffic: latest.shortToLongTraffic
        }
      });
    }
    if (record.topicScores?.curiosityGap >= 8 && latest.ctr !== null && latest.ctr < 3) {
      lessons.push({
        area: 'topic-validation',
        signal: 'curiosity-not-converting',
        note: 'Topic scored high on curiosity but CTR is weak: the gap is packaging, ' +
          'not topic choice; do not lower curiosity minimums on this evidence.',
        evidence: { curiosityGap: record.topicScores.curiosityGap, ctr: latest.ctr }
      });
    }
  }

  const growth = byWindow['24h']?.views !== null && byWindow['24h']?.views !== undefined &&
    byWindow['7d']?.views !== null && byWindow['7d']?.views !== undefined
    ? {
      views24h: byWindow['24h'].views,
      views7d: byWindow['7d'].views,
      viewsAfterDayOne: byWindow['7d'].views - byWindow['24h'].views,
      growthMultiple: byWindow['24h'].views
        ? round(byWindow['7d'].views / byWindow['24h'].views) : null
    }
    : null;

  return {
    videoId: record.videoId,
    topicId: record.topicId,
    windowsRecorded: Object.keys(byWindow),
    latest,
    growth,
    retentionDropScene: latest ? retentionDropScene(latest.sceneRetention) : null,
    lessons
  };
}

module.exports = {
  LEARNING_RECORD_VERSION,
  REVIEW_WINDOWS,
  createOutcomeRecord,
  markPublished,
  normalizeMetrics,
  recordReviewMetrics,
  fetchReviewMetrics,
  dueReviews,
  retentionDropScene,
  summarizeReview
};
