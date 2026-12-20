'use strict';

/**
 * Voice lock (blueprint step 6).
 *
 * One locked adult narrator for every BunnyTales video, long and Short.
 * The profile is versioned config: changing the narrator means creating a
 * new profile version (bunnytales-narrator-v2), never silently swapping a
 * voice per scene, per format, or because a provider happened to fail.
 * In editorial mode an unavailable locked voice is a clear, coded failure
 * so production stops instead of publishing in the wrong voice.
 */

const BUNNY_NARRATOR_V1 = Object.freeze({
  id: 'bunnytales-narrator-v1',
  name: 'BunnyTales narrator',
  version: 1,
  audience: 'adults interested in science, history, product history, geography and technology',
  language: 'en',
  locale: 'en-US',
  // Provider-agnostic delivery settings; each provider mapping below
  // translates these into that provider's own knobs.
  settings: Object.freeze({
    rate: 1.0,
    pitch: 0,
    stability: 0.55,
    similarityBoost: 0.8,
    style: 0.0,
    speakerBoost: true
  }),
  // Deterministic provider preference. The first *available* provider in
  // this list wins; once resolved for a production it is fixed for both
  // the long video and its Short.
  providerOrder: Object.freeze(['elevenlabs', 'openai', 'gemini']),
  providers: Object.freeze({
    elevenlabs: Object.freeze({
      // The ElevenLabs voice ID is account-specific config, supplied via
      // credentials/ELEVENLABS_VOICE_ID. The lock is that whatever ID is
      // configured for this profile is used for every narration; if it is
      // missing, editorial mode fails rather than picking another voice.
      voiceIdSource: 'configured',
      model: 'eleven_v4'
    }),
    openai: Object.freeze({
      voiceId: 'coral',
      model: 'gpt-4o-mini-tts'
    }),
    gemini: Object.freeze({
      voiceId: 'Kore',
      model: 'gemini-3.8-flash-tts'
    })
  }),
  // Spoken forms for names/terms TTS tends to mangle. Applied to the TTS
  // text only; captions always keep the exact written narration.
  pronunciation: Object.freeze({
    Mpemba: 'em-PEM-bah',
    Osborne: 'OZ-born',
    supercooling: 'SOO-per-cooling',
    colloidal: 'kuh-LOY-dul',
    Antikythera: 'an-tih-KITH-er-uh',
    Tanzania: 'tan-zuh-NEE-uh'
  })
});

const VOICE_PROFILES = Object.freeze({
  [BUNNY_NARRATOR_V1.id]: BUNNY_NARRATOR_V1
});

function voiceError(message, code = 'VOICE_LOCK_UNAVAILABLE') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function getVoiceProfile(id = BUNNY_NARRATOR_V1.id) {
  const profile = VOICE_PROFILES[id];
  if (!profile) {
    throw voiceError(
      `Unknown voice profile: ${id}. Locked profiles: ${Object.keys(VOICE_PROFILES).join(', ')}`,
      'VOICE_PROFILE_UNKNOWN'
    );
  }
  return profile;
}

/**
 * Resolve the locked voice for one production.
 *
 * options:
 *  - voiceProfileId: storyboard/script profile (defaults to narrator v1)
 *  - format: 'long' | 'short' — accepted for the record; resolution is
 *    identical for both, which is the point of the lock.
 *  - provider: explicitly requested provider. If it is not part of the
 *    lock, or is unavailable in editorial mode, this throws instead of
 *    silently switching.
 *  - availableProviders: provider names with usable credentials/voice.
 *  - configuredVoiceIds: { elevenlabs: '<id>' } for configured-voice
 *    providers.
 *  - editorial: when true (storyboard productions), no available locked
 *    voice is a hard failure. When false, returns a simulation resolution
 *    so legacy flows keep their existing placeholder behaviour.
 */
