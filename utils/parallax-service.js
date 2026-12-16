const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Logger } = require('./logger');
const { runPythonScript } = require('./python-env');

class ParallaxService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('Parallax25D');
    this.autoSplitScript = path.join(__dirname, 'parallax', 'auto_split_depth.py');
    this.verifyScript = path.join(__dirname, 'parallax', 'verify_layers.py');
    this.renderScript = path.join(__dirname, 'parallax', 'render_25d_parallax.py');
  }

  /**
   * Render a true multi-plane 2.5D perspective MP4 clip from a single hero still image
   * (or from an existing multi-layer RGBA task directory containing `layers/L1..LN.png`).
   */
  async renderHeroParallaxClip({
    imagePath,
    taskDir,
    outputPath,
    cameraPreset = 'dolly_zoom',
    aspectRatio = '16:9',
    duration = 5.0,
    fps = 30,
    workers = 4
  }) {
    const isPortrait = aspectRatio === '9:16';
    const width = isPortrait ? 1080 : 1920;
    const height = isPortrait ? 1920 : 1080;
    const workDir = taskDir || path.join(path.dirname(outputPath), `.parallax_${Date.now()}`);
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.mkdir(path.dirname(outputPath), { recursive: true });

    const cfgPath = path.join(workDir, 'scene_config.json');
    if (!fs.existsSync(cfgPath)) {
      if (!imagePath || !fs.existsSync(imagePath)) {
        throw new Error(`Parallax render requires existing scene_config.json or valid imagePath: ${imagePath}`);
      }
      await runPythonScript(this.autoSplitScript, [
        '--image', path.resolve(imagePath),
        '--task-dir', path.resolve(workDir),
        '--camera', cameraPreset,
        '--duration', String(Number(duration).toFixed(2)),
        '--width', String(width),
        '--height', String(height),
        '--fps', String(fps)
      ]);
    }

    const outName = path.basename(outputPath);
    await runPythonScript(this.renderScript, [
      '--config', cfgPath,
      '--camera', cameraPreset,
      '--output', outName,
      '--workers', String(workers)
    ], { timeout: 240000 });

    const renderedDefault = path.join(workDir, 'output', outName);
    if (!fs.existsSync(renderedDefault)) {
      throw new Error(`2.5D parallax renderer completed without creating ${renderedDefault}`);
    }
    if (path.resolve(renderedDefault) !== path.resolve(outputPath)) {
      await fsp.copyFile(renderedDefault, outputPath);
    }

    this.logger.info(`Rendered 2.5D ${cameraPreset} parallax clip (${duration}s): ${path.basename(outputPath)}`);
    return outputPath;
  }

  /**
   * Run quantitative SSIM / ECC alignment & Original Pixel Grafting verification
   * on an existing Nano Banana 3 multi-layer RGBA folder (`verify_layers.py`).
   */
  async verifyLayers(taskDir) {
    const { stdout } = await runPythonScript(this.verifyScript, ['--task-dir', path.resolve(taskDir)]);
    return JSON.parse(String(stdout || '{}').trim() || '{}');
  }
}

module.exports = {
  ParallaxService
};

