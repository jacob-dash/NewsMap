// Curated source registry. tier: 1 = breaking/wire (poll 60s), 2 = major outlets (3 min), 3 = wide net (10 min).
// trust: 3 = wire/public broadcaster, 2 = established outlet, 1 = partisan/state/unverified (Claude is told this).
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, REPO_DATA_DIR, config } from './config.js';
import { countryCode } from './gazetteer.js';

// A curated list: the data folder's copy when it has one (Windows: data/ is both), else the one shipped with the code
// (NEWSMAP_DATA_DIR elsewhere, as on Linux).
const listFile = (file) => { const own = path.join(DATA_DIR, file); return fs.existsSync(own) ? own : path.join(REPO_DATA_DIR, file); };
function loadJson(file) { try { return JSON.parse(fs.readFileSync(listFile(file), 'utf8')); } catch { return []; } }
const rss = (id, name, url, { tier = 2, trust = 2, country = '', lang = 'en' } = {}) =>
  ({ id, name, type: 'rss', url, tier, trust, country, lang });
const tg = (handle, name, { tier = 1, trust = 2, country = '', lang = 'en' } = {}) =>
  ({ id: `tg:${handle}`, name, type: 'telegram', url: `https://t.me/s/${handle}`, handle, tier, trust, country, lang });

