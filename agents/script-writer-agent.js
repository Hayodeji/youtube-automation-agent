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
      
      const template = this.templates[strategy.contentType.toLowerCase()] || this.templates.explainer;
      // Gate G1 (step 9): editorial runs must start from a validated
      // proceed/reframe topic with a recorded angle. Legacy runs that
      // supply no topic validation are unaffected.
      const lockedTopic = (strategy.topicValidation || strategy.requireTopicValidation)
        ? assertTopicReadyForPackaging(strategy.topicValidation)
        : null;
      if (lockedTopic) strategy.lockedTopic = lockedTopic;
      const lockedPackaging = (strategy.packaging || strategy.requirePackaging)
        ? assertPackagingReadyForScript(strategy.packaging)
        : null;
      const aiScript = await this.generateScriptWithAI(strategy, template, lockedPackaging);
      if (aiScript) {
        aiScript.fullScript = this.formatFullScript(aiScript);
        await this.db.saveScript(aiScript);
        this.logger.info(`Script generated with AI provider: ${aiScript.title}`);
        return aiScript;
      }
      
      this.logger.info('Using template script generation');
      // Generate script components
      const hook = lockedPackaging
        ? { type: 'packaging-hook', text: lockedPackaging.openingHook.narration, duration: `0:00-0:${String(lockedPackaging.openingHook.seconds).padStart(2, '0')}` }
        : await this.generateHook(strategy);
      const introduction = await this.generateIntroduction(strategy);
      const mainContent = await this.generateMainContent(strategy, template);
      const conclusion = await this.generateConclusion(strategy);
      const cta = await this.generateCTA(strategy);

      // Assemble complete script
      const script = {
        title: lockedPackaging ? lockedPackaging.title : await this.generateTitle(strategy),
        packaging: lockedPackaging,
        hook,
        introduction,
        mainContent,
        conclusion,
        callToAction: cta,
        duration: this.estimateDuration(mainContent),
        tone: template.tone,
        pacing: template.pacing,
        keywords: strategy.keywords,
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

  async generateScriptWithAI(strategy, template, lockedPackaging = null) {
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
        introduction: await this.generateIntroduction(strategy),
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

  normalizeAIHook(hook) {
    const text = typeof hook === 'object' && hook !== null ? hook.text : hook;
    return {
      type: 'ai',
      text: String(text).trim(),
      duration: '0:00-0:05'
    };
  }

  normalizeAISections(sections, strategy) {
    if (!Array.isArray(sections)) {
      return [];
    }

    return sections
      .slice(0, 60)
      .map((section, index) => {
        const rawContent = Array.isArray(section.content)
          ? section.content
          : [section.content || section.summary || section.description];
        const content = rawContent
          .filter(Boolean)
          .map(line => String(line).trim())
          .filter(Boolean);

        return {
          type: 'ai_generated',
          title: String(section.title || `${strategy.topic} Part ${index + 1}`).trim(),
          content,
          duration: parseInt(section.duration, 10) || 60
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
        subscribe: String(cta.subscribe || cta.text || `Subscribe for more on ${strategy.topic}.`),
        like: String(cta.like || 'Like this video if it helped.'),
        comment: String(cta.comment || `Share your experience with ${strategy.topic} in the comments.`),
        nextVideo: String(cta.nextVideo || 'Watch the next related video for more context.'),
        duration: '15 seconds'
      };
    }

    return {
      type: 'call_to_action',
      subscribe: String(cta || `Subscribe for more practical videos about ${strategy.topic}.`),
      like: 'Like this video if it helped.',
      comment: `Share your experience with ${strategy.topic} in the comments.`,
      nextVideo: 'Watch the next related video for more context.',
      duration: '15 seconds'
    };
  }
  async generateTitle(strategy) {
    const templates = [
      `${strategy.angle}`,
      `${strategy.topic}: The Complete Guide`,
      `Everything You Need to Know About ${strategy.topic}`,
      `How ${strategy.topic} Actually Works`,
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

  async generateHook(strategy) {
    const hooks = [
      {
        type: 'question',
        text: `Have you ever wondered ${this.generateQuestionAbout(strategy.topic)}?`
      },
      {
        type: 'statistic',
        text: `Did you know that ${this.generateStatistic(strategy.topic)}?`
      },
      {
        type: 'statement',
        text: `${strategy.topic} is about to change everything, and here's why...`
      },
      {
        type: 'challenge',
        text: `Most people think they understand ${strategy.topic}, but they're completely wrong.`
      },
      {
        type: 'promise',
        text: `In the next few minutes, you'll learn exactly how to master ${strategy.topic}.`
      }
    ];

    const selected = hooks[Math.floor(Math.random() * hooks.length)];
    
    return {
      type: selected.type,
      text: selected.text,
      duration: '0:00-0:05'
    };
  }

  generateQuestionAbout(topic) {
    const questions = [
      `why ${topic} is becoming so important`,
      `how ${topic} actually works`,
      `what makes ${topic} different from everything else`,
      `why experts are talking about ${topic}`,
      `how ${topic} could change your life`
    ];
    
    return questions[Math.floor(Math.random() * questions.length)];
  }

  generateStatistic(topic) {
    const stats = [
      `many people are still figuring out how ${topic} works`,
      `the conversation around ${topic} keeps expanding`,
      `experts continue to debate where ${topic} is headed`,
      `people often miss the practical side of ${topic}`,
      `${topic} can be easier to approach with a clear framework`
    ];
    
    return stats[Math.floor(Math.random() * stats.length)];
  }

  async generateIntroduction(strategy) {
    return {
      greeting: "",
      topicIntro: `Today, we're diving deep into ${strategy.topic}.`,
      valueProposition: `By the end of this video, you'll understand exactly ${this.getValueProposition(strategy)}.`,
      credibility: this.getCredibilityStatement(strategy),
      duration: '0:05-0:20'
    };
  }

  getValueProposition(strategy) {
    const propositions = {
      'Tutorial': `how to implement ${strategy.topic} step by step`,
      'Explainer': `what ${strategy.topic} is and why it matters`,
      'List': `the most important things about ${strategy.topic}`,
      'Review': `whether ${strategy.topic} is right for you`,
      'Story': `the incredible journey of ${strategy.topic}`
    };
    
    return propositions[strategy.contentType] || `everything about ${strategy.topic}`;
  }

  getCredibilityStatement(_strategy) {
    // Credibility must come from sourced claims, never invented biography.
    return '';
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

  async generateConclusion(strategy) {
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

  async generateCTA(strategy) {
    return {
      type: 'call_to_action',
      subscribe: "If you found this helpful, make sure to subscribe and hit the notification bell!",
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
    fullScript += `[${script.introduction.duration}] INTRODUCTION\n`;
    if (script.introduction.greeting) fullScript += `${script.introduction.greeting}\n`;
    fullScript += `${script.introduction.topicIntro}\n`;
    fullScript += `${script.introduction.valueProposition}\n`;
    if (script.introduction.credibility) fullScript += `${script.introduction.credibility}\n`;
    fullScript += '\n';
    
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
    fullScript += `[${script.conclusion.duration}] CONCLUSION\n`;
    script.conclusion.recap.forEach(line => {
      fullScript += `${line}\n`;
    });
    fullScript += `\n${script.conclusion.finalThought}\n\n`;
    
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
    fullScript += `KEYWORDS: ${script.keywords.join(', ')}\n`;
    
    return fullScript;
  }

  estimateDuration(mainContent) {
    const totalSeconds = mainContent.sections.reduce((total, section) => {
      return total + (section.duration || 60);
    }, 0);
    
    // Add hook, intro, conclusion, CTA
    const fullDuration = totalSeconds + 5 + 15 + 30 + 15;
    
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
