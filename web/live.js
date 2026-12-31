// What a job prints, while it prints it: a terminal (xterm.js), or a log with its colours.
// What the server sends is described in src/live.blood.
import { api, button, el, keep, sleep } from "./core.js";

/**
 * Follows a job until it ends, `box` leaves the page or the returned function is called. `take` gets
 * one message after the other. After a lost connection it goes on where it was.
 */
function follow(box, id, { take, opened = () => {}, lost, failed }) {
  let at = "new", over = false, connection = null;
  const stop = () => { over = true; connection?.abort(); document.removeEventListener("visibilitychange", rest); };
  // A browser only keeps six connections to a server for all of its tabs, so one nobody sees has none.
  const rest = () => { if (document.hidden) connection?.abort(); };
  document.addEventListener("visibilitychange", rest);
  keep(box, 500, () => { if (over) throw 0; }).then(stop);

  async function once() {
    connection = new AbortController();
    // A connection can die without a word. The server says something at least every 15 seconds.
    let heard = Date.now();
    const watchdog = setInterval(() => { if (Date.now() - heard > 40000) connection.abort(); }, 5000);
    try {
      const res = await fetch(`/api/jobs/${id}/live/${at}`, { headers: { "x-pleico": "1" }, signal: connection.signal });
      if (res.status === 401) return location.reload();
      if (res.status >= 400 && res.status < 500) throw { final: (await res.json()).error };
      if (!res.ok) throw new Error(res.statusText);
      opened();
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done || over) return;
        heard = Date.now();
        const lines = (rest + value).split("\n");
        rest = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.error) throw { final: m.error };
          await take(m);
          if (over) return;
          at = m.at ?? m.from ?? at;
          // Drawing may take longer than the server's patience, and isn't silence.
          heard = Date.now();
          if (m.ended) return stop();
        }
      }
    } finally { clearInterval(watchdog); }
  }

  (async () => {
    for (let pause = 250; !over; pause = Math.min(pause * 2, 4000)) {
      if (document.hidden) { await sleep(200); pause = 250; continue; }
      const before = at;
      try { await once(); } catch (e) { if (e?.final) { stop(); return failed(e.final); } }
      if (over) return;
      if (at !== before) pause = 250;
      if (!document.hidden) lost();
      await sleep(pause);
    }
  })();
  return stop;
}

const styles = [];
/** The library is large, so it is only loaded for a terminal. */
async function xterm() {
  if (!styles.length) {
    const css = el("link");
    css.rel = "stylesheet"; css.href = "/web/xterm.css";
    styles.push(new Promise((resolve, reject) => { css.onload = resolve; css.onerror = () => { styles.length = 0; css.remove(); reject(new Error("The terminal's style sheet can't be loaded.")); }; }));
    document.head.append(css);
  }
  const [{ Terminal }, { FitAddon }] = await Promise.all([import("./xterm.js"), import("./xterm-fit.js"), ...styles]);
  return { Terminal, FitAddon };
}

/** What a server says of a job, in its title. */
const heading = (job, note) => `${job.name}: ${note ?? (job.away ? `${job.state}, but ${job.away} is away` : job.state)}`;

