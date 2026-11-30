const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { spawnSync } = require('child_process');
const { GoogleGenAI } = require('@google/genai');
const { getFFmpegPath } = require('../utils/ffmpeg');

dotenv.config({ override: true });

const FFMPEG = getFFmpegPath();
const PROD_ID = 'prod_episode3_roman_concrete';
const AUDIO_DIR = path.resolve(`data/audio/scenes/${PROD_ID}`);
fs.mkdirSync(AUDIO_DIR, { recursive: true });

const SCRIPT_PATH = path.resolve('scratch/episode_3_script.json');
const scenes = JSON.parse(fs.readFileSync(SCRIPT_PATH, 'utf8'));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
const VOICE = 'Puck';

function formatSrtTimestamp(seconds) {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function getAudioDuration(filePath) {
  const res = spawnSync(FFMPEG, ['-i', filePath], { encoding: 'utf8' });
  const match = (res.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
  if (match) {
    return parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseFloat(match[3]);
  }
  return 15.0;
}

function generateSceneSubtitles(text, duration, sceneOffset) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = [];
  let curLen = 0;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const endsWithPunct = /[.!?:;—,]$/.test(w);
    current.push(w);
    curLen += w.length + 1;

    const shouldSplit = (endsWithPunct && current.length >= 2) ||
                        (curLen >= 26) ||
                        (current.length >= 5) ||
                        (i === words.length - 1);

    if (shouldSplit && current.length > 0) {
      chunks.push({
        words: current,
        text: current.join(' '),
        charCount: current.join('').length,
        hasStop: /[.!?]$/.test(w),
        hasComma: /[,;—:]$/.test(w)
      });
      current = [];
      curLen = 0;
    }
  }

  // Weight each chunk by characters + punctuation pause
  const weights = chunks.map(c => c.charCount + (c.hasStop ? 8 : c.hasComma ? 4 : 0));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const subtitles = [];
  let cursor = sceneOffset;

  for (let i = 0; i < chunks.length; i++) {
    const chunkDur = (weights[i] / totalWeight) * duration;
    const start = cursor;
    const end = Math.min(sceneOffset + duration, cursor + chunkDur);
    subtitles.push({
      text: chunks[i].text,
      start,
      end: Math.max(end, start + 0.5)
    });
    cursor += chunkDur;
  }

  // Smooth gaps
  for (let i = 0; i < subtitles.length - 1; i++) {
    if (subtitles[i + 1].start - subtitles[i].end < 0.15 && subtitles[i + 1].start > subtitles[i].end) {
      subtitles[i].end = subtitles[i + 1].start;
    }
  }

  return subtitles;
}

async function main() {
  console.log(`=== Generating 10-Scene Narration with Gemini TTS (${VOICE}) ===`);
  const results = [];
  let totalVideoDuration = 0;
  const allSubtitles = [];

  for (const scene of scenes) {
    console.log(`\nGenerating Scene ${scene.index}: "${scene.label}"...`);
    const outputPath = path.join(AUDIO_DIR, `scene_${scene.index}.mp3`);
    const pcmPath = path.join(AUDIO_DIR, `scene_${scene.index}.pcm`);

    if (fs.existsSync(outputPath)) {
      console.log(`Using cached audio: ${outputPath}`);
    } else {
      let audioData = null;
      let lastErr = null;
      for (const model of MODELS) {
        try {
          console.log(`Trying model: ${model}...`);
          const response = await ai.models.generateContent({
            model,
            contents: [{ parts: [{ text: scene.text }] }],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: VOICE }
                }
              }
            }
          });
          audioData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
          if (audioData) {
            console.log(`Audio successfully generated via ${model}`);
            break;
          }
        } catch (err) {
          console.log(`Model ${model} error: ${err.message?.slice(0, 80)}`);
          lastErr = err;
        }
      }

      if (!audioData) {
        throw new Error(`All Gemini TTS models failed for scene ${scene.index}: ${lastErr?.message}`);
      }

      fs.writeFileSync(pcmPath, Buffer.from(audioData, 'base64'));

      // Convert 24kHz raw PCM to high quality MP3
      const ffmpegRes = spawnSync(FFMPEG, [
        '-y',
        '-f', 's16le',
        '-ar', '24000',
        '-ac', '1',
        '-i', pcmPath,
        '-c:a', 'libmp3lame',
        '-b:a', '192k',
        outputPath
      ]);

      if (ffmpegRes.status !== 0) {
        throw new Error(`FFmpeg audio encode failed: ${ffmpegRes.stderr?.toString()}`);
      }
      fs.unlinkSync(pcmPath);
      console.log('Sleeping 21s to respect Gemini Free Tier 3 RPM rate limit...');
      await new Promise(r => setTimeout(r, 21000));
    }

    const duration = getAudioDuration(outputPath);
    const sceneSubs = generateSceneSubtitles(scene.text, duration, totalVideoDuration);
    allSubtitles.push(...sceneSubs);

    results.push({
      index: scene.index,
      label: scene.label,
      duration,
      audioPath: outputPath,
      subtitlesCount: sceneSubs.length
    });

    totalVideoDuration += duration;
    console.log(`Scene ${scene.index} generated: ${duration.toFixed(2)}s (${sceneSubs.length} subtitle cues)`);
  }

  // Concatenate master audio track
  const concatList = path.join(AUDIO_DIR, 'concat_list.txt');
  fs.writeFileSync(concatList, results.map(r => `file '${r.audioPath}'`).join('\n'));
  const masterAudioPath = path.join(AUDIO_DIR, 'episode_3_master_narration.mp3');
  spawnSync(FFMPEG, ['-y', '-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', masterAudioPath]);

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

  console.log(`\n🎉 Narration Complete!`);
  console.log(`- Total Duration: ${(totalVideoDuration / 60).toFixed(2)} minutes (${totalVideoDuration.toFixed(2)}s)`);
  console.log(`- Total Subtitle Cues: ${allSubtitles.length}`);
  console.log(`- Master Audio: ${masterAudioPath}`);
  console.log(`- Master SRT: ${masterSrtPath}`);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
