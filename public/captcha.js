// Slide-to-fit puzzle shared by the admin and Ask sign-in forms. The server draws the picture, keeps the gap's
// position to itself and checks the offset on sign-in, so nothing here can tell whether the piece is in place.
window.NewsCaptcha = (form) => {
  const box = document.createElement('div'); box.className = 'captcha';
  box.innerHTML = `<div class="cap-stage"><img class="cap-bg" alt="Puzzle picture with a gap" draggable="false"><img class="cap-piece" alt="" draggable="false">
      <button type="button" class="cap-new" title="New puzzle" aria-label="New puzzle"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 4v5h-5"/></svg></button></div>
    <div class="cap-track"><div class="cap-fill"></div><span class="cap-hint">Slide the piece into the gap</span>
      <button type="button" class="cap-handle" role="slider" aria-label="Slide the piece into the gap" aria-valuemin="0"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button></div>
    <span role="status" class="err"></span>`;
  form.prepend(box);
  const bg = box.querySelector('.cap-bg'), piece = box.querySelector('.cap-piece'), track = box.querySelector('.cap-track');
  const handle = box.querySelector('.cap-handle'), fill = box.querySelector('.cap-fill'), status = box.querySelector('[role=status]'), again = box.querySelector('.cap-new');
  let id = '', loading = false, loadedAt = 0, dims = { w: 300, h: 150, size: 48 }, max = 252, v = 0, moved = false;

  function set(value) {
    v = Math.max(0, Math.min(max, Math.round(value)));
    const f = max ? v / max : 0;
    piece.style.left = `${(v / dims.w) * 100}%`;
    handle.style.left = `calc(${f} * (100% - var(--cap-handle)))`;
    fill.style.width = `calc(${f} * (100% - var(--cap-handle)) + var(--cap-handle) / 2)`;
    handle.setAttribute('aria-valuenow', String(v));
  }
  function touch() { moved = true; box.classList.add('moved'); status.textContent = ''; }
  async function refresh() {
    if (loading) return;
    loading = true; again.disabled = true; id = ''; moved = false; box.classList.remove('moved'); box.classList.add('loading'); status.textContent = '';
    try {
      const r = await fetch('/api/captcha'); const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Verification unavailable');
      dims = { w: j.w, h: j.h, size: j.size }; max = j.w - j.size;
      bg.src = j.image; piece.src = j.piece;
      piece.style.width = `${(j.size / j.w) * 100}%`; piece.style.top = `${(j.y / j.h) * 100}%`;
      handle.setAttribute('aria-valuemax', String(max));
      id = j.id; loadedAt = Date.now(); set(0);
    } catch (e) { status.textContent = e.message; }
    finally { loading = false; again.disabled = false; box.classList.remove('loading'); }
  }

  // Drag the handle (mouse, touch or pen); the piece follows.
  let grab = null;
  handle.addEventListener('pointerdown', (e) => { if (!id) return; grab = e.clientX - handle.getBoundingClientRect().left; handle.setPointerCapture(e.pointerId); box.classList.add('dragging'); e.preventDefault(); });
  handle.addEventListener('pointermove', (e) => {
    if (grab == null) return;
    const t = track.getBoundingClientRect(), span = t.width - handle.offsetWidth;
    if (span > 0) { set(((e.clientX - t.left - grab) / span) * max); touch(); }
  });
  const drop = () => { grab = null; box.classList.remove('dragging'); };
  handle.addEventListener('pointerup', drop); handle.addEventListener('pointercancel', drop);
  // Keyboard: arrows nudge by two pixels, with Shift by ten.
  handle.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step || !id) return;
    e.preventDefault(); set(v + step * (e.shiftKey ? 10 : 2)); touch();
  });
  again.onclick = refresh;
  // Registered before the form's own handler: an untouched puzzle never reaches the server.
  form.addEventListener('submit', (e) => {
    if (box.offsetParent === null || moved) return;
    e.preventDefault(); e.stopImmediatePropagation();
    status.textContent = 'Slide the piece into the gap first.'; handle.focus();
  });
  return {
    refresh,
    ensure: () => { if (!id || Date.now() - loadedAt > 4 * 60_000) refresh(); },
    value: () => { const value = { captchaId: id, captchaAnswer: v }; id = ''; return value; },
  };
};
