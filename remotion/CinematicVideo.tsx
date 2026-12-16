import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Easing,
  Img,
  Loop,
  OffthreadVideo,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';

export type WordTiming = {
  word: string;
  start: number;
  end: number;
};

export type HudCallout = {
  label: string;
  endLabel?: string;
  style?: 'bracket-pointer' | 'connector' | 'badge';
  anchor?: { x: number; y: number };
  labelPos?: { x: number; y: number };
  triggerWord?: string;
  startSec?: number;
  endSec?: number;
};

export type SceneItem = {
  id: string;
  label: string;
  duration: number;
  assetType: 'video' | 'image';
  assetUrl: string;
  secondaryAssetUrl?: string | null;
  beatUrls?: string[];
  beats?: {
    url: string;
    startSec: number;
    endSec: number;
    fitMode?: 'cover' | 'blur-stack';
    objectPosition?: string | null;
  }[];
  secondaryWidth?: number | null;
  secondaryHeight?: number | null;
  assetDuration?: number;
  assetWidth?: number | null;
  assetHeight?: number | null;
  fitMode?: 'cover' | 'blur-stack';
  objectPosition?: string | null;
  audioUrl?: string | null;
  words?: WordTiming[];
  callouts?: HudCallout[];
};

export type CinematicVideoProps = {
  aspectRatio: '9:16' | '16:9';
  fadeSeconds: number;
  audioUrl: string | null;
  relatedVideoCta?: { enabled: boolean; text?: string } | null;
  scenes: SceneItem[];
};

const MOTION_PRESETS = ['zoom-in', 'pan-right', 'zoom-out', 'pan-left'] as const;

