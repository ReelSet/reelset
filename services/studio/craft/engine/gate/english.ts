import { createRequire } from 'node:module'

/*
 * The dictionary is a broad scrabble-style list: it holds names and shorthands of three or four
 * letters (nova, geo, tex, sha, ufo, dup). Tokens that short only count as English when they are
 * on this reviewed list. Initialisms stay off it on purpose (apt, dos, mac, rat, ram, rom, pin).
 */
const SHORT_WORDS = new Set(
  (
    'ace act add age ago aid aim air all and any arc are arm art ask bad bag ban bar bat bay bed ' +
    'bee beg bet big bin bit boa bot bow box boy bug bus but buy cab can cap car cat cop cow cry ' +
    'cup cut dad day die dig dim dip dog dot dry due duo ear eat eel egg end era eve eye fan far ' +
    'fat few fit fix fly fog for fox fun fur gap gas get gym had has hat hay hen her hid him hip ' +
    'his hit hot how hub hue hug ice ink inn its jam jar jaw jet job joy key kid kit lab lag lap ' +
    'law lay led leg let lid lie lip log lot low mad man map mat may men met mix mud net new nod ' +
    'nor not now nut oak odd off oil old one our out owl own pad pan pay pen pet pie pig pit ply ' +
    'pot pre put raw ray red rib rid rim rip rob rod row rub rug run sad sea see set she shy sin ' +
    'sip sir sit six sky sly son sow spy sum sun tag tap tax tea ten the tie tin tip toe ton too ' +
    'top toy try tub two use van vow war was way web wet who why win wit won yes yet you zip zoo ' +
    'able acid also area army atom away back bait bake ball band bank bare barn base bath beam ' +
    'bean bear beat been bell belt bend best bike bill bind bird bite blow blue boat body boil ' +
    'bold bolt bone book boom boot born boss both bowl bulk burn bush busy cage cake call calm ' +
    'came camp card care cart case cash cast cell chat chip city clay clip club coal coat code ' +
    'coin cold come cook cool cope copy cord core corn cost crew crop cube cure dark data date ' +
    'dawn days dead deal dear deck deep deer desk dial diet dirt disk dock docs does done door ' +
    'dose down draw drew drop drum dual duck dust duty each earn ease east easy edge else even ' +
    'ever evil exit face fact fade fail fair fall fame farm fast fate feed feel feet fell felt ' +
    'file fill film find fine fire firm fish five flag flat flew flip flow foam fold folk food ' +
    'foot form fort four free from fuel full fund gain game gate gave gear gift girl give glad ' +
    'glow goal goat gold gone good grab gray grew grid grow gulf hair half hall hand hang hard ' +
    'harm hate have head heal hear heat held hell help here hero hide high hill hint hold hole ' +
    'holy home hook hope horn host hour huge hunt hurt idea inch info into iron item join jump ' +
    'jury just keen keep kept kick kill kind king knee knew know lack lady laid lake lamp land ' +
    'lane last late lead leaf lean left lend less life lift like line link lion list live load ' +
    'loan lock logo long look loop lord lose loss lost loud love luck made mail main make male ' +
    'many mark mask mass mate meal mean meat meet melt memo menu mere mesh mild mile milk mill ' +
    'mind mine mint miss mode mood moon more most move much must myth nail name navy near neck ' +
    'need nest news next nice nine node none noon norm nose note noun odds okay once only onto ' +
    'open oral outs oven over pace pack page paid pain pair pale palm park part pass past path ' +
    'peak pick pile pine pink pipe plan play plot plug plus poem poet pole poll pond pool poor ' +
    'port post pour pray pull pure push quit race rack rail rain rank rare rate read real rear ' +
    'rely rent rest rice rich ride ring rise risk road rock role roll roof room root rope rose ' +
    'rude rule runs rush safe sail sake sale salt same sand save seal seat seed seek seem seen ' +
    'self sell send sent shed ship shop shot show shut sick side sign silk sing sink site size ' +
    'skin skip slip slow snap snow soap sock soft soil sold sole some song soon sort soul soup ' +
    'span spin spot star stay stem step stir stop such suit sure swap swim tail take tale talk ' +
    'tall tank tape task team tear tell tend tent term test text than that them then they thin ' +
    'this thus tide tied tier tile till time tiny tips tire told tone took tool tops tour town ' +
    'trap tree trim trip true tube tune turn twin type unit upon urge used user vary vast very ' +
    'view vote wage wait wake walk wall want warm warn wash wave ways weak wear week well went ' +
    'were west what when whom wide wife wild will wind wine wing wipe wire wise wish with wood ' +
    'wool word wore work worn wrap yard yeah year your zero zone'
  ).split(' '),
)

let dictionary: ReadonlySet<string> | undefined

function words(): ReadonlySet<string> {
  dictionary ??= new Set(
    createRequire(import.meta.url)('an-array-of-english-words') as readonly string[],
  )
  return dictionary
}

const isBase = (w: string): boolean => (w.length <= 4 ? SHORT_WORDS.has(w) : words().has(w))

function bases(w: string): string[] {
  const out = [w]
  const strip = (suffix: string, ...restore: string[]) => {
    if (!w.endsWith(suffix) || w.length - suffix.length < 3) return
    const root = w.slice(0, -suffix.length)
    out.push(root)
    for (const r of restore) out.push(root + r)
    if (/([b-df-hj-np-tv-z])\1$/.test(root)) out.push(root.slice(0, -1))
  }
  strip('ies', 'y')
  strip('es')
  strip('s')
  strip('ing', 'e')
  strip('ed', 'e')
  strip('er', 'e')
  strip('ers', 'e')
  strip('ion', 'e')
  strip('ions', 'e')
  strip('ation', 'e')
  strip('ations', 'e')
  strip('ly')
  return out
}

export function isEnglishWord(lower: string): boolean {
  return bases(lower).some(isBase)
}
