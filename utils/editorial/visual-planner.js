'use strict';

/**
 * Visual-beat planner (blueprint step 5).
 *
 * Guarantees a meaningful visual change at least every 7 seconds inside a
 * storyboard scene, targeting the 4-7s cadence from the Mpemba pilot.
 * Author-supplied beats are preserved verbatim; only gaps longer than the
 * maximum are filled, deterministically, so the same input always plans the
 * same output. Scenes that cannot be planned (bad timing, no visual or
 * narration to anchor a beat) are rejected with a coded error instead of
 * silently producing a static hold.
 */

const MAX_VISUAL_GAP_SECONDS = 7;
const TARGET_VISUAL_GAP_SECONDS = 5.5;

const BEAT_TYPES = [
  'camera-move',
  'label-reveal',
  'graph',
  'timeline',
  'map',
  'comparison',
  'process-change',
  'bunny-reaction',
  'callout'
];

const GRAPHIC_TEMPLATES = ['graph', 'timeline', 'map', 'comparison', 'label'];

const TEMPLATE_FOR_TYPE = {
  graph: 'graph',
  timeline: 'timeline',
  map: 'map',
  comparison: 'comparison',
  'label-reveal': 'label',
  callout: 'label'
};

// Deterministic fill cycle: alternate graphic and motion beats so a long
// scene never becomes a run of identical zooms.
const FILL_CYCLE = [
  'label-reveal',
  'camera-move',
  'bunny-reaction',
  'process-change',
  'callout',
  'camera-move'
];

const CHANGE_TEXT = {
  'camera-move': 'slow zoom/pan across the scene',
  'label-reveal': 'on-screen label reveals',
  graph: 'graph animates to the next data point',
  timeline: 'timeline advances to the next event',
  map: 'map diagram highlights the next region',
  comparison: 'comparison split updates',
  'process-change': 'process visibly changes state',
  'bunny-reaction': 'bunny host reacts',
  callout: 'callout highlights the key detail'
};

function planError(message, sceneId) {
  const error = new Error(message);
  error.code = 'VISUAL_PLAN_FAILED';
  if (sceneId) error.sceneId = sceneId;
  return error;
}

function inferBeatType(scene) {
  const text = `${scene.visual || ''} ${scene.onScreenText || ''} ${scene.narration || ''}`.toLowerCase();
  if (/\b(graph|chart|curve|axis|temperature|cooling|data|percent|%)\b/.test(text)) return 'graph';
  if (/\b(map|border|country|countries|island|continent|region|ocean|river)\b/.test(text)) return 'map';
  if (/\b(timeline|century|decade|history|ancient|\d{4})\b/.test(text)) return 'timeline';
  if (/\b(vs\.?|versus|comparison|compare|hot.*cold|cold.*hot|before.*after)\b/.test(text)) return 'comparison';
  return null;
}

function defaultGraphicData(type, scene) {
  const label = scene.onScreenText || scene.sceneId || '';
  switch (type) {
    case 'graph':
      return {
        title: label,
        series: [
          { label: 'Hot', color: '#ff5a3c', points: [100, 72, 48, 30, 16, 6] },
          { label: 'Cold', color: '#3ca9ff', points: [35, 28, 21, 14, 7, 0] }
        ],
        xLabel: 'time',
        yLabel: 'temperature'
      };
    case 'timeline':
      return {
        title: label,
        events: [{ when: '', label: scene.visual || label }]
      };
    case 'map':
      return {
        title: label,
        regions: [{ label: label, note: scene.visual || '' }]
      };
    case 'comparison':
      return {
        title: label,
        left: { label: 'HOT', note: 'starts with more heat to lose' },
        right: { label: 'COLD', note: 'starts closer to freezing' }
      };
    default:
      return { title: label, note: scene.visual || '' };
  }
}

