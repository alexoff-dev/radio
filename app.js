'use strict';

/* ---------- Config & state ---------- */
const SERVERS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://nl1.api.radio-browser.info',
  'https://at1.api.radio-browser.info',
  'https://all.api.radio-browser.info',
];
const PAGE = 60;
const HLS_JS = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.13/hls.min.js';

const store = {
  get(k, d) { try { const v = localStorage.getItem('radio.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('radio.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const state = {
  server: store.get('server', SERVERS[0]),
  httpsOnly: store.get('httpsOnly', true),
  home: store.get('home', 'BG'),
  favorites: store.get('favorites', []),
  recent: store.get('recent', []),
  current: null,
  queue: [],
  sleepAt: 0,
};

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const audio = $('#audio');
const regionNames = (() => { try { return new Intl.DisplayNames(['en'], { type: 'region' }); } catch { return null; } })();
const countryName = (cc, fallback) => {
  if (!cc) return fallback || '';
  try { return (regionNames && regionNames.of(cc.toUpperCase())) || fallback || cc; } catch { return fallback || cc; }
};
const flag = cc => (cc && /^[a-z]{2}$/i.test(cc))
  ? String.fromCodePoint(...[...cc.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65)) : '🌐';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cap = s => s.replace(/\b\w/g, c => c.toUpperCase());
const fmtCount = n => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);

/* ---------- API ---------- */
async function api(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const order = [state.server, ...SERVERS.filter(s => s !== state.server)];
  let lastErr;
  for (const base of order) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 9000);
    try {
      const r = await fetch(`${base}/json/${path}${qs ? '?' + qs : ''}`, { signal: ctrl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      if (base !== state.server) { state.server = base; store.set('server', base); }
      return data;
    } catch (e) { lastErr = e; } finally { clearTimeout(t); }
  }
  throw lastErr || new Error('No server reachable');
}

function isHttps(st) { return /^https:/i.test(st.url_resolved || st.url || ''); }

function slim(st) {
  return {
    stationuuid: st.stationuuid, name: (st.name || '').trim(), url: st.url, url_resolved: st.url_resolved,
    favicon: st.favicon, tags: st.tags, country: st.country, countrycode: st.countrycode,
    codec: st.codec, bitrate: st.bitrate, hls: st.hls, homepage: st.homepage,
  };
}

function dedupe(list, seen = new Set()) {
  const out = [];
  for (const st of list) {
    const key = (st.name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!key || seen.has(key) || seen.has(st.stationuuid)) continue;
    seen.add(key); seen.add(st.stationuuid);
    out.push(slim(st));
  }
  return out;
}

// Stations the directory lists only with an http stream, though the broadcaster also offers https.
const URL_FIXES = [
  [/^http:\/\/stream-bg-01\.radiotangra\.com(:8000)?\/Tangra-high(\.aac)?$/i, 'https://restreamer.radiotangra.com/Tangra-high'],
];
const EXTRA_STATIONS = [{
  stationuuid: '9618ac6b-0601-11e8-ae97-52543be04c81', name: 'Tangra Mega Rock',
  url: 'https://restreamer.radiotangra.com/Tangra-high', url_resolved: 'https://restreamer.radiotangra.com/Tangra-high',
  favicon: 'https://radiotangra.com/wp-content/uploads/2023/02/Vector-Smart-Object.svg', homepage: 'https://radiotangra.com/',
  tags: 'rock,hard rock,heavy metal,metal', country: 'Bulgaria', countrycode: 'BG', codec: 'MP3', bitrate: 192, hls: 0,
}];
function fixUrls(st) {
  for (const [re, to] of URL_FIXES) {
    if (re.test(st.url_resolved || '')) st.url_resolved = to;
    if (re.test(st.url || '')) st.url = to;
  }
  return st;
}
function extrasFor(params) {
  const tag = (params.tag || '').toLowerCase(), name = (params.name || '').toLowerCase();
  if (!params.countrycode && !name) return [];
  return EXTRA_STATIONS.filter(st =>
    (!params.countrycode || params.countrycode === st.countrycode) &&
    (!tag || st.tags.split(',').some(t => params.tagExact ? t === tag : t.includes(tag))) &&
    (!name || st.name.toLowerCase().includes(name)));
}

async function searchStations(params, offset = 0, limit = PAGE) {
  const p = { hidebroken: 'true', order: 'votes', reverse: 'true', limit, offset, ...params };
  if (state.httpsOnly) p.is_https = 'true';
  let list = (await api('stations/search', p)).map(fixUrls);
  const raw = list.length;
  if (offset === 0) list = [...extrasFor(params), ...list];
  if (state.httpsOnly) list = list.filter(isHttps);
  return { list, raw };
}

const cache = new Map();
async function cached(key, fn, ttl = 6 * 3600e3) {
  const hit = cache.get(key) || store.get('c.' + key, null);
  if (hit && Date.now() - hit.t < ttl) { cache.set(key, hit); return hit.v; }
  try {
    const v = await fn();
    const rec = { t: Date.now(), v };
    cache.set(key, rec); store.set('c.' + key, rec);
    return v;
  } catch (e) { if (hit) return hit.v; throw e; }
}

const getCountries = () => cached('countries', async () => {
  const list = await api('countries');
  const map = new Map();
  for (const c of list) {
    const code = (c.iso_3166_1 || '').toUpperCase();
    if (!/^[A-Z]{2}$/.test(code) || !c.stationcount) continue;
    const prev = map.get(code);
    if (prev) prev.count += c.stationcount; else map.set(code, { code, name: countryName(code, c.name), count: c.stationcount });
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
});

// Curated music styles (the raw tag list is full of noise like place names).
const GENRES = ['pop', 'rock', 'dance', 'electronic', 'house', 'deep house', 'techno', 'trance', 'drum and bass', 'chillout',
  'lounge', 'ambient', 'jazz', 'smooth jazz', 'blues', 'soul', 'funk', 'r&b', 'hip hop', 'rap', 'classical', 'instrumental',
  'oldies', '60s', '70s', '80s', '90s', '00s', 'retro', 'disco', 'hits', 'top 40', 'classic rock', 'hard rock', 'metal',
  'alternative', 'indie', 'punk', 'country', 'folk', 'folklore', 'chalga', 'balkan', 'latin', 'reggae', 'world music',
  'schlager', 'christmas', 'kids', 'christian', 'news', 'talk', 'sports'];
const getTags = () => cached('tags2', async () => {
  const list = await api('tags', { order: 'stationcount', reverse: 'true', limit: 2000, hidebroken: 'true' });
  const counts = new Map(list.map(t => [t.name.toLowerCase(), t.stationcount]));
  return GENRES.map(name => ({ name, count: counts.get(name) || 0 })).filter(g => g.count >= 5);
}, 7 * 24 * 3600e3);

function topTags(stations, n = 14) {
  const counts = new Map();
  const skip = /^(radio|music|fm|online|bulgaria|bulgarian|internet|stereo|web)$/i;
  for (const st of stations) {
    for (let t of (st.tags || '').split(',')) {
      t = t.trim().toLowerCase();
      if (t.length < 3 || t.length > 20 || skip.test(t)) continue;
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  return [...counts.entries()].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]).slice(0, n).map(([t]) => t);
}

/* ---------- Rendering helpers ---------- */
function initials(name) {
  const w = (name || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/);
  return ((w[0] || '?')[0] + (w[1] ? w[1][0] : '')).toUpperCase();
}
function logoHTML(st, cls = 'logo') {
  const fav = st.favicon && /^https:/i.test(st.favicon) ? st.favicon : '';
  const ini = esc(initials(st.name));
  return fav
    ? `<img class="${cls}" src="${esc(fav)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-ini="${ini}">`
    : `<div class="${cls}">${ini}</div>`;
}
document.addEventListener('error', e => {
  const img = e.target;
  if (img.tagName === 'IMG' && img.classList.contains('logo')) {
    const d = document.createElement('div'); d.className = 'logo'; d.textContent = img.dataset.ini || '?';
    img.replaceWith(d);
  } else if (img.id === 'pArt' && !img.src.endsWith('icons/icon-192.png')) { img.src = 'icons/icon-192.png'; }
}, true);

const isFav = id => state.favorites.some(f => f.stationuuid === id);
const HEART = '<svg viewBox="0 0 24 24"><path d="M12 21s-7.5-4.6-9.5-9.2C1.2 8.6 3.3 5 6.8 5c2 0 3.5 1.1 5.2 3 1.7-1.9 3.2-3 5.2-3 3.5 0 5.6 3.6 4.3 6.8C19.5 16.4 12 21 12 21z"/></svg>';

function stationMeta(st, showCountry) {
  const parts = [];
  if (showCountry && st.countrycode) parts.push(flag(st.countrycode) + ' ' + countryName(st.countrycode, st.country));
  const tags = (st.tags || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 3).join(', ');
  if (tags) parts.push(tags);
  if (st.bitrate) parts.push(st.bitrate + ' kbps');
  let html = esc(parts.join(' · ') || st.codec || '');
  if (!isHttps(st)) html = '<span class="warn">http</span> · ' + html;
  return html;
}

function stationLI(st, showCountry) {
  const cur = state.current && state.current.stationuuid === st.stationuuid;
  const playing = cur && !audio.paused;
  return `<li class="station${cur ? ' current' : ''}${playing ? ' is-playing' : ''}" data-id="${esc(st.stationuuid)}">
    ${logoHTML(st)}
    <div class="sinfo"><div class="sname">${esc(st.name)}</div><div class="smeta">${stationMeta(st, showCountry)}</div></div>
    <span class="eq"><i></i><i></i><i></i><i></i></span>
    <button class="icon-btn fav${isFav(st.stationuuid) ? ' fav-on' : ''}" aria-label="Favorite">${HEART}</button>
  </li>`;
}

function bindList(ul, stations) {
  ul.addEventListener('click', e => {
    const li = e.target.closest('.station'); if (!li || e.target.closest('.grip')) return;
    const st = stations.find(s => s.stationuuid === li.dataset.id); if (!st) return;
    if (e.target.closest('.fav')) { toggleFav(st); return; }
    state.queue = stations;
    if (state.current && state.current.stationuuid === st.stationuuid) togglePlay(); else play(st);
  });
}

function refreshListMarks() {
  document.querySelectorAll('.station').forEach(li => {
    const cur = state.current && li.dataset.id === state.current.stationuuid;
    li.classList.toggle('current', !!cur);
    li.classList.toggle('is-playing', !!cur && !audio.paused);
    li.querySelector('.fav')?.classList.toggle('fav-on', isFav(li.dataset.id));
  });
}

/* A paginated station list, optionally with chips that change the query. */
function stationSection(container, { params, showCountry = false, emptyText = 'No stations found.' }) {
  container.innerHTML = '<div class="loading">Loading stations…</div>';
  let stations = [], offset = 0, seen = new Set(), done = false, token = {};
  const myToken = token;
  const ul = document.createElement('ul'); ul.className = 'list';
  const more = document.createElement('button'); more.className = 'more'; more.textContent = 'Load more';
  bindList(ul, stations);

  async function load() {
    more.disabled = true; more.textContent = 'Loading…';
    try {
      const sets = Array.isArray(params) ? params : [params];
      const parts = await Promise.all(sets.map(p => searchStations(p, offset)));
      const list = parts.flatMap(x => x.list), raw = Math.max(...parts.map(x => x.raw));
      if (myToken !== token) return;
      offset += PAGE;
      const fresh = dedupe(list, seen);
      stations.push(...fresh);
      ul.insertAdjacentHTML('beforeend', fresh.map(s => stationLI(s, showCountry)).join(''));
      done = raw < PAGE;
      if (!stations.length) container.innerHTML = `<div class="empty">${emptyText}${state.httpsOnly ? '<p class="hint">Some stations are hidden because they don\'t work on iPhone. You can show them in Settings.</p>' : ''}</div>`;
      else if (!ul.isConnected) { container.innerHTML = ''; container.append(ul, more); }
      more.hidden = done;
    } catch (e) {
      if (!stations.length) {
        container.innerHTML = `<div class="empty">Couldn't load stations. Check your connection.<br><button class="more" id="retry">Try again</button></div>`;
        $('#retry', container).addEventListener('click', () => stationSection(container, { params, showCountry, emptyText }));
      } else toast('Couldn\'t load more stations');
    } finally { more.disabled = false; more.textContent = 'Load more'; }
  }
  more.addEventListener('click', load);
  load();
  return { stations, cancel() { token = null; } };
}

/* ---------- Views ---------- */
function setTitle(t, back) {
  $('#title').textContent = t;
  $('#backBtn').hidden = !back;
  document.title = t === 'Radio' ? 'Radio' : t + ' · Radio';
}
function setTab(tab) {
  document.querySelectorAll('.tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
}

function countryView(cc, isHome) {
  const name = countryName(cc);
  setTitle(isHome ? flag(cc) + ' ' + name : flag(cc) + ' ' + name, !isHome);
  setTab(isHome ? 'home' : 'browse');
  view.innerHTML = `
    ${isHome && state.recent.length ? `<h2 class="section">Recently played</h2><ul class="list" id="recent"></ul>` : ''}
    <h2 class="section">${isHome ? 'Stations' : 'Popular stations'}</h2>
    <div class="chips" id="chips"><button class="chip on" data-tag="">All</button></div>
    <div id="stations" style="margin-top:8px"></div>`;
  if (isHome && state.recent.length) {
    const rec = state.recent.slice(0, 4);
    const ul = $('#recent'); ul.innerHTML = rec.map(s => stationLI(s, true)).join(''); bindList(ul, rec);
  }
  const box = $('#stations');
  let section = stationSection(box, { params: { countrycode: cc } });

  // Genre chips for this country, computed from a broad sample of its stations.
  cached('ctags.' + cc + (state.httpsOnly ? '.s' : ''), async () => topTags((await searchStations({ countrycode: cc }, 0, 300)).list), 24 * 3600e3)
    .then(tags => {
      // Home screen: Jazz pinned up front, Folk left out (Aleksandar's preference).
      if (isHome) tags = ['jazz', ...tags.filter(t => t !== 'jazz' && t !== 'folk')];
      const chips = $('#chips'); if (!chips) return;
      chips.insertAdjacentHTML('beforeend', tags.map(t => `<button class="chip" data-tag="${esc(t)}">${esc(cap(t))}</button>`).join(''));
      chips.addEventListener('click', e => {
        const b = e.target.closest('.chip'); if (!b) return;
        chips.querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === b));
        section.cancel();
        let params = { countrycode: cc }; if (b.dataset.tag) { params.tag = b.dataset.tag; params.tagExact = 'true'; }
        // Jazz: also catch "smooth jazz" etc. and stations with Jazz in the name but no tag.
        if (b.dataset.tag === 'jazz') params = [{ countrycode: cc, tag: 'jazz' }, { countrycode: cc, name: 'jazz' }];
        section = stationSection(box, { params });
      });
    }).catch(() => {});
}

function browseView(mode) {
  setTitle('Browse', false); setTab('browse');
  mode = mode === 'genres' ? 'genres' : 'countries';
  view.innerHTML = `
    <div class="segmented"><a href="#/browse/countries" class="${mode === 'countries' ? 'on' : ''}">Countries</a><a href="#/browse/genres" class="${mode === 'genres' ? 'on' : ''}">Genres</a></div>
    <label class="field"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
      <input id="filter" type="search" placeholder="Filter ${mode}" autocomplete="off" autocorrect="off"></label>
    <div id="gridBox"><div class="loading">Loading…</div></div>`;
  const box = $('#gridBox');
  const loader = mode === 'countries' ? getCountries : getTags;
  loader().then(items => {
    const render = q => {
      q = q.trim().toLowerCase();
      let list = items.filter(i => !q || i.name.toLowerCase().includes(q) || (i.code && i.code.toLowerCase() === q));
      if (mode === 'countries') {
        const home = list.find(i => i.code === state.home);
        if (home) list = [home, ...list.filter(i => i !== home)];
        box.innerHTML = list.length ? `<ul class="grid">${list.map(c => `<li><a class="tile" href="#/country/${c.code}">
          <span class="flag">${flag(c.code)}</span><span><div class="tname">${esc(c.name)}</div><div class="tcount">${fmtCount(c.count)} stations</div></span></a></li>`).join('')}</ul>`
          : '<div class="empty">No matching country.</div>';
      } else {
        box.innerHTML = list.length ? `<ul class="grid">${list.map(t => `<li><a class="tile genre-tile" style="${genreBg(t.name)}" href="#/genre/${encodeURIComponent(t.name)}">
          <span><div class="tname">${esc(t.name)}</div><div class="tcount">${fmtCount(t.count)} stations</div></span></a></li>`).join('')}</ul>`
          : `<div class="empty">No matching genre. <a href="#/genre/${encodeURIComponent(q)}">Search “${esc(q)}” anyway</a></div>`;
      }
    };
    render('');
    $('#filter').addEventListener('input', e => render(e.target.value));
  }).catch(() => { box.innerHTML = '<div class="empty">Couldn\'t load the list. Check your connection.</div>'; });
}

function genreBg(name) {
  let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `background:linear-gradient(135deg,hsl(${h} 62% 46%),hsl(${(h + 40) % 360} 70% 34%))`;
}

function genreView(tag) {
  setTitle(cap(tag), true); setTab('browse');
  const homeName = countryName(state.home);
  view.innerHTML = `
    <div class="chips" id="gchips" style="margin-top:6px">
      <button class="chip on" data-cc="">🌍 All countries</button>
      <button class="chip" data-cc="${state.home}">${flag(state.home)} ${esc(homeName)}</button>
    </div>
    <div id="stations" style="margin-top:10px"></div>`;
  const box = $('#stations');
  let section = stationSection(box, { params: { tag, tagExact: 'true' }, showCountry: true });
  getCountries().then(cs => {
    const chips = $('#gchips'); if (!chips) return;
    chips.insertAdjacentHTML('beforeend', cs.filter(c => c.code !== state.home).slice(0, 20)
      .map(c => `<button class="chip" data-cc="${c.code}">${flag(c.code)} ${esc(c.name)}</button>`).join(''));
  }).catch(() => {});
  $('#gchips').addEventListener('click', e => {
    const b = e.target.closest('.chip'); if (!b) return;
    $('#gchips').querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === b));
    section.cancel();
    const params = { tag, tagExact: 'true' }; if (b.dataset.cc) params.countrycode = b.dataset.cc;
    section = stationSection(box, { params, showCountry: !b.dataset.cc });
  });
}

let lastQuery = store.get('lastQuery', '');
function searchView() {
  setTitle('Search', false); setTab('search');
  view.innerHTML = `
    <label class="field"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
      <input id="q" type="search" placeholder="Station, genre or city" autocomplete="off" autocorrect="off" enterkeyhint="search" value="${esc(lastQuery)}"></label>
    <div class="chips" id="scope">
      <button class="chip on" data-cc="">🌍 Everywhere</button>
      <button class="chip" data-cc="${state.home}">${flag(state.home)} ${esc(countryName(state.home))}</button>
    </div>
    <div id="results" style="margin-top:10px"></div>`;
  const q = $('#q'), box = $('#results');
  let cc = '', timer, section;
  const run = () => {
    const term = q.value.trim(); lastQuery = term; store.set('lastQuery', term);
    section?.cancel();
    if (term.length < 2) { box.innerHTML = '<div class="empty">Type at least two letters to search by station name.</div>'; return; }
    const params = { name: term }; if (cc) params.countrycode = cc;
    section = stationSection(box, { params, showCountry: !cc, emptyText: `No station named “${esc(term)}”. Try Browse › Genres for styles.` });
  };
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 350); });
  q.addEventListener('keydown', e => { if (e.key === 'Enter') { clearTimeout(timer); run(); q.blur(); } });
  $('#scope').addEventListener('click', e => {
    const b = e.target.closest('.chip'); if (!b) return;
    $('#scope').querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === b));
    cc = b.dataset.cc; run();
  });
  run();
  if (!lastQuery) setTimeout(() => q.focus(), 50);
}

