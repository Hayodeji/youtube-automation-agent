import React from 'react';
import { Composition } from 'remotion';
import { CinematicVideo, CinematicVideoProps } from './CinematicVideo';

const DEFAULT_FPS = 30;

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="CinematicVideo"
      component={CinematicVideo}
      durationInFrames={900}
      fps={DEFAULT_FPS}
      width={1080}
      height={1920}
      defaultProps={{
        aspectRatio: '9:16',
        fadeSeconds: 0.4,
        audioUrl: null,
        relatedVideoCta: null,
        scenes: [],
      } satisfies CinematicVideoProps}
      calculateMetadata={({ props }) => {
        const isVertical = props.aspectRatio === '9:16';
        const fadeFrames = Math.round((props.fadeSeconds || 0) * DEFAULT_FPS);
        let totalFrames = 0;
        for (let i = 0; i < (props.scenes || []).length; i++) {
          const sceneFrames = Math.max(15, Math.round(props.scenes[i].duration * DEFAULT_FPS));
          const start = i === 0 ? 0 : Math.max(0, totalFrames - fadeFrames);
          totalFrames = start + sceneFrames;
        }
        return {
          width: isVertical ? 1080 : 1920,
          height: isVertical ? 1920 : 1080,
          fps: DEFAULT_FPS,
          durationInFrames: Math.max(30, totalFrames),
        };
      }}
    />
  );
};

