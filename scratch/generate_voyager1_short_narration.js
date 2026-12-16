const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { spawnSync } = require('child_process');
const { GoogleGenAI } = require('@google/genai');
const { getFFmpegPath } = require('../utils/ffmpeg');

dotenv.config({ override: true });

const FFMPEG = getFFmpegPath();
const OUT_DIR = path.resolve('data/shorts/short_voyager1');
const AUDIO_DIR = path.join(OUT_DIR, 'audio');
fs.mkdirSync(AUDIO_DIR, { recursive: true });

const scenes = JSON.parse(fs.readFileSync(path.resolve('scratch/voyager1_short_script.json'), 'utf8'));
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
const VOICE = 'Puck';

function getAudioDuration(filePath) {
  const res = spawnSync(FFMPEG, ['-i', filePath], { encoding: 'utf8' });
  const match = (res.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
  return match ? parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseFloat(match[3]) : 8.0;
}

function generateSceneSubtitles(text, duration) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = [];
  let curLen = 0;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const endsWithPunct = /[.!?:;—,]$/.test(w);
    current.push(w);
    curLen += w.length + 1;
    if ((endsWithPunct && current.length >= 2) || curLen >= 24 || current.length >= 4 || i === words.length - 1) {
      chunks.push({
        text: current.join(' '),
        charCount: current.join('').length,
        hasStop: /[.!?]$/.test(w),
        hasComma: /[,;—:]$/.test(w)
      });
      current = [];
      curLen = 0;
    }
  }

  const weights = chunks.map(c => c.charCount + (c.hasStop ? 6 : c.hasComma ? 3 : 0));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const subtitles = [];
  let cursor = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunkDur = (weights[i] / totalWeight) * duration;
    const start = cursor;
    const end = Math.min(duration, cursor + chunkDur);
    subtitles.push({ text: chunks[i].text, start, end: Math.max(end, start + 0.45) });
    cursor += chunkDur;
  }
  return subtitles;
}

async function main() {
  console.log(`=== Generating Voyager 1 Short Narration (Gemini TTS: ${VOICE}) ===`);
  const manifest = [];

  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const outputPath = path.join(AUDIO_DIR, `scene_${scene.index}.mp3`);
    const pcmPath = path.join(AUDIO_DIR, `scene_${scene.index}.pcm`);

    if (fs.existsSync(outputPath)) {
      console.log(`Using cached audio: ${outputPath}`);
    } else {
      let audioData = null;
      let lastErr = null;
      for (const model of MODELS) {
        try {
          console.log(`Scene ${scene.index}: trying ${model}...`);
          const response = await ai.models.generateContent({
            model,
            contents: [{ parts: [{ text: scene.text }] }],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } }
            }
          });
          audioData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
          if (audioData) {
            console.log(`Scene ${scene.index}: generated via ${model}`);
            break;
          }
        } catch (err) {
          console.log(`Model ${model} error: ${err.message?.slice(0, 90)}`);
          lastErr = err;
        }
      }

      if (!audioData) {
        throw new Error(`All Gemini TTS models failed for scene ${scene.index}: ${lastErr?.message}`);
      }

      fs.writeFileSync(pcmPath, Buffer.from(audioData, 'base64'));
      const res = spawnSync(FFMPEG, ['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', pcmPath, '-c:a', 'libmp3lame', '-b:a', '192k', outputPath]);
      if (res.status !== 0) throw new Error(`FFmpeg encode failed: ${res.stderr?.toString()}`);
      fs.unlinkSync(pcmPath);

      if (i < scenes.length - 1) {
        console.log('Sleeping 21s to respect Gemini Free Tier 3 RPM limit...');
        await new Promise(r => setTimeout(r, 21000));
      }
    }

    const duration = getAudioDuration(outputPath);
    const subtitles = generateSceneSubtitles(scene.text, duration);
    manifest.push({ index: scene.index, label: scene.label, audioPath: outputPath, duration, subtitles });
    console.log(`Scene ${scene.index} ready: ${duration.toFixed(2)}s (${subtitles.length} cues)`);
  }

  fs.writeFileSync(path.join(OUT_DIR, 'narration_manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('Saved narration_manifest.json');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});

