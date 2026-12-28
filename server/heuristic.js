// Fallback triage when no Claude API key is configured (or the API is down). Keyword scoring + gazetteer placement.
// Deliberately conservative: it would rather show a bit too much than miss a major event.
import { findPlaceInText } from './gazetteer.js';
import { INTL_RULES, INTL_BREAKING, INTL_DEATHS } from './heuristic-intl.js';
import { clipText } from './util.js';

const RULES = [
  ['conflict', 5, /\b(airstrike|air strike|missile|drone strike|shelling|artillery|invasion|offensive|ceasefire|cease-fire|troops|frontline|front line|bombard|warship|fighter jet|military strike|rocket attack|killed in strike|strikes? on)\b/i],
  ['terror', 5, /\b(terror|suicide bomb|car bomb|bombing|mass shooting|gunman|hostage|beheaded|jihadist|isis|isil|al-qaeda|al-shabaab|boko haram)\b/i],
  ['disaster', 4, /\b(earthquake|tsunami|hurricane|typhoon|cyclone|tornado|wildfire|flood|flooding|landslide|volcano|eruption|avalanche|heatwave|blizzard|magnitude)\b/i],
  ['accident', 4, /\b(plane crash|jet crash|helicopter crash|train crash|derail|explosion|blast|collapse|ferry|capsiz|shipwreck|mine collapse|pipeline|oil spill|stampede)\b/i],
  ['unrest', 4, /\b(protest\w*|riot\w*|clash\w*|demonstrat\w*|uprising|coup|martial law|curfew|crackdown|unrest|strike action|general strike|tear gas)\b/i],
  ['politics', 3, /\b(president|prime minister|parliament|election|sanction|summit|treaty|resign|impeach|cabinet|minister|vote|referendum|congress|senate|nato|united nations|un security council|white house|kremlin|diplomat|embassy)\b/i],
  ['security', 3, /\b(nuclear|icbm|ballistic|cyberattack|cyber attack|espionage|spy|assassinat|navy|naval|border|incursion|intercept|air defense|air defence|radar)\b/i],
  ['crime', 2, /\b(murder|stabbing|shooting|kidnap|cartel|smuggl|trafficking|arrested|manhunt|police shot)\b/i],
  ['health', 3, /\b(outbreak|epidemic|pandemic|ebola|cholera|bird flu|h5n1|mpox|measles|who declares|quarantine)\b/i],
  ['economy', 2, /\b(central bank|interest rate|inflation|recession|tariff|markets? (?:plunge|crash|tumble)|default|bailout|strike halts|oil price|opec)\b/i],
];
const BREAKING = /\b(breaking|just in|developing|urgent|live:|at least \d+|dozens|hundreds|thousands|dead|killed|wounded|injured|evacuat|emergency|state of emergency|declares war|mobiliz)\b/i;
const FLUFF = /\b(review|opinion|analysis|explainer|podcast|how to|what to know|quiz|recipe|celebrity|royal family|box office|fashion|horoscope|crossword|wordle|best deals|sale|premier league|nfl|nba|champions league|world cup|olympic|grammy|oscar|album|trailer|episode)\b/i;

// Live alert chatter: air-raid sirens, "drones heading toward", all-clears, missile-launch warnings. Telegram trackers
// post these every few minutes; once one becomes a source, every later post matches it by title and attaches. Dropped
// at ingest (counted as `noise` on the admin page). A strike that hit something is worded differently and gets through.
const ALERT_CHATTER = [
  /повітрян\w*\s+тривог|відбій\s+(повітряної\s+)?тривог|тривога\s+(в|у|на)\s|загроза\s+(застосування|ударн|балістик|ракет|бпла|дронів)|ракетна\s+небезпека|курсом\s+на|у\s+напрямку\s|бпла\s+(курс|на\s|над\s|в\s+напрямку)|шахед\w*\s+(курс|на\s|над\s|рух)|зафіксовано\s+(пуск|зліт)|зліт\s+міг|міг-31|пуски?\s+(крилатих|балістичних)|увага!?\s+(загроза|тривога)|відбій\s+загрози/iu,
  /воздушная\s+тревога|отбой\s+тревоги|ракетная\s+опасность|угроза\s+(применения|бпла|ракет|ударн|баллистик)|бпла\s+(курс|в\s+направлении|над\s)|пуски?\s+(крылатых|баллистических|ракет)|взл[её]т\s+миг|миг-31|шахед\w*\s+(курс|в\s+направлении|над\s)/iu,
  /\bair[- ]?raid\s+(alert|siren|warning)s?\b|\bsirens?\s+(sound|heard|activated|wail|blar|in\s)|\ball[- ]clear\b|\b(missile|rocket|drone)\s+(alert|warning)s?\s+(issued|in|for|sounded)|\bdrones?\s+(heading|spotted|moving|flying)\s+(to|toward|towards|over)\b|\bthreat\s+of\s+(ballistic|missile|drone)|\bballistic\s+missile\s+threat\b|\bshahed\w*\s+(heading|toward|over)\b/i,
  /צבע\s+אדום|אזעק(ה|ות)\s+(ב|נשמע)/u,
];
export function isAlertChatter(text) { return ALERT_CHATTER.some((re) => re.test(text)); }