function makeBeat(atSec, type, scene, source) {
  const beat = {
    atSec: Math.round(atSec * 100) / 100,
    change: CHANGE_TEXT[type] || 'visual change',
    type,
    source
  };
  const template = TEMPLATE_FOR_TYPE[type];
  if (template) {
    beat.template = template;
    beat.data = defaultGraphicData(type, scene);
  }
  return beat;
}

/**
 * Plan one scene. Returns a new scene object; the input is not mutated.
 * Author beats keep their exact atSec/change and gain source:'author'
 * (plus inferred type/template when missing).
 */
function planSceneVisualBeats(scene, options = {}) {
  const maxGap = Number(options.maxGapSeconds || MAX_VISUAL_GAP_SECONDS);
  const targetGap = Math.min(Number(options.targetGapSeconds || TARGET_VISUAL_GAP_SECONDS), maxGap);
  if (!scene || typeof scene !== 'object') throw planError('scene must be an object');
  const { startSec, endSec } = scene;
  if (typeof startSec !== 'number' || typeof endSec !== 'number' || endSec <= startSec) {
    throw planError(`scene ${scene.sceneId || '?'} has invalid startSec/endSec`, scene.sceneId);
  }
  if (!String(scene.visual || '').trim() && !String(scene.narration || '').trim()) {
    throw planError(
      `scene ${scene.sceneId || '?'} has no visual or narration to anchor visual beats`,
      scene.sceneId
    );
  }

  const inferred = inferBeatType(scene);
  const authorBeats = (Array.isArray(scene.visualBeats) ? scene.visualBeats : [])
    .filter(beat => beat && typeof beat.atSec === 'number' && String(beat.change || '').trim())
    .map(beat => {
      const planned = { ...beat, source: beat.source || 'author' };
      if (!planned.type) planned.type = inferred || 'camera-move';
      if (!planned.template && TEMPLATE_FOR_TYPE[planned.type]) {
        planned.template = TEMPLATE_FOR_TYPE[planned.type];
        if (!planned.data) planned.data = defaultGraphicData(planned.type, scene);
      }
      return planned;
    })
    .sort((a, b) => a.atSec - b.atSec);

  const beats = [...authorBeats];
  const checkpoints = [startSec, ...authorBeats.map(beat => beat.atSec), endSec];
  let fillIndex = 0;

  for (let i = 1; i < checkpoints.length; i++) {
    const gapStart = checkpoints[i - 1];
    const gap = checkpoints[i] - gapStart;
    if (gap <= maxGap + 0.001) continue;
    // Split the gap into equal sub-gaps at or under the target cadence.
    const segments = Math.ceil(gap / targetGap);
    for (let s = 1; s < segments; s++) {
      const atSec = gapStart + (gap * s) / segments;
      // First filled beat in a graphic scene uses the inferred template so
      // explanation scenes get their graph/map/timeline/comparison visual.
      const type = s === 1 && inferred ? inferred : FILL_CYCLE[fillIndex % FILL_CYCLE.length];
      fillIndex++;
      beats.push(makeBeat(atSec, type, scene, 'planner'));
    }
  }

  // A scene with no author beats at all still needs an opening beat.
  if (authorBeats.length === 0 && !beats.some(beat => Math.abs(beat.atSec - startSec) < 0.001)) {
    beats.push(makeBeat(startSec, inferred || 'label-reveal', scene, 'planner'));
  }

  beats.sort((a, b) => a.atSec - b.atSec);
  return { ...scene, visualBeats: beats };
}

