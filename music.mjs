// Music tab: streams songs from the private repo. Audio is held in memory only, never stored on the phone.
// iOS notes: an installed web app loses its audio session if a track ends naturally in the background, so the
// element loops and we move to the next (already downloaded) song when it wraps around.
const API = 'https://api.github.com';
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
const ICONS = {
  play: '<svg viewBox="0 0 24 24"><path class="fill" d="M7 4.5v15l12.5-7.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path class="fill" d="M6 4h4.2v16H6zM13.8 4H18v16h-4.2z"/></svg>',
  prev: '<svg viewBox="0 0 24 24"><path class="fill" d="M6 4h2.4v7L19 4.5v15L8.4 13v7H6z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path class="fill" d="M18 4h-2.4v7L5 4.5v15L15.6 13v7H18z"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24"><path d="M3 7h3.5c5 0 6 10 11 10H21M3 17h3.5c2 0 3.300-1.6 4.4-3.500M13.2 10.3C14.3 8.500 15.6 7 17.500 7H21M18 4l3 3-3 3M18 14l3 3-3 3"/></svg>',
  repeat: '<svg viewBox="0 0 24 24"><path d="M17 3l3.500 3.500L17 10M20 6.500H8a4.500 4.500 0 0 0-4.500 4.500M7 21l-3.500-3.500L7 14M4 17.500h12a4.500 4.500 0 0 0 4.500-4.500"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="M5 9l7 7 7-7"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle class="fill" cx="5" cy="12" r="1.8"/><circle class="fill" cx="12" cy="12" r="1.8"/><circle class="fill" cx="19" cy="12" r="1.8"/></svg>',
  queue: '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>'
};
const tone = text => `g${[...String(text)].reduce((s, c) => (s + c.charCodeAt(0)) % 8, 0)}`;
const clock = s => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '0:00');

// Embedded cover art (ID3v2.3/2.4 APIC frame), if the file has one.
export function coverFrom(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 10 || b[0] !== 73 || b[1] !== 68 || b[2] !== 51 || b[3] < 3) return null;
  const synch = i => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
  const end = Math.min(b.length, 10 + synch(6));
  for (let i = 10; i + 10 <= end;) {
    const id = String.fromCharCode(...b.subarray(i, i + 4)), size = b[3] === 4 ? synch(i + 4) : ((b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]) >>> 0;
    if (!/^[A-Z0-9]{4}$/.test(id) || !size || i + 10 + size > end) return null;
    if (id === 'APIC') {
      const frame = b.subarray(i + 10, i + 10 + size), wide = frame[0] === 1 || frame[0] === 2;
      let p = 1; while (p < frame.length && frame[p]) p++;
      const mime = String.fromCharCode(...frame.subarray(1, p));
      p += 2; // terminator + picture type
      if (wide) { while (p + 1 < frame.length && (frame[p] || frame[p + 1])) p += 2; p += 2; }
      else { while (p < frame.length && frame[p]) p++; p++; }
      return /^image\/(jpe?g|png)$/i.test(mime) && p < frame.length ? { mime, bytes: frame.slice(p) } : null;
    }
    i += 10 + size;
  }
  return null;
}