function resolveVoiceProfile(options = {}) {
  const profile = getVoiceProfile(options.voiceProfileId || BUNNY_NARRATOR_V1.id);
  const editorial = options.editorial !== false;
  const available = new Set(options.availableProviders || []);
  const configuredVoiceIds = options.configuredVoiceIds || {};

  const voiceIdFor = (provider) => {
    const mapping = profile.providers[provider];
    if (!mapping) return null;
    if (mapping.voiceId) return mapping.voiceId;
    return configuredVoiceIds[provider] || null;
  };
  const usable = (provider) => available.has(provider) && Boolean(voiceIdFor(provider));

  let provider = null;
  if (options.provider) {
    if (!profile.providers[options.provider]) {
      throw voiceError(
        `Provider "${options.provider}" is not part of voice lock ${profile.id} ` +
        `(locked providers: ${profile.providerOrder.join(', ')}). ` +
        'Changing the narrator requires a new voice profile version.',
        'VOICE_LOCK_VIOLATION'
      );
    }
    if (!usable(options.provider)) {
      if (editorial) {
        throw voiceError(
          `Locked voice ${profile.id} is unavailable via ${options.provider}` +
          (available.has(options.provider) ? ' (no configured voice ID)' : ' (provider not configured)') +
          '. Refusing to switch voices silently; configure the locked voice or create a new profile version.'
        );
      }
    } else {
      provider = options.provider;
    }
  } else {
    provider = profile.providerOrder.find(usable) || null;
    if (!provider && editorial) {
      throw voiceError(
        `Locked voice ${profile.id} is unavailable: none of ` +
        `${profile.providerOrder.join(', ')} is configured with a voice. ` +
        'Refusing to switch voices silently; configure the locked voice or create a new profile version.'
      );
    }
  }

  if (!provider) {
    return Object.freeze({
      voiceProfileId: profile.id,
      name: profile.name,
      language: profile.language,
      locale: profile.locale,
      format: options.format || null,
      provider: 'simulation',
      model: null,
      voiceId: null,
      settings: profile.settings,
      locked: true,
      simulated: true
    });
  }

  return Object.freeze({
    voiceProfileId: profile.id,
    name: profile.name,
    language: profile.language,
    locale: profile.locale,
    format: options.format || null,
    provider,
    model: profile.providers[provider].model,
    voiceId: voiceIdFor(provider),
    settings: profile.settings,
    locked: true,
    simulated: false
  });
}

/**
 * Guard against per-scene/per-format voice drift inside a storyboard:
 * any scene naming a different voice profile is a lock violation.
 */
function assertStoryboardVoiceLock(storyboard) {
  if (!storyboard || !Array.isArray(storyboard.scenes)) return getVoiceProfile();
  const profile = getVoiceProfile(storyboard.voiceProfileId || BUNNY_NARRATOR_V1.id);
  for (const scene of storyboard.scenes) {
    if (scene.voiceProfileId && scene.voiceProfileId !== profile.id) {
      throw voiceError(
        `Scene ${scene.sceneId || '?'} requests voice ${scene.voiceProfileId} but the ` +
        `production is locked to ${profile.id}. One narrator for long and Short; ` +
        'changing it requires a new voice profile version.',
        'VOICE_LOCK_VIOLATION'
      );
    }
  }
  return profile;
}

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Prepare narration text for TTS: pronunciation dictionary plus spoken
 * forms for symbols/numbers. Captions never pass through here, so the
 * written narration stays exact on screen.
 */
function prepareNarrationForTTS(text, voiceProfileId = BUNNY_NARRATOR_V1.id) {
  const profile = getVoiceProfile(voiceProfileId);
  let spoken = String(text || '');
  spoken = spoken
    .replace(/(-?\d+(?:\.\d+)?)\s*°\s*C\b/g, '$1 degrees Celsius')
    .replace(/(-?\d+(?:\.\d+)?)\s*°\s*F\b/g, '$1 degrees Fahrenheit')
    .replace(/\b0 degrees\b/g, 'zero degrees')
    .replace(/(\d)\s*%/g, '$1 percent');
  for (const [term, pronunciation] of Object.entries(profile.pronunciation)) {
    spoken = spoken.replace(new RegExp(`\\b${escapeRegExp(term)}\\b`, 'g'), pronunciation);
  }
  return spoken;
}

module.exports = {
  BUNNY_NARRATOR_V1,
  VOICE_PROFILES,
  getVoiceProfile,
  resolveVoiceProfile,
  assertStoryboardVoiceLock,
  prepareNarrationForTTS
};
