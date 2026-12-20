'use strict';

/**
 * Caption builder (blueprint step 6).
 *
 * Captions are the exact narration, phrase-chunked into readable cues
 * (max 2 lines), timed proportionally inside each scene — or from word
 * timings when the TTS provider supplies them. Short bold on-screen
 * labels (storyboard onScreenText) are a separate track with their own
 * style; they never merge into caption text. Exports SRT, VTT and ASS
 * (burned-in style) from the same cues so every surface matches.
 */

const { escapeHtml } = require('./graphic-templates');

const CAPTION_LIMITS = Object.freeze({
  '9:16': Object.freeze({ maxCharsPerLine: 32, maxLines: 2, minCueSeconds: 1.0, maxCueSeconds: 6.5 }),
  '16:9': Object.freeze({ maxCharsPerLine: 42, maxLines: 2, minCueSeconds: 1.0, maxCueSeconds: 6.5 })
});

function captionError(message) {
  const error = new Error(message);
  error.code = 'CAPTION_BUILD_FAILED';
  return error;
}

const normalizeText = text => String(text || '').replace(/\s+/g, ' ').trim();
const round3 = value => Math.round(value * 1000) / 1000;

/** Burned-in caption + label style spec per aspect ratio (pilot §7). */
function captionStyleSpec(aspectRatio = '16:9') {
  if (aspectRatio === '9:16') {
    return Object.freeze({
      aspectRatio,
      width: 1080,
      height: 1920,
      caption: Object.freeze({
        fontFamily: 'Arial, Helvetica, sans-serif',
        fontSize: 64,
        bold: true,
        color: '#ffffff',
        outlineColor: '#000000',
        outlineWidth: 6,
        shadow: '0 3px 6px rgba(0,0,0,0.85)',
        background: 'rgba(0,0,0,0.55)',
        alignment: 'bottom-center',
        marginLeft: 70,
        marginRight: 70,
        // Clears the Shorts title/channel row and action rail at the
        // bottom of the frame; captions sit above that UI zone.
        marginBottom: 320,
        maxLines: 2
      }),
      label: Object.freeze({
        fontFamily: 'Arial, Helvetica, sans-serif',
        fontSize: 72,
        bold: true,
        color: '#ffffff',
        outlineColor: '#000000',
        outlineWidth: 7,
        shadow: '0 3px 6px rgba(0,0,0,0.85)',
        alignment: 'top-center',
        marginLeft: 60,
        marginRight: 60,
        marginTop: 90
      })
    });
  }
  return Object.freeze({
    aspectRatio: '16:9',
    width: 1920,
    height: 1080,
    caption: Object.freeze({
      fontFamily: 'Arial, Helvetica, sans-serif',
      fontSize: 54,
      bold: true,
      color: '#ffffff',
      outlineColor: '#000000',
      outlineWidth: 5,
      shadow: '0 3px 6px rgba(0,0,0,0.85)',
      background: 'rgba(0,0,0,0.55)',
      alignment: 'bottom-center',
      marginLeft: 96,
      marginRight: 96,
      marginBottom: 64,
      maxLines: 2
    }),
    label: Object.freeze({
      fontFamily: 'Arial, Helvetica, sans-serif',
      fontSize: 64,
      bold: true,
      color: '#ffffff',
      outlineColor: '#000000',
      outlineWidth: 6,
      shadow: '0 3px 6px rgba(0,0,0,0.85)',
      alignment: 'top-center',
      marginLeft: 80,
      marginRight: 80,
      marginTop: 48
    })
  });
}

/** CSS for the slideshow renderer, generated from the style spec. */
function captionStyles(aspectRatio = '16:9') {
  const spec = captionStyleSpec(aspectRatio);
  const c = spec.caption;
  const l = spec.label;
  return `
    .burned-caption { position: absolute; z-index: 5; left: ${c.marginLeft}px;
      right: ${c.marginRight}px; bottom: ${c.marginBottom}px; text-align: center;
      font-family: ${c.fontFamily}; font-size: ${c.fontSize}px; font-weight: 700;
      line-height: 1.18; color: ${c.color};
      text-shadow: ${c.shadow}, 0 0 ${c.outlineWidth}px ${c.outlineColor}; }
    .burned-caption span { background: ${c.background}; padding: 6px 18px;
      border-radius: 14px; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
    .scene-label { position: absolute; z-index: 5; left: ${l.marginLeft}px;
      right: ${l.marginRight}px; top: ${l.marginTop}px; text-align: center;
      font-family: ${l.fontFamily}; font-size: ${l.fontSize}px; font-weight: 800;
      letter-spacing: 1px; color: ${l.color};
      text-shadow: ${l.shadow}, 0 0 ${l.outlineWidth}px ${l.outlineColor}; }
  `;
}

