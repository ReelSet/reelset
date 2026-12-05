import { Composition } from 'remotion'
import { TOTAL_FRAMES } from './kit/data'
import { ALL, OneScene, Reel, sceneFrames } from './kit/Reel'
import { FPS, H, W } from './kit/tokens'

export function Root() {
  return (
    <>
      <Composition
        id="Reel"
        component={Reel}
        durationInFrames={TOTAL_FRAMES}
        fps={FPS}
        width={W}
        height={H}
      />
      {ALL.map((s) => (
        <Composition
          key={s.id}
          id={`S-${s.id}`}
          component={OneScene}
          defaultProps={{ id: s.id }}
          durationInFrames={sceneFrames(s)}
          fps={FPS}
          width={W}
          height={H}
        />
      ))}
    </>
  )
}
