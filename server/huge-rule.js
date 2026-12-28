// The rule for "something huge happened" (huge.js sends the message and places the call). Nothing in here talks to a
// model, the network or the database, so old headlines can be played through it (test/huge.test.js does that with real ones).
//
// A story counts as huge only as one of four things: a head of state or government killed, taken or overthrown (leader); a
// state invading, declaring war on or newly striking another (war); a nuclear weapon used or a reactor accident (nuclear);
// one attack with 200 or more dead (attack). A headline is read in four steps, each of which can only take away:
//   1. read(title): is it a flat statement that such a thing has happened? Plans, threats, fears, denials, look-backs and
//      questions are not. English headlines only: the wires, broadcasters and the English Google News editions.
//   2. Stories: statements of one kind about one country within WINDOW_MS are one story.
//   3. weigh(): how many different outlets say so, counting one publisher once, a copied headline once and rumours not.
//   4. Wars already going on: a strike between two countries that were striking each other last week is not news here.
// Only then is a model asked (huge.js), and its answer can only stop an alert or let it through, never word it.
import { countriesIn, countryName } from './gazetteer.js';
import { jaccard, tokens, clipText } from './util.js';

export const WINDOW_MS = 90 * 60_000;
// Outlets needed for the message and for the call. "Solid" is a source with trust 2 or 3 (sources.js), also when its
// report comes through a Google News search.
export const NEED = { message: { outlets: 3, solid: 2, wordings: 2 }, call: { outlets: 5, solid: 3, wordings: 3 } };

