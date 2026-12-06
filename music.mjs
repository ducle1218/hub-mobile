// Music tab: streams songs from the private repo. Audio is held in memory only, never stored on the phone.
// iOS notes: an installed web app loses its audio session if a track ends naturally in the background, so the
// element loops and we move to the next (already downloaded) song when it wraps around.
const API = 'https://api.github.com';
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

export function createMusic({ getCfg, esc, toast, rerender }) {
  const audio = new Audio();
  audio.preload = 'auto'; audio.setAttribute('playsinline', ''); audio.loop = true;
  const M = { tracks: null, loading: false, error: '', order: [], current: null, shuffle: false, urls: new Map(), pending: new Map(), unlocked: false, last: 0, token: 0 };
  const bar = document.createElement('div');
  bar.className = 'player'; bar.hidden = true;
  bar.innerHTML = `<input class="seek" type="range" min="0" max="1000" value="0" aria-label="Position">
    <div class="who"><b></b><small></small></div>
    <button type="button" data-p="prev" aria-label="Previous">⏮︎</button><button type="button" data-p="toggle" class="main" aria-label="Play or pause">▶︎</button><button type="button" data-p="next" aria-label="Next">⏭︎</button>`;
  document.body.append(bar);
  const seek = bar.querySelector('.seek'), title = bar.querySelector('b'), sub = bar.querySelector('small'), toggle = bar.querySelector('.main');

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
    } catch (error) { M.error = navigator.onLine ? error.message : 'You are offline. Music needs a connection.'; }
    finally { M.loading = false; rerender(); }
  }

  // download one song into memory (deduplicated)
  function fetchSong(track) {
    if (M.urls.has(track.id)) return Promise.resolve(M.urls.get(track.id));
    if (!M.pending.has(track.id)) M.pending.set(track.id, (async () => {
      if (!/^music\/[a-f0-9]{20}\.(mp3|m4a|flac|wav)$/.test(track.path)) throw new Error('Bad song entry');
      const response = await github(track.path);
      if (!response.ok) throw new Error(`Could not download (HTTP ${response.status})`);
      const url = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: track.type }));
      M.urls.set(track.id, url);
      return url;
    })().finally(() => M.pending.delete(track.id)));
    return M.pending.get(track.id);
  }
  const byId = id => M.tracks?.find(t => t.id === id);
  function neighbour(step) {
    if (!M.order.length) return null;
    const at = M.order.indexOf(M.current);
    return byId(M.order[(at + step + M.order.length) % M.order.length]);
  }
  function trim() {
    const keep = new Set([M.current, neighbour(1)?.id, neighbour(-1)?.id]);
    for (const [id, url] of M.urls) if (!keep.has(id)) { URL.revokeObjectURL(url); M.urls.delete(id); }
  }
  const prefetch = () => { const next = neighbour(1); if (next) fetchSong(next).catch(() => {}); };

  function show(track, state) {
    bar.hidden = false; document.body.classList.add('has-player');
    title.textContent = track.title; sub.textContent = state || track.artist || 'Unknown artist';
  }
  function start(track, url) {
    audio.src = url; M.last = 0;
    audio.play().catch(() => { toggle.textContent = '▶︎'; });
    show(track);
    trim(); prefetch();
  }
  async function play(id) {
    const track = byId(id); if (!track) return;
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    // inside the tap: unlock the audio element so playback may start after the download finishes
    if (!M.unlocked && !M.urls.has(id)) { audio.src = SILENCE; audio.play().catch(() => {}); }
    M.unlocked = true; M.current = id;
    const token = ++M.token;
    rerender();
    if (M.urls.has(id)) return start(track, M.urls.get(id));
    show(track, 'Downloading…');
    try { const url = await fetchSong(track); if (token === M.token) start(track, url); }
    catch (error) { if (token === M.token) { show(track, 'Could not play'); toast(error.message); } }
  }
  const skip = step => { const next = neighbour(step); if (next) play(next.id); };
  function setOrder(first) {
    const ids = M.tracks.map(t => t.id);
    if (M.shuffle) { for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; } if (first) { ids.splice(ids.indexOf(first), 1); ids.unshift(first); } }
    M.order = ids;
  }

  function mediaSession() {
    if (!('mediaSession' in navigator)) return;
    const track = byId(M.current); if (!track) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.artist || 'Unknown artist', album: 'Personal Hub', artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
    const handlers = { play: () => audio.play(), pause: () => audio.pause(), previoustrack: () => skip(-1), nexttrack: () => skip(1), seekto: d => { audio.currentTime = d.seekTime; M.last = d.seekTime; } };
    for (const [action, handler] of Object.entries(handlers)) try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported */ }
  }
  audio.addEventListener('playing', () => { toggle.textContent = '⏸︎'; mediaSession(); });
  audio.addEventListener('pause', () => { toggle.textContent = '▶︎'; });
  audio.addEventListener('timeupdate', () => {
    const { currentTime: t, duration: d } = audio;
    if (!Number.isFinite(d) || d < 1 || !M.current) return;
    const wrapped = M.last > d - 1.5 && t < 1.5;
    M.last = t;
    seek.value = Math.round((t / d) * 1000);
    if (wrapped && M.order.length > 1) skip(1);
  });
  seek.addEventListener('input', () => { if (Number.isFinite(audio.duration)) { audio.currentTime = (seek.value / 1000) * Math.max(0, audio.duration - 2); M.last = audio.currentTime; } });
  bar.addEventListener('click', e => {
    const action = e.target.closest('[data-p]')?.dataset.p;
    if (action === 'prev') skip(-1);
    if (action === 'next') skip(1);
    if (action === 'toggle') { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); }
  });

  function stop() {
    audio.pause(); audio.removeAttribute('src'); M.token++;
    for (const url of M.urls.values()) URL.revokeObjectURL(url);
    M.urls.clear(); M.tracks = null; M.current = null; M.order = [];
    bar.hidden = true; document.body.classList.remove('has-player');
  }

  function view() {
    if (!M.tracks && !M.loading && !M.error) load();
    const rows = (M.tracks || []).map(t => `<button class="item" data-act="playSong" data-id="${esc(t.id)}"><span class="avatar a${(t.title.charCodeAt(0) || 0) % 6}">${t.id === M.current ? '♪' : esc(t.title[0] || '?')}</span><span class="t ${t.id === M.current ? 'up' : ''}">${esc(t.title)}</span><span class="v muted">${((t.size || 0) / 1048576).toFixed(1)} MB</span><span class="s">${esc(t.artist || 'Unknown artist')}</span></button>`).join('');
    return `<div class="btns two"><button class="btn primary" data-act="playAll" ${M.tracks?.length ? '' : 'disabled'}>Play all</button><button class="btn" data-act="shuffle" aria-pressed="${M.shuffle}">${M.shuffle ? 'Shuffle on' : 'Shuffle off'}</button></div>
      <section class="block"><h2>Songs <span>${M.tracks ? M.tracks.length : ''}</span></h2>${rows || `<div class="empty">${M.loading ? 'Loading…' : M.error ? esc(M.error) : 'No songs yet. On your PC: Personal Hub → Settings → Music.'}</div>`}</section>
      <button class="btn" data-act="reloadSongs">Refresh list</button>`;
  }

  const actions = {
    playSong: b => { setOrder(b.dataset.id); play(b.dataset.id); },
    playAll: () => { if (!M.tracks?.length) return; setOrder(); play(M.order[0]); },
    shuffle: () => { M.shuffle = !M.shuffle; if (M.tracks) { setOrder(M.current); if (M.current) { trim(); prefetch(); } } rerender(); },
    reloadSongs: () => load(true)
  };
  return { view, actions, stop };
}
