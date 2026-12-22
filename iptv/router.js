import crypto from 'node:crypto';
import path from 'node:path';
import { createHealthMonitor, deduplicateChannels, probeStream } from './health.js';
import { getRomanianChannels, ROMANIAN_PLAYLIST_URL } from './ro-import.js';

const DEMO_CHANNELS = [{
  name: 'TEST – Big Buck Bunny (nu este TV live)',
  url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
  group: '00 • Test SmartOne'
}];

// Remove Digi Sport 1, 2 and 3 from all sources, including S1/S2/S3 variants.
function isDigiSport123(channel) {
  const compact = value => String(value || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return [compact(channel.name), compact(channel.tvgId)]
    .some(value => /digisport[123](?![0-9])/.test(value));
}

function safeText(value, max = 120) {
  return String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function safeHttpsUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}
function safeStreamUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}
function secureEqual(a,b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x,y);
}
export function playlistData(env = process.env) {
  let raw = DEMO_CHANNELS;
  if (env.IPTV_CHANNELS_JSON) {
    try { raw = JSON.parse(env.IPTV_CHANNELS_JSON); }
    catch { throw new Error('IPTV_CHANNELS_JSON nu este JSON valid'); }
  }
  if (!Array.isArray(raw) || raw.length > 200) throw new Error('IPTV_CHANNELS_JSON trebuie sa fie o lista de maxim 200 canale');
  return raw.map((item,i) => {
    if (!item || typeof item !== 'object') throw new Error('Canalul ' + (i+1) + ' nu este un obiect');
    const name = safeText(item.name), url = safeStreamUrl(item.url);
    if (!name || !url) throw new Error('Canalul ' + (i+1) + ' are nume sau URL HTTP(S) invalid');
    return {
      name, url, group: safeText(item.group || 'Altele',100),
      tvgId: safeText(item.tvgId,100), logo: safeHttpsUrl(item.logo)
    };
  });
}
function attr(s) {
  return String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
}
export function makeM3u(channels) {
  return '#EXTM3U\n' + channels.map(c => '#EXTINF:-1 tvg-id="' + attr(c.tvgId) +
    '" tvg-logo="' + attr(c.logo) + '" group-title="' + attr(c.group) + '",' +
    c.name + '\n' + c.url + '\n').join('');
}
// SmartOne displays the playlist in order. Pin one best-quality entry for each
// requested channel, leaving every other stream and alternate in its old order.
export function pinFavoriteChannels(channels) {
  const patterns = [
    /^pro\s*tv(?:\s+(?:hd|fhd|uhd|4k))?$/,
    /^antena\s*1(?:\s+(?:hd|fhd|uhd|4k))?$/,
    /^antena\s*3(?:\s+cnn)?(?:\s+(?:hd|fhd|uhd|4k))?$/,
    /^kanal\s*d(?:\s+(?:hd|fhd|uhd|4k))?$/,
    /^national\s*tv(?:\s+(?:hd|fhd|uhd|4k))?$/,
    /^prima\s*tv(?:\s+(?:hd|fhd|uhd|4k))?$/,
    /^romania\s*tv(?:\s+(?:hd|fhd|uhd|4k))?$/
  ];
  const rest = [...channels];
  const pinned = [];
  for (const pattern of patterns) {
    let best = -1, bestQuality = -1;
    for (let i = 0; i < rest.length; i++) {
      const name = String(rest[i].name || '').normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').replace(/\s*\([^)]*\)/g, '')
        .toLowerCase().replace(/\s+/g, ' ').trim();
      if (!pattern.test(name)) continue;
      const quality = /(?:4k|uhd)(?:\b|$)/.test(name) ? 4
        : /\b(?:fhd|full hd)\b|\(1080p\)|\(1440p\)/i.test(rest[i].name) ? 3
        : /\bhd\b|\(1080i\)|\(720p\)/i.test(rest[i].name) ? 2
        : 1;
      if (quality > bestQuality) { best = i; bestQuality = quality; }
    }
    if (best !== -1) pinned.push(rest.splice(best, 1)[0]);
  }
  return pinned.concat(rest);
}

