'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('../fixtures/editorial/mpemba-pilot.json');
const {
  validateTopicValidation,
  validatePackaging,
  validateStoryboard,
  validateQcReport,
  assertPackagingReadyForScript,
  isValidThumbnailText,
  findBannedNarration,
  buildScenePrompt,
  withCharacterPrompts,
  BUNNY_HOST_V1
} = require('../utils/editorial');
const { ScriptWriterAgent, SCRIPT_TOKEN_BUDGETS } = require('../agents/script-writer-agent');
const { SEOOptimizerAgent } = require('../agents/seo-optimizer-agent');
const { ThumbnailDesignerAgent } = require('../agents/thumbnail-designer-agent');
const { ProductionManagementAgent } = require('../agents/production-management-agent');

const clone = value => JSON.parse(JSON.stringify(value));

test('Mpemba golden fixture validates at every editorial stage', () => {
  assert.deepEqual(validateTopicValidation(fixture.topicValidation), { valid: true, errors: [] });
  assert.deepEqual(validatePackaging(fixture.packaging), { valid: true, errors: [] });
  assert.deepEqual(validateStoryboard(fixture.storyboard), { valid: true, errors: [] });
  assert.deepEqual(validateQcReport(fixture.qcReport), { valid: true, errors: [] });
  const locked = assertPackagingReadyForScript(fixture.packaging);
  assert.equal(locked.title, 'Can Hot Water Really Freeze Faster?');
  assert.equal(locked.thumbnailText, 'HOT WINS?');
});

test('packaging gate blocks scripting without a selected title/thumbnail pair', async () => {
  const packaging = clone(fixture.packaging);
  delete packaging.selected;
  assert.equal(validatePackaging(packaging).valid, false);
  assert.throws(
    () => assertPackagingReadyForScript(packaging),
    error => error.code === 'PACKAGING_GATE_BLOCKED'
  );

  const writer = new ScriptWriterAgent({ saveScript: async () => {} }, {});
  await assert.rejects(
    writer.generateScript({
      topic: 'Hot water', contentType: 'Explainer', requirePackaging: true, packaging
    }),
    error => error.code === 'PACKAGING_GATE_BLOCKED'
  );
});

test('thumbnail text must be 2-4 words', () => {
  assert.equal(isValidThumbnailText('HOT WINS?'), true);
  assert.equal(isValidThumbnailText('HE ASKED WHY'), true);
  assert.equal(isValidThumbnailText('WOW'), false);
  assert.equal(isValidThumbnailText('THIS IS WAY TOO MANY WORDS'), false);

  const packaging = clone(fixture.packaging);
  packaging.thumbnails[0].text = 'YOU REALLY WILL NOT BELIEVE THIS';
  const result = validatePackaging(packaging);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /2-4 words/);
});

test('banned narration phrases are rejected', () => {
  assert.deepEqual(findBannedNarration('Hey everyone, welcome back to the channel!'), ['template-greeting']);
  assert.deepEqual(findBannedNarration("I've spent months researching this"), ['invented-credibility']);
  assert.deepEqual(findBannedNarration('Section 1: The setup'), ['section-announcement']);

  const storyboard = clone(fixture.storyboard);
  storyboard.scenes[0].narration = 'Hey everyone, welcome back to the channel!';
  const result = validateStoryboard(storyboard);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /banned narration/);
});

test('visual beats are required at least every 7 seconds', () => {
  const storyboard = clone(fixture.storyboard);
  storyboard.scenes[1].visualBeats = [{ atSec: 5, change: 'classroom appears' }];
  const result = validateStoryboard(storyboard);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /visual gap longer than 7 seconds/);
});

test('character bible is injected into every scene prompt', () => {
  assert.equal(BUNNY_HOST_V1.id, 'bunny-host-v1');
  const prompt = buildScenePrompt(fixture.storyboard.scenes[1]);
  assert.match(prompt, /grey bunny host/);
  assert.match(prompt, /pink inner ears/);
  assert.match(prompt, /never a real historical person/);
  assert.match(prompt, /no childish kids-cartoon style/);

  const storyboard = withCharacterPrompts(clone(fixture.storyboard));
  for (const scene of storyboard.scenes) {
    assert.match(scene.generationPrompt, /bunny-host-v1/);
    assert.match(scene.negativePrompt, /no watermark/);
  }
});

test('SEO title stuffing is opt-in and locked packaging titles are preserved', async () => {
  const seo = new SEOOptimizerAgent({}, {});
  const plain = await seo.optimizeTitle('Can hot water freeze faster?', { keywords: ['Mpemba effect'] });
  assert.equal(plain, 'Can Hot Water Freeze Faster?');
  assert.doesNotMatch(plain, new RegExp(String(new Date().getFullYear())));

  const stuffed = await seo.optimizeTitle('Can hot water freeze faster?', {
    keywords: [], allowSeoTitleStuffing: true
  });
  assert.match(stuffed, /^Ultimate /);
  assert.match(stuffed, new RegExp(String(new Date().getFullYear())));

  const locked = await seo.optimizeTitle('Something else', {
    keywords: [], packaging: fixture.packaging, allowSeoTitleStuffing: true
  });
  assert.equal(locked, 'Can Hot Water Really Freeze Faster?');
});

test('thumbnail fallback no longer emits clickbait text', () => {
  const designer = new ThumbnailDesignerAgent({}, {});
  assert.equal(designer.generateSecondaryText({ metadata: { strategy: { contentType: 'List' } } }), 'TOP PICKS');
  assert.equal(designer.generateSecondaryText({ metadata: { strategy: {} } }), 'SEE WHY');
  assert.equal(
    designer.generateSecondaryText({ packaging: { thumbnailText: 'HOT WINS?' } }),
    'HOT WINS?'
  );
});

test('TTS formatting never announces sections or template greetings', () => {
  const production = Object.create(ProductionManagementAgent.prototype);
  const text = production.formatScriptForTTS({
    hook: { text: 'Hot or cold?' },
    introduction: {
      greeting: 'Hey everyone, welcome back to the channel!',
      topicIntro: 'A schoolboy noticed something odd.',
      valueProposition: 'Here is the honest verdict.',
      credibility: "I've spent months researching this"
    },
    mainContent: { sections: [{ title: 'The race', content: ['Two glasses enter a freezer.'] }] },
    conclusion: { recap: ['Conditions matter.'], finalThought: 'Keep asking why.' },
    callToAction: { subscribe: 'Subscribe.', like: 'Like.', comment: 'Comment.', nextVideo: 'Next.' }
  });
  assert.doesNotMatch(text, /welcome back|Section 1|spent months researching/);
  assert.match(text, /Two glasses enter a freezer/);
});

