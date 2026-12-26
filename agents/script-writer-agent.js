const { Logger } = require('../utils/logger');
const { AITextService } = require('../utils/ai-text-service');
const {
  assertPackagingReadyForScript,
  assertTopicReadyForPackaging,
  validateStoryboard,
  findBannedNarration,
  withCharacterPrompts
} = require('../utils/editorial');

const SCRIPT_TOKEN_BUDGETS = Object.freeze({ outline: 2500, scenes: 8000 });

class ScriptWriterAgent {
  constructor(db, credentials) {
    this.db = db;
    this.credentials = credentials;
    this.logger = new Logger('ScriptWriter');
    this.templates = this.loadTemplates();
    this.aiTextService = new AITextService(credentials?.credentials || credentials || {});
  }

  async initialize() {
    this.logger.info('Initializing Script Writer Agent...');
    return true;
  }

  loadTemplates() {
    return {
      tutorial: {
        structure: ['hook', 'introduction', 'problem', 'solution_steps', 'demonstration', 'recap', 'cta'],
        tone: 'educational',
        pacing: 'moderate'
      },
      explainer: {
        structure: ['hook', 'question', 'background', 'explanation', 'examples', 'implications', 'summary', 'cta'],
        tone: 'informative',
        pacing: 'steady'
      },
      list: {
        structure: ['hook', 'introduction', 'list_items', 'bonus_item', 'summary', 'cta'],
        tone: 'engaging',
        pacing: 'quick'
      },
      review: {
        structure: ['hook', 'introduction', 'overview', 'pros', 'cons', 'comparison', 'verdict', 'cta'],
        tone: 'analytical',
        pacing: 'detailed'
      },
      story: {
        structure: ['hook', 'setup', 'conflict', 'journey', 'climax', 'resolution', 'lesson', 'cta'],
        tone: 'narrative',
        pacing: 'dynamic'
      }
    };
  }

  async generateScript(strategy) {
    try {
      this.logger.info(`Generating script for: ${strategy.topic}`);
      
      const channelProfile = (this.db.getChannelProfile ? await this.db.getChannelProfile() : null) || {};
      const approvedLearnings = (this.db.listLearningRecommendations ? await this.db.listLearningRecommendations({ status: 'approved' }) : []) || [];
      const snapshots = (this.db.listPerformanceSnapshots ? await this.db.listPerformanceSnapshots({ reliableOnly: false, limit: 5 }) : []) || [];
      const retentionSnapshots = (this.db.listRetentionSnapshots ? await this.db.listRetentionSnapshots({ limit: 3 }) : []) || [];

      // Extract retention curve signals and historical metrics
      let hookDropOffHigh = false;
      let averageRetention = 0;
      let averageViewDuration = 0;

      if (snapshots.length > 0) {
        const retentions = snapshots.map(s => Number(s.metrics?.retention || 0)).filter(r => r > 0);
        if (retentions.length > 0) {
          averageRetention = retentions.reduce((a, b) => a + b, 0) / retentions.length;
        }
        const avds = snapshots.map(s => Number(s.metrics?.averageViewDuration || 0)).filter(d => d > 0);
        if (avds.length > 0) {
          averageViewDuration = avds.reduce((a, b) => a + b, 0) / avds.length;
        }
      }

      if (retentionSnapshots.length > 0) {
        for (const snap of retentionSnapshots) {
          const scene0 = snap.sceneMetrics?.[0];
          if (scene0 && Number(scene0.dropOffPercent || 0) > 30) {
            hookDropOffHigh = true;
            break;
          }
          if (snap.points && snap.points.length >= 2) {
            const earlyDrop = 1 - (Number(snap.points[1].audienceWatchRatio) || 1);
            if (earlyDrop > 0.3) {
              hookDropOffHigh = true;
              break;
            }
          }
        }
      }

      // Check if any approved or recent learning recommends tighter hooks or pacing
      const hookLearning = approvedLearnings.find(l =>
        l.category === 'hookLength' || l.category === 'retention' ||
        (l.proposedChange?.prefer && String(l.proposedChange.prefer).includes('hook'))
      );
      if (hookLearning || (averageRetention > 0 && averageRetention < 40)) {
        hookDropOffHigh = true;
      }

      const learningContext = {
        channelProfile,
        approvedLearnings,
        snapshots,
        retentionSnapshots,
        hookDropOffHigh,
        averageRetention,
        averageViewDuration
      };

      const template = this.templates[strategy.contentType.toLowerCase()] || this.templates.explainer;
      // Gate G1/G2: editorial runs must start from a validated topic and
      // locked packaging. Legacy runs supplying neither are unaffected.
      const lockedTopic = (strategy.topicValidation || strategy.requireTopicValidation)
        ? assertTopicReadyForPackaging(strategy.topicValidation)
        : null;
      if (lockedTopic) strategy.lockedTopic = lockedTopic;
      const lockedPackaging = (strategy.packaging || strategy.requirePackaging)
        ? assertPackagingReadyForScript(strategy.packaging)
        : null;
      const aiScript = await this.generateScriptWithAI(strategy, template, learningContext, lockedPackaging);
      if (aiScript) {
        aiScript.fullScript = this.formatFullScript(aiScript);
        await this.db.saveScript(aiScript);
        this.logger.info(`Script generated with AI provider: ${aiScript.title}`);
        return aiScript;
      }
      
      this.logger.info('Using template script generation with channel persona and learnings');
      // Generate script components
      const hook = lockedPackaging
        ? { type: 'packaging-hook', text: lockedPackaging.openingHook.narration, duration: `0:00-0:${String(lockedPackaging.openingHook.seconds).padStart(2, '0')}` }
        : await this.generateHook(strategy, channelProfile, learningContext);
      const introduction = await this.generateIntroduction(strategy, channelProfile, learningContext);
      const mainContent = await this.generateMainContent(strategy, template, learningContext);
      const conclusion = await this.generateConclusion(strategy, channelProfile, learningContext);
      const cta = await this.generateCTA(strategy, channelProfile, learningContext);

      // Assemble complete script
      const script = {
        title: lockedPackaging ? lockedPackaging.title : (strategy.preferredTitle ? String(strategy.preferredTitle).trim().slice(0, 100) : await this.generateTitle(strategy)),
        packaging: lockedPackaging,
        hook,
        introduction,
        mainContent,
        conclusion,
        callToAction: cta,
        duration: this.estimateDuration(mainContent),
        tone: template.tone,
        pacing: template.pacing,
        keywords: strategy.keywords || [],
        claims: [],
        metadata: {
          strategy: strategy,
          generatedAt: new Date().toISOString(),
          version: '1.0'
        }
      };

      // Format for readability
      script.fullScript = this.formatFullScript(script);
      
      // Save to database
      await this.db.saveScript(script);
      
      this.logger.info(`Script generated: ${script.title}`);
      return script;
    } catch (error) {
      this.logger.error('Failed to generate script:', error);
      throw error;
    }
  }

