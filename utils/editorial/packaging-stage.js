'use strict';

const { validatePackaging, wordCount } = require('./schemas');

/**
 * Gate G2: packaging is locked before scripting.
 * A script may only be written against a selected title + thumbnail + hook.
 */
function assertPackagingReadyForScript(packaging) {
  const { valid, errors } = validatePackaging(packaging);
  if (!valid) {
    const error = new Error(
      `Packaging gate G2 blocked scripting: ${errors.join('; ')}`
    );
    error.code = 'PACKAGING_GATE_BLOCKED';
    error.errors = errors;
    throw error;
  }
  return getLockedPackaging(packaging);
}

function getLockedPackaging(packaging) {
  const thumbnail = packaging.thumbnails.find(item => item.id === packaging.selected.thumbnailId);
  return {
    topicId: packaging.topicId,
    viewerPromise: packaging.viewerPromise,
    title: packaging.selected.title,
    thumbnailId: packaging.selected.thumbnailId,
    thumbnailText: thumbnail ? thumbnail.text : '',
    thumbnailConcept: thumbnail ? thumbnail.concept : '',
    openingHook: packaging.openingHook,
    promiseDelivery: packaging.promiseDelivery,
    shortAngle: packaging.shortAngle || ''
  };
}

function isValidThumbnailText(text) {
  const words = wordCount(text);
  return words >= 2 && words <= 4;
}

module.exports = {
  assertPackagingReadyForScript,
  getLockedPackaging,
  isValidThumbnailText
};
