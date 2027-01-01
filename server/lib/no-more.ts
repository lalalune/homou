type By = 'sms' | 'email'
const NOUN = { sms: 'texts?|text messages?|sms|messages?', email: 'e-?mails?|messages?' }
const VERB = { sms: 'text|txt|message|contact', email: 'e-?mail|message|contact|write' }
const WORK = { sms: 'texting|txting|messaging', email: 'e-?mailing|messaging' }
const WHO = { sms: 'me|us|(?:my|this) (?:phone |cell |mobile )?(?:number|info(?:rmation)?)', email: 'me|us|(?:my|this) (?:e-?mail(?: address)?|address|name|info(?:rmation)?)' }
const LIST = String.raw`(?:from|off)(?: of)? (?:your|the|this|all) (?!wait|guest)(?:\w+ ){0,2}(?:lists?|database|system|records)`
const PLEASE = 'please|pls|plz|kindly'
const FILL = String.raw`(?:${PLEASE}|just|hey|hi|hello|ok|okay|no(?! longer| more| me)|but|and|so|sorry|thanks|thank you|(?:can|could|would|will) you|i said|(?:(?:i'm|im|i am|we're|we are) )?(?:not|no longer) interested|(?:(?:this is|you have|you've got|you got) )?(?:the )?wrong (?:number|person|address)|enough(?: is enough)?|go away|who(?:'s| is) this|who are you|(?:how|where) did you get (?:my|this) number|(?:i|we)(?:'ve| have)? (?:already )?(?:said no|(?:asked|told) you(?: (?:already|before|twice|to stop))*)|i (?:never|didn't|did not) (?:sign(?:ed)? up|ask(?:ed)?|subscribed?)(?: (?:for|to) (?:this|these|it|that))?|bitte|por favor|s'il vous pla[iî]t)`
const TAIL = String.raw`(?:,? (?:from you|again|any ?more|ever|now|please|pls|plz|thanks|thank you|thx|immediately|asap|bitte|danke|por favor|gracias|merci|grazie))*`
const start = String.raw`(?:^|[.!?;\n] ?)(?:${FILL},? )*`, over = String.raw`${TAIL}(?=\s*(?:[.!;\n]|$))`, end = String.raw`${TAIL}(?=\s*(?:[.!?;\n]|$))`, listed = String.raw`${LIST}${TAIL}(?! [\w|])`
const each = <T>(make: (by: By) => T) => ({ sms: make('sms'), email: make('email') })
const OUT = each(by => `(?:unsubscribe|opt out)(?: (?:of|from)(?: this| these| those| all| it| your| the)+(?: (?:${NOUN[by]}))?)?`)

