require('dotenv').config({ override: true });
const path = require('path');
const { GoogleOmniProvider } = require('../utils/video-providers');

async function main() {
  const provider = new GoogleOmniProvider({});
  console.log('Provider:', provider.describe());

  if (!provider.isAvailable()) {
    throw new Error('GoogleOmniProvider is not available (missing GEMINI_API_KEY).');
  }

  const prompt = 'Cinematic 3D deep space camera flyby past NASA Voyager 1 spacecraft drifting through starry interstellar space, golden record glinting on its side, faint pale blue dot of Earth far in the background, dramatic volumetric starlight, smooth slow orbital camera movement, photorealistic, no text or captions.';

  console.log('Creating 5s 9:16 video task...');
  const task = await provider.createTask({
    prompt,
    duration: 5,
    aspectRatio: '9:16',
    resolution: '720p',
    generateAudio: false
  });
  console.log('Task created:', task);

  let current = task;
  const started = Date.now();
  while (!['succeeded', 'failed'].includes(current.status)) {
    if (Date.now() - started > 180000) {
      throw new Error('Timed out waiting for GoogleOmni task');
    }
    await new Promise(r => setTimeout(r, 5000));
    current = await provider.getTask(current.externalTaskId);
    console.log('Poll status:', current.status, current.error || '');
  }

  if (current.status === 'failed') {
    throw new Error(`Video generation failed: ${current.error}`);
  }

  const outPath = path.resolve('data/shorts/short_voyager1/test_clip_0.mp4');
  await provider.downloadResult(current, outPath);
  console.log('Downloaded test clip to:', outPath);
}

main().catch(err => {
  console.error('ERROR:', err?.message || err);
  if (err?.response?.data) {
    console.error('Response data:', JSON.stringify(err.response.data));
  }
  process.exit(1);
});