// Prefer higher resolution alternatives from the same TV channel ID in the public
// source. Never delete lower-quality variants: they remain as playback fallbacks.
// Do not reorder user-supplied/manual entries, which may require specific access.
export function preferHigherQualityVariants(channels) {
  const positionsById = new Map();
  channels.forEach((channel, i) => {
    const id = String(channel.tvgId || '').trim().toLowerCase().split('@')[0];
    if (!id) return;
    if (!positionsById.has(id)) positionsById.set(id, []);
    positionsById.get(id).push(i);
  });
  const result = [...channels];
  const score = (channel) => {
    const matched = String(channel.name || '').match(/\((\d{3,4})([pi])\)/i);
    if (!matched) return 0; // Ignore unproven 4K/FHD marketing labels.
    return Number(matched[1]) * 2 + (matched[2].toLowerCase() === 'p' ? 1 : 0);
  };
  for (const positions of positionsById.values()) {
    if (positions.length < 2) continue;
    const sorted = positions.map(i => channels[i]).sort((a,b) => score(b) - score(a));
    positions.forEach((position, j) => { result[position] = sorted[j]; });
  }
  return result;
}

function privateHeaders(res) {
  res.set('Cache-Control','private, no-store, max-age=0');
  res.set('Referrer-Policy','no-referrer');
  res.set('X-Content-Type-Options','nosniff');
}