  async generateEditorialScriptWithAI(strategy, template, lockedPackaging = null) {
    if (!this.aiTextService.isAvailable()) {
      this.logger.info('Using template script generation because no AI text provider is configured');
      return null;
    }

    const context = [
      `Topic: ${strategy.topic}`,
      `Style/content type: ${strategy.contentType}`,
      `Angle: ${strategy.angle || ''}`,
      `Target audience: ${strategy.targetAudience || ''}`,
      `Desired length: ${strategy.requestedLength || process.env.DEFAULT_VIDEO_LENGTH || '8-12 minutes'}`,
      `Tone: ${template.tone}`,
      `Pacing: ${template.pacing}`,
      `Brand voice: ${strategy.brandVoice || 'clear, credible, and engaging'}`,
      `Channel goal: ${strategy.channelGoal || 'help the viewer understand and act'}`,
      `Channel constraints: ${strategy.channelConstraints || 'none beyond the factual-safety rules below'}`,
      `Preferred call to action: ${strategy.callToAction || 'invite the viewer to subscribe'}`,
      `Keywords: ${(strategy.keywords || []).join(', ')}`,
      `Research sources: ${JSON.stringify(strategy.researchSources || [])}`,
      lockedPackaging ? `Locked packaging (do not change): ${JSON.stringify(lockedPackaging)}` : 'No locked packaging supplied; keep the title specific and honest.',
      'Avoid fabricated statistics, unsupported claims, and fake urgency.',
      'Never use template greetings, invented credibility, section announcements, or fake-urgency phrases in narration.'
    ].join('\n');

    try {
      // Pass 1: retention architecture before any scene narration is written.
      const outlinePrompt = `You are planning retention for a YouTube explainer.
Return only valid JSON:
{
  "title": "locked or specific honest title under 100 characters",
  "hook": "opening hook that begins delivering the title promise",
  "outline": [
    { "beat": "cold-open|stakes|story|escalation|explanation|payoff|verdict|cta",
      "purpose": "retention purpose", "openLoop": "question left open", "targetSeconds": 30 }
  ],
  "cta": "clear call to action"
}
The first 30 seconds must begin delivering the title promise. No generic welcome.
${context}`;
      const outlineResponse = await this.aiTextService.generateText(outlinePrompt, {
        maxTokens: SCRIPT_TOKEN_BUDGETS.outline,
        temperature: 0.6
      });
      const outline = this.parseAIJsonResponse(outlineResponse);
      if (!Array.isArray(outline.outline) || outline.outline.length === 0) {
        throw new Error('AI outline response missing outline beats');
      }

      // Pass 2: scene JSON is the contract for generation, captions and QC.
      const scenePrompt = `Write the full scene-by-scene script for this outline:
${JSON.stringify(outline)}
Return only valid JSON:
{
  "title": "same title as outline",
  "hook": "opening hook narration",
  "storyboard": {
    "videoId": "stable slug", "format": "long", "aspectRatio": "16:9",
    "targetSeconds": 360, "voiceProfileId": "bunnytales-narrator-v1",
    "characterBibleId": "bunny-host-v1",
    "scenes": [{
      "sceneId": "s01", "startSec": 0, "endSec": 12,
      "narration": "exact spoken narration",
      "visual": "what the viewer sees",
      "visualBeats": [{ "atSec": 0, "change": "visual change" }],
      "onScreenText": "short label",
      "retentionBeat": "why the viewer keeps watching",
      "sourceIds": ["source-id"], "claims": ["factual claim supported by sourceIds"]
    }]
  },
  "cta": "clear call to action",
  "claims": [{ "text": "factual claim", "riskLevel": "standard|high", "sourceUrls": ["exact supplied source URL"] }]
}
Rules: one idea per scene; visual change at least every 7 seconds; every factual
claim needs a sourceId; Shorts need their own hook and payoff. Never use template
greetings, invented credibility, section announcements, or fake urgency in narration.
${context}`;
      const sceneResponse = await this.aiTextService.generateText(scenePrompt, {
        maxTokens: SCRIPT_TOKEN_BUDGETS.scenes,
        temperature: 0.7
      });
      const parsed = this.parseAIJsonResponse(sceneResponse);
      const storyboard = this.normalizeStoryboard(parsed, strategy, lockedPackaging);
      const validation = validateStoryboard(storyboard);
      if (!validation.valid) {
        throw new Error(`AI storyboard failed validation: ${validation.errors.join('; ')}`);
      }
      const sections = storyboard.scenes.map(scene => ({
        type: 'scene',
        sceneId: scene.sceneId,
        title: scene.onScreenText || scene.retentionBeat,
        content: [scene.narration],
        visuals: [scene.visual],
        visualBeats: scene.visualBeats,
        onScreenText: scene.onScreenText,
        retentionBeat: scene.retentionBeat,
        sourceIds: scene.sourceIds,
        duration: Math.max(1, Math.round(scene.endSec - scene.startSec))
      }));
      const hookText = lockedPackaging?.openingHook?.narration || parsed.hook || outline.hook;
      if (!hookText || sections.length === 0) throw new Error('AI script response missing required fields');
      const banned = findBannedNarration(hookText);
      if (banned.length) throw new Error(`AI hook contains banned narration: ${banned.join(', ')}`);

      this.logger.info(`Using two-pass AI script generation via ${this.aiTextService.providerName}`);
      return {
        title: lockedPackaging ? lockedPackaging.title : String(parsed.title || outline.title).slice(0, 100),
        hook: this.normalizeAIHook(hookText),
        introduction: { ...(await this.generateIntroduction(strategy)), greeting: '', credibility: '' },
        mainContent: { sections, totalDuration: this.calculateSectionsDuration(sections) },
        storyboard,
        outline: outline.outline,
        packaging: lockedPackaging,
        conclusion: await this.generateConclusion(strategy),
        callToAction: this.normalizeAICTA(parsed.cta || outline.cta, strategy),
        duration: this.estimateDuration({ sections }),
        tone: template.tone,
        pacing: template.pacing,
        keywords: strategy.keywords || [],
        claims: this.normalizeAIClaims(parsed.claims, strategy.researchSources || []),
        metadata: {
          strategy,
          generatedAt: new Date().toISOString(),
          version: '2.0',
          generationSource: 'ai-two-pass'
        }
      };
    } catch (error) {
      if (lockedPackaging || strategy.requirePackaging) throw error;
      this.logger.warn(`AI script generation failed; using template fallback: ${error.message}`);
      return null;
    }
  }