export const CURATED = [
  // ---- Tier 1: breaking / wires / conflict trackers ----
  rss('bbc-world', 'BBC World', 'https://feeds.bbci.co.uk/news/world/rss.xml', { tier: 1, trust: 3, country: 'GB' }),
  rss('bbc-top', 'BBC Top Stories', 'https://feeds.bbci.co.uk/news/rss.xml', { tier: 1, trust: 3, country: 'GB' }),
  rss('aljazeera', 'Al Jazeera English', 'https://www.aljazeera.com/xml/rss/all.xml', { tier: 1, trust: 2, country: 'QA' }),
  rss('reuters-gn', 'Reuters (via Google News)', 'https://news.google.com/rss/search?q=site:reuters.com&hl=en-US&gl=US&ceid=US:en', { tier: 1, trust: 3, country: 'GB' }),
  rss('ap-gn', 'AP News (via Google News)', 'https://news.google.com/rss/search?q=site:apnews.com&hl=en-US&gl=US&ceid=US:en', { tier: 1, trust: 3, country: 'US' }),
  rss('gn-breaking', 'Google News: breaking', 'https://news.google.com/rss/search?q=breaking+news+when:1h&hl=en-US&gl=US&ceid=US:en', { tier: 1, trust: 1, country: 'US' }),
  rss('aa-live', 'Anadolu Agency Live', 'https://www.aa.com.tr/en/rss/default?cat=live', { tier: 1, trust: 1, country: 'TR' }),
  rss('ukrinform', 'Ukrinform', 'https://www.ukrinform.net/rss/block-lastnews', { tier: 1, trust: 2, country: 'UA' }),
  rss('pravda-ua', 'Ukrainska Pravda (EN)', 'https://www.pravda.com.ua/eng/rss/', { tier: 1, trust: 2, country: 'UA' }),
  rss('timesofisrael', 'Times of Israel', 'https://www.timesofisrael.com/feed/', { tier: 1, trust: 2, country: 'IL' }),
  rss('jpost', 'Jerusalem Post', 'https://www.jpost.com/rss/rssfeedsheadlines.aspx', { tier: 1, trust: 2, country: 'IL' }),
  rss('ynet', 'Ynetnews', 'https://www.ynetnews.com/Integration/StoryRss3082.xml', { tier: 1, trust: 2, country: 'IL' }),
  rss('tass', 'TASS (Russian state)', 'https://tass.com/rss/v2.xml', { tier: 1, trust: 1, country: 'RU' }),
  rss('rt', 'RT (Russian state)', 'https://www.rt.com/rss/news/', { tier: 1, trust: 1, country: 'RU' }),
  rss('meduza', 'Meduza (EN)', 'https://meduza.io/rss/en/all', { tier: 1, trust: 2, country: 'RU' }),
  rss('iranintl', 'Iran International', 'https://www.iranintl.com/en/feed', { tier: 1, trust: 1, country: 'IR' }),
  rss('mee', 'Middle East Eye', 'https://www.middleeasteye.net/rss', { tier: 1, trust: 1, country: 'GB' }),
  { id: 'usgs', name: 'USGS Earthquakes', type: 'usgs', url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson', tier: 1, trust: 3, country: 'US', lang: 'en' },
  { id: 'gdacs', name: 'GDACS Disaster Alerts', type: 'gdacs', url: 'https://www.gdacs.org/xml/rss.xml', tier: 1, trust: 3, country: 'EU', lang: 'en' },
  tg('KyivIndependent_official', 'Kyiv Independent (TG)', { country: 'UA' }),
  tg('bbcbreaking', 'BBC Breaking (TG)', { trust: 3, country: 'GB' }),
  tg('cnnbrk', 'CNN Breaking (TG)', { country: 'US' }),
  tg('france24_en', 'France 24 (TG)', { trust: 3, country: 'FR' }),
  tg('theinsider', 'The Insider (TG)', { trust: 1, country: 'RU' }),
  tg('guardian', 'The Guardian (TG)', { country: 'GB' }),
  tg('nytimes', 'NYT (TG)', { country: 'US' }),

  // ---- Tier 1: official / primary channels (statements are events in themselves) ----
  rss('trump-truth', 'Trump · Truth Social (via trumpstruth.org)', 'https://trumpstruth.org/feed', { tier: 1, trust: 2, country: 'US' }),
  rss('whitehouse', 'White House', 'https://www.whitehouse.gov/news/feed/', { tier: 1, trust: 2, country: 'US' }),
  rss('kremlin', 'Kremlin (EN)', 'http://en.kremlin.ru/events/president/news/feed', { tier: 1, trust: 1, country: 'RU' }),
  rss('pentagon', 'US Dept of Defense releases', 'https://www.defense.gov/DesktopModules/ArticleCS/RSS.ashx?ContentType=1&Site=945&max=10', { tier: 1, trust: 2, country: 'US' }),
  rss('no10', 'UK Prime Minister (No 10)', 'https://www.gov.uk/government/organisations/prime-ministers-office-10-downing-street.atom', { tier: 2, trust: 2, country: 'GB' }),
  rss('un-sg', 'UN Secretary-General', 'https://www.un.org/sg/en/rss.xml', { tier: 2, trust: 3, country: 'UN' }),
  rss('who', 'WHO news', 'https://www.who.int/rss-feeds/news-english.xml', { tier: 3, trust: 3, country: 'CH' }),

  // ---- Nordic national outlets (checked 2026-12-02). The directory and discovery lists carried SVT, NRK, DR, Yle and
  // the big papers at trust 1, so all of it went through the wide-net keyword filter and most never reached a model.
  rss('svt-inrikes', 'SVT Inrikes', 'https://www.svt.se/nyheter/inrikes/rss.xml', { tier: 2, trust: 3, country: 'SE', lang: 'sv' }),
  rss('svd', 'Svenska Dagbladet', 'https://www.svd.se/feed/articles.rss', { tier: 2, trust: 2, country: 'SE', lang: 'sv' }),
  rss('expressen', 'Expressen', 'https://feeds.expressen.se/nyheter/', { tier: 3, trust: 2, country: 'SE', lang: 'sv' }),
  rss('tv4', 'TV4 Nyheterna', 'https://www.tv4.se/rss', { tier: 3, trust: 2, country: 'SE', lang: 'sv' }),
  rss('sydsvenskan', 'Sydsvenskan', 'https://www.sydsvenskan.se/feeds/feed.xml', { tier: 3, trust: 2, country: 'SE', lang: 'sv' }),
  rss('nrk-norge', 'NRK Norge', 'https://www.nrk.no/norge/toppsaker.rss', { tier: 2, trust: 3, country: 'NO', lang: 'no' }),
  rss('tv2-no', 'TV 2 Nyheter', 'https://www.tv2.no/rss/nyheter', { tier: 3, trust: 2, country: 'NO', lang: 'no' }),
  rss('dagbladet', 'Dagbladet', 'https://www.dagbladet.no/?lab_viewport=rss', { tier: 3, trust: 2, country: 'NO', lang: 'no' }),
  rss('berlingske', 'Berlingske', 'https://www.berlingske.dk/content/rss', { tier: 3, trust: 2, country: 'DK', lang: 'da' }),
  rss('bt-dk', 'BT', 'https://www.bt.dk/bt/seneste/rss', { tier: 3, trust: 2, country: 'DK', lang: 'da' }),
  rss('ekstrabladet', 'Ekstra Bladet', 'https://ekstrabladet.dk/rssfeed/all/', { tier: 3, trust: 2, country: 'DK', lang: 'da' }),
  rss('yle-uutiset', 'Yle Uutiset', 'https://feeds.yle.fi/uutiset/v1/recent.rss?publisherIds=YLE_UUTISET', { tier: 2, trust: 3, country: 'FI', lang: 'fi' }),
  rss('mtv-uutiset', 'MTV Uutiset', 'https://www.mtvuutiset.fi/api/feed/rss/uutiset_uusimmat', { tier: 3, trust: 2, country: 'FI', lang: 'fi' }),
  rss('ilta-sanomat', 'Ilta-Sanomat', 'https://www.is.fi/rss/tuoreimmat.xml', { tier: 3, trust: 2, country: 'FI', lang: 'fi' }),
  rss('ruv-frettir', 'RÚV fréttir', 'https://www.ruv.is/rss/frettir', { tier: 3, trust: 3, country: 'IS', lang: 'is' }),
  rss('mbl', 'Morgunblaðið (mbl.is)', 'https://www.mbl.is/feeds/fp/', { tier: 3, trust: 2, country: 'IS', lang: 'is' }),
  rss('visir', 'Vísir', 'https://www.visir.is/rss/allt', { tier: 3, trust: 2, country: 'IS', lang: 'is' }),

  // ---- Tier 2/3: more major outlets (validated 2026-11-03). Outlets that block or lack feeds come via Google News site: searches. ----
  rss('bloomberg-politics', 'Bloomberg Politics', 'https://feeds.bloomberg.com/politics/news.rss', { trust: 2, country: 'US' }),
  rss('bloomberg-markets', 'Bloomberg Markets', 'https://feeds.bloomberg.com/markets/news.rss', { trust: 2, country: 'US', tier: 3 }),
  rss('cnn-gn', 'CNN (via Google News)', 'https://news.google.com/rss/search?q=site:cnn.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US' }),
  rss('wapo-gn', 'Washington Post (via Google News)', 'https://news.google.com/rss/search?q=site:washingtonpost.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US' }),
  rss('afp-gn', 'AFP (via Google News)', 'https://news.google.com/rss/search?q=%22AFP%22+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'FR' }),
  rss('telegraph-gn', 'The Telegraph (via Google News)', 'https://news.google.com/rss/search?q=site:telegraph.co.uk+when:1d&hl=en-GB&gl=GB&ceid=GB:en', { trust: 2, country: 'GB', tier: 3 }),
  rss('thetimes-gn', 'The Times (via Google News)', 'https://news.google.com/rss/search?q=site:thetimes.com+when:1d&hl=en-GB&gl=GB&ceid=GB:en', { trust: 2, country: 'GB', tier: 3 }),
  rss('usatoday-gn', 'USA Today (via Google News)', 'https://news.google.com/rss/search?q=site:usatoday.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US', tier: 3 }),
  rss('pbs', 'PBS NewsHour', 'https://www.pbs.org/newshour/feeds/rss/headlines', { trust: 3, country: 'US' }),
  rss('chitrib-gn', 'Chicago Tribune (via Google News)', 'https://news.google.com/rss/search?q=site:chicagotribune.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US', tier: 3 }),
  rss('bostonglobe-gn', 'Boston Globe (via Google News)', 'https://news.google.com/rss/search?q=site:bostonglobe.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US', tier: 3 }),
  rss('axios', 'Axios', 'https://api.axios.com/feed/', { trust: 2, country: 'US' }),
  rss('thehill', 'The Hill', 'https://thehill.com/feed/', { trust: 2, country: 'US', tier: 3 }),
  rss('dailymail-world', 'Daily Mail World', 'https://www.dailymail.co.uk/news/worldnews/index.rss', { trust: 1, country: 'GB', tier: 3 }),
  rss('time', 'TIME', 'https://time.com/feed/', { trust: 2, country: 'US', tier: 3 }),
  rss('newsweek', 'Newsweek', 'https://www.newsweek.com/rss', { trust: 1, country: 'US', tier: 3 }),
  rss('atlantic', 'The Atlantic', 'https://www.theatlantic.com/feed/all/', { trust: 2, country: 'US', tier: 3 }),
  rss('intercept', 'The Intercept', 'https://theintercept.com/feed/?rss', { trust: 2, country: 'US', tier: 3 }),
  rss('propublica', 'ProPublica', 'https://www.propublica.org/feeds/propublica/main', { trust: 3, country: 'US', tier: 3 }),
  rss('semafor-gn', 'Semafor (via Google News)', 'https://news.google.com/rss/search?q=site:semafor.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US', tier: 3 }),
  rss('defenseone', 'Defense One', 'https://www.defenseone.com/rss/all/', { trust: 2, country: 'US', tier: 3 }),
  rss('breakingdefense', 'Breaking Defense', 'https://breakingdefense.com/feed/', { trust: 2, country: 'US', tier: 3 }),
  rss('militarytimes', 'Military Times', 'https://www.militarytimes.com/arc/outboundfeeds/rss/?outputType=xml', { trust: 2, country: 'US', tier: 3 }),
  rss('defensenews', 'Defense News', 'https://www.defensenews.com/arc/outboundfeeds/rss/?outputType=xml', { trust: 2, country: 'US', tier: 3 }),
  rss('stripes-gn', 'Stars and Stripes (via Google News)', 'https://news.google.com/rss/search?q=site:stripes.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US', tier: 3 }),
  rss('bild', 'Bild', 'https://www.bild.de/feed/alles.xml', { trust: 1, country: 'DE', lang: 'de', tier: 3 }),
  rss('corriere-gn', 'Corriere della Sera (via Google News)', 'https://news.google.com/rss/search?q=site:corriere.it+when:1d&hl=it&gl=IT&ceid=IT:it', { trust: 2, country: 'IT', lang: 'it', tier: 3 }),
  rss('publico-pt', 'Público', 'https://feeds.feedburner.com/PublicoRSS', { trust: 2, country: 'PT', lang: 'pt', tier: 3 }),
  rss('irishtimes', 'Irish Times', 'https://www.irishtimes.com/arc/outboundfeeds/feed-irish-news/', { trust: 2, country: 'IE', tier: 3 }),
  rss('swissinfo-gn', 'Swissinfo (via Google News)', 'https://news.google.com/rss/search?q=site:swissinfo.ch+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 3, country: 'CH', tier: 3 }),
  rss('wyborcza-gn', 'Gazeta Wyborcza (via Google News)', 'https://news.google.com/rss/search?q=site:wyborcza.pl+when:1d&hl=pl&gl=PL&ceid=PL:pl', { trust: 2, country: 'PL', lang: 'pl', tier: 3 }),
  rss('tvpworld-gn', 'TVP World (via Google News)', 'https://news.google.com/rss/search?q=site:tvpworld.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'PL', tier: 3 }),
  rss('ekathimerini-gn', 'Ekathimerini (via Google News)', 'https://news.google.com/rss/search?q=site:ekathimerini.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'GR', tier: 3 }),
  rss('moscowtimes', 'Moscow Times', 'https://www.themoscowtimes.com/rss/news', { trust: 2, country: 'NL' }),
  rss('ria', 'RIA Novosti (Russian state)', 'https://ria.ru/export/rss2/archive/index.xml', { trust: 1, country: 'RU', lang: 'ru' }),
  rss('kommersant', 'Kommersant', 'https://www.kommersant.ru/RSS/news.xml', { trust: 1, country: 'RU', lang: 'ru', tier: 3 }),
  rss('interfax-gn', 'Interfax (via Google News)', 'https://news.google.com/rss/search?q=site:interfax.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'RU', tier: 3 }),
  rss('alarabiya-gn', 'Al Arabiya (via Google News)', 'https://news.google.com/rss/search?q=site:english.alarabiya.net+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'SA' }),
  rss('aawsat', 'Asharq Al-Awsat (EN)', 'https://english.aawsat.com/feed', { trust: 1, country: 'SA', tier: 3 }),
  rss('thenational-gn', 'The National UAE (via Google News)', 'https://news.google.com/rss/search?q=site:thenationalnews.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'AE', tier: 3 }),
  rss('gulfnews-gn', 'Gulf News (via Google News)', 'https://news.google.com/rss/search?q=site:gulfnews.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'AE', tier: 3 }),
  rss('almonitor', 'Al-Monitor', 'https://www.al-monitor.com/rss', { trust: 2, country: 'US', tier: 3 }),
  rss('i24-gn', 'i24NEWS (via Google News)', 'https://news.google.com/rss/search?q=site:i24news.tv+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'IL' }),
  rss('jordantimes-gn', 'Jordan Times (via Google News)', 'https://news.google.com/rss/search?q=site:jordantimes.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'JO', tier: 3 }),
  rss('lorient-gn', "L'Orient Today (via Google News)", 'https://news.google.com/rss/search?q=site:today.lorientlejour.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'LB', tier: 3 }),
  rss('tehrantimes', 'Tehran Times (Iranian state)', 'https://www.tehrantimes.com/rss', { trust: 1, country: 'IR', tier: 3 }),
  rss('presstv-gn', 'Press TV (via Google News)', 'https://news.google.com/rss/search?q=site:presstv.ir+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'IR', tier: 3 }),
  rss('sana', 'SANA (Syrian state)', 'https://sana.sy/en/?feed=rss2', { trust: 1, country: 'SY', tier: 3 }),
  rss('ahram-gn', 'Ahram Online (via Google News)', 'https://news.google.com/rss/search?q=site:english.ahram.org.eg+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'EG', tier: 3 }),
  rss('tolo-gn', 'TOLOnews (via Google News)', 'https://news.google.com/rss/search?q=site:tolonews.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'AF', tier: 3 }),
  rss('cgtn', 'CGTN World (Chinese state)', 'https://www.cgtn.com/subscribe/rss/section/world.xml', { trust: 1, country: 'CN' }),
  rss('xinhua-gn', 'Xinhua (via Google News)', 'https://news.google.com/rss/search?q=site:english.news.cn+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'CN', tier: 3 }),
  rss('globaltimes', 'Global Times (Chinese state)', 'https://www.globaltimes.cn/rss/outbrain.xml', { trust: 1, country: 'CN', tier: 3 }),
  rss('taipeitimes', 'Taipei Times', 'https://www.taipeitimes.com/xml/index.rss', { trust: 2, country: 'TW', tier: 3 }),
  rss('focustaiwan-gn', 'Focus Taiwan (via Google News)', 'https://news.google.com/rss/search?q=site:focustaiwan.tw+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'TW', tier: 3 }),
  rss('nhk-gn', 'NHK World (via Google News)', 'https://news.google.com/rss/search?q=site:www3.nhk.or.jp+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 3, country: 'JP' }),
  rss('kyodo-gn', 'Kyodo News (via Google News)', 'https://news.google.com/rss/search?q=site:english.kyodonews.net+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 3, country: 'JP' }),
  rss('nikkei', 'Nikkei Asia', 'https://asia.nikkei.com/rss/feed/nar', { trust: 2, country: 'JP', tier: 3 }),
  rss('asiatimes', 'Asia Times', 'https://asiatimes.com/feed/', { trust: 1, country: 'HK', tier: 3 }),
  rss('diplomat', 'The Diplomat', 'https://thediplomat.com/feed/', { trust: 2, country: 'US', tier: 3 }),
  rss('rfa', 'Radio Free Asia', 'https://www.rfa.org/english/rss2.xml', { trust: 2, country: 'US', tier: 3 }),
  rss('indianexpress', 'Indian Express', 'https://indianexpress.com/feed/', { trust: 2, country: 'IN' }),
  rss('ndtv', 'NDTV World', 'https://feeds.feedburner.com/ndtvnews-world-news', { trust: 2, country: 'IN' }),
  rss('geo', 'Geo News', 'https://www.geo.tv/rss/1/1', { trust: 1, country: 'PK' }),
  rss('dailystar-bd-gn', 'Daily Star BD (via Google News)', 'https://news.google.com/rss/search?q=site:thedailystar.net+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'BD', tier: 3 }),
  rss('rappler', 'Rappler', 'https://www.rappler.com/feed/', { trust: 2, country: 'PH' }),
  rss('inquirer', 'Inquirer', 'https://newsinfo.inquirer.net/feed', { trust: 2, country: 'PH', tier: 3 }),
  rss('jakartapost-gn', 'Jakarta Post (via Google News)', 'https://news.google.com/rss/search?q=site:thejakartapost.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'ID', tier: 3 }),
  rss('nzherald', 'NZ Herald World', 'https://www.nzherald.co.nz/arc/outboundfeeds/rss/section/world/?outputType=xml', { trust: 2, country: 'NZ', tier: 3 }),
  rss('globeandmail', 'Globe and Mail World', 'https://www.theglobeandmail.com/arc/outboundfeeds/rss/category/world/', { trust: 2, country: 'CA' }),
  rss('ctv-gn', 'CTV News (via Google News)', 'https://news.google.com/rss/search?q=site:ctvnews.ca+when:1d&hl=en-CA&gl=CA&ceid=CA:en', { trust: 2, country: 'CA', tier: 3 }),
  rss('g1', 'G1 Globo Mundo', 'https://g1.globo.com/rss/g1/mundo/', { trust: 2, country: 'BR', lang: 'pt' }),
  rss('clarin', 'Clarín Mundo', 'https://www.clarin.com/rss/mundo/', { trust: 2, country: 'AR', lang: 'es', tier: 3 }),
  rss('lanacion', 'La Nación', 'https://www.lanacion.com.ar/arc/outboundfeeds/rss/?outputType=xml', { trust: 2, country: 'AR', lang: 'es', tier: 3 }),
  rss('infobae-gn', 'Infobae (via Google News)', 'https://news.google.com/rss/search?q=site:infobae.com+when:1d&hl=es-419&gl=AR&ceid=AR:es-419', { trust: 1, country: 'AR', lang: 'es', tier: 3 }),
  rss('eluniversal', 'El Universal (MX)', 'https://www.eluniversal.com.mx/arc/outboundfeeds/rss/', { trust: 2, country: 'MX', lang: 'es', tier: 3 }),
  rss('milenio-gn', 'Milenio (via Google News)', 'https://news.google.com/rss/search?q=site:milenio.com+when:1d&hl=es-419&gl=MX&ceid=MX:es-419', { trust: 2, country: 'MX', lang: 'es', tier: 3 }),
  rss('eltiempo', 'El Tiempo Mundo', 'https://www.eltiempo.com/rss/mundo.xml', { trust: 2, country: 'CO', lang: 'es', tier: 3 }),
  rss('vanguard', 'Vanguard (NG)', 'https://www.vanguardngr.com/feed/', { trust: 1, country: 'NG', tier: 3 }),
  rss('nation-gn', 'Nation Africa (via Google News)', 'https://news.google.com/rss/search?q=site:nation.africa+when:1d&hl=en-KE&gl=KE&ceid=KE:en', { trust: 2, country: 'KE', tier: 3 }),
  rss('dailymaverick-gn', 'Daily Maverick (via Google News)', 'https://news.google.com/rss/search?q=site:dailymaverick.co.za+when:1d&hl=en-ZA&gl=ZA&ceid=ZA:en', { trust: 2, country: 'ZA', tier: 3 }),
  rss('unnews', 'UN News', 'https://news.un.org/feed/subscribe/en/news/all/rss.xml', { trust: 3, country: 'UN', tier: 3 }),

  // ---- Tier 2: major outlets, world desks ----
  rss('guardian-world', 'The Guardian World', 'https://www.theguardian.com/world/rss', { trust: 2, country: 'GB' }),
  rss('nyt-world', 'NYT World', 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml', { trust: 2, country: 'US' }),
  rss('dw-world', 'DW World', 'https://rss.dw.com/rdf/rss-en-world', { trust: 3, country: 'DE' }),
  rss('france24', 'France 24', 'https://www.france24.com/en/rss', { trust: 3, country: 'FR' }),
  rss('rfi', 'RFI English', 'https://www.rfi.fr/en/rss', { trust: 3, country: 'FR' }),
  rss('npr-world', 'NPR World', 'https://feeds.npr.org/1004/rss.xml', { trust: 3, country: 'US' }),
  rss('cbs-world', 'CBS World', 'https://www.cbsnews.com/latest/rss/world', { trust: 2, country: 'US' }),
  rss('abc-intl', 'ABC News Intl', 'https://abcnews.go.com/abcnews/internationalheadlines', { trust: 2, country: 'US' }),
  rss('fox-world', 'Fox News World', 'https://moxie.foxnews.com/google-publisher/world.xml', { trust: 1, country: 'US' }),
  rss('sky-world', 'Sky News World', 'https://feeds.skynews.com/feeds/rss/world.xml', { trust: 2, country: 'GB' }),
  rss('indep-world', 'The Independent World', 'https://www.independent.co.uk/news/world/rss', { trust: 2, country: 'GB' }),
  rss('latimes', 'LA Times World', 'https://www.latimes.com/world-nation/rss2.0.xml', { trust: 2, country: 'US' }),
  rss('wsj-world', 'WSJ World', 'https://feeds.a.dj.com/rss/RSSWorldNews.xml', { trust: 2, country: 'US' }),
  rss('ft-world', 'FT World', 'https://www.ft.com/rss/world', { trust: 2, country: 'GB' }),
  rss('cbc-world', 'CBC World', 'https://www.cbc.ca/webfeed/rss/rss-world', { trust: 3, country: 'CA' }),
  rss('global-ca', 'Global News World', 'https://globalnews.ca/world/feed/', { trust: 2, country: 'CA' }),
  rss('abc-au', 'ABC Australia', 'https://www.abc.net.au/news/feed/2942460/rss.xml', { trust: 3, country: 'AU' }),
  rss('euronews', 'Euronews', 'https://www.euronews.com/rss?level=theme&name=news', { trust: 2, country: 'FR' }),
  rss('rferl', 'RFE/RL', 'https://www.rferl.org/api/zrqiteuuir', { trust: 2, country: 'CZ' }),
  rss('voa', 'Voice of America', 'https://www.voanews.com/api/zq$omekvi_', { trust: 2, country: 'US' }),
  rss('aa-world', 'Anadolu World', 'https://www.aa.com.tr/en/rss/default?cat=world', { trust: 1, country: 'TR' }),
  rss('dailysabah', 'Daily Sabah World', 'https://www.dailysabah.com/rssFeed/world', { trust: 1, country: 'TR' }),
  rss('hurriyet', 'Hurriyet Daily News', 'https://www.hurriyetdailynews.com/rss', { trust: 1, country: 'TR' }),
  rss('arabnews-gn', 'Arab News (via Google News)', 'https://news.google.com/rss/search?q=site:arabnews.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'SA', tier: 3 }),
  rss('haaretz', 'Haaretz', 'https://www.haaretz.com/srv/haaretz-latest-headlines', { trust: 2, country: 'IL' }),
  rss('novaya', 'Novaya Gazeta Europe', 'https://novayagazeta.eu/feed/rss', { trust: 2, country: 'LV' }),
  rss('scmp-china', 'SCMP China', 'https://www.scmp.com/rss/4/feed', { trust: 2, country: 'HK' }),
  rss('scmp-world', 'SCMP World', 'https://www.scmp.com/rss/5/feed', { trust: 2, country: 'HK' }),
  rss('scmp-news', 'SCMP News', 'https://www.scmp.com/rss/91/feed', { trust: 2, country: 'HK', tier: 3 }),
  rss('yonhap', 'Yonhap (EN)', 'https://en.yna.co.kr/RSS/news.xml', { trust: 2, country: 'KR' }),
  rss('koreaherald', 'Korea Herald', 'https://www.koreaherald.com/rss/newsAll', { trust: 2, country: 'KR' }),
  rss('koreatimes', 'Korea Times World', 'https://www.koreatimes.co.kr/www/rss/world.xml', { trust: 2, country: 'KR' }),
  rss('japantimes', 'Japan Times', 'https://www.japantimes.co.jp/feed/', { trust: 2, country: 'JP' }),
  rss('cna', 'CNA Asia', 'https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml&category=6311', { trust: 2, country: 'SG' }),
  rss('straits', 'Straits Times World', 'https://www.straitstimes.com/news/world/rss.xml', { trust: 2, country: 'SG' }),
  rss('bangkokpost', 'Bangkok Post World', 'https://www.bangkokpost.com/rss/data/world.xml', { trust: 2, country: 'TH' }),
  rss('thehindu', 'The Hindu International', 'https://www.thehindu.com/news/international/feeder/default.rss', { trust: 2, country: 'IN' }),
  rss('toi-world', 'Times of India World', 'https://timesofindia.indiatimes.com/rssfeeds/296589292.cms', { trust: 1, country: 'IN' }),
  rss('ht-world', 'Hindustan Times World', 'https://www.hindustantimes.com/feeds/rss/world-news/rssfeed.xml', { trust: 1, country: 'IN' }),
  rss('dawn', 'Dawn (Pakistan)', 'https://www.dawn.com/feeds/home', { trust: 2, country: 'PK' }),
  rss('allafrica', 'AllAfrica Latest', 'https://allafrica.com/tools/headlines/rdf/latest/headlines.rdf', { trust: 1, country: 'ZA', tier: 3 }),
  rss('premiumtimes', 'Premium Times (Nigeria)', 'https://www.premiumtimesng.com/feed', { trust: 2, country: 'NG' }),
  rss('punch', 'Punch (Nigeria)', 'https://punchng.com/feed/', { trust: 1, country: 'NG', tier: 3 }),
  rss('batimes', 'Buenos Aires Times', 'https://www.batimes.com.ar/feed', { trust: 2, country: 'AR', tier: 3 }),
  rss('bbc-mundo', 'BBC Mundo', 'https://www.bbc.com/mundo/index.xml', { trust: 3, country: 'GB', lang: 'es' }),
  rss('elpais', 'El País', 'https://feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/portada', { trust: 2, country: 'ES', lang: 'es' }),
  rss('lemonde', 'Le Monde', 'https://www.lemonde.fr/rss/une.xml', { trust: 2, country: 'FR', lang: 'fr' }),
  rss('spiegel-intl', 'Spiegel International', 'https://www.spiegel.de/international/index.rss', { trust: 2, country: 'DE' }),
  rss('aljazeera-ar', 'Al Jazeera Arabic', 'https://www.aljazeera.net/aljazeerarss/a7c186be-1baa-4bd4-9d80-a84db769f779/73d0e1b4-532f-45ef-b135-bfdff8b8cab9', { trust: 2, country: 'QA', lang: 'ar' }),
  rss('reliefweb', 'ReliefWeb Updates', 'https://reliefweb.int/updates/rss.xml', { trust: 3, country: 'UN', tier: 3 }),
  rss('bellingcat', 'Bellingcat', 'https://www.bellingcat.com/feed/', { trust: 2, country: 'NL', tier: 3 }),
  rss('isw-gn', 'ISW (via Google News)', 'https://news.google.com/rss/search?q=site:understandingwar.org+when:2d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US', tier: 3 }),
  rss('crisisgroup', 'Crisis Group', 'https://www.crisisgroup.org/rss', { trust: 3, country: 'BE', tier: 3 }),
  rss('cnbc-world', 'CNBC World', 'https://www.cnbc.com/id/100727362/device/rss/rss.html', { trust: 2, country: 'US' }),
  rss('politico-gn', 'Politico (via Google News)', 'https://news.google.com/rss/search?q=site:politico.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'US', tier: 3 }),
  rss('nypost', 'NY Post', 'https://nypost.com/feed/', { trust: 1, country: 'US', tier: 3 }),

  // ---- Regional desks (added 2026-11-29 after the coverage audit: Africa, the Pacific, the Caribbean and Central Asia
  // had no trusted source, so everything from there had to pass the wide net's keyword pre-filter). ----
  rss('bbc-africa', 'BBC Africa', 'https://feeds.bbci.co.uk/news/world/africa/rss.xml', { trust: 3, country: 'GB' }),
  rss('bbc-latam', 'BBC Latin America', 'https://feeds.bbci.co.uk/news/world/latin_america/rss.xml', { trust: 3, country: 'GB' }),
  rss('bbc-asia', 'BBC Asia', 'https://feeds.bbci.co.uk/news/world/asia/rss.xml', { trust: 3, country: 'GB' }),
  rss('bbc-afrique', 'BBC Afrique', 'https://www.bbc.com/afrique/index.xml', { trust: 3, country: 'GB', lang: 'fr' }),
  rss('rfi-afrique', 'RFI Afrique', 'https://www.rfi.fr/fr/afrique/rss', { trust: 3, country: 'FR', lang: 'fr' }),
  rss('rfi-pt', 'RFI Português', 'https://www.rfi.fr/pt/rss', { trust: 3, country: 'FR', lang: 'pt' }),
  rss('dw-africa', 'DW Africa', 'https://rss.dw.com/rdf/rss-en-africa', { trust: 3, country: 'DE' }),
  rss('dw-pt-africa', 'DW Português para África', 'https://rss.dw.com/rdf/rss-br-africa', { trust: 3, country: 'DE', lang: 'pt' }),
  rss('rnz-pacific', 'RNZ Pacific', 'https://www.rnz.co.nz/rss/pacific.xml', { trust: 3, country: 'NZ' }),
  rss('abc-pacific', 'ABC Pacific', 'https://www.abc.net.au/news/feed/9167762/rss.xml', { trust: 3, country: 'AU' }),
  rss('africanews', 'Africanews', 'https://www.africanews.com/feed/rss', { trust: 2, country: 'FR' }),
  rss('jeuneafrique', 'Jeune Afrique', 'https://www.jeuneafrique.com/feed/', { trust: 2, country: 'FR', lang: 'fr' }),
  rss('africareport', 'The Africa Report', 'https://www.theafricareport.com/feed/', { trust: 2, country: 'FR', tier: 3 }),
  rss('eastafrican-gn', 'The East African (via Google News)', 'https://news.google.com/rss/search?q=site:theeastafrican.co.ke+when:2d&hl=en-KE&gl=KE&ceid=KE:en', { trust: 2, country: 'KE', tier: 3 }),
  rss('newhumanitarian', 'The New Humanitarian', 'https://www.thenewhumanitarian.org/rss/all.xml', { trust: 2, country: 'CH', tier: 3 }),
  rss('balkaninsight', 'Balkan Insight', 'https://balkaninsight.com/feed/', { trust: 2, country: 'RS', tier: 3 }),
  rss('mercopress', 'MercoPress', 'https://en.mercopress.com/rss/', { trust: 2, country: 'UY', tier: 3 }),
  rss('timesca', 'Times of Central Asia', 'https://timesca.com/feed/', { trust: 2, country: 'KZ', tier: 3 }),
  rss('islandsbusiness', 'Islands Business', 'https://islandsbusiness.com/feed/', { trust: 2, country: 'FJ', tier: 3 }),
  rss('caribnewsglobal', 'Caribbean News Global', 'https://www.caribbeannewsglobal.com/feed/', { trust: 1, country: 'LC', tier: 3 }),
  // ---- China desk (added 2026-12-03). Mainland China had 17 sources, all state media or ministries through Google News
  // searches, and the only trusted outlet aimed at the mainland (SCMP China) was pointed at SCMP's World feed. Chinese-
  // language desks of the public broadcasters, the mainland's commercial papers (via Google News: no feeds of their own)
  // and Taiwanese and Singaporean coverage of the mainland. All checked to return fresh items on 2026-12-03.
  rss('bbc-zhongwen', 'BBC 中文', 'https://feeds.bbci.co.uk/zhongwen/simp/rss.xml', { trust: 3, country: 'GB', lang: 'zh' }),
  rss('dw-zh', 'DW 中文', 'https://rss.dw.com/rdf/rss-chi-all', { trust: 3, country: 'DE', lang: 'zh', tier: 3 }),
  rss('rfi-zh', 'RFI 中文', 'https://www.rfi.fr/cn/rss', { trust: 3, country: 'FR', lang: 'zh', tier: 3 }),
  rss('nyt-cn', '纽约时报中文网', 'https://cn.nytimes.com/rss/', { trust: 2, country: 'US', lang: 'zh', tier: 3 }),
  rss('cna-mainland', '中央社 兩岸', 'https://feeds.feedburner.com/rsscna/mainland', { trust: 2, country: 'TW', lang: 'zh', tier: 3 }),
  rss('zaobao-cn-gn', '联合早报 中国 (via Google News)', 'https://news.google.com/rss/search?q=site%3Azaobao.com.sg%20%E4%B8%AD%E5%9B%BD%20when%3A1d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans', { trust: 2, country: 'SG', lang: 'zh', tier: 3 }),
  rss('caixin-global-gn', 'Caixin Global (via Google News)', 'https://news.google.com/rss/search?q=site:caixinglobal.com+when:1d&hl=en-US&gl=US&ceid=US:en', { trust: 2, country: 'CN', tier: 3 }),
  rss('caixin-gn', '财新 (via Google News)', 'https://news.google.com/rss/search?q=site%3Acaixin.com%20when%3A1d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans', { trust: 2, country: 'CN', lang: 'zh', tier: 3 }),
  rss('thepaper-gn', '澎湃新闻 The Paper (via Google News)', 'https://news.google.com/rss/search?q=site%3Athepaper.cn%20when%3A1d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans', { trust: 1, country: 'CN', lang: 'zh', tier: 3 }),
  rss('bjnews-gn', '新京报 Beijing News (via Google News)', 'https://news.google.com/rss/search?q=site%3Abjnews.com.cn%20when%3A1d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans', { trust: 1, country: 'CN', lang: 'zh', tier: 3 }),
  rss('chinanews', '中国新闻网 滚动 (Chinese state)', 'https://www.chinanews.com.cn/rss/scroll-news.xml', { trust: 1, country: 'CN', lang: 'zh' }),
  rss('ecns', 'ECNS (Chinese state)', 'https://www.ecns.cn/rss/rss.xml', { trust: 1, country: 'CN', tier: 3 }),
  rss('cgtn-china', 'CGTN China (Chinese state)', 'https://www.cgtn.com/subscribe/rss/section/china.xml', { trust: 1, country: 'CN', tier: 3 }),
  rss('sixthtone', 'Sixth Tone (Shanghai state-owned)', 'https://www.sixthtone.com/rss', { trust: 1, country: 'CN', tier: 3 }),
  rss('rfa-mandarin', 'RFA 普通话 (US-funded)', 'https://www.rfa.org/mandarin/RSS', { trust: 1, country: 'US', lang: 'zh', tier: 3 }),
  rss('gn-cn-events-en', 'Google News · China events (en)', 'https://news.google.com/rss/search?q=China%20(killed%20OR%20dead%20OR%20crash%20OR%20explosion%20OR%20flood%20OR%20earthquake%20OR%20protest%20OR%20fire%20OR%20landslide%20OR%20arrested)%20when%3A1d&hl=en-US&gl=US&ceid=US:en', { trust: 1, country: 'CN', tier: 3 }),
  rss('gn-cn-events-zh', 'Google News · 中国 events (zh-CN)', 'https://news.google.com/rss/search?q=%E4%B8%AD%E5%9B%BD%20(%E6%AD%BB%E4%BA%A1%20OR%20%E9%81%87%E9%9A%BE%20OR%20%E7%88%86%E7%82%B8%20OR%20%E6%8A%97%E8%AE%AE%20OR%20%E5%9C%B0%E9%9C%87%20OR%20%E6%B4%AA%E6%B0%B4%20OR%20%E7%81%AB%E7%81%BE%20OR%20%E4%BA%8B%E6%95%85%20OR%20%E8%90%BD%E9%A9%AC%20OR%20%E8%A2%AB%E6%9F%A5)%20when%3A1d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans', { trust: 1, country: 'CN', lang: 'zh', tier: 3 }),
  rss('gn-cn-events-tw', 'Google News · 大陸 events (zh-TW)', 'https://news.google.com/rss/search?q=(%E5%A4%A7%E9%99%B8%20OR%20%E4%B8%AD%E5%9C%8B%20OR%20%E4%B8%AD%E5%85%B1)%20(%E6%AD%BB%E4%BA%A1%20OR%20%E9%81%87%E9%9B%A3%20OR%20%E7%88%86%E7%82%B8%20OR%20%E6%8A%97%E8%AD%B0%20OR%20%E5%9C%B0%E9%9C%87%20OR%20%E6%B4%AA%E6%B0%B4%20OR%20%E7%81%AB%E7%81%BD%20OR%20%E4%BA%8B%E6%95%85%20OR%20%E8%90%BD%E9%A6%AC%20OR%20%E8%BB%8D%E6%BC%94)%20when%3A1d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant', { trust: 1, country: 'TW', lang: 'zh', tier: 3 }),
];

// Feeds from the public rss-news-list directory (519 feeds, 28 countries). Only general/world/breaking
// sections are included; sport/culture/lifestyle/business sections are skipped. These poll on tier 3.
const DIRECTORY_SECTION = /\b(world|top|breaking|latest|international|home|news|all|une|monde|mundo|internacional|esteri|ausland|buitenland|utrikes|udland|urix|senaste|siste|seneste|tuoreimmat|najnowsze|friss|ultim\w*|zprávy|hlavní|startseite|portada|homepage|aktuell|neueste|nachrichten|headlines|politics|politik|nyheter|nieuws|notícias|info)\b/iu;
const DIRECTORY_SKIP = /\b(sport\w*|cricket|rugby|football|culture|kultur|cultura|entertainment|celebrity|lifestyle|feuilleton|travel|health|science|tech\w*|business|economy|economie|wirtschaft|économie|economía|finance|money|opinion|weird|royal|obituar\w*|crypto|intelligence artificielle|small business|earnings|commentary|podcast|digital|pixels|planète|gesellschaft|wissen|zeitgeist|panorama)\b/iu;
const CC3TO2 = { GBR: 'GB', USA: 'US', FRA: 'FR', DEU: 'DE', QAT: 'QA', IND: 'IN', CAN: 'CA', AUS: 'AU', SGP: 'SG', IRL: 'IE', BEL: 'BE', JPN: 'JP', ITA: 'IT', ESP: 'ES', NLD: 'NL', PRT: 'PT', AUT: 'AT', CHE: 'CH', POL: 'PL', SWE: 'SE', NOR: 'NO', DNK: 'DK', FIN: 'FI', CZE: 'CZ', HUN: 'HU', ROU: 'RO', UKR: 'UA', SRB: 'RS' };

export function loadDirectorySources() {
  try {
    const list = JSON.parse(fs.readFileSync(listFile('rss-directory.json'), 'utf8'));
    const curatedUrls = new Set(CURATED.map((s) => s.url.replace(/^http:/, 'https:')));
    const out = [];
    for (const f of list) {
      const name = `${f.name || ''}`;
      if (!DIRECTORY_SECTION.test(name) || DIRECTORY_SKIP.test(name)) continue;
      const url = f.URL.replace(/^http:/, 'https:');
      if (curatedUrls.has(url)) continue;
      const id = 'dir:' + url.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-').slice(0, 80);
      if (out.some((s) => s.id === id)) continue;
      out.push({ id, name: `${f.src_name_short} · ${name}`, type: 'rss', url, tier: 3, trust: 1, country: CC3TO2[f.src_country] || '', lang: '' });
    }
    return out;
  } catch (e) {
    console.warn('[sources] could not load rss-directory.json:', e.message);
    return [];
  }
}

// Direct feeds from local outlets in countries the curated list and the Google News editions reach only through
// searches (data/regional_feeds.json: Sahel, Horn and southern Africa, Central Asia, the Pacific, the Andes...).
// Verified to parse on 2026-11-05 (second batch 2026-11-29); tier 3, own language. Trust is 1 (the wide net) unless the
// entry says "trust": 2 or 3: an established national outlet, which skips the keyword pre-filter like a curated source.
export function loadRegionalSources() {
  return loadJson('regional_feeds.json').map((s) => ({ id: 'rg:' + s.url.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-').slice(0, 80), name: s.name, type: 'rss', url: s.url, tier: 3, trust: s.trust === 2 || s.trust === 3 ? s.trust : 1, country: s.country || '', lang: s.lang || '' }));
}

// Optional user additions: data/extra_sources.json = [{ id, name, type: "rss"|"telegram", url|handle, tier, trust, country }]
export function loadUserSources() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'extra_sources.json'), 'utf8'));
    return list.map((s) => s.type === 'telegram' ? tg(s.handle, s.name || s.handle, s) : rss(s.id || s.url, s.name || s.url, s.url, s));
  } catch { return []; }
}

// Google News top stories per country/language edition. Google aggregates thousands of local outlets, so this is the
// cheapest way to cover the whole world's press. Tier 2, trust 1 (headlines only, we don't know the publisher's quality).
const GOOGLE_EDITIONS = [
  ['US', 'en-US', 'US', 'US:en'], ['GB', 'en-GB', 'GB', 'GB:en'], ['CA', 'en-CA', 'CA', 'CA:en'], ['AU', 'en-AU', 'AU', 'AU:en'], ['IN', 'en-IN', 'IN', 'IN:en'], ['IE', 'en-IE', 'IE', 'IE:en'],
  ['ZA', 'en-ZA', 'ZA', 'ZA:en'], ['NG', 'en-NG', 'NG', 'NG:en'], ['KE', 'en-KE', 'KE', 'KE:en'], ['PK', 'en-PK', 'PK', 'PK:en'], ['PH', 'en-PH', 'PH', 'PH:en'], ['SG', 'en-SG', 'SG', 'SG:en'], ['MY', 'en-MY', 'MY', 'MY:en'], ['NZ', 'en-NZ', 'NZ', 'NZ:en'], ['IL', 'en-IL', 'IL', 'IL:en'],
  ['DE', 'de', 'DE', 'DE:de'], ['AT', 'de', 'AT', 'AT:de'], ['CH', 'de', 'CH', 'CH:de'], ['FR', 'fr', 'FR', 'FR:fr'], ['BE', 'fr', 'BE', 'BE:fr'], ['ES', 'es', 'ES', 'ES:es'], ['MX', 'es-419', 'MX', 'MX:es-419'], ['AR', 'es-419', 'AR', 'AR:es-419'], ['CO', 'es-419', 'CO', 'CO:es-419'], ['CL', 'es-419', 'CL', 'CL:es-419'], ['PE', 'es-419', 'PE', 'PE:es-419'], ['VE', 'es-419', 'VE', 'VE:es-419'],
  ['BR', 'pt-BR', 'BR', 'BR:pt-419'], ['PT', 'pt-PT', 'PT', 'PT:pt-150'], ['IT', 'it', 'IT', 'IT:it'], ['NL', 'nl', 'NL', 'NL:nl'], ['SE', 'sv', 'SE', 'SE:sv'], ['NO', 'no', 'NO', 'NO:no'], ['PL', 'pl', 'PL', 'PL:pl'], ['CZ', 'cs', 'CZ', 'CZ:cs'], ['HU', 'hu', 'HU', 'HU:hu'], ['RO', 'ro', 'RO', 'RO:ro'], ['GR', 'el', 'GR', 'GR:el'], ['TR', 'tr', 'TR', 'TR:tr'],
  ['UA', 'uk', 'UA', 'UA:uk'], ['RU', 'ru', 'RU', 'RU:ru'], ['RS', 'sr', 'RS', 'RS:sr'], ['BG', 'bg', 'BG', 'BG:bg'], ['LT', 'lt', 'LT', 'LT:lt'], ['LV', 'lv', 'LV', 'LV:lv'],
  ['CU', 'es-419', 'CU', 'CU:es-419'],
  ['EG', 'ar', 'EG', 'EG:ar'], ['SA', 'ar', 'SA', 'SA:ar'], ['AE', 'ar', 'AE', 'AE:ar'], ['LB', 'ar', 'LB', 'LB:ar'], ['IL', 'he', 'IL', 'IL:he'],
  ['JP', 'ja', 'JP', 'JP:ja'], ['KR', 'ko', 'KR', 'KR:ko'], ['TW', 'zh-TW', 'TW', 'TW:zh-Hant'], ['HK', 'zh-HK', 'HK', 'HK:zh-Hant'], ['CN', 'zh-CN', 'CN', 'CN:zh-Hans'], ['ID', 'id', 'ID', 'ID:id'], ['TH', 'th', 'TH', 'TH:th'], ['VN', 'vi', 'VN', 'VN:vi'], ['BD', 'bn', 'BD', 'BD:bn'], ['IN', 'hi', 'IN', 'IN:hi'],
  ['ET', 'en-ET', 'ET', 'ET:en'], ['GH', 'en-GH', 'GH', 'GH:en'], ['TZ', 'en-TZ', 'TZ', 'TZ:en'], ['UG', 'en-UG', 'UG', 'UG:en'], ['ZW', 'en-ZW', 'ZW', 'ZW:en'], ['SN', 'fr', 'SN', 'SN:fr'], ['MA', 'fr', 'MA', 'MA:fr'],
];
// Event vocabulary per language for Google News *search* feeds. An edition's front page is ~38 items of mostly
// politics and sport; a search for the words that event headlines use returns up to 100 items of exactly what the map
// wants, in the country's own language. (Topic feeds such as NATION return nothing outside the US edition.)
const EVENT_TERMS = {
  en: 'killed OR dead OR crash OR explosion OR flood OR earthquake OR protest OR attack OR shooting OR outbreak',
  es: 'muertos OR heridos OR explosión OR ataque OR protesta OR sismo OR terremoto OR inundación OR incendio OR tiroteo',
  pt: 'mortos OR feridos OR explosão OR ataque OR protesto OR terremoto OR enchente OR incêndio OR tiroteio OR acidente',
  fr: 'morts OR blessés OR explosion OR attaque OR manifestation OR séisme OR inondation OR incendie OR fusillade OR accident',
  de: 'Tote OR Verletzte OR Explosion OR Angriff OR Protest OR Erdbeben OR Hochwasser OR Brand OR Schüsse OR Unglück',
  it: 'morti OR feriti OR esplosione OR attacco OR protesta OR terremoto OR alluvione OR incendio OR sparatoria OR incidente',
  nl: 'doden OR gewonden OR explosie OR aanval OR protest OR aardbeving OR overstroming OR brand OR schietpartij OR ongeluk',
  sv: 'döda OR skadade OR explosion OR attack OR protest OR jordbävning OR översvämning OR brand OR skjutning OR olycka',
  no: 'døde OR skadde OR eksplosjon OR angrep OR protest OR jordskjelv OR flom OR brann OR skyting OR ulykke',
  pl: 'zabitych OR rannych OR wybuch OR atak OR protest OR trzęsienie OR powódź OR pożar OR strzelanina OR wypadek',
  cs: 'mrtví OR zranění OR výbuch OR útok OR protest OR zemětřesení OR povodeň OR požár OR střelba OR nehoda',
  hu: 'halott OR sérült OR robbanás OR támadás OR tüntetés OR földrengés OR árvíz OR tűz OR lövöldözés OR baleset',
  ro: 'morți OR răniți OR explozie OR atac OR protest OR cutremur OR inundații OR incendiu OR împușcături OR accident',
  el: 'νεκροί OR τραυματίες OR έκρηξη OR επίθεση OR διαδήλωση OR σεισμός OR πλημμύρα OR φωτιά OR πυροβολισμοί OR δυστύχημα',
  tr: 'öldü OR yaralandı OR patlama OR saldırı OR protesto OR deprem OR sel OR yangın OR silahlı OR kaza',
  uk: 'загинули OR поранені OR вибух OR атака OR протест OR землетрус OR повінь OR пожежа OR стрілянина OR аварія',
  ru: 'погибли OR пострадали OR взрыв OR атака OR протест OR землетрясение OR наводнение OR пожар OR стрельба OR авария',
  sr: 'poginuli OR povređeni OR eksplozija OR napad OR protest OR zemljotres OR poplava OR požar OR pucnjava OR nesreća',
  bg: 'загинали OR ранени OR експлозия OR атака OR протест OR земетресение OR наводнение OR пожар OR стрелба OR катастрофа',
  lt: 'žuvo OR sužeisti OR sprogimas OR ataka OR protestas OR potvynis OR gaisras OR šaudymas OR avarija',
  lv: 'bojā OR ievainoti OR sprādziens OR uzbrukums OR protests OR plūdi OR ugunsgrēks OR apšaude OR avārija',
  ar: 'قتلى OR مصرع OR انفجار OR هجوم OR احتجاج OR زلزال OR فيضان OR حريق OR "إطلاق نار" OR حادث',
  he: 'הרוגים OR פצועים OR פיצוץ OR פיגוע OR הפגנה OR "רעידת אדמה" OR שיטפון OR שריפה OR ירי OR תאונה',
  ja: '死亡 OR 負傷 OR 爆発 OR 攻撃 OR 抗議 OR 地震 OR 洪水 OR 火災 OR 銃撃 OR 事故',
  ko: '사망 OR 부상 OR 폭발 OR 공격 OR 시위 OR 지진 OR 홍수 OR 화재 OR 총격 OR 사고',
  zh: '死亡 OR 遇难 OR 爆炸 OR 袭击 OR 抗议 OR 地震 OR 洪水 OR 火灾 OR 枪击 OR 事故',
  id: 'tewas OR terluka OR ledakan OR serangan OR demo OR gempa OR banjir OR kebakaran OR penembakan OR kecelakaan',
  th: 'เสียชีวิต OR บาดเจ็บ OR ระเบิด OR โจมตี OR ประท้วง OR แผ่นดินไหว OR น้ำท่วม OR ไฟไหม้ OR ยิง OR อุบัติเหตุ',
  vi: '"thiệt mạng" OR "bị thương" OR nổ OR "tấn công" OR "biểu tình" OR "động đất" OR "lũ lụt" OR cháy OR "nổ súng" OR "tai nạn"',
  bn: 'নিহত OR আহত OR বিস্ফোরণ OR হামলা OR বিক্ষোভ OR ভূমিকম্প OR বন্যা OR আগুন OR গুলি OR দুর্ঘটনা',
  hi: 'मौत OR घायल OR विस्फोट OR हमला OR प्रदर्शन OR भूकंप OR बाढ़ OR आग OR गोलीबारी OR हादसा',
};
const termsFor = (hl) => EVENT_TERMS[hl.split('-')[0]] || EVENT_TERMS.en;
const gnSearch = (q, hl, gl, ceid) => `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:1d`)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;

// Countries without a Google News edition: watched through a regional edition in the right language, by name plus the
// event terms. [cc, name as written in that language, hl, gl, ceid].
const LATAM = ['es-419', 'US', 'US:es-419'], FR = ['fr', 'FR', 'FR:fr'], EN = ['en-US', 'US', 'US:en'], PT = ['pt-PT', 'PT', 'PT:pt-150'], RU = ['ru', 'RU', 'RU:ru'], AR = ['ar', 'EG', 'EG:ar'], ES = ['es', 'ES', 'ES:es'], NL = ['nl', 'NL', 'NL:nl'];
const COUNTRY_WATCH = [
  ['EC', 'Ecuador', ...LATAM], ['BO', 'Bolivia', ...LATAM], ['PY', 'Paraguay', ...LATAM], ['UY', 'Uruguay', ...LATAM], ['GT', 'Guatemala', ...LATAM], ['HN', 'Honduras', ...LATAM],
  ['SV', '"El Salvador"', ...LATAM], ['NI', 'Nicaragua', ...LATAM], ['CR', '"Costa Rica"', ...LATAM], ['PA', 'Panamá', ...LATAM], ['DO', '"República Dominicana"', ...LATAM], ['HT', 'Haïti', ...FR],
  ['CM', 'Cameroun', ...FR], ['CI', '"Côte d\'Ivoire"', ...FR], ['CD', '(RDC OR Kinshasa OR "Nord-Kivu")', ...FR], ['ML', 'Mali', ...FR], ['NE', 'Niger', ...FR], ['BF', '"Burkina Faso"', ...FR],
  ['TD', 'Tchad', ...FR], ['GN', 'Guinée', ...FR], ['BJ', 'Bénin', ...FR], ['TG', 'Togo', ...FR], ['GA', 'Gabon', ...FR], ['MG', 'Madagascar', ...FR], ['DZ', 'Algérie', ...FR], ['TN', 'Tunisie', ...FR], ['CG', 'Brazzaville', ...FR],
  ['SD', 'Sudan', ...EN], ['SS', '"South Sudan"', ...EN], ['SO', 'Somalia', ...EN], ['LY', 'Libya', ...EN], ['ZM', 'Zambia', ...EN], ['MW', 'Malawi', ...EN], ['RW', 'Rwanda', ...EN], ['BI', 'Burundi', ...EN],
  ['SL', '"Sierra Leone"', ...EN], ['LR', 'Liberia', ...EN], ['ER', 'Eritrea', ...EN], ['MR', 'Mauritania', ...EN], ['BW', 'Botswana', ...EN], ['NA', 'Namibia', ...EN], ['CM', 'Cameroon', ...EN],
  ['AO', 'Angola', ...PT], ['MZ', 'Moçambique', ...PT], ['GW', 'Guiné-Bissau', ...PT],
  ['MM', 'Myanmar', ...EN], ['KH', 'Cambodia', ...EN], ['LA', 'Laos', ...EN], ['NP', 'Nepal', ...EN], ['LK', '"Sri Lanka"', ...EN], ['MN', 'Mongolia', ...EN], ['AF', 'Afghanistan', ...EN],
  ['PG', '"Papua New Guinea"', ...EN], ['FJ', 'Fiji', ...EN], ['MV', 'Maldives', ...EN], ['BT', 'Bhutan', ...EN],
  ['KZ', 'Казахстан', ...RU], ['UZ', 'Узбекистан', ...RU], ['KG', '(Кыргызстан OR Киргизия)', ...RU], ['TJ', 'Таджикистан', ...RU], ['TM', 'Туркменистан', ...RU],
  ['AM', 'Армения', ...RU], ['AZ', 'Азербайджан', ...RU], ['GE', 'Грузия', ...RU], ['MD', 'Молдова', ...RU], ['BY', 'Беларусь', ...RU],
  ['IQ', 'العراق', ...AR], ['SY', 'سوريا', ...AR], ['JO', 'الأردن', ...AR], ['YE', 'اليمن', ...AR], ['OM', '"سلطنة عمان"', ...AR], ['KW', 'الكويت', ...AR], ['QA', 'قطر', ...AR], ['BH', 'البحرين', ...AR],
  ['LY', 'ليبيا', ...AR], ['SD', 'السودان', ...AR], ['PS', '(غزة OR "الضفة الغربية")', ...AR], ['LB', 'لبنان', ...AR],
  // Added 2026-11-29: countries that had no source at all, or only a feed or two.
  ['CF', '(Centrafrique OR Bangui)', ...FR], ['DJ', 'Djibouti', ...FR], ['KM', 'Comores', ...FR], ['MU', '"île Maurice"', ...FR], ['NC', '"Nouvelle-Calédonie"', ...FR], ['LU', 'Luxembourg', ...FR],
  ['GQ', '"Guinea Ecuatorial"', ...ES], ['PR', '"Puerto Rico"', ...LATAM], ['CV', '"Cabo Verde"', ...PT], ['ST', '"São Tomé"', ...PT], ['TL', '"Timor-Leste"', ...PT], ['SR', 'Suriname', ...NL],
  ['LS', 'Lesotho', ...EN], ['SZ', '(Eswatini OR Swaziland)', ...EN], ['GM', 'Gambia', ...EN], ['SC', 'Seychelles', ...EN], ['MU', 'Mauritius', ...EN], ['AO', 'Angola', ...EN], ['MZ', 'Mozambique', ...EN],
  ['JM', 'Jamaica', ...EN], ['TT', '"Trinidad and Tobago"', ...EN], ['BS', 'Bahamas', ...EN], ['BB', 'Barbados', ...EN], ['GY', 'Guyana', ...EN], ['BZ', 'Belize', ...EN],
  ['AG', '"Antigua and Barbuda"', ...EN], ['DM', 'Dominica -Dominican', ...EN], ['GD', 'Grenada', ...EN], ['KN', '("Saint Kitts" OR "St Kitts")', ...EN], ['LC', '("Saint Lucia" OR "St Lucia")', ...EN], ['VC', '("Saint Vincent" OR "St Vincent")', ...EN],
  ['SB', '"Solomon Islands"', ...EN], ['VU', 'Vanuatu', ...EN], ['WS', 'Samoa', ...EN], ['TO', 'Tonga', ...EN], ['KI', 'Kiribati', ...EN], ['MH', '"Marshall Islands"', ...EN], ['FM', 'Micronesia', ...EN], ['PW', 'Palau', ...EN], ['NR', 'Nauru', ...EN], ['TV', 'Tuvalu', ...EN],
  ['BN', 'Brunei', ...EN], ['TL', '("Timor-Leste" OR "East Timor")', ...EN], ['KP', '"North Korea"', ...EN], ['GL', 'Greenland', ...EN],
  ['MT', 'Malta', ...EN], ['IS', 'Iceland', ...EN], ['AL', 'Albania', ...EN], ['MK', '"North Macedonia"', ...EN], ['XK', 'Kosovo', ...EN], ['BA', 'Bosnia', ...EN], ['ME', 'Montenegro', ...EN], ['CY', 'Cyprus', ...EN], ['EE', 'Estonia', ...EN],
];
// The watch above only finds a country's deaths and disasters (name AND an event word, last day): for a quiet country
// that is a handful of items a day and never an election, a protest ban or a court ruling. Every watched country that is
// not already a running conflict story (or a name that mostly returns other people's news) also gets the plain search.
// Tier 4 (every 30 min): a day-wide search of a quiet country does not change faster, and it keeps the load on Google down.
const WATCH_HOT = new Set(['SD', 'SS', 'SO', 'LY', 'CD', 'ML', 'NE', 'BF', 'HT', 'MM', 'AF', 'IQ', 'SY', 'YE', 'PS', 'LB', 'KP', 'QA', 'KW', 'BH', 'JO', 'OM', 'GL', 'LU']);
// Editions that share their language with a bigger one: the events search of the Tanzanian, Zimbabwean or Moroccan
// edition returns the American, British or French pool (measured 2026-11-29: no Tanzanian outlet in 100 items), so
// these also get the same search with the country's name in it. 'cc:hl' -> name as written in that language.
const EDITION_NAME = {
  'CA:en-CA': 'Canada', 'AU:en-AU': 'Australia', 'IN:en-IN': 'India', 'IE:en-IE': 'Ireland', 'ZA:en-ZA': '"South Africa"', 'NG:en-NG': 'Nigeria', 'KE:en-KE': 'Kenya', 'PK:en-PK': 'Pakistan',
  'PH:en-PH': 'Philippines', 'SG:en-SG': 'Singapore', 'MY:en-MY': 'Malaysia', 'NZ:en-NZ': '"New Zealand"', 'IL:en-IL': 'Israel', 'ET:en-ET': 'Ethiopia', 'GH:en-GH': 'Ghana', 'TZ:en-TZ': 'Tanzania',
  'UG:en-UG': 'Uganda', 'ZW:en-ZW': 'Zimbabwe', 'AT:de': 'Österreich', 'CH:de': 'Schweiz', 'BE:fr': 'Belgique', 'SN:fr': 'Sénégal', 'MA:fr': 'Maroc', 'CO:es-419': 'Colombia', 'CL:es-419': 'Chile',
  'PE:es-419': 'Perú', 'VE:es-419': 'Venezuela', 'CU:es-419': 'Cuba', 'PT:pt-PT': 'Portugal', 'SA:ar': 'السعودية', 'AE:ar': 'الإمارات', 'LB:ar': 'لبنان',
};

export function googleNewsSources() {
  const out = [];
  for (const [cc, hl, gl, ceid] of GOOGLE_EDITIONS) {
    out.push({ id: `gn:${cc}:${hl}`, name: `Google News · ${cc} (${hl})`, type: 'rss', url: `https://news.google.com/rss?hl=${hl}&gl=${gl}&ceid=${ceid}`, tier: 3, trust: 1, country: cc, lang: hl.split('-')[0] });
    out.push({ id: `gn-ev:${cc}:${hl}`, name: `Google News events · ${cc} (${hl})`, type: 'rss', url: gnSearch(`(${termsFor(hl)})`, hl, gl, ceid), tier: 3, trust: 1, country: cc, lang: hl.split('-')[0] });
    const local = EDITION_NAME[`${cc}:${hl}`];
    if (local) out.push({ id: `gn-evl:${cc}:${hl}`, name: `Google News local events · ${cc} (${hl})`, type: 'rss', url: gnSearch(`${local} (${termsFor(hl)})`, hl, gl, ceid), tier: 3, trust: 1, country: cc, lang: hl.split('-')[0] });
  }
  for (const [cc, name, hl, gl, ceid] of COUNTRY_WATCH) {
    out.push({ id: `gn-cw:${cc}:${hl}`, name: `Google News watch · ${cc} (${hl})`, type: 'rss', url: gnSearch(`${name} (${termsFor(hl)})`, hl, gl, ceid), tier: 3, trust: 1, country: cc, lang: hl.split('-')[0] });
    if (!WATCH_HOT.has(cc)) out.push({ id: `gn-cwp:${cc}:${hl}`, name: `Google News · ${cc} by name (${hl})`, type: 'rss', url: gnSearch(name, hl, gl, ceid), tier: 4, trust: 1, country: cc, lang: hl.split('-')[0] });
  }
  return out;
}

// Output of scripts/discover-feeds.mjs and scripts/discover-telegram.mjs (tier 4: polled every 30 min, pre-filtered before Claude).
const isHttp = (u) => { try { return ['http:', 'https:'].includes(new URL(String(u)).protocol); } catch { return false; } };
const TG_HANDLE = /^\w{3,40}$/;
export function loadDiscoveredSources() {
  const feeds = loadJson('discovered_sources.json').filter((s) => isHttp(s.url)).map((s) => ({ ...s, type: 'rss', tier: 4, trust: 1, country: countryCode(s.country) || '' }));
  // Drop alert bots, radar/air-raid trackers, gossip and link-spam channels: anything posting more than ~150 times a day
  // is not a news desk, and the name patterns below are the usual offenders.
  const TG_NOISE = /радар|тривог|alarm|alert|siren|linkdoni|吃瓜|曝光|猎奇|爆料|spam|casino|crypto|signal|forex|бпла/i;
  const tg = loadJson('discovered_telegram.json')
    .filter((s) => TG_HANDLE.test(String(s.handle || '')) && (s.postsPerDay || 0) <= 150 && !TG_NOISE.test(s.name || '') && !TG_NOISE.test(s.handle || ''))
    .map((s) => ({ ...s, type: 'telegram', tier: 4, trust: 1, url: `https://t.me/s/${s.handle}` }));
  return [...feeds, ...tg];
}

// Output of scripts/build-officials.mjs: governments, militaries, state news agencies and official Telegram channels.
// kind = government | military | state-media. Validated feed or Google News fallback per entry.
export function loadOfficialSources() {
  // The file decides which feeds and channels are read. It cannot make a source a "direct" one (usgs, gdacs: events
  // with no triage), raise it above trust 2, or point a Telegram source anywhere but t.me.
  return loadJson('officials.json')
    .filter((s) => (s.type === 'telegram' ? TG_HANDLE.test(String(s.handle || '')) : s.type === 'rss' && isHttp(s.url)))
    .map((s) => ({ ...s, ...(s.type === 'telegram' ? { url: `https://t.me/s/${s.handle}` } : {}), tier: [1, 2, 3, 4].includes(s.tier) ? s.tier : 2, trust: s.trust === 1 || s.trust === 2 ? s.trust : (s.kind === 'state-media' ? 1 : 2) }));
}

// National outlets that reach the registry through the directory or discovery lists (trust 1 there): public broadcasters
// get trust 3, established papers trust 2, so they skip the wide-net keyword filter and go to the main desk.
const NATIONAL_TRUST = {
  'svt.se': [3, 'sv'], 'sr.se': [3, 'sv'], 'sverigesradio.se': [3, 'sv'], 'nrk.no': [3, 'no'], 'dr.dk': [3, 'da'], 'yle.fi': [3, 'fi'], 'ruv.is': [3, 'is'],
  'dn.se': [2, 'sv'], 'aftonbladet.se': [2, 'sv'], 'expressen.se': [2, 'sv'], 'svd.se': [2, 'sv'], 'aftenposten.no': [2, 'no'], 'vg.no': [2, 'no'],
  'politiken.dk': [2, 'da'], 'jp.dk': [2, 'da'], 'berlingske.dk': [2, 'da'], 'information.dk': [2, 'da'], 'hs.fi': [2, 'fi'], 'iltalehti.fi': [2, 'fi'],
};
function nationalTrust(s) {
  if (s.type !== 'rss' || (s.trust || 1) > 1) return s;
  let host = '';
  try { host = new URL(s.url).hostname.replace(/^(www|rss|feeds|api)\./, ''); } catch { return s; }
  const hit = NATIONAL_TRUST[host];
  return hit ? { ...s, trust: hit[0], tier: Math.min(s.tier || 3, 3), lang: s.lang || hit[1] } : s;
}

export function allSources() {
  const list = [...loadOfficialSources(), ...CURATED, ...googleNewsSources(), ...loadRegionalSources(), ...loadUserSources()];
  if (config.includeRssDirectory) list.push(...loadDirectorySources());
  // Dedupe by URL across everything above (officials first, so they win over a curated duplicate), then append the wide net.
  const ids = new Set(), urls = new Set();
  const deduped = [];
  for (const s of list) {
    const u = s.url.replace(/^http:/, 'https:').toLowerCase();
    if (ids.has(s.id) || urls.has(u)) continue;
    ids.add(s.id); urls.add(u); deduped.push(s);
  }
  list.length = 0; list.push(...deduped);
  for (const s of loadDiscoveredSources()) {
    const u = s.url.replace(/^http:/, 'https:').toLowerCase();
    if (ids.has(s.id) || urls.has(u)) continue;
    ids.add(s.id); urls.add(u); list.push(s);
  }
  return list.map(nationalTrust);
}