export function registerIptv(app, env = process.env) {
  const adminPassword = env.IPTV_ADMIN_PASSWORD || '';
  const playlistToken = env.IPTV_PLAYLIST_TOKEN || '';
  const configured = adminPassword.length >= 16 && playlistToken.length >= 24;
  // Stateless 100-user account credentials; no extra database or server.
  const accountsVersion = String(env.IPTV_ACCOUNTS_VERSION || '1').slice(0,64);
  const disabledAccounts = new Set(String(env.IPTV_DISABLED_USERS || '')
    .split(',').map(x=>Number(x.trim())).filter(n=>Number.isInteger(n)&&n>=1&&n<=100));
  function getAccount(number) {
    const slot = Number(number);
    if(!Number.isInteger(slot) || slot < 1 || slot > 100) return null;
    const username = 'narcis' + String(slot).padStart(3,'0');
    const password = crypto.createHmac('sha256',adminPassword)
      .update('narcis-iptv-account-v1:' + accountsVersion + ':' + playlistToken + ':' + username)
      .digest('base64url').slice(0,24);
    return {slot,username,password,enabled:!disabledAccounts.has(slot)};
  }
  function authorizedXtream(username,password) {
    if(!configured || typeof username!=='string' || typeof password!=='string') return false;
    if(username==='narcis') return secureEqual(password,playlistToken); // Original TV login
    const found = /^narcis(\d{3})$/.exec(username);
    if(!found) return false;
    const account = getAccount(Number(found[1]));
    return Boolean(account && account.enabled && secureEqual(password,account.password));
  }
  const importEnabled = env.IPTV_IMPORT_RO_PUBLIC === 'true';
  const healthMonitor = createHealthMonitor();
  if (importEnabled) getRomanianChannels(true).then(r =>
    console.log('IPTV Romania import:', r.channels.length, 'entries, source:', r.source || 'unavailable', r.lastError || '')
  ).catch(e => console.error('IPTV Romania import error:', e.message));

  // PRO TV: use the alternative public CDN endpoint only after a successful
  // metadata-only probe. No credentials, proxy, or access-control bypass.
  const proTvAlternate = 'https://cmero-ott-live.ssl.cdn.cra.cz/channels/cme-ro-protv/playlist/rum/live_fullhd.m3u8';
  let proTvProbe = null;
  let proTvProbeUntil = 0;
  let proTvProbePending = null;
  async function checkedProTvAlternative(channels) {
    const matches = channels.filter(c => /^protv\.ro(?:@.*)?$/i.test(c.tvgId || '') ||
      /^pro\s*tv(?:\s+(?:hd|fhd))?(?:\s*\(\d{3,4}[pi]\))?$/i.test(c.name || ''));
    // Add the public alternative even when the imported/base playlist has no PRO TV row.
    // It is included only after a metadata-only check confirms the HLS manifest is reachable.
    if (Date.now() >= proTvProbeUntil) {
      if (!proTvProbePending) proTvProbePending = probeStream(proTvAlternate)
        .catch(() => ({state:'unknown'}))
        .then(result => {
          proTvProbe = result;
          proTvProbeUntil = Date.now() + 30 * 60 * 1000;
        }).finally(() => { proTvProbePending = null; });
      await proTvProbePending;
    }
    if (proTvProbe?.state !== 'live') return [];
    const base = matches[0] || {
      tvgId: 'ProTV.ro',
      group: '▪●★ Generale ★●▪',
      logo: ''
    };
    return [{ ...base, name:'PRO TV HD (1080p)', url:proTvAlternate }];
  }

  async function combinedChannels() {
    const manual = playlistData(env).filter(c => !isDigiSport123(c));
    // Preserve the saved configurations but hide Digi Sport 1-3 in admin and players.
    const added = (env.IPTV_EXTRA_CHANNELS_JSON
      ? playlistData({ IPTV_CHANNELS_JSON: env.IPTV_EXTRA_CHANNELS_JSON })
      : []).filter(c => !isDigiSport123(c));
    const extraRadio = (env.IPTV_CARLO_CHANNELS_JSON
      ? playlistData({ IPTV_CHANNELS_JSON: env.IPTV_CARLO_CHANNELS_JSON })
      : []).filter(c => !isDigiSport123(c));
    const digiSportTest = (env.IPTV_DIGISPORT_TEST_JSON
      ? playlistData({ IPTV_CHANNELS_JSON: env.IPTV_DIGISPORT_TEST_JSON })
      : []).filter(c => !isDigiSport123(c));
    const imported = await getRomanianChannels(importEnabled);
    const seen = new Set();
    const distinct = (items) => items.filter(c => {
      const key = c.tvgId
        ? 'id:' + c.tvgId.toLowerCase() + ':' + c.url
        : 'name:' + c.name.toLowerCase() + ':' + c.url;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const custom = distinct(manual.concat(added, extraRadio, digiSportTest));
    const importedDistinct = distinct(imported.channels.filter(c => !isDigiSport123(c)));
    const extra = env.IPTV_PREFER_HIGHEST_RESOLUTION === 'true'
      ? preferHigherQualityVariants(importedDistinct)
      : importedDistinct;
    const proTv = await checkedProTvAlternative(custom.concat(extra));
    return { manual, added:added.concat(extraRadio,digiSportTest), imported, extra:deduplicateChannels(proTv.concat(extra)), all: pinFavoriteChannels(deduplicateChannels(proTv.concat(custom,extra))) };
  }

  function adminOnly(req,res,next) {
    privateHeaders(res);
    if (!configured) return res.status(503).send('IPTV neconfigurat: seteaza IPTV_ADMIN_PASSWORD (minim 16 caractere) si IPTV_PLAYLIST_TOKEN (minim 24 caractere) in Render Environment.');
    let supplied = '';
    try {
      const authorization = req.headers.authorization || '';
      if (authorization.startsWith('Basic ')) {
        const decoded = Buffer.from(authorization.slice(6),'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx >= 0 && decoded.slice(0,idx) === 'narcis') supplied = decoded.slice(idx+1);
      }
    } catch {}
    if (!secureEqual(supplied,adminPassword)) {
      res.set('WWW-Authenticate','Basic realm="Narcis IPTV", charset="UTF-8"');
      return res.status(401).send('Autentificare necesara');
    }
    next();
  }

  app.get('/iptv',adminOnly,(_req,res) => res.sendFile(path.resolve('iptv/dashboard.html')));
  app.get('/iptv/api/config',adminOnly,async (req,res) => {
    try {
      const { manual, added, imported, extra, all } = await combinedChannels();
      const base = safeHttpsUrl(env.PUBLIC_BASE_URL || '') || ('https://' + req.get('host') + '/');
      const url = new URL('/iptv/playlist.m3u',base);
      url.searchParams.set('token',playlistToken);
      // SET IPTV validates the classic Xtream-style get.php URL even for M3U links.
      // Reuse our existing private playlist token; no new credentials or service needed.
      const ssIptvUrl = new URL('/ssiptv.m3u',base);
      ssIptvUrl.searchParams.set('token',playlistToken);
      const setIptvUrl = new URL('/get.php',base);
      setIptvUrl.searchParams.set('username','narcis');
      setIptvUrl.searchParams.set('password',playlistToken);
      setIptvUrl.searchParams.set('type','m3u_plus');
      setIptvUrl.searchParams.set('output','ts');
      res.json({ channels:manual, addedChannels:added, importedChannels:extra, totalChannels:all.length,
        importedSource:imported.source || ROMANIAN_PLAYLIST_URL,
        importError:imported.lastError, importedUpdatedAt:imported.refreshedAt,
        playlistUrl:url.href, ssIptvUrl:ssIptvUrl.href, setIptvUrl:setIptvUrl.href,
        xtreamInfo: { serverUrl:base.replace(/\/$/,''),username:'narcis',password:playlistToken } });
    } catch(e) {res.status(422).json({error:e.message});}
  });
  // Credentials appear only in responses requiring the admin password.
  app.get('/iptv/api/account',adminOnly,(req,res) => {
    if(!configured) return res.status(503).json({error:'IPTV neconfigurat'});
    const slot = String(req.query.slot || '');
    if(!/^(?:[1-9]|[1-9]\d|100)$/.test(slot))
      return res.status(400).json({error:'Alege un număr între 1 și 100'});
    const account = getAccount(Number(slot));
    const base = safeHttpsUrl(env.PUBLIC_BASE_URL || '') || ('https://' + req.get('host') + '/');
    return res.json({...account,serverUrl:base.replace(/\/$/,'')});
  });
  app.get('/iptv/api/health',adminOnly,async (req,res) => {
    try {
      const { all } = await combinedChannels();
      const scan = req.query.check === '1' ? healthMonitor.requestScan(all) : null;
      if (!scan) healthMonitor.schedule(all);
      res.json({...healthMonitor.snapshot(all),scan,totalChannels:all.length});
    } catch(e) {res.status(422).json({error:e.message});}
  });
  async function sendPlaylist(res, contentType = 'application/vnd.apple.mpegurl; charset=utf-8') {
    try {
      res.set('Content-Type',contentType);
      const { all } = await combinedChannels();
      res.send(makeM3u(all));
    } catch(e) {res.status(422).send(e.message);}
  }
  // SS IPTV accepts a standard M3U URL; keep the same authorized channel set,
  // but serve the MIME type commonly used by SS IPTV external playlists.
  app.get('/ssiptv.m3u',async (req,res) => {
    privateHeaders(res);
    if (!configured) return res.status(503).send('IPTV neconfigurat');
    if (typeof req.query.token !== 'string' || !secureEqual(req.query.token,playlistToken)) {
      return res.status(403).send('Token incorect');
    }
    await sendPlaylist(res, 'audio/x-mpegurl; charset=utf-8');
  });
  app.get('/iptv/playlist.m3u',async (req,res) => {
    privateHeaders(res);
    if (!configured) return res.status(503).send('IPTV neconfigurat');
    if (typeof req.query.token !== 'string' || !secureEqual(req.query.token,playlistToken)) {
      return res.status(403).send('Token incorect');
    }
    await sendPlaylist(res);
  });
  // SET IPTV expects /get.php?username=...&password=..., not a token-only M3U URL.
  // This is a playlist-format adapter, NOT a full Xtream Codes API.
  app.get('/get.php',async (req,res) => {
    privateHeaders(res);
    if (!configured) return res.status(503).send('IPTV neconfigurat');
    if (!authorizedXtream(req.query.username,req.query.password)) {
      return res.status(403).send('Acces refuzat');
    }
    await sendPlaylist(res);
  });
  // Minimal Xtream Codes player API compatibility for SET IPTV (live TV only).
  // The service does not relay media bytes; live links redirect to the original source.
  app.get('/player_api.php',async (req,res) => {
    privateHeaders(res);
    if(!authorizedXtream(req.query.username,req.query.password))
      return res.status(401).json({user_info:{auth:0,status:'Disabled'}});
    try{
      const {all}=await combinedChannels();
      const groups=[...new Set(all.map(c=>c.group||'Altele'))];
      const categoryId=(c)=>String(groups.indexOf(c.group||'Altele')+1);
      const action=String(req.query.action||'');
      if(action==='get_live_categories')
        return res.json(groups.map((name,i)=>({category_id:String(i+1),category_name:name,parent_id:0})));
      if(action==='get_live_streams'){
        const selected=all.map((c,i)=>({c,id:i+1})).filter(o=>
          !req.query.category_id || categoryId(o.c)===String(req.query.category_id));
        return res.json(selected.map(({c,id},i)=>({
          num:id,name:c.name,stream_type:'live',stream_id:id,
          stream_icon:c.logo||'',epg_channel_id:c.tvgId||'',
          added:'',category_id:categoryId(c),custom_sid:'',
          tv_archive:0,direct_source:c.url,tv_archive_duration:0
        })));
      }
      if(action==='get_short_epg')return res.json({epg_listings:[]});
      if(action==='get_simple_data_table')return res.json({epg_listings:[]});
      if(['get_vod_categories','get_vod_streams','get_series_categories','get_series'].includes(action))
        return res.json([]);
      if(action)return res.status(400).json({error:'Unsupported Xtream API action'});
      const now=new Date();
      const base=safeHttpsUrl(env.PUBLIC_BASE_URL||'')||('https://'+req.get('host')+'/');
      const publicUrl=new URL(base);
      return res.json({
        user_info:{username:req.query.username,password:req.query.password,auth:1,status:'Active',
          exp_date:null,is_trial:'0',active_cons:'0',created_at:'0',
          // This service does not limit direct upstream playback connections.
          max_connections:'0',allowed_output_formats:['m3u8','ts']},
        server_info:{url:publicUrl.hostname,port:'443',https_port:'443',
          server_protocol:'https',rtmp_port:'0',timezone:'Europe/Copenhagen',
          timestamp_now:Math.floor(now.getTime()/1000),time_now:now.toISOString().slice(0,19).replace('T',' ')}
      });
    }catch(e){return res.status(422).json({error:e.message});}
  });
  // Supply a redirect so the TV streams directly from the channel provider.
  // Do not proxy or transcode content on the translator server.
  app.get(/^\/live\/([^/]+)\/([^/]+)\/(\d+)\.(?:ts|m3u8)$/,async(req,res)=>{
    privateHeaders(res);
    const username=req.params[0], password=req.params[1], rawId=req.params[2];
    if(!authorizedXtream(username,password))
      return res.status(403).send('Acces refuzat');
    const id=Number(rawId);
    if(!Number.isSafeInteger(id)||id<1)return res.status(404).end();
    try{
      const {all}=await combinedChannels();
      const channel=all[id-1];
      if(!channel)return res.status(404).end();
      const url=safeStreamUrl(channel.url);
      if(!url)return res.status(404).end();
      res.redirect(302,url);
    }catch(e){res.status(422).send(e.message);}
  });
  // Reuse the existing translator web-service process: one tiny probe every 90 seconds.
  // The timer is unref'd so it will not keep tests or shutdowns running.
  if (configured && env.IPTV_HEALTH_CHECKS !== 'false')
    healthMonitor.start(async () => (await combinedChannels()).all);
}