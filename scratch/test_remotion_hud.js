const path = require('path');
const fs = require('fs');
const { CaptionAlignmentService } = require('../utils/caption-alignment-service');
const { RemotionRendererService } = require('../utils/remotion-renderer');

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.resolve('data/shorts/short_voyager1/narration_manifest.json'), 'utf8'));
  const script = JSON.parse(fs.readFileSync(path.resolve('scratch/voyager1_short_script.json'), 'utf8'));
  const aligner = new CaptionAlignmentService();
  const renderer = new RemotionRendererService();

  const calloutsByIdx = [
    [{ label: 'Voyager 1', style: 'bracket-pointer', anchor: { x: 0.52, y: 0.34 }, labelPos: { x: 0.68, y: 0.22 }, triggerWord: 'spacecraft' }],
    [{ label: 'Earth', endLabel: 'Voyager 1', style: 'connector', anchor: { x: 0.28, y: 0.56 }, labelPos: { x: 0.72, y: 0.30 }, triggerWord: 'radio' }],
    [{ label: 'RTG Power Core', style: 'bracket-pointer', anchor: { x: 0.45, y: 0.48 }, labelPos: { x: 0.66, y: 0.26 }, triggerWord: 'plutonium' }],
    [{ label: 'Golden Record', style: 'bracket-pointer', anchor: { x: 0.50, y: 0.42 }, labelPos: { x: 0.35, y: 0.22 }, triggerWord: 'Golden' }]
  ];

  // Test with 2 scenes (~19s) or all 4 scenes so we verify full crossfade + HUD callouts + kinetic captions
  const scenes = [];
  for (let i = 0; i < manifest.length; i++) {
    const item = manifest[i];
    const text = script[i]?.text || '';
    const aligned = await aligner.alignSceneWords({
      audioPath: item.audioPath,
      scriptText: text,
      duration: item.duration
    });
    scenes.push({
      id: `voyager_scene_${i}`,
      label: item.label,
      duration: item.duration,
      assetType: 'image',
      assetPath: path.resolve(`data/shorts/short_voyager1/assets/scene_${i}.jpg`),
      words: aligned.words,
      callouts: calloutsByIdx[i] || []
    });
  }

  // Merge audio into master wav/mp3 for Remotion render check (or reuse audio/scene_0.mp3)
  const { runFFmpeg } = require('../utils/ffmpeg');
  const masterAudio = path.resolve('data/shorts/short_voyager1/voyager1_remotion_audio.m4a');
  const inputs = manifest.flatMap(m => ['-i', m.audioPath]);
  const filters = manifest.map((m, i) => `[${i}:a]aresample=48000,atrim=duration=${m.duration.toFixed(2)},asetpts=PTS-STARTPTS[a${i}]`).join(';')
    + `;${manifest.map((_, i) => `[a${i}]`).join('')}concat=n=${manifest.length}:v=0:a=1[aout]`;
  await runFFmpeg(['-y', ...inputs, '-filter_complex', filters, '-map', '[aout]', '-c:a', 'aac', masterAudio]);

  const outPath = path.resolve('data/shorts/short_voyager1/voyager1_remotion_HUD_PREVIEW.mp4');
  await renderer.renderVideo({
    scenes,
    audioPath: masterAudio,
    outputPath: outPath,
    aspectRatio: '9:16',
    fadeSeconds: 0.4
  });

  const stat = fs.statSync(outPath);
  console.log('REMOTION_HUD_PREVIEW_OK:', outPath, (stat.size / 1024 / 1024).toFixed(2) + 'MB');
}

main().catch(err => {
  console.error('REMOTION_TEST_FAILED:', err);
  process.exit(1);
});