function captionHtml(cue) {
  if (!cue || !cue.text) return '';
  const lines = (cue.lines && cue.lines.length ? cue.lines : [cue.text])
    .map(line => escapeHtml(line)).join('<br>');
  return `<div class="burned-caption" data-caption-index="${cue.index}" ` +
    `data-caption-start="${cue.startSec}" data-caption-end="${cue.endSec}"><span>${lines}</span></div>`;
}

function labelHtml(label) {
  if (!label) return '';
  return `<div class="scene-label">${escapeHtml(label)}</div>`;
}

/**
 * Split narration into caption chunks: greedy by character budget,
 * preferring breaks after punctuation, never leaving a one-word orphan
 * cue at the end when it can be rebalanced.
 */
function chunkNarration(text, limits) {
  const words = normalizeText(text).split(' ').filter(Boolean);
  if (!words.length) return [];
  const maxChars = limits.maxCharsPerLine * limits.maxLines;
  const totalLength = words.join(' ').length;
  if (totalLength <= maxChars) return [words.join(' ')];

  // Balanced partition into the minimum cue count: dynamic programming
  // over word boundaries, preferring even cue lengths and phrase breaks,
  // penalising one-word orphan cues and chunks that cannot wrap into
  // maxLines lines within the per-line limit.
  const wrapPossible = chunkWords => {
    if (chunkWords.join(' ').length <= limits.maxCharsPerLine) return true;
    for (let split = 1; split < chunkWords.length; split++) {
      if (chunkWords.slice(0, split).join(' ').length <= limits.maxCharsPerLine &&
          chunkWords.slice(split).join(' ').length <= limits.maxCharsPerLine) return true;
    }
    return false;
  };
  const cueCount = Math.ceil(totalLength / maxChars);
  const target = totalLength / cueCount;
  const INF = Number.POSITIVE_INFINITY;
  // dp[c][i] = best cost covering first i words with c cues
  const dp = Array.from({ length: cueCount + 1 }, () => new Array(words.length + 1).fill(INF));
  const parent = Array.from({ length: cueCount + 1 }, () => new Array(words.length + 1).fill(-1));
  dp[0][0] = 0;
  for (let c = 1; c <= cueCount; c++) {
    for (let i = c; i <= words.length; i++) {
      for (let j = c - 1; j < i; j++) {
        if (dp[c - 1][j] === INF) continue;
        const chunkWords = words.slice(j, i);
        const chunkText = chunkWords.join(' ');
        if (chunkText.length > maxChars && chunkWords.length > 1) continue;
        let cost = dp[c - 1][j] + (chunkText.length - target) ** 2;
        if (/[.!?;:,]$/.test(chunkWords[chunkWords.length - 1])) cost -= 40;
        if (chunkWords.length === 1 && words.length > 1) cost += 5000;
        if (!wrapPossible(chunkWords)) cost += 2000;
        if (cost < dp[c][i]) { dp[c][i] = cost; parent[c][i] = j; }
      }
    }
  }
  if (parent[cueCount][words.length] < 0) {
    // Fallback greedy (only reachable with pathological long words).
    const chunks = [];
    let current = [];
    for (const word of words) {
      if (current.length && `${current.join(' ')} ${word}`.length > maxChars) {
        chunks.push(current.join(' '));
        current = [word];
      } else current.push(word);
    }
    if (current.length) chunks.push(current.join(' '));
    return chunks;
  }
  const chunks = [];
  let i = words.length;
  for (let c = cueCount; c >= 1; c--) {
    const j = parent[c][i];
    chunks.unshift(words.slice(j, i).join(' '));
    i = j;
  }
  return chunks;
}

/** Wrap one cue into at most maxLines balanced lines. */
function wrapCaptionLines(text, limits) {
  const words = normalizeText(text).split(' ').filter(Boolean);
  if (!words.length) return [];
  if (words.join(' ').length <= limits.maxCharsPerLine) return [words.join(' ')];
  let best = null;
  for (let split = 1; split < words.length; split++) {
    const first = words.slice(0, split).join(' ');
    const second = words.slice(split).join(' ');
    if (first.length > limits.maxCharsPerLine || second.length > limits.maxCharsPerLine) continue;
    const score = Math.abs(first.length - second.length);
    if (!best || score < best.score) best = { score, lines: [first, second] };
  }
  if (best) return best.lines;
  // A single very long word cannot wrap; keep it whole on its own line.
  return [words.join(' ')];
}