export function showTerminal(box, id, { attempt, title, ended }) {
  let over = false, stop = () => {};
  attempt(async () => {
    const { Terminal, FitAddon } = await xterm();
    if (over || !box.isConnected) return;
    const place = el("div", "output terminal"), hint = el("p", "note", "Shift and Tab leaves the terminal. Ctrl and C copies while something is selected; Ctrl, Shift and V pastes.");
    // Not always on, because xterm.js then ignores text that doesn't come from keys, such as an emoji picker's.
    const spoken = localStorage.getItem("terminal-spoken") === "1", speak = button("For screen readers", () => {
      const on = !term.options.screenReaderMode;
      term.options.screenReaderMode = on;
      speak.setAttribute("aria-pressed", on);
      localStorage.setItem("terminal-spoken", on ? "1" : "0");
    });
    speak.setAttribute("aria-pressed", spoken);
    hint.append(" ", speak);
    box.append(place, hint);
    const term = new Terminal({ fontSize: 13, fontFamily: "ui-monospace, monospace", scrollback: 10000, screenReaderMode: spoken, theme: { background: "#101113", foreground: "#e4e4e1" } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(place);
    box.terminal = term; // For the tests, and for whoever looks from the console.

    let job = { name: "", state: "running" }, live = false, nudge = null;
    const running = () => job.state === "running" && !over;

    // One request after the other, or the letters would arrive in any order. What is typed meanwhile
    // goes along with the next.
    let typed = "", sending = false;
    async function send() {
      if (sending) return;
      sending = true;
      while (typed && running()) {
        const text = typed;
        typed = "";
        await attempt(() => api(`/jobs/${id}/input`, { text }));
      }
      sending = false;
    }
    // Old output has questions to the terminal in it, which were answered in their time.
    term.onData((text) => { if (live && running()) { typed += text; send(); } });
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.key === "Tab" && ev.shiftKey) return false;
      // "Go to", which Ctrl and K opens elsewhere. A shell has a use for it of its own, but none for Cmd and K.
      if (ev.key === "k" && !ev.altKey && !ev.shiftKey && (ev.metaKey || (ev.ctrlKey && !(live && running())))) return false;
      return !(ev.key === "c" && ev.ctrlKey && !ev.shiftKey && !ev.altKey && term.hasSelection());
    });
    place.addEventListener("copy", () => setTimeout(() => term.clearSelection()));

    const resize = (rows, cols) => attempt(() => api(`/jobs/${id}/resize`, { rows, cols }));
    // Within what the server takes.
    function measure() {
      const size = fit.proposeDimensions();
      if (!size || !Number.isFinite(size.cols) || !running() || !live) return;
      const rows = Math.min(200, Math.max(5, size.rows)), cols = Math.min(400, Math.max(20, size.cols));
      if (rows === job.rows && cols === job.cols) return;
      Object.assign(job, { rows, cols });
      term.resize(cols, rows);
      resize(rows, cols);
    }
    let settle;
    const watcher = new ResizeObserver(() => { clearTimeout(settle); settle = setTimeout(measure, 100); });
    watcher.observe(place);
    // Somebody may have it open in a window of another size.
    term.textarea.addEventListener("focus", measure);

    // Without the beginning of the output a program's screen may have holes. A new size makes it draw again.
    function redraw() {
      clearTimeout(nudge);
      nudge = setTimeout(async () => {
        if (!running()) return;
        const { rows, cols } = job, other = rows > 5 ? rows - 1 : rows + 1;
        await resize(other, cols);
        await sleep(150);
        await resize(job.rows === other ? rows : job.rows, job.cols);
      }, 500);
    }

    async function take(m) {
      if (m.from !== undefined) { term.reset(); if (m.from > 0) redraw(); }
      if (m.skipped) redraw();
      if (m.state) {
        const first = !job.rows;
        job = m;
        if (term.rows !== m.rows || term.cols !== m.cols) term.resize(m.cols, m.rows);
        title(heading(m));
        term.textarea.setAttribute("aria-label", `Terminal ${m.name}. Shift and Tab leaves it`);
        term.options.disableStdin = m.state !== "running";
        if (first && m.state === "running") term.focus();
      }
      if (m.text) await new Promise((r) => term.write(m.text, r));
      if (m.live) { live = true; measure(); }
      if (m.ended) ended();
    }
    const unfollow = follow(box, id, {
      take,
      opened: () => { live = false; },
      lost: () => { live = false; title(heading(job, "the connection is lost, trying again")); },
      failed: (why) => { term.options.disableStdin = true; attempt(() => { throw new Error(why); }); },
    });
    const wait = setInterval(() => { if (!box.isConnected || over) { clearInterval(wait); watcher.disconnect(); clearTimeout(nudge); term.dispose(); } }, 500);
    stop = unfollow;
  });
  return () => { over = true; stop(); };
}

// --- Logs ---

const COLOURS = ["#6b7280", "#ff8a80", "#7fd18b", "#e6c35c", "#82aaff", "#d7a0f0", "#6fd3d8", "#e4e4e1"];
const cube = (n) => (n < 232 ? `rgb(${[36, 6, 1].map((d) => [0, 95, 135, 175, 215, 255][Math.floor((n - 16) / d) % 6])})` : `rgb(${Array(3).fill(8 + (n - 232) * 10)})`);
const colour = (n) => (n < 16 ? COLOURS[n % 8] : cube(n));