function favoritesView() {
  setTitle('Favorites', false); setTab('favorites');
  if (!state.favorites.length) {
    view.innerHTML = `<div class="empty">No favorites yet.<p class="hint">Tap the heart next to a station to keep it here.</p></div>`;
    return;
  }
  view.innerHTML = `<ul class="list" id="favs" style="margin-top:6px"></ul><p class="hint">Drag ☰ to change the order. Favorites are saved on this device.</p>`;
  const ul = $('#favs'); const list = [...state.favorites];
  ul.innerHTML = list.map(s => stationLI(s, true).replace('<li class="station', '<li class="station sortable').replace(/(<div class="(?:logo)"|<img class="logo")/, `<span class="grip" aria-label="Drag to reorder">${GRIP}</span>$1`)).join('');
  bindList(ul, list);
  makeSortable(ul, ids => {
    const byId = new Map(state.favorites.map(f => [f.stationuuid, f]));
    state.favorites = ids.map(id => byId.get(id)).filter(Boolean);
    list.splice(0, list.length, ...state.favorites);
    store.set('favorites', state.favorites);
  });
}

const GRIP = '<svg viewBox="0 0 24 24"><path d="M5 8h14M5 12h14M5 16h14"/></svg>';

/* Touch-friendly drag to reorder, driven by the grip handle (works with iPhone touch and a mouse). */
function makeSortable(ul, onDone) {
  let drag = null;
  ul.addEventListener('pointerdown', e => {
    const grip = e.target.closest('.grip'); if (!grip) return;
    const li = grip.closest('li'); e.preventDefault();
    const rect = li.getBoundingClientRect();
    drag = { li, pid: e.pointerId, startY: e.clientY, offset: 0, h: rect.height };
    grip.setPointerCapture(e.pointerId);
    li.classList.add('dragging');
    if (navigator.vibrate) navigator.vibrate(10);
  });
  ul.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.pid) return;
    e.preventDefault();
    let dy = e.clientY - drag.startY;
    // Swap with neighbours once the row passes half of their height.
    const prev = drag.li.previousElementSibling, next = drag.li.nextElementSibling;
    if (next && dy > drag.h / 2) { next.after(drag.li); drag.startY += next.offsetHeight; dy = e.clientY - drag.startY; }
    else if (prev && dy < -drag.h / 2) { prev.before(drag.li); drag.startY -= prev.offsetHeight; dy = e.clientY - drag.startY; }
    drag.li.style.transform = `translateY(${dy}px)`;
    // Auto-scroll near the screen edges.
    const edge = 70;
    if (e.clientY < edge) window.scrollBy(0, -8); else if (e.clientY > innerHeight - edge - 120) window.scrollBy(0, 8);
  });
  const end = e => {
    if (!drag || e.pointerId !== drag.pid) return;
    drag.li.classList.remove('dragging'); drag.li.style.transform = '';
    drag = null;
    onDone([...ul.querySelectorAll('li')].map(li => li.dataset.id));
  };
  ul.addEventListener('pointerup', end);
  ul.addEventListener('pointercancel', end);
}