/**
 * Allocate scene duration across chunks proportionally to text length,
 * honouring min/max cue durations when the scene length allows it.
 * Durations always sum to the scene duration.
 */
function allocateCueDurations(chunks, duration, limits) {
  const weights = chunks.map(chunk => Math.max(1, chunk.length));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  let durations = weights.map(weight => (duration * weight) / totalWeight);

  if (chunks.length * limits.minCueSeconds <= duration) {
    durations = durations.map(value => Math.max(limits.minCueSeconds, value));
    let excess = durations.reduce((sum, value) => sum + value, 0) - duration;
    // Take the excess back from the longest cues, never below the minimum.
    while (excess > 0.0005) {
      const index = durations.indexOf(Math.max(...durations));
      const reducible = durations[index] - limits.minCueSeconds;
      if (reducible <= 0) break;
      const cut = Math.min(reducible, excess);
      durations[index] -= cut;
      excess -= cut;
    }
  }
  if (chunks.length * limits.maxCueSeconds >= duration) {
    let guard = 0;
    while (durations.some(value => value > limits.maxCueSeconds + 0.0005) && guard++ < 50) {
      let freed = 0;
      durations = durations.map(value => {
        if (value > limits.maxCueSeconds) {
          freed += value - limits.maxCueSeconds;
          return limits.maxCueSeconds;
        }
        return value;
      });
      const open = durations
        .map((value, index) => ({ value, index }))
        .filter(entry => entry.value < limits.maxCueSeconds - 0.0005);
      if (!open.length || freed <= 0) break;
      const openWeight = open.reduce((sum, entry) => sum + weights[entry.index], 0);
      for (const entry of open) {
        durations[entry.index] += (freed * weights[entry.index]) / openWeight;
      }
    }
  }
  // Exact-sum fix on the final cue (rounding only).
  const drift = duration - durations.reduce((sum, value) => sum + value, 0);
  durations[durations.length - 1] += drift;
  return durations;
}

/** Split/merge chunks so cue count can honour min/max durations. */
function fitChunkCountToDuration(chunks, duration, limits) {
  const fitted = [...chunks];
  const maxChunks = Math.max(1, Math.floor(duration / limits.minCueSeconds));
  while (fitted.length > maxChunks) {
    // Merge the shortest adjacent pair.
    let bestIndex = 0;
    let bestLength = Infinity;
    for (let i = 0; i < fitted.length - 1; i++) {
      const length = fitted[i].length + fitted[i + 1].length;
      if (length < bestLength) { bestLength = length; bestIndex = i; }
    }
    fitted.splice(bestIndex, 2, `${fitted[bestIndex]} ${fitted[bestIndex + 1]}`);
  }
  const minChunks = Math.ceil(duration / limits.maxCueSeconds);
  while (fitted.length < minChunks) {
    const index = fitted.indexOf(fitted.reduce((a, b) => (b.length > a.length ? b : a)));
    const words = fitted[index].split(' ');
    if (words.length < 2) break;
    const half = Math.ceil(words.length / 2);
    fitted.splice(index, 1, words.slice(0, half).join(' '), words.slice(half).join(' '));
  }
  return fitted;
}

function sceneCues(scene, limits, wordTimings) {
  const narration = normalizeText(scene.narration);
  if (!narration) return [];
  const startSec = Number(scene.startSec);
  const endSec = Number(scene.endSec);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    throw captionError(`scene ${scene.sceneId || '?'} has invalid startSec/endSec for captions`);
  }
  const duration = endSec - startSec;
  let chunks = chunkNarration(narration, limits);
  chunks = fitChunkCountToDuration(chunks, duration, limits);

  const timings = wordTimings || scene.wordTimings;
  const words = narration.split(' ');
  let boundaries = null;
  if (Array.isArray(timings) && timings.length === words.length) {
    // Word-timed: cue starts at its first word, ends where the next cue
    // starts (pauses stay covered), final cue ends with the scene.
    boundaries = [];
    let wordIndex = 0;
    for (const chunk of chunks) {
      const first = timings[wordIndex];
      boundaries.push(Number(first.startSec ?? first.start ?? startSec));
      wordIndex += chunk.split(' ').length;
    }
    boundaries[0] = startSec;
    boundaries.push(endSec);
    for (let i = 1; i < boundaries.length; i++) {
      if (!(boundaries[i] > boundaries[i - 1])) boundaries = null;
      if (!boundaries) break;
    }
  }
  if (!boundaries) {
    const durations = allocateCueDurations(chunks, duration, limits);
    boundaries = [startSec];
    for (const cueDuration of durations) boundaries.push(boundaries[boundaries.length - 1] + cueDuration);
    boundaries[boundaries.length - 1] = endSec;
  }

  return chunks.map((chunk, index) => ({
    sceneId: scene.sceneId || null,
    startSec: round3(boundaries[index]),
    endSec: round3(boundaries[index + 1]),
    durationSec: round3(boundaries[index + 1] - boundaries[index]),
    text: chunk,
    lines: wrapCaptionLines(chunk, limits),
    label: scene.onScreenText || null
  }));
}

