const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getFFmpegPath } = require('../utils/ffmpeg');

const FFMPEG = getFFmpegPath();
const PROD_ID = 'prod_episode3_roman_concrete';
const AUDIO_DIR = path.resolve(`data/audio/scenes/${PROD_ID}`);
const ASSETS_DIR = path.resolve('data/assets');
const OUTPUT_DIR = path.resolve('data/videos');
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

async function main() {
  console.log('=== Assembling Episode 3: Roman Concrete ===');
  const manifestPath = path.join(AUDIO_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Manifest not found at ${manifestPath}. Wait for audio generation to complete.`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const scenes = manifest.scenes;
  console.log(`Processing ${scenes.length} scenes (total duration: ${manifest.totalDuration.toFixed(2)}s)...`);

  const segmentFiles = [];

  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    const imagePath = path.join(ASSETS_DIR, `concrete_scene_${i}.jpg`);
    const segPath = path.join(AUDIO_DIR, `scene_${i}_video.mp4`);

    console.log(`Rendering Scene ${i} (${sc.duration.toFixed(2)}s)...`);

    // Subtle Ken Burns zoom: 1.0 to 1.04
    const filter = `[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,zoompan=z='min(zoom+0.0003,1.04)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1920x1080:fps=30[v]`;

    const res = spawnSync(FFMPEG, [
      '-y',
      '-loop', '1',
      '-t', String(sc.duration),
      '-i', imagePath,
      '-i', sc.audioPath,
      '-filter_complex', filter,
      '-map', '[v]',
      '-map', '1:a',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-shortest',
      segPath
    ]);

    if (res.status !== 0) {
      console.error(`Error rendering scene ${i}:`, res.stderr?.toString());
      throw new Error(`Scene ${i} render failed`);
    }

    segmentFiles.push(segPath);
  }

  // Concatenate segments
  console.log('\nConcatenating scene segments...');
  const concatTxt = path.join(AUDIO_DIR, 'video_segments.txt');
  fs.writeFileSync(concatTxt, segmentFiles.map(f => `file '${f}'`).join('\n'));
  const rawConcatPath = path.join(AUDIO_DIR, 'raw_concat.mp4');
  spawnSync(FFMPEG, ['-y', '-f', 'concat', '-safe', '0', '-i', concatTxt, '-c', 'copy', rawConcatPath]);

  // Burn precision subtitles
  console.log('\nBurning precision subtitles...');
  const srtPath = manifest.masterSrt;
  const escapedSrt = srtPath.replace(/\\/g, '/').replace(/:/g, '\\:');
  const subtitleFilter = `subtitles='${escapedSrt}':force_style='FontName=Arial,FontSize=22,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=3.5,Shadow=1,Alignment=2,MarginV=55'`;

  const finalVideoPath = path.join(OUTPUT_DIR, `${PROD_ID}_burned.mp4`);
  const burnRes = spawnSync(FFMPEG, [
    '-y',
    '-i', rawConcatPath,
    '-vf', subtitleFilter,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '19',
    '-c:a', 'copy',
    finalVideoPath
  ]);

  if (burnRes.status !== 0) {
    console.error('Subtitle burning failed:', burnRes.stderr?.toString());
    throw new Error('Subtitle burn failed');
  }

  const stat = fs.statSync(finalVideoPath);
  console.log('\n🎉 SUCCESS! Final Episode 3 Video Rendered:');
  console.log(`- Video Path: ${finalVideoPath}`);
  console.log(`- File Size: ${(stat.size / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`- Total Duration: ${manifest.totalDuration.toFixed(2)}s`);
}

main().catch(console.error);