/* ---------- Router ---------- */
function route() {
  const h = location.hash.replace(/^#\/?/, '');
  const [a, b] = h.split('/');
  window.scrollTo(0, 0);
  if (a === 'browse') browseView(b);
  else if (a === 'country' && b) countryView(b.toUpperCase(), b.toUpperCase() === state.home);
  else if (a === 'genre' && b) genreView(decodeURIComponent(b));
  else if (a === 'search') searchView();
  else if (a === 'favorites') favoritesView();
  else countryView(state.home, true);
}
window.addEventListener('hashchange', route);
let navDepth = 0;
window.addEventListener('hashchange', () => navDepth++);
$('#backBtn').addEventListener('click', () => {
  if (navDepth > 0) { navDepth -= 2; history.back(); } else location.hash = '#/browse';
});

/* ---------- Favorites & recent ---------- */
function toggleFav(st) {
  if (isFav(st.stationuuid)) {
    state.favorites = state.favorites.filter(f => f.stationuuid !== st.stationuuid);
    toast('Removed from favorites');
  } else {
    state.favorites.unshift(slim(st));
    toast('Added to favorites');
  }
  store.set('favorites', state.favorites);
  refreshListMarks(); updatePlayerUI();
}
function addRecent(st) {
  state.recent = [slim(st), ...state.recent.filter(r => r.stationuuid !== st.stationuuid)].slice(0, 12);
  store.set('recent', state.recent);
}

/* ---------- Player ---------- */
const player = $('#player');
let hls = null, wantPlaying = false, retried = false;

function loadHlsJs() {
  if (window.Hls) return Promise.resolve();
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = HLS_JS; s.onload = res; s.onerror = rej; document.head.append(s); });
}

