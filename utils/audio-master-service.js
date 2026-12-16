const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { getFFmpegPath, runFFmpeg } = require('./ffmpeg');
const { Logger } = require('./logger');
const { runPythonScript } = require('./python-env');

const VALID_SFX = new Set([
  'whoosh', 'pop', 'click', 'keystroke', 'marker', 'riser',
  'sub_drop', 'chime', 'radar_ping', 'paper_flip', 'data_tick',
  'glitch', 'shutter', 'stamp'
]);

const BGM_STYLES = new Set([
  'editorial_pulse', 'minimal_pad', 'cyber_grid', 'docu_drone', 'bento_warm', 'finance_drive', 'none'
]);

class AudioMasterService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('AudioMaster');
    this.mixScriptPath = options.mixScriptPath || path.join(__dirname, 'audio', 'mix_master.py');
    this.ttsScriptPath = options.ttsScriptPath || path.join(__dirname, 'audio', 'tts_align.py');
  }

  /**
   * Build deterministic Foley event markers across scene boundaries and micro-beats.
   */
  buildTimelineFoleyEvents(preparedScenes = [], fadeSeconds = 0.4) {
    const fps = 30;
    const fadeFrames = Math.round((fadeSeconds || 0) * fps);
    const events = [];
    let cursorFrames = 0;

    for (let i = 0; i < preparedScenes.length; i++) {
      const scene = preparedScenes[i];
      const durFrames = Math.max(15, Math.round((scene.duration || 5) * fps));
      const fromFrame = i === 0 ? 0 : Math.max(0, cursorFrames - fadeFrames);
      const sceneStartSec = fromFrame / fps;

      if (i === 0) {
        events.push({ t: 0.08, sfx: scene.sfx || 'stamp', gain: 0.42, pan: 0 });
      } else {
        const sfx = VALID_SFX.has(scene.sfx) ? scene.sfx : (i % 2 === 0 ? 'whoosh' : 'paper_flip');
        events.push({ t: Number(sceneStartSec.toFixed(3)), sfx, gain: 0.40, pan: i % 2 === 0 ? -0.15 : 0.15 });
      }

      if (Array.isArray(scene.beatTimings) && scene.beatTimings.length > 1) {
        for (let b = 1; b < scene.beatTimings.length; b++) {
          const beatT = sceneStartSec + Number(scene.beatTimings[b].startSec || 0);
          if (Number.isFinite(beatT) && beatT > sceneStartSec + 0.3) {
            const beatSfx = VALID_SFX.has(scene.beatSfx?.[b])
              ? scene.beatSfx[b]
              : (b % 3 === 0 ? 'marker' : 'pop');
            events.push({
              t: Number(beatT.toFixed(3)),
              sfx: beatSfx,
              gain: beatSfx === 'marker' ? 0.36 : 0.28,
              pan: b % 2 === 0 ? -0.1 : 0.1
            });
          }
        }
      }

      cursorFrames = fromFrame + durFrames;
    }

    return events;
  }

  /**
   * Mix voice WAV with subtle sidechain-ducked procedural BGM, Foley SFX, and -14 LUFS loudness normalization.
   * Falls back to FFmpeg EBU R128 loudnorm on pure voiceover if Python DSP is unavailable.
   */
  async masterMix({
    voiceWavPath,
    outWavPath,
    durationSec,
    bgmStyle = 'editorial_pulse',
    bgmGain = 0.16,
    events = []
  }) {
    const resolvedBgm = BGM_STYLES.has(bgmStyle) ? bgmStyle : 'editorial_pulse';
    await fsp.mkdir(path.dirname(outWavPath), { recursive: true });
    const eventsJsonPath = `${outWavPath}.events.json`;
    await fsp.writeFile(eventsJsonPath, JSON.stringify(events || []));

    try {
      const { stdout } = await runPythonScript(this.mixScriptPath, [
        '--duration', String(Number(durationSec || 10).toFixed(3)),
        '--bgm', resolvedBgm,
        '--bgm-gain', String(bgmGain),
        '--events-json', eventsJsonPath,
        ...(voiceWavPath && fs.existsSync(voiceWavPath) ? ['--voice', voiceWavPath] : []),
        '--ffmpeg-bin', getFFmpegPath(),
        '--out', outWavPath
      ]);
      const parsed = JSON.parse(String(stdout || '{}').trim().split('\n').pop() || '{}');
      if (parsed.ok && fs.existsSync(outWavPath)) {
        this.logger.info(`Mastered audio (${resolvedBgm}, ${parsed.sfxCount || 0} Foley cues, -14 LUFS)`);
        return parsed;
      }
      throw new Error('Python mix_master returned unexpected output');
    } catch (pyErr) {
      this.logger.warn(`Python DSP mix unavailable (${pyErr.message}); applying FFmpeg -14 LUFS loudnorm fallback...`);
      if (voiceWavPath && fs.existsSync(voiceWavPath)) {
        await runFFmpeg([
          '-y', '-i', voiceWavPath,
          '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
          '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
          outWavPath
        ]);
        return { ok: true, bgm: 'none', sfxCount: 0, fallback: 'ffmpeg-loudnorm', out: outWavPath };
      }
      throw pyErr;
    } finally {
      await fsp.unlink(eventsJsonPath).catch(() => {});
    }
  }

  /**
   * Free zero-key neural edge-tts voice synthesis with native WordBoundary timing alignment.
   */
  async synthesizeEdgeTts({ text, outAudioPath, outJsonPath = null, outSrtPath = null, lang = 'en', voice = null, rate = '+0%' }) {
    const textPath = `${outAudioPath}.script.txt`;
    await fsp.mkdir(path.dirname(outAudioPath), { recursive: true });
    await fsp.writeFile(textPath, String(text || '').trim(), 'utf8');
    try {
      const args = [
        '--script-file', textPath,
        '--lang', lang,
        '--rate', rate,
        '--ffmpeg-bin', getFFmpegPath(),
        '--out-audio', outAudioPath
      ];
      if (voice) args.push('--voice', voice);
      if (outJsonPath) args.push('--out-json', outJsonPath);
      if (outSrtPath) args.push('--out-srt', outSrtPath);
      const { stdout } = await runPythonScript(this.ttsScriptPath, args, { timeout: 120000 });
      return JSON.parse(String(stdout || '{}').trim().split('\n').pop() || '{}');
    } finally {
      await fsp.unlink(textPath).catch(() => {});
    }
  }
}

module.exports = {
  AudioMasterService,
  VALID_SFX,
  BGM_STYLES
};

