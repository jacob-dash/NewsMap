// One round at a time; only explicitly managed, persistent helpers are restarted.
export function desktopKeepalive({ tools, running, launch, matches, now = Date.now }) {
  const status = { lastCheck: null, lastStart: null, error: null };
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const wanted = tools().filter((tool) => tool.keepRunning && !tool.once);
      if (!wanted.length) return;
      const live = await running();
      status.lastCheck = now();
      status.error = null;
      for (const tool of wanted) {
        if (matches(tool, live).length) continue;
        try {
          await launch(tool, tool.args);
          status.lastStart = now();
        } catch (error) {
          status.error = `${tool.id}: ${error.message}`;
        }
      }
    } catch (error) {
      status.error = error.message;
    } finally {
      busy = false;
    }
  }
  return { tick, status };
}