export function createMusic({ getCfg, esc, toast, rerender }) {
  const audio = new Audio();
  audio.preload = 'auto'; audio.setAttribute('playsinline', ''); audio.loop = true;
  const M = { tracks: null, lists: [], listsSha: null, loading: false, error: '', page: null, order: [], base: [], current: null, from: '', shuffle: false, repeat: 'all',
    songs: new Map(), pending: new Map(), covers: new Map(), unlocked: false, last: 0, token: 0, seeking: false };

  // ───── persistent player (mini bar + full screen) and menu ─────
  const bar = document.createElement('div');
  bar.className = 'mini'; bar.hidden = true;
  bar.innerHTML = `<button type="button" class="open" data-p="open"><span class="art"></span><span class="who"><b></b><small></small></span></button><button type="button" class="ic" data-p="toggle" aria-label="Play or pause">${ICONS.play}</button><progress max="1000" value="0"></progress>`;
  const full = document.createElement('div');
  full.className = 'full'; full.hidden = true;
  full.innerHTML = `<header><button type="button" class="ic" data-p="close" aria-label="Close player">${ICONS.down}</button><p class="from"></p><button type="button" class="ic" data-p="menu" aria-label="Song options">${ICONS.more}</button></header>
    <div class="cover"><span class="art"></span></div>
    <div class="meta"><b></b><small></small></div>
    <input class="seek" type="range" min="0" max="1000" value="0" aria-label="Position"><div class="times"><span>0:00</span><span>0:00</span></div>
    <div class="controls"><button type="button" class="ic" data-p="shuffle" aria-label="Shuffle">${ICONS.shuffle}</button><button type="button" class="ic big" data-p="prev" aria-label="Previous">${ICONS.prev}</button><button type="button" class="play" data-p="toggle" aria-label="Play or pause">${ICONS.play}</button><button type="button" class="ic big" data-p="next" aria-label="Next">${ICONS.next}</button><button type="button" class="ic" data-p="repeat" aria-label="Repeat">${ICONS.repeat}</button></div>
    <section class="queue"><h3>Next in queue</h3><div></div></section>`;
  const menu = document.createElement('dialog');
  menu.className = 'sheet menu';
  document.body.append(bar, full, menu);
  const seek = full.querySelector('.seek');

  async function github(path, init = {}) {
    const cfg = getCfg();
    if (!cfg?.token) throw new Error('No token on this phone. Pair again.');
    return fetch(`${API}/repos/${cfg.repo}/contents/${path}`, { cache: 'no-store', ...init, headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28', ...(init.headers || {}) } });
  }

  async function load(force = false) {
    if (M.loading || (M.tracks && !force)) return;
    M.loading = true; M.error = '';
    try {
      const response = await github('music/index.json');
      if (response.status === 404) M.tracks = [];
      else if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
      else M.tracks = (await response.json()).tracks || [];
      M.tracks.sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)));
      await loadLists();
    } catch (error) { M.error = navigator.onLine ? error.message : 'You are offline. Music needs a connection.'; }
    finally { M.loading = false; rerender(); }
  }

  // ───── playlists (music/playlists.json in the repo) ─────
  async function loadLists() {
    const response = await github('music/playlists.json', { headers: { Accept: 'application/vnd.github+json' } });
    if (response.status === 404) { M.lists = []; M.listsSha = null; return; }
    if (!response.ok) throw new Error(`Could not read playlists (HTTP ${response.status})`);
    const meta = await response.json();
    M.listsSha = meta.sha;
    M.lists = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(meta.content.replace(/\s/g, '')), c => c.charCodeAt(0)))).playlists || [];
  }
  let saving = Promise.resolve();
  function editLists(change) {
    saving = saving.then(async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        await loadLists();
        change(M.lists);
        const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, playlists: M.lists }));
        const response = await github('music/playlists.json', { method: 'PUT', headers: { 'Content-Type': 'application/json', Accept: 'application/vnd.github+json' },
          body: JSON.stringify({ message: 'Update playlists', content: btoa(Array.from(bytes, x => String.fromCharCode(x)).join('')), ...(M.listsSha ? { sha: M.listsSha } : {}) }) });
        if (response.ok) { M.listsSha = (await response.json()).content?.sha || null; return rerender(); }
        if (response.status !== 409 && response.status !== 422) throw new Error(`Could not save the playlist (HTTP ${response.status})`);
      }
      throw new Error('Could not save the playlist. Try again.');
    }).catch(error => toast(error.message));
    return saving;
  }

  // ───── thumbnails (music/<id>-<hash>.jpg in the repo, kept in memory) ─────
  const ART_PATH = /^music\/[a-f0-9]{20}-[a-f0-9]{8}\.(jpg|png)$/;
  const coverOf = track => M.songs.get(track?.id)?.art || M.covers.get(track?.art)?.url || null;
  const artSpan = (track, cls) => `<span class="art ${cls}" ${track ? `data-cover="${esc(track.id)}"` : ''}>${coverOf(track) ? `<img src="${coverOf(track)}" alt="">` : ICONS.note}</span>`;
  function showCover(id) {
    const url = coverOf(byId(id)); if (!url) return;
    for (const el of document.querySelectorAll(`[data-cover="${CSS.escape(id)}"]`)) el.innerHTML = `<img src="${url}" alt="">`;
  }
  async function loadCover(track) {
    if (!ART_PATH.test(track?.art || '') || M.covers.has(track.art)) return showCover(track?.id);
    const entry = { url: null }; M.covers.set(track.art, entry);
    try {
      const response = await github(track.art);
      if (!response.ok) throw new Error('missing');
      entry.url = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: track.art.endsWith('png') ? 'image/png' : 'image/jpeg' }));
      showCover(track.id);
      if (track.id === M.current) mediaSession();
    } catch { M.covers.delete(track.art); }
  }
  const loadCovers = () => setTimeout(() => { for (const el of document.querySelectorAll('[data-cover]')) loadCover(byId(el.dataset.cover)); }, 0);
  const firstWithArt = tracks => tracks.find(t => t.art) || null;

  const byId = id => M.tracks?.find(t => t.id === id);
  function collection(key) {
    const all = M.tracks || [];
    if (key === 'all') return { name: 'All Songs', sub: 'Everything in your library', tracks: all };
    if (key?.startsWith('artist:')) { const name = key.slice(7); return { name, sub: 'Artist', tracks: all.filter(t => (t.artist || 'Unknown artist') === name) }; }
    const list = M.lists.find(l => l.id === key);
    return list ? { name: list.name, sub: 'Playlist', tracks: list.tracks.map(byId).filter(Boolean), list } : null;
  }

  // ───── playback ─────
  function fetchSong(track) {
    if (M.songs.has(track.id)) return Promise.resolve(M.songs.get(track.id));
    if (!M.pending.has(track.id)) M.pending.set(track.id, (async () => {
      if (!/^music\/[a-f0-9]{20}\.(mp3|m4a|flac|wav)$/.test(track.path)) throw new Error('Bad song entry');
      const response = await github(track.path);
      if (!response.ok) throw new Error(`Could not download (HTTP ${response.status})`);
      const data = await response.arrayBuffer(), art = coverFrom(data);
      const song = { url: URL.createObjectURL(new Blob([data], { type: track.type })), art: art ? URL.createObjectURL(new Blob([art.bytes], { type: art.mime })) : null };
      M.songs.set(track.id, song);
      return song;
    })().finally(() => M.pending.delete(track.id)));
    return M.pending.get(track.id);
  }
  function neighbour(step) {
    if (!M.order.length) return null;
    const at = M.order.indexOf(M.current);
    return byId(M.order[(at + step + M.order.length) % M.order.length]);
  }
  function release(id) { const song = M.songs.get(id); if (!song) return; URL.revokeObjectURL(song.url); if (song.art) URL.revokeObjectURL(song.art); M.songs.delete(id); }
  function trim() {
    const keep = new Set([M.current, neighbour(1)?.id, neighbour(-1)?.id]);
    for (const id of [...M.songs.keys()]) if (!keep.has(id)) release(id);
  }
  const prefetch = () => { const next = neighbour(1); if (next) fetchSong(next).catch(() => {}); };

  function paintArt(el, track) {
    const art = coverOf(track);
    el.dataset.cover = track.id;
    el.className = `art ${tone(track.title)}`;
    el.innerHTML = art ? `<img src="${art}" alt="">` : ICONS.note;
  }
  function paint(state) {
    const track = byId(M.current); if (!track) return;
    for (const root of [bar, full]) {
      paintArt(root.querySelector('.art'), track);
      root.querySelector('b').textContent = track.title;
      root.querySelector('small').textContent = state || track.artist || 'Unknown artist';
    }
    full.className = `full ${tone(track.title)}-wash`;
    full.querySelector('.from').textContent = M.from;
    full.querySelector('[data-p=shuffle]').classList.toggle('on', M.shuffle);
    const repeat = full.querySelector('[data-p=repeat]');
    repeat.classList.toggle('on', M.repeat !== 'off'); repeat.classList.toggle('one', M.repeat === 'one');
    const at = M.order.indexOf(M.current), upcoming = M.order.slice(at + 1, at + 31).map(byId).filter(Boolean);
    full.querySelector('.queue div').innerHTML = upcoming.map(t => `<button type="button" class="song" data-p="jump" data-id="${esc(t.id)}">${artSpan(t, tone(t.title))}<span class="t">${esc(t.title)}</span><span class="s">${esc(t.artist || 'Unknown artist')}</span></button>`).join('') || '<p class="muted">Nothing else queued.</p>';
    loadCover(track); loadCovers();
  }
  function playIcons() {
    const icon = audio.paused ? ICONS.play : ICONS.pause;
    for (const el of [bar.querySelector('[data-p=toggle]'), full.querySelector('.play')]) el.innerHTML = icon;
  }
  function start(song) {
    audio.src = song.url; M.last = 0;
    audio.play().catch(() => playIcons());
    paint();
    trim(); prefetch();
  }
  async function play(id) {
    const track = byId(id); if (!track) return;
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    // inside the tap: unlock the audio element so playback may start after the download finishes
    if (!M.unlocked && !M.songs.has(id)) { audio.src = SILENCE; audio.play().catch(() => {}); }
    M.unlocked = true; M.current = id;
    const token = ++M.token;
    bar.hidden = false; document.body.classList.add('has-player');
    rerender();
    if (M.songs.has(id)) return start(M.songs.get(id));
    paint('Downloading…');
    try { const song = await fetchSong(track); if (token === M.token) start(song); }
    catch (error) { if (token === M.token) { paint('Could not play'); toast(error.message); } }
  }
  const skip = step => { const next = neighbour(step); if (next) play(next.id); };
  const shuffled = (ids, first) => {
    const out = [...ids];
    for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
    if (first && out.includes(first)) { out.splice(out.indexOf(first), 1); out.unshift(first); }
    return out;
  };
  function playFrom(key, first, shuffle) {
    const source = collection(key); if (!source?.tracks.length) return;
    if (shuffle !== undefined) M.shuffle = shuffle;
    M.base = source.tracks.map(t => t.id); M.from = source.name;
    M.order = M.shuffle ? shuffled(M.base, first) : [...M.base];
    play(first || M.order[0]);
  }

  function mediaSession() {
    if (!('mediaSession' in navigator)) return;
    const track = byId(M.current); if (!track) return;
    const art = coverOf(track);
    navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.artist || 'Unknown artist', album: M.from || 'Personal Hub', artwork: [{ src: art || 'icon-512.png', sizes: '512x512' }] });
    const handlers = { play: () => audio.play(), pause: () => audio.pause(), previoustrack: () => skip(-1), nexttrack: () => skip(1), seekto: d => { audio.currentTime = d.seekTime; M.last = d.seekTime; } };
    for (const [action, handler] of Object.entries(handlers)) try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported */ }
  }
  audio.addEventListener('playing', () => { playIcons(); mediaSession(); });
  audio.addEventListener('pause', playIcons);
  audio.addEventListener('timeupdate', () => {
    const { currentTime: t, duration: d } = audio;
    if (!Number.isFinite(d) || d < 1 || !M.current) return;
    const wrapped = M.last > d - 1.5 && t < 1.5;
    M.last = t;
    const value = Math.round((t / d) * 1000);
    bar.querySelector('progress').value = value;
    if (!M.seeking) seek.value = value;
    const [now, total] = full.querySelectorAll('.times span');
    now.textContent = clock(t); total.textContent = clock(d);
    if (!wrapped || M.repeat === 'one') return;
    if (M.repeat === 'off' && M.order.indexOf(M.current) === M.order.length - 1) audio.pause();
    else if (M.order.length > 1) skip(1);
  });
  seek.addEventListener('input', () => { M.seeking = true; if (Number.isFinite(audio.duration)) { audio.currentTime = (seek.value / 1000) * Math.max(0, audio.duration - 2); M.last = audio.currentTime; } });
  seek.addEventListener('change', () => { M.seeking = false; });

  // ───── menus ─────
  const closeMenu = () => { if (menu.open) menu.close(); };
  function openMenu(html, onClick, onSubmit) {
    menu.innerHTML = `<div class="body">${html}<button type="button" class="opt muted" data-m="cancel">Cancel</button></div>`;
    menu.onclick = e => { const b = e.target.closest('[data-m]'); if (e.target === menu || b?.dataset.m === 'cancel') return closeMenu(); if (b) onClick(b.dataset); };
    menu.onsubmit = e => { e.preventDefault(); onSubmit?.(e.target); };
    if (!menu.open) menu.showModal();
  }
  function songMenu(id) {
    const track = byId(id); if (!track) return;
    const here = collection(M.page)?.list;
    openMenu(`<p class="head"><b>${esc(track.title)}</b><small>${esc(track.artist || 'Unknown artist')}</small></p>
      <button type="button" class="opt" data-m="queue">Add to queue</button>
      ${M.lists.map(l => `<button type="button" class="opt" data-m="add" data-list="${esc(l.id)}">Add to ${esc(l.name)}</button>`).join('')}
      <button type="button" class="opt" data-m="new">Add to a new playlist</button>
      ${here?.tracks.includes(id) ? '<button type="button" class="opt" data-m="drop">Remove from this playlist</button>' : ''}`, data => {
      if (data.m === 'queue') {
        if (!M.current) { M.order = [id]; M.base = [id]; M.from = 'Queue'; play(id); }
        else { M.order = M.order.filter((x, i) => x !== id || i <= M.order.indexOf(M.current)); M.order.splice(M.order.indexOf(M.current) + 1, 0, id); paint(); prefetch(); toast('Added to queue'); }
        closeMenu();
      }
      if (data.m === 'add') { editLists(lists => { const l = lists.find(x => x.id === data.list); if (l && !l.tracks.includes(id)) l.tracks.push(id); }).then(() => toast('Added to playlist')); closeMenu(); }
      if (data.m === 'drop') { editLists(lists => { const l = lists.find(x => x.id === here.id); if (l) l.tracks = l.tracks.filter(x => x !== id); }); closeMenu(); }
      if (data.m === 'new') newPlaylist(id);
    });
  }
  function newPlaylist(first) {
    openMenu('<form class="form"><label>Playlist name<input name="name" maxlength="60" required autocomplete="off"></label><button class="btn primary" type="submit">Create</button></form>', () => {}, form => {
      const name = form.name.value.trim(); if (!name) return;
      const id = `p${Date.now().toString(36)}`;
      editLists(lists => { if (!lists.some(l => l.id === id)) lists.push({ id, name, tracks: first ? [first] : [] }); }).then(() => toast(`Created ${name}`));
      closeMenu();
    });
  }

  const onPlayer = e => {
    const button = e.target.closest('[data-p]'); if (!button) return;
    const action = button.dataset.p;
    if (action === 'open') { paint(); full.hidden = false; document.body.classList.add('player-open'); }
    if (action === 'close') { full.hidden = true; document.body.classList.remove('player-open'); }
    if (action === 'prev') { if (audio.currentTime > 3) { audio.currentTime = 0; M.last = 0; } else skip(-1); }
    if (action === 'next') skip(1);
    if (action === 'toggle') { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); }
    if (action === 'shuffle') { M.shuffle = !M.shuffle; M.order = M.shuffle ? shuffled(M.base, M.current) : [...M.base]; paint(); trim(); prefetch(); rerender(); }
    if (action === 'repeat') { M.repeat = { all: 'one', one: 'off', off: 'all' }[M.repeat]; paint(); }
    if (action === 'jump') play(button.dataset.id);
    if (action === 'menu') { full.hidden = true; document.body.classList.remove('player-open'); songMenu(M.current); }
  };
  bar.addEventListener('click', onPlayer); full.addEventListener('click', onPlayer);

  function stop() {
    audio.pause(); audio.removeAttribute('src'); M.token++;
    for (const id of [...M.songs.keys()]) release(id);
    for (const { url } of M.covers.values()) if (url) URL.revokeObjectURL(url);
    M.covers.clear();
    M.tracks = null; M.lists = []; M.current = null; M.order = []; M.page = null;
    bar.hidden = true; full.hidden = true; closeMenu(); document.body.classList.remove('has-player', 'player-open');
  }

  // ───── pages ─────
  function libraryPage() {
    const tile = (key, name, sub, cls, round, picture) => `<button class="song" data-act="openList" data-id="${esc(key)}">${artSpan(picture, `${cls}${round ? ' round' : ''}`)}<span class="t">${esc(name)}</span><span class="s">${esc(sub)}</span></button>`;
    const count = n => `${n} song${n === 1 ? '' : 's'}`;
    const artists = [...new Set((M.tracks || []).map(t => t.artist || 'Unknown artist'))].sort();
    return `<div class="sp-head"><h2>Your Library</h2><button class="ic" data-act="newList" aria-label="New playlist">${ICONS.plus}</button><button class="chip" data-act="reloadSongs">Refresh</button></div>
      ${M.tracks?.length ? `${tile('all', 'All Songs', `Playlist · ${count(M.tracks.length)}`, 'liked')}${M.lists.map(l => tile(l.id, l.name, `Playlist · ${count(l.tracks.filter(byId).length)}`, tone(l.name), false, firstWithArt(l.tracks.map(byId).filter(Boolean)))).join('')}${artists.map(a => tile(`artist:${a}`, a, 'Artist', tone(a), true, firstWithArt(M.tracks.filter(t => (t.artist || 'Unknown artist') === a)))).join('')}`
        : `<div class="empty">${M.loading ? 'Loading…' : M.error ? esc(M.error) : 'No songs yet. On your PC: Personal Hub → Settings → Music.'}</div>`}`;
  }
  function listPage(source) {
    const minutes = source.tracks.reduce((s, t) => s + (t.size || 0), 0) / 1048576;
    return `<div class="sp-hero ${M.page === 'all' ? 'liked' : tone(source.name)}-wash"><button class="ic back" data-act="backToLibrary" aria-label="Back to library">${ICONS.back}</button>
        ${artSpan(M.page === 'all' ? null : firstWithArt(source.tracks), M.page === 'all' ? 'liked' : tone(source.name))}<h2>${esc(source.name)}</h2><p>${esc(source.sub)} · ${source.tracks.length} songs · ${minutes.toFixed(0)} MB</p></div>
      <div class="sp-actions">${source.list ? `<button class="chip" data-act="deleteList" data-id="${esc(source.list.id)}">Delete</button>` : ''}<span class="grow"></span><button class="ic ${M.shuffle ? 'on' : ''}" data-act="shufflePlay" aria-label="Shuffle play">${ICONS.shuffle}</button><button class="play" data-act="playAll" aria-label="Play" ${source.tracks.length ? '' : 'disabled'}>${ICONS.play}</button></div>
      ${source.tracks.map(t => `<div class="line"><button class="song ${t.id === M.current ? 'now' : ''}" data-act="playSong" data-id="${esc(t.id)}">${artSpan(t, tone(t.title))}<span class="t">${esc(t.title)}</span><span class="s">${esc(t.artist || 'Unknown artist')}</span></button><button class="ic" data-act="songMenu" data-id="${esc(t.id)}" aria-label="Options for ${esc(t.title)}">${ICONS.more}</button></div>`).join('') || '<div class="empty">Empty playlist. Use ••• on a song in All Songs to add it.</div>'}`;
  }
  function view() {
    if (!M.tracks && !M.loading && !M.error) load();
    const source = M.page && M.tracks ? collection(M.page) : null;
    loadCovers();
    return `<div class="sp">${source ? listPage(source) : libraryPage()}</div>`;
  }

  const actions = {
    openList: b => { M.page = b.dataset.id; rerender(); window.scrollTo(0, 0); },
    backToLibrary: () => { M.page = null; rerender(); },
    playSong: b => playFrom(M.page, b.dataset.id),
    playAll: () => playFrom(M.page),
    shufflePlay: () => playFrom(M.page, undefined, true),
    songMenu: b => songMenu(b.dataset.id),
    newList: () => newPlaylist(),
    deleteList: b => { if (!confirm('Delete this playlist? The songs stay in your library.')) return; const id = b.dataset.id; M.page = null; editLists(lists => { const i = lists.findIndex(l => l.id === id); if (i >= 0) lists.splice(i, 1); }); },
    reloadSongs: () => load(true)
  };
  return { view, actions, stop, playing: () => !audio.paused };
}