/** Plan every scene in a storyboard. Returns { storyboard, report }. */
function planStoryboardVisuals(storyboard, options = {}) {
  if (!storyboard || !Array.isArray(storyboard.scenes) || storyboard.scenes.length === 0) {
    throw planError('storyboard must have a non-empty scenes array');
  }
  const scenes = storyboard.scenes.map(scene => planSceneVisualBeats(scene, options));
  const report = {
    sceneCount: scenes.length,
    beatCount: scenes.reduce((total, scene) => total + scene.visualBeats.length, 0),
    plannerBeatCount: scenes.reduce(
      (total, scene) => total + scene.visualBeats.filter(beat => beat.source === 'planner').length, 0
    ),
    graphicBeatCount: scenes.reduce(
      (total, scene) => total + scene.visualBeats.filter(beat => beat.template).length, 0
    ),
    maxGapSeconds: maxVisualGap(scenes)
  };
  return { storyboard: { ...storyboard, scenes }, report };
}

function maxVisualGap(scenes) {
  let max = 0;
  for (const scene of scenes) {
    const checkpoints = [scene.startSec, ...scene.visualBeats.map(beat => beat.atSec), scene.endSec]
      .sort((a, b) => a - b);
    for (let i = 1; i < checkpoints.length; i++) {
      max = Math.max(max, checkpoints[i] - checkpoints[i - 1]);
    }
  }
  return Math.round(max * 100) / 100;
}

/**
 * Plan visuals for a whole script. Editorial scripts carry a storyboard;
 * legacy section scripts are converted to timed pseudo-scenes so they also
 * get beats instead of one static image per section. The original script
 * shape is preserved; planned beats are attached to storyboard scenes and
 * mirrored onto matching legacy sections.
 */
function planScriptVisuals(script = {}, options = {}) {
  if (script.storyboard && Array.isArray(script.storyboard.scenes) && script.storyboard.scenes.length) {
    const { storyboard, report } = planStoryboardVisuals(script.storyboard, options);
    const sections = (script.mainContent?.sections || []).map((section, index) => {
      const scene = storyboard.scenes[index];
      return scene ? { ...section, visualBeats: scene.visualBeats, sceneId: scene.sceneId } : section;
    });
    return {
      script: {
        ...script,
        storyboard,
        mainContent: { ...(script.mainContent || {}), sections }
      },
      report
    };
  }

  const sections = script.mainContent?.sections || [];
  if (!sections.length) return { script, report: { sceneCount: 0, beatCount: 0, plannerBeatCount: 0, graphicBeatCount: 0, maxGapSeconds: 0 } };

  let cursor = 0;
  const scenes = sections.map((section, index) => {
    const duration = Number(section.duration) > 0 ? Number(section.duration) : 30;
    const scene = {
      sceneId: section.sceneId || `legacy-${index + 1}`,
      startSec: cursor,
      endSec: cursor + duration,
      narration: typeof section.content === 'string'
        ? section.content
        : (Array.isArray(section.content) ? section.content.join(' ') : section.title || ''),
      visual: section.visual || section.title || '',
      onScreenText: section.title || '',
      visualBeats: section.visualBeats || []
    };
    cursor += duration;
    return scene;
  });

  const planned = scenes.map(scene => planSceneVisualBeats(scene, options));
  const plannedSections = sections.map((section, index) => ({
    ...section,
    visualBeats: planned[index].visualBeats
  }));
  return {
    script: { ...script, mainContent: { ...(script.mainContent || {}), sections: plannedSections } },
    report: {
      sceneCount: planned.length,
      beatCount: planned.reduce((total, scene) => total + scene.visualBeats.length, 0),
      plannerBeatCount: planned.reduce(
        (total, scene) => total + scene.visualBeats.filter(beat => beat.source === 'planner').length, 0
      ),
      graphicBeatCount: planned.reduce(
        (total, scene) => total + scene.visualBeats.filter(beat => beat.template).length, 0
      ),
      maxGapSeconds: maxVisualGap(planned)
    }
  };
}

module.exports = {
  MAX_VISUAL_GAP_SECONDS,
  TARGET_VISUAL_GAP_SECONDS,
  BEAT_TYPES,
  GRAPHIC_TEMPLATES,
  inferBeatType,
  planSceneVisualBeats,
  planStoryboardVisuals,
  planScriptVisuals,
  maxVisualGap
};
