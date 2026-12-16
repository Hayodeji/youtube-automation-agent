require('dotenv').config({ override: true });
const { YouTubeAutomationAgent } = require('../index');
const { Database } = require('../database/db');
const { CredentialManager } = require('../utils/credential-manager');
const { GenerationRecoveryService } = require('../utils/generation-recovery-service');
const { OperatorService } = require('../utils/operator-service');
const { ProvenanceService } = require('../utils/provenance-service');
const { DiscoverabilityService } = require('../utils/discoverability-service');
const { ShortsRepurposingService } = require('../utils/shorts-repurposing-service');

async function main() {
  const agent = new YouTubeAutomationAgent();
  agent.db = new Database();
  await agent.db.initialize();
  agent.recovery = new GenerationRecoveryService(agent.db, {
    logger: agent.logger,
    updateJobStage: (...args) => agent.updateJobStage(...args)
  });
  agent.operator = new OperatorService(agent.db);
  agent.provenance = new ProvenanceService(agent.db);
  agent.discoverability = new DiscoverabilityService(agent.db, { logger: agent.logger });
  agent.credentials = new CredentialManager();
  await agent.credentials.validateAll();
  await agent.initializeAgents();
  agent.scenes = agent.agents.production.sceneRepair;
  agent.shorts = new ShortsRepurposingService(agent.db, agent.agents.publishing, { logger: agent.logger });
  agent.isInitialized = true;

  console.log('=== 1. Starting Coca-Cola Product-History Dual Generation ===');
  const job = await agent.startGenerationJob({
    topic: "How Coca-Cola Became One of the World's Most Recognised Drinks",
    style: 'story',
    length: 'medium',
    source: 'manual',
    strategyContext: {
      pillar: 'Product History',
      angle: 'Objective product history tracing how an 1886 Atlanta tonic became a global icon through real people, circumstances, bottling contracts, copycat defense, competition with Pepsi, and wartime logistics — told as documentary history, never an advertisement.',
      rationale: 'Cover key historical milestones: John Stith Pemberton (1886 Atlanta pharmacy & temperance circumstances), Asa Candler acquiring the business and trademark expansion, the 1899 $1 independent bottling contract (Benjamin Thomas & Joseph Whitehead), the 1915 contour glass bottle design competition (Root Glass Company / Earl R. Dean) to fight imitators, Robert Woodruff and WWII overseas bottling logistics, and intense competition including the 1985 New Coke misstep.',
      constraints: 'STRICT EDITORIAL RULE: Objective documentary product history ONLY — NOT an advertisement, commercial, or promotional praise. Examine real people, business trade-offs, competition (copycats, Pepsi), historical context, and mistakes (New Coke 1985, early coca-leaf formulation changes). Never praise taste or use marketing slogans as narrator opinion. Do not fabricate statistics.',
      valueProposition: 'uncover the real people, business decisions, and competition behind famous everyday products without promotional hype'
    }
  });
  console.log('Job queued:', job.id);

  const finished = await agent.waitForGenerationJob(job.id);
  console.log('Job finished:', finished.status, finished.stage, 'ProdID:', finished.production_id, 'Error:', finished.error);
  if (!finished.production_id) {
    throw new Error(`Generation job did not produce a production_id: ${finished.error}`);
  }

  const bundle = await agent.db.getProductionBundle(finished.production_id);
  console.log('Long-form Title:', bundle.script?.title || bundle.seo?.title);
  console.log('Long-form FinalVideo:', bundle.assets?.finalVideo?.path, 'size:', bundle.assets?.finalVideo?.fileSize, 'aspect:', bundle.assets?.finalVideo?.aspectRatio);
  console.log('Long-form Scenes:', bundle.scenes?.length, 'totalDur:', bundle.scenes?.reduce((s, x) => s + x.duration, 0));

  const shorts = await agent.db.listShortClips(finished.production_id);
  console.log('Proposed Paired Shorts:', shorts.length);
  if (shorts.length > 0) {
    console.log('=== 2. Rendering Paired High-Retention 9:16 Short via Remotion ===');
    const renderedShort = await agent.shorts.render(finished.production_id, shorts[0].id);
    console.log('Paired Short Rendered:', renderedShort.outputPath, 'status:', renderedShort.status);
  }

  await agent.db.close().catch(() => {});
}

main().catch(err => {
  console.error('COCA_COLA_DUAL_ERROR:', err);
  process.exit(1);
});