async function attachSource(st) {
  if (hls) { hls.destroy(); hls = null; }
  const url = st.url_resolved || st.url;
  const isM3u8 = st.hls == 1 || /\.m3u8(\?|$)/i.test(url);
  if (isM3u8 && !audio.canPlayType('application/vnd.apple.mpegurl')) {
    await loadHlsJs();
    if (window.Hls && Hls.isSupported()) { hls = new Hls(); hls.loadSource(url); hls.attachMedia(audio); return; }
  }
  audio.src = url;
}

async function play(st) {
  fixUrls(st);
  state.current = st; wantPlaying = true; retried = false;
  addRecent(st);
  setStatus('Connecting…'); setPState('loading');
  player.hidden = false; document.body.classList.add('playing');
  updatePlayerUI(); setMediaSession(st);
  try {
    await attachSource(st);
    await audio.play();
  } catch (e) {
    if (e && e.name === 'NotAllowedError') { setPState('paused'); setStatus('Tap play to start'); }
    else if (e && e.name !== 'AbortError') onPlayError();
  }
  refreshListMarks();
  api('url/' + st.stationuuid).catch(() => {}); // counts a click for the directory
}

function togglePlay() {
  if (!state.current) return;
  if (audio.paused || player.classList.contains('state-loading') && !wantPlaying) resume(); else pause();
}
function pause() {
  wantPlaying = false;
  audio.pause();
  setPState('paused'); setStatus('Paused');
  refreshListMarks();
}
async function resume() {
  // Reload so a live stream resumes at "now" instead of replaying stale buffer.
  wantPlaying = true; setPState('loading'); setStatus('Connecting…');
  try { await attachSource(state.current); await audio.play(); }
  catch (e) { if (e && e.name !== 'AbortError') onPlayError(); }
}
function onPlayError() {
  if (!wantPlaying) return;
  const st = state.current;
  if (!retried && st && st.url && st.url !== st.url_resolved) { // try the original URL once
    retried = true; audio.src = st.url; audio.play().catch(() => onPlayError()); return;
  }
  wantPlaying = false; setPState('paused');
  setStatus(st && !isHttps(st) ? 'Blocked: this station uses http' : 'Station is offline or not supported', true);
}

