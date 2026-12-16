const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getFFmpegPath } = require('../utils/ffmpeg');

const FFMPEG = getFFmpegPath();
const OUT_DIR = path.resolve('data/shorts/short_voyager1');
const ASSETS_DIR = path.join(OUT_DIR, 'assets');
const AUDIO_DIR = path.join(OUT_DIR, 'audio');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'narration_manifest.json'), 'utf8'));
const FADE_DUR = 0.4;

function formatAssTimestamp(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const cs = Math.floor((seconds % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

// Cinematic zoom-pan variants (safe expressions only — no 'on' variable for compat)
const ZOOM_STYLES = [
  // Slow zoom in, anchored at bottom-centre
  `scale=iw*2:ih*2,zoompan=z='min(zoom+0.0007,1.08)':x='iw/2-(iw/zoom/2)':y='ih-(ih/zoom)':d=1:s=1080x1920:fps=30`,
  // Slow zoom in, anchored at top-centre (spacecraft angle)
  `scale=iw*2:ih*2,zoompan=z='min(zoom+0.0006,1.07)':x='iw/2-(iw/zoom/2)':y='0':d=1:s=1080x1920:fps=30`,
  // Slow zoom out, anchored at centre (pull-back reveal)
  `scale=iw*2:ih*2,zoompan=z='max(zoom-0.0005,1.04)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30`,
  // Slow zoom in, anchored at centre-right (Golden Record side)
  `scale=iw*2:ih*2,zoompan=z='min(zoom+0.0006,1.07)':x='iw-(iw/zoom)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30`,
];

async function main() {
  console.log('=== Building Voyager 1 Cinematic 9:16 Short ===');

  const segmentFiles = [];
  let totalDuration = 0;
  let assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Sub,Arial,40,&H00FFFFFF,&H000000FF,&H00000000,&H70000000,-1,0,0,0,100,100,1.5,0,1,3.5,1.5,2,80,80,400,1
Style: CTA,Arial,34,&H0000FFFF,&H000000FF,&H00000000,&H88000000,-1,0,0,0,100,100,0,0,3,10,0,1,80,80,330,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  for (let i = 0; i < MANIFEST.length; i++) {
    const scene = MANIFEST[i];
    const imgPath = path.join(ASSETS_DIR, `scene_${scene.index}.jpg`);
    const segPath = path.join(OUT_DIR, `seg_${i}.mp4`);
    const duration = scene.duration;
    const zoom = ZOOM_STYLES[i % ZOOM_STYLES.length];
    // FPS-based frame count for zoompan d param
    const frames = Math.ceil(duration * 30);
    const zoomWithD = zoom.replace(/d=1/g, `d=${frames}`);

    console.log(`\nRendering segment ${i} (${duration.toFixed(2)}s)...`);

    const filter = `[0:v]${zoomWithD}[v]`;

    const res = spawnSync(FFMPEG, [
      '-y',
      '-loop', '1',
      '-t', String(duration + 0.5), // extra tail for xfade overlap
      '-i', imgPath,
      '-i', scene.audioPath,
      '-filter_complex', filter,
      '-map', '[v]',
      '-map', '1:a',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-preset', 'fast',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-shortest',
      segPath
    ], { maxBuffer: 1024 * 1024 * 50 });

    if (res.status !== 0) {
      console.error(`Segment ${i} failed:`, res.stderr?.toString().slice(0, 300));
      throw new Error(`Segment ${i} failed`);
    }

    segmentFiles.push(segPath);

    // Accumulate subtitles at correct timeline position
    for (const sub of scene.subtitles) {
      assContent += `Dialogue: 0,${formatAssTimestamp(totalDuration + sub.start)},${formatAssTimestamp(totalDuration + sub.end)},Sub,,0,0,0,,${sub.text}\n`;
    }
    totalDuration += duration;
    console.log(`Segment ${i} done`);
  }

  // CTA in last 5s
  const ctaStart = totalDuration - 5.0;
  assContent += `Dialogue: 1,${formatAssTimestamp(ctaStart)},${formatAssTimestamp(totalDuration)},CTA,,0,0,0,,👇 Watch the full story below\n`;

  const assPath = path.join(OUT_DIR, 'voyager1_subs.ass');
  fs.writeFileSync(assPath, assContent);
  console.log('\nSubtitles written:', assPath);

  // Crossfade segments with xfade + acrossfade
  console.log('\nMerging segments with 0.4s crossfade...');
  const rawPath = path.join(OUT_DIR, 'voyager1_raw.mp4');

  const inputs = segmentFiles.flatMap(f => ['-i', f]);
  let vFilter = '';
  let aFilter = '';
  let vOffset = 0;
  const durations = MANIFEST.map(s => s.duration);

  for (let i = 0; i < segmentFiles.length - 1; i++) {
    const inV = i === 0 ? `[${i}:v]` : `[vx${i - 1}]`;
    const inA = i === 0 ? `[${i}:a]` : `[ax${i - 1}]`;
    vOffset += durations[i] - FADE_DUR;
    const isLast = i === segmentFiles.length - 2;
    const outV = isLast ? '[vout]' : `[vx${i}]`;
    const outA = isLast ? '[aout]' : `[ax${i}]`;
    vFilter += `${inV}[${i + 1}:v]xfade=transition=fade:duration=${FADE_DUR}:offset=${vOffset.toFixed(3)}${outV};`;
    aFilter += `${inA}[${i + 1}:a]acrossfade=d=${FADE_DUR}${outA};`;
  }

  const xRes = spawnSync(FFMPEG, [
    '-y',
    ...inputs,
    '-filter_complex', vFilter + aFilter,
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', 'fast',
    '-c:a', 'aac',
    '-b:a', '192k',
    rawPath
  ], { maxBuffer: 1024 * 1024 * 100 });

  if (xRes.status !== 0) {
    console.error('Crossfade merge failed:', xRes.stderr?.toString().slice(0, 300));
    throw new Error('Crossfade merge failed');
  }
  console.log('Merged raw video:', rawPath);

  // Burn subtitles
  const finalPath = path.join(OUT_DIR, 'voyager1_short_9x16_PREVIEW.mp4');
  const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');

  const burn = spawnSync(FFMPEG, [
    '-y',
    '-i', rawPath,
    '-vf', `subtitles='${escapedAss}'`,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '19',
    '-c:a', 'copy',
    finalPath
  ], { maxBuffer: 1024 * 1024 * 100 });

  if (burn.status !== 0) {
    console.error('Subtitle burn failed:', burn.stderr?.toString().slice(0, 300));
    throw new Error('Subtitle burn failed');
  }

  const stat = fs.statSync(finalPath);
  console.log('\n🎉 PREVIEW READY:');
  console.log('  Path:', finalPath);
  console.log('  Size:', (stat.size / 1024 / 1024).toFixed(2) + ' MB');
  console.log('  Duration:', totalDuration.toFixed(2) + 's');
  console.log('\n  Open with: xdg-open', finalPath);
}

main().catch(err => {
  console.error('Fatal:', err?.message || err);
  process.exit(1);
});