/** Turns output into text with colours. Everything else that is for terminals only is left out. */
export function painter() {
  let look = {}, rest = "";
  const set = (codes) => {
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) look = {};
      else if (c === 1) look.bold = true;
      else if (c === 2) look.faint = true;
      else if (c === 3) look.italic = true;
      else if (c === 4) look.underline = true;
      else if (c === 22) { delete look.bold; delete look.faint; }
      else if (c === 23) delete look.italic;
      else if (c === 24) delete look.underline;
      else if (c === 39) delete look.color;
      else if (c === 49) delete look.background;
      else if (c === 38 || c === 48) {
        const to = c === 38 ? "color" : "background";
        if (codes[i + 1] === 5 && codes[i + 2] < 256) look[to] = colour(codes[i + 2]);
        if (codes[i + 1] === 2) look[to] = `rgb(${codes.slice(i + 2, i + 5)})`;
        i += codes[i + 1] === 2 ? 4 : 2;
      } else {
        const n = c % 10;
        if ((c >= 30 && c < 38) || (c >= 90 && c < 98)) look.color = COLOURS[n];
        if ((c >= 40 && c < 48) || (c >= 100 && c < 108)) look.background = COLOURS[n];
      }
    }
  };
  return (text) => {
    const out = el("span");
    text = rest + text;
    // An escape at the very end may go on in the next piece.
    const cut = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]{0,2000}\x1b?)?$/.exec(text)?.index ?? text.length;
    rest = text.slice(cut);
    let from = 0;
    const put = (part) => {
      part = part.replaceAll("\r\n", "\n");
      if (!part) return;
      const { color, background, ...flags } = look, classes = Object.keys(flags).join(" ");
      if (!color && !background && !classes) return out.append(part);
      const s = el("span", classes, part);
      s.style.color = color ?? ""; s.style.background = background ?? "";
      out.append(s);
    };
    for (const m of text.slice(0, cut).matchAll(/\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g)) {
      put(text.slice(from, m.index));
      from = m.index + m[0].length;
      if (m[2] === "m" && /^[\d;:]*$/.test(m[1])) set(m[1].split(/[;:]/).map(Number));
    }
    put(text.slice(from, cut));
    return out;
  };
}

/** More than this is taken off the front again while it is followed. */
const KEPT = 1000000;

export function showLog(box, id, { attempt, title, ended }) {
  let from = 0, at = 0, paint = painter(), job = { name: "", state: "running" }, blocks = [];
  const log = el("pre", "output");
  log.tabIndex = 0;
  const earlier = button("Show earlier lines", () => attempt(async () => {
    earlier.disabled = true;
    try {
      const before = from;
      let more;
      // Of a job on another machine it may have to come from there first.
      while ((more = await api(`/jobs/${id}/before/${before}`)).wait) { await sleep(150); if (!box.isConnected || from !== before) return; }
      if (from !== before) return;
      const block = painter()(more.text), height = log.scrollHeight;
      log.prepend(block);
      blocks.unshift({ block, size: more.text.length, from: more.from });
      log.scrollTop += log.scrollHeight - height;
      from = more.from;
      earlier.hidden = from === 0;
    } finally { earlier.disabled = false; }
  }));
  earlier.hidden = true;
  const none = el("p", "note", "No output yet.");
  box.append(earlier, none, log);
  const start = (place) => { from = at = place; blocks = []; paint = painter(); log.replaceChildren(); earlier.hidden = from === 0; };

  return follow(box, id, {
    take: async (m) => {
      if (m.from !== undefined) start(m.from);
      if (m.state) {
        job = m;
        title(heading(m));
        log.setAttribute("aria-label", `Output of ${m.name}`);
      }
      if (m.text) {
        none.hidden = true;
        const follows = log.scrollHeight - log.scrollTop - log.clientHeight < 40, block = paint(m.text);
        log.append(block);
        blocks.push({ block, size: m.text.length, from: at });
        at = m.at;
        let size = blocks.reduce((n, b) => n + b.size, 0);
        // Whoever reads further up keeps the place, up to a point.
        while (size > (follows ? KEPT : 5 * KEPT) && blocks.length > 1) { size -= blocks[0].size; blocks.shift().block.remove(); from = blocks[0].from; earlier.hidden = false; }
        if (follows) log.scrollTop = log.scrollHeight;
        // Not faster than it can be drawn: the server then skips what nobody could read.
        await new Promise((r) => { requestAnimationFrame(r); setTimeout(r, 100); });
      }
      if (m.ended) { none.textContent = m.gone ? "It has ended. Its output is in the task." : "No output."; ended(); }
    },
    lost: () => title(heading(job, "the connection is lost, trying again")),
    failed: (why) => attempt(() => { throw new Error(why); }),
  });
}
