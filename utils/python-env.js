const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { getFFmpegPath, getFFprobePath } = require('./ffmpeg');

const execFileAsync = promisify(execFile);

/**
 * Resolve the preferred Python interpreter (project `.venv-media` first, then system Python).
 */
function resolvePythonBin() {
  const candidates = [
    process.env.PYTHON_BIN,
    path.join(__dirname, '..', '.venv-media', 'bin', 'python'),
    path.join(__dirname, '..', '.venv-media', 'Scripts', 'python.exe'),
    'python3',
    'python'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!candidate.includes(path.sep)) {
      return candidate;
    }
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'python3';
}

/**
 * Build child-process environment variables exposing FFmpeg/FFprobe binaries to Python helpers.
 */
function buildMediaEnv(extra = {}) {
  return {
    ...process.env,
    FFMPEG_PATH: getFFmpegPath(),
    FFPROBE_PATH: getFFprobePath(),
    PYTHONUNBUFFERED: '1',
    ...extra
  };
}

/**
 * Run a workspace Python script asynchronously with resolved FFmpeg env vars.
 */
async function runPythonScript(scriptPath, args = [], options = {}) {
  const pythonBin = resolvePythonBin();
  const maxBuffer = options.maxBuffer || 32 * 1024 * 1024;
  return execFileAsync(pythonBin, [scriptPath, ...args], {
    cwd: options.cwd || path.join(__dirname, '..'),
    env: buildMediaEnv(options.env || {}),
    timeout: options.timeout || 180000,
    maxBuffer
  });
}

module.exports = {
  resolvePythonBin,
  buildMediaEnv,
  runPythonScript
};