audio.addEventListener('playing', () => { setPState('playing'); setStatus(statusLine(state.current)); refreshListMarks(); });
audio.addEventListener('waiting', () => { if (wantPlaying) { setPState('loading'); setStatus('Buffering…'); } });
audio.addEventListener('pause', () => { if (wantPlaying && !audio.ended) { wantPlaying = false; setPState('paused'); setStatus('Paused'); refreshListMarks(); } });
audio.addEventListener('error', () => { if (audio.getAttribute('src') || hls) onPlayError(); });
audio.addEventListener('stalled', () => { if (wantPlaying && audio.paused) setStatus('Buffering…'); });

function statusLine(st) {
  if (!st) return '';
  const tags = (st.tags || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 2).join(', ');
  return [flag(st.countrycode) + ' ' + (tags || countryName(st.countrycode, st.country)), st.bitrate ? st.bitrate + ' kbps' : ''].filter(Boolean).join(' · ');
}
function setStatus(t, err) {
  const s = $('#pStatus'); s.textContent = t; s.classList.toggle('err', !!err);
  const live = $('#npStatus');
  live.textContent = err ? t : player.classList.contains('state-playing') || /kbps|·/.test(t) ? 'Live' : t;
  live.parentElement.classList.toggle('err', !!err);
}
function setPState(s) {
  player.classList.remove('state-playing', 'state-paused', 'state-loading');
  player.classList.add('state-' + s);
  np.classList.remove('state-playing', 'state-paused', 'state-loading');
  np.classList.add('state-' + s);
  np.classList.toggle('is-playing', s === 'playing');
  $('#npToggle').setAttribute('aria-label', s === 'playing' ? 'Pause' : 'Play');
  $('#pToggle').setAttribute('aria-label', s === 'playing' ? 'Pause' : 'Play');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = s === 'paused' ? 'paused' : 'playing';
}
function updatePlayerUI() {
  const st = state.current; if (!st) return;
  $('#pName').textContent = st.name;
  const art = $('#pArt');
  art.src = st.favicon && /^https:/i.test(st.favicon) ? st.favicon : 'icons/icon-192.png';
  $('#pFav').classList.toggle('fav-on', isFav(st.stationuuid));
  renderNP();
}
$('#pToggle').addEventListener('click', togglePlay);
$('#pFav').addEventListener('click', () => state.current && toggleFav(state.current));

