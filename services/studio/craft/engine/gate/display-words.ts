/*
 * Ordinary English words that scenes set in capitals as labels. Acronyms, names and
 * technical terms stay out of this list on purpose: those must come from the script.
 * Calendar names and UI labels are reviewed lists below; add to them by hand, never by pattern.
 */
const WORDS = [
  'all any new old big low top end set get got use run key lock open shut safe risk bad good best now',
  'then soon late early later next last first back past data code text file page time year years day',
  'days week hour mark flag tag chip card box bar row col grid path pipe node link line loop step',
  'stop start ready done fail failed pass fix test plan idea fact true false real fake same each',
  'both none some more most less much many only just even also than with from into over under after',
  'before until while where which what when here there near far high mid deep thin wide short long',
  'tiny huge main core base root tree leaf seed cell unit part whole half free paid cost cheap rich',
  'poor hard soft easy slow fast hot cold dark bright full empty blank zone area gap side left right',
  'up down out off every other another source sources network networks everyone everything anyone',
  'someone something nothing else advisory operating system systems device devices software',
  'hardware apps app threat threats risk risks attack attacks attacker attackers enemy enemies',
  'spy spies silicon locked unlocked secret secrets secure security public private hidden visible',
  'message messages sender receiver reader writer memory storage store stored vault safe',
  'identity trust trusted verify verified check checked proof prove proved read write wrote sent',
  'send receive received copy copies copied hand handed give given take taken keep kept hold held',
  'break broke broken crack cracked solve solved unsolved problem problems answer answers question',
  'questions result results output input process step steps stage stages phase phases layer layers',
  'stack stacks level levels tier tiers block blocks bucket packet packets stream streams flow flows',
  'route routes path paths bridge gate gates door doors wall walls shield shields guard guards',
  'watch watching listen listening hear heard see seen show shown look looking find found search',
  'searching hunt hunting collect collecting collected gather gathered harvest harvested later',
  'today tomorrow yesterday tonight always never again still already almost enough maybe sure',
  'likely unlikely possible impossible ready late early quick quickly slowly soon weeks months',
  'decade decades century centuries minute minutes second seconds moment moments future present',
  'history story stories world global local nation national country countries government agency',
  'agencies company companies vendor vendors owner owners operator operators user users people',
  'person human humans team teams expert experts leader leaders customer customers market',
  'markets price prices money cash bank banks power energy fuel light dark signal signals noise',
  'quiet loud wave waves pulse beat clock timer speed rate rates limit limits cap caps floor',
  'ceiling edge edges corner corners center centre middle outer inner upper lower top bottom',
  'front rear forward backward upward downward inward outward sideways across around through',
  'between beyond behind above below inside outside against toward towards along among within',
  'without despite during since because though although unless whether either neither plus minus',
  'times equals double triple single multiple several few little less least more most enough',
  'plenty entire total whole complete partial final initial current recent latest previous',
  'upcoming ongoing active passive static dynamic simple complex hard easy tough rough smooth',
  'sharp clear clean dirty fresh stale broken fixed stuck free open closed sealed locked',
  'mixed random scrambled shuffled sorted ordered ranked rated scored graded passed failed',
  'accepted rejected approved denied allowed blocked banned trusted unknown known unseen seen',
  'spoken written printed drawn built made grown shrunk bigger smaller larger faster slower',
  'higher lower stronger weaker safer riskier older newer earlier later closer farther',
  'truth lie lies lying honest fake genuine original copy clone twin double pair pairs',
  'match matches miss missed hit hits win wins lose lost gain gained drop dropped rise rose',
  'climb fall fell grow grew shrink shrank spread spreads move moved moving stay stayed',
  'wait waiting waited hurry rush race races chase chased escape escaped hide hid',
  'hiding seek sought target targets aim aimed goal goals plan plans map maps guide guides',
  'rule rules law laws policy policies standard standards update updates upgrade upgrades patch',
  'patches version versions release released launch launched build builds ship shipped deploy',
  'deployed install installed replace replaced replacement swap swapped change changed',
  'changes switch switched turn turned flip flipped shift shifted transition transitions',
  'migrate migration migrating adopt adopted adoption support supported ready readiness',
  'prepare prepared preparation protect protected protection defend defense defence defended',
  'guarded safe safety danger dangerous harm harmful damage damaged loss losses cost costs',
  'costly expensive cheap price value values worth worthless valuable useful useless',
  'sensitive fragile robust strong weak tough solid liquid meet noon midnight morning evening night hello world sample example demo',
]

const CALENDAR = [
  'january february march april june july august september october november december',
  'jan feb mar apr jun jul aug sep sept oct nov dec',
  'monday tuesday wednesday thursday friday saturday sunday',
  'mon tue tues wed thu thur thurs fri sat sun',
]

const UI_LABELS = [
  'editor editors terminal terminals entry entries pipeline pipelines definition definitions',
  'dense sparse per summary overview details detail status label labels title titles name names',
  'timeline axis chart charts table tables list lists item items header footer menu tab tabs',
  'panel panels sidebar toolbar button buttons field fields form forms settings config log logs',
  'query queries request requests response responses error errors warning warnings info total',
  'count counts average min max index record records column columns series metric metrics',
  'score scores report reports session sessions event events task tasks job jobs queue queues',
]

export const DISPLAY_WORDS: ReadonlySet<string> = new Set(
  [...WORDS, ...CALENDAR, ...UI_LABELS].join(' ').split(/\s+/).filter(Boolean),
)
