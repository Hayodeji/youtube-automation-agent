const { execFile } = require('child_process');
const fs = require('fs');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

let cachedPath = null;

/**
 * Resolve the FFmpeg binary to use, in order of preference:
 * 1. FFMPEG_PATH environment variable
 * 2. Bundled binary from the optional ffmpeg-static package
 * 3. `ffmpeg` on the system PATH
 */
function getFFmpegPath() {
  if (cachedPath) {
    return cachedPath;
  }

  if (process.env.FFMPEG_PATH) {
    cachedPath = process.env.FFMPEG_PATH;
    return cachedPath;
  }

  try {
    cachedPath = require('ffmpeg-static');
  } catch (error) {
    cachedPath = null;
  }

  cachedPath = cachedPath || 'ffmpeg';
  return cachedPath;
}

async function checkFFmpeg() {
  try {
    await execFileAsync(getFFmpegPath(), ['-version']);
    return true;
  } catch (error) {
    return false;
  }
}

async function runFFmpeg(args) {
  return execFileAsync(getFFmpegPath(), args, { maxBuffer: 32 * 1024 * 1024 });
}

function getFFprobePath() {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  const ffmpegPath = getFFmpegPath();
  if (ffmpegPath !== 'ffmpeg') {
    const candidate = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    if (candidate !== ffmpegPath && fs.existsSync(candidate)) return candidate;
  }
  return 'ffprobe';
}

