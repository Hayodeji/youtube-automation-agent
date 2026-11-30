const fs = require('fs');
const path = require('path');
const axios = require('axios');
const dotenv = require('dotenv');
const { spawnSync } = require('child_process');
const { getFFmpegPath } = require('../utils/ffmpeg');

dotenv.config({ override: true });

const FFMPEG = getFFmpegPath();
const API_KEY = process.env.ELEVENLABS_API_KEY;
const VOICE_ID = process.env.ELEVENLABS_VOICE_ID || 'JBFqnCBsd6RMkjVDRZzb';
const MODEL_ID = 'eleven_turbo_v2_5';
const PROD_ID = 'prod_episode3_roman_concrete';
const AUDIO_DIR = path.resolve(`data/audio/scenes/${PROD_ID}`);

fs.mkdirSync(AUDIO_DIR, { recursive: true });

const SCRIPT_PATH = path.resolve('scratch/episode_3_script.json');
const scenes = JSON.parse(fs.readFileSync(SCRIPT_PATH, 'utf8'));

function formatSrtTimestamp(seconds) {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function groupWordsIntoSubtitles(words, sceneOffsetSeconds) {
  const subtitles = [];
  let currentGroup = [];
  let currentLength = 0;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const endsWithPunctuation = /[.!?:;—,]$/.test(w.word);
    currentGroup.push(w);
    currentLength += w.word.length + 1;

    const shouldSplit = (endsWithPunctuation && currentGroup.length >= 2) ||
                        (currentLength >= 28) ||
                        (currentGroup.length >= 5) ||
                        (i === words.length - 1);

    if (shouldSplit && currentGroup.length > 0) {
      const phraseText = currentGroup.map(item => item.word).join(' ');
      const start = currentGroup[0].start + sceneOffsetSeconds;
      const end = currentGroup[currentGroup.length - 1].end + sceneOffsetSeconds;
      subtitles.push({
        text: phraseText,
        start,
        end: Math.max(end, start + 0.5)
      });
      currentGroup = [];
      currentLength = 0;
    }
  }

  for (let i = 0; i < subtitles.length - 1; i++) {
    if (subtitles[i + 1].start - subtitles[i].end < 0.2 && subtitles[i + 1].start > subtitles[i].end) {
      subtitles[i].end = subtitles[i + 1].start;
    }
  }

  return subtitles;
}

function getAudioDuration(filePath) {
  const res = spawnSync(FFMPEG, ['-i', filePath], { encoding: 'utf8' });
  const match = (res.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
  if (match) {
    return parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseFloat(match[3]);
  }
  return 15.0;
}

async function main() {
  console.log(`Starting narration generation with timestamps for ${scenes.length} scenes...`);
  const results = [];
  let totalVideoDuration = 0;
  const allSubtitles = [];

  for (const scene of scenes) {
    console.log(`\nGenerating Scene ${scene.index}: "${scene.label}"...`);
    const outputPath = path.join(AUDIO_DIR, `scene_${scene.index}.mp3`);
    const timestampJsonPath = path.join(AUDIO_DIR, `scene_${scene.index}_alignment.json`);

    let alignment;
    if (fs.existsSync(outputPath) && fs.existsSync(timestampJsonPath)) {
      console.log(`Using cached audio: ${outputPath}`);
      alignment = JSON.parse(fs.readFileSync(timestampJsonPath, 'utf8'));
    } else {
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/with-timestamps`;
      const res = await axios.post(url, {
        text: scene.text,
        model_id: MODEL_ID,
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.8,
          style: 0.18,
          use_speaker_boost: true
        }
      }, {
        headers: {
          'xi-api-key': API_KEY,
          'Content-Type': 'application/json'
        }
      });

      const audioBuffer = Buffer.from(res.data.audio_base64, 'base64');
      fs.writeFileSync(outputPath, audioBuffer);
      fs.writeFileSync(timestampJsonPath, JSON.stringify(res.data.alignment, null, 2));
      alignment = res.data.alignment;
    }

    const duration = getAudioDuration(outputPath);

    // Extract word-level timestamps
    const chars = alignment.characters;
    const starts = alignment.character_start_times_seconds;
    const ends = alignment.character_end_times_seconds;
    const words = [];
    let currentWord = '';
    let wordStart = null;
    let wordEnd = null;

    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      if (/\S/.test(c)) {
        if (wordStart === null) wordStart = starts[i];
        wordEnd = ends[i];
        currentWord += c;
      } else if (currentWord) {
        words.push({ word: currentWord, start: wordStart, end: wordEnd });
        currentWord = '';
        wordStart = null;
      }
    }
    if (currentWord) {
      words.push({ word: currentWord, start: wordStart, end: wordEnd });
    }

    const sceneSubtitles = groupWordsIntoSubtitles(words, totalVideoDuration);
    allSubtitles.push(...sceneSubtitles);

    results.push({
      index: scene.index,
      label: scene.label,
      duration,
      audioPath: outputPath,
      alignmentPath: timestampJsonPath,
      wordsCount: words.length,
      subtitlesCount: sceneSubtitles.length
    });

    totalVideoDuration += duration;
    console.log(`Scene ${scene.index} duration: ${duration.toFixed(2)}s, words: ${words.length}`);
  }

  // Build combined narration audio
  const concatListPath = path.join(AUDIO_DIR, 'concat_list.txt');
  fs.writeFileSync(concatListPath, results.map(r => `file '${r.audioPath}'`).join('\n'));
  const masterAudioPath = path.join(AUDIO_DIR, 'episode_3_master_narration.mp3');
  spawnSync(FFMPEG, ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath, '-c', 'copy', masterAudioPath]);

  // Build Master SRT
  const masterSrtPath = path.resolve('data/captions/prod_episode3_precision.srt');
  fs.mkdirSync(path.dirname(masterSrtPath), { recursive: true });
  let srtContent = '';
  allSubtitles.forEach((sub, i) => {
    srtContent += `${i + 1}\n${formatSrtTimestamp(sub.start)} --> ${formatSrtTimestamp(sub.end)}\n${sub.text}\n\n`;
  });
  fs.writeFileSync(masterSrtPath, srtContent);

  const manifest = {
    productionId: PROD_ID,
    totalDuration: totalVideoDuration,
    scenes: results,
    masterAudio: masterAudioPath,
    masterSrt: masterSrtPath
  };
  fs.writeFileSync(path.join(AUDIO_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));

  console.log(`\n🎉 Narration Generation Complete!`);
  console.log(`- Total Duration: ${(totalVideoDuration / 60).toFixed(2)} minutes (${totalVideoDuration.toFixed(2)}s)`);
  console.log(`- Total Subtitle Cues: ${allSubtitles.length}`);
  console.log(`- Master Audio: ${masterAudioPath}`);
  console.log(`- Master SRT: ${masterSrtPath}`);
}

main().catch(err => {
  console.error('Narration generation failed:', err.response?.data || err.message);
  process.exit(1);
});