test('script writer runs two passes and keeps legacy sections', async () => {
  const calls = [];
  const writer = new ScriptWriterAgent({ saveScript: async () => {} }, {});
  writer.aiTextService = {
    providerName: 'fake',
    isAvailable: () => true,
    generateText: async (prompt, options) => {
      calls.push({ prompt, options });
      if (calls.length === 1) {
        return JSON.stringify({
          title: fixture.packaging.selected.title,
          hook: fixture.packaging.openingHook.narration,
          outline: [
            { beat: 'cold-open', purpose: 'stage the race', openLoop: 'who wins?', targetSeconds: 5 },
            { beat: 'verdict', purpose: 'honest payoff', openLoop: '', targetSeconds: 33 }
          ],
          cta: 'Tell me your bet.'
        });
      }
      return JSON.stringify({
        title: fixture.packaging.selected.title,
        hook: fixture.packaging.openingHook.narration,
        storyboard: fixture.storyboard,
        cta: 'Tell me your bet.',
        claims: []
      });
    }
  };

  const script = await writer.generateScript({
    topic: 'Mpemba effect',
    contentType: 'Explainer',
    angle: 'hot versus cold',
    targetAudience: 'adults interested in science',
    keywords: ['Mpemba effect'],
    packaging: fixture.packaging,
    researchSources: []
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.maxTokens, SCRIPT_TOKEN_BUDGETS.outline);
  assert.equal(calls[1].options.maxTokens, SCRIPT_TOKEN_BUDGETS.scenes);
  assert.ok(SCRIPT_TOKEN_BUDGETS.scenes > 1800);
  assert.equal(script.title, 'Can Hot Water Really Freeze Faster?');
  assert.equal(script.storyboard.scenes.length, 5);
  assert.equal(script.mainContent.sections.length, 5);
  assert.match(script.storyboard.scenes[0].generationPrompt, /bunny-host-v1/);
  assert.equal(script.introduction.greeting, '');
  assert.equal(script.introduction.credibility, '');
});

// --- Blueprint step 5: visual-beat planner + graphic templates ---
const {
  planSceneVisualBeats,
  planStoryboardVisuals,
  planScriptVisuals,
  maxVisualGap,
  renderGraphicSlide,
  renderGraphicDocument,
  escapeHtml
} = require('../utils/editorial');
const { MediaGenerationService } = require('../utils/media-generation-service');
const { AIVideoGenerator } = require('../utils/ai-video-generator');

test('visual planner fills gaps longer than 7 seconds deterministically', () => {
  const scene = {
    sceneId: 'long-scene', startSec: 0, endSec: 30,
    narration: 'Hot water and cold water race in one freezer.',
    visual: 'Two glasses in a freezer, hot versus cold.',
    onScreenText: 'HOT vs COLD',
    visualBeats: [{ atSec: 0, change: 'freezer opens' }]
  };
  const planned = planSceneVisualBeats(scene);
  assert.ok(maxVisualGap([planned]) <= 7, `max gap ${maxVisualGap([planned])}`);
  assert.ok(planned.visualBeats.length >= 5);
  assert.ok(planned.visualBeats.some(beat => beat.source === 'planner'));
  // Deterministic: same input, same plan.
  assert.deepEqual(planSceneVisualBeats(scene).visualBeats, planned.visualBeats);
  // Input not mutated.
  assert.equal(scene.visualBeats.length, 1);
});

test('visual planner preserves author beats and rejects unplannable scenes', () => {
  const scene = {
    sceneId: 's02', startSec: 5, endSec: 14,
    narration: 'A schoolboy notices something odd.',
    visual: 'Classroom in Tanzania.',
    onScreenText: 'TANZANIA • 1963',
    visualBeats: [
      { atSec: 5, change: 'classroom appears' },
      { atSec: 9, change: 'steaming bowl enters freezer' },
      { atSec: 12, change: 'ice crystals form' }
    ]
  };
  const planned = planSceneVisualBeats(scene);
  assert.deepEqual(
    planned.visualBeats.map(beat => [beat.atSec, beat.change]),
    scene.visualBeats.map(beat => [beat.atSec, beat.change])
  );
  assert.ok(planned.visualBeats.every(beat => beat.source === 'author'));

  assert.throws(
    () => planSceneVisualBeats({ sceneId: 'bad', startSec: 10, endSec: 10, visual: 'x', narration: 'y' }),
    error => error.code === 'VISUAL_PLAN_FAILED'
  );
  assert.throws(
    () => planSceneVisualBeats({ sceneId: 'empty', startSec: 0, endSec: 20, visual: '', narration: '' }),
    error => error.code === 'VISUAL_PLAN_FAILED'
  );
});

test('Mpemba fixture carries graph, timeline and comparison graphic beats', () => {
  const { storyboard, report } = planStoryboardVisuals(clone(fixture.storyboard));
  assert.equal(validateStoryboard(storyboard).valid, true);
  assert.ok(report.maxGapSeconds <= 7);
  const templates = storyboard.scenes.flatMap(scene =>
    scene.visualBeats.filter(beat => beat.template).map(beat => beat.template));
  for (const expected of ['comparison', 'timeline', 'graph']) {
    assert.ok(templates.includes(expected), `missing ${expected} template beat`);
  }
});

test('graphic templates escape data and handle both aspect ratios', () => {
  const evil = '<script>alert(1)</script>';
  for (const template of ['graph', 'timeline', 'map', 'comparison', 'label']) {
    const html = renderGraphicSlide(template, {
      title: evil,
      note: evil,
      series: [{ label: evil, color: 'red;}</style><script>', points: [3, 2, 1] }],
      events: [{ when: '1963', label: evil }],
      regions: [{ label: evil, note: evil }],
      left: { label: evil, note: evil },
      right: { label: 'COLD', note: 'ok' }
    }, { aspectRatio: '9:16' });
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /aspect-9-16/);
    assert.match(html, new RegExp(`data-template="${template}"`));
    assert.doesNotMatch(html, /https?:\/\//);
  }
  const wide = renderGraphicDocument('comparison', {
    title: 'HOT OR COLD?',
    left: { label: 'HOT', note: 'steaming' },
    right: { label: 'COLD', note: 'frosty' }
  }, { aspectRatio: '16:9' });
  assert.match(wide, /width: 1920px/);
  assert.match(wide, /aspect-16-9/);
  const portrait = renderGraphicDocument('graph', {
    title: 'FAIR RACE', series: [{ label: 'Hot', points: [100, 50, 0] }]
  }, { aspectRatio: '9:16' });
  assert.match(portrait, /width: 1080px; height: 1920px/);
  assert.equal(escapeHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
});

test('production flow passes planned beats to prompts and media scene plan', () => {
  const script = { title: 'Can Hot Water Really Freeze Faster?', storyboard: clone(fixture.storyboard) };
  const { script: planned, report } = planScriptVisuals(script);
  assert.ok(report.beatCount >= 11);
  assert.ok(report.graphicBeatCount >= 3);

  const production = Object.create(ProductionManagementAgent.prototype);
  const prompts = production.createVisualPromptsFromScript(planned);
  assert.equal(prompts.length, 5);
  assert.match(prompts[0].prompt, /Visual beats:/); // development prompt-object shape
  assert.match(prompts[0].prompt, /freezer opens/);

  const media = new MediaGenerationService(null, {}, { logger: { info() {}, warn() {}, error() {} } });
  const plan = media.buildScenePlan(planned, [], { clipDuration: 8, maxGeneratedSeconds: 60 });
  assert.equal(plan.length, 5);
  assert.ok(plan[0].visualBeats.length >= 2);
  assert.ok(plan[0].graphicTemplates.includes('comparison'));
  assert.match(plan[3].prompt, /graph appears/);

  // Legacy sections still work and gain beats.
  const legacy = planScriptVisuals({
    title: 'Legacy',
    mainContent: { sections: [{ title: 'One long section', content: 'Words.', duration: 40 }] }
  });
  assert.ok(legacy.script.mainContent.sections[0].visualBeats.length >= 5);
  assert.ok(legacy.report.maxGapSeconds <= 7);
});

test('slideshow renderer emits one slide per beat with graphic templates', () => {
  const generator = Object.create(AIVideoGenerator.prototype);
  const script = { title: 'Can Hot Water Really Freeze Faster?', storyboard: clone(fixture.storyboard) };
  const html = generator.createSlideshowHTML(script, []);
  const slideCount = (html.match(/class="slide/g) || []).length;
  const { report } = planScriptVisuals(script);
  assert.equal(slideCount, report.beatCount + 1); // + subscribe slide
  assert.match(html, /data-template="comparison"/);
  assert.match(html, /data-template="graph"/);
  assert.match(html, /data-aspect="9:16"/);
  assert.match(html, /width: 1080px/);
  const durations = generator.slideshowSlideDurations(script);
  assert.equal(durations.length, report.beatCount);
  assert.ok(Math.abs(durations.reduce((a, b) => a + b, 0) - 38) < 0.01);
});

// --- Blueprint step 6: voice lock + caption builder ---
const {
  BUNNY_NARRATOR_V1,
  resolveVoiceProfile,
  assertStoryboardVoiceLock,
  prepareNarrationForTTS,
  buildCaptions,
  chunkNarration,
  captionStyleSpec,
  captionStyles,
  extractNarrationSegments,
  withBeatCaptions,
  CAPTION_LIMITS
} = require('../utils/editorial');

test('voice lock resolves identically for long and Short', () => {
  assert.equal(BUNNY_NARRATOR_V1.id, 'bunnytales-narrator-v1');
  const long = resolveVoiceProfile({ format: 'long', availableProviders: ['openai', 'gemini'] });
  const short = resolveVoiceProfile({ format: 'short', availableProviders: ['openai', 'gemini'] });
  assert.equal(long.provider, 'openai');
  assert.equal(long.voiceId, short.voiceId);
  assert.equal(long.model, short.model);
  assert.deepEqual(long.settings, short.settings);
  assert.equal(long.language, 'en');
  assert.equal(long.locked, true);
  // Deterministic provider order: ElevenLabs wins when configured.
  const eleven = resolveVoiceProfile({
    availableProviders: ['gemini', 'elevenlabs', 'openai'],
    configuredVoiceIds: { elevenlabs: 'configured-voice-id' }
  });
  assert.equal(eleven.provider, 'elevenlabs');
  assert.equal(eleven.voiceId, 'configured-voice-id');
});

test('voice lock blocks silent switching in editorial mode', () => {
  assert.throws(
    () => resolveVoiceProfile({ availableProviders: [] }),
    error => error.code === 'VOICE_LOCK_UNAVAILABLE' && /Refusing to switch/.test(error.message)
  );
  // ElevenLabs present but no configured voice ID: still unavailable.
  assert.throws(
    () => resolveVoiceProfile({ provider: 'elevenlabs', availableProviders: ['elevenlabs'] }),
    error => error.code === 'VOICE_LOCK_UNAVAILABLE'
  );
  assert.throws(
    () => resolveVoiceProfile({ provider: 'azure', availableProviders: ['azure'] }),
    error => error.code === 'VOICE_LOCK_VIOLATION'
  );
  // Legacy non-editorial flow keeps simulation instead of throwing.
  const legacy = resolveVoiceProfile({ availableProviders: [], editorial: false });
  assert.equal(legacy.provider, 'simulation');
  assert.equal(legacy.simulated, true);
  // Per-scene voice drift is a lock violation.
  const storyboard = clone(fixture.storyboard);
  storyboard.scenes[2].voiceProfileId = 'some-other-voice';
  assert.throws(
    () => assertStoryboardVoiceLock(storyboard),
    error => error.code === 'VOICE_LOCK_VIOLATION'
  );
  assert.equal(assertStoryboardVoiceLock(fixture.storyboard).id, 'bunnytales-narrator-v1');
});

test('TTS preparation applies pronunciation but captions stay exact', () => {
  const spoken = prepareNarrationForTTS('Mpemba and Osborne studied supercooling at 0°C, a 50% effect.');
  assert.match(spoken, /em-PEM-bah/);
  assert.match(spoken, /zero degrees Celsius/);
  assert.match(spoken, /50 percent/);
  const captions = buildCaptions(fixture.storyboard);
  assert.match(captions.srt, /Erasto Mpemba/);
  assert.doesNotMatch(captions.srt, /em-PEM-bah/);
});

test('captions reconstruct exact narration with readable cues', () => {
  const captions = buildCaptions(fixture.storyboard);
  const expected = fixture.storyboard.scenes.map(scene => scene.narration).join(' ');
  assert.equal(captions.cues.map(cue => cue.text).join(' '), expected);
  assert.equal(captions.narrationText, expected);
  assert.doesNotMatch(captions.srt, /welcome back|Section \d|HOT OR COLD\?\n/);
  const limits = CAPTION_LIMITS['9:16'];
  for (const cue of captions.cues) {
    assert.ok(cue.lines.length <= limits.maxLines, cue.text);
    for (const line of cue.lines) assert.ok(line.length <= limits.maxCharsPerLine, line);
    assert.ok(cue.durationSec >= limits.minCueSeconds - 0.001, `${cue.text} ${cue.durationSec}`);
    assert.ok(cue.durationSec <= limits.maxCueSeconds + 0.001, `${cue.text} ${cue.durationSec}`);
    assert.ok(cue.text.split(' ').length > 1, `orphan cue: ${cue.text}`);
  }
  // Labels are a separate track, not caption text.
  assert.deepEqual(
    captions.labels.map(label => label.text),
    fixture.storyboard.scenes.map(scene => scene.onScreenText)
  );
});

test('cue timing sums to scene and video duration', () => {
  const captions = buildCaptions(fixture.storyboard);
  for (const scene of fixture.storyboard.scenes) {
    const sceneCues = captions.cues.filter(cue => cue.sceneId === scene.sceneId);
    const total = sceneCues.reduce((sum, cue) => sum + cue.durationSec, 0);
    assert.ok(Math.abs(total - (scene.endSec - scene.startSec)) < 0.01, scene.sceneId);
    assert.equal(sceneCues[0].startSec, scene.startSec);
    assert.equal(sceneCues[sceneCues.length - 1].endSec, scene.endSec);
  }
  assert.equal(captions.durationSec, 38);
  assert.equal(captions.cues[0].startSec, 0);
  assert.equal(captions.cues[captions.cues.length - 1].endSec, 38);
});

test('word timings drive cue boundaries when provided', () => {
  const storyboard = clone(fixture.storyboard);
  const scene = storyboard.scenes[1];
  const words = scene.narration.split(' ');
  scene.wordTimings = words.map((word, index) => ({
    word,
    startSec: scene.startSec + (index * (scene.endSec - scene.startSec)) / words.length,
    endSec: scene.startSec + ((index + 1) * (scene.endSec - scene.startSec)) / words.length
  }));
  const captions = buildCaptions(storyboard);
  const sceneCues = captions.cues.filter(cue => cue.sceneId === 's02');
  assert.ok(sceneCues.length >= 2);
  assert.equal(sceneCues[0].startSec, scene.startSec);
  assert.equal(sceneCues[sceneCues.length - 1].endSec, scene.endSec);
  const secondCueFirstWord = sceneCues[0].text.split(' ').length;
  assert.ok(Math.abs(sceneCues[1].startSec - scene.wordTimings[secondCueFirstWord].startSec) < 0.01);
});

test('SRT, VTT and ASS exports are well formed', () => {
  const captions = buildCaptions(fixture.storyboard);
  assert.match(captions.srt, /^1\n00:00:00,000 --> 00:00:05,000\n/);
  assert.match(captions.srt, /00:00:34,364 --> 00:00:38,000/);
  assert.ok(captions.vtt.startsWith('WEBVTT\n\n1\n00:00:00.000 --> 00:00:05.000\n'));
  assert.match(captions.ass, /PlayResX: 1080/);
  assert.match(captions.ass, /PlayResY: 1920/);
  assert.match(captions.ass, /Style: Caption,Arial,64,/);
  assert.match(captions.ass, /Style: Label,Arial,72,/);
  assert.match(captions.ass, /Dialogue: 0,0:00:00\.000,0:00:05\.000,Caption/);
});

test('caption chunking honours limits and avoids orphans', () => {
  const long = 'Evaporation, container position, dissolved gases and supercooling can all ' +
    'change which glass appears to freeze first in a home freezer race.';
  const chunks = chunkNarration(long, CAPTION_LIMITS['9:16']);
  assert.equal(chunks.join(' '), long);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 64, chunk);
    assert.ok(chunk.split(' ').length > 1, chunk);
  }
});

test('caption style spec differs by aspect and clears Short UI', () => {
  const portrait = captionStyleSpec('9:16');
  const landscape = captionStyleSpec('16:9');
  assert.equal(portrait.caption.fontSize, 64);
  assert.equal(portrait.label.fontSize, 72);
  assert.ok(portrait.caption.marginBottom >= 300, 'captions clear Shorts bottom UI');
  assert.equal(landscape.width, 1920);
  assert.ok(landscape.caption.marginBottom < portrait.caption.marginBottom);
  assert.match(captionStyles('9:16'), /bottom: 320px/);
  assert.match(captionStyles('16:9'), /bottom: 64px/);
});

test('production and renderer carry builder captions and locked voice', async () => {
  const script = { title: 'Can Hot Water Really Freeze Faster?', storyboard: clone(fixture.storyboard) };
  const production = Object.create(ProductionManagementAgent.prototype);
  // TTS text and captions share one narration source.
  assert.equal(
    production.formatScriptForTTS(script).trim().replace(/\n\n/g, ' '),
    fixture.storyboard.scenes.map(scene => scene.narration).join(' ')
  );
  assert.equal(extractNarrationSegments(script).length, 5);

  const generator = Object.create(AIVideoGenerator.prototype);
  generator.logger = { info() {}, warn() {}, error() {} };
  generator.editorialNarration = true;
  generator.voiceProfileId = 'bunnytales-narrator-v1';
  generator.elevenLabsApiKey = null;
  generator.elevenLabsVoiceId = null;
  generator.openai = null;
  generator.gemini = null;
  await assert.rejects(
    generator.generateTTSAudio('Hot or cold?', '/tmp/unused.mp3', { format: 'short' }),
    error => error.code === 'VOICE_LOCK_UNAVAILABLE'
  );
  assert.equal(generator.lastNarrationResult.voiceProfileId, 'bunnytales-narrator-v1');
  assert.equal(generator.lastNarrationResult.errorCode, 'VOICE_LOCK_UNAVAILABLE');

  // Slideshow shows builder captions per beat, labels separate.
  const html = generator.createSlideshowHTML(script, []);
  assert.match(html, /class="burned-caption"/);
  assert.match(html, /Hot water or cold/);
  assert.match(html, /class="scene-label">WHY\?</);
  assert.match(html, /bottom: 320px/);
  const planned = planScriptVisuals(script).script;
  const withCaptions = withBeatCaptions(planned.storyboard, buildCaptions(planned));
  for (const scene of withCaptions.scenes) {
    for (const beat of scene.visualBeats) {
      assert.ok(beat.caption?.text, `${scene.sceneId} beat ${beat.atSec}`);
      assert.equal(beat.label, scene.onScreenText);
    }
  }
});

// --- Blueprint step 7: audio mixer + loudness ---
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AUDIO_MIX_PROFILE,
  resolveMixSettings,
  parseLoudnormMeasurement,
  buildLoudnormFilter,
  buildMixFiltergraph,
  assessLoudness,
  mixAudio
} = require('../utils/editorial/audio-mixer');
const { runFFmpeg, checkFFmpeg } = require('../utils/ffmpeg');

const LOUDNORM_STDERR = [
  '[Parsed_loudnorm_0 @ 0x123] ',
  JSON.stringify({
    input_i: '-23.40', input_tp: '-9.20', input_lra: '6.10',
    input_thresh: '-34.10', output_i: '-16.02', output_tp: '-1.50',
    output_lra: '5.80', output_thresh: '-26.70',
    normalization_type: 'linear', target_offset: '0.02'
  }, null, 2)
].join('\n');

test('mix filtergraph ducks beds under narration with fades and loudnorm', () => {
  const graph = buildMixFiltergraph({ hasMusic: true, hasSceneSound: true, durationSec: 38 });
  assert.match(graph.filtergraph, /asplit=3\[narr\]\[sc-music\]\[sc-scene\]/);
  assert.match(graph.filtergraph, /volume=0\.1,afade=t=in:st=0:d=0\.8,afade=t=out:st=36\.5:d=1\.5/);
  assert.match(graph.filtergraph, /volume=0\.12/);
  assert.equal((graph.filtergraph.match(/sidechaincompress=threshold=0\.02:ratio=8:attack=20:release=300/g) || []).length, 2);
  assert.match(graph.filtergraph, /amix=inputs=3:duration=first:dropout_transition=0:normalize=0/);
  assert.match(graph.filtergraph, /loudnorm=I=-16:TP=-1\.5:LRA=11,aresample=48000\[aout\]$/);
  assert.deepEqual(graph.beds, ['music', 'scene']);
  assert.equal(graph.ducking.musicVolume, 0.1);
  assert.equal(graph.ducking.sceneVolume, 0.12);
  // Narration-only mix still normalises, with no ducking invented.
  const solo = buildMixFiltergraph({ durationSec: 10 });
  assert.doesNotMatch(solo.filtergraph, /sidechaincompress/);
  assert.match(solo.filtergraph, /loudnorm=I=-16:TP=-1\.5/);
  assert.equal(solo.ducking, null);
  // Beds cannot be turned up over the narration.
  assert.throws(() => resolveMixSettings({ musicVolume: 0.9 }),
    error => error.code === 'AUDIO_MIX_INVALID');
  assert.equal(AUDIO_MIX_PROFILE.targetLufs, -16);
  assert.equal(AUDIO_MIX_PROFILE.truePeakDb, -1.5);
});

test('loudnorm measurement parsing and second-pass values', () => {
  const measurement = parseLoudnormMeasurement(LOUDNORM_STDERR);
  assert.equal(measurement.inputI, -23.4);
  assert.equal(measurement.inputTp, -9.2);
  assert.equal(measurement.targetOffset, 0.02);
  // Silent input (-inf) is unmeasured, not a pass.
  assert.equal(parseLoudnormMeasurement('{"input_i":"-inf","input_tp":"-inf","input_lra":"0","input_thresh":"-inf","target_offset":"inf"}'), null);
  assert.equal(parseLoudnormMeasurement('no json here'), null);
  const settings = resolveMixSettings();
  const secondPass = buildLoudnormFilter(settings, measurement);
  assert.match(secondPass, /measured_I=-23\.4:measured_TP=-9\.2:measured_LRA=6\.1:measured_thresh=-34\.1:offset=0\.02:linear=true/);
  // Hot peaks force dynamic (non-linear) normalisation.
  const hot = { ...measurement, inputI: -20, inputTp: -0.5 };
  assert.match(buildLoudnormFilter(settings, hot), /linear=false/);
  assert.match(buildLoudnormFilter(settings, null, true), /print_format=json$/);
  assert.equal(assessLoudness({ inputI: -16.4, inputTp: -1.6, inputLra: 5 }, settings).pass, true);
  assert.equal(assessLoudness({ inputI: -12, inputTp: -1.6, inputLra: 5 }, settings).reason,
    'integrated-out-of-tolerance');
  assert.equal(assessLoudness({ inputI: -16, inputTp: -0.2, inputLra: 5 }, settings).reason,
    'true-peak-too-high');
  assert.equal(assessLoudness(null, settings).pass, false);
});

test('mixAudio runs two passes and reports measured loudness', async () => {
  const calls = [];
  const runner = async args => {
    calls.push(args);
    if (args.includes('null') && calls.length === 1) return { stdout: '', stderr: LOUDNORM_STDERR };
    if (args.includes('null')) {
      return { stdout: '', stderr: LOUDNORM_STDERR.replace('-23.40', '-16.10').replace('-9.20', '-1.70') };
    }
    return { stdout: '', stderr: '' };
  };
  const result = await mixAudio({
    narrationPath: '/tmp/narr.mp3', musicPath: '/tmp/music.mp3',
    outputPath: '/tmp/mixed.mp3', durationSec: 38, editorial: true,
    ffmpegAvailable: true, runner
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.measured.integratedLufs, -16.1);
  assert.equal(result.measured.truePeakDb, -1.7);
  assert.equal(result.ducking.ratio, 8);
  assert.equal(calls.length, 3); // measure, render, verify
  assert.ok(calls[0].join(' ').includes('print_format=json'));
  assert.ok(calls[1].join(' ').includes('measured_I=-23.4'));
  assert.ok(calls[1].includes('-stream_loop')); // music loops to cover gaps
});

test('unmeasured or out-of-tolerance audio is reported, never silently shipped', async () => {
  const silentRunner = async () => ({ stdout: '', stderr: '{"input_i":"-inf","input_tp":"-inf","input_lra":"0","input_thresh":"-inf","target_offset":"inf"}' });
  await assert.rejects(
    mixAudio({ narrationPath: 'n.mp3', outputPath: 'o.mp3', editorial: true, ffmpegAvailable: true, runner: silentRunner }),
    error => error.code === 'AUDIO_MIX_UNMEASURED'
  );
  const legacy = await mixAudio({
    narrationPath: 'n.mp3', outputPath: 'o.mp3', editorial: false,
    ffmpegAvailable: true, runner: silentRunner
  });
  assert.equal(legacy.status, 'unmeasured');
  assert.equal(legacy.path, null);
  assert.match(legacy.error, /no usable values/);
  await assert.rejects(
    mixAudio({ narrationPath: 'n.mp3', outputPath: 'o.mp3', editorial: true, ffmpegAvailable: false }),
    error => error.code === 'AUDIO_MIX_UNMEASURED'
  );
  // Rendered but still too quiet: editorial blocks with evidence attached.
  let call = 0;
  const quietRunner = async args => {
    call += 1;
    if (!args.includes('null')) return { stdout: '', stderr: '' };
    return { stdout: '', stderr: call === 1 ? LOUDNORM_STDERR : LOUDNORM_STDERR.replace('-23.40', '-21.00') };
  };
  await assert.rejects(
    mixAudio({ narrationPath: 'n.mp3', outputPath: 'o.mp3', editorial: true, ffmpegAvailable: true, runner: quietRunner }),
    error => error.code === 'LOUDNESS_NOT_ACHIEVED' && error.evidence.measured.integratedLufs === -21
  );
});

test('production wiring carries mix evidence and blocks failed editorial mixes', async () => {
  const production = Object.create(ProductionManagementAgent.prototype);
  production.logger = { info() {}, warn() {}, error() {} };
  production.audioMixer = async options => ({
    status: 'ready', path: options.outputPath, profileId: 'bunnytales-mix-v1',
    settings: options.settings, ducking: { ratio: 8, musicVolume: 0.1 },
    beds: ['music'], targetLufs: -16, targetTruePeakDb: -1.5,
    measured: { integratedLufs: -16.2, truePeakDb: -1.8 },
    loudness: { pass: true }, linear: true, error: null
  });
  const data = {
    id: 'prod_test', estimatedDuration: 38,
    script: { storyboard: clone(fixture.storyboard) },
    audioMix: { musicPath: '/tmp/music.mp3' },
    assets: { audio: { path: '/tmp/narr.mp3', simulated: false } }
  };
  await production.mixProductionAudio(data);
  assert.match(data.assets.audio.path, /prod_test_mixed\.mp3$/);
  assert.equal(data.assets.audio.narrationPath, '/tmp/narr.mp3');
  assert.equal(data.assets.audio.mix.measuredLufs, -16.2);
  assert.equal(data.assets.audio.mix.measuredTruePeakDb, -1.8);
  assert.equal(data.assets.audio.mix.ducking.musicVolume, 0.1);

  // Editorial loudness failure marks the asset and blocks assembly.
  production.audioMixer = async () => {
    const error = new Error('too quiet');
    error.code = 'LOUDNESS_NOT_ACHIEVED';
    error.evidence = { measured: { integratedLufs: -21, truePeakDb: -3 }, loudness: { pass: false } };
    throw error;
  };
  const failed = {
    id: 'prod_fail', estimatedDuration: 38,
    script: { storyboard: clone(fixture.storyboard) },
    assets: { audio: { path: '/tmp/narr.mp3', simulated: false } }
  };
  await production.mixProductionAudio(failed);
  assert.equal(failed.assets.audio.mix.status, 'failed');
  assert.equal(failed.assets.audio.mix.measuredLufs, -21);
  assert.equal(failed.assets.audio.status, 'loudness-unverified');
  production.aiVideoGenerator = { isUsableAudioFile: async () => true };
  production.simulateVideoAssembly = async (_data, reason) => reason;
  assert.equal(await production.assembleVideo(failed), 'Audio loudness not verified');
});

test('ffmpeg tone smoke: mixed output measures near -16 LUFS', async t => {
  if (!(await checkFFmpeg())) { t.skip('ffmpeg unavailable'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunnytales-mix-'));
  const narration = path.join(dir, 'narr.wav');
  const music = path.join(dir, 'music.wav');
  const output = path.join(dir, 'mixed.mp3');
  await runFFmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-af', 'volume=0.5,tremolo=f=2:d=0.8', narration]);
  await runFFmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=4',
    '-af', 'volume=0.8', music]);
  const result = await mixAudio({
    narrationPath: narration, musicPath: music, outputPath: output,
    durationSec: 4, editorial: true
  });
  assert.equal(result.status, 'ready');
  assert.ok(Math.abs(result.measured.integratedLufs - (-16)) <= 1, JSON.stringify(result.measured));
  assert.ok(result.measured.truePeakDb <= -1.45, JSON.stringify(result.measured));
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- Blueprint step 8: QC gate + contact sheet + scene-repair routing ---
const {
  evaluateQc,
  buildRepairPlan,
  assertQcPublishable,
  extractContactSheetFrames,
  buildContactSheet,
  renderContactSheetHtml
} = require('../utils/editorial');
const { PublishingSchedulingAgent } = require('../agents/publishing-scheduling-agent');

function passingQcInput() {
  const storyboard = clone(fixture.storyboard);
  return {
    storyboard,
    packaging: clone(fixture.packaging),
    assets: {
      finalVideo: { path: 'draft.mp4', duration: 38, resolution: '1080x1920', fps: 30 },
      audio: {
        path: 'narration.mp3', voiceProfileId: 'bunnytales-narrator-v1',
        mix: { measuredLufs: -16.1, measuredTruePeakDb: -1.8 }
      },
      captions: buildCaptions({ storyboard })
    },
    evidence: { title: fixture.packaging.selected.title }
  };
}

test('QC gate passes the Mpemba fixture with a schema-valid report', () => {
  const report = evaluateQc(passingQcInput());
  assert.equal(report.verdict, 'ready-for-ibrahim');
  assert.equal(report.publishable, true);
  assert.equal(report.gates.g5Publish, 'awaiting-ibrahim-approval');
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.repairPlan, []);
  assert.deepEqual(validateQcReport(report), { valid: true, errors: [] });
  assert.equal(report.checks.loudnessLufs, -16.1);
  assert.equal(assertQcPublishable(report), true);
  assert.equal(assertQcPublishable(null), true); // legacy: no QC report
});

test('seeded QC failures route to the owning stage and named scenes', () => {
  const cases = [
    ['packagingLock', 'packaging', input => { input.evidence.title = 'SEO Stuffed Title 2026'; }],
    ['thumbnailText', 'packaging', input => { input.evidence.thumbnailText = 'YOU WONT BELIEVE THIS AT ALL'; }],
    ['sceneOrder', 'visuals', input => { input.evidence.renderedSceneIds = ['s01', 's02', 's04', 's05']; }],
    ['duration', 'visuals', input => { input.assets.finalVideo.duration = 55; }],
    ['aspectResolution', 'visuals', input => { input.assets.finalVideo.resolution = '1920x1080'; }],
    ['visualBeats', 'visuals', input => {
      input.storyboard.scenes[1].visualBeats = [{ atSec: 5, change: 'classroom appears' }];
    }],
    ['bannedNarration', 'script', input => {
      input.storyboard.scenes[0].narration = 'Hey everyone, welcome back to the channel!';
      input.assets.captions = buildCaptions({ storyboard: input.storyboard });
    }],
    ['claimsHonest', 'script', input => { input.storyboard.scenes[1].sourceIds = []; }],
    ['captions', 'captions', input => {
      input.assets.captions.cues = input.assets.captions.cues.filter(cue => cue.sceneId !== 's03');
    }],
    ['labels', 'script', input => { input.storyboard.scenes[2].onScreenText = ''; }],
    ['voiceConsistency', 'voice', input => { input.assets.audio.voiceProfileId = 'random-voice'; }],
    ['audioPresent', 'audio', input => { input.assets.audio.simulated = true; }],
    ['loudness', 'audio', input => { input.assets.audio.mix.measuredLufs = -23; }],
    ['loudness', 'audio', input => { input.assets.audio.mix = {}; }],
    ['chapters', 'packaging', input => {
      input.evidence.chapters = [{ startSec: 0 }, { startSec: 99 }];
    }]
  ];
  for (const [checkId, stage, mutate] of cases) {
    const input = passingQcInput();
    mutate(input);
    const report = evaluateQc(input);
    assert.equal(report.verdict, 'repair-required', checkId);
    assert.equal(report.publishable, false, checkId);
    assert.equal(report.gates.g5Publish, 'blocked', checkId);
    assert.equal(report.gates.g4ReviewDraft, 'flagged-not-publishable', checkId);
    const failure = report.failures.find(f => f.checkId === checkId);
    assert.ok(failure, `${checkId} failure recorded`);
    assert.equal(failure.severity, 'blocker', checkId);
    assert.equal(failure.repairStage, stage, checkId);
    const job = report.repairPlan.find(j => j.stage === stage);
    assert.ok(job && job.checkIds.includes(checkId), `${checkId} in repair plan`);
    assert.deepEqual(validateQcReport(report), { valid: true, errors: [] }, checkId);
    assert.throws(() => assertQcPublishable(report),
      error => error.code === 'QC_BLOCKED' && error.status === 409, checkId);
  }
  // Scene-scoped failures name only the broken scene, not the whole video.
  const input = passingQcInput();
  input.assets.captions.cues = input.assets.captions.cues.filter(cue => cue.sceneId !== 's03');
  const report = evaluateQc(input);
  assert.deepEqual(report.repairPlan, [{
    stage: 'captions', sceneIds: ['s03'], checkIds: ['captions'],
    actions: [report.failures[0].fix], scope: 'named-scenes-only'
  }]);
  assert.deepEqual(buildRepairPlan([]), []);
});

test('contact sheet carries every scene, escaped, with QC status', async () => {
  const input = passingQcInput();
  input.storyboard.scenes[0].narration = 'Hot <script>alert(1)</script> or cold?';
  input.assets.captions = buildCaptions({ storyboard: input.storyboard });
  const report = evaluateQc(input);
  const frames = await extractContactSheetFrames({
    videoPath: '/tmp/does-not-exist.mp4', storyboard: input.storyboard, outputDir: '/tmp/qc'
  });
  assert.equal(frames.length, 5);
  assert.ok(frames.every(frame => frame.placeholder));

  // Injectable runner extracts midpoint frames when a draft exists.
  const calls = [];
  const extracted = await extractContactSheetFrames({
    videoPath: 'draft.mp4', storyboard: input.storyboard, outputDir: '/tmp/qc-frames',
    exists: () => true,
    runner: async args => { calls.push(args); return { stdout: '', stderr: '' }; }
  });
  assert.equal(calls.length, 5);
  assert.ok(calls[0].includes('2.5')); // s01 midpoint
  assert.ok(extracted.every(frame => !frame.placeholder && frame.framePath.endsWith('.jpg')));

  const sheet = buildContactSheet({
    storyboard: input.storyboard, packaging: input.packaging,
    qcReport: report, captions: input.assets.captions, frames: extracted
  });
  assert.equal(sheet.title, 'Can Hot Water Really Freeze Faster?');
  assert.equal(sheet.thumbnailText, 'HOT WINS?');
  assert.equal(sheet.scenes.length, 5);
  assert.ok(sheet.scenes.every(scene => scene.qcStatus === 'pass'));
  assert.ok(sheet.scenes[1].visualBeatTypes.includes('timeline'));
  const html = renderContactSheetHtml(sheet);
  assert.match(html, /HOT WINS\?/);
  assert.match(html, /TANZANIA • 1963/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /https?:\/\//); // no external assets
  assert.match(html, /@media print/);
});

test('production QC wiring writes contact sheet; legacy flow unaffected', async () => {
  const production = Object.create(ProductionManagementAgent.prototype);
  production.logger = { info() {}, warn() {}, error() {} };
  production.qcFrameRunner = null;
  const input = passingQcInput();
  const data = {
    id: 'prod_qc_test',
    script: { title: fixture.packaging.selected.title, storyboard: input.storyboard },
    packaging: input.packaging,
    seo: { title: fixture.packaging.selected.title },
    assets: { ...input.assets, thumbnail: {} }
  };
  const report = await production.runQcGate(data);
  assert.equal(report.verdict, 'ready-for-ibrahim');
  assert.equal(data.assets.qcReport, report);
  assert.deepEqual(data.assets.repairPlan, []);
  assert.match(data.assets.contactSheet.path, /prod_qc_test_contact-sheet\.html$/);
  assert.match(data.assets.contactSheet.html, /HOT WINS\?/);
  assert.equal(data.assets.finalVideo.publishable, true);
  fs.rmSync(path.dirname(data.assets.contactSheet.path), { recursive: true, force: true });

  // Legacy (no storyboard) productions skip QC entirely.
  const legacy = { id: 'prod_legacy', script: { title: 'Old flow' }, assets: {} };
  assert.equal(await production.runQcGate(legacy), null);
  assert.equal(legacy.assets.qcReport, undefined);
});

test('publish gate blocks QC-failed editorial drafts, legacy unaffected', async () => {
  const publisher = Object.create(PublishingSchedulingAgent.prototype);
  publisher.logger = { info() {}, warn() {}, error() {}, success() {} };
  publisher.publishQueue = [];
  publisher.db = {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunnytales-qc-'));
  const audioPath = path.join(dir, 'narration.mp3');
  fs.writeFileSync(audioPath, 'audio');
  const failed = passingQcInput();
  failed.assets.audio.mix.measuredLufs = -23;
  const report = evaluateQc(failed);
  const productionData = {
    id: 'prod_blocked',
    script: { title: 'Can Hot Water Really Freeze Faster?' },
    scheduledPublishTime: new Date(Date.now() + 3600000).toISOString(),
    assets: {
      finalVideo: { path: path.join(dir, 'draft.mp4') },
      audio: { path: audioPath },
      qcReport: report
    }
  };
  assert.equal(await publisher.scheduleContent(productionData), null);
  assert.equal(publisher.publishQueue.length, 0);

  // Even if scheduled earlier, publishContent refuses at G5.
  publisher.publishQueue = [{
    id: 'sched1', productionId: 'prod_blocked', status: 'scheduled',
    publishTime: new Date(Date.now() + 3600000).toISOString(),
    metadata: { audio: { path: audioPath }, qcReport: report, seo: {} }
  }];
  await assert.rejects(publisher.publishContent('prod_blocked'),
    error => error.code === 'QC_BLOCKED');
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- Blueprint step 9: topic-validation outlier scoring + gate G1 ---

const {
  scoreTopic,
  rankTopics,
  outlierRatio,
  titleSimilarity,
  detectSaturation,
  assertTopicReadyForPackaging
} = require('../utils/editorial/topic-validation');
const { ContentStrategyAgent } = require('../agents/content-strategy-agent');

const TOPIC_NOW = '2026-12-20T00:00:00Z';
const evidenceVideo = (title, views, channelMedianViews, publishedAt) => ({
  title,
  url: 'https://example.com/video',
  views,
  channelSubs: channelMedianViews * 5,
  channelMedianViews,
  publishedAt,
  note: 'fixture evidence'
});
const sourcedCandidate = extra => ({
  sources: [{ citation: 'Fixture source', doiOrUrl: 'https://example.com/source', supports: [] }],
  claimsGuardrails: ['Do not overclaim.'],
  viewerPromise: 'A surprising question with an honest verdict.',
  honestVerdict: 'Established from sources.',
  ...extra
});

test('outlier ratio uses channel median before subscribers; raw views alone prove nothing', () => {
  assert.equal(outlierRatio({ views: 1000000, channelMedianViews: 50000, channelSubs: 100000 }), 20);
  assert.equal(outlierRatio({ views: 1000000, channelSubs: 100000 }), 10);
  assert.equal(outlierRatio({ views: 1000000 }), null);
  assert.equal(outlierRatio({ views: 0, channelSubs: 100000 }), null);

  // A huge raw view count on a huge channel is not an outlier.
  const bigChannel = scoreTopic(sourcedCandidate({
    topicId: 'big-channel', pillar: 'science',
    workingQuestion: 'Why does hot water freeze faster than cold water?'
  }), [evidenceVideo('Hot Water Freezes Faster?', 5000000, 5000000, '2026-11-01')], { now: TOPIC_NOW });
  assert.ok(bigChannel.scores.outlierEvidence < 3);
  assert.equal(bigChannel.scoreBreakdown.bestOutlierRatio, 1);
});

test('saturation detects recent near-identical titles and lowers headroom', () => {
  assert.ok(titleSimilarity(
    'Why Does Metal Feel Colder Than Wood?',
    'Why Metal Feels Colder Than Wood Explained'
  ) >= 0.45);
  assert.ok(titleSimilarity('Why Does Metal Feel Colder Than Wood?', 'How Ocean Cables Work') < 0.45);

  const crowded = detectSaturation([
    evidenceVideo('Why Does Metal Feel Colder Than Wood?', 2000000, 100000, '2026-11-01'),
    evidenceVideo('Why Metal Feels Colder Than Wood Explained', 1500000, 80000, '2026-10-01'),
    evidenceVideo('Metal vs Wood: Why Metal Feels Colder', 900000, 50000, '2026-09-01')
  ], 'Why does metal feel colder than wood?', new Date(TOPIC_NOW));
  assert.equal(crowded.recentSimilarCount, 3);
  assert.ok(crowded.headroom <= 5);

  const open = detectSaturation([
    evidenceVideo('The Ancient Computer Found in a Shipwreck', 4000000, 300000, '2026-05-01')
  ], 'How did scientists decode a 2000-year-old machine with missing parts?', new Date(TOPIC_NOW));
  assert.equal(open.recentSimilarCount, 0);
  assert.ok(open.headroom > crowded.headroom);
});

test('Mpemba fixture topic validates with its recorded evidence and passes G1', async () => {
  const validation = scoreTopic(fixture.topicValidation, undefined, { now: TOPIC_NOW });
  assert.equal(validation.verdict, 'proceed');
  assert.equal(validation.decision, 'approve');
  assert.equal(validation.scores.total, 55);
  assert.deepEqual(validateTopicValidation(validation), { valid: true, errors: [] });
  assert.equal(assertTopicReadyForPackaging(validation).topicId, 'mpemba-hot-water');
  // The recorded fixture record itself also passes G1.
  assert.equal(assertTopicReadyForPackaging(fixture.topicValidation).verdict, 'proceed');

  const strategy = new ContentStrategyAgent({}, {}, { now: TOPIC_NOW });
  const viaAgent = await strategy.validateTopic(fixture.topicValidation);
  assert.equal(viaAgent.verdict, 'proceed');
});

test('crowded one-fact topic is short-only; inaccurate title is reframed', () => {
  const metal = scoreTopic(sourcedCandidate({
    topicId: 'metal-wood', pillar: 'science', oneFact: true,
    workingQuestion: 'Why does metal feel colder than wood?'
  }), [
    evidenceVideo('Why Does Metal Feel Colder Than Wood?', 2000000, 100000, '2026-11-01'),
    evidenceVideo('Why Metal Feels Colder Than Wood Explained', 1500000, 80000, '2026-10-01'),
    evidenceVideo('Metal vs Wood: Why Metal Feels Colder', 900000, 50000, '2026-09-01'),
    evidenceVideo('Why Does Metal Feel So Cold?', 700000, 40000, '2026-08-01')
  ], { now: TOPIC_NOW });
  assert.equal(metal.verdict, 'short-only');
  assert.match(metal.risks.join(' '), /one-fact/);
  assert.throws(() => assertTopicReadyForPackaging(metal),
    error => error.code === 'TOPIC_GATE_BLOCKED');

  const island = scoreTopic(sourcedCandidate({
    topicId: 'pheasant-island', pillar: 'geography',
    workingQuestion: 'The island that changes countries every six months',
    titleAccuracy: 'inaccurate',
    correctedAngle: 'The island owned by two countries at the same time'
  }), [
    evidenceVideo('The Island That Changes Countries Every Six Months', 3000000, 200000, '2026-06-01'),
    evidenceVideo('Pheasant Island: France and Spain Share an Island', 800000, 100000, '2025-06-01')
  ], { now: TOPIC_NOW });
  assert.equal(island.verdict, 'reframe');
  assert.equal(island.recommendedAngle, 'The island owned by two countries at the same time');
  assert.equal(assertTopicReadyForPackaging(island).angle, island.recommendedAngle);
});

test('keyword-only and unvalidated topics are rejected and blocked at G1', async () => {
  const keywordOnly = scoreTopic({ topic: 'trending ai hacks' }, [], { now: TOPIC_NOW });
  assert.equal(keywordOnly.verdict, 'reject');
  assert.equal(keywordOnly.decision, 'reject');
  assert.deepEqual(validateTopicValidation(keywordOnly), { valid: true, errors: [] });
  assert.throws(() => assertTopicReadyForPackaging(keywordOnly),
    error => error.code === 'TOPIC_GATE_BLOCKED');
  assert.throws(() => assertTopicReadyForPackaging(null),
    error => error.code === 'TOPIC_GATE_BLOCKED');
  assert.throws(() => assertTopicReadyForPackaging({ topicId: 'x' }),
    error => error.code === 'TOPIC_GATE_BLOCKED');

  // Editorial script runs enforce G1; legacy runs without topic
  // validation are unaffected by the gate.
  const writer = new ScriptWriterAgent({ saveScript: async () => {} }, {});
  await assert.rejects(
    writer.generateScript({
      topic: 'Trending ai hacks', contentType: 'Explainer',
      requireTopicValidation: true, topicValidation: keywordOnly
    }),
    error => error.code === 'TOPIC_GATE_BLOCKED'
  );
});

test('content-strategy ranks topics with saturation penalty via injectable provider', async () => {
  const antikythera = sourcedCandidate({
    topicId: 'antikythera', pillar: 'history',
    workingQuestion: 'How did scientists decode a 2000-year-old machine with missing parts?',
    angle: 'Decoding missing gears with X-ray scans'
  });
  const cart = sourcedCandidate({
    topicId: 'shopping-cart', pillar: 'product-history',
    workingQuestion: 'Why did nobody want the shopping cart?'
  });
  const evidenceById = {
    antikythera: [
      evidenceVideo('The Ancient Computer Found in a Shipwreck', 4000000, 300000, '2026-05-01'),
      evidenceVideo('Antikythera Mechanism Explained', 1200000, 200000, '2025-09-01')
    ],
    'shopping-cart': [
      evidenceVideo('Why Nobody Wanted the Shopping Cart', 2000000, 100000, '2026-11-01'),
      evidenceVideo('Why Nobody Wanted Shopping Carts', 1800000, 90000, '2026-10-01'),
      evidenceVideo('Nobody Wanted the Shopping Cart at First', 1500000, 80000, '2026-09-01'),
      evidenceVideo('The Shopping Cart Nobody Wanted', 1200000, 70000, '2026-08-01')
    ]
  };
  const provider = async candidate => evidenceById[candidate.topicId] || [];
  const strategy = new ContentStrategyAgent({}, {}, { now: TOPIC_NOW, evidenceProvider: provider });
  const ranked = await strategy.rankTopics([cart, { topic: 'viral hacks' }, antikythera]);
  assert.deepEqual(ranked.map(item => item.topicId), ['antikythera', 'shopping-cart', 'viral-hacks']);
  assert.equal(ranked[0].verdict, 'proceed');
  assert.equal(ranked[1].verdict, 'reframe');
  assert.ok(ranked[1].scores.saturation < ranked[0].scores.saturation);
  assert.equal(ranked[2].verdict, 'reject');
  for (const item of ranked) {
    assert.deepEqual(validateTopicValidation(item), { valid: true, errors: [] });
  }

  // Pure ranking helper agrees and is deterministic.
  const again = rankTopics([antikythera, cart],
    candidate => evidenceById[candidate.topicId], { now: TOPIC_NOW });
  assert.deepEqual(again.map(item => item.topicId), ['antikythera', 'shopping-cart']);
  assert.deepEqual(
    scoreTopic(antikythera, evidenceById.antikythera, { now: TOPIC_NOW }),
    scoreTopic(antikythera, evidenceById.antikythera, { now: TOPIC_NOW })
  );
});

// --- Blueprint step 10: publish package + learning loop ---

const {
  buildPublishPackage,
  buildChapters,
  validateChapters,
  assertPublishApproved,
  createOutcomeRecord,
  recordReviewMetrics,
  fetchReviewMetrics,
  dueReviews,
  summarizeReview,
  RELATED_VIDEO_PLACEHOLDER
} = require('../utils/editorial');

function longStoryboard() {
  const storyboard = clone(fixture.storyboard);
  storyboard.format = 'long';
  storyboard.aspectRatio = '16:9';
  storyboard.targetSeconds = 336;
  const spans = [[0, 60], [60, 140], [140, 220], [220, 290], [290, 336]];
  storyboard.scenes.forEach((scene, index) => {
    scene.startSec = spans[index][0];
    scene.endSec = spans[index][1];
    scene.visualBeats = [{ atSec: spans[index][0], change: 'scene opens' }];
  });
  return storyboard;
}

function publishPackageInput(extra = {}) {
  const qcReport = clone(fixture.qcReport);
  qcReport.durationSec = 336;
  return {
    packaging: clone(fixture.packaging),
    storyboard: longStoryboard(),
    shortStoryboard: clone(fixture.storyboard),
    qcReport,
    shortQcReport: clone(fixture.qcReport),
    topicValidation: clone(fixture.topicValidation),
    seo: { title: 'SEO REWRITE ATTEMPT 2026!!!', tags: ['mpemba effect'] },
    shortThumbnailPath: 'hot-wins-short-thumbnail.jpg',
    now: '2026-12-20T00:00:00Z',
    ...extra
  };
}

test('publish package carries locked title, real chapters, sources and captions', () => {
  const pkg = buildPublishPackage(publishPackageInput());
  // Locked title preserved; SEO title ignored, SEO tags kept.
  assert.equal(pkg.long.title, 'Can Hot Water Really Freeze Faster?');
  assert.equal(pkg.long.titleLocked, true);
  assert.ok(!pkg.long.description.includes('SEO REWRITE'));
  assert.ok(pkg.tags.includes('mpemba effect'));
  assert.ok(pkg.tags.length <= 15);
  assert.ok(pkg.tags.every(tag => tag.length <= 30));
  // Chapters from scene timings, first 00:00, all inside the 336s runtime.
  assert.equal(pkg.long.chapters[0].timestamp, '00:00');
  assert.deepEqual(pkg.long.chapters.map(c => c.startSec), [0, 60, 140, 220, 290]);
  assert.ok(pkg.long.chapters.every(c => c.startSec < 336));
  assert.match(pkg.long.description, /00:00 Hot Or Cold\?/);
  assert.match(pkg.long.description, /04:50 It Depends On The Race/);
  // Sources actually cited by scenes, with DOIs; no placeholder links.
  assert.deepEqual(pkg.sources.map(s => s.id),
    ['mpemba-osborne-1969', 'burridge-linden-2016']);
  assert.match(pkg.long.description, /10\.1088\/0031-9120\/4\/3\/312/);
  assert.ok(!pkg.long.description.includes('{{'));
  // Thumbnails, captions, disclosure, pinned comment, checklist.
  assert.equal(pkg.long.thumbnailPath, 'hot-wins-thumbnail.jpg');
  assert.equal(pkg.long.thumbnailText, 'HOT WINS?');
  assert.match(pkg.long.captions.srt, /Hot water/);
  assert.match(pkg.long.captions.vtt, /^WEBVTT/);
  assert.equal(pkg.settings.containsSyntheticMedia, true);
  assert.equal(pkg.settings.aiDisclosure.required, true);
  assert.equal(pkg.settings.madeForKids, false);
  assert.match(pkg.pinnedComment, /freeze faster/);
  assert.ok(pkg.uploadChecklist.some(item => item.includes('Related video')));
  assert.equal(pkg.approval.ibrahimApproved, false);
});

test('Short package has its own title and no long chapters in its description', () => {
  const pkg = buildPublishPackage(publishPackageInput());
  assert.equal(pkg.short.title, 'Hot Water vs Cold Water: Who Freezes First?');
  assert.ok(pkg.short.title.length <= 100);
  assert.match(pkg.short.description, /#Shorts/);
  assert.ok(pkg.short.description.includes(RELATED_VIDEO_PLACEHOLDER));
  assert.equal(pkg.short.relatedVideoIsPlaceholder, true);
  assert.ok(!/\d{1,2}:\d{2}\s/.test(pkg.short.description));
  assert.ok(!pkg.short.description.includes('Chapters'));
  assert.equal(pkg.short.thumbnailPath, 'hot-wins-short-thumbnail.jpg');
  assert.match(pkg.short.captions.srt, /Hot water or cold/);

  const withUrl = buildPublishPackage(publishPackageInput({
    relatedLongVideoUrl: 'https://www.youtube.com/watch?v=abc123'
  }));
  assert.ok(withUrl.short.description.includes('watch?v=abc123'));
  assert.equal(withUrl.short.relatedVideoIsPlaceholder, false);
});

test('chapters beyond runtime are impossible (the 7:20-on-2:47 bug)', () => {
  // Scene timings from a longer cut against a 167s (2:47) runtime.
  assert.throws(
    () => buildChapters(longStoryboard(), 167),
    error => error.code === 'PUBLISH_PACKAGE_BLOCKED' && /beyond|only/.test(error.message)
  );
  assert.throws(
    () => validateChapters(
      [{ startSec: 0, title: 'Start' }, { startSec: 440, title: 'Too late' }], 167),
    error => error.code === 'PUBLISH_PACKAGE_BLOCKED'
  );
  assert.throws(
    () => validateChapters([{ startSec: 12, title: 'Late start' }], 300),
    /first chapter must start at 00:00/
  );
  const input = publishPackageInput({ durationSec: 167 });
  assert.throws(() => buildPublishPackage(input),
    error => error.code === 'PUBLISH_PACKAGE_BLOCKED');
});

test('publish package refuses QC-failed, QC-missing and unlocked packaging', () => {
  const failed = publishPackageInput();
  failed.qcReport.verdict = 'repair-required';
  failed.qcReport.publishable = false;
  failed.qcReport.failures = [{ sceneId: 's01', severity: 'blocker', checkId: 'loudness', fix: 'remix' }];
  assert.throws(() => buildPublishPackage(failed),
    error => error.code === 'PUBLISH_PACKAGE_BLOCKED' && /QC verdict/.test(error.message));

  const missing = publishPackageInput({ qcReport: null });
  assert.throws(() => buildPublishPackage(missing),
    error => error.code === 'PUBLISH_PACKAGE_BLOCKED' && /no QC report/.test(error.message));

  const unlocked = publishPackageInput();
  delete unlocked.packaging.selected;
  assert.throws(() => buildPublishPackage(unlocked),
    error => error.code === 'PUBLISH_PACKAGE_BLOCKED' && /not locked/.test(error.message));
});

test('G5 approval flag is enforced; legacy entries are unaffected', async () => {
  const pkg = buildPublishPackage(publishPackageInput());
  assert.throws(() => assertPublishApproved(pkg),
    error => error.code === 'APPROVAL_REQUIRED');
  assert.equal(assertPublishApproved(pkg, { ibrahimApproved: true }), true);
  assert.equal(assertPublishApproved(null), true);
  const approved = buildPublishPackage(publishPackageInput({
    approval: { ibrahimApproved: true, approvedAt: '2026-12-20T01:00:00Z' }
  }));
  assert.equal(assertPublishApproved(approved), true);

  // Scheduling attaches package + learning record with the locked title.
  const publisher = Object.create(PublishingSchedulingAgent.prototype);
  publisher.logger = { info() {}, warn() {}, error() {}, success() {} };
  publisher.publishQueue = [];
  publisher.db = { saveScheduleEntry: async entry => entry };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunnytales-pkg-'));
  const audioPath = path.join(dir, 'narration.mp3');
  fs.writeFileSync(audioPath, 'audio');
  const input = publishPackageInput();
  const entry = await publisher.scheduleContent({
    id: 'prod_pkg',
    script: {
      title: 'SEO REWRITE ATTEMPT',
      storyboard: input.storyboard,
      packaging: input.packaging,
      topicValidation: input.topicValidation
    },
    scheduledPublishTime: new Date(Date.now() + 3600000).toISOString(),
    assets: {
      finalVideo: { path: path.join(dir, 'draft.mp4'), durationSec: 336 },
      audio: { path: audioPath },
      qcReport: input.qcReport
    }
  });
  assert.equal(entry.title, 'Can Hot Water Really Freeze Faster?');
  assert.equal(entry.metadata.publishPackage.long.title, entry.title);
  assert.equal(entry.metadata.seo.title, entry.title);
  assert.equal(entry.metadata.learningRecord.packaging.title, entry.title);
  assert.equal(entry.metadata.learningRecord.reviews.length, 2);

  // Publishing without approval is refused before any upload attempt.
  await assert.rejects(publisher.publishContent('prod_pkg'),
    error => error.code === 'APPROVAL_REQUIRED');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('learning record captures scores/packaging/QC and 24h/7d due times as data', () => {
  const pkg = buildPublishPackage(publishPackageInput());
  const record = createOutcomeRecord({
    videoId: 'vid1',
    topicValidation: fixture.topicValidation,
    packaging: fixture.packaging,
    publishPackage: pkg,
    qcReport: fixture.qcReport,
    publishedAt: '2026-12-20T12:00:00Z'
  });
  assert.equal(record.topicScores.total, 55);
  assert.equal(record.packaging.thumbnailText, 'HOT WINS?');
  assert.equal(record.qcVerdict, 'ready-for-ibrahim');
  assert.deepEqual(record.reviews.map(r => [r.window, r.dueAt]), [
    ['24h', '2026-12-21T12:00:00.000Z'],
    ['7d', '2026-12-27T12:00:00.000Z']
  ]);
  assert.deepEqual(dueReviews([record], '2026-12-21T11:00:00Z'), []);
  assert.deepEqual(
    dueReviews([record], '2026-12-22T00:00:00Z').map(r => r.window), ['24h']);
});

test('review summary math and lessons from recorded metrics', async () => {
  const pkg = buildPublishPackage(publishPackageInput());
  let record = createOutcomeRecord({
    videoId: 'vid1',
    topicValidation: fixture.topicValidation,
    publishPackage: pkg,
    qcReport: fixture.qcReport,
    publishedAt: '2026-12-20T12:00:00Z'
  });
  record = recordReviewMetrics(record, '24h', {
    views: 200, impressions: 10000, comments: 4,
    retentionPercent: 42, avgViewDurationSec: 140,
    shortViews: 5000, shortToLongTraffic: 20
  }, { now: '2026-12-21T12:00:00Z' });
  // CTR derived from views/impressions; short-to-long rate derived too.
  assert.equal(record.reviews[0].metrics.ctr, 2);
  assert.equal(record.reviews[0].metrics.shortToLongRatePercent, 0.4);

  const provider = async ({ window }) => (window === '7d' ? {
    views: 1000, impressions: 40000, ctr: 2.5, comments: 30,
    retentionPercent: 25, avgViewDurationSec: 84,
    shortViews: 20000, shortToLongTraffic: 100,
    sceneRetention: [
      { sceneId: 's01', retentionPercent: 90 },
      { sceneId: 's02', retentionPercent: 80 },
      { sceneId: 's03', retentionPercent: 55 },
      { sceneId: 's04', retentionPercent: 50 }
    ]
  } : {});
  record = await fetchReviewMetrics(record, provider, '7d',
    { now: '2026-12-27T12:00:00Z' });

  const summary = summarizeReview(record);
  assert.deepEqual(summary.windowsRecorded, ['24h', '7d']);
  assert.equal(summary.growth.viewsAfterDayOne, 800);
  assert.equal(summary.growth.growthMultiple, 5);
  assert.deepEqual(summary.retentionDropScene, { sceneId: 's03', dropPercent: 25 });
  const signals = summary.lessons.map(lesson => lesson.signal);
  assert.ok(signals.includes('weak-ctr'));
  assert.ok(signals.includes('weak-retention'));
  assert.ok(signals.includes('scene-drop'));
  assert.ok(signals.includes('weak-short-to-long'));
  assert.ok(signals.includes('curiosity-not-converting'));
  assert.deepEqual(record.lessons, summary.lessons);
  assert.deepEqual(dueReviews([record], '2027-01-01T00:00:00Z'), []);
});

test('preferredTitle survives job validation, script, SEO and thumbnail lock', async () => {
  const { YouTubeAutomationAgent } = require('../index');
  const agent = Object.create(YouTubeAutomationAgent.prototype);
  const lockedTitle = 'How Scientists Decoded a 2,000-Year-Old Machine';
  const validation = agent.validateGenerateRequestBody({
    topic: 'Antikythera mechanism',
    style: 'explainer',
    length: 'medium',
    strategyContext: {
      preferredTitle: lockedTitle,
      thumbnailText: 'MISSING PARTS',
      packaging: clone(fixture.packaging),
      researchSources: [{ title: 'Source', url: 'https://example.com' }],
      researchBrief: 'Evidence brief'
    }
  });
  assert.equal(validation.valid, true);
  assert.equal(validation.value.strategyContext.preferredTitle, lockedTitle);
  assert.equal(validation.value.strategyContext.thumbnailText, 'MISSING PARTS');
  assert.equal(validation.value.strategyContext.packaging.selected.title, fixture.packaging.selected.title);
  assert.equal(validation.value.strategyContext.researchSources.length, 1);

  const strategy = {
    topic: 'Antikythera mechanism',
    contentType: 'Explainer',
    targetAudience: 'adults',
    keywords: ['Antikythera'],
    angle: 'decoding the mechanism',
    preferredTitle: lockedTitle,
    thumbnailText: 'MISSING PARTS'
  };
  const writer = new ScriptWriterAgent({
    getChannelProfile: async () => ({}),
    listLearningRecommendations: async () => [],
    listPerformanceSnapshots: async () => [],
    listRetentionSnapshots: async () => [],
    saveScript: async () => {}
  }, {});
  const script = await writer.generateScript(clone(strategy));
  assert.equal(script.title, lockedTitle);

  const seo = new SEOOptimizerAgent({ saveSEOData: async () => {} }, {});
  const seoData = await seo.optimize(
    { title: 'What Secret Lies Inside the 2,000-Year-Old Greek Computer?', hook: { text: 'hook' }, mainContent: { sections: [] } },
    clone(strategy)
  );
  assert.equal(seoData.title, lockedTitle);
  assert.ok(seoData.description);
  assert.ok(Array.isArray(seoData.tags));

  const designer = new ThumbnailDesignerAgent({}, {});
  assert.equal(
    designer.generateSecondaryText({ metadata: { strategy: clone(strategy) } }, true),
    'MISSING PARTS'
  );
});

test('legacy SEO titling still works without a preferred title', async () => {
  const seo = new SEOOptimizerAgent({ saveSEOData: async () => {} }, {});
  const seoData = await seo.optimize(
    { title: 'can hot water freeze faster?', hook: { text: 'hook' }, mainContent: { sections: [] } },
    { topic: 'Mpemba effect', contentType: 'Explainer', keywords: ['Mpemba'], targetAudience: 'adults', angle: 'hot versus cold' }
  );
  assert.equal(seoData.title, 'Can Hot Water Freeze Faster?');
});