// ---------- 1. Reading a headline ----------
const re = (parts, flags = 'i') => new RegExp(parts, flags);
// Not (yet) happened, or somebody's idea of it.
const NOT_YET = /\b(?:could|would|should|may|might|if|unless|weigh(?:s|ing|ed)?|consider(?:s|ing|ed)?|mull(?:s|ing|ed)?|threat(?:s|en|ens|ened|ening)?|warn(?:s|ed|ing|ings)?|vow(?:s|ed)?|plan(?:s|ned|ning)?|prepar(?:e|es|ed|ing|ation|ations)|brac(?:e|es|ing)|read(?:y|ies)|fear(?:s|ed|ing)?|possib(?:le|ly|ility)|potential(?:ly)?|loom(?:s|ing)?|risk(?:s|ing)?|imminent|poised|urg(?:e|es|ed|ing)|calls? (?:for|on)|call(?:ed|ing) for|demand(?:s|ed)?|wants?|seeks?|predict(?:s|ed|ion|ions)?|simulat\w+|drills?|exercises?|rehears\w+|war ?games?|scenarios?|hypothetical\w*|brink|about to|set to|poised to|to decide|decision on|options?|expect(?:s|ed)?|avert(?:s|ed)?|avoid(?:s|ed)?|prevent(?:s|ed)?|foil(?:s|ed)?|thwart(?:s|ed)?|plot(?:s|ted|ting)?|attempt(?:s|ed|ing)?|bid to|fail(?:s|ed)?|tried to|tries to|trying to|surviv(?:e|es|ed)|escap(?:e|es|ed)|near(?:ly)?[- ]miss|narrowly|target(?:ed)? for|nominat\w+|bounty|will (?!not\b)\w+|won't|ahead of|on the verge|close to|prospects?|spect(?:re|er)|rhetoric|nearing|ultimatum|deadline|propos(?:e|es|ed|al)|authori[sz]es? use|vote on|bets?|odds|polymarket)\b/i;
// Said to be untrue, or nobody knows.
const DOUBT = /\b(?:den(?:y|ies|ied|ial)|refut(?:e|es|ed)|dismiss(?:es|ed)|false(?:ly)?|fake|hoax|fact.?check\w*|debunk\w*|misinformation|disinformation|deepfake|AI-generated|satire|not (?:dead|killed|captured|true)|still alive|is alive|no evidence|baseless|untrue|retract\w*|mistaken(?:ly)?|conspiracy)\b/i;
const RUMOUR = /\b(?:rumou?r(?:s|ed)?|unconfirmed|unverified|alleged(?:ly)?|reportedly|reports? (?:say|claim|suggest)s?|claims?|claimed|purported(?:ly)?|speculat\w+|appears? to|believed to|suspected|suggests?)\b/i;
// A denial by one side ("denies", "dismisses") is a quarrel; this is a story taken back.
const RETRACTED = /\b(?:false(?:ly)?|fake|hoax|debunk\w*|untrue|baseless|mistaken(?:ly)?|misinformation|disinformation|deepfake|retract\w*|(?:not|never|n't) (?:been )?(?:dead|killed|captured|true|arrested|detained|shot|happen(?:ed)?|struck|attacked|bombed|invaded|overthrown|ousted)|(?:still |is )alive|alive and well|in error)\b/i;
// Looking back, or a court, a book, a match.
const LOOKS_BACK = /\b(?:anniversary|(?:years?|months?|weeks?|decades?) (?:ago|after|since|later|on)|since|in (?:19\d\d|20[01]\d|202[0-5])|former|ex-\w+|late|(?:ousted|deposed|slain|assassinated) (?:\w+ )?(?:president|prime minister|PM|leader|king|dictator|ruler|strongman)|trial|court|judges?|jury|sentenc\w+|convict\w+|jail(?:ed)?|prison|indict\w+|charged|lawsuit|sues?|prosecut\w+|extradit\w+|testif\w+|inquiry|inquest|investigat\w+|probe|film|movie|book|novel|memoir|series|season|episode|game|trailer|actor|actress|singer|musician|rapper|comedian|documentary|history|historic(?:al)?|remember(?:s|ed|ing)?|commemorat\w+|memorial|museum|statue|tribute|funeral|burial|buried|mourn\w*|opinion|editorial|podcast|quiz|recap|review|lessons?|legacy|cup|league|match|defeat(?:s|ed)?|semi-?final|playoffs?|coach|striker|goal|tournament|champion\w*|chess|box office|parody|horoscope|prophec\w+|nostradamus|mystic|baba vanga)\b/i;
// What others make of it. Behind a comma it says nothing against the clause before it.
const AFTERWARDS = /\b(?:analysis|explain(?:s|ed|er)|timeline|aftermath of|reacts?|reaction(?:s)?|respon(?:d|ds|se|ses)|condemn(?:s|ed|ation)?|prais(?:e|es|ed)|protest(?:s|ers|ed)?|stocks?|markets?|oil prices?|shares)\b/i;
const CUT = /[,;:?] | [–—-] | (?:as|after|while|amid|and) /g;
// "US strikes Iran, warns of more": the clause before the first such word, when it stands by itself.
function statement(title) {
  if (LOOKS_BACK.test(title)) return '';
  const at = Math.min(...[NOT_YET, AFTERWARDS].map((r) => { const i = title.search(r); return i < 0 ? Infinity : i; }));
  if (at === Infinity) return title;
  const cut = [...title.slice(0, at).matchAll(CUT)].at(-1);
  const head = cut ? title.slice(0, cut.index) : '';
  return head.length >= 8 && head.includes(' ') ? head : '';
}
const QUESTION = /\?\s*$|^(?:how|why|what|who|when|where|which|inside|meet|is|was|did|does|do|can|are|has|have|opinion|analysis|explained|watch|the day|a look)\b/i;

const OFFICE = /\b(?:president|prime minister|PM|premier|chancellor|supreme leader|leader|king|queen|emperor|emir|sultan|monarch|pope|crown prince|dictator|ruler|strongman|head of state|head of government)\b/gi;
// "vice president", "opposition leader": the word before the office makes it another office.
const LESSER = /(?:\b(?:vice|deputy|former|ex|club|council|party|company|union|chapter|class|student|bank|senate|assembly|parliament|parliamentary|university|college|association|federation|fed|regional|provincial|state|district|village|committee|board|foundation|gang|cartel|rebel|militia|tribal|opposition|separatist|faction|youth|crime|drug|mafia|cult|sect|school|city|local|religious|spiritual|protest|terror|terrorist|jihadist|military|labou?r|business|cooperative|co-op|houthi|hamas|hezbollah|isis|taliban|kurdish|chechen|group|wing|traditional|premier|indigenous|political|world|student)|-)[- ]*$/i;
const TAKEN = String.raw`(?:killed|assassinated|murdered|captured|kidnapped|abducted|seized|snatched|detained|arrested|overthrown|toppled|ousted|deposed|removed from power|taken (?:prisoner|captive|into custody)|in (?:US|U\.S\.|American|military|rebel) custody|shot|wounded|hit by gunfire|gunned down|flees|fled|dead|dies|died)`;
const TAKES = String.raw`(?:captur(?:e|es|ed)|kill(?:s|ed)?|kidnap(?:s|ped)?|abduct(?:s|ed)?|assassinat(?:e|es|ed)|seiz(?:e|es|ed)|snatch(?:es|ed)|toppl(?:e|es|ed)|overthr(?:ow|ows|ew)|oust(?:s|ed)?|depos(?:e|es|ed)|detain(?:s|ed)?|arrest(?:s|ed)?)`;
// What may stand between the person and the verb: names and titles, not another clause, number or person.
const WORD = String.raw`(?!(?:says?|said|tells?|told|confirms?|announces?|announced|reports?|declares?|visits?|meets?|and|as|after|when|while|over|amid|at|of|to|near|for|with|by|against|in|on|under|from|during|into|than|more|orders?|ordered|among|militants|aides?|bodyguards?|guards?|all(?:y|ies)|sons?|daughter|wife|husband|brother|sister|nephew|father|mother|advis[eo]rs?|minister|general|commanders?|envoy|critics?|rivals?|palace|office|residence|convoy|motorcade|supporters?|forces|troops|soldiers?|people|person|dog|vows?|hails?|accuses?|slams?|blames?|who|that|whose|least|protesters?|journalists?|members?|children|civilians)\b)[^\s\d:;|,–—][^\s:;|,–—]*`;
const NAMED = String.raw`(?!\S*'s?(?:\s|$))${WORD}`;
// "Erdogan arrested his rival", "Trump dead wrong": the person did it. Without "was" or "has been" the word has to end the
// clause or go on with where, when, by whom.
const ENDS = String.raw`(?=\s*$|\s*[,;:.!–—|("-]|\s+(?:by|in|at|on(?! the)|after|during|while|as|and|amid|near|from|outside|inside|with|alive|today|tonight|yesterday|overnight|to|for|before|aboard|hours|minutes|early|along|following|says?|when|dead|trying|under)\b)`;
const THEN_TAKEN = re(String.raw`^(?:\s+${NAMED}){0,4}?(?:,? (?:and )?(?:his |her )?(?:wife|husband)(?: ${NAMED}){0,3}?)?,?\s+(?:(?:(?:has|have|had) been |is |was |are |were |both |reported |confirmed |found )+${TAKEN}\b|(?:flees|dies)\b|${TAKEN}\b${ENDS})`);
const DEATH_OF = re(String.raw`\b(?:confirm|announc|declar|report)\w*\b.{0,40}\b(?:death|killing|capture|assassination|arrest|overthrow|abduction|kidnapping) of (?:${WORD}\s+){0,4}$`);
// A vote is not a coup.
const POLITICS = /\b(?:no.confidence|parliament\w*|lawmakers|MPs|votes?|voted|voters|impeach\w*|senate|congress|elections?|coalition|resign\w*|party|cabinet)\b/i;
const BY_FORCE = /\b(?:kill\w*|shot|captur\w+|seiz\w+|detain\w*|arrest\w*|coup|army|military|soldiers|troops|rebels|junta|forces|assassinat\w+|kidnap\w*|abduct\w*)\b/i;
const TAKES_THEN = re(String.raw`(?<!\bto )\b${TAKES}\s+(?:${WORD}\s+){0,4}$`);
const BELONGING = /^(?:(?:\s+[^\s:;|,]+){0,3}'s?(?=\s|$)|(?:\s+[A-Z][^\s:;|,]+){0,3}\s+(?:aides?|all(?:y|ies)|supporters?|bodyguards?|guards?|advis[eo]rs?|minister|critics?|rivals?|palace|family|assets|son|brother|nephew|loyalists?|administration|officials?|era|government|appointee|nominee|envoy|voters?|fans?|opponents?|lawyer|impersonator|protesters?)\b)/;
const OTHER_OF = /\b(?:bodyguard|guard|aide|adviser|ally|son|daughter|wife|brother|sister|nephew|father|mother|doctor|driver|friend|supporter|critic|rival|leader|member|portrait|killer|hometown|victim)s? (?:of|to|for) (?:[^\s,:;]+ ){0,4}$/i;
// Whether a head of state or government is what was killed or taken. An office counts only with its country next to it
// ("Kosovo's PM", "president of Chile"): clubs, parties and cooperatives have presidents too.
// The person's place in the title and the country they lead, or undefined.
function leaderTaken(title) {
  const people = [];
  for (const m of named(title)) if (!namesake(title, m)) people.push([m.index, m[0].length, leaders.get(m[1].toLowerCase())]);
  for (const m of title.matchAll(OFFICE)) {
    const before = title.slice(0, m.index), after = title.slice(m.index + m[0].length);
    const of = /^ of (?:the )?([^\s,:;]+(?: [A-Z][^\s,:;]+)?)/.exec(after);
    if (LESSER.test(before)) continue;
    if (/^pope$/i.test(m[0])) people.push([m.index, m[0].length, 'VA']);
    else if (of) { if (!/^ of (?:[^\s,:;]+ ){1,6}(?:party|gang|group|movement|cartel|union|clan|church)\b/i.test(after) && countriesIn(of[1]).size && !/hamas|houthi|hezbollah/i.test(of[1])) people.push([m.index, m[0].length + of[0].length, [...countriesIn(of[1])][0]]); }
    else if (!/[,:;]\s*$/.test(before) && (/\b(?:Niger|Chad|Jordan|Georgia)(?:'s)? $/.test(before) || countriesIn(before.split(/[\s,:;]+/).slice(-3).join(' ')).size)) people.push([m.index, m[0].length, [...countriesIn(before.split(/[\s,:;]+/).slice(-3).join(' '))].at(-1)]);
  }
  return people.find(([at, n]) => {
    const before = title.slice(0, at), after = title.slice(at + n);
    return !BELONGING.test(after) && !OTHER_OF.test(before) && (THEN_TAKEN.test(after) || TAKES_THEN.test(before) || DEATH_OF.test(before));
  });
}

const COUP = /\b(?:military|army|soldiers|junta|generals) says? (?:it has|they have) (?:seized|taken) (?:power|control)\b|\b(?:military|army|soldiers|troops|junta|generals|rebels) (?:has |have )?(?:seiz(?:e|es|ed)|tak(?:e|es|en)|took|grab(?:s|bed)?) (?:over |full |total )?(?:power|control of (?:the )?(?:country's capital|capital|country|government|state))\b|\bmilitary coup (?:in|topples|ousts|under ?way|succeeds)\b|\bcoup (?:topples|ousts|under ?way in)\b|\b(?:government|regime|president|prime minister) (?:has been |is |was )?(?:overthrown|toppled)\b|\b(?:overthrows?|topples?) (?:the )?(?:government|regime)\b|\bregime (?:falls|collapses|has fallen)\b|\bdeclares? (?:emergency )?martial law\b/i;

const ALL_OUT = String.raw`(?:full-?scale|large-?scale|all-?out|major|massive|huge|sweeping|wide-?ranging|unprecedented|joint|ground|land|amphibious|military|nationwide)`;
// Strength 3: an invasion, a declared war, troops going in. Strength 2: a major attack or campaign. Strength 1: strikes on
// a country. Only a step to 3 is told again once the story is out: "strikes" and "large-scale strikes" are one story.
// "US forces strike", "US and Israel bomb": a bare verb needs its plural in front of it, or it is a noun or a plan.
const PLURAL = String.raw`\b(?:forces|troops|jets|planes|warplanes|aircraft|missiles|rockets|drones|bombers|warships|marines|fighters|and (?:the )?[A-Z][\w.]+) `;
const GROUND = re(String.raw`\b(?:troops|forces|marines|tanks|paratroopers|army) (?:have |has )?(?:enter(?:s|ed)?|cross(?:es|ed)? into|storm(?:s|ed)?|land(?:s|ed|ing)? (?:in|on)|pour(?:s|ed)? into|roll(?:s|ed)? into|push(?:es|ed)? into)\b`);
// Among these, troops arriving are guests.
const ALLIES = new Set('US CA GB FR DE IT ES PT NL BE LU DK NO SE FI IS PL CZ SK HU RO BG HR SI AL ME MK GR TR EE LV LT JP KR AU NZ PH TW IL SA KW QA BH AE'.split(' '));
const WAR3 = [
  re(String.raw`\b(?:invades|invaded|has invaded|begins? (?:the |its |a )?${ALL_OUT}? ?invasion|(?:announces|announced|orders|ordered) (?:the |an? )?(?:${ALL_OUT} )?invasion of|(?:is|are) invading|launch(?:es|ed)? (?:an? |the |its )?(?:${ALL_OUT},? )*(?:invasion|war|ground (?:offensive|operation|assault|attack))|invasion (?:of \w+ )?(?:begins|has begun|under ?way|launched|starts))\b`),
  re(String.raw`\b(?:declares?|declared|has declared) war (?:on|against)\b|\bdeclares? (?:a )?state of war\b|\bwar (?:breaks out|has begun|begins|erupts) (?:between|in|with)\b|\bat war with\b|\band [A-Z]\w+ (?:now |are )*at war\b|\b(?:bombing|bombardment) of .{2,30}\b(?:begins|has begun|under ?way)\b`),
  re(String.raw`${PLURAL}(?:have )?invaded?\b`),
  GROUND,
];
const WAR2 = [
  re(String.raw`\bmajor combat operations\b.*\b(?:in|against|begin|began|begun)\b`),
  re(String.raw`\b(?:launch(?:es|ed)?|begins?|began|unleash(?:es|ed)?|carr(?:y|ies|ied) out|starts?|started|conducts?) (?:an? |the |its )?(?:${ALL_OUT},? )*(?:full-?scale|large-?scale|all-?out|major|massive|huge|sweeping|unprecedented)(?:,? ${ALL_OUT})* (?:\w+ ){0,2}?(?:offensive|operation|attacks?|assault|strikes?|air ?strikes?|bombing|campaign|bombardment)\b`),
];
WAR2.push(
  re(String.raw`\b(?:announc|declar|order|launch|begin)(?:es|ed|s|e)? (?:an? |the )?(?:\w+ )?military operation (?:in|against|on)\b`),
  re(String.raw`\b(?:impos|announc|declar|order|begin|launch)(?:es|ed|s|e)? (?:an? |the )?(?:(?:full|total|naval|sea|air|military|complete),? )*blockade (?:of|on|around|against)\b`),
);
const WAR1 = [
  re(String.raw`\b(?:launch(?:es|ed)?|begins?|began|unleash(?:es|ed)?|carr(?:y|ies|ied) out|starts?|started|conducts?) (?:an? |the |its |new |fresh )*(?:${ALL_OUT},? |pre-?emptive |air |missile |military )*(?:attacks?|strikes?|air ?strikes?|bombing|operation|assault|offensive)\b`),
  // Not the noun: "Ukrainian drone attacks", "Israeli strikes".
  re(String.raw`(?<!\b(?:drone|air|missile|rocket|night|overnight|bridge|ground|new|fresh|of|from|in|by|after|with|these|recent|deadly|more|for|against|despite|to|the|[A-Z][a-z]+(?:ian|ish|ese|eli|ani|aqi|rean|rican|nch|ghan|emeni)) )\b(?:bombs|bombed|strikes|struck|attacks|attacked|hits|bombards|bombarded|shells|shelled|pounds|pounded)\b(?! (?:on|against|in|from)\b)`),
  re(String.raw`${PLURAL}(?:strike|attack|bomb|hit|bombard|shell|pound)\b(?! (?:on|against|in)\b)`),
  re(String.raw`\b(?:strikes|attacks|bombing) (?:on|against|in) .{2,40}\b(?:kills?|killed|leaves?|hits?|destroy(?:s|ed)?|under ?way|begin|began|have begun|explosions?)\b`),
  re(String.raw`\b(?:begun|joins?|joined) (?:[\w.]+ ){0,3}(?:strikes|attacks|bombing)\b`),
  re(String.raw`\b(?:orders?|ordered|ordering|after) (?:[\w.]+ ){0,3}(?:strikes|attacks|bombing) (?:on|against)\b`),
  re(String.raw`\b(?:fires|fired|launches|launched) (?:[\w,-]+ ){0,3}(?:missiles?|rockets?) (?:at|on|against|towards?|into)\b(?!.*\b(?:sea|waters|ocean)\b)`),
  re(String.raw`\bunder attack\b|\baccuses (?:the )?(?:US|U\.S\.|United States|\w+) of (?:(?:attack|bomb|strik|invad)ing|(?:strikes|attacks|bombing|invasion))\b|\bblames (?:the )?(?:US|U\.S\.|United States|\w+) for (?:strikes|attacks|bombing)\b`),
];
const BASE = /\b(?:air ?)?bases?\b|\bradar\b|\bpatriot\b|\b(?:US|American) (?:targets?|troops|forces|sites?)\b/i;
// Strikes on somebody other than the state whose name is in the headline.
const NOT_A_STATE = /-(?:backed|linked|aligned|allied)\b|\b(?:airspace|paramilitar\w+|militias?|pkk|sales?|curbs?|restrictions?|bans?|water|exports?|imports?|dut(?:y|ies)|tax(?:es)?|lev(?:y|ies)|visas?|runs?|innings|wickets?|bowl\w*|world cup|isis|isil|islamic state|is-?linked|al[- ]?qaeda|al[- ]?shabaab|boko haram|taliban|ttp|houthis?|hezbollah|hamas|militants?|terrorists?|insurgents?|rebels?|jihadi\w*|gangs?|cartels?|traffick\w*|smuggl\w*|drugs?|narco\w*|boats?|vessels?|ships?|tankers?|submarine|drones? (?:over|near)|cyber\w*|hack\w*|websites?|tariffs?|trade|sanctions?|economic|embargo|price|court|critics|media|migrants?|sea lion|(?:tropical|winter|snow|ice|thunder) ?storms?|storms? (?:hits?|batters?|kills?)|hurricane|typhoon|cyclone|earthquake|quake|lightning|flood\w*|heat ?wave|tornado\w*|virus|outbreak|union|workers|labou?r|general strike|on strike|strike (?:action|deal)|cancel\w*|walkouts?|disrupt\w*|strikes? (?:a )?(?:deal|agreement|pact|balance|tone|chord|gold)|truck|bus|car|train|embassy|consulate|activists?|settlers?|police|fishing|football|cricket|rugby|hockey|tennis)\b/i;

const NUCLEAR = /\bnuclear (?:bomb|weapon|warhead|device)s? (?:is |was |has been |have been )?(?:explodes?|exploded|used|detonates?|goes off|dropped|launched)\b|\bnukes [A-Z]|\btests? (?:an? |its |\w+ ){0,2}nuclear (?:weapon|bomb|warhead|device)s?\b|\b(?:strikes?|struck|attacks?|attacked|hits?|bombs|bombed)\b.{0,40}\bwith (?:an? )?(?:\w+ )?nuclear (?:weapons?|bombs?|warheads?|missiles?)\b|\b(?:uses|used|drops|dropped|detonat(?:es|ed)|launch(?:es|ed)|fires|fired|hit by|struck (?:by|with)|explodes?|exploded|goes off) (?:an? |its |the |\w+ ){0,3}(?:nuclear (?:weapon|bomb|warhead|missile|device|strike|attack)|atomic bomb|nuke)s?\b|\bnuclear (?:strike|attack|bomb|weapon|explosion|detonation|blast) (?:hits|strikes|destroys|kills|on|in|over|detonated|reported in|confirmed)\b|\bconduct(?:s|ed)? (?:an? |its |\w+ ){0,2}nuclear (?:weapons? )?test\b|\b(?:reactor|nuclear (?:power )?(?:plant|station)|nuclear (?:power )?(?:plant|station) reactor)\b.{0,40}\b(?:meltdown|melts down|leaking radiation|radiation (?:leak|release))\b|\b(?:meltdown|radiation (?:leak|release)) at (?:\w+(?:'s)? ){0,4}(?:reactor|nuclear (?:power )?(?:plant|station))\b/i;
const NOT_NUCLEAR = /\b(?:nuclear[- ](?:[\w-]+ )?(?:submarines?|subs?)|missile base|transformer|burevestnik|routine|unarmed|dummy|inert|minuteman|trident|M51|ICBM test|components?|test[- ]?(?:launch|fir)\w*|like (?:an? )?(?:nuclear|atomic)|nuclear[- ](?:powered|capable|armed) (?:submarine|sub|carrier|ship)|non-?nuclear|sub-?critical|computer|fusion|deal|talks|site|sites|facility|facilities|program(?:me)?|enrichment|treaty|no radiation|astronauts?|air traffic)\b/i;

const NUCLEAR_SITE = /\b(?:explosion|blast) (?:at|in|hits|rocks|near) .{0,40}\bnuclear (?:power |weapons? |research )?(?:plant|station|cent(?:er|re)|reactor|facility)\b/i;

const DEAD = [
  /\bkill(?:s|ed|ing)? (?:at least |more than |over |nearly |about |around |up to |some )?(\d{1,3}(?:,\d{3})+|\d{3,6})\b(?! (?:drones?|elements|and (?:wounded|injured)))/i,
  /\b(\d{1,3}(?:,\d{3})+|\d{3,6}) (?:people |civilians |others |are |were |confirmed |feared )*(?:killed|dead|massacred|slaughtered|die)\b(?! (?:and|or) (?:wounded|injured|hurt))/i,
];
const HUNDREDS = /\b(?:hundreds|thousands) (?:of (?:people|civilians) )?(?:are |were |feared )*(?:killed|dead|massacred|slaughtered)\b|\bkills? (?:hundreds|thousands)\b/i;
const ATTACK = /\b(?:terror(?:ist)? attacks?|attack(?:s|ed|ers)?|gunmen|bomb(?:s|ing|ings|ed)?|massacre[ds]?|car bomb|suicide bomb\w*|stormed|mass shooting|missile strike|hijack\w*)\b/i;
// A sum over a war or a season is not one attack.
const TOLL = /\b(?:so far|in total|total|this (?:year|month|week)|over (?:the )?(?:past|last)|in (?:a|one|the past|the last|two|three) (?:day|days|week|month|year)s?|since|death toll in|toll (?:rises|climbs|passes|tops)|raids|earthquake|quake|flood\w*|storm|landslide|ebola|cholera|outbreak|heat ?wave|crash|fire|famine|elements|boats?|ferries|narco\w*|surges?|quarter|siege|months|cyber\w*|daily|every)\b/i;

// Fighters dead, not people attacked.
const FIGHTERS = /(?:\d|hundreds|thousands)(?: of)?(?: (?!after|in|by|as|from|when|at\b)[\w-]+){0,2} (?!after|in|by)(?:hamas|houthis?|hezbollah|isis|troops|soldiers|fighters|militants|terrorists|russians|jihadists|rebels|insurgents)\b/i;

export const plain = (s, max = 300) => clipText(String(s ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim(), max);

// Names of the leaders in office (huge.js keeps them current from Wikidata): surname -> country code. These are only what
// the rule knows before the first download.
let leaders = new Map();
let NAMES = null;
// Surname -> the first names that go with it. "Nawaz Sharif", "Ivanka Trump", "Donald Trump Jr.": another first name in front of a
// bare surname is somebody else. A title, a country or a verb ("Army Captures Modi") may stand there.
let GIVEN = new Map();
const IN_FRONT = /(?:s|ed|ing)$|^[A-Z]{2,}$|^(?:Dictator|Ayatollah|Of|By|With|After|And|As|When|Former|Live|Breaking|New|The)$/;
function namesake(title, m) {
  if (/^,? (?:Jr|Sr|Junior)\b/.test(title.slice(m.index + m[0].length))) return true;
  const given = GIVEN.get(m[1].toLowerCase()), before = /(\p{Lu}[\p{L}'.-]*) $/u.exec(title.slice(0, m.index))?.[1];
  if (!given || !before || given.has(before.toLowerCase())) return false;
  return !(IN_FRONT.test(before) || new RegExp(OFFICE.source, 'i').test(before) || countriesIn(before).size);
}
// Matched in any case for "TRUMP SHOT", but a name begins with a capital: "ivory tusk" is nobody.
const named = (title) => (NAMES ? [...title.matchAll(NAMES)].filter((m) => /^\p{Lu}/u.test(m[1])) : []);
export function setLeaders(list) {
  leaders = new Map(); GIVEN = new Map();
  for (const { name, cc } of list) if ((name.length >= 4 || name === 'Xi') && /^\p{Lu}[\p{L}'.-]*(?: [\p{L}'.-]+)*$/u.test(name) && /^[A-Z]{2}$/.test(cc)) {
    leaders.set(name.toLowerCase(), cc);
    const words = name.toLowerCase().split(' '), last = words.pop().replace(/^(?:el|al)-/, '');
    if (words.length) GIVEN.set(last, new Set([...(GIVEN.get(last) || []), ...words]));
  }
  const names = [...leaders.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  NAMES = names.length ? re(`(?<![\\p{L}])(${names.join('|')})(?![\\p{L}]|'an\\b)`, 'giu') : null;
}
setLeaders([['Trump', 'US'], ['Putin', 'RU'], ['Xi Jinping', 'CN'], ['Zelensky', 'UA'], ['Zelenskyy', 'UA'], ['Kim Jong Un', 'KP'], ['Khamenei', 'IR'], ['Macron', 'FR'], ['Erdogan', 'TR'], ['Lukashenko', 'BY'], ['Modi', 'IN']].map(([name, cc]) => ({ name, cc })));

// Names the gazetteer leaves alone because they are also a person's, a US state's or a river's: here, where the grammar
// says it is a place.
const AMBIGUOUS = { Niger: 'NE', Chad: 'TD', Georgia: 'GE', Jordan: 'JO' };
const PLACES = /\b(?:in|on|into|of|against|invades|bombs|strikes|attacks|over)\s+(Niger|Chad|Georgia|Jordan)\b(?!\s+(?:Senate|governor|voters|county|Republican|Democrat))|^(Niger|Chad|Jordan)(?='s? (?:president|army|military|junta|government)| (?:president|army|military|junta|government|coup))/g;
// A capital or a ministry stands for its state when the headline names fewer than two.
const SEATS = { PLA: 'CN', Beijing: 'CN', Kremlin: 'RU', Moscow: 'RU', Pentagon: 'US', Washington: 'US', 'White House': 'US', IDF: 'IL', 'Tel Aviv': 'IL', Jerusalem: 'IL', Tehran: 'IR', Seoul: 'KR', Pyongyang: 'KP', Kyiv: 'UA', Kiev: 'UA', Taipei: 'TW', Caracas: 'VE', Havana: 'CU', Damascus: 'SY', Islamabad: 'PK', 'New Delhi': 'IN', Warsaw: 'PL' };
const SEAT = new RegExp(`\\b(${Object.keys(SEATS).join('|')})\\b`, 'g');
// Who a headline is about: country codes by name, and through the name of a leader.
export function countriesOf(title) {
  const out = countriesIn(title.replace(/\bNorth Koreans?\b/g, 'North Korea')); // "Korean" alone is the South
  if (/\bU\.S\.|\bAmerican?\b/.test(title)) out.add('US');
  for (const m of title.matchAll(PLACES)) out.add(AMBIGUOUS[m[1] || m[2]]);
  for (const m of named(title)) out.add(leaders.get(m[1].toLowerCase()));
  if (/\bPope\b/.test(title)) out.add('VA');
  if (out.size < 2) for (const m of title.matchAll(SEAT)) out.add(SEATS[m[1]]);
  out.delete(undefined);
  return out;
}

// Who strikes whom: the states before the verb and those behind it, each in its own clause. "Poland scrambles jets as
// Russia strikes Ukraine" is Russia and Ukraine.
const CLAUSE = /[,;:] | [–—-] | (?:as|after|while|amid|near|from|with|ahead|before|hours|despite|using|says?|because) /;
export function sides(title, verb) {
  const m = verb.exec(title);
  if (!m) return null;
  const at = /^and /.test(m[0]) ? m.index + m[0].search(/\S+$/) : m.index; // "US and Israel strike Iran": Israel strikes too
  let by = countriesOf(title.slice(0, at).split(CLAUSE).at(-1)), on = countriesOf(title.slice(at).split(CLAUSE)[0]);
  if (!on.size) on = countriesOf(title.slice(at));
  if (!by.size) by = countriesOf(title.slice(0, at));
  if (/^\S+ by\b/.test(title.slice(at)) || /accuses|blames|under attack/i.test(m[0])) [by, on] = [on, by];
  if (!by.size) by = new Set(on); // "war breaks out between India and Pakistan"
  else for (const c of by) if (on.size > 1) on.delete(c);
  return { by, on };
}

// What a headline states: { kind, strength, countries: Set, natural } or null.
export function read(raw) {
  const whole = plain(raw);
  if (whole.length < 8 || QUESTION.test(whole) || DOUBT.test(whole)) return null;
  const title = statement(whole);
  if (!title) return null;
  let countries = countriesOf(title);
  if (!countries.size) countries = countriesOf(whole);
  const rumour = RUMOUR.test(whole);
  if (NUCLEAR.test(title) && !NOT_NUCLEAR.test(title)) return { kind: 'nuclear', strength: 2, countries, rumour };
  // An explosion at a nuclear site without a word of radiation: a message, never a call (strength 1).
  if (NUCLEAR_SITE.test(title)) return { kind: 'nuclear', strength: 1, countries, rumour };
  if (!POLITICS.test(whole) || BY_FORCE.test(whole)) {
    const taken = leaderTaken(title);
    if (taken) return { kind: 'leader', strength: 2, countries, rumour, who: taken[2] || '', dead: /\b(?:kill\w*|dead|dies|died|death|assassinat\w+|murdered|slain)\b/i.test(title), natural: /\b(?:dies|died|dead|death)\b/i.test(title) && !/\b(?:kill|assassin|shot|attack|strike|murder|captur|bomb)/i.test(title) };
    if (COUP.test(title) && countries.size) return { kind: 'leader', strength: 2, countries, rumour };
  }
  if (countries.size >= 2 && !NOT_A_STATE.test(title)) {
    for (const [strength, list] of [[3, WAR3], [2, WAR2], [1, WAR1]]) {
      const verb = list.find((r) => r.test(title));
      if (!verb) continue;
      const { by, on } = sides(title, verb);
      if (!on.size || (on.size === 1 && by.has([...on][0]))) { on.clear(); for (const c of countries) if (!by.has(c)) on.add(c); } // "Ukraine says Russia has launched an invasion"
      if (verb === GROUND && [...by, ...on].every((c) => ALLIES.has(c))) continue;
      if (new Set([...by, ...on]).size < 2) continue; // "Strikes put Ukraine in darkness; missiles cross into Poland"
      return { kind: 'war', strength, countries: by.size && on.size ? new Set([...by, ...on]) : countries, by, on, base: BASE.test(title), ground: verb === GROUND, rumour };
    }
  }
  if (ATTACK.test(title) && !TOLL.test(title) && !FIGHTERS.test(title)) {
    const dead = Math.max(0, ...DEAD.map((r) => Number((r.exec(title)?.[1] || '0').replace(/,/g, ''))));
    if ((dead >= 200 && !(dead >= 1900 && dead <= 2100)) || HUNDREDS.test(title)) return { kind: 'attack', strength: 2, countries, rumour };
  }
  return null;
}

// Whether a headline takes such a story back.
export const retracts = (title) => RETRACTED.test(plain(title));
export const takesBack = (title) => { const t = plain(title); return DOUBT.test(t) || /\b(?:alive|did not happen|wrong(?:ly)?|correction|clarif\w+|in error|was not|were not|wasn't)\b/i.test(t); };

// ---------- Outlets ----------
// One publisher is one voice, whichever of its feeds, channels or Google News searches a report came through. Whole names
// only: "The Times of India", "Irish Independent" and "BBC Fans Blog" are somebody else.
const SECTION = '(?: (?:news|world|top stories|breaking|international|intl|english|africa|asia|europe|latin america|middle east|us|uk|politics|markets|business|online|newshour|asia|mundo|afrique|arabic|(?:world|breaking) news))*';
const FAMILY = Object.entries({
  bbc: 'bbc', reuters: 'reuters', ap: 'ap|associated press', afp: 'afp|agence france-?presse', cnn: 'cnn', nyt: 'new york times|nyt|nytimes', wapo: 'washington post|wapo', guardian: 'guardian', aljazeera: 'al ?jazeera',
  bloomberg: 'bloomberg', cbs: 'cbs', nbc: 'nbc|msnbc', abc: 'abc news|abcnews', npr: 'npr', sky: 'sky', france24: 'france ?24', dw: 'dw|deutsche welle', fox: 'fox', wsj: 'wall street journal|wsj', ft: 'financial times|ft',
  axios: 'axios', politico: 'politico', pbs: 'pbs', telegraph: 'telegraph', thetimes: 'times|times of london', usatoday: 'usa ?today', euronews: 'euronews', timesofisrael: 'times of israel', jpost: 'jerusalem post|jpost', thehill: 'hill|thehill',
  kyivindependent: 'kyiv independent', cbc: 'cbc', straitstimes: 'straits ?times', independent: 'independent', nikkei: 'nikkei', kyodo: 'kyodo', yonhap: 'yonhap',
}).map(([family, names]) => [new RegExp(`^(?:${names})${SECTION}$`), family]);
const SOLID = new Set(FAMILY.map(([, f]) => f).filter((f) => f !== 'fox'));
const bareName = (s) => plain(s, 80).toLowerCase().replace(/\s*\((?:tg|en|via google news)\)\s*$/, '').split(/\s*[|·]\s*|\s+[-–]\s+/)[0].replace(/^(?:www|rss|feeds|edition)\./, '').replace(/\.(?:com|org|co\.uk|net)$/, '').replace(/^the /, '').trim();
export function outletOf(item) {
  // A Google News item: its publisher. Without one it is the outlet its feed is a search of ("site:reuters.com"), but the
  // searches for a word (gn-*, "AFP") bring anybody: unnamed voices, all of them together one.
  const google = /^gn[-:]|^gn$|-gn$/.test(item.sourceId || '') || /google news/i.test(item.source || '');
  const anyone = /^gn[-:]|^gn$|^afp-gn$/.test(item.sourceId || '') || /^google news/i.test(item.source || '');
  const own = google ? item.publisher || (anyone ? '' : item.source || '') : item.source || item.outlet || '';
  const name = bareName(own);
  if (!name) return { shown: 'Google News', name: 'google news', solid: false };
  const family = FAMILY.find(([r]) => r.test(name))?.[1];
  const trusted = (Number(item.trust) || 1) >= 2 && !item.kind && (!google || (!anyone && name === bareName(item.source)));
  return { shown: clipText(own.replace(/\s*\((?:TG|via Google News)\)\s*$/i, ''), 40), name: family || name, solid: trusted || SOLID.has(family) };
}

// ---------- 2. and 3. Stories ----------
const ACTORS = new Set(['US', 'RU', 'IL', 'CN', 'GB', 'FR']); // named in half the world's headlines: sharing one of them alone is not sharing a story
// Whether two sets of countries are about one place: a shared country that is not one of those, or, when one side names
// nothing else, all it names.
export function samePlace(a, b) {
  const A = [...a], B = [...b], shared = A.filter((c) => B.includes(c));
  return shared.some((c) => !ACTORS.has(c)) || (shared.length > 0 && (shared.length === A.length || shared.length === B.length));
}
// Whether an alert about one covers the other: "Trump shot" says nothing about what the US does in Venezuela.
export function oneEvent(a, b) {
  const A = [...a], B = [...b], shared = A.filter((c) => B.includes(c));
  return shared.some((c) => !ACTORS.has(c)) || (shared.length > 0 && ((A.length === B.length && shared.length === A.length) || [...A, ...B].every((c) => ACTORS.has(c))));
}
// Each names a country of its own: "US strikes Cuba" and "US strikes Iran" are alike in words only.
export const elsewhere = (a, b) => [a, b].every((x) => [...x].some((c) => !ACTORS.has(c))) && !samePlace(a, b);
const onlyActors = (a, b) => [...a].filter((c) => [...b].includes(c)).every((c) => ACTORS.has(c));
export function sameStory(story, r, title) {
  if (story.kind !== r.kind) return false;
  if (r.kind === 'leader' && r.who && story.who && r.who !== story.who) return false;
  // An invasion is a story of its own: it may begin while the strikes before it are still being reported.
  if (r.kind === 'war' && (r.strength === 3) !== (story.strength === 3)) return false;
  if (samePlace(r.countries, story.countries) && (r.kind !== 'war' || !onlyActors(r.countries, story.countries) || r.countries.size === 2)) return true;
  if ((r.kind === 'attack' || r.kind === 'nuclear') && (!r.countries.size || !story.countries.size)) return true;
  if (elsewhere(r.countries, story.countries)) return false;
  const t = tokens(title);
  return story.reports.slice(-30).some((x) => jaccard(t, tokens(x.title)) >= 0.45);
}
// How much stands behind a story: outlets, how many of them solid, different wordings. Rumours are left out, and a
// headline copied word for word counts once (forty local papers printing one agency report are one report).
export function weigh(reports) {
  const outlets = new Map(), wordings = [];
  let solid = 0;
  for (const x of reports) {
    if (x.rumour) continue;
    if (outlets.has(x.outlet)) continue;
    const t = tokens(x.title);
    const copy = wordings.some((w) => jaccard(w, t) >= 0.85);
    if (copy && (!x.solid || t.size > 5)) continue; // "US strikes Iran" can be written twice, a long sentence not
    if (!copy) wordings.push(t);
    outlets.set(x.outlet, x.solid);
    if (x.solid) solid++;
  }
  return { outlets: outlets.size, solid, wordings: wordings.length };
}
export const enough = (w, need) => w.outlets >= need.outlets && w.solid >= need.solid && w.wordings >= need.wordings;

// ---------- 4. Wars already going on ----------
// "CU|US" -> the days (UTC) on which headlines had one striking the other -> for each strength the outlets that said so.
export const DAY = 86400_000, MEMORY_DAYS = 14, WAR_OUTLETS = 3, WAR_DAYS = 2, GROUND_DAYS = 6; // troops crossing are nothing new only in a long war
const enoughSaid = (outlets) => outlets.size >= WAR_OUTLETS && [...outlets].some((x) => x[0] === '*');
const pair = (a, b) => [a, b].sort().join('|');
export class Wars {
  constructor(saved = {}) { this.days = new Map(Object.entries(saved || {})); }
  // A solid outlet is kept with a star in front: channels nobody vouches for make no war by themselves.
  note(r, ts, name, solid) {
    if (r.kind !== 'war') return;
    const day = Math.floor(ts / DAY), outlet = solid ? `*${name}` : name;
    for (const a of r.by) for (const b of r.on) {
      if (a === b) continue;
      const p = pair(a, b), d = this.days.get(p) || {}, cell = d[day] || (d[day] = [[], [], []]), at = cell[r.strength - 1];
      if (!at.includes(outlet)) { if (at.length < WAR_OUTLETS) at.push(outlet); else if (solid && !at.some((x) => x[0] === '*')) at[0] = outlet; }
      for (const k of Object.keys(d)) if (Number(k) < day - MEMORY_DAYS) delete d[k];
      this.days.set(p, d);
    }
  }
  // Whether everybody struck here was already being struck by one of these before `ts`: said by several outlets on each of
  // two earlier days, at this strength or above. Russia attacking Poland is new although it is at war with Ukraine; an
  // American base in a third country is part of a war with the US.
  known(r, ts) {
    const day = Math.floor(ts / DAY);
    const from = r.ground ? 1 : r.strength;
    const at = (a, b) => Object.entries(this.days.get(pair(a, b)) || {}).filter(([k, cell]) => Number(k) < day && Number(k) >= day - MEMORY_DAYS && enoughSaid(new Set(cell.slice(from - 1).flat()))).length >= (r.ground ? GROUND_DAYS : WAR_DAYS);
    return r.by.size > 0 && r.on.size > 0 && [...r.on].every((b) => [...r.by].some((a) => a !== b && (at(a, b) || (r.base && at(a, 'US')))));
  }
  prune(ts) { const min = Math.floor(ts / DAY) - MEMORY_DAYS; for (const [p, d] of this.days) { for (const k of Object.keys(d)) if (Number(k) < min) delete d[k]; if (!Object.keys(d).length) this.days.delete(p); } }
  toJSON() { return Object.fromEntries(this.days); }
}

// ---------- The call ----------
// A coup in a small country is a message, not a call at night: the call is for the powers, the countries a war with them
// would be fought over, and anything with a nuclear weapon in it.
export const WEIGHTY = new Set(['US', 'CN', 'RU', 'GB', 'FR', 'DE', 'IT', 'JP', 'IN', 'PK', 'IL', 'IR', 'KP', 'KR', 'TW', 'UA', 'PL', 'TR', 'SA', 'CA', 'MX', 'BR', 'AU', 'ES', 'EE', 'LV', 'LT', 'FI', 'SE', 'NO', 'DK', 'NL', 'BE', 'CU', 'VE', 'CO', 'EG', 'SY', 'VA']);
export const mayCall = (story) => !story.natural && (story.kind === 'nuclear' ? story.strength > 1 : [...story.countries].some((c) => WEIGHTY.has(c)));

// What the alert is about, in words of our own: never a headline's.
const WHAT = { leader: 'a leader killed, taken or overthrown', war: 'a new war or major attack', nuclear: 'a nuclear event', attack: 'an attack with hundreds dead' };
export const place = (story) => [...story.countries].map(countryName).filter(Boolean).slice(0, 3).join(', ');
export const label = (story) => `${WHAT[story.kind]}${place(story) ? `: ${place(story)}` : ''}`;

// The countries a story is about: those that two in five of its outlets name. The first report may have brought in another
// ("Caracas bombed, says Colombia's president").
function mostNamed(story) {
  const by = new Map(), all = new Set();
  for (const x of story.reports) for (const c of x.countries) { all.add(x.outlet); if (!by.has(c)) by.set(c, new Set()); by.get(c).add(x.outlet); }
  const out = [...by].filter(([, o]) => o.size >= all.size * 0.4).sort((a, b) => b[1].size - a[1].size).map(([c]) => c);
  return out.length ? new Set(out) : story.countries;
}

// ---------- All of it together ----------
// Reads reports as they come in and keeps the stories of the last WINDOW_MS. take() answers with the story a report
// belongs to, or null when it is nothing of the kind. It decides nothing about sending: that is huge.js.
export class Reader {
  constructor(wars) { this.wars = new Wars(wars); this.stories = []; }
  take(item, now) {
    const title = plain(item.titleEn || item.title);
    const r = read(title);
    if (!r) return null;
    const known = r.kind === 'war' && this.wars.known(r, now);
    const o = outletOf(item);
    if (!r.rumour) this.wars.note(r, now, o.name, o.solid);
    if (known) return null;
    this.stories = this.stories.filter((s) => now - s.last < WINDOW_MS);
    let story = this.stories.find((s) => sameStory(s, r, title));
    if (!story) this.stories.push(story = { kind: r.kind, strength: r.strength, countries: new Set(r.countries), who: '', natural: true, first: now, last: now, reports: [] });
    story.strength = Math.max(story.strength, r.strength);
    story.who ||= r.who || '';
    if (!r.natural) story.natural = false;
    story.last = now;
    story.reports = story.reports.filter((x) => now - x.at < WINDOW_MS).slice(-199);
    story.reports.push({ at: now, title, outlet: o.name, solid: o.solid, rumour: r.rumour, kind: r.kind, shown: o.shown, item, countries: [...r.countries], dead: Boolean(r.dead) });
    story.dead = story.reports.filter((x) => x.dead).length * 2 >= story.reports.length;
    story.countries = mostNamed(story);
    return story;
  }
}
