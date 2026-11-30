const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getFFmpegPath } = require('../utils/ffmpeg');

const FFMPEG = getFFmpegPath();
const AUDIO_DIR = path.resolve('data/audio/scenes/prod_episode3_roman_concrete');
const ASSETS_DIR = path.resolve('data/assets');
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
  console.log('=== Building Paired 9:16 Short for Episode 3 ===');

  const CUTS = [
    {
      id: 'beat_0',
      sourceAudio: path.join(AUDIO_DIR, 'scene_0.mp3'),
      startSec: 0.0,
      endSec: 9.60,
      badge: 'CONCRETE THAT HEALS ITSELF?!',
      image: path.join(ASSETS_DIR, 'concrete_scene_0.jpg'),
      subtitles: [
        { text: 'MODERN BRIDGES CRUMBLE IN 50 YEARS', start: 0.0, end: 3.5 },
        { text: 'YET ANCIENT ROMAN SEA WALLS', start: 3.5, end: 6.2 },
        { text: 'ARE STRONGER THAN EVER AFTER 2,000 YEARS!', start: 6.2, end: 9.6 }
      ]
    },
    {
      id: 'beat_1',
      sourceAudio: path.join(AUDIO_DIR, 'scene_2.mp3'),
      startSec: 0.0,
      endSec: 7.80,
      badge: 'THE CLUMSY BUILDER MYTH',
      image: path.join(ASSETS_DIR, 'concrete_scene_2.jpg'),
      subtitles: [
        { text: 'FOR CENTURIES, ARCHAEOLOGISTS LAUGHED', start: 0.0, end: 3.6 },
        { text: 'ASSUMING ROMANS WERE JUST SLOPPY MIXERS!', start: 3.6, end: 7.8 }
      ]
    },
    {
      id: 'beat_2',
      sourceAudio: path.join(AUDIO_DIR, 'scene_5.mp3'),
      startSec: 0.0,
      endSec: 11.50,
      badge: 'BOILING QUICKLIME + RAINWATER',
      image: path.join(ASSETS_DIR, 'concrete_scene_5.jpg'),
      subtitles: [
        { text: 'WHEN MICRO-CRACKS FORM AND WATER SEEPS IN', start: 0.0, end: 3.8 },
        { text: 'IT DISSOLVES DORMANT LIME CLASTS', start: 3.8, end: 7.2 },
        { text: 'GROWING CALCITE CRYSTALS THAT GLUE IT SHUT!', start: 7.2, end: 11.5 }
      ]
    },
    {
      id: 'beat_3',
      sourceAudio: path.join(AUDIO_DIR, 'scene_7.mp3'),
      startSec: 0.0,
      endSec: 6.80,
      badge: 'THE PANTHEON SECRET',
      image: path.join(ASSETS_DIR, 'concrete_scene_9.jpg'),
      subtitles: [
        { text: 'JUST LOOK AT ROME’S 2,000-YEAR PANTHEON DOME!', start: 0.0, end: 3.8 },
        { text: 'SURVIVING 19 CENTURIES WITHOUT STEEL REBAR!', start: 3.8, end: 6.8 }
      ]
    }
  ];

  let currentTimeline = 0;
  const audioSlices = [];
  const beatDurations = [];
  const allSubtitles = [];
  const badges = [];

  for (let i = 0; i < CUTS.length; i++) {
    const cut = CUTS[i];
    const duration = cut.endSec - cut.startSec;
    const sliceAudioPath = path.join(OUTPUT_DIR, `${cut.id}_slice.mp3`);

    console.log(`Processing Beat ${i}: ${cut.id} (${duration.toFixed(2)}s)...`);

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

    badges.push({
      text: cut.badge,
      start: currentTimeline,
      end: currentTimeline + duration
    });

    cut.subtitles.forEach(s => {
      allSubtitles.push({
        text: s.text,
        start: s.start + currentTimeline,
        end: s.end + currentTimeline
      });
    });

    currentTimeline += duration;
  }

  console.log(`\nTotal Short Duration: ${currentTimeline.toFixed(2)} seconds`);

  // Build ASS Subtitles
  const assPath = path.join(OUTPUT_DIR, 'short_roman_concrete.ass');
  let assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TopBadge,Arial,42,&H00FFFFFF,&H000000FF,&H00000000,&H85000000,-1,0,0,0,100,100,0,0,3,14,0,8,40,40,260,1
Style: MainDialogue,Arial,52,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,5,2,2,60,60,460,1
Style: LowerLeftCTA,Arial,42,&H0000FFFF,&H000000FF,&H00000000,&HA0000000,-1,0,0,0,100,100,0,0,3,14,0,1,80,60,340,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  badges.forEach(b => {
    assContent += `Dialogue: 0,${formatAssTimestamp(b.start)},${formatAssTimestamp(b.end)},TopBadge,,0,0,0,,${b.text}\n`;
  });

  allSubtitles.forEach(s => {
    assContent += `Dialogue: 1,${formatAssTimestamp(s.start)},${formatAssTimestamp(s.end)},MainDialogue,,0,0,0,,${s.text}\n`;
  });

  const ctaStart = currentTimeline - 6.0;
  assContent += `Dialogue: 2,${formatAssTimestamp(ctaStart)},${formatAssTimestamp(currentTimeline)},LowerLeftCTA,,0,0,0,,👇 TAP RELATED VIDEO FOR FULL STORY\n`;

  fs.writeFileSync(assPath, assContent);
  console.log(`Generated styled ASS subtitles: ${assPath}`);

  // Build 9:16 Video Segments
  const segmentFiles = [];
  for (let i = 0; i < CUTS.length; i++) {
    const cut = CUTS[i];
    const duration = beatDurations[i];
    const segPath = path.join(OUTPUT_DIR, `${cut.id}_video.mp4`);

    const filter = `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:3[bg];[0:v]scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080,zoompan=z='min(zoom+0.0006,1.06)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1080:fps=30[fg];[bg][fg]overlay=0:420[v]`;

    spawnSync(FFMPEG, [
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

    segmentFiles.push(segPath);
    console.log(`Rendered segment ${i} (${duration.toFixed(2)}s)`);
  }

  // Concatenate segments
  const concatTxt = path.join(OUTPUT_DIR, 'segments_list.txt');
  fs.writeFileSync(concatTxt, segmentFiles.map(f => `file '${f}'`).join('\n'));
  const rawPath = path.join(OUTPUT_DIR, 'short_raw_concat.mp4');
  spawnSync(FFMPEG, ['-y', '-f', 'concat', '-safe', '0', '-i', concatTxt, '-c', 'copy', rawPath]);

  const finalShortPath = path.join(OUTPUT_DIR, 'How_Roman_Concrete_Heals_Short_9x16.mp4');
  const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
  const subtitleFilter = `subtitles='${escapedAss}'`;

  const burn = spawnSync(FFMPEG, [
    '-y',
    '-i', rawPath,
    '-vf', subtitleFilter,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-c:a', 'copy',
    finalShortPath
  ]);

  if (burn.status !== 0) {
    throw new Error(`Burn failed: ${burn.stderr?.toString()}`);
  }

  const stat = fs.statSync(finalShortPath);
  console.log('\n🎉 SUCCESS! Master Vertical 9:16 Short Created:');
  console.log(`- Path: ${finalShortPath}`);
  console.log(`- Size: ${(stat.size / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`- Duration: ${currentTimeline.toFixed(2)}s`);
}

main().catch(console.error);

