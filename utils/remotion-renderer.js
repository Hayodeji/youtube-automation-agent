const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs').promises;
const http = require('http');
const path = require('path');
const sharp = require('sharp');
const { getMediaDuration, runFFmpeg, sanitizeTtsPcmBuffer } = require('./ffmpeg');
const { Logger } = require('./logger');
const { AudioMasterService } = require('./audio-master-service');

const MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav'
};

let cachedBundlePromise = null;

class RemotionRendererService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('RemotionRenderer');
    this.entryPoint = options.entryPoint || path.join(__dirname, '..', 'remotion', 'index.ts');
    this.audioMaster = options.audioMaster || new AudioMasterService({ logger: this.logger });
  }

  async getServeUrl() {
    if (!cachedBundlePromise) {
      const { bundle } = require('@remotion/bundler');
      this.logger.info('Bundling Remotion composition...');
      cachedBundlePromise = bundle({
        entryPoint: this.entryPoint,
        onProgress: () => {}
      }).catch(err => {
        cachedBundlePromise = null;
        throw err;
      });
    }
    return cachedBundlePromise;
  }

  async startMediaServer(fileMap) {
    const server = http.createServer((req, res) => {
      const token = String(req.url || '').split('?')[0].replace(/^\/+/, '');
      const filePath = fileMap.get(token);
      if (!filePath || !fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const stat = fs.statSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
      const range = req.headers.range;

      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
        const chunkSize = (end - start) + 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize,
          'Content-Type': contentType
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }

      res.writeHead(200, {
        'Content-Length': stat.size,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      });
      fs.createReadStream(filePath).pipe(res);
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return { server, baseUrl: `http://127.0.0.1:${port}` };
  }

  async buildMasterAudioTrack(preparedScenes, fadeSeconds, outWavPath, audioOptions = {}) {
    const fps = 30;
    const fadeFrames = Math.round((fadeSeconds || 0) * fps);
    let cursorFrames = 0;
    const activeClips = [];

    for (let index = 0; index < preparedScenes.length; index++) {
      const scene = preparedScenes[index];
      const durationInFramesScene = Math.max(15, Math.round(scene.duration * fps));
      const fromFrame = index === 0 ? 0 : Math.max(0, cursorFrames - fadeFrames);
      cursorFrames = fromFrame + durationInFramesScene;
      if (scene.audioSourcePath && fs.existsSync(scene.audioSourcePath)) {
        activeClips.push({
          audioPath: scene.audioSourcePath,
          delayMs: Math.round((fromFrame / fps) * 1000),
          maxDurSec: durationInFramesScene / fps
        });
      }
    }

    if (!activeClips.length) return null;

    const totalSec = Math.max(1, cursorFrames / fps);
    const mixRawVoicePath = `${outWavPath}_voice.wav`;
    const tempFiles = [mixRawVoicePath];
    const cleanedClips = [];
    try {
      for (const clip of activeClips) {
        const rawPcmPath = `${outWavPath}_${cleanedClips.length}.raw`;
        const cleanWavPath = `${outWavPath}_${cleanedClips.length}.wav`;
        tempFiles.push(rawPcmPath, cleanWavPath);
        await runFFmpeg(['-y', '-i', clip.audioPath, '-f', 's16le', '-ac', '1', '-ar', '24000', rawPcmPath]);
        const rawBuf = await fsp.readFile(rawPcmPath);
        const cleanBuf = sanitizeTtsPcmBuffer(rawBuf, 24000);
        const cleanDurSec = cleanBuf.length / (2 * 24000);
        await fsp.writeFile(rawPcmPath, cleanBuf);
        await runFFmpeg(['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', rawPcmPath, cleanWavPath]);
        cleanedClips.push({ ...clip, cleanPath: cleanWavPath, cleanDurSec });
      }

      const inputs = cleanedClips.flatMap(clip => ['-i', clip.cleanPath]);
      const filters = cleanedClips.map((clip, i) => {
        const usableDur = Math.max(0.2, Math.min(clip.maxDurSec, clip.cleanDurSec || clip.maxDurSec));
        const fadeOutStart = Math.max(0, usableDur - 0.03);
        return `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${clip.maxDurSec.toFixed(3)},afade=t=in:st=0:d=0.015,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.030,asetpts=PTS-STARTPTS,adelay=${clip.delayMs}|${clip.delayMs}[a${i}]`;
      });

      if (cleanedClips.length === 1) {
        await runFFmpeg(['-y', ...inputs, '-filter_complex', filters[0], '-map', '[a0]', '-c:a', 'pcm_s16le', mixRawVoicePath]);
      } else {
        const mixInputs = cleanedClips.map((_, i) => `[a${i}]`).join('');
        filters.push(`${mixInputs}amix=inputs=${cleanedClips.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.98[amaster]`);
        await runFFmpeg(['-y', ...inputs, '-filter_complex', filters.join(';'), '-map', '[amaster]', '-c:a', 'pcm_s16le', mixRawVoicePath]);
      }

      if (process.env.DISABLE_FOLEY_MIX === 'true' || audioOptions.disableFoleyMix) {
        await fsp.copyFile(mixRawVoicePath, outWavPath);
        return outWavPath;
      }

      const events = this.audioMaster.buildTimelineFoleyEvents(preparedScenes, fadeSeconds);
      await this.audioMaster.masterMix({
        voiceWavPath: mixRawVoicePath,
        outWavPath,
        durationSec: totalSec,
        bgmStyle: audioOptions.bgmStyle || process.env.DEFAULT_BGM_STYLE || 'editorial_pulse',
        bgmGain: Number(audioOptions.bgmGain ?? process.env.DEFAULT_BGM_GAIN ?? 0.16),
        events
      });
      return outWavPath;
    } finally {
      await Promise.all(tempFiles.map(file => fsp.unlink(file).catch(() => {})));
    }
  }

  async renderVideo({
    scenes = [],
    audioPath = null,
    outputPath,
    aspectRatio = '16:9',
    fadeSeconds = 0.4,
    relatedVideoCta = null,
    crf = 20
  }) {
    if (!scenes.length) throw new Error('Remotion render requires at least one scene');
    await fsp.mkdir(path.dirname(outputPath), { recursive: true });

    const fileMap = new Map();
    const registerFile = filePath => {
      if (!filePath || !fs.existsSync(filePath)) return null;
      const ext = path.extname(filePath).toLowerCase();
      const key = `${crypto.randomUUID()}${ext}`;
      fileMap.set(key, path.resolve(filePath));
      return key;
    };

    const audioKey = registerFile(audioPath);
    const preparedScenes = [];
    for (const scene of scenes) {
      const key = registerFile(scene.assetPath);
      if (!key) throw new Error(`Missing scene asset for Remotion render: ${scene.label || scene.id}`);
      const secondaryKey = scene.secondaryAssetPath ? registerFile(scene.secondaryAssetPath) : null;
      const beatPaths = Array.isArray(scene.beatAssetPaths) && scene.beatAssetPaths.length
        ? scene.beatAssetPaths
        : [scene.assetPath, scene.secondaryAssetPath].filter(Boolean);
      const beatTimings = Array.isArray(scene.beatTimings) && scene.beatTimings.length
        ? scene.beatTimings
            .map(b => ({
              key: registerFile(b.assetPath),
              startSec: Number(b.startSec),
              endSec: Number(b.endSec),
              fitMode: b.fitMode || null,
              objectPosition: b.objectPosition || null
            }))
            .filter(b => Boolean(b.key))
        : null;
      const beatKeys = beatTimings?.length
        ? beatTimings.map(b => b.key)
        : beatPaths.map(p => registerFile(p)).filter(Boolean);
      if (!beatKeys.length) beatKeys.push(key);
      const sceneAudioKey = registerFile(scene.audioPath);
      let assetDuration = Number(scene.duration || 5);
      let assetWidth = Number(scene.assetWidth || 0) || null;
      let assetHeight = Number(scene.assetHeight || 0) || null;
      let secondaryWidth = null;
      let secondaryHeight = null;
      if (scene.assetType === 'video') {
        try {
          assetDuration = await getMediaDuration(scene.assetPath);
        } catch (_error) { /* keep scene duration */ }
      } else {
        try {
          const meta = await sharp(scene.assetPath).metadata();
          if (meta?.width && meta?.height) {
            assetWidth = meta.width;
            assetHeight = meta.height;
          }
        } catch (_error) { /* keep defaults */ }
      }
      if (secondaryKey && scene.secondaryAssetPath) {
        try {
          const meta2 = await sharp(scene.secondaryAssetPath).metadata();
          if (meta2?.width && meta2?.height) {
            secondaryWidth = meta2.width;
            secondaryHeight = meta2.height;
          }
        } catch (_error) { /* keep defaults */ }
      }
      if (scene.beatTimings && scene.beatTimings.length) {
        // Carry beat SFX metadata cleanly for Foley timing
      }
      preparedScenes.push({
        id: scene.id,
        label: scene.label,
        duration: Number(scene.duration || 5),
        sfx: scene.sfx || null,
        beatSfx: Array.isArray(scene.beatSfx) ? scene.beatSfx : [],
        assetType: scene.assetType === 'video' ? 'video' : 'image',
        fitMode: scene.fitMode || null,
        objectPosition: scene.objectPosition || null,
        assetKey: key,
        secondaryKey,
        beatKeys,
        beatTimings,
        secondaryWidth,
        secondaryHeight,
        assetDuration,
        assetWidth,
        assetHeight,
        audioSourcePath: scene.audioPath || null,
        audioKey: sceneAudioKey,
        words: Array.isArray(scene.words) ? scene.words : [],
        callouts: Array.isArray(scene.callouts) ? scene.callouts : []
      });
    }

    let tempMasterAudioPath = null;
    let resolvedAudioKey = audioKey;
    const hasSceneAudio = preparedScenes.some(s => Boolean(s.audioSourcePath));
    if (hasSceneAudio) {
      try {
        tempMasterAudioPath = path.join(path.dirname(outputPath), `.remotion_audio_${crypto.randomUUID()}.wav`);
        const built = await this.buildMasterAudioTrack(preparedScenes, fadeSeconds, tempMasterAudioPath);
        if (built) {
          resolvedAudioKey = registerFile(built);
        }
      } catch (mixErr) {
        this.logger.warn(`Master audio pre-mix failed, falling back to per-scene audio: ${mixErr.message}`);
        tempMasterAudioPath = null;
      }
    }

    const { server, baseUrl } = await this.startMediaServer(fileMap);
    try {
      const serveUrl = await this.getServeUrl();
      const { selectComposition, renderMedia } = require('@remotion/renderer');
      const useMasterPreMix = Boolean(hasSceneAudio && tempMasterAudioPath && resolvedAudioKey);
      const inputProps = {
        aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
        fadeSeconds: Number(fadeSeconds || 0),
        audioUrl: resolvedAudioKey ? `${baseUrl}/${resolvedAudioKey}` : null,
        relatedVideoCta: relatedVideoCta || null,
        scenes: preparedScenes.map(scene => ({
          id: scene.id,
          label: scene.label,
          duration: scene.duration,
          assetType: scene.assetType,
          fitMode: scene.fitMode || undefined,
          objectPosition: scene.objectPosition || undefined,
          assetUrl: `${baseUrl}/${scene.assetKey}`,
          secondaryAssetUrl: scene.secondaryKey ? `${baseUrl}/${scene.secondaryKey}` : null,
          beatUrls: (scene.beatKeys || []).map(k => `${baseUrl}/${k}`),
          beats: Array.isArray(scene.beatTimings) && scene.beatTimings.length
            ? scene.beatTimings.map(b => ({
                url: `${baseUrl}/${b.key}`,
                startSec: b.startSec,
                endSec: b.endSec,
                fitMode: b.fitMode || undefined,
                objectPosition: b.objectPosition || undefined
              }))
            : undefined,
          secondaryWidth: scene.secondaryWidth,
          secondaryHeight: scene.secondaryHeight,
          assetDuration: scene.assetDuration,
          assetWidth: scene.assetWidth,
          assetHeight: scene.assetHeight,
          audioUrl: useMasterPreMix ? null : (scene.audioKey ? `${baseUrl}/${scene.audioKey}` : null),
          words: scene.words,
          callouts: scene.callouts
        }))
      };

      const composition = await selectComposition({
        serveUrl,
        id: 'CinematicVideo',
        inputProps
      });

      this.logger.info(`Rendering Remotion composition (${composition.width}x${composition.height}, ${composition.durationInFrames} frames)...`);
      await renderMedia({
        composition,
        serveUrl,
        codec: 'h264',
        pixelFormat: 'yuv420p',
        crf,
        concurrency: Number(process.env.REMOTION_CONCURRENCY || 2),
        timeoutInMilliseconds: 90000,
        outputLocation: outputPath,
        inputProps
      });

      return outputPath;
    } finally {
      await new Promise(resolve => server.close(resolve));
      if (tempMasterAudioPath) {
        await fsp.unlink(tempMasterAudioPath).catch(() => {});
      }
    }
  }
}

module.exports = { RemotionRendererService };