const KineticCaptions: React.FC<{
  words: WordTiming[];
  isVertical: boolean;
}> = ({ words, isVertical }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;

  if (!words || words.length === 0) return null;

  const maxWords = isVertical ? 4 : 7;
  const maxChars = isVertical ? 24 : 44;
  const chunks: WordTiming[][] = [];
  let current: WordTiming[] = [];
  let charCount = 0;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    current.push(w);
    charCount += w.word.length + 1;
    const punct = /[.!?;:—]$/.test(w.word);
    if (punct || current.length >= maxWords || charCount >= maxChars || i === words.length - 1) {
      chunks.push(current);
      current = [];
      charCount = 0;
    }
  }

  const activeChunk = chunks.find(
    (chunk) => t >= chunk[0].start - 0.08 && t <= chunk[chunk.length - 1].end + 0.14
  );
  if (!activeChunk) return null;

  const chunkStart = activeChunk[0].start;
  const chunkEnd = activeChunk[activeChunk.length - 1].end;
  const pop = spring({
    frame: Math.max(0, Math.round((t - (chunkStart - 0.06)) * fps)),
    fps,
    config: { damping: 20, stiffness: 180 },
  });
  const enterOpacity = interpolate(t, [chunkStart - 0.08, chunkStart + 0.06], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const exitOpacity = interpolate(t, [chunkEnd + 0.02, chunkEnd + 0.14], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const captionOpacity = Math.min(enterOpacity, exitOpacity);

  return (
    <div
      style={{
        position: 'absolute',
        left: isVertical ? 70 : 120,
        right: isVertical ? 70 : 120,
        bottom: isVertical ? 360 : 52,
        display: 'flex',
        justifyContent: 'center',
        pointerEvents: 'none',
        opacity: captionOpacity,
        zIndex: 30,
      }}
    >
      <div
        style={{
          display: 'inline-flex',
          flexWrap: 'wrap',
          justifyContent: 'center',
          gap: isVertical ? '6px 12px' : '6px 14px',
          padding: isVertical ? '10px 20px' : '11px 28px',
          borderRadius: 16,
          backgroundColor: 'rgba(8, 12, 22, 0.78)',
          border: '1px solid rgba(255, 255, 255, 0.16)',
          boxShadow: '0 12px 32px rgba(0, 0, 0, 0.65)',
          backdropFilter: 'blur(8px)',
          transform: `translateY(${interpolate(pop, [0, 1], [6, 0])}px) scale(${interpolate(pop, [0, 1], [0.97, 1])})`,
          textAlign: 'center',
        }}
      >
        {activeChunk.map((w, idx) => {
          const highlightIn = interpolate(t, [w.start - 0.05, w.start + 0.04], [0, 1], {
            extrapolateLeft: 'clamp',
            extrapolateRight: 'clamp',
          });
          const highlightOut = interpolate(t, [w.end, w.end + 0.1], [1, 0], {
            extrapolateLeft: 'clamp',
            extrapolateRight: 'clamp',
          });
          const highlight = Math.min(highlightIn, highlightOut);
          const isSpoken = highlight > 0.35;
          const wordScale = 1 + highlight * 0.05;
          return (
            <span
              key={`${w.word}-${idx}`}
              style={{
                fontFamily: "'Inter', 'DejaVu Sans', system-ui, sans-serif",
                fontWeight: 800,
                fontSize: isVertical ? 40 : 38,
                lineHeight: 1.25,
                letterSpacing: '0.01em',
                color: isSpoken ? '#FFE14D' : '#FFFFFF',
                textShadow: '0 3px 10px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.95)',
                transform: `scale(${wordScale.toFixed(3)})`,
                display: 'inline-block',
              }}
            >
              {w.word}
            </span>
          );
        })}
      </div>
    </div>
  );
};

const HudCalloutOverlay: React.FC<{
  sceneKey: string;
  callouts: HudCallout[];
  words: WordTiming[];
  sceneDuration: number;
  box?: { left: number; top: number; width: number; height: number } | null;
}> = ({ sceneKey, callouts, words, sceneDuration, box }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const t = frame / fps;
  const bx = box?.left ?? 0;
  const by = box?.top ?? 0;
  const bw = box?.width ?? width;
  const bh = box?.height ?? height;

  if (!callouts || callouts.length === 0) return null;

  return (
    <AbsoluteFill style={{ pointerEvents: 'none', zIndex: 20 }}>
      {callouts.map((callout, idx) => {
        let startSec = callout.startSec;
        if (startSec === undefined && callout.triggerWord) {
          const needle = callout.triggerWord.toLowerCase().replace(/[^a-z0-9]/g, '');
          const matched = words.find((w) => w.word.toLowerCase().replace(/[^a-z0-9]/g, '').includes(needle));
          if (matched) startSec = Math.max(0.25, matched.start - 0.15);
        }
        if (startSec === undefined) startSec = Math.min(0.6 + idx * 1.4, Math.max(0.2, sceneDuration - 2.0));
        const endSec = callout.endSec ?? Math.max(startSec + 1.8, sceneDuration - 0.35);

        if (t < startSec || t > endSec) return null;

        const localFrame = Math.max(0, (t - startSec) * fps);
        const fadeOut = interpolate(t, [endSec - 0.35, endSec], [1, 0], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        const fadeIn = interpolate(localFrame, [0, 8], [0, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        const lineProgress = interpolate(localFrame, [3, 20], [0, 1], {
          easing: Easing.out(Easing.cubic),
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        const labelSpring = spring({
          frame: Math.max(0, Math.round(localFrame - 10)),
          fps,
          config: { damping: 14, stiffness: 180 },
        });
        const pulse = 1 + Math.sin(localFrame * 0.22) * 0.15;

        const normAx = Math.max(0.08, Math.min(0.92, callout.anchor?.x ?? 0.38));
        const normAy = Math.max(0.12, Math.min(0.82, callout.anchor?.y ?? 0.44));
        const normLx = Math.max(0.16, Math.min(0.84, callout.labelPos?.x ?? (normAx < 0.5 ? 0.66 : 0.34)));
        const normLy = Math.max(0.10, Math.min(0.75, callout.labelPos?.y ?? Math.max(0.14, normAy - 0.18)));

        const ax = bx + normAx * bw;
        const ay = by + normAy * bh;
        const lx = bx + normLx * bw;
        const ly = box ? Math.max(88, by - 54 + normLy * (bh * 0.65)) : by + normLy * bh;

        const style = callout.style || 'bracket-pointer';
        const opacity = fadeIn * fadeOut;

        if (style === 'badge') {
          return (
            <div
              key={`${callout.label}-${idx}`}
              style={{
                position: 'absolute',
                left: lx,
                top: ly,
                transform: `translate(-50%, -50%) scale(${interpolate(labelSpring, [0, 1], [0.85, 1])})`,
                opacity,
                padding: '10px 22px',
                borderRadius: 10,
                backgroundColor: 'rgba(12, 16, 26, 0.78)',
                border: '1.5px solid rgba(255,255,255,0.6)',
                color: '#FFFFFF',
                fontFamily: "'Georgia', 'Times New Roman', serif",
                fontSize: 34,
                letterSpacing: '0.03em',
                boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
              }}
            >
              {callout.label}
            </div>
          );
        }

        const dx = lx - ax;
        const dy = ly - ay;
        const curX = ax + dx * lineProgress;
        const curY = ay + dy * lineProgress;

        return (
          <React.Fragment key={`${callout.label}-${idx}`}>
            <svg
              width={width}
              height={height}
              style={{ position: 'absolute', inset: 0, opacity }}
            >
              <defs>
                <filter id={`glow-${sceneKey}-${idx}`} x="-50%" y="-50%" width="200%" height="200%">
                  <feGaussianBlur stdDeviation="3" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              {/* Leader / Connector Line */}
              <line
                x1={ax}
                y1={ay}
                x2={curX}
                y2={curY}
                stroke="rgba(255,255,255,0.92)"
                strokeWidth={3}
                filter={`url(#glow-${sceneKey}-${idx})`}
              />
              {/* Start Anchor Dot */}
              <circle cx={ax} cy={ay} r={12 * pulse} fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth={2} />
              <circle cx={ax} cy={ay} r={5.5} fill="#FFFFFF" filter={`url(#glow-${sceneKey}-${idx})`} />
              {/* End Anchor Dot for connector style */}
              {style === 'connector' && lineProgress > 0.85 ? (
                <>
                  <circle cx={lx} cy={ly} r={12 * pulse} fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth={2} />
                  <circle cx={lx} cy={ly} r={5.5} fill="#FFFFFF" filter={`url(#glow-${sceneKey}-${idx})`} />
                </>
              ) : null}
            </svg>

            {style === 'connector' ? (
              <>
                <div
                  style={{
                    position: 'absolute',
                    left: ax,
                    top: ay - 46,
                    transform: 'translate(-50%, -50%)',
                    opacity,
                    padding: '6px 16px',
                    borderRadius: 6,
                    backgroundColor: 'rgba(15, 19, 28, 0.82)',
                    border: '1px solid rgba(255,255,255,0.35)',
                    color: '#FFFFFF',
                    fontFamily: "'Inter', 'DejaVu Sans', sans-serif",
                    fontWeight: 600,
                    fontSize: 26,
                  }}
                >
                  {callout.label}
                </div>
                {callout.endLabel && lineProgress > 0.7 ? (
                  <div
                    style={{
                      position: 'absolute',
                      left: lx,
                      top: ly - 46,
                      transform: 'translate(-50%, -50%)',
                      opacity: opacity * lineProgress,
                      padding: '6px 16px',
                      borderRadius: 6,
                      backgroundColor: 'rgba(15, 19, 28, 0.82)',
                      border: '1px solid rgba(255,255,255,0.35)',
                      color: '#FFFFFF',
                      fontFamily: "'Inter', 'DejaVu Sans', sans-serif",
                      fontWeight: 600,
                      fontSize: 26,
                    }}
                  >
                    {callout.endLabel}
                  </div>
                ) : null}
              </>
            ) : (
              /* Corner-Bracketed HUD Label (matches ⌜ Chorobates ⌝ aesthetic) */
              <div
                style={{
                  position: 'absolute',
                  left: lx,
                  top: ly,
                  transform: `translate(-50%, -50%) scale(${interpolate(labelSpring, [0, 1], [0.85, 1])})`,
                  opacity: opacity * labelSpring,
                  padding: '10px 22px',
                  backgroundColor: 'rgba(12, 16, 26, 0.45)',
                  backdropFilter: 'blur(4px)',
                  color: '#FFFFFF',
                  fontFamily: "'Georgia', 'Times New Roman', serif",
                  fontSize: 34,
                  letterSpacing: '0.02em',
                  textShadow: '0 2px 10px rgba(0,0,0,0.9)',
                  whiteSpace: 'nowrap',
                }}
              >
                <span style={{ position: 'absolute', top: 0, left: 0, width: 12, height: 12, borderTop: '2px solid rgba(255,255,255,0.85)', borderLeft: '2px solid rgba(255,255,255,0.85)' }} />
                <span style={{ position: 'absolute', top: 0, right: 0, width: 12, height: 12, borderTop: '2px solid rgba(255,255,255,0.85)', borderRight: '2px solid rgba(255,255,255,0.85)' }} />
                <span style={{ position: 'absolute', bottom: 0, left: 0, width: 12, height: 12, borderBottom: '2px solid rgba(255,255,255,0.85)', borderLeft: '2px solid rgba(255,255,255,0.85)' }} />
                <span style={{ position: 'absolute', bottom: 0, right: 0, width: 12, height: 12, borderBottom: '2px solid rgba(255,255,255,0.85)', borderRight: '2px solid rgba(255,255,255,0.85)' }} />
                {callout.label}
              </div>
            )}
          </React.Fragment>
        );
      })}
    </AbsoluteFill>
  );
};

const SceneSlide: React.FC<{
  scene: SceneItem;
  index: number;
  totalScenes: number;
  fadeFrames: number;
  isVertical: boolean;
}> = ({ scene, index, totalScenes, fadeFrames, isVertical }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const totalFrames = Math.max(1, Math.round(scene.duration * fps));

  const fadeInOpacity = (index === 0 || fadeFrames <= 0)
    ? 1
    : interpolate(frame, [0, Math.max(1, fadeFrames)], [0, 1], {
        easing: Easing.inOut(Easing.cubic),
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
      });
  const fadeOutOpacity = (index === totalScenes - 1 || fadeFrames <= 0)
    ? 1
    : interpolate(frame, [Math.min(totalFrames - 1, Math.max(1, totalFrames - fadeFrames)), totalFrames], [1, 0], {
        easing: Easing.inOut(Easing.cubic),
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
      });
  const opacity = Math.min(fadeInOpacity, fadeOutOpacity);
  const exitZoom = (index === totalScenes - 1 || fadeFrames <= 0)
    ? 1
    : interpolate(frame, [Math.min(totalFrames - 1, Math.max(1, totalFrames - fadeFrames)), totalFrames], [1, 1.025], {
        easing: Easing.in(Easing.cubic),
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
      });

  const resolvedBeats = React.useMemo(() => {
    if (scene.beats && scene.beats.length) {
      return scene.beats.map((b) => ({
        url: b.url,
        startSec: Number(b.startSec),
        endSec: Number(b.endSec),
        fitMode: b.fitMode,
        objectPosition: b.objectPosition || null,
      }));
    }
    const urls = (scene.beatUrls && scene.beatUrls.length
      ? scene.beatUrls
      : [scene.assetUrl, scene.secondaryAssetUrl].filter(Boolean)) as string[];
    const count = Math.max(1, urls.length);
    const durPer = scene.duration / count;
    return urls.map((url, idx) => ({
      url,
      startSec: idx * durPer,
      endSec: (idx + 1) * durPer,
      fitMode: undefined as 'cover' | 'blur-stack' | undefined,
      objectPosition: null as string | null,
    }));
  }, [scene.beats, scene.beatUrls, scene.assetUrl, scene.secondaryAssetUrl, scene.duration]);

  const clipFrames = Math.max(1, Math.round((scene.assetDuration || scene.duration) * fps));
  const hasPerBeatFit = isVertical && resolvedBeats.some((b) => Boolean(b.fitMode));
  const useBlurStack = Boolean(
    !hasPerBeatFit &&
      isVertical &&
      (scene.fitMode === 'blur-stack' ||
        (!scene.fitMode && scene.assetWidth && scene.assetHeight && scene.assetWidth > scene.assetHeight))
  );
  const ratio = scene.assetWidth && scene.assetHeight ? scene.assetHeight / scene.assetWidth : 9 / 16;
  const fgWidth = 1080;
  const fgHeight = Math.round(fgWidth * ratio);
  const fgTop = Math.round((1920 - fgHeight) * 0.42);
  const calloutBox = useBlurStack ? { left: 0, top: fgTop, width: fgWidth, height: fgHeight } : null;

  const renderMedia = (fit: 'cover' | 'contain', extraStyle?: React.CSSProperties) => {
    if (scene.assetType === 'video' && resolvedBeats.length <= 1) {
      const videoEl = (
        <OffthreadVideo
          src={scene.assetUrl}
          muted
          style={{ width: '100%', height: '100%', objectFit: fit, objectPosition: fit === 'cover' ? (scene.objectPosition || '50% 50%') : '50% 50%', ...extraStyle }}
        />
      );
      return clipFrames < totalFrames ? <Loop durationInFrames={clipFrames}>{videoEl}</Loop> : videoEl;
    }

    const numShots = Math.max(1, resolvedBeats.length);
    const avgFrames = totalFrames / numShots;
    const whipFrames = numShots > 1 ? Math.min(8, Math.max(5, Math.floor(avgFrames * 0.14))) : 0;

    return (
      <>
        {resolvedBeats.map((beat, shotIdx) => {
          const segStart = shotIdx === 0 ? 0 : Math.round(beat.startSec * fps);
          const rawSegEnd = shotIdx === numShots - 1 ? totalFrames : Math.round(beat.endSec * fps);
          const segEnd = Math.max(segStart + 1, rawSegEnd);
          const inWindow = shotIdx === 0 ? 0 : Math.max(0, segStart - whipFrames);
          const outWindow = shotIdx === numShots - 1 ? totalFrames : Math.min(totalFrames, segEnd + whipFrames);
          if (frame < inWindow || frame > outWindow) return null;

          const shotPreset = MOTION_PRESETS[(index + shotIdx) % MOTION_PRESETS.length];
          let shotScale = 1;
          let shotTx = 0;
          let shotTy = 0;
          if (shotPreset === 'zoom-in') {
            shotScale = interpolate(frame, [segStart, segEnd], [1.0, 1.09], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
          } else if (shotPreset === 'zoom-out') {
            shotScale = interpolate(frame, [segStart, segEnd], [1.09, 1.01], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
          } else if (shotPreset === 'pan-right') {
            shotScale = 1.08;
            shotTx = interpolate(frame, [segStart, segEnd], [-18, 18], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
          } else {
            shotScale = 1.08;
            shotTx = interpolate(frame, [segStart, segEnd], [18, -18], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
            shotTy = interpolate(frame, [segStart, segEnd], [-8, 8], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
          }

          let beatOpacity = 1;
          let whipX = 0;
          if (whipFrames > 0) {
            const dir = shotIdx % 2 === 0 ? 1 : -1;
            const enterOp = shotIdx === 0
              ? 1
              : interpolate(frame, [segStart - whipFrames * 0.5, segStart + whipFrames * 0.5], [0, 1], {
                  easing: Easing.out(Easing.cubic),
                  extrapolateLeft: 'clamp',
                  extrapolateRight: 'clamp',
                });
            const exitOp = shotIdx === numShots - 1
              ? 1
              : interpolate(frame, [segEnd - whipFrames * 0.5, segEnd + whipFrames * 0.5], [1, 0], {
                  easing: Easing.in(Easing.cubic),
                  extrapolateLeft: 'clamp',
                  extrapolateRight: 'clamp',
                });
            beatOpacity = Math.min(enterOp, exitOp);

            const whipIn = shotIdx === 0
              ? 0
              : interpolate(frame, [segStart - whipFrames * 0.5, segStart + whipFrames * 0.5], [140 * dir, 0], {
                  easing: Easing.out(Easing.cubic),
                  extrapolateLeft: 'clamp',
                  extrapolateRight: 'clamp',
                });
            const whipOut = shotIdx === numShots - 1
              ? 0
              : interpolate(frame, [segEnd - whipFrames * 0.5, segEnd + whipFrames * 0.5], [0, -140 * dir], {
                  easing: Easing.in(Easing.cubic),
                  extrapolateLeft: 'clamp',
                  extrapolateRight: 'clamp',
                });
            whipX = whipIn + whipOut;
          }

          const isVideoBeat = /\.(mp4|mov|webm)(\?.*)?$/i.test(beat.url);
          const effectiveFit = (hasPerBeatFit && beat.fitMode)
            ? (beat.fitMode === 'blur-stack' ? 'contain' : 'cover')
            : fit;
          const objPos = effectiveFit === 'cover' ? (beat.objectPosition || scene.objectPosition || '50% 50%') : '50% 50%';
          const finalScale = isVideoBeat ? exitZoom : shotScale * exitZoom;
          const finalTx = isVideoBeat ? whipX : (effectiveFit === 'contain' ? shotTx * 0.4 : shotTx) + (effectiveFit === 'contain' ? whipX * 0.65 : whipX);
          const finalTy = isVideoBeat ? 0 : (effectiveFit === 'contain' ? shotTy * 0.3 : shotTy);
          const baseScale = effectiveFit === 'contain' ? 1 + (finalScale - 1) * 0.6 : finalScale;

          const makeMediaEl = (mode: 'cover' | 'contain', styleOverride?: React.CSSProperties) => {
            const mediaStyle: React.CSSProperties = {
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: mode,
              objectPosition: mode === 'cover' ? (beat.objectPosition || scene.objectPosition || '50% 50%') : '50% 50%',
              opacity: styleOverride ? beatOpacity : beatOpacity,
              transform: `scale(${baseScale}) translate(${finalTx}px, ${finalTy}px)`,
              ...extraStyle,
              ...styleOverride,
            };
            return isVideoBeat ? (
              <OffthreadVideo src={beat.url} muted style={mediaStyle} />
            ) : (
              <Img src={beat.url} style={mediaStyle} />
            );
          };

          const content = hasPerBeatFit && beat.fitMode === 'blur-stack' ? (
            <AbsoluteFill style={{ opacity: beatOpacity, overflow: 'hidden' }}>
              <AbsoluteFill style={{ overflow: 'hidden' }}>
                {makeMediaEl('cover', {
                  opacity: 1,
                  filter: 'blur(28px) brightness(0.42)',
                  transform: 'scale(1.16)',
                })}
              </AbsoluteFill>
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  top: fgTop,
                  width: fgWidth,
                  height: fgHeight,
                  overflow: 'hidden',
                  boxShadow: '0 22px 64px rgba(0,0,0,0.75)',
                  borderTop: '1px solid rgba(255,255,255,0.16)',
                  borderBottom: '1px solid rgba(255,255,255,0.16)',
                }}
              >
                {makeMediaEl('contain', { opacity: 1 })}
              </div>
            </AbsoluteFill>
          ) : (
            makeMediaEl(effectiveFit, { objectPosition: objPos })
          );

          return isVideoBeat ? (
            <Sequence
              key={`${beat.url}-${shotIdx}`}
              from={inWindow}
              durationInFrames={Math.max(1, outWindow - inWindow + 1)}
              layout="none"
            >
              {content}
            </Sequence>
          ) : (
            <React.Fragment key={`${beat.url}-${shotIdx}`}>{content}</React.Fragment>
          );
        })}
      </>
    );
  };

  return (
    <AbsoluteFill style={{ opacity, backgroundColor: '#05070d', overflow: 'hidden' }}>
      {useBlurStack ? (
        <>
          <AbsoluteFill style={{ overflow: 'hidden' }}>
            {renderMedia('cover', {
              filter: 'blur(28px) brightness(0.42)',
              transform: 'scale(1.16)',
            })}
          </AbsoluteFill>
          <div
            style={{
              position: 'absolute',
              left: 0,
              top: fgTop,
              width: fgWidth,
              height: fgHeight,
              overflow: 'hidden',
              boxShadow: '0 22px 64px rgba(0,0,0,0.75)',
              borderTop: '1px solid rgba(255,255,255,0.16)',
              borderBottom: '1px solid rgba(255,255,255,0.16)',
            }}
          >
            {renderMedia('contain')}
          </div>
        </>
      ) : (
        renderMedia('cover')
      )}

      {/* Subtle cinematic vignette for readability */}
      <AbsoluteFill
        style={{
          background: isVertical
            ? 'linear-gradient(180deg, rgba(0,0,0,0.28) 0%, rgba(0,0,0,0) 24%, rgba(0,0,0,0) 62%, rgba(0,0,0,0.58) 100%)'
            : 'linear-gradient(180deg, rgba(0,0,0,0.2) 0%, rgba(0,0,0,0) 20%, rgba(0,0,0,0) 72%, rgba(0,0,0,0.5) 100%)',
          pointerEvents: 'none',
        }}
      />

      {(() => {
        const beat0 = resolvedBeats[0];
        const beat0IsVideo = scene.assetType === 'video' || (beat0 ? /\.(mp4|mov|webm)(\?.*)?$/i.test(beat0.url) : false);
        const beat0EndFrame = Math.round((beat0?.endSec ?? scene.duration) * fps);
        const showCallout = !beat0IsVideo && frame <= beat0EndFrame;
        return showCallout ? (
          <HudCalloutOverlay
            sceneKey={String(scene.id || index)}
            callouts={scene.callouts || []}
            words={scene.words || []}
            sceneDuration={scene.duration}
            box={calloutBox}
          />
        ) : null;
      })()}
      <KineticCaptions words={scene.words || []} isVertical={isVertical} />
      {scene.audioUrl ? (
        <Audio
          src={scene.audioUrl}
          volume={(f) => {
            const fadeIn = interpolate(f, [0, 2], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
            const fadeOut = interpolate(f, [Math.max(2, totalFrames - 4), totalFrames], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
            return Math.min(fadeIn, fadeOut);
          }}
        />
      ) : null}
    </AbsoluteFill>
  );
};

const RelatedVideoPointer: React.FC<{ text: string }> = ({ text }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const bounce = Math.sin((frame / fps) * Math.PI * 3.2) * 10;
  const fade = interpolate(frame, [0, 10], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });

  return (
    <div
      style={{
        position: 'absolute',
        left: 64,
        bottom: 245,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 8,
        opacity: fade,
        pointerEvents: 'none',
        zIndex: 40,
      }}
    >
      <div
        style={{
          padding: '8px 16px',
          borderRadius: 10,
          backgroundColor: 'rgba(12, 16, 26, 0.85)',
          border: '1.5px solid #FFE14D',
          color: '#FFE14D',
          fontFamily: "'Inter', 'DejaVu Sans', sans-serif",
          fontWeight: 800,
          fontSize: 28,
          boxShadow: '0 6px 20px rgba(0,0,0,0.65)',
        }}
      >
        {text}
      </div>
      <div
        style={{
          marginLeft: 26,
          fontSize: 42,
          transform: `translateY(${bounce}px)`,
          filter: 'drop-shadow(0 4px 8px rgba(0,0,0,0.9))',
        }}
      >
        👇
      </div>
    </div>
  );
};

export const CinematicVideo: React.FC<CinematicVideoProps> = ({
  aspectRatio,
  fadeSeconds,
  audioUrl,
  relatedVideoCta,
  scenes,
}) => {
  const { fps, durationInFrames } = useVideoConfig();
  const isVertical = aspectRatio === '9:16';
  const fadeFrames = Math.round((fadeSeconds || 0) * fps);

  let cursorFrames = 0;
  const scheduled = scenes.map((scene, index) => {
    const durationInFramesScene = Math.max(15, Math.round(scene.duration * fps));
    const from = index === 0 ? 0 : Math.max(0, cursorFrames - fadeFrames);
    cursorFrames = from + durationInFramesScene;
    return { scene, index, from, durationInFrames: durationInFramesScene };
  });

  const hasPerSceneAudio = scenes.some(scene => Boolean(scene.audioUrl));
  const ctaDurationFrames = Math.min(durationInFrames, Math.round(5 * fps));
  const ctaFromFrame = Math.max(0, durationInFrames - ctaDurationFrames);

  return (
    <AbsoluteFill style={{ backgroundColor: '#05070d' }}>
      {scheduled.map(({ scene, index, from, durationInFrames: sceneFrames }) => (
        <Sequence key={scene.id || index} from={from} durationInFrames={sceneFrames}>
          <SceneSlide
            scene={scene}
            index={index}
            totalScenes={scenes.length}
            fadeFrames={fadeFrames}
            isVertical={isVertical}
          />
        </Sequence>
      ))}
      {!hasPerSceneAudio && audioUrl ? <Audio src={audioUrl} /> : null}
      {isVertical && relatedVideoCta?.enabled ? (
        <Sequence from={ctaFromFrame} durationInFrames={ctaDurationFrames}>
          <RelatedVideoPointer text={relatedVideoCta.text || 'Tap full video here'} />
        </Sequence>
      ) : null}
    </AbsoluteFill>
  );
};