// What the cheap desk lets through now and then: sports, line-ups, product launches, show business. Only applied to
// weak verdicts (severity <= 2 or category "other"), so a stadium collapse or a riot after a match is never touched.
const JUNK_HEADLINE = /\b(line-?ups?|starting\s+(xi|eleven|five)|(signs?|signed|signing)\s+(with|for|a\s+\w+-year)|contract\s+extension|transfer\s+(window|fee|news)|(wins?|won|claims?|takes?|lifts?)\s+(the\s+)?(award|title|cup|league|match|game|trophy|medal|gold|championship|series|race|grand\s+prix)|season\s+(opener|finale)|play-?offs?|touchdown|quarterback|goalkeeper|striker|midfielder|home\s+run|half-?time|full-?time\s+score|final\s+score|\d+-\d+\s+(win|loss|draw|victory|defeat)|NBA|NFL|NHL|MLB|CFL|UFC|WWE|Premier\s+League|Champions\s+League|La\s+Liga|Serie\s+A|Bundesliga|Ligue\s+1|Super\s+Bowl|World\s+Series|Grand\s+Slam|Formula\s+(1|One)|box\s+office|album|trailer|premiere|red\s+carpet|streaming\s+(on|now)|gadget|smartphone|iPhone|Galaxy\s+S\d|unboxing|review:|hands-on|launches?\s+(new\s+)?(phone|laptop|app|feature|model|chip|console|headset|watch)|horoscope|recipe|celebrit)\b/i;
export function looksLikeJunk(headline) { return JUNK_HEADLINE.test(headline || ''); }

export function heuristicTriage(item) {
  const text = `${item.title}. ${item.text || ''}`;
  let best = { category: 'other', weight: 0 };
  // English rules first, then the multilingual stems (heuristic-intl.js): three quarters of the wide net is not in English.
  for (const [cat, w, re] of RULES) if (re.test(text) && w > best.weight) best = { category: cat, weight: w };
  for (const [cat, w, re] of INTL_RULES) if (w > best.weight && re.test(text)) best = { category: cat, weight: w };
  let score = 20 + best.weight * 10;
  if (BREAKING.test(text) || INTL_BREAKING.test(text)) score += 15;
  if (FLUFF.test(text)) score -= 35;
  if (item.trust >= 3) score += 5;
  const deaths = text.match(/\b(\d{1,4})\s+(?:people\s+)?(?:dead|killed|died)\b/i) || text.match(INTL_DEATHS);
  if (deaths) score += Math.min(25, Number(deaths[1]));
  score = Math.max(0, Math.min(100, score));
  const severity = score >= 85 ? 5 : score >= 70 ? 4 : score >= 55 ? 3 : score >= 40 ? 2 : 1;
  const place = findPlaceInText(text);
  return {
    newsworthy: score >= 45 && best.weight > 0,
    score, category: best.category, severity,
    headline: item.title, summary: clipText(item.text, 220),
    location: place ? { name: place.name, country: place.country, lat: place.lat, lon: place.lon, precision: place.precision } : { name: null, country: null, lat: null, lon: null, precision: 'none' },
    event_id: null, is_duplicate: false,
  };
}
