const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const os = require('os');
const { runFFmpeg } = require('./ffmpeg');
const { Logger } = require('./logger');

class CaptionAlignmentService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('CaptionAlignment');
    this.whisperDir = options.whisperDir || process.env.WHISPER_DIR || path.join(__dirname, '..', 'data', 'whisper');
    this.whisperModel = options.whisperModel || process.env.WHISPER_MODEL || 'tiny.en';
  }

  async alignSceneWords({ audioPath, scriptText = '', duration = 5, alignmentJsonPath = null } = {}) {
    // 1. Prefer saved character-level alignment JSON if present (e.g. ElevenLabs alignment)
    if (alignmentJsonPath && fs.existsSync(alignmentJsonPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(alignmentJsonPath, 'utf8'));
        const words = this.wordsFromCharAlignment(raw);
        if (words.length) return { source: 'character-alignment', words };
      } catch (_error) { /* fall through */ }
    }

    // 2. Use local Whisper.cpp if installed (or if AUTO_DOWNLOAD_WHISPER=true)
    if (audioPath && fs.existsSync(audioPath) && !String(audioPath).endsWith('.info')) {
      const whisperWords = await this.tryWhisperAlignment(audioPath);
      if (whisperWords.length) {
        const reconciled = scriptText.trim()
          ? this.reconcileScriptWords(scriptText, whisperWords, Number(duration) || whisperWords[whisperWords.length - 1].end || 5)
          : whisperWords;
        return { source: 'whisper', words: reconciled };
      }
    }

    // 3. Deterministic punctuation + character-weighted word timing fallback
    return {
      source: 'weighted',
      words: this.weightedWordTimestamps(scriptText, Number(duration) || 5)
    };
  }

  wordsFromCharAlignment(alignment) {
    const chars = alignment?.characters;
    const starts = alignment?.character_start_times_seconds;
    const ends = alignment?.character_end_times_seconds;
    if (!Array.isArray(chars) || !Array.isArray(starts) || !Array.isArray(ends)) return [];

    const words = [];
    let word = '';
    let wordStart = null;
    let wordEnd = null;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (/\S/.test(ch)) {
        if (wordStart === null) wordStart = Number(starts[i] || 0);
        wordEnd = Number(ends[i] || wordStart + 0.1);
        word += ch;
      } else if (word) {
        words.push({ word, start: wordStart, end: Math.max(wordEnd, wordStart + 0.08) });
        word = '';
        wordStart = null;
        wordEnd = null;
      }
    }
    if (word) words.push({ word, start: wordStart, end: Math.max(wordEnd, wordStart + 0.08) });
    return words;
  }

  async hasWhisperReady() {
    const modelFile = path.join(this.whisperDir, `ggml-${this.whisperModel}.bin`);
    const binaryPaths = [
      path.join(this.whisperDir, 'main'),
      path.join(this.whisperDir, 'build', 'bin', 'whisper-cli'),
      path.join(this.whisperDir, 'whisper-cli')
    ];
    if (!fs.existsSync(modelFile)) return false;
    return binaryPaths.some(p => fs.existsSync(p));
  }

  async tryWhisperAlignment(audioPath) {
    try {
      const autoInstall = process.env.AUTO_DOWNLOAD_WHISPER === 'true';
      const ready = await this.hasWhisperReady();
      if (!ready && !autoInstall) return [];

      const whisperPkg = require('@remotion/install-whisper-cpp');
      await fsp.mkdir(this.whisperDir, { recursive: true });

      if (!ready && autoInstall) {
        this.logger.info(`Installing whisper.cpp + ${this.whisperModel} into ${this.whisperDir}...`);
        await whisperPkg.installWhisperCpp({ to: this.whisperDir, version: '1.5.5' });
        await whisperPkg.downloadWhisperModel({ model: this.whisperModel, folder: this.whisperDir });
      }

      const wavPath = path.join(os.tmpdir(), `whisper_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.wav`);
      try {
        await runFFmpeg(['-y', '-i', audioPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath]);
        const result = await whisperPkg.transcribe({
          inputPath: wavPath,
          whisperPath: this.whisperDir,
          whisperCppVersion: '1.5.5',
          model: this.whisperModel,
          tokenLevelTimestamps: true
        });
        const { captions } = whisperPkg.toCaptions({ whisperCppOutput: result });
        const rawTokens = (captions || [])
          .map(item => ({
            word: String(item.text || ''),
            start: Number(item.startMs || 0) / 1000,
            end: Math.max((Number(item.endMs || 0) / 1000), (Number(item.startMs || 0) / 1000) + 0.06)
          }))
          .filter(item => item.word.trim().length > 0);
        return this.mergeWhisperTokens(rawTokens);
      } finally {
        await fsp.unlink(wavPath).catch(() => {});
        await fsp.unlink(path.join(process.cwd(), 'tmp.json')).catch(() => {});
      }
    } catch (error) {
      this.logger.warn(`Whisper alignment unavailable, falling back to weighted timings: ${error.message}`);
      return [];
    }
  }

  mergeWhisperTokens(tokens = []) {
    const merged = [];
    for (const tok of tokens) {
      const trimmed = tok.word.trim();
      const prevEndsSentence = merged.length > 0 && /[.!?]$/.test(merged[merged.length - 1].word);
      const isAttachable = /^[.,!?;:'")\]-]+$/.test(trimmed)
        || /^'(s|t|re|ve|ll|d|m)$/i.test(trimmed)
        || /^n't$/i.test(trimmed)
        || (!tok.word.startsWith(' ') && !prevEndsSentence && merged.length > 0 && /^[a-z0-9']+$/i.test(trimmed));
      if (isAttachable && merged.length > 0) {
        const prev = merged[merged.length - 1];
        prev.word += trimmed;
        prev.end = Math.max(prev.end, tok.end);
      } else {
        merged.push({ word: trimmed, start: tok.start, end: tok.end });
      }
    }
    return merged;
  }

  reconcileScriptWords(scriptText = '', asrWords = [], duration = 5) {
    const scriptTokens = String(scriptText || '').trim().split(/\s+/).filter(Boolean);
    if (!scriptTokens.length) return asrWords;
    if (!Array.isArray(asrWords) || !asrWords.length) {
      return this.weightedWordTimestamps(scriptText, duration);
    }

    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const sNorms = scriptTokens.map(norm);
    const aNorms = asrWords.map(w => norm(w.word));

    // Monotonic anchor alignment from true script tokens onto ASR spoken timestamps
    const matched = new Array(scriptTokens.length).fill(null);
    let aCursor = 0;
    for (let sIdx = 0; sIdx < sNorms.length && aCursor < aNorms.length; sIdx++) {
      const sn = sNorms[sIdx];
      if (!sn) continue;
      const maxSearch = Math.min(aNorms.length - 1, aCursor + 6);
      for (let probe = aCursor; probe <= maxSearch; probe++) {
        const an = aNorms[probe];
        if (!an) continue;
        const prefixLen = Math.min(4, Math.min(sn.length, an.length));
        const isMatch = sn === an
          || (prefixLen >= 3 && (sn.startsWith(an.slice(0, prefixLen)) || an.startsWith(sn.slice(0, prefixLen))));
        if (isMatch) {
          matched[sIdx] = { start: Number(asrWords[probe].start), end: Number(asrWords[probe].end) };
          aCursor = probe + 1;
          break;
        }
      }
    }

    const totalEnd = Math.max(
      Number(duration) || 0.5,
      Number(asrWords[asrWords.length - 1]?.end || 0.5)
    );
    const anchors = [{ idx: -1, time: Math.max(0, Number(asrWords[0]?.start || 0)) }];
    for (let i = 0; i < matched.length; i++) {
      if (matched[i]) anchors.push({ idx: i, time: matched[i].start, end: matched[i].end });
    }
    anchors.push({ idx: scriptTokens.length, time: totalEnd, end: totalEnd });

    const out = [];
    for (let a = 0; a < anchors.length - 1; a++) {
      const left = anchors[a];
      const right = anchors[a + 1];
      const spanStart = left.idx >= 0 ? Number(left.end || left.time) : left.time;
      const spanEnd = Math.max(spanStart + 0.05 * Math.max(1, right.idx - left.idx - 1), right.time);
      const gapCount = right.idx - left.idx - 1;
      if (gapCount > 0) {
        const step = (spanEnd - spanStart) / gapCount;
        for (let g = 1; g <= gapCount; g++) {
          const idx = left.idx + g;
          const st = Number((spanStart + (g - 1) * step).toFixed(3));
          const en = Number(Math.max(st + 0.06, spanStart + g * step).toFixed(3));
          out[idx] = { word: scriptTokens[idx], start: st, end: en };
        }
      }
      if (right.idx < scriptTokens.length) {
        const st = Number(right.time.toFixed(3));
        const en = Number(Math.max(st + 0.06, right.end || st + 0.12).toFixed(3));
        out[right.idx] = { word: scriptTokens[right.idx], start: st, end: en };
      }
    }
    return out;
  }

  weightedWordTimestamps(text = '', duration = 5) {
    const rawWords = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (!rawWords.length) return [];

    const totalDur = Math.max(0.5, Number(duration) || 5);
    const weights = rawWords.map(w => {
      const base = Math.max(2, w.replace(/[^a-zA-Z0-9]/g, '').length);
      const pause = /[.!?]$/.test(w) ? 5 : /[,;:—-]$/.test(w) ? 2.5 : 0;
      return base + pause;
    });
    const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;

    let cursor = 0;
    return rawWords.map((word, index) => {
      const span = (weights[index] / totalWeight) * totalDur;
      const start = Number(cursor.toFixed(3));
      const end = Number(Math.min(totalDur, cursor + span).toFixed(3));
      cursor += span;
      return { word, start, end: Math.max(end, Number((start + 0.08).toFixed(3))) };
    });
  }

  alignBeatTimings({ beatTexts = [], words = [], duration = 5 } = {}) {
    const cleanBeats = (Array.isArray(beatTexts) ? beatTexts : [])
      .map(t => String(t || '').trim())
      .filter(Boolean);
    const totalDur = Math.max(0.5, Number(duration) || 5);
    if (cleanBeats.length <= 1) {
      return cleanBeats.length ? [{ startSec: 0, endSec: totalDur }] : [];
    }

    const tokenCounts = cleanBeats.map(t => Math.max(1, t.split(/\s+/).filter(Boolean).length));
    const totalTokens = tokenCounts.reduce((s, n) => s + n, 0) || 1;
    const validWords = Array.isArray(words) && words.length >= cleanBeats.length ? words : null;

    const boundaries = [0];
    let cumTokens = 0;
    let prevTime = 0;
    for (let i = 0; i < cleanBeats.length - 1; i++) {
      cumTokens += tokenCounts[i];
      let cutSec;
      if (validWords) {
        const approxWordIdx = Math.min(validWords.length - 1, Math.max(1, Math.round((cumTokens / totalTokens) * validWords.length)));
        const nextFirstWord = (cleanBeats[i + 1].split(/\s+/)[0] || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const expectsComma = /[,;:]$/.test(cleanBeats[i].trim());
        const delimRegex = expectsComma ? /[,;:.!?]$/ : /[.!?]$/;
        let bestIdx = approxWordIdx;
        let foundSentenceStart = false;
        // First look for an exact sentence/clause delimiter + matching next word within ±8 tokens
        for (let offset = 0; offset <= 8 && !foundSentenceStart; offset++) {
          for (const dir of (offset === 0 ? [0] : [-1, 1])) {
            const probe = approxWordIdx + offset * dir;
            if (probe > 0 && probe < validWords.length) {
              const prevEnded = delimRegex.test(String(validWords[probe - 1].word || '').trim());
              const candidate = String(validWords[probe].word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
              if (prevEnded && (!nextFirstWord || candidate.startsWith(nextFirstWord.slice(0, 3)))) {
                bestIdx = probe;
                foundSentenceStart = true;
                break;
              }
            }
          }
        }
        // Second pass: snap to the nearest delimiter within ±8 tokens even if ASR number/word differed
        if (!foundSentenceStart) {
          for (let offset = 0; offset <= 8; offset++) {
            for (const dir of (offset === 0 ? [0] : [-1, 1])) {
              const probe = approxWordIdx + offset * dir;
              if (probe > 0 && probe < validWords.length) {
                if (delimRegex.test(String(validWords[probe - 1].word || '').trim())) {
                  bestIdx = probe;
                  foundSentenceStart = true;
                  break;
                }
              }
            }
            if (foundSentenceStart) break;
          }
        }
        // Final fallback: word prefix match within ±4 tokens
        if (!foundSentenceStart && nextFirstWord.length >= 2) {
          for (let offset = 0; offset <= 4; offset++) {
            for (const dir of (offset === 0 ? [0] : [-1, 1])) {
              const probe = approxWordIdx + offset * dir;
              if (probe > 0 && probe < validWords.length) {
                const candidate = String(validWords[probe].word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                if (candidate.startsWith(nextFirstWord.slice(0, 3))) {
                  bestIdx = probe;
                  offset = 99;
                  break;
                }
              }
            }
          }
        }
        cutSec = Number(validWords[bestIdx]?.start ?? ((cumTokens / totalTokens) * totalDur));
      } else {
        cutSec = (cumTokens / totalTokens) * totalDur;
      }
      const clamped = Math.max(prevTime + 1.2, Math.min(totalDur - (cleanBeats.length - 1 - i) * 1.0, cutSec));
      boundaries.push(Number(clamped.toFixed(3)));
      prevTime = clamped;
    }
    boundaries.push(totalDur);

    return cleanBeats.map((_, i) => ({
      startSec: boundaries[i],
      endSec: Math.max(boundaries[i] + 0.4, boundaries[i + 1])
    }));
  }
}

module.exports = { CaptionAlignmentService };