  async generateScriptWithAI(strategy, template, learningContext = {}, lockedPackaging = null) {
    if (lockedPackaging) return this.generateEditorialScriptWithAI(strategy, template, lockedPackaging);
    if (!this.aiTextService.isAvailable()) {
      this.logger.info('Using template script generation because no AI text provider is configured');
      return null;
    }

    const channelProfile = learningContext.channelProfile || {};
    const channelName = channelProfile.channel_name || 'BunnyTales Studio';
    const brandVoice = channelProfile.brand_voice || strategy.brandVoice || 'Curious, warm, and adventurous storytelling presented by our 3D cartoon Bunny Explorer';
    const visualStyle = channelProfile.visual_style || '3D Pixar/DreamWorks-style cinematic animation featuring the Bunny Explorer';
    const isShort = strategy.requestedLengthKey === 'short' || String(strategy.requestedLength || '').toLowerCase().includes('short');
    const isLong = strategy.requestedLengthKey === 'long' || String(strategy.requestedLength || '').toLowerCase().includes('long');

    let learningDirectives = '';
    if (learningContext.hookDropOffHigh) {
      learningDirectives += '\n- RETENTION LEARNING (HIGH PRIORITY): Historical analytics show viewer drop-off in early seconds. Make the opening hook an ultra-compelling 5-8 second cold-open mystery or bold question with ZERO generic fluff or greetings.';
    }
    if (learningContext.approvedLearnings?.length) {
      learningDirectives += '\n- APPROVED PERFORMANCE LEARNINGS:\n' + learningContext.approvedLearnings.map(l => `  * ${l.title}: ${l.rationale}`).join('\n');
    }

    const formatGuidance = isShort
      ? `FORMAT REQUIREMENT (9:16 VERTICAL YOUTUBE SHORT, 42-55 SECONDS TOTAL):
- Write 3 to 4 meaty, high-retention story sections (26-38 spoken words / 9-12 seconds each) plus an immediate in-media-res 1-sentence hook (NO "Welcome back" or lecture preamble) and a 1-sentence loop CTA directing viewers to the lower-left Related Video title.
- Total spoken duration should feel complete and punchy (42-55 seconds, NOT a rushed 20s teaser).
- HERO SUBJECT & VISUAL SPECIFICITY: Every hook, section, and cta MUST include a concrete "visualPrompt" describing exact physical silhouettes, geometry, materials, and recognizable brand colors/emblems mentioned in narration (e.g., for iconic products specify fluted ribbed hourglass soda bottles, red-and-white classic plaques, metal caps, or exact machinery—never vague terms like "curved prototype"), with our recurring Bunny Explorer mascot visible on-screen (either exploring beside the hero subject at a corner edge ~15-20% scale or reacting in the scene). Include the Bunny Explorer mascot in the hook AND in every body section so the protagonist stays visually present throughout. NEVER ask for small-print documents, calendars, or newspaper tickers that render as AI gibberish.
- Include 0-1 HUD "callouts" per section only for tangible physical objects explicitly described in that scene's visualPrompt.`
      : `FORMAT REQUIREMENT (16:9 FULL DOCUMENTARY EPISODE, ${isLong ? '11-15 MINUTES / 1,450+ SPOKEN WORDS' : '7.5-10 MINUTES / 1,100-1,350 SPOKEN WORDS'}):
- RECURRING MAIN CHARACTER PRESENCE RULE:
  * If Visual Style includes a channel mascot (such as Bunny Explorer), feature that main character actively on-screen in Beat 0 of "hook", at least 2 illustrated/hero_parallax beats inside EVERY chapter ("sections"), plus "introduction", "conclusion", and "cta" — inspecting props, holding notebooks, or reacting beside the historical setting so the protagonist stays present across the entire story instead of disappearing.
  * "hook.beats[0]" MUST open on a vivid character + hero subject scene ("hero_parallax" or "illustrated"), never a cold chart on second 0.
- PHYSICAL WORLD VISUAL CADENCE (1 PUNCHY SPOKEN BEAT = 1 DYNAMIC VISUAL CUT):
  * NEVER write wordy 60-75s paragraphs stretched over slow pictures or text-heavy PowerPoint bullet slides!
  * Break EVERY chapter (plus "hook", "introduction", and "conclusion") into an explicit "beats" array of 5 to 6 tight visual cuts (~8-15 spoken words / 3.5-6.5 seconds each!).
  * Every single beat MUST have:
    - "text": ONE crisp spoken sentence (~8-15 plain everyday layman words) telling one concrete action, contrast, reveal, or twist over coffee. Never stack long multi-clause essay prose.
    - "visualPrompt": literal cinematic picture or spatial event for THAT single beat (characters acting, product geometry, historical place, dark/light shift) — NEVER text paragraphs or fake documents.
    - "visualMode": pick one: "illustrated" | "hero_parallax" | "stat_rise_fall" | "map_route" | "split_contrast" | "timeline_flow" | "monument_scale" | "doodle_callout". Mix illustrated/hero_parallax character shots with animated data/map/comparison/timeline cuts (~25-40% motion diagrams).
    - "sfx": pick subtle transition sound: "whoosh" | "pop" | "marker" | "stamp" | "paper_flip" | "sub_drop" | "radar_ping" | "chime".
    - "motionSpec": when "visualMode" is stat_rise_fall / map_route / split_contrast / timeline_flow / monument_scale / doodle_callout, include compact non-wordy labels: { "template": "<visualMode>", "title": "3-6 word headline", "metricLabel": "short number or year", "nodes": ["A","B","C"], "leftLabel": "...", "leftValue": "...", "rightLabel": "...", "rightValue": "...", "dark": false }.
- 4-PART CURIOSITY OPENING ("hook.beats" — 3 to 4 tight visual cuts):
  1) Broad transformation paradox featuring Bunny Explorer + hero prop,
  2) Myth-busting binary reframe (most assume X — real driver was Y),
  3) Crisis cliffhanger (specific breaking point + tease survival),
  4) Short 8-12 word rewind handoff ("Let's rewind to the very first kettle.").
- LOGICAL STRUCTURE & MID-ROLL CTA: Write 7 tightly paced chapters (~65-95 words per chapter across 5-6 short 8-15 word visual cuts). In chapter 3 or 4, include one natural 1-sentence subscribe beat right at a turning-point cliffhanger.
- RADICAL VISUAL RESTRAINT: Never ask for bullet lists or multi-sentence text cards inside visuals. Include 0-1 HUD "callouts" per section only for tangible physical objects explicitly shown in beat 0.`;

    const prompt = `You are writing a YouTube script plan for the channel "${channelName}".
Narrator Persona: ${brandVoice}
Visual Style: ${visualStyle}
${formatGuidance}
Return only valid JSON with this exact shape:
{
  "title": "Curiosity-driven title under 100 chars — either a scope reveal like 'The ENTIRE History of ... in 9 Minutes' OR a BunnyTales mystery question with ONE relevant emoji. NEVER use 'How to Master', 'in 30 Days', 'Ultimate Guide', 'Tips & Tricks'.",
  "hook": {
    "text": "concatenated opening lines from hook.beats",
    "beats": [
      { "text": "beat 1: broad stakes in 1-2 short layman sentences (~18 words)", "visualPrompt": "split contrast panel showing origin vs giant scale + miniature Bunny Explorer off-side" },
      { "text": "beat 2: myth-busting reframe (~18 words)", "visualPrompt": "contrast scene illustrating the false myth vs real obsession" },
      { "text": "beat 3: high-stakes crisis cliffhanger + rewind (~20 words)", "visualPrompt": "moody dark-palette crisis visual teaser showing the threat" }
    ]
  },
  ${isShort ? '' : `"introduction": {
    "greeting": "short natural 1-sentence transition without generic fluff",
    "topicIntro": "1-sentence origin setup",
    "valueProposition": "1-sentence stakes promise",
    "credibility": "1-sentence note on documented records",
    "beats": [
      { "text": "setup beat 1 (~18 words)", "visualPrompt": "wide 3D establishing scene of the starting setting + small off-side Bunny" },
      { "text": "credibility & stakes beat 2 (~18 words)", "visualPrompt": "tight shot of key historical prop/object + archive map" }
    ]
  },`}
  "sections": [
    {
      "title": "chapter title",
      "beats": [
        { "text": "micro-explanation 1 in 1-2 short layman sentences (~16-24 words)", "visualPrompt": "literal illustration matching micro-explanation 1 directly" },
        { "text": "micro-explanation 2 (~16-24 words)", "visualPrompt": "literal illustration matching micro-explanation 2 (close-up or contrast)" },
        { "text": "micro-explanation 3 (~16-24 words)", "visualPrompt": "literal illustration matching micro-explanation 3 (mood shift if crisis)" },
        { "text": "micro-explanation 4 (~16-24 words)", "visualPrompt": "literal illustration matching micro-explanation 4" },
        { "text": "micro-explanation 5 (~16-24 words)", "visualPrompt": "literal illustration matching micro-explanation 5" }
      ],
      "duration": ${isShort ? 10 : 48},
      "callouts": [
        { "label": "Key Physical Object", "style": "bracket-pointer", "anchor": { "x": 0.45, "y": 0.45 }, "labelPos": { "x": 0.65, "y": 0.28 }, "triggerWord": "spokenWord" }
      ]
    }
  ],
  ${isShort ? '' : `"conclusion": {
    "recap": ["2-3 concise takeaway sentences summarizing key decisions, people, or mechanisms without sounding like an advertisement"],
    "finalThought": "memorable non-promotional closing reflection fitting the topic",
    "visualPrompt": "wide 3D diorama overview of the story with miniature Bunny Explorer reflecting on the scene, no text"
  },`}
  "cta": {
    "subscribe": "${isShort ? 'Tap the full video right below my channel handle to see the complete story!' : 'Subscribe to BunnyTales Studio for more animated documentaries on history, science, and everyday inventions!'}",
    "visualPrompt": "detailed closing scene with Bunny Explorer gesturing toward the lower-left corner beside the topic backdrop, no text"
  },
  "claims": [
    { "text": "specific factual claim a reviewer must verify", "riskLevel": "standard|high", "sourceUrls": ["exact supplied source URL"] }
  ]
}

Topic: ${strategy.topic}
Style/content type: ${strategy.contentType}
Angle: ${strategy.angle}
Target audience: ${strategy.targetAudience}
Desired length: ${strategy.requestedLength || process.env.DEFAULT_VIDEO_LENGTH || '8-12 minutes'}
Tone: ${template.tone}
Pacing: ${template.pacing}
Brand voice: ${brandVoice}
Channel goal: ${strategy.channelGoal || channelProfile.goal || 'entertain and educate curious viewers'}
Channel value proposition: ${strategy.channelValueProposition || 'bring history and science to life with captivating visual storytelling'}
Editorial rationale: ${strategy.planRationale || 'fit the selected topic and audience'}
Channel constraints: ${strategy.channelConstraints || 'none beyond the factual-safety rules below'}
Preferred call to action: ${strategy.callToAction || channelProfile.call_to_action || 'invite the viewer to subscribe'}
Keywords: ${(strategy.keywords || []).join(', ')}
${strategy.researchBrief ? `Verified research reference notes:\n${String(strategy.researchBrief).slice(0, 3200)}\n` : ''}Research sources: ${JSON.stringify(strategy.researchSources || [])}
Optimization Directives:${learningDirectives || '\n- Deliver high engagement, curiosity-driven pacing, and visual storytelling.'}
Avoid fabricated statistics, unsupported claims, and fake urgency. List every externally verifiable factual claim in claims. Use only exact URLs from Research sources; use an empty sourceUrls array when the supplied sources do not support a claim.`;

    try {
      let parsed = null;
      let lastParseErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await this.aiTextService.generateText(
          attempt === 0 ? prompt : `${prompt}\nCRITICAL: Return strictly valid RFC 8259 JSON with no unescaped double quotes or trailing commas.`,
          {
            maxTokens: isShort ? 4096 : 8192,
            temperature: attempt === 0 ? 0.7 : 0.4
          }
        );
        try {
          parsed = this.parseAIJsonResponse(response);
          break;
        } catch (parseErr) {
          lastParseErr = parseErr;
          this.logger.warn(`AI script JSON parse failed (attempt ${attempt + 1}): ${parseErr.message}`);
        }
      }
      if (!parsed) throw lastParseErr || new Error('AI script JSON parsing failed');

      // Enforce 7+ minute depth (~1,100+ words for medium across ~40-48 micro-beats) via 1 expansion pass if short
      const targetMinWords = isShort ? 0 : (isLong ? 1450 : 1080);
      if (!isShort && this.countSpokenWords(parsed) < targetMinWords) {
        const currentWords = this.countSpokenWords(parsed);
        this.logger.info(`AI draft has ${currentWords} words (< ${targetMinWords} target for 7+ min); expanding chapters with micro-beats...`);
        const expandPrompt = `Expand this YouTube documentary JSON so the total spoken word count reaches at least ${targetMinWords + 150} words (~7.5-9.5 minutes) by ensuring all 7 chapters have 5 to 6 concise micro-beats each in "beats" ({ "text": "16-24 plain layman words", "visualPrompt": "literal shot matching this sentence" }). Do NOT write long bloated paragraphs—add concrete historical micro-beats instead while keeping the exact JSON schema and research sources.\nExisting JSON:\n${JSON.stringify(parsed)}`;
        try {
          const expandedRaw = await this.aiTextService.generateText(expandPrompt, {
            maxTokens: 8192,
            temperature: 0.55
          });
          const expandedParsed = this.parseAIJsonResponse(expandedRaw);
          if (expandedParsed && this.countSpokenWords(expandedParsed) > currentWords && Array.isArray(expandedParsed.sections) && expandedParsed.sections.length >= Math.max(4, (parsed.sections || []).length)) {
            parsed = expandedParsed;
            this.logger.info(`Expanded script to ${this.countSpokenWords(parsed)} spoken words`);
          }
        } catch (expandErr) {
          this.logger.warn(`Script depth expansion skipped (${expandErr.message}); keeping initial draft`);
        }
      }

      const sections = this.normalizeAISections(parsed.sections, strategy);

      if (!parsed.title || !parsed.hook || sections.length === 0) {
        throw new Error('AI script response missing required fields');
      }

      const fallbackIntro = isShort ? null : await this.generateIntroduction(strategy, channelProfile, learningContext);
      const rawIntroBeats = Array.isArray(parsed.introduction?.beats)
        ? this.normalizeBeats(parsed.introduction.beats, [], [], 3)
        : [];
      const introduction = isShort ? null : (parsed.introduction && typeof parsed.introduction === 'object'
        ? {
            ...fallbackIntro,
            greeting: String(parsed.introduction.greeting || rawIntroBeats[0]?.text || fallbackIntro.greeting).trim(),
            topicIntro: String(parsed.introduction.topicIntro || rawIntroBeats[1]?.text || fallbackIntro.topicIntro).trim(),
            valueProposition: String(parsed.introduction.valueProposition || fallbackIntro.valueProposition).trim(),
            credibility: String(parsed.introduction.credibility || fallbackIntro.credibility).trim(),
            visualPrompt: parsed.introduction.visualPrompt ? String(parsed.introduction.visualPrompt).trim() : (rawIntroBeats[0]?.visualPrompt || fallbackIntro.visualPrompt),
            beats: rawIntroBeats
          }
        : fallbackIntro);
      const fallbackConclusion = isShort ? null : await this.generateConclusion(strategy, channelProfile, learningContext);
      const conclusionRecapTexts = Array.isArray(parsed.conclusion?.recap)
        ? parsed.conclusion.recap.map(item => String(item).trim()).filter(Boolean)
        : (fallbackConclusion?.recap || []);
      const conclusionFallbackTexts = [
        ...conclusionRecapTexts,
        String(parsed.conclusion?.finalThought || fallbackConclusion?.finalThought || '').trim()
      ].filter(Boolean);
      const rawConcBeats = isShort ? [] : this.normalizeBeats(
        parsed.conclusion?.beats,
        conclusionFallbackTexts,
        parsed.conclusion?.visualPrompt ? [parsed.conclusion.visualPrompt] : [fallbackConclusion?.visualPrompt],
        3
      );
      const conclusion = isShort ? null : (parsed.conclusion && typeof parsed.conclusion === 'object'
        ? {
            ...fallbackConclusion,
            recap: rawConcBeats.length
              ? rawConcBeats.slice(0, Math.max(1, rawConcBeats.length - 1)).map(b => b.text)
              : (Array.isArray(parsed.conclusion.recap) && parsed.conclusion.recap.length
                  ? parsed.conclusion.recap.map(item => String(item).trim()).filter(Boolean)
                  : fallbackConclusion.recap),
            finalThought: rawConcBeats.length
              ? (rawConcBeats[rawConcBeats.length - 1].text || fallbackConclusion.finalThought)
              : String(parsed.conclusion.finalThought || fallbackConclusion.finalThought).trim(),
            visualPrompt: parsed.conclusion.visualPrompt ? String(parsed.conclusion.visualPrompt).trim() : (rawConcBeats[0]?.visualPrompt || fallbackConclusion.visualPrompt),
            beats: rawConcBeats
          }
        : fallbackConclusion);

      this.logger.info(`Using AI script generation via ${this.aiTextService.providerName}`);
      return {
        title: String(strategy.preferredTitle || parsed.title).trim().slice(0, 100),
        aspectRatio: isShort ? '9:16' : '16:9',
        hook: this.normalizeAIHook(parsed.hook),
        introduction,
        mainContent: {
          sections,
          totalDuration: this.calculateSectionsDuration(sections)
        },
        conclusion,
        callToAction: this.normalizeAICTA(parsed.cta, strategy),
        duration: this.estimateDuration({ sections }, isShort),
        tone: template.tone,
        pacing: template.pacing,
        keywords: strategy.keywords || [],
        claims: this.normalizeAIClaims(parsed.claims, strategy.researchSources || []),
        metadata: {
          strategy,
          generatedAt: new Date().toISOString(),
          version: '1.0',
          generationSource: 'ai',
          learningsApplied: learningContext.approvedLearnings?.length || 0
        }
      };
    } catch (error) {
      this.logger.warn(`AI script generation failed; using template fallback: ${error.message}`);
      return null;
    }
  }

  normalizeStoryboard(parsed, strategy, lockedPackaging = null) {
    const raw = parsed.storyboard || {};
    const rawScenes = Array.isArray(raw.scenes) ? raw.scenes
      : Array.isArray(parsed.scenes) ? parsed.scenes
      : this.normalizeAISections(parsed.sections, strategy).map(section => ({
        narration: section.content.join(' '),
        visual: section.visuals?.join(', ') || `Visual explanation of ${section.title}`,
        onScreenText: section.title,
        retentionBeat: 'explanation',
        duration: section.duration,
        sourceIds: []
      }));
    let cursor = 0;
    const scenes = rawScenes.slice(0, 80).map((scene, index) => {
      const duration = Number(scene.duration) || ((Number(scene.endSec) - Number(scene.startSec)) || 12);
      const startSec = Number.isFinite(Number(scene.startSec)) && scene.startSec !== undefined
        ? Number(scene.startSec) : cursor;
      const endSec = Number.isFinite(Number(scene.endSec)) && scene.endSec !== undefined
        ? Number(scene.endSec) : startSec + duration;
      cursor = endSec;
      const visualBeats = Array.isArray(scene.visualBeats) && scene.visualBeats.length
        ? scene.visualBeats
        : [{ atSec: startSec, change: 'scene opens' }];
      return {
        sceneId: scene.sceneId || `s${String(index + 1).padStart(2, '0')}`,
        startSec,
        endSec,
        narration: String(scene.narration || '').trim(),
        visual: String(scene.visual || '').trim(),
        visualBeats,
        onScreenText: String(scene.onScreenText || scene.title || '').trim(),
        retentionBeat: String(scene.retentionBeat || 'explanation').trim(),
        sourceIds: Array.isArray(scene.sourceIds) ? scene.sourceIds.map(String) : [],
        claims: Array.isArray(scene.claims) ? scene.claims.map(String) : [],
        status: scene.status || 'planned'
      };
    });
    const format = raw.format || strategy.format || 'long';
    return withCharacterPrompts({
      videoId: raw.videoId || lockedPackaging?.topicId || String(strategy.topic || 'video').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      format,
      aspectRatio: raw.aspectRatio || (format === 'short' ? '9:16' : '16:9'),
      targetSeconds: Number(raw.targetSeconds) || cursor,
      voiceProfileId: raw.voiceProfileId || 'bunnytales-narrator-v1',
      characterBibleId: raw.characterBibleId || 'bunny-host-v1',
      scenes
    });
  }

  parseAIJsonResponse(response) {
    const text = String(response || '').trim();
    const withoutFences = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```$/i, '')
      .trim();

    try {
      return JSON.parse(withoutFences);
    } catch (error) {
      const match = withoutFences.match(/\{[\s\S]*\}/);
      if (!match) {
        throw error;
      }
      return JSON.parse(match[0]);
    }
  }

  normalizeBeats(rawBeats, fallbackTexts = [], fallbackPrompts = [], maxBeats = 6) {
    if (Array.isArray(rawBeats) && rawBeats.length) {
      const cleaned = rawBeats
        .map((item, idx) => {
          if (typeof item === 'string') {
            return { text: String(fallbackTexts[idx] || '').trim(), visualPrompt: item.trim() };
          }
          return {
            text: String(item?.text || item?.narration || fallbackTexts[idx] || '').trim(),
            visualPrompt: String(item?.visualPrompt || item?.prompt || fallbackPrompts[idx] || '').trim(),
            ...(item?.visualMode ? { visualMode: String(item.visualMode).trim() } : {}),
            ...(item?.sfx ? { sfx: String(item.sfx).trim() } : {}),
            ...(item?.camera ? { camera: String(item.camera).trim() } : {}),
            ...(item?.motionSpec && typeof item.motionSpec === 'object' ? { motionSpec: item.motionSpec } : {})
          };
        })
        .filter(b => b.text || b.visualPrompt)
        .slice(0, maxBeats);
      if (cleaned.length) return cleaned;
    }

    const texts = (Array.isArray(fallbackTexts) ? fallbackTexts : [fallbackTexts])
      .map(t => String(t || '').trim())
      .filter(Boolean);
    const prompts = (Array.isArray(fallbackPrompts) ? fallbackPrompts : [fallbackPrompts])
      .map(p => String(p || '').trim())
      .filter(Boolean);
    if (!texts.length && !prompts.length) return [];

    // Split text into sentences when we have more visual prompts than paragraphs
    let chunks = texts;
    if (prompts.length > chunks.length && texts.length) {
      const sentences = texts.join(' ').match(/[^.!?]+[.!?]+(?:\s|$)/g) || texts;
      if (sentences.length >= prompts.length) {
        const per = Math.ceil(sentences.length / prompts.length);
        chunks = prompts.map((_, idx) => sentences.slice(idx * per, (idx + 1) * per).join(' ').trim()).filter(Boolean);
      }
    }

    const count = Math.max(chunks.length, prompts.length);
    const out = [];
    for (let i = 0; i < Math.min(count, maxBeats); i++) {
      out.push({
        text: chunks[i] || chunks[chunks.length - 1] || '',
        visualPrompt: prompts[i] || prompts[0] || ''
      });
    }
    return out;
  }

  normalizeAIHook(hook) {
    const isObj = typeof hook === 'object' && hook !== null;
    const rawText = isObj ? hook.text : hook;
    const rawPrompts = isObj && Array.isArray(hook.visualBeats)
      ? hook.visualBeats
      : (isObj && hook.visualPrompt ? [hook.visualPrompt] : []);
    const beats = isObj && Array.isArray(hook.beats)
      ? this.normalizeBeats(hook.beats, rawText ? [rawText] : [], rawPrompts, 4)
      : this.normalizeBeats(null, rawText ? [rawText] : [], rawPrompts, 4);
    const text = (String(rawText || '').trim() || beats.map(b => b.text).filter(Boolean).join(' ')).trim();
    const visualPrompt = (isObj && hook.visualPrompt ? String(hook.visualPrompt).trim() : null)
      || beats[0]?.visualPrompt
      || null;
    const visualBeats = beats.map(b => b.visualPrompt).filter(Boolean);
    return {
      type: 'ai',
      text,
      visualPrompt,
      visualBeats: visualBeats.length ? visualBeats : (visualPrompt ? [visualPrompt] : []),
      beats,
      duration: '0:00-0:05'
    };
  }

  countSpokenWords(parsed = {}) {
    const parts = [];
    if (parsed.hook?.text) parts.push(parsed.hook.text);
    else if (Array.isArray(parsed.hook?.beats)) parts.push(...parsed.hook.beats.map(b => b?.text));
    if (parsed.introduction) {
      if (Array.isArray(parsed.introduction.beats) && parsed.introduction.beats.length) {
        parts.push(...parsed.introduction.beats.map(b => b?.text));
      } else {
        parts.push(parsed.introduction.greeting, parsed.introduction.topicIntro, parsed.introduction.valueProposition, parsed.introduction.credibility);
      }
    }
    for (const sec of parsed.sections || []) {
      if (Array.isArray(sec?.beats) && sec.beats.length) parts.push(...sec.beats.map(b => b?.text));
      else if (Array.isArray(sec?.content)) parts.push(...sec.content);
      else if (typeof sec?.content === 'string') parts.push(sec.content);
    }
    if (parsed.conclusion) {
      if (Array.isArray(parsed.conclusion.beats) && parsed.conclusion.beats.length) {
        parts.push(...parsed.conclusion.beats.map(b => b?.text));
      } else {
        if (Array.isArray(parsed.conclusion.recap)) parts.push(...parsed.conclusion.recap);
        if (parsed.conclusion.finalThought) parts.push(parsed.conclusion.finalThought);
      }
    }
    if (parsed.cta?.subscribe) parts.push(parsed.cta.subscribe);
    return parts.filter(Boolean).join(' ').trim().split(/\s+/).filter(Boolean).length;
  }

  normalizeAISections(sections, strategy) {
    if (!Array.isArray(sections)) {
      return [];
    }

    return sections
      .slice(0, 10)
      .map((section, index) => {
        const rawContent = Array.isArray(section.content)
          ? section.content
          : (section.content || section.summary || section.description ? [section.content || section.summary || section.description] : []);
        const legacyContent = rawContent
          .filter(Boolean)
          .map(line => String(line).trim())
          .filter(Boolean);
        const rawPrompts = Array.isArray(section.visualBeats)
          ? section.visualBeats.map(b => String(b || '').trim()).filter(Boolean)
          : [section.visualPrompt, section.secondaryVisualPrompt].filter(Boolean).map(p => String(p).trim());
        const beats = Array.isArray(section.beats) && section.beats.length
          ? this.normalizeBeats(section.beats, legacyContent, rawPrompts, 6)
          : this.normalizeBeats(null, legacyContent, rawPrompts, 6);
        const content = legacyContent.length
          ? legacyContent
          : beats.map(b => b.text).filter(Boolean);

        const callouts = Array.isArray(section.callouts)
          ? section.callouts.slice(0, 2).map(c => ({
              label: String(c?.label || '').trim().slice(0, 48),
              endLabel: c?.endLabel ? String(c.endLabel).trim().slice(0, 48) : undefined,
              style: ['bracket-pointer', 'connector', 'badge'].includes(c?.style) ? c.style : 'bracket-pointer',
              anchor: {
                x: Number.isFinite(Number(c?.anchor?.x)) ? Number(c.anchor.x) : 0.45,
                y: Number.isFinite(Number(c?.anchor?.y)) ? Number(c.anchor.y) : 0.45
              },
              labelPos: {
                x: Number.isFinite(Number(c?.labelPos?.x)) ? Number(c.labelPos.x) : 0.65,
                y: Number.isFinite(Number(c?.labelPos?.y)) ? Number(c.labelPos.y) : 0.28
              },
              triggerWord: c?.triggerWord ? String(c.triggerWord).trim().slice(0, 32) : undefined
            })).filter(c => c.label)
          : [];

        const visualBeats = beats.map(b => b.visualPrompt).filter(Boolean);
        const primaryPrompt = (section.visualPrompt ? String(section.visualPrompt).trim() : null) || visualBeats[0] || null;
        const secondaryPrompt = (section.secondaryVisualPrompt ? String(section.secondaryVisualPrompt).trim() : null) || visualBeats[1] || null;

        return {
          type: 'ai_generated',
          title: String(section.title || `${strategy.topic} Part ${index + 1}`).trim(),
          content,
          beats,
          duration: parseInt(section.duration, 10) || 50,
          visualPrompt: primaryPrompt,
          secondaryVisualPrompt: secondaryPrompt,
          visualBeats: visualBeats.length ? visualBeats : [primaryPrompt, secondaryPrompt].filter(Boolean),
          callouts
        };
      })
      .filter(section => section.title && section.content.length > 0);
  }

  normalizeAIClaims(claims, sources) {
    if (!Array.isArray(claims)) return [];
    const allowedUrls = new Set((sources || []).map(source => source.url));
    return claims.slice(0, 25).map(item => ({
      text: String(item?.text || item?.claim || '').trim().slice(0, 1000),
      riskLevel: item?.riskLevel === 'high' ? 'high' : 'standard',
      sourceUrls: [...new Set((Array.isArray(item?.sourceUrls) ? item.sourceUrls : [])
        .map(url => String(url))
        .filter(url => allowedUrls.has(url)))]
    })).filter(item => item.text);
  }

  normalizeAICTA(cta, strategy) {
    if (cta && typeof cta === 'object') {
      return {
        type: 'call_to_action',
        subscribe: String(cta.subscribe || cta.text || `Subscribe for more documentaries like ${strategy.topic}.`),
        like: String(cta.like || 'Like this video if you learned something new.'),
        comment: String(cta.comment || 'What detail or decision from this story surprised you most? Let me know in the comments.'),
        nextVideo: String(cta.nextVideo || 'Watch the next related video for more context.'),
        visualPrompt: cta.visualPrompt ? String(cta.visualPrompt).trim() : null,
        duration: '15 seconds'
      };
    }

    return {
      type: 'call_to_action',
      subscribe: String(cta || `Subscribe for more practical documentaries about ${strategy.topic}.`),
      like: 'Like this video if you learned something new.',
      comment: 'What detail or decision from this story surprised you most? Let me know in the comments.',
      nextVideo: 'Watch the next related video for more context.',
      duration: '15 seconds'
    };
  }
  async generateTitle(strategy) {
    const templates = [
      `${strategy.angle}`,
      `${strategy.topic}: The Complete Guide`,
      `Everything You Need to Know About ${strategy.topic}`,
      `${strategy.topic} in ${new Date().getFullYear()}: What's Changed?`,
      `The Truth About ${strategy.topic} (Shocking Results)`,
      `How to Master ${strategy.topic} in 30 Days`,
      `${strategy.topic}: Beginner to Expert Guide`
    ];

    // Select based on content type
    if (strategy.contentType === 'Tutorial') {
      return `How to ${strategy.topic}: Step-by-Step Guide`;
    } else if (strategy.contentType === 'List') {
      return `Top 10 ${strategy.topic} Tips You Need to Know`;
    } else if (strategy.contentType === 'Review') {
      return `${strategy.topic} Review: Is It Worth It?`;
    }

    return templates[Math.floor(Math.random() * templates.length)];
  }

  async generateHook(strategy, channelProfile = {}, learningContext = {}) {
    const isBunnyPersona = channelProfile.channel_name === 'BunnyTales Studio' || String(channelProfile.brand_voice || '').includes('Bunny');

    // If analytics show early hook drop-off, prioritize ultra-fast cold open questions (<6 seconds)
    if (learningContext?.hookDropOffHigh) {
      const coldOpenHooks = [
        {
          type: 'cold_open_mystery',
          text: `How did ancient builders conquer ${strategy.topic} without a single piece of modern machinery?`
        },
        {
          type: 'cold_open_challenge',
          text: `What if the biggest secret behind ${strategy.topic} was hidden in plain sight for thousands of years?`
        },
        {
          type: 'cold_open_question',
          text: `Have you ever wondered how people survived and solved ${strategy.topic} long before electricity?`
        }
      ];
      const selectedCold = coldOpenHooks[Math.floor(Math.random() * coldOpenHooks.length)];
      return {
        type: selectedCold.type,
        text: selectedCold.text,
        duration: '0:00-0:05'
      };
    }

    const hooks = [
      {
        type: 'question',
        text: `Have you ever wondered ${this.generateQuestionAbout(strategy.topic, isBunnyPersona)}?`
      },
      {
        type: 'statistic',
        text: `Did you know that ${this.generateStatistic(strategy.topic, isBunnyPersona)}?`
      },
      {
        type: 'statement',
        text: `${strategy.topic} is one of the most fascinating marvels in history, and here's why...`
      },
      {
        type: 'challenge',
        text: `Most people think they know the story behind ${strategy.topic}, but the real engineering secrets will blow your mind.`
      },
      {
        type: 'promise',
        text: `In the next few minutes, we're going to uncover the genius, mystery, and history of ${strategy.topic}.`
      }
    ];

    const selected = hooks[Math.floor(Math.random() * hooks.length)];
    
    return {
      type: selected.type,
      text: selected.text,
      duration: '0:00-0:05'
    };
  }

  generateQuestionAbout(topic, isBunnyPersona = false) {
    const questions = isBunnyPersona ? [
      `how ancient civilizations mastered ${topic} without modern tools`,
      `what really happened behind the scenes of ${topic}`,
      `why ${topic} remains one of the greatest engineering feats ever created`,
      `how ancient inventors figured out ${topic} centuries ahead of their time`,
      `what secrets of ${topic} are still being discovered today`
    ] : [
      `why ${topic} is becoming so important`,
      `how ${topic} actually works`,
      `what makes ${topic} different from everything else`,
      `why experts are talking about ${topic}`,
      `how ${topic} could change your life`
    ];
    
    return questions[Math.floor(Math.random() * questions.length)];
  }

  generateStatistic(topic, isBunnyPersona = false) {
    const stats = isBunnyPersona ? [
      `${topic} relied on ingenious physics and gravity that baffled modern engineers for centuries`,
      `ancient builders completed ${topic} with millimeter precision using only simple stone tools`,
      `the principles discovered in ${topic} laid the blueprint for modern civil engineering`,
      `civilizations invested decades of human labor to build ${topic} for millions of residents`,
      `archaeologists are still discovering hidden aqueducts, tunnels, and mechanisms powering ${topic}`
    ] : [
      `many people are still figuring out how ${topic} works`,
      `the conversation around ${topic} keeps expanding`,
      `experts continue to debate where ${topic} is headed`,
      `people often miss the practical side of ${topic}`,
      `${topic} can be easier to approach with a clear framework`
    ];
    
    return stats[Math.floor(Math.random() * stats.length)];
  }

  async generateIntroduction(strategy, channelProfile = {}, _learningContext = {}) {
    const channelName = channelProfile.channel_name || 'BunnyTales Studio';
    const isBunnyPersona = channelName === 'BunnyTales Studio' || String(channelProfile.brand_voice || '').includes('Bunny');
    const rawTopic = String(strategy.topic || '').trim();
    const startsWithWh = /^(how|why|what|when|where|who)\b/i.test(rawTopic);
    const topicPhrase = startsWithWh ? `${rawTopic.charAt(0).toLowerCase()}${rawTopic.slice(1)}` : `the real story behind ${rawTopic}`;

    return {
      greeting: isBunnyPersona
        ? `Hey fellow explorers, welcome back to ${channelName}!`
        : `Hey everyone, welcome back to ${channelName}!`,
      topicIntro: isBunnyPersona
        ? `Grab your explorer gear, because today we are investigating ${topicPhrase}.`
        : `Today, we're diving deep into ${rawTopic}.`,
      valueProposition: `By the end of this story, you'll see ${this.getValueProposition(strategy)}.`,
      credibility: this.getCredibilityStatement(strategy, isBunnyPersona),
      visualPrompt: isBunnyPersona
        ? `Wide cinematic 3D Pixar-style storybook diorama illustrating ${rawTopic}, miniature 3D Bunny Explorer with floppy ears and orange explorer backpack standing on the lower-right foreground observing an archival scale model setting of ${rawTopic}, crisp environmental lighting, rich physical detail, wide landscape composition, no close-up portrait, no text or labels`
        : null,
      duration: '0:05-0:20'
    };
  }

  getValueProposition(strategy) {
    const rawTopic = String(strategy.topic || '').trim();
    const startsWithWh = /^(how|why|what|when|where|who)\b/i.test(rawTopic);
    const topicRef = startsWithWh ? `${rawTopic.charAt(0).toLowerCase()}${rawTopic.slice(1)}` : rawTopic;
    const propositions = {
      'Tutorial': `how to implement ${topicRef} step by step`,
      'Explainer': startsWithWh ? topicRef : `how ${topicRef} really works`,
      'List': `the key facts behind ${topicRef}`,
      'Review': `the evidence and trade-offs around ${topicRef}`,
      'Story': `the real people, competition, and decisions behind ${topicRef}`
    };
    
    return propositions[strategy.contentType] || `the real history and decisions behind ${topicRef}`;
  }

  getCredibilityStatement(_strategy, isBunnyPersona = false) {
    const statements = isBunnyPersona ? [
      "Based on documented historical archives, timelines, and primary milestones",
      "Tracing the real people, business trade-offs, and historical circumstances that shaped it",
      "Following the verified turning points, competition, and pivotal decisions behind the story"
    ] : [
      "I've spent months researching this topic",
      "After working with hundreds of people on this",
      "Based on the latest research and data",
      "Drawing from real-world experience",
      "Using proven methods and strategies"
    ];
    
    return statements[Math.floor(Math.random() * statements.length)];
  }

  async generateMainContent(strategy, template) {
    const sections = [];
    
    for (const section of template.structure) {
      if (!['hook', 'introduction', 'cta'].includes(section)) {
        sections.push(await this.generateSection(section, strategy));
      }
    }
    
    return {
      sections,
      totalDuration: this.calculateSectionsDuration(sections)
    };
  }

  async generateSection(sectionType, strategy) {
    const sectionGenerators = {
      problem: () => this.generateProblemSection(strategy),
      solution_steps: () => this.generateSolutionSteps(strategy),
      demonstration: () => this.generateDemonstration(strategy),
      explanation: () => this.generateExplanation(strategy),
      examples: () => this.generateExamples(strategy),
      list_items: () => this.generateListItems(strategy),
      pros: () => this.generatePros(strategy),
      cons: () => this.generateCons(strategy),
      comparison: () => this.generateComparison(strategy),
      implications: () => this.generateImplications(strategy)
    };

    const generator = sectionGenerators[sectionType];
    
    if (generator) {
      return await generator();
    }
    
    return this.generateGenericSection(sectionType, strategy);
  }

  async generateProblemSection(strategy) {
    return {
      type: 'problem',
      title: 'The Challenge',
      content: [
        `Many people struggle with ${strategy.topic}.`,
        `The main issues are:`,
        `1. Lack of clear information`,
        `2. Complexity and confusion`,
        `3. Not knowing where to start`,
        `But don't worry, we're going to solve all of these today.`
      ],
      visuals: ['Problem illustration', 'Statistics graphic'],
      duration: 30
    };
  }

  async generateSolutionSteps(strategy) {
    const steps = [];
    const numSteps = 3 + Math.floor(Math.random() * 3); // 3-5 steps
    
    for (let i = 1; i <= numSteps; i++) {
      steps.push({
        number: i,
        title: `Step ${i}: ${this.generateStepTitle(strategy.topic, i)}`,
        description: this.generateStepDescription(strategy.topic, i),
        tip: this.generateProTip(strategy.topic)
      });
    }
    
    return {
      type: 'solution_steps',
      title: 'The Solution',
      steps,
      duration: steps.length * 45
    };
  }

  generateStepTitle(topic, stepNumber) {
    const titles = [
      'Research and Preparation',
      'Setting Up the Foundation',
      'Implementation and Execution',
      'Testing and Optimization',
      'Scaling and Automation'
    ];
    
    return titles[stepNumber - 1] || `Advanced ${topic} Techniques`;
  }

  generateStepDescription(topic, _stepNumber) {
    return `This step involves understanding the key aspects of ${topic} and how to apply them effectively. Pay special attention to the details here, as they make all the difference.`;
  }

  generateProTip(_topic) {
    const tips = [
      `Pro tip: Start small and scale gradually`,
      `Remember: Consistency is more important than perfection`,
      `Quick tip: Document everything as you go`,
      `Expert advice: Focus on one aspect at a time`,
      `Insider secret: This works best when combined with regular practice`
    ];
    
    return tips[Math.floor(Math.random() * tips.length)];
  }

  async generateDemonstration(_strategy) {
    return {
      type: 'demonstration',
      title: 'Live Demo',
      content: [
        `Now let me show you exactly how this works.`,
        `[Screen recording or visual demonstration]`,
        `As you can see, the process is straightforward once you understand the basics.`,
        `The key is to follow the steps exactly as shown.`
      ],
      visuals: ['Screen recording', 'Step-by-step graphics'],
      duration: 120
    };
  }

  async generateExplanation(strategy) {
    return {
      type: 'explanation',
      title: 'Deep Dive',
      content: [
        `Let's break down ${strategy.topic} into its core components.`,
        `First, we need to understand the fundamental principles.`,
        `The science behind this is fascinating...`,
        `[Detailed explanation with visuals]`,
        `This is why ${strategy.topic} works so effectively.`
      ],
      visuals: ['Diagrams', 'Infographics', 'Charts'],
      duration: 90
    };
  }

  async generateExamples(strategy) {
    return {
      type: 'examples',
      title: 'Real-World Examples',
      content: [
        `Let's look at some real examples of ${strategy.topic} in action.`,
        `Example 1: [Specific case study]`,
        `Example 2: [Another relevant example]`,
        `Example 3: [Third compelling example]`,
        `These examples show the versatility and power of ${strategy.topic}.`
      ],
      visuals: ['Case study graphics', 'Before/after comparisons'],
      duration: 75
    };
  }

  async generateListItems(strategy) {
    const items = [];
    const numItems = 5 + Math.floor(Math.random() * 6); // 5-10 items
    
    for (let i = 1; i <= numItems; i++) {
      items.push({
        number: numItems - i + 1, // Countdown for engagement
        title: this.generateListItemTitle(strategy.topic, i),
        description: this.generateListItemDescription(strategy.topic),
        impact: this.generateImpactStatement()
      });
    }
    
    return {
      type: 'list_items',
      title: `Top ${numItems} Things About ${strategy.topic}`,
      items,
      duration: items.length * 30
    };
  }

  generateListItemTitle(topic, index) {
    const titles = [
      `The Hidden Power of ${topic}`,
      `Why ${topic} Matters More Than You Think`,
      `The Surprising Truth About ${topic}`,
      `How ${topic} Can Transform Your Approach`,
      `The ${topic} Secret Nobody Talks About`,
      `Mastering ${topic} in Record Time`,
      `The Ultimate ${topic} Hack`,
      `${topic}: The Game Changer`,
      `Breaking Down ${topic} Myths`,
      `The Future of ${topic}`
    ];
    
    return titles[index - 1] || `Advanced ${topic} Technique #${index}`;
  }

  generateListItemDescription(topic) {
    return `This aspect of ${topic} is crucial because it fundamentally changes how we approach the subject. Understanding this will give you a significant advantage.`;
  }

  generateImpactStatement() {
    const impacts = [
      'This alone can save you hours',
      'Game-changing for beginners',
      'Essential for long-term success',
      'Often overlooked but critical',
      'The difference between success and failure'
    ];
    
    return impacts[Math.floor(Math.random() * impacts.length)];
  }

  async generatePros(_strategy) {
    return {
      type: 'pros',
      title: 'The Benefits',
      points: [
        'Easy to get started',
        'Cost-effective solution',
        'Proven results',
        'Scalable approach',
        'Community support'
      ],
      duration: 45
    };
  }

  async generateCons(_strategy) {
    return {
      type: 'cons',
      title: 'Things to Consider',
      points: [
        'Learning curve at the beginning',
        'Requires consistent effort',
        'Results may vary',
        'Some technical knowledge helpful'
      ],
      duration: 30
    };
  }

  async generateComparison(strategy) {
    return {
      type: 'comparison',
      title: 'How It Compares',
      content: `Compared to alternatives, ${strategy.topic} stands out because of its unique approach and proven effectiveness.`,
      comparisonPoints: [
        'More efficient than traditional methods',
        'Better ROI than competitors',
        'Easier to implement',
        'More sustainable long-term'
      ],
      duration: 60
    };
  }

  async generateImplications(strategy) {
    return {
      type: 'implications',
      title: 'What This Means',
      content: [
        `The implications of ${strategy.topic} are far-reaching.`,
        'This will change how we think about the industry.',
        'Early adopters will have a significant advantage.',
        'The potential for growth is enormous.'
      ],
      duration: 45
    };
  }

  generateGenericSection(sectionType, strategy) {
    return {
      type: sectionType,
      title: sectionType.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
      content: `This section covers important aspects of ${strategy.topic} that you need to know.`,
      duration: 60
    };
  }

  async generateConclusion(strategy, channelProfile = {}, _learningContext = {}) {
    const isBunnyPersona = channelProfile.channel_name === 'BunnyTales Studio' || String(channelProfile.brand_voice || '').includes('Bunny');

    if (isBunnyPersona) {
      return {
        type: 'conclusion',
        title: 'The Explorer’s Verdict',
        recap: [
          `And that is the real documentary story behind ${strategy.topic}!`,
          'Here is what truly drove the outcome:',
          '- The real people, timing, and circumstances that sparked the journey',
          '- How competition, legal battles, and hard trade-offs reshaped every decision'
        ],
        finalThought: 'Every famous milestone has real human choices, missteps, and rivalries behind it. Keep questioning the story behind everyday things!',
        visualPrompt: `Wide 3D Pixar-style documentary diorama summarizing ${strategy.topic} in warm twilight museum lighting, with miniature 3D Bunny Explorer reflecting from a foreground vantage point on the right, cinematic atmosphere, no text or labels`,
        duration: '20 seconds'
      };
    }

    return {
      type: 'conclusion',
      title: 'Wrapping Up',
      recap: [
        `So that's everything you need to know about ${strategy.topic}.`,
        'We covered the key points:',
        '- The fundamentals and why they matter',
        '- Practical steps to get started',
        '- Real-world applications and examples',
        '- Tips for long-term success'
      ],
      finalThought: `Remember, ${strategy.topic} is a journey, not a destination. Keep learning and improving!`,
      duration: '30 seconds'
    };
  }

  async generateCTA(strategy, channelProfile = {}, _learningContext = {}) {
    const isBunnyPersona = channelProfile.channel_name === 'BunnyTales Studio' || String(channelProfile.brand_voice || '').includes('Bunny');

    if (isBunnyPersona) {
      return {
        type: 'call_to_action',
        subscribe: channelProfile.call_to_action || "Subscribe to BunnyTales Studio and hit the notification bell for more thrilling animated adventures into history and science!",
        like: "Give this video a thumbs up if you enjoyed exploring with our Bunny Explorer today!",
        comment: `What astonishing science mystery, invention, or engineering feat should our Bunny Explorer investigate next? Share your ideas in the comments below!`,
        nextVideo: "Click the video on your screen right now for our next deep dive adventure!",
        duration: '15 seconds'
      };
    }

    return {
      type: 'call_to_action',
      subscribe: channelProfile.call_to_action || "If you found this helpful, make sure to subscribe and hit the notification bell!",
      like: "Give this video a thumbs up if you learned something new.",
      comment: `Let me know in the comments: What's your experience with ${strategy.topic}?`,
      nextVideo: "Check out this related video for more insights.",
      duration: '15 seconds'
    };
  }

  formatFullScript(script) {
    let fullScript = '';
    
    // Title
    fullScript += `TITLE: ${script.title}\n\n`;
    fullScript += '═'.repeat(50) + '\n\n';
    
    // Hook
    fullScript += `[${script.hook.duration}] HOOK\n`;
    fullScript += `${script.hook.text}\n\n`;
    
    // Introduction
    if (script.introduction) {
      fullScript += `[${script.introduction.duration}] INTRODUCTION\n`;
      if (script.introduction.greeting) fullScript += `${script.introduction.greeting}\n`;
      fullScript += `${script.introduction.topicIntro}\n`;
      fullScript += `${script.introduction.valueProposition}\n`;
      if (script.introduction.credibility) fullScript += `${script.introduction.credibility}\n`;
    }
    
    // Main Content
    fullScript += 'MAIN CONTENT\n';
    fullScript += '─'.repeat(30) + '\n\n';
    
    for (const section of script.mainContent.sections) {
      fullScript += `[${this.formatDuration(section.duration)}] ${section.title.toUpperCase()}\n`;
      
      if (Array.isArray(section.content)) {
        section.content.forEach(line => {
          fullScript += `${line}\n`;
        });
      } else if (section.steps) {
        section.steps.forEach(step => {
          fullScript += `\n${step.title}\n`;
          fullScript += `${step.description}\n`;
          fullScript += `💡 ${step.tip}\n`;
        });
      } else if (section.items) {
        section.items.forEach(item => {
          fullScript += `\n#${item.number}: ${item.title}\n`;
          fullScript += `${item.description}\n`;
          fullScript += `Impact: ${item.impact}\n`;
        });
      } else if (section.points) {
        section.points.forEach(point => {
          fullScript += `• ${point}\n`;
        });
      } else {
        fullScript += `${section.content}\n`;
      }
      
      if (section.visuals) {
        fullScript += `\n[VISUALS: ${section.visuals.join(', ')}]\n`;
      }
      
      fullScript += '\n';
    }
    
    // Conclusion
    if (script.conclusion) {
      fullScript += `[${script.conclusion.duration}] CONCLUSION\n`;
      (script.conclusion.recap || []).forEach(line => {
        fullScript += `${line}\n`;
      });
      fullScript += `\n${script.conclusion.finalThought}\n\n`;
    }
    
    // Call to Action
    fullScript += `[${script.callToAction.duration}] CALL TO ACTION\n`;
    fullScript += `${script.callToAction.subscribe}\n`;
    fullScript += `${script.callToAction.like}\n`;
    fullScript += `${script.callToAction.comment}\n`;
    fullScript += `${script.callToAction.nextVideo}\n\n`;
    
    // Metadata
    fullScript += '═'.repeat(50) + '\n';
    fullScript += `ESTIMATED DURATION: ${script.duration}\n`;
    fullScript += `TONE: ${script.tone}\n`;
    fullScript += `PACING: ${script.pacing}\n`;
    fullScript += `KEYWORDS: ${(script.keywords || []).join(', ')}\n`;
    
    return fullScript;
  }

  estimateDuration(mainContent, isShort = false) {
    const totalSeconds = mainContent.sections.reduce((total, section) => {
      return total + (section.duration || (isShort ? 8 : 60));
    }, 0);
    
    // Add hook (+ intro/conclusion for full episodes) + CTA
    const fullDuration = isShort ? totalSeconds + 5 + 5 : totalSeconds + 5 + 15 + 30 + 15;
    
    return this.formatDuration(fullDuration);
  }

  formatDuration(seconds) {
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
  }

  calculateSectionsDuration(sections) {
    return sections.reduce((total, section) => total + (section.duration || 60), 0);
  }
}

module.exports = { ScriptWriterAgent, SCRIPT_TOKEN_BUDGETS };