async function getMediaDuration(filePath) {
  try {
    const { stdout } = await execFileAsync(getFFprobePath(), [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', filePath
    ]);
    const duration = Number(String(stdout || '').trim());
    if (Number.isFinite(duration) && duration > 0) return duration;
  } catch (_error) {
    // The bundled ffmpeg-static package does not include ffprobe; use FFmpeg's metadata output below.
  }

  try {
    await runFFmpeg(['-i', filePath]);
  } catch (error) {
    const match = String(error.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
    if (match) {
      const duration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      if (Number.isFinite(duration) && duration > 0) return duration;
    }
  }
  throw new Error(`Could not determine media duration for ${filePath}`);
}

function ffmpegInstallHint() {
  const hints = {
    win32: 'winget install Gyan.FFmpeg (then restart your terminal)',
    darwin: 'brew install ffmpeg',
    linux: 'sudo apt install ffmpeg (or your distro equivalent)'
  };

  const platformHint = hints[process.platform] || 'https://ffmpeg.org/download.html';
  return `FFmpeg not found. Install it with: ${platformHint} — or run "npm install" again to fetch the bundled ffmpeg-static binary, or set FFMPEG_PATH to your ffmpeg executable.`;
}

function sanitizeTtsPcmBuffer(pcmBuffer, sampleRate = 24000) {
  if (!Buffer.isBuffer(pcmBuffer) || pcmBuffer.length < 4800) return pcmBuffer;

  let startByte = 0;
  if (pcmBuffer.length > 44 && pcmBuffer.subarray(0, 4).toString('ascii') === 'RIFF') {
    const dataIdx = pcmBuffer.indexOf(Buffer.from('data'));
    startByte = dataIdx !== -1 && dataIdx + 8 < pcmBuffer.length ? dataIdx + 8 : 44;
  }

  const buf = pcmBuffer.subarray(startByte);
  const totalSamples = Math.floor(buf.length / 2);
  if (totalSamples < sampleRate * 0.6) return buf.subarray(0, totalSamples * 2);

  // Strip isolated leading transient burst (<=20ms >12000) before clean audio if present
  const blockSize = Math.max(1, Math.round(sampleRate * 0.01));
  let trimStartSamples = 0;
  const leadBlocks = [];
  for (let b = 0; b < Math.min(totalSamples, Math.round(sampleRate * 0.05)); b += blockSize) {
    const endB = Math.min(totalSamples, b + blockSize);
    let pk = 0;
    for (let i = b; i < endB; i++) {
      const v = Math.abs(buf.readInt16LE(i * 2));
      if (v > pk) pk = v;
    }
    leadBlocks.push({ startS: b, pk });
  }
  if (leadBlocks.length >= 3 && leadBlocks[0].pk > 12000 && leadBlocks[1].pk < 1000 && leadBlocks[2].pk < 1000) {
    trimStartSamples = leadBlocks[1].startS;
  }

  // Strip trailing Gemini TTS digital bursts (including double-pulses separated by <=40ms zero gaps)
  // within the final 700ms: walk backward across clusters reaching >24000 bounded on the left by >=50ms
  // of quiet post-speech floor (<300) without trimming normal lower-amplitude final speech words.
  const scanStart = Math.max(trimStartSamples + Math.round(sampleRate * 0.4), totalSamples - Math.round(sampleRate * 0.7));
  const tailBlocks = [];
  for (let b = scanStart; b < totalSamples; b += blockSize) {
    const endB = Math.min(totalSamples, b + blockSize);
    let pk = 0;
    for (let i = b; i < endB; i++) {
      const v = Math.abs(buf.readInt16LE(i * 2));
      if (v > pk) pk = v;
    }
    tailBlocks.push({ startS: b, pk });
  }

  let finalEnd = totalSamples;
  let pos = tailBlocks.length - 1;
  while (pos >= 0 && tailBlocks.length - pos <= 28) {
    // Skip quiet/decaying tail blocks (<300) when looking for an active burst cluster
    let endCluster = pos;
    while (endCluster >= 0 && tailBlocks[endCluster].pk < 300) endCluster--;
    if (endCluster < 4) break;

    // Collect contiguous active blocks (>=300), plus separately track the high-rail core (>=20000)
    // in case a Gemini 3.8 rail burst (>28500) sits right after quiet speech/breath (>=300) without a zero gap.
    let startCluster = endCluster;
    let clusterPeak = 0;
    while (startCluster >= 0 && tailBlocks[startCluster].pk >= 300) {
      if (tailBlocks[startCluster].pk > clusterPeak) clusterPeak = tailBlocks[startCluster].pk;
      startCluster--;
    }
    let railEnd = endCluster;
    while (railEnd >= 0 && tailBlocks[railEnd].pk < 20000) railEnd--;
    let railStart = railEnd;
    let railPeak = 0;
    while (railStart >= 0 && tailBlocks[railStart].pk >= 20000) {
      if (tailBlocks[railStart].pk > railPeak) railPeak = tailBlocks[railStart].pk;
      railStart--;
    }

    const clusterLen = endCluster - startCluster;
    let quietCount = 0;
    let q = startCluster;
    while (q >= 0 && tailBlocks[q].pk < 300) {
      quietCount++;
      q--;
    }

    let prevMax = 0;
    let prevSum = 0;
    let prevCount = 0;
    if (railStart >= 0 && railEnd - railStart >= 2 && railEnd - railStart <= 12) {
      for (let p = Math.max(0, railStart - 2); p <= railStart; p++) {
        prevMax = Math.max(prevMax, tailBlocks[p].pk);
        prevSum += tailBlocks[p].pk;
        prevCount++;
      }
    }
    const prevAvg = prevCount ? prevSum / prevCount : 0;
    const isStepJumpRailBurst = railPeak > 28500 && prevCount >= 2 && prevAvg < 3500 && prevMax < 5000 && (tailBlocks.length - railStart) <= 28;

    if (clusterPeak > 24000 && clusterLen <= 14 && quietCount >= 3 && (tailBlocks.length - startCluster) <= 28) {
      finalEnd = tailBlocks[Math.max(0, startCluster)].startS;
      pos = q; // Continue scanning left in case another half of a double-burst sits right before a 30-40ms zero gap
      if (quietCount >= 5) break;
    } else if (isStepJumpRailBurst) {
      finalEnd = tailBlocks[Math.max(0, railStart)].startS;
      break;
    } else {
      break;
    }
  }

  const sliced = Buffer.from(buf.subarray(trimStartSamples * 2, finalEnd * 2));

  // Smooth cosine fade-in (15ms) and fade-out (25ms) for zero-crossing continuity
  const slicedSamples = Math.floor(sliced.length / 2);
  const fadeInSamples = Math.min(Math.floor(slicedSamples / 4), Math.round(sampleRate * 0.015));
  const fadeOutSamples = Math.min(Math.floor(slicedSamples / 4), Math.round(sampleRate * 0.025));
  for (let i = 0; i < fadeInSamples; i++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeInSamples));
    sliced.writeInt16LE(Math.round(sliced.readInt16LE(i * 2) * gain), i * 2);
  }
  for (let i = 0; i < fadeOutSamples; i++) {
    const idx = slicedSamples - 1 - i;
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeOutSamples));
    sliced.writeInt16LE(Math.round(sliced.readInt16LE(idx * 2) * gain), idx * 2);
  }

  return sliced;
}

module.exports = { getFFmpegPath, getFFprobePath, getMediaDuration, checkFFmpeg, runFFmpeg, ffmpegInstallHint, sanitizeTtsPcmBuffer };
