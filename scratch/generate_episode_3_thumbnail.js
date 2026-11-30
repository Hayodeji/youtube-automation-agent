const sharp = require('sharp');
const path = require('path');
const fs = require('fs').promises;

const SOURCE_IMAGE = path.resolve('data/scene-assets/prod_1795219223739_9qv1ks9fhh_pqfac4enb4l/bunny_scene_4.jpg');
const OUTPUT_THUMB = path.resolve('data/assets/thumbnail_roman_concrete_episode3.jpg');

async function createThumbnail() {
  console.log('Generating high-CTR custom thumbnail for Episode 3...');

  const baseImage = await sharp(SOURCE_IMAGE)
    .resize(1280, 720, { fit: 'cover', position: 'center' })
    .toBuffer();

  const svgOverlay = `
    <svg width="1280" height="720" viewBox="0 0 1280 720" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="thumbGrad" x1="0%" y1="0%" x2="70%" y2="0%">
          <stop offset="0%" stop-color="rgba(2, 6, 23, 0.95)"/>
          <stop offset="60%" stop-color="rgba(15, 23, 42, 0.75)"/>
          <stop offset="100%" stop-color="rgba(15, 23, 42, 0.0)"/>
        </linearGradient>
        <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="4" dy="6" stdDeviation="6" flood-color="#000000" flood-opacity="0.95"/>
        </filter>
      </defs>

      <!-- Left Backdrop Gradient for Text Readability -->
      <rect x="0" y="0" width="850" height="720" fill="url(#thumbGrad)"/>

      <!-- Channel Pill -->
      <rect x="50" y="50" width="310" height="52" rx="10" fill="#0284c7" filter="url(#shadow)"/>
      <text x="75" y="85" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-size="22" font-weight="900" letter-spacing="3">BUNNYTALES STUDIO</text>

      <!-- Main Curiosity Gap Headline -->
      <text x="50" y="210" fill="#facc15" font-family="Arial, Helvetica, sans-serif" font-size="82" font-weight="900" filter="url(#shadow)">IT HEALS</text>
      <text x="50" y="295" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-size="82" font-weight="900" filter="url(#shadow)">ITSELF?!</text>

      <!-- Subtitle badge -->
      <rect x="50" y="345" width="460" height="62" rx="12" fill="#ef4444" filter="url(#shadow)"/>
      <text x="75" y="386" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-size="28" font-weight="900" letter-spacing="1">2,000-YEAR SECRET SOLVED</text>

      <!-- Feature Bullets -->
      <rect x="50" y="445" width="480" height="210" rx="14" fill="rgba(15, 23, 42, 0.9)" stroke="#38bdf8" stroke-width="2.5" filter="url(#shadow)"/>
      <text x="80" y="495" fill="#22c55e" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="bold">✓ No Steel Rebar Needed</text>
      <text x="80" y="545" fill="#38bdf8" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="bold">✓ Gets Stronger In Seawater</text>
      <text x="80" y="595" fill="#f59e0b" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="bold">✓ The 2023 MIT Hot-Mix Discovery</text>
    </svg>
  `;

  await sharp(baseImage)
    .composite([{ input: Buffer.from(svgOverlay), top: 0, left: 0 }])
    .jpeg({ quality: 95 })
    .toFile(OUTPUT_THUMB);

  console.log(`✅ Thumbnail generated successfully: ${OUTPUT_THUMB}`);
}

createThumbnail().catch(console.error);

