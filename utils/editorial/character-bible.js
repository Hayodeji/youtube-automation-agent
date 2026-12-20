'use strict';

const BUNNY_HOST_V1 = Object.freeze({
  id: 'bunny-host-v1',
  name: 'BunnyTales bunny host',
  audience: 'adults interested in science, history, product history, geography and technology',
  identity: [
    'consistent grey bunny host',
    'pink inner ears',
    'same face shape, ear length, eye style and proportions in every scene',
    'expressive and adult-friendly, never childish'
  ],
  allowedProps: ['stopwatch', 'lab coat', 'school satchel', 'pointer', 'notebook'],
  rules: [
    'The bunny is the narrator/host, never a real historical person.',
    'Historical people are generic illustrative characters with no likeness imitation.',
    'Costume changes are props only; face and body identity do not change.',
    'Historical scenes must read as illustrations, not photographs or real footage.'
  ],
  negativePrompt: [
    'no childish kids-cartoon style',
    'no bunny depicted as a historical person',
    'no real-person likeness',
    'no extra limbs',
    'no distorted paws or ears',
    'no random text',
    'no watermark',
    'no logo'
  ]
});

const CHARACTER_BIBLES = Object.freeze({
  [BUNNY_HOST_V1.id]: BUNNY_HOST_V1
});

function getCharacterBible(id = BUNNY_HOST_V1.id) {
  const bible = CHARACTER_BIBLES[id];
  if (!bible) throw new Error(`Unknown character bible: ${id}`);
  return bible;
}

function buildScenePrompt(scene, characterBibleId = BUNNY_HOST_V1.id) {
  const bible = getCharacterBible(characterBibleId);
  const beats = Array.isArray(scene.visualBeats)
    ? scene.visualBeats.map(beat => `${beat.atSec}s: ${beat.change}`).join('; ')
    : '';
  return [
    `Character bible ${bible.id}: ${bible.identity.join(', ')}.`,
    `Audience: ${bible.audience}.`,
    `Scene visual: ${scene.visual}`,
    beats ? `Visual beats: ${beats}.` : '',
    scene.onScreenText ? `Only on-screen text: "${scene.onScreenText}".` : '',
    `Rules: ${bible.rules.join(' ')}`,
    `Negative prompt: ${bible.negativePrompt.join(', ')}.`
  ].filter(Boolean).join('\n');
}

function withCharacterPrompts(storyboard) {
  const bibleId = storyboard.characterBibleId || BUNNY_HOST_V1.id;
  const bible = getCharacterBible(bibleId);
  return {
    ...storyboard,
    characterBibleId: bible.id,
    scenes: storyboard.scenes.map(scene => ({
      ...scene,
      generationPrompt: scene.generationPrompt || buildScenePrompt(scene, bible.id),
      negativePrompt: scene.negativePrompt || bible.negativePrompt.join(', ')
    }))
  };
}

module.exports = {
  BUNNY_HOST_V1,
  CHARACTER_BIBLES,
  getCharacterBible,
  buildScenePrompt,
  withCharacterPrompts
};
