const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getFFmpegPath } = require('../utils/ffmpeg');

const FFMPEG = getFFmpegPath();
const AUDIO_DIR = path.resolve('data/audio/scenes/prod_episode3_roman_concrete');
const RAW_ASSETS_DIR = path.resolve('data/scene-assets/prod_1795219223739_9qv1ks9fhh_pqfac4enb4l');
const OUTPUT_DIR = path.resolve('data/shorts/short_roman_concrete');

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function formatAssTimestamp(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const cs = Math.floor((seconds % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

async function main() {
  console.log('=== Building Clean, Uncluttered 9:16 Short (Episode 3) ===');

  // Use the clean raw artwork (WITHOUT the 16:9 landscape banners and bullet boxes)
  const CUTS = [
    {
      id: 'beat_0',
      sourceAudio: path.join(AUDIO_DIR, 'scene_0.mp3'),
      startSec: 0.0,
      endSec: 9.60,
      image: path.join(RAW_ASSETS_DIR, 'bunny_scene_0.jpg'),
      subtitles: [
        { text: 'Modern bridges crumble in 50 years...', start: 0.0, end: 3.5 },
        { text: 'Yet ancient Roman sea walls', start: 3.5, end: 6.2 },
        { text: 'are stronger after 2,000 years!', start: 6.2, end: 9.6 }
      ]
    },
    {
      id: 'beat_1',
      sourceAudio: path.join(AUDIO_DIR, 'scene_2.mp3'),
      startSec: 0.0,
      endSec: 7.80,
      image: path.join(RAW_ASSETS_DIR, 'bunny_scene_4.jpg'),
      subtitles: [
        { text: 'For centuries, experts laughed,', start: 0.0, end: 3.6 },
        { text: 'assuming Romans were sloppy mixers!', start: 3.6, end: 7.8 }
      ]
    },
    {
      id: 'beat_2',
      sourceAudio: path.join(AUDIO_DIR, 'scene_5.mp3'),
      startSec: 0.0,
      endSec: 11.50,
      image: path.join(RAW_ASSETS_DIR, 'bunny_scene_5.jpg'),
      subtitles: [
        { text: 'When micro-cracks form and water seeps in,', start: 0.0, end: 3.8 },
        { text: 'it dissolves dormant lime clasts...', start: 3.8, end: 7.2 },
        { text: 'growing calcite crystals that glue it shut!', start: 7.2, end: 11.5 }
      ]
    },
    {
      id: 'beat_3',
      sourceAudio: path.join(AUDIO_DIR, 'scene_7.mp3'),
      startSec: 0.0,
      endSec: 6.80,
      image: path.join(RAW_ASSETS_DIR, 'bunny_scene_9.jpg'),
      subtitles: [
        { text: "Just look at Rome's Pantheon dome!", start: 0.0, end: 3.5 },
        { text: '19 centuries without steel rebar.', start: 3.5, end: 6.8 }
      ]
    }
  ];

  let currentTimeline = 0;
  const audioSlices = [];
  const beatDurations = [];
  const allSubtitles = [];

  for (let i = 0; i < CUTS.length; i++) {
    const cut = CUTS[i];
    const duration = cut.endSec - cut.startSec;
    const sliceAudioPath = path.join(OUTPUT_DIR, `${cut.id}_clean_slice.mp3`);

    console.log(`Slicing Beat ${i} (${duration.toFixed(2)}s)...`);

    spawnSync(FFMPEG, [
      '-y',
      '-ss', String(cut.startSec),
      '-t', String(duration),
      '-i', cut.sourceAudio,
      '-af', `afade=t=in:ss=0:d=0.04,afade=t=out:st=${(duration - 0.05).toFixed(2)}:d=0.04`,
      '-c:a', 'libmp3lame',
      '-b:a', '192k',
      sliceAudioPath
    ]);

    audioSlices.push(sliceAudioPath);
    beatDurations.push(duration);

    cut.subtitles.forEach(s => {
      allSubtitles.push({
        text: s.text,
        start: s.start + currentTimeline,
        end: s.end + currentTimeline
      });
    });

    currentTimeline += duration;
  }

  console.log(`\nTotal Duration: ${currentTimeline.toFixed(2)}s`);

  // Build sleek ASS Subtitles (Fontsize 36 instead of 52, clean outline, no giant boxes)
  const assPath = path.join(OUTPUT_DIR, 'clean_short.ass');
  let assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: CleanSubtitle,Arial,38,&H00FFFFFF,&H000000FF,&H00000000,&H60000000,-1,0,0,0,100,100,0,0,1,3.5,1.5,2,80,80,420,1
Style: SleekCTA,Arial,34,&H0000FFFF,&H000000FF,&H00000000,&H85000000,-1,0,0,0,100,100,0,0,3,10,0,1,80,60,340,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  allSubtitles.forEach(s => {
    assContent += `Dialogue: 0,${formatAssTimestamp(s.start)},${formatAssTimestamp(s.end)},CleanSubtitle,,0,0,0,,${s.text}\n`;
  });

  const ctaStart = currentTimeline - 6.0;
  assContent += `Dialogue: 1,${formatAssTimestamp(ctaStart)},${formatAssTimestamp(currentTimeline)},SleekCTA,,0,0,0,,👇 Tap below for the full story\n`;

  fs.writeFileSync(assPath, assContent);
  console.log(`Generated clean ASS subtitles: ${assPath}`);

  // Render clean 9:16 video segments focusing on Bunny in the center
  console.log('\nRendering 9:16 vertical segments with centered 3D Bunny...');
  const segmentFiles = [];

  for (let i = 0; i < CUTS.length; i++) {
    const cut = CUTS[i];
    const duration = beatDurations[i];
    const segPath = path.join(OUTPUT_DIR, `${cut.id}_clean_v.mp4`);

    // In 1376x768 raw image:
    // Bunny is typically on the left/center (x: 50 to 700).
    // Background: Blurred ambient fill 1080x1920
    // Foreground: 1080x1350 vertical crop focused on Bunny with gentle zoom
    const filter = `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=28:3[bg];[0:v]scale=-1:1350,crop=1080:1350:0:0,zoompan=z='min(zoom+0.0004,1.05)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1350:fps=30[fg];[bg][fg]overlay=0:285[v]`;

    const res = spawnSync(FFMPEG, [
      '-y',
      '-loop', '1',
      '-t', String(duration),
      '-i', cut.image,
      '-i', audioSlices[i],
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
      console.error(`Render segment ${i} failed:`, res.stderr?.toString());
      throw new Error(`Segment ${i} failed`);
    }

    segmentFiles.push(segPath);
    console.log(`Rendered segment ${i} (${duration.toFixed(2)}s)`);
  }

  // Crossfade segments together using xfade + acrossfade (0.5s dissolve)
  const FADE_DUR = 0.5;
  const rawPath = path.join(OUTPUT_DIR, 'clean_short_raw.mp4');

  if (segmentFiles.length === 1) {
    fs.copyFileSync(segmentFiles[0], rawPath);
  } else {
    // Build a chained xfade filter for video + acrossfade for audio
    // Each segment's effective duration shrinks by FADE_DUR for offset calculation
    const inputs = segmentFiles.flatMap(f => ['-i', f]);
    let vFilter = '';
    let aFilter = '';
    let vOffset = 0;

    for (let i = 0; i < segmentFiles.length - 1; i++) {
      const inV = i === 0 ? `[${i}:v]` : `[vx${i - 1}]`;
      const inA = i === 0 ? `[${i}:a]` : `[ax${i - 1}]`;
      vOffset += beatDurations[i] - FADE_DUR;
      const outV = i === segmentFiles.length - 2 ? '[vout]' : `[vx${i}]`;
      const outA = i === segmentFiles.length - 2 ? '[aout]' : `[ax${i}]`;
      vFilter += `${inV}[${i + 1}:v]xfade=transition=fade:duration=${FADE_DUR}:offset=${vOffset.toFixed(3)}${outV};`;
      aFilter += `${inA}[${i + 1}:a]acrossfade=d=${FADE_DUR}${outA};`;
    }

    const filterComplex = vFilter + aFilter;

    const xRes = spawnSync(FFMPEG, [
      '-y',
      ...inputs,
      '-filter_complex', filterComplex,
      '-map', '[vout]',
      '-map', '[aout]',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '192k',
      rawPath
    ], { maxBuffer: 1024 * 1024 * 50 });

    if (xRes.status !== 0) {
      console.error('xfade concat failed:', xRes.stderr?.toString());
      throw new Error('xfade concat failed');
    }
  }

  // Burn in clean subtitles
  const finalShortPath = path.join(OUTPUT_DIR, 'How_Roman_Concrete_Heals_Short_Clean_9x16.mp4');
  const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
  const subtitleFilter = `subtitles='${escapedAss}'`;

  const burn = spawnSync(FFMPEG, [
    '-y',
    '-i', rawPath,
    '-vf', subtitleFilter,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '19',
    '-c:a', 'copy',
    finalShortPath
  ]);

  if (burn.status !== 0) {
    throw new Error(`Burn failed: ${burn.stderr?.toString()}`);
  }

  const stat = fs.statSync(finalShortPath);
  console.log('\n🎉 SUCCESS! Clean, Well-Proportioned 9:16 Short Created:');
  console.log(`- Path: ${finalShortPath}`);
  console.log(`- Size: ${(stat.size / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`- Duration: ${currentTimeline.toFixed(2)}s`);
}

main().catch(console.error);

