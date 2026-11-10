// Shared by the admin and Ask sign-in forms. Answers never travel in HTML or JSON.
window.NewsCaptcha = (form) => {
  const box = document.createElement('div'); box.className = 'captcha';
  box.innerHTML = '<div class="captcha-image"><img alt="Verification code" width="200" height="60"><button type="button" class="btn sm">New image</button></div><label>Enter the six characters above<input required maxlength="6" autocomplete="off" spellcheck="false" aria-label="Verification code"></label><span role="status" class="err"></span>';
  form.prepend(box);
  let id = '', loading = false, loadedAt = 0;
  const input = box.querySelector('input'), button = box.querySelector('button');
  async function refresh() {
    if (loading) return;
    loading = true; button.disabled = true; id = ''; input.value = '';
    box.querySelector('[role=status]').textContent = '';
    try {
      const r = await fetch('/api/captcha'); const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Verification unavailable');
      id = j.id; loadedAt = Date.now(); box.querySelector('img').src = j.image;
    } catch (e) { box.querySelector('[role=status]').textContent = e.message; }
    finally { loading = false; button.disabled = false; }
  }
  button.onclick = refresh;
  return { refresh, ensure: () => { if (!id || Date.now() - loadedAt > 4 * 60_000) refresh(); }, value: () => { const value = { captchaId: id, captchaAnswer: input.value }; id = ''; return value; } };
};
