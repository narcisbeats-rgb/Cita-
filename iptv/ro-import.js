// Public mixed playlist with Romanian channels from dmandache plus the already-used core channels from Nexonic.
// Streams stay direct-to-player; this service never proxies video.
export const ROMANIAN_PLAYLIST_URL = 'https://raw.githubusercontent.com/dmandache/my-iptv-playlist/master/tv.m3u';
const EXISTING_CORE_PLAYLIST_URL = 'https://raw.githubusercontent.com/Nexonic-Technologies/nexonic-iptv/main/playlists/countries/ro.m3u';

const SUPPLEMENTAL_CHANNELS = [
  {
    name: 'Kanal D',
    tvgId: 'KanalD.ro',
    logo: 'https://i.imgur.com/15ILp0P.png',
    url: 'https://stream1.kanald.ro/iphone/knd-live_low/index.m3u8',
    group: '▪●★ Generale ★●▪',
    source: 'PublicIPTV'
  },
  {
    name: 'Taraf TV',
    tvgId: 'TarafTV.ro',
    logo: 'https://i.imgur.com/0iuwjbK.png',
    url: 'https://hls02ns.antenaplay.ro/hls/taraf-tv-sd/index.m3u8',
    group: '▪●★ Generale ★●▪',
    source: 'FreeIPTV / AntenaPlay'
  },
  {
    name: 'National TV',
    tvgId: 'NationalTV.ro',
    logo: '',
    url: 'https://hls01ns.antenaplay.ro/hls/national-tv-sd/index.m3u8',
    group: '▪●★ Generale ★●▪',
    source: 'FreeIPTV / AntenaPlay'
  },
  {
    name: 'Bollywood Classic',
    tvgId: 'BollywoodClassic.ro',
    logo: '',
    url: 'https://hls02ns.antenaplay.ro/hls/bollywood-sd/index.m3u8',
    group: '▪●★ Generale ★●▪',
    source: 'FreeIPTV'
  }
];

const TTL_MS = 30 * 60 * 1000;
let snapshot = { channels: [], refreshedAt: null, lastError: '', source: '' };
let expiresAt = 0;
let pending = null;

const CATEGORIES = {
  general: '▪●★ Generale ★●▪',
  film: '▪●★ Filme ★●▪',
  documentary: '▪●★ Documentare ★●▪',
  sport: '▪●★ Sport ★●▪',
  music: '▪●★ Muzica ★●▪',
  kids: '▪●★ Kids ★●▪',
  regional: '▪●★ Regionale ★●▪'
};

