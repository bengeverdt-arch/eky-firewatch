// ── EN ROUTE: LET'S RIDE → Spotify's own small player, inside the panel ──
// Nothing is loaded from Spotify until the button is tapped. Tapping again removes the player (music
// stops). Closing the EN ROUTE panel only hides it. The song/playlist is the link's href in kdf.html.
// To go back to a plain link: revert this commit (also restores frame-src 'none' in _headers).
export function initRide() {
  const link = document.querySelector('.rt-ride'), box = document.getElementById('ridePlayer');
  if (!link || !box) return;
  const label = link.textContent;
  link.addEventListener('click', e => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;        // "open in new tab" still works
    e.preventDefault();
    if (!box.hidden) { box.replaceChildren(); box.hidden = true; link.textContent = label; return; }
    const note = document.createElement('div');
    note.className = 'rt-ride-note';
    if (navigator.onLine === false) note.textContent = 'No signal: Spotify needs a connection.';
    else {
      const f = document.createElement('iframe');
      f.src = link.href.replace('open.spotify.com/', 'open.spotify.com/embed/');
      f.title = 'Spotify player';
      f.height = 80;
      f.allow = 'autoplay; encrypted-media';
      const a = document.createElement('a');
      a.href = link.href; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open in Spotify ↗';
      note.append('Press play. May be a preview only. ', a);
      box.append(f);
    }
    box.append(note);
    box.hidden = false;
    link.textContent = '✕ CLOSE PLAYER';
  });
}