function step(dir) {
  const q = state.queue.length ? state.queue : state.favorites;
  if (!q.length) return;
  const i = q.findIndex(s => s.stationuuid === state.current?.stationuuid);
  play(q[(i + dir + q.length) % q.length]);
}

function setMediaSession(st) {
  if (!('mediaSession' in navigator)) return;
  const artwork = st.favicon && /^https:/i.test(st.favicon)
    ? [{ src: st.favicon, sizes: '512x512' }]
    : [{ src: new URL('icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: st.name, artist: countryName(st.countrycode, st.country), album: (st.tags || '').split(',').slice(0, 2).join(', '), artwork,
  });
  const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch { /* unsupported */ } };
  set('play', resume); set('pause', pause); set('stop', pause);
  set('nexttrack', () => step(1)); set('previoustrack', () => step(-1));
  set('seekbackward', null); set('seekforward', null);
}

/* Sleep timer */
const SLEEP_STEPS = [0, 15, 30, 60, 90];
let sleepTimer = null, sleepTick = null, sleepIdx = 0, sleepEnd = 0;
function renderSleep() {
  const btn = $('#pSleep'), label = $('#pSleepLabel');
  if (!sleepEnd) { btn.classList.remove('on'); label.textContent = 'Sleep timer'; return; }
  btn.classList.add('on');
  label.textContent = Math.max(1, Math.ceil((sleepEnd - Date.now()) / 60e3)) + ' min left';
}
$('#pSleep').addEventListener('click', () => {
  sleepIdx = (sleepIdx + 1) % SLEEP_STEPS.length;
  const m = SLEEP_STEPS[sleepIdx];
  clearTimeout(sleepTimer); clearInterval(sleepTick); sleepEnd = 0;
  if (m) {
    sleepEnd = Date.now() + m * 60e3;
    sleepTimer = setTimeout(() => { pause(); sleepIdx = 0; sleepEnd = 0; clearInterval(sleepTick); renderSleep(); toast('Sleep timer: stopped'); }, m * 60e3);
    sleepTick = setInterval(renderSleep, 20e3);
    toast(`Stops playing in ${m} minutes`);
  } else toast('Sleep timer off');
  renderSleep();
});