function formatTimestamp(seconds, separator) {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:` +
    `${String(secs).padStart(2, '0')}${separator}${String(ms).padStart(3, '0')}`;
}

function formatSRT(cues) {
  return cues.map(cue =>
    `${cue.index}\n${formatTimestamp(cue.startSec, ',')} --> ${formatTimestamp(cue.endSec, ',')}\n${cue.lines.join('\n')}\n`
  ).join('\n');
}

function formatVTT(cues) {
  const body = cues.map(cue =>
    `${cue.index}\n${formatTimestamp(cue.startSec, '.')} --> ${formatTimestamp(cue.endSec, '.')}\n${cue.lines.join('\n')}\n`
  ).join('\n');
  return `WEBVTT\n\n${body}`;
}

function assColor(hex) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
  if (!match) return '&H00FFFFFF';
  return `&H00${match[3]}${match[2]}${match[1]}`.toUpperCase();
}

function formatASS(cues, style) {
  const c = style.caption;
  const l = style.label;
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${style.width}`,
    `PlayResY: ${style.height}`,
    'WrapStyle: 2',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, ' +
      'BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,Arial,${c.fontSize},${assColor(c.color)},${assColor(c.outlineColor)},` +
      `&H80000000,-1,1,${c.outlineWidth},2,2,${c.marginLeft},${c.marginRight},${c.marginBottom},1`,
    `Style: Label,Arial,${l.fontSize},${assColor(l.color)},${assColor(l.outlineColor)},` +
      `&H80000000,-1,1,${l.outlineWidth},2,8,${l.marginLeft},${l.marginRight},${l.marginTop},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];
  const assTime = seconds => formatTimestamp(seconds, '.').replace(/^0/, '');
  const events = cues.map(cue =>
    `Dialogue: 0,${assTime(cue.startSec)},${assTime(cue.endSec)},Caption,,0,0,0,,` +
    cue.lines.map(line => line.replace(/[{}]/g, '')).join('\\N')
  );
  return [...header, ...events, ''].join('\n');
}

/**
 * Narration segments for any script shape, in spoken order. This is the
 * single source for both TTS text and captions, so the two can never
 * drift: storyboard scenes are the narration; legacy scripts use hook,
 * intro topic/value (never greeting/credibility), sections, conclusion
 * and CTA. Section titles are metadata, never narration.
 */
function extractNarrationSegments(script = {}) {
  if (script.storyboard?.scenes?.length) {
    return script.storyboard.scenes.map(scene => ({
      sceneId: scene.sceneId,
      startSec: scene.startSec,
      endSec: scene.endSec,
      narration: normalizeText(scene.narration),
      onScreenText: scene.onScreenText || null,
      wordTimings: scene.wordTimings || null
    }));
  }
  const segments = [];
  let cursor = 0;
  const push = (narration, duration, onScreenText = null) => {
    const text = normalizeText(narration);
    if (!text) return;
    const seconds = Number(duration) > 0 ? Number(duration) : 10;
    segments.push({
      sceneId: `segment-${segments.length + 1}`,
      startSec: cursor,
      endSec: cursor + seconds,
      narration: text,
      onScreenText,
      wordTimings: null
    });
    cursor += seconds;
  };
  if (script.hook?.text) push(script.hook.text, script.hook.durationSeconds || 5);
  if (script.introduction) {
    push(
      [script.introduction.topicIntro, script.introduction.valueProposition]
        .filter(Boolean).join(' '),
      script.introduction.durationSeconds || 15
    );
  }
  for (const section of script.mainContent?.sections || []) {
    let text = '';
    if (Array.isArray(section.content)) {
      text = section.content
        .filter(line => typeof line === 'string' && !line.startsWith('['))
        .join(' ');
    } else if (section.steps) {
      text = section.steps.map(step => `${step.title}. ${step.description} ${step.tip || ''}`).join(' ');
    } else if (section.items) {
      text = section.items.map(item => `Number ${item.number}: ${item.title}. ${item.description}`).join(' ');
    } else if (typeof section.content === 'string') {
      text = section.content;
    }
    push(text, section.duration || 60, section.onScreenText || null);
  }
  if (script.conclusion) {
    push(
      [...(script.conclusion.recap || []), script.conclusion.finalThought]
        .filter(line => typeof line === 'string').join(' '),
      script.conclusion.durationSeconds || 30
    );
  }
  if (script.callToAction) {
    push(
      [script.callToAction.subscribe, script.callToAction.like, script.callToAction.comment]
        .filter(Boolean).join(' '),
      script.callToAction.durationSeconds || 10
    );
  }
  return segments;
}

/**
 * Build captions from a storyboard, a scenes array, or a whole script.
 * Returns cues plus SRT/VTT/ASS exports, the style spec, the separate
 * label track, and the exact narration text the cues reconstruct.
 */
function buildCaptions(input, options = {}) {
  const storyboard = input?.scenes ? input : input?.storyboard;
  const aspectRatio = options.aspectRatio || storyboard?.aspectRatio || '16:9';
  const limits = { ...(CAPTION_LIMITS[aspectRatio] || CAPTION_LIMITS['16:9']), ...(options.limits || {}) };
  const segments = storyboard?.scenes
    ? extractNarrationSegments({ storyboard })
    : extractNarrationSegments(input || {});
  if (!segments.length) throw captionError('no narration found to caption');

  const wordTimingsByScene = options.wordTimingsByScene || {};
  const cues = [];
  for (const segment of segments) {
    cues.push(...sceneCues(segment, limits, wordTimingsByScene[segment.sceneId]));
  }
  cues.forEach((cue, index) => { cue.index = index + 1; });

  const style = captionStyleSpec(aspectRatio);
  const labels = segments
    .filter(segment => segment.onScreenText)
    .map(segment => ({
      sceneId: segment.sceneId,
      text: segment.onScreenText,
      startSec: segment.startSec,
      endSec: segment.endSec
    }));

  return {
    aspectRatio,
    format: storyboard?.format || options.format || null,
    limits,
    style,
    cues,
    labels,
    srt: formatSRT(cues),
    vtt: formatVTT(cues),
    ass: formatASS(cues, style),
    narrationText: segments.map(segment => segment.narration).join(' '),
    durationSec: round3(Math.max(...segments.map(segment => segment.endSec)))
  };
}

/** The caption cue covering a moment (or the nearest cue in the scene). */
function captionAtTime(cues, seconds) {
  return cues.find(cue => seconds >= cue.startSec && seconds < cue.endSec) ||
    cues[cues.length - 1] || null;
}

/**
 * Attach the active caption to each planned visual beat so the renderer
 * shows builder output per beat, with the scene label kept separate.
 */
function withBeatCaptions(storyboard, captions) {
  const built = captions?.cues ? captions : buildCaptions(storyboard);
  return {
    ...storyboard,
    scenes: storyboard.scenes.map(scene => ({
      ...scene,
      label: scene.onScreenText || null,
      visualBeats: (scene.visualBeats || []).map((beat, index, beats) => {
        const beatEnd = beats[index + 1]?.atSec ?? scene.endSec;
        const sceneCuesList = built.cues.filter(cue => cue.sceneId === scene.sceneId);
        // Caption with the greatest overlap inside this beat's window.
        let active = null;
        let bestOverlap = -1;
        for (const cue of sceneCuesList) {
          const overlap = Math.min(cue.endSec, beatEnd) - Math.max(cue.startSec, beat.atSec);
          if (overlap > bestOverlap) { bestOverlap = overlap; active = cue; }
        }
        return {
          ...beat,
          caption: active
            ? {
              index: active.index,
              text: active.text,
              lines: active.lines,
              startSec: active.startSec,
              endSec: active.endSec
            }
            : null,
          label: scene.onScreenText || null
        };
      })
    }))
  };
}

module.exports = {
  CAPTION_LIMITS,
  captionStyleSpec,
  captionStyles,
  captionHtml,
  labelHtml,
  chunkNarration,
  wrapCaptionLines,
  extractNarrationSegments,
  buildCaptions,
  formatSRT,
  formatVTT,
  formatASS,
  captionAtTime,
  withBeatCaptions
};
