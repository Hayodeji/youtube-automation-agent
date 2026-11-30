const sharp = require('sharp');
const path = require('path');
const fs = require('fs').promises;

const SOURCE_DIR = path.resolve('data/scene-assets/prod_1795219223739_9qv1ks9fhh_pqfac4enb4l');
const OUTPUT_DIR = path.resolve('data/assets');

async function createScenes() {
  console.log('Generating 10 scenes featuring 3D Bunny Explorer for Episode 3 (Roman Concrete)...');
  await fs.mkdir(OUTPUT_DIR, { recursive: true });

  // Base 3D Bunny Explorer assets in 1920x1080
  const scene7_1080 = await sharp(path.join(SOURCE_DIR, 'bunny_scene_7.jpg')).resize(1920, 1080).toBuffer();
  const bunny7_crop = await sharp(scene7_1080).extract({ left: 0, top: 0, width: 680, height: 1080 }).toBuffer();

  const scene0_1080 = await sharp(path.join(SOURCE_DIR, 'bunny_scene_0.jpg')).resize(1920, 1080).toBuffer();
  const scene2_1080 = await sharp(path.join(SOURCE_DIR, 'bunny_scene_5.jpg')).resize(1920, 1080).toBuffer(); // Bunny holding artifact
  const scene5_1080 = await sharp(path.join(SOURCE_DIR, 'bunny_scene_4.jpg')).resize(1920, 1080).toBuffer(); // Bunny with magnifying glass
  const scene9_1080 = await sharp(path.join(SOURCE_DIR, 'bunny_scene_9.jpg')).resize(1920, 1080).toBuffer(); // Bunny pointing at Subscribe Bell

  // Helper for educational presentation boards (Bunny with pointer wand on left)
  async function makeBoardScene(boardSvg, outputPath) {
    const fullBoardSvg = `
      <svg width="1240" height="825" viewBox="0 0 1240 825" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="boardGrad" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stop-color="#0f172a"/>
            <stop offset="100%" stop-color="#020617"/>
          </linearGradient>
        </defs>
        <rect width="1240" height="825" rx="20" fill="url(#boardGrad)"/>
        <rect x="8" y="8" width="1224" height="809" rx="16" fill="none" stroke="#38bdf8" stroke-width="3" stroke-dasharray="10,6"/>
        ${boardSvg}
      </svg>
    `;

    return sharp(scene7_1080)
      .composite([
        { input: Buffer.from(fullBoardSvg), top: 120, left: 590 },
        { input: bunny7_crop, top: 0, left: 0 }
      ])
      .jpeg({ quality: 95 })
      .toFile(outputPath);
  }

  // SCENE 0: Hook - The 2,000-Year Miracle
  console.log('Rendering Scene 0 (Hook)...');
  const scene0Overlay = `
    <svg width="1920" height="1080" viewBox="0 0 1920 1080" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="hookGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="rgba(15, 23, 42, 0.94)"/>
          <stop offset="100%" stop-color="rgba(15, 23, 42, 0.45)"/>
        </linearGradient>
      </defs>
      <rect x="60" y="40" width="1800" height="150" rx="16" fill="url(#hookGrad)" stroke="#38bdf8" stroke-width="3"/>
      <text x="100" y="90" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="3">BUNNYTALES STUDIO • EPISODE 3</text>
      <text x="100" y="145" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="42" font-weight="bold">HOW ROMAN CONCRETE HEALS ITS OWN CRACKS AFTER 2,000 YEARS</text>

      <rect x="760" y="320" width="1100" height="420" rx="16" fill="rgba(15, 23, 42, 0.92)" stroke="#f59e0b" stroke-width="2.5"/>
      <text x="800" y="380" fill="#f59e0b" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold" letter-spacing="2">THE CONCRETE PARADOX</text>
      
      <circle cx="815" cy="445" r="12" fill="#ef4444"/>
      <text x="845" y="455" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="24">Modern Concrete: Crumbles in 50–100 years from water</text>

      <circle cx="815" cy="525" r="12" fill="#22c55e"/>
      <text x="845" y="535" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="24">Roman Concrete: 2,000+ years old and getting STRONGER</text>

      <circle cx="815" cy="605" r="12" fill="#38bdf8"/>
      <text x="845" y="615" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="24">Seawater Exposure: Triggers internal crystal armor</text>

      <circle cx="815" cy="685" r="12" fill="#a855f7"/>
      <text x="845" y="695" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="24">Secret: Self-healing "living" stone chemistry</text>
    </svg>
  `;
  await sharp(scene0_1080)
    .composite([{ input: Buffer.from(scene0Overlay), top: 0, left: 0 }])
    .jpeg({ quality: 95 })
    .toFile(path.join(OUTPUT_DIR, 'concrete_scene_0.jpg'));

  // SCENE 1: Welcome to BunnyTales Studio
  console.log('Rendering Scene 1...');
  const scene1Svg = `
    <text x="60" y="80" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">ANCIENT ENGINEERING EXPEDITION</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">The Mystery of the Mediterranean Sea Walls</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="540" height="260" rx="14" fill="rgba(30, 41, 59, 0.8)" stroke="#38bdf8" stroke-width="2"/>
    <text x="90" y="260" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Modern Structures</text>
    <text x="90" y="310" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Steel rebar expands when wet</text>
    <text x="90" y="355" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Micro-cracks spread rapidly</text>
    <text x="90" y="400" fill="#ef4444" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Collapse risk after 50 years</text>

    <rect x="640" y="210" width="540" height="260" rx="14" fill="rgba(30, 41, 59, 0.8)" stroke="#22c55e" stroke-width="2"/>
    <text x="670" y="260" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Roman Opus Caementicium</text>
    <text x="670" y="310" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Zero internal steel required</text>
    <text x="670" y="355" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Micro-cracks trigger self-repair</text>
    <text x="670" y="400" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Survives 20 centuries submerged</text>

    <rect x="60" y="510" width="1120" height="250" rx="14" fill="rgba(15, 23, 42, 0.9)" stroke="#f59e0b" stroke-width="2"/>
    <text x="90" y="560" fill="#f59e0b" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">THE SCIENTIFIC BREAKTHROUGH (MIT 2023)</text>
    <text x="90" y="615" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">After centuries of speculation, researchers discovered the secret</text>
    <text x="90" y="660" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">was hiding in tiny white mineral lumps everyone ignored!</text>
    <text x="90" y="715" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">Let's look under the microscope with Bunny ➔</text>
  `;
  await makeBoardScene(scene1Svg, path.join(OUTPUT_DIR, 'concrete_scene_1.jpg'));

  // SCENE 2: The Clumsy Builder Myth
  console.log('Rendering Scene 2...');
  const scene2Svg = `
    <text x="60" y="80" fill="#f59e0b" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">HISTORICAL MISCONCEPTION</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">The Mystery of the "White Lumps"</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="1120" height="220" rx="14" fill="rgba(30, 41, 59, 0.85)" stroke="#ef4444" stroke-width="2"/>
    <text x="90" y="265" fill="#ef4444" font-family="DejaVu Sans, Arial, sans-serif" font-size="26" font-weight="bold">Old Academic Theory: "Sloppy Roman Mixing"</text>
    <text x="90" y="320" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Historians assumed workers did not stir mortar thoroughly</text>
    <text x="90" y="365" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Thought millimetric white flecks were low-quality craftsmanship</text>

    <rect x="60" y="470" width="1120" height="290" rx="14" fill="rgba(15, 23, 42, 0.95)" stroke="#22c55e" stroke-width="2"/>
    <text x="90" y="525" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="26" font-weight="bold">Modern Reality: Intentional Chemical Reservoirs</text>
    <text x="90" y="580" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Romans were obsessively precise about structural quality control</text>
    <text x="90" y="625" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• These "lime clasts" were deliberately formed at high heat</text>
    <text x="90" y="670" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• They serve as dormant calcium healing batteries inside the rock!</text>
  `;
  await makeBoardScene(scene2Svg, path.join(OUTPUT_DIR, 'concrete_scene_2.jpg'));

  // SCENE 3: The Hot Mixing Secret
  console.log('Rendering Scene 3...');
  const scene3Svg = `
    <text x="60" y="80" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">THE CHEMICAL DISCOVERY</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">The "Hot Mixing" Process</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="350" height="520" rx="14" fill="rgba(30, 41, 59, 0.85)" stroke="#f59e0b" stroke-width="2"/>
    <text x="90" y="270" fill="#f59e0b" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Step 1: Quicklime</text>
    <text x="90" y="325" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">Calcium Oxide (CaO)</text>
    <text x="90" y="375" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">Extremely reactive,</text>
    <text x="90" y="415" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">dry volcanic limestone</text>
    <text x="90" y="455" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">burned in kilns</text>

    <rect x="445" y="210" width="350" height="520" rx="14" fill="rgba(30, 41, 59, 0.85)" stroke="#ef4444" stroke-width="2"/>
    <text x="475" y="270" fill="#ef4444" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Step 2: Boiling Heat</text>
    <text x="475" y="325" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">Exothermic Reaction</text>
    <text x="475" y="375" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">Water + Ash boils at</text>
    <text x="475" y="415" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">scorching temperatures</text>
    <text x="475" y="455" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">preventing total melt</text>

    <rect x="830" y="210" width="350" height="520" rx="14" fill="rgba(30, 41, 59, 0.85)" stroke="#22c55e" stroke-width="2"/>
    <text x="860" y="270" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Step 3: Lime Clasts</text>
    <text x="860" y="325" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">Mineral Clasts Form</text>
    <text x="860" y="375" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">Brittle calcium pockets</text>
    <text x="860" y="415" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">freeze in matrix,</text>
    <text x="860" y="455" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18">ready to activate!</text>
  `;
  await makeBoardScene(scene3Svg, path.join(OUTPUT_DIR, 'concrete_scene_3.jpg'));

  // SCENE 4: The Sleeping First-Aid Kit
  console.log('Rendering Scene 4...');
  const scene4Svg = `
    <text x="60" y="80" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">SELF-HEALING MECHANISM</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">The Sleeping First-Aid Kit</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="1120" height="520" rx="16" fill="rgba(15, 23, 42, 0.95)" stroke="#38bdf8" stroke-width="2.5"/>
    <text x="100" y="280" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold">HOW LIME CLASTS FUNCTION AS INTERNAL DEFENSE</text>
    
    <text x="100" y="360" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">1. Concrete Matrix: Volcanic ash and aggregate forms strong mortar.</text>
    <text x="100" y="430" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">2. Lime Clasts: Highly brittle, porous pockets of reactive calcium.</text>
    <text x="100" y="500" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">3. Stress Trigger: Because they are brittle, cracks travel DIRECTLY through them.</text>
    <text x="100" y="570" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">4. Automatic Targeting: Damage automatically busts open the exact calcium reserve!</text>
    <text x="100" y="640" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">➔ The crack literally targets its own medicine!</text>
  `;
  await makeBoardScene(scene4Svg, path.join(OUTPUT_DIR, 'concrete_scene_4.jpg'));

  // SCENE 5: Nature's Instant Band-Aid (Visual representation of healing reaction)
  console.log('Rendering Scene 5...');
  const scene5Svg = `
    <text x="60" y="80" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">CHEMICAL REACTION</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">How Cracks Seal Themselves in Real Time</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="540" height="520" rx="14" fill="rgba(30, 41, 59, 0.85)" stroke="#ef4444" stroke-width="2"/>
    <text x="90" y="270" fill="#ef4444" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Phase 1: Water Intrusion</text>
    <text x="90" y="330" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Rain or seawater enters micro-crack</text>
    <text x="90" y="380" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Water reaches exposed lime clast</text>
    <text x="90" y="430" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Calcium dissolves rapidly into solution</text>
    <text x="90" y="480" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Forms super-saturated Ca²⁺ liquid</text>

    <rect x="640" y="210" width="540" height="520" rx="14" fill="rgba(30, 41, 59, 0.85)" stroke="#22c55e" stroke-width="2"/>
    <text x="670" y="270" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Phase 2: Recrystallization</text>
    <text x="670" y="330" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Calcium reacts with atmospheric CO₂</text>
    <text x="670" y="380" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Precipitates into Calcium Carbonate</text>
    <text x="670" y="430" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="bold">• Grows solid rock-hard calcite crystals</text>
    <text x="670" y="490" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="20">• Micro-crack is 100% sealed shut!</text>
  `;
  await makeBoardScene(scene5Svg, path.join(OUTPUT_DIR, 'concrete_scene_5.jpg'));

  // SCENE 6: The Ocean Supercharge (Submerged Tobermorite crystals)
  console.log('Rendering Scene 6...');
  const scene6Svg = `
    <text x="60" y="80" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">MARINE ENGINEERING</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">The Ocean Supercharge: Tobermorite Armor</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="1120" height="520" rx="16" fill="rgba(15, 23, 42, 0.95)" stroke="#22c55e" stroke-width="2.5"/>
    <text x="100" y="280" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold">SEAWATER ACTS AS A HEALING ACCELERATOR</text>

    <text x="100" y="360" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Pozzolana volcanic ash contains high aluminum and silica.</text>
    <text x="100" y="430" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Alkaline seawater percolates through the porous breakwater piers.</text>
    <text x="100" y="500" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Triggers growth of rare "Aluminous Tobermorite" mineral crystals.</text>
    <text x="100" y="570" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• These plate-like crystals interlock like microscopic chainmail armor.</text>
    <text x="100" y="640" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">➔ The longer it sits in ocean waves, the harder it becomes!</text>
  `;
  await makeBoardScene(scene6Svg, path.join(OUTPUT_DIR, 'concrete_scene_6.jpg'));

  // SCENE 7: The Pantheon Proof
  console.log('Rendering Scene 7...');
  const scene7Svg = `
    <text x="60" y="80" fill="#f59e0b" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">ARCHITECTURAL WONDER</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">The Pantheon: 1,900 Years of Proof</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="1120" height="520" rx="16" fill="rgba(15, 23, 42, 0.95)" stroke="#f59e0b" stroke-width="2.5"/>
    <text x="100" y="280" fill="#f59e0b" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold">ROME'S RECORD-HOLDING CONCRETE DOME</text>

    <text x="100" y="360" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Built in 125 AD under Emperor Hadrian.</text>
    <text x="100" y="430" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• 43.3-meter (142 ft) span: Still the world's largest unreinforced dome.</text>
    <text x="100" y="500" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Contains ZERO steel rebar: avoids rust expansion that destroys modern domes.</text>
    <text x="100" y="570" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Internal lime clasts have healed thousands of seismic micro-fractures.</text>
    <text x="100" y="640" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">➔ Survived earthquakes, fires, and 19 centuries without collapse.</text>
  `;
  await makeBoardScene(scene7Svg, path.join(OUTPUT_DIR, 'concrete_scene_7.jpg'));

  // SCENE 8: The Modern Revolution
  console.log('Rendering Scene 8...');
  const scene8Svg = `
    <text x="60" y="80" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="2">THE GREEN REVOLUTION</text>
    <text x="60" y="140" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="bold">Modern Engineering Goes Roman</text>
    <line x1="60" y1="170" x2="1180" y2="170" stroke="#334155" stroke-width="2"/>

    <rect x="60" y="210" width="1120" height="520" rx="16" fill="rgba(15, 23, 42, 0.95)" stroke="#38bdf8" stroke-width="2.5"/>
    <text x="100" y="280" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold">HOW 2,000-YEAR-OLD STONE SOLVES TODAY'S CRISIS</text>

    <text x="100" y="360" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Concrete production creates ~8% of total global greenhouse emissions.</text>
    <text x="100" y="430" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Constant demolition and rebuilding costs world economies $100s of billions.</text>
    <text x="100" y="500" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Adopting Roman hot-mixing doubles or triples infrastructure lifespan.</text>
    <text x="100" y="570" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">• Self-healing seawalls and bridges protect coastal cities from rising tides.</text>
    <text x="100" y="640" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">➔ The ancient past holds the blueprint for our sustainable future.</text>
  `;
  await makeBoardScene(scene8Svg, path.join(OUTPUT_DIR, 'concrete_scene_8.jpg'));

  // SCENE 9: Wrap-Up & Subscribe
  console.log('Rendering Scene 9...');
  const scene9Svg = `
    <svg width="1920" height="1080" viewBox="0 0 1920 1080" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="outroGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="rgba(15, 23, 42, 0.95)"/>
          <stop offset="100%" stop-color="rgba(15, 23, 42, 0.5)"/>
        </linearGradient>
      </defs>
      <rect x="60" y="40" width="1800" height="150" rx="16" fill="url(#outroGrad)" stroke="#38bdf8" stroke-width="3"/>
      <text x="100" y="90" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" letter-spacing="3">BUNNYTALES STUDIO • JOIN THE EXPEDITION</text>
      <text x="100" y="145" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="40" font-weight="bold">WHAT ANCIENT TECH SHOULD WE EXPLORE NEXT?</text>

      <rect x="760" y="320" width="1100" height="380" rx="16" fill="rgba(15, 23, 42, 0.92)" stroke="#22c55e" stroke-width="3"/>
      <text x="800" y="385" fill="#22c55e" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" font-weight="bold">BECOME A FELLOW EXPLORER!</text>

      <text x="800" y="455" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="24">🔔 Subscribe &amp; Ring the Bell for Weekly Deep Dives</text>
      <text x="800" y="525" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="24">💬 Would you live in a self-healing concrete house?</text>
      <text x="800" y="595" fill="#38bdf8" font-family="DejaVu Sans, Arial, sans-serif" font-size="24">✨ New Animated Mysteries Every Wednesday &amp; Sunday</text>
      <text x="800" y="660" fill="#f59e0b" font-family="DejaVu Sans, Arial, sans-serif" font-size="22">Share your thoughts with Bunny in the comments below! 👇</text>
    </svg>
  `;
  await sharp(scene9_1080)
    .composite([{ input: Buffer.from(scene9Svg), top: 0, left: 0 }])
    .jpeg({ quality: 95 })
    .toFile(path.join(OUTPUT_DIR, 'concrete_scene_9.jpg'));

  console.log('\n🎉 SUCCESS! All 10 high-resolution visual scenes generated in data/assets/!');
}

createScenes().catch(console.error);

