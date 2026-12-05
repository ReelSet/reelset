import { Chip } from './chrome'
import { useClock, type CraftScene } from './clock'
import { DATA, STYLE } from './data'
import { Bg, Rise } from './draw'
import { fit, measure, wrap } from './measure'
import { sourceBlocks } from './urls'
import { COL, CONTENT_TOP, CW, L, ZONE_BOTTOM, eo, pr } from './tokens'

const NAME_MAX = [120, 100, 84, 72, 60]
const SRC_SIZES = [26, 24, 22, 20]
const SRC_LH = 1.22
const SRC_GAP = 18

type SrcLay = { size: number; blocks: string[][]; h: number }

function sourceLayout(size: number): SrcLay {
  const blocks = sourceBlocks(DATA.end.sources, STYLE.sources, (s) => measure(s, 'BrikB', size), CW)
  const lines = blocks.reduce((a, b) => a + b.length, 0)
  const h = blocks.length
    ? 30 + 18 + lines * size * SRC_LH + (blocks.length - 1) * SRC_GAP + 22 + 30 + 44
    : 0
  return { size, blocks, h }
}

/** The production end card: source chip, reel name, subtitle and every source as its full URL. */
function Draw() {
  const { lt, scene } = useClock()
  const T = scene.t0
  const zh = ZONE_BOTTOM + 160 - CONTENT_TOP
  const sub = DATA.end.subtitle
  const subSize = sub ? Math.max(30, Math.min(44, fit(sub, 'BrikB', CW * 2.6, 44, 30))) : 0
  const subLines = sub ? wrap(sub, 'BrikB', subSize, CW).slice(0, 3) : []
  const subH = subLines.length ? subLines.length * subSize * 1.15 + 36 : 0
  const heightOf = (nameLines: number, nameSize: number, src: SrcLay) =>
    110 + nameLines * nameSize + 36 + subH + src.h
  let src = sourceLayout(SRC_SIZES[0]!)
  let nameSize = NAME_MAX[0]!
  let nameLines = wrap(DATA.end.name, 'BrikX', nameSize, CW, -0.035)
  search: for (const ss of SRC_SIZES) {
    src = sourceLayout(ss)
    for (const max of NAME_MAX) {
      nameSize = max
      nameLines = wrap(DATA.end.name, 'BrikX', max, CW, -0.035)
      if (nameLines.length <= 3 && heightOf(nameLines.length, nameSize, src) <= zh) break search
    }
  }
  const total = heightOf(nameLines.length, nameSize, src)
  let y = CONTENT_TOP + Math.max(0, (zh - total) / 2)
  const chipY = y
  y += 110
  const nameY = y
  y += nameLines.length * nameSize + 36
  const subY = y
  y += subH
  const srcY = y + 48
  let line = 0
  const srcRows: { str: string; base: number; i: number }[] = []
  src.blocks.forEach((block, i) =>
    block.forEach((str) => {
      srcRows.push({
        str,
        base: srcY + src.size * 0.86 + line * src.size * SRC_LH + i * SRC_GAP,
        i,
      })
      line++
    }),
  )
  const noteBase =
    srcY + line * src.size * SRC_LH + (src.blocks.length - 1) * SRC_GAP + 22 + 30 * 0.86
  return (
    <>
      <Bg color={COL.ink} />
      <g opacity={eo(pr(lt, 0, 0.5))}>
        <Chip x={L} y={chipY} label={DATA.source.label} size={1.9} />
      </g>
      {nameLines.map((l, i) => (
        <Rise
          key={`n${i}`}
          str={l}
          x={L}
          base={nameY + nameSize * 0.86 + i * nameSize}
          size={nameSize}
          fam="BrikX"
          color={COL.white}
          t0={T + 0.12 + i * 0.06}
          ls={-0.035}
        />
      ))}
      {subLines.map((l, i) => (
        <Rise
          key={`s${i}`}
          str={l}
          x={L}
          base={subY + subSize * 0.86 + i * subSize * 1.15}
          size={subSize}
          fam="BrikB"
          color="rgba(246,244,238,0.7)"
          t0={T + 0.4 + i * 0.03}
        />
      ))}
      {srcRows.length ? (
        <>
          <Rise
            str="Sources"
            x={L}
            base={srcY - 18}
            size={30}
            fam="BrikB"
            color={COL.lime}
            t0={T + 0.5}
          />
          {srcRows.map((r, k) => (
            <Rise
              key={`r${k}`}
              str={r.str}
              x={L}
              base={r.base}
              size={src.size}
              fam="BrikB"
              color="rgba(246,244,238,0.85)"
              t0={T + 0.55 + r.i * 0.05}
              dur={0.4}
            />
          ))}
          <Rise
            str="Sources in the caption"
            x={L}
            base={noteBase}
            size={30}
            fam="BrikB"
            color="rgba(246,244,238,0.6)"
            t0={T + 0.75}
          />
        </>
      ) : null}
    </>
  )
}

export const END_SCENE: CraftScene = {
  id: 'end',
  t0: DATA.endCardAt,
  t1: DATA.duration,
  tone: 'ink',
  cap: false,
  Draw,
}