const SENTENCE = each(by => new RegExp([
  String.raw`(?:${start}|\b(?:${PLEASE}) )(?:${[
    `(?:stop|quit)(?: sending)?(?: me| us)?(?: with)?(?: all| any| more| the| these| those| your| of)+ (?:${NOUN[by]})${end}`,
    `(?:stop|quit) (?:calling and )?(?:${WORK[by]}) (?:me|us|this number)${end}`,
    `(?:do not|don't|dont|never) (?:${VERB[by]}) (?:${WHO[by]})${end}`,
    `(?:remove|delete|take) (?:${WHO[by]}) ${listed}`,
    String.raw`(?:unsubscribe (?:me|us)\b|(?:opt (?:me|us) out(?: (?:of|from)(?: this| these| those| all| any| it| your| the)+(?: (?:${NOUN[by]}))?)?|leave (?:me|us) alone)${end})`,
    `(?:can|could|may) (?:i|we) (?:be|get) (?:removed|taken|unsubscribed) ${listed}`,
    `how (?:do|can) (?:i|we) ${OUT[by]}${end}`,
  ].join('|')})`,
  String.raw`${start}(?<=\b(?:${PLEASE}),? )(?:stop(?: it| this| (?:${WORK[by]}))?|unsubscribe)${TAIL}[.! ]*(?:\n|$)`,
  String.raw`(?:\b(?:i|we)(?:'m| am|'re| are)? |^(?:${FILL},? )*)(?:no longer|not|do not|don't|dont) (?:want|wish|care|interested in)(?: to)?(?:(?: get| getting| receive| receiving| any| more| further| these| those| your| such| of| the| all)* (?:${NOUN[by]})| hear(?:ing)? from (?:you|your (?:team|company)))${over}`,
  String.raw`\b(?:i|we)(?:'d| would)? (?:like|want|wish|need) to (?:${OUT[by]}${over}|(?:be|get) (?:removed|taken|unsubscribed) ${listed}(?!\?))`,
].join('|'), 'i'))
const SHORT = each(by => new RegExp(`^(?:${[
  '(?:stop ?)+|stopall|stop (?:it|this|that|these|everything)',
  `(?:stop|quit)(?: sending)?(?: me| us)?(?: calling and)? (?:${NOUN[by]}|${WORK[by]}|stuff|things|anything|this|that|these)`,
  `(?:do not|don't|dont|never) (?:${VERB[by]})|no more (?:${NOUN[by]})`,
  `(?:remove|delete) (?:${WHO[by]})${by === 'sms' ? '|lose (?:my|this) number' : ''}`,
  `unsubscribe|opt[ -]?out|take (?:me|us) off|cease and desist|(?:can|could|may) (?:i|we) ${OUT[by]}`,
  'stopp|abmelden|(?:me )?d[ée](?:sabonner|sinscrire)|dar(?:me)? de baja|no me escriban?(?: m[aá]s)?|cancellami|disiscrivimi|afmelden|uitschrijven|(?:me )?descadastrar',
].join('|')})$`))

const plain = (text: string) => text.replace(/[’‘]/g, "'").replace(/[^\S\n]+/g, ' ').trim()
const words = (text: string) => plain(text.replace(/[😠😡🤬😤🙄👎🛑⛔🚫✋🙏\u{1F3FB}-\u{1F3FF}\uFE0F]/gu, '')).replace(/^(?:hi|hey|hello|dear) (?!stop|please)\w+, ?/i, '')
const FIRST = new RegExp(String.raw`^(?:${FILL}(?: |$))+`), LAST = new RegExp(`${TAIL}$`)
const parts = (text: string) => words(text).toLowerCase().split(/[.!?,;:\n]+/).map(p => p.trim().replace(FIRST, '').replace(LAST, '')).filter(Boolean)

export const asksInASentence = (text: string, by: By) => SENTENCE[by].test(words(text))
const asks = (part: string, by: By) => SHORT[by].test(part) || SENTENCE[by].test(part)
export function onlyAsksToStop(text: string, by: By) {
  const all = parts(text)
  return all.length > 0 && all.every(p => asks(p, by))
}

const AGE = String.raw`(?:[1-9]|1[0-7])[ -]?(?:years?[ -]old|yrs?[ -]old|y\/?o)\b`
const CHILD = String.raw`(?:minor|child|kid|underage (?:person|child|kid|girl|boy)|${AGE}(?: (?:son|daughter|kid|child|boy|girl|student|nephew|niece|grandson|granddaughter))?)`
const PHONE = '(?:(?:phone|cell|mobile)(?: phone| number)*|number)'
const SCHOOL = '(?:elementary|middle|high) ?school'
const I_AM = String.raw`\b(?:i'm|im|i am) (?:only |just |actually |still )*`
const MAYBE = `(?:[89]|1[0-7]|in ${SCHOOL}|in (?:the )?(?:[4-9]|1[0-2])th grade)(?: right(?: now)?| now| rn)?`
const MORE = String.raw`[.,!]? (?:(?:and|so|please|pls|sorry|ask|i'm|im) )*(?:stop|lol|btw|my (?:mom|mum|dad|mother|father|parents)|i (?:don't|dont|do not) (?:want|need)|is (?:that|this) ok|not (?:18|an adult|old enough|allowed))\b`
const MINOR = new RegExp(String.raw`${I_AM}(?:${[
  String.raw`(?:(?:a )?minor|underage|under (?:the age of )?18(?: years(?: old)?)?)(?:(?! ?[\w%-])| (?:and|so|but|please|pls|sorry|stop|lol|btw)\b)`,
  String.raw`not (?:18 yet|yet 18)\b|${AGE}|an? ${AGE}(?: (?:boy|girl|kid|child|student)\b(?!')|(?!'| \w))`,
  String.raw`(?:(?:a )?(?:kid|child|teen(?:ager)?)|an? ${SCHOOL} student)(?=\s*(?:[.!?;\n]|$)|${MORE})`,
  `${MAYBE}${MORE}`,
].join('|')})`, 'i')
const THEIR_PHONE = new RegExp(String.raw`${start}(?:${[
  String.raw`(?:(?:stop|quit|why are you|you(?:'?re| are|'ve been| have been| keep)) )?(?:\w+ and )?(?:texting|calling|e-?mailing|messaging|contacting) an? ${CHILD}`,
  `(?:this|the) ${PHONE} (?:belongs to|is used by) an? ${CHILD}`,
].join('|')})(?=\s*(?:[.!,;\n]|$)| (?:and|so|please|pls|stop)\b)`, 'i')
const ONLY_MINOR = new RegExp(`^(?:${[
  `${I_AM}${MAYBE}`,
  `this is (?:a |an )${CHILD}`,
  `(?:this|it)(?: ${PHONE})?(?:'s| is) (?:a |an |my )${CHILD}(?:'s|s'|s) ${PHONE}`,
  `(?:(?:this|the) )?${PHONE} (?:belongs to|is used by) (?:a |an |my )?${CHILD}`,
  String.raw`(?:stop|quit|why are you|you(?:'?re| are|'ve been| have been| keep)) (?:\w+ and )?(?:texting|calling|e-?mailing|messaging|contacting) (?:a |an |my )?${CHILD}(?:(?:'s|s'|s) ${PHONE})?`,
].join('|')})$`)
const TAKE_OFF = new RegExp(`^(?:remove|delete|take) (?:it|(?:the|this|my) number)(?: off| ${LIST})?$`)
function unsigned(text: string) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean), end = lines.findIndex((l, i) => i > 0 && /^(?:--|—|sent from|get outlook|best|regards|kind regards|thanks|thank you|cheers|sincerely)/i.test(l)), kept = end < 0 ? lines : lines.slice(0, end)
  return (kept.length > 1 && /^[A-Z][\w'-]*(?: [A-Z][\w'.-]*)?$/.test(kept.at(-1)!) ? kept.slice(0, -1) : kept).join('\n')
}
export function saysMinor(text: string) {
  const own = plain(text.slice(0, 5000).replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, '')), all = parts(unsigned(own))
  return MINOR.test(own) || THEIR_PHONE.test(own) || (all.some(p => ONLY_MINOR.test(p)) && all.every(p => ONLY_MINOR.test(p) || TAKE_OFF.test(p) || asks(p, 'sms') || asks(p, 'email')))
}
const ENOUGH = /\b(?:stop|quit)\b(?! (?:by|in|at|over)\b)|\b(?:remove|delete) (?:it|this|the|my)\b|\btake (?:it|this|the|my|me|us|him|her)\b.{0,20} off\b|\bleave (?:me|us|him|her|them) alone\b|\b(?:don't|dont|do not|never) (?:want (?:this|these|any)|(?:text|message|contact|e-?mail|write) (?:me|us|him|her|them)(?! (?:before|until|till|on|at|during|after)))\b/i
export function minorSaysStop(text: string) {
  const own = unsigned(plain(text.slice(0, 5000)))
  return ENOUGH.test(own) || asksInASentence(own, 'sms') || asksInASentence(own, 'email')
}