function clean(value, max = 140) {
  return String(value || '').replace(/[\r\n\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
}
function allowedUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}
function attribute(line, name) {
  const match = line.match(new RegExp('(?:^|\\s)' + name.replace(/[-/\\^$*+?.()|[\]{}]/g,'\\$&') + '="([^"]*)"','i'));
  return match ? match[1] : '';
}

export function categoryForRomanianChannel(name, originalGroup = '') {
  // Keep every imported channel in one simple SmartOne group.
  return CATEGORIES.general;
  const s = (String(name) + ' ' + String(originalGroup)).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  if (/(sport|arena|fotbal|football|racing|tennis|eurosport|sportiv)/.test(s)) return CATEGORIES.sport;
  if (/(cartoon|kids|copii|junior|baby|minimax|nickelodeon|disney|ducktv|boomerang)/.test(s)) return CATEGORIES.kids;
  if (/(documentar|discovery|history|historia|explor|nature|animal planet|nat geo|national geographic|viasat)/.test(s)) return CATEGORIES.documentary;
  if (/(muzic|music|radio|mtv|utv|hit ?tv|atomic|kiss|rock|folclor)/.test(s)) return CATEGORIES.music;
  if (/(film|cinema|cine|movie|bollywood|hbo|comedy central|filmbox|cinemaraton|axn)/.test(s)) return CATEGORIES.film;
  if (/(regional|local|judet|targu.mures|targu mures|cluj|iasi|craiova|timisoara|bucovina|banat|bihor|arges|suceava|constanta|brasov|moldova)/.test(s)) return CATEGORIES.regional;
  return CATEGORIES.general;
}

function isExistingCoreChannel(name) {
  const s = String(name || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/^ro:\s*/, '').replace(/\s+/g, ' ').trim();
  return /\bdigi\s*24\b/.test(s) ||
    /^tvr(?:\b|[-.])/.test(s) ||
    /\brealitatea\s*plus\b/.test(s);
}

export function parseRomanianPlaylist(text, source = 'Community') {
  const rows = String(text).split(/\r?\n/);
  const output = [];
  let current = null;
  for (const raw of rows) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) {
      // M3U metadata can contain commas inside quoted attributes (e.g. user-agent).
      let comma = -1, inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') inQuotes = !inQuotes;
        else if (line[i] === ',' && !inQuotes) { comma = i; break; }
      }
      if (comma < 0) { current = null; continue; }
      current = {
        name: clean(line.slice(comma+1)).replace(/^RO:\s*/i, ''),
        tvgId: clean(attribute(line.slice(0,comma), 'tvg-id'), 100),
        logo: allowedUrl(attribute(line.slice(0,comma), 'tvg-logo')),
        originalGroup: clean(attribute(line.slice(0,comma), 'group-title'), 100)
      };
    } else if (current && (line.startsWith('https://') || line.startsWith('http://'))) {
      const url = allowedUrl(line);
      if (url && current.name) {
        output.push({
          name: current.name,
          url,
          tvgId: current.tvgId,
          logo: current.logo,
          group: categoryForRomanianChannel(current.name,current.originalGroup),
          source
        });
      }
      current = null;
      if (output.length >= 2000) break;
    }
  }
  const seen = new Set();
  return output.filter(c => {
    const key = c.name.toLowerCase() + '\x00' + c.url;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function download(url, source) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  timer.unref?.();
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'Accept': 'text/plain,application/vnd.apple.mpegurl,*/*;q=0.5', 'User-Agent': 'NarcisIPTV-PersonalPlaylist/1.0' }, redirect: 'follow' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (Number(res.headers.get('content-length') || 0) > 2_000_000) throw new Error('Playlist prea mare');
    const body = await res.text();
    if (body.length > 2_000_000 || !body.startsWith('#EXTM3U')) throw new Error('Playlist M3U invalid');
    const channels = parseRomanianPlaylist(body, source);
    if (channels.length === 0) throw new Error('Playlist gol');
    return channels;
  } finally { clearTimeout(timer); }
}

export async function getRomanianChannels(enabled = false) {
  if (!enabled) return {channels:[], refreshedAt:null, lastError:'', source:''};
  if (pending) return pending;
  if (expiresAt > Date.now()) return snapshot;
  pending = (async () => {
    try {
      const [communityChannels, preservedCoreChannels] = await Promise.all([
        download(ROMANIAN_PLAYLIST_URL, 'dmandache'),
        download(EXISTING_CORE_PLAYLIST_URL, 'Nexonic (păstrate)')
      ]);
      // Do not import Digi24, TVR or Realitatea Plus from the new list:
      // keep the existing Nexonic entries for those channels instead.
      const channels = communityChannels.filter(c => !isExistingCoreChannel(c.name))
        .concat(preservedCoreChannels.filter(c => isExistingCoreChannel(c.name)))
        .concat(SUPPLEMENTAL_CHANNELS);
      snapshot = {
        channels,
        refreshedAt: new Date().toISOString(),
        lastError: '',
        source: ROMANIAN_PLAYLIST_URL + ' + canale existente păstrate din Nexonic'
      };
      expiresAt = Date.now() + TTL_MS;
      return snapshot;
    } catch (e) {
      snapshot.lastError = 'Nu se poate actualiza lista sursa: ' + String(e.message || e).slice(0,130);
      expiresAt = Date.now() + 90_000;
      return snapshot;
    }
  })();
  try { return await pending; }
  finally { pending = null; }
}