/* Full-screen now playing */
const np = $('#np');
function openNP() {
  if (!state.current) return;
  np.classList.add('open'); np.setAttribute('aria-hidden', 'false'); document.body.classList.add('np-open');
  if (location.hash.indexOf('np') < 0) history.pushState({ np: 1 }, '', location.hash);
}
function closeNP(fromPop) {
  if (!np.classList.contains('open')) return;
  np.classList.remove('open'); np.setAttribute('aria-hidden', 'true'); document.body.classList.remove('np-open');
  if (!fromPop && history.state && history.state.np) history.back();
}
window.addEventListener('popstate', () => closeNP(true));
$('#pOpen').addEventListener('click', openNP);
$('#npClose').addEventListener('click', () => closeNP());
$('#npToggle').addEventListener('click', togglePlay);
$('#npPrev').addEventListener('click', () => step(-1));
$('#npNext').addEventListener('click', () => step(1));
$('#npFav').addEventListener('click', () => state.current && toggleFav(state.current));
$('#npShare').addEventListener('click', async () => {
  const st = state.current; if (!st) return;
  const text = `${st.name} on Radio`;
  const url = st.homepage || location.href.split('#')[0];
  try {
    if (navigator.share) await navigator.share({ title: st.name, text, url });
    else { await navigator.clipboard.writeText(`${text}: ${url}`); toast('Link copied'); }
  } catch { /* cancelled */ }
});
// Swipe down to close.
(() => {
  let y0 = null, dy = 0;
  np.addEventListener('touchstart', e => { if (e.target.closest('input')) return; y0 = e.touches[0].clientY; dy = 0; }, { passive: true });
  np.addEventListener('touchmove', e => {
    if (y0 == null) return; dy = Math.max(0, e.touches[0].clientY - y0);
    np.style.transition = 'none'; np.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  np.addEventListener('touchend', () => {
    if (y0 == null) return; np.style.transition = ''; np.style.transform = '';
    if (dy > 120) closeNP(); y0 = null;
  });
})();

function renderNP() {
  const st = state.current; if (!st) return;
  $('#npName').textContent = st.name;
  const tags = (st.tags || '').split(',').map(t => t.trim()).filter(Boolean).slice(0, 3).join(' · ');
  $('#npSub').textContent = [flag(st.countrycode) + ' ' + countryName(st.countrycode, st.country), tags].filter(Boolean).join('  ·  ');
  const art = $('#npArt'), bg = $('#npBg');
  const fav = st.favicon && /^https:/i.test(st.favicon) ? st.favicon : '';
  art.textContent = ''; art.style.backgroundImage = ''; bg.style.backgroundImage = '';
  const fallback = () => { art.style.backgroundImage = ''; art.style.cssText = genreBg(st.name); art.textContent = initials(st.name); bg.style.cssText = genreBg(st.name); };
  if (fav) {
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.onload = () => {
      if (state.current !== st) return;
      if (img.naturalWidth < 2) return fallback();
      art.style.cssText = ''; bg.style.cssText = '';
      art.style.backgroundImage = bg.style.backgroundImage = `url("${fav.replace(/"/g, '%22')}")`;
    };
    img.onerror = fallback;
    fallback(); img.src = fav;
  } else fallback();
  const home = $('#npHome');
  if (st.homepage && /^https?:/i.test(st.homepage)) { home.href = st.homepage; home.hidden = false; } else home.hidden = true;
  $('#npFav').classList.toggle('fav-on', isFav(st.stationuuid));
}

/* Volume. iOS Safari ignores audio.volume, so there we explain the hardware buttons instead. */
const volumeWorks = (() => { const a = new Audio(); try { a.volume = 0.5; } catch { return false; } return a.volume === 0.5; })();
let volume = store.get('volume', 80), muted = false;
function applyVolume() {
  audio.volume = muted ? 0 : volume / 100;
  audio.muted = muted;
  const r = $('#npVol'); r.value = muted ? 0 : volume; r.style.setProperty('--fill', (muted ? 0 : volume) + '%');
  $('#npVolNum').textContent = muted ? '0' : volume;
  const row = $('#npVolRow');
  row.classList.toggle('muted', muted || volume === 0);
  row.classList.toggle('low', !muted && volume > 0 && volume < 50);
}
$('#npVol').addEventListener('input', e => { volume = +e.target.value; muted = false; store.set('volume', volume); applyVolume(); });
$('#npMute').addEventListener('click', () => { muted = !muted; applyVolume(); });
if (!volumeWorks) {
  $('#npVol').hidden = true; $('#npVolNum').hidden = true; $('#npVolNote').hidden = false;
}
applyVolume();

/* ---------- Settings ---------- */
const dlg = $('#settings');
$('#settingsBtn').addEventListener('click', async () => {
  $('#httpsOnly').checked = state.httpsOnly;
  const sel = $('#homeCountry');
  if (!sel.options.length) {
    sel.innerHTML = `<option value="${state.home}">${flag(state.home)} ${esc(countryName(state.home))}</option>`;
    getCountries().then(cs => {
      sel.innerHTML = [...cs].sort((a, b) => a.name.localeCompare(b.name))
        .map(c => `<option value="${c.code}">${flag(c.code)} ${esc(c.name)}</option>`).join('');
      sel.value = state.home;
    }).catch(() => {});
  }
  sel.value = state.home;
  dlg.showModal();
});
dlg.addEventListener('close', () => {
  const https = $('#httpsOnly').checked, home = $('#homeCountry').value || state.home;
  const changed = https !== state.httpsOnly || home !== state.home;
  state.httpsOnly = https; store.set('httpsOnly', https);
  state.home = home; store.set('home', home);
  updateHomeLabel();
  if (changed) route();
});
function updateHomeLabel() { $('#homeTabLabel').textContent = countryName(state.home); }

/* ---------- Toast ---------- */
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2000);
}

/* ---------- Boot ---------- */
updateHomeLabel();
if (!location.hash) history.replaceState(null, '', '#/home');
route();
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
