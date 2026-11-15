#!/usr/bin/env node
// The interface rules that reviewers kept re-measuring by hand, as assertions
// (docs/LESSONS.md, areas L-UI, L-ASK, L-ORDER, L-REC). Each check below names
// the lesson it holds. In rounds seven to nine every one of these was broken
// at least once by the repair of another, and found by a reviewer driving a
// browser; this drives the browser instead.
//
// It starts its own production server on a free port with an empty study
// record in a temporary folder — it never touches study/ — and drives
// headless Chrome over the DevTools protocol. No dependency is added: Node 22
// has fetch and WebSocket, and Chrome is the one already installed.
//
//   npm run build && node scripts/smoke-ui.mjs
//
// Without a build it stops and says so. Without Chrome it is SKIPPED, loudly,
// and exits 0 unless --require.
import {spawn} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {createServer} from "node:net";
import os from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {writeFile} from "node:fs/promises";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const required = process.argv.includes("--require");
const PEACOCK = "rgb(18, 111, 103)";

if (!existsSync(CHROME)) {
  console.log(`smoke-ui: SKIPPED — Chrome is not at ${CHROME} (set CHROME_PATH). No screen was checked.`);
  process.exit(required ? 1 : 0);
}
const dist = process.env.FORTHREE_DIST_DIR ?? ".next-check";
if (!existsSync(join(root, dist, "BUILD_ID"))) {
  console.error("smoke-ui: there is no production build. Run `npm run build` first; this checks what a build serves.");
  process.exit(1);
}

const sleep = ms => new Promise(done => setTimeout(done, ms));
const freePort = () => new Promise(done => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1", () => { const {port} = probe.address(); probe.close(() => done(port)); });
});

// ---- the app, on its own port and its own empty record ----
const store = mkdtempSync(join(os.tmpdir(), "forthree-smoke-store-"));
const profile = mkdtempSync(join(os.tmpdir(), "forthree-smoke-chrome-"));
const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(port)],
  {cwd: root, env: {...process.env, FORTHREE_STUDY_ROOT: store, FORTHREE_DIST_DIR: dist}, stdio: "ignore"});
let chrome;
const stop = () => {
  server.kill();
  chrome?.kill();
  for (const folder of [store, profile]) { try { rmSync(folder, {recursive: true, force: true}); } catch { /* left in the temp folder */ } }
};
process.on("exit", stop);

for (let tries = 0; ; tries += 1) {
  try { if ((await fetch(origin + "/curriculum")).ok) break; } catch { /* not up yet */ }
  if (tries > 60) { console.error("smoke-ui: the server did not start."); process.exit(1); }
  await sleep(250);
}

// The study record is driven over the same routes the screens use.
async function api(path, body) {
  const response = await fetch(origin + path, body === undefined ? {} : {
    method: "POST", headers: {"content-type": "application/json", origin}, body: JSON.stringify(body),
  });
  return {status: response.status, data: await response.json().catch(() => null)};
}
const post = (part, action, body, n = 1) => api(`/api/part/${part}/attempt/${n}/${action}`, body);

// ---- Chrome, over the DevTools protocol ----
chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
  "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars", "about:blank"], {stdio: ["ignore", "ignore", "pipe"]});
const endpoint = await new Promise((done, fail) => {
  let seen = "";
  chrome.stderr.on("data", chunk => {
    seen += chunk;
    const found = /DevTools listening on (ws:\/\/\S+)/.exec(seen);
    if (found) done(found[1]);
  });
  setTimeout(() => fail(new Error("Chrome did not open its DevTools port")), 15000);
});
const socket = new WebSocket(endpoint);
await new Promise(done => socket.addEventListener("open", done, {once: true}));
let nextId = 0;
const waiting = new Map();
const writes = [];      // every request that is not a GET
const exceptions = [];  // every uncaught error in a page
socket.addEventListener("message", event => {
  const message = JSON.parse(event.data);
  if (message.id && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
  if (message.method === "Network.requestWillBeSent" && message.params.request.method !== "GET") {
    // The teacher's note is not a write to her record: it reads the record
    // and keeps its own note beside it (REBUILD.md R3), so it is not counted.
    if (new URL(message.params.request.url).pathname !== "/api/llm") writes.push(`${message.params.request.method} ${new URL(message.params.request.url).pathname}`);
  }
  if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails.exception?.description ?? "uncaught error");
});
let sessionId;
const send = (method, params = {}) => new Promise((done, fail) => {
  const id = nextId += 1;
  waiting.set(id, message => (message.error ? fail(new Error(`${method}: ${message.error.message}`)) : done(message.result)));
  socket.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
});
const {targetId} = await send("Target.createTarget", {url: "about:blank"});
({sessionId} = await send("Target.attachToTarget", {targetId, flatten: true}));
await send("Page.enable"); await send("Runtime.enable"); await send("Network.enable");

const view = (width, height) => send("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor: 1, mobile: false});
async function js(expression) {
  const result = await send("Runtime.evaluate", {expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true});
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "evaluation failed");
  return result.result.value;
}
/** Open a page and wait until the app has drawn it. */
async function open(path, ready = ".study-body") {
  await send("Page.navigate", {url: origin + path});
  for (let tries = 0; tries < 80; tries += 1) {
    await sleep(100);
    const drawn = await js(`return !!document.querySelector(${JSON.stringify(ready)}) && !document.querySelector('[role=status]')?.textContent?.includes('Opening')`).catch(() => false);
    if (drawn) { await sleep(150); return; }
  }
  throw new Error(`${path} did not draw ${ready}`);
}

// Helpers that run in the page.
const PAGE = `
  const rect = el => { const b = el.getBoundingClientRect(); return {l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height}; };
  const shown = el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
  const hits = (a, b) => !(a.r <= b.l || b.r <= a.l || a.b <= b.t || b.b <= a.t);
  const all = selector => [...document.querySelectorAll(selector)].filter(shown);
`;
const results = [];
const check = (lesson, name, pass, detail = "") => results.push({lesson, name, pass: !!pass, detail});

/** The rules that hold on every screen. */
async function everyScreen(label) {
  const facts = await js(`${PAGE}
    const main = document.querySelector('.study-body');
    const controls = ['.go', '.bk', '.nav', '.chip', '.hererow', '.fab'];
    return {
      filled: all('.study-body .go').filter(el => !el.disabled).map(el => el.innerText.trim()),
      // A flex or grid container lays its children out itself, and reports
      // them as blocks; anywhere else an icon must be inline.
      blockIcons: all('svg.ic').filter(el => getComputedStyle(el).display !== 'inline-block'
        && !['flex', 'inline-flex', 'grid', 'inline-grid'].includes(getComputedStyle(el.parentElement).display)).length,
      sideways: document.documentElement.scrollWidth - innerWidth,
      cjk: (document.body.innerText.match(/[\\u3400-\\u9fff]/g) ?? []).length,
      offLinks: all('a').filter(el => !controls.some(c => el.matches(c)) && getComputedStyle(el).color !== ${JSON.stringify(PEACOCK)}).map(el => el.innerText.trim().slice(0, 40)),
      column: main ? Math.round(rect(main).w) : 0,
      emptyPanels: all('.panel .panel-body').filter(el => !el.innerText.trim()).length,
      goal: !location.pathname.startsWith('/session/') || /This part is done/.test(document.querySelector('.study-body h1')?.innerText ?? '') || !!document.querySelector('.study-body .goal'),
    };`);
  check("L-UI-03", `${label}: at most one filled action`, facts.filled.length <= 1, facts.filled.join(" | "));
  check("L-UI-02", `${label}: every icon sits in its line of text`, facts.blockIcons === 0, `${facts.blockIcons} block-level icons`);
  check("L-UI-07", `${label}: no sideways scroll at desktop width`, facts.sideways <= 0, `${facts.sideways}px`);
  check("L-AUTH-08", `${label}: English only`, facts.cjk === 0, `${facts.cjk} CJK characters`);
  check("L-UI-04", `${label}: every link looks like a link`, facts.offLinks.length === 0, facts.offLinks.join(" | "));
  check("L-UI-03", `${label}: no panel is a header over an empty box`, facts.emptyPanels === 0);
  check("L-AUTH-16", `${label}: a part opens with its goal`, facts.goal);
  return facts;
}

try {
  await view(1280, 900);

  // ---- first run ----
  await open("/");
  const first = await everyScreen("Today, first run");
  check("L-UI-03", "Today, first run: the one action is Begin", first.filled.join() === "Begin", first.filled.join(" | "));

  // ---- the map ----
  await open("/curriculum");
  await everyScreen("the map");
  const map = await js(`${PAGE}
    // The session rows: every table but the capstone's, whose rows are sizes.
    const rows = [...document.querySelectorAll('table.wk tr')].filter(row => /^[0-9]+$/.test(row.querySelector('.wn')?.innerText.trim() ?? ''));
    return {
      here: all('.here').length,
      written: rows.filter(row => !row.innerText.includes('not written yet')).map(row => !!row.querySelector('a')),
      rows: rows.filter(row => !row.innerText.includes('not written yet') && !row.querySelector('a')).map(row => row.innerText.slice(0, 60)),
      unwritten: rows.filter(row => row.innerText.includes('not written yet')).filter(row => row.querySelector('a')).length,
    };`);
  check("L-UI-03", "the map: exactly one 'you are here'", map.here === 1, String(map.here));
  check("L-ORDER-05", "the map: every written session's title is a link", map.written.length > 0 && map.written.every(Boolean), JSON.stringify(map.rows));
  check("L-UI-04", "the map: an unwritten row is not a link", map.unwritten === 0);

  // ---- a session ahead: there to read, not to start ----
  await open("/sessions/3");
  const ahead = await everyScreen("a session ahead");
  const preview = await js(`return {notice: document.querySelector('.viewing')?.innerText ?? '', partLinks: document.querySelectorAll('.prow a').length};`);
  check("L-ORDER-05", "a session ahead: says she is looking ahead", preview.notice.includes("looking ahead"), preview.notice);
  check("L-ORDER-05", "a session ahead: nothing to start", ahead.filled.length === 0 && preview.partLinks === 0, `${ahead.filled.join("|")} / ${preview.partLinks} part links`);
  await open("/session/s03-lab-a", "[role=alert]");
  check("L-ORDER-05", "a part that is not open says what it waits for",
    (await js(`return document.querySelector('[role=alert]').innerText;`)).includes("opens once"));
  check("L-ORDER-04", "looking, and a refused start, start nothing", (await api("/api/study/current")).data.plan.current_attempt["s03-lab-a"] === undefined);

  // ---- the lab, before and after the guess is locked ----
  await open("/session/s01-lab-a");
  await everyScreen("the lab, guess open");
  await post("s01-lab-a", "seal", {choice: 0, why: "A new folder might find a newer tool."});
  await open("/session/s01-lab-a");
  const locked = await everyScreen("the lab, guess locked");
  check("L-UI-05", "the content column keeps its width from the first screen to a locked guess",
    first.column === locked.column, `${first.column} / ${locked.column}`);

  // ---- coming back to Today with a part in progress ----
  await open("/");
  const resumed = await everyScreen("Today, lab in progress");
  check("L-UI-03", "Today, lab in progress: the one action is Pick it up", resumed.filled.join() === "Pick it up", resumed.filled.join(" | "));

  // ---- a finished part is read-only, and reading it writes nothing ----
  await post("s01-lab-a", "step", {step: "attempt"});
  // The lab step lists the session's readings again, without ticks: a reading
  // has one place to tick it, the session card (owner, 2026-11-13; L-UI-12).
  await open("/session/s01-lab-a", ".lad");
  check("L-UI-12", "the lab step: its readings are listed, with no ticks",
    await js(`const card = [...document.querySelectorAll('.refcard')].find(el => el.textContent.includes('Read this first'));
      return !!card && !card.querySelector('input[type=checkbox]') && !document.querySelector('.read-tick, .session-note');`));
  // A real run of the three tasks, from curriculum/receipts (Python 3.15, zsh prompt).
  const s01Run = JSON.parse(readFileSync(join(root, "curriculum/receipts/s01-lab-a.json"), "utf8")).receipts.find(entry => entry.name.includes("3.15")).raw;
  await post("s01-lab-a", "receipt", {raw: s01Run});
  await post("s01-lab-a", "step", {step: "compare"});
  const finished = await post("s01-lab-a", "step", {step: "done"});
  check("L-REC-03", "(setup) the lab finished through the routes", finished.status === 200 && !!finished.data?.record?.finished_at, String(finished.status));
  await open("/session/s01-lab-a");
  check("L-REC-03", "a finished part opens on its done screen",
    (await js(`return document.querySelector('.study-body h1')?.innerText ?? '';`)).includes("This part is done"));
  writes.length = 0;
  const reread = await js(`
    const wait = () => new Promise(r => setTimeout(r, 200));
    [...document.querySelectorAll('button')].find(b => b.innerText.includes('Back to the last step')).click(); await wait();
    let live = 0;
    for (const position of [2, 1, 0, 1, 2, 3]) {
      const pips = document.querySelectorAll('.pip');
      if (!pips[position]) continue;
      pips[position].click(); await wait();
      live += [...document.querySelectorAll('.study-body input, .study-body textarea')].filter(el => !el.disabled && !el.readOnly).length;
    }
    return {live};`);
  check("L-REC-03", "re-reading a finished part: no field takes an answer", reread.live === 0, `${reread.live} live fields`);
  check("L-REC-03", "re-reading a finished part: nothing is written", writes.length === 0, writes.join(" | "));
  await everyScreen("a finished lab, re-read");
  // Each of its steps, as she would re-read it: the same rules on every one.
  for (const position of [0, 1, 2, 3]) {
    const there = await js(`const pip = document.querySelectorAll('.pip')[${position}]; if (!pip) return false; pip.click(); await new Promise(r => setTimeout(r, 200)); return true;`);
    if (there) await everyScreen(`a finished lab, step ${position + 1}`);
  }
  // Her guess is explained beside the answer, in its own card, and never as a
  // verdict; the reference panes say they are not hers (owner, 2026-11-11).
  const compareStep = await js(`const pip = document.querySelectorAll('.pip')[2]; pip.click(); await new Promise(r => setTimeout(r, 200));
    const body = document.querySelector('.study-body');
    return {guess: !!body.querySelector('.guessbox .pick'), wrong: /guess was wrong/i.test(body.innerText),
      refs: !!body.querySelector('.refs .refh'), order: [...body.querySelectorAll('.yours, .guessbox, .refs, .note')].map(el => el.className)};`);
  check("L-COPY-07", "compare: her guess sits beside the answer, in its own card", compareStep.guess);
  check("L-COPY-07", "compare: nothing says her guess was wrong", !compareStep.wrong);
  // And back on the guess step, the right option is marked and the same card is there.
  const guessStep = await js(`const pip = document.querySelectorAll('.pip')[0]; pip.click(); await new Promise(r => setTimeout(r, 200));
    return {answer: document.querySelectorAll('.opt.answer').length, card: !!document.querySelector('.study-body .guessbox')};`);
  check("L-COPY-07", "guess step, after her run: the right option is marked, and the card says why", guessStep.answer === 1 && guessStep.card, JSON.stringify(guessStep));
  // Session 1's results page is three blocks: her run, her guess, one explanation (REBUILD.md, R2).
  check("L-UI-10", "compare: her run, her guess, one explanation, in that order, and no panes that are not hers",
    !compareStep.refs && compareStep.order.join(",") === "yours,guessbox,note", compareStep.order.join(","));

  // ---- Today once the lab is done: the next part, and the lab as a link ----
  await open("/");
  const after = await everyScreen("Today, lab done");
  const rows = await js(`return [...document.querySelectorAll('.prow')].map(row => ({now: row.classList.contains('now'), link: !!row.querySelector('a'), text: row.innerText}));`);
  check("L-UI-03", "Today, lab done: the one action starts the next part", after.filled.join() === "Start", after.filled.join(" | "));
  check("L-COPY-02", "Today, lab done: the finished lab is a link that says done", rows[0]?.link && rows[0].text.includes("done") && !rows[0].now);
  check("L-ORDER-05", "Today, lab done: only the next part is open", rows[1]?.now && rows[1].link && rows[2] && !rows[2].link);

  // ---- the other part kinds, each opened as she would meet it ----
  await open("/session/s01-interview-a");
  await everyScreen("the interview");
  check("L-ASK-01", "the interview: Ask is not on the screen (its three questions are the conversation)", await js(`return !document.querySelector('.fab');`));
  check("L-AUTH-05", "the interview shows its program and three questions",
    await js(`return !!document.querySelector('.study-body pre') && document.querySelectorAll('.study-body textarea').length === 3;`));
  // Two questions, then the program with its note, then the third (REBUILD.md, R2).
  check("L-UI-10", "the interview: the program, with its note, sits between question 2 and question 3",
    await js(`const boxes = document.querySelectorAll('.study-body textarea'); const program = document.querySelector('.refcard.program');
      return !!program && !!program.querySelector('.undercode') && !!(boxes[1].compareDocumentPosition(program) & Node.DOCUMENT_POSITION_FOLLOWING)
        && !!(program.compareDocumentPosition(boxes[2]) & Node.DOCUMENT_POSITION_FOLLOWING);`));
  await post("s01-interview-a", "answers", {q1: "a".repeat(20), q2: "b".repeat(20), q3: "c".repeat(20)});
  const talked = await post("s01-interview-a", "step", {step: "done"});
  check("L-GATE-04", "(setup) the interview finished through the routes", talked.status === 200, String(talked.status));
  await open("/session/s01-withdraw-a");
  await everyScreen("the no-help check");
  check("L-ASK-01", "the no-help check: Ask is not on the screen at all", await js(`return !document.querySelector('.fab');`));
  check("L-GATE-01", "the no-help check: one question at a time, 0 of 3 answered, one box to type in",
    await js(`return document.querySelectorAll('.study-body textarea').length === 1 && document.querySelector('.study-body').innerText.includes('0 of 3 answered');`));
  // Answered on the page itself: the last answer goes straight to how it went,
  // with no extra button (owner, 2026-11-11; L-UI-11).
  const answered = await js(`const wait = ms => new Promise(r => setTimeout(r, ms));
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    for (let k = 0; k < 3; k += 1) {
      const box = document.querySelector(".study-body textarea");
      if (!box) return "no box at question " + (k + 1);
      setter.call(box, "my answer " + k); box.dispatchEvent(new Event("input", {bubbles: true}));
      await wait(150);
      [...document.querySelectorAll(".study-body button.go")].find(b => /Lock in my answer/.test(b.innerText))?.click();
      await wait(900);
    }
    return document.querySelector(".study-body h2")?.innerText ?? "";`);
  check("L-UI-11", "the no-help check: the last answer goes straight to how it went", answered === "How it went", answered);

  // ---- the board ----
  await open("/board");
  await everyScreen("the board");
  check("L-COPY-01", "the board: eight skills, no percentages",
    await js(`return document.querySelectorAll('.bar2').length === 8 && !document.querySelector('.study-body').innerText.includes('%');`));

  // ---- her reading log (owner, 2026-11-13; L-UI-12) ----
  // One tick per reading and one note, on the session page; the log page
  // shows both and changes neither; a tick taken back is gone from it.
  await open("/", ".read .ticked-row input:not([disabled])");
  const ticks = await js(`${PAGE}
    // The readings' own section: the environment check above reuses the row style.
    const list = document.querySelector('.session-note')?.closest('.read');
    return {rows: list ? list.querySelectorAll('.reading-row').length : 0, boxes: all('.read-tick input').length, notes: all('.session-note textarea').length};`);
  check("L-UI-12", "Today: a tick beside every reading, and one note box", ticks.rows > 0 && ticks.rows === ticks.boxes && ticks.notes === 1, JSON.stringify(ticks));
  const logged = await js(`const wait = ms => new Promise(r => setTimeout(r, ms));
    document.querySelector('.read .read-tick input').click();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    const box = document.querySelector('.session-note textarea');
    setter.call(box, "Read the shell lecture."); box.dispatchEvent(new Event("input", {bubbles: true}));
    for (let k = 0; k < 30 && !/Saved/.test(document.querySelector('.note-state').innerText); k += 1) await wait(100);
    return {title: document.querySelector('.read .reading-row a').innerText.trim(), said: document.querySelector('.note-state').innerText};`);
  check("L-UI-12", "Today: the note saves itself and says so", /Saved/.test(logged.said), logged.said);
  await open("/reading-log", ".log");
  await everyScreen("the reading log");
  check("L-UI-12", "the reading log: the tick and the note made on Today are here",
    await js(`const row = [...document.querySelectorAll('.log-row')].find(entry => entry.innerText.includes(${JSON.stringify(logged.title)}));
      return !!row?.classList.contains('is-read') && document.querySelector('.log-note').innerText.includes('Read the shell lecture.');`));
  check("L-UI-12", "the reading log: nothing to change here; that is on the session page",
    await js(`return document.querySelectorAll('.study-body input, .study-body textarea').length === 0;`));
  await open("/", ".read .ticked-row input:not([disabled])");
  await js(`document.querySelector('.read .read-tick input').click();
    for (let k = 0; k < 40; k += 1) {
      const log = await (await fetch('/api/reading-log')).json();
      if (log.sessions.every(entry => entry.readings.every(row => !row.read_at))) return;
      await new Promise(r => setTimeout(r, 100));
    }`);
  await open("/reading-log", ".log");
  check("L-UI-12", "the reading log: a tick taken back on Today is gone here",
    await js(`return document.querySelectorAll('.log-row.is-read').length === 0;`));

  check("L-UI-01", "no screen threw an error", exceptions.length === 0, exceptions.join(" | ").slice(0, 300));
} catch (error) {
  check("smoke", "the smoke test ran to the end", false, error instanceof Error ? error.message : String(error));
}

// The number of checks is part of the result: a scenario that silently stops
// running would otherwise read as a pass. Raise this when checks are added.

  // ---- the session itself closes (owner, 2026-11-14) ----
  // The last part of a session used to end exactly like the first. Drive
  // session 1's last part to its done screen and look for the wrap.
  const closed = [];
  for (const step of ["resurface", "done"]) closed.push(`${step}:${(await post("s01-withdraw-a", "step", {step})).status}`);
  check("L-GATE-04", "(setup) session 1's last part was finished through the routes",
    closed.some(entry => entry === "done:200"), closed.join(" "));
  await open("/session/s01-withdraw-a");
  const wrap = await js(`return {
    title: document.querySelector('.study-body h1')?.innerText ?? '',
    panel: document.querySelector('.panel.wrap')?.innerText ?? '',
    rows: document.querySelectorAll('.panel.wrap .refrow').length,
  };`);
  check("L-UI-15", "the last part of a session says the session is done", /Session 1 is done/.test(wrap.title), wrap.title);
  check("L-UI-15", "the wrap lists what every part of the session did", wrap.rows === 3, `${wrap.rows} rows`);
  check("L-UI-15", "the wrap says what comes next", /session 2/i.test(wrap.panel) || /not written yet/.test(wrap.panel), wrap.panel.slice(-90));

  // ---- the session teaches something of its own (SOURCE_MAP §8) ----
  // Session 2's bridge: the piece its readings skip and its tasks need. It is
  // served at `attempt` and no earlier, because the guess comes first.
  // Session 2 offers its no-help check before its lab, so the lab is reached
  // through it, with the same three-answer routine as session 1's.
  await open("/session/s02-withdraw-a");
  await js(`const wait = ms => new Promise(r => setTimeout(r, ms));
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    for (let k = 0; k < 6; k += 1) {
      const box = document.querySelector(".study-body textarea");
      if (!box) break;
      setter.call(box, "my answer " + k); box.dispatchEvent(new Event("input", {bubbles: true}));
      await wait(150);
      [...document.querySelectorAll(".study-body button.go")].find(b => /Lock in my answer/.test(b.innerText))?.click();
      await wait(900);
    }
    return true;`);
  for (const step of ["resurface", "done"]) await post("s02-withdraw-a", "step", {step});
  await open("/session/s02-lab-a");
  const sealedTwo = await post("s02-lab-a", "seal", {choice: 0, why: "adding up is what a total is for"});
  const steppedTwo = await post("s02-lab-a", "step", {step: "attempt"});
  check("L-GATE-04", "(setup) session 2's lab reached its tasks", sealedTwo.status === 200 && steppedTwo.status === 200,
    `seal ${sealedTwo.status} ${JSON.stringify(sealedTwo.data).slice(0, 80)} / step ${steppedTwo.status} ${JSON.stringify(steppedTwo.data).slice(0, 80)}`);
  await open("/session/s02-lab-a");
  const bridge = await js(`${PAGE}
    const card = document.querySelector('.study-body .bridge');
    if (!card) return {missing: true};
    const tasks = document.querySelector('.study-body .lad');
    return {
      text: card.innerText,
      tables: card.querySelectorAll('.b-tr').length,
      beforeTasks: !!tasks && !!(card.compareDocumentPosition(tasks) & Node.DOCUMENT_POSITION_FOLLOWING),
      wide: Math.round(rect(card).w),
      column: Math.round(rect(document.querySelector('.study-body')).w),
    };`);
  // Asserted as the shape, not the lab's own spelling: the bridge teaches
  // `for <item> in <collection>` and a string-key subscript. That it does so
  // on data which is not the lab's is the validator's job — it runs the
  // part's `reference_card_bans` over the file, which is the right place for
  // it; restating it here matched the prose that names what it bridges to.
  const taughtShape = /for\s+\w+\s+in\s+\w+\s*:/.test(bridge.text ?? "") && /\[["']\w+["']\]/.test(bridge.text ?? "");
  check("L-AUTH-20", "session 2 teaches the loop over a collection itself", !bridge.missing && taughtShape, JSON.stringify(bridge).slice(0, 120));
  check("L-AUTH-20", "the bridge shows both loops, turn by turn", bridge.tables === 2, `${bridge.tables} tables`);
  check("L-AUTH-20", "the bridge is read before the tasks, not after", bridge.beforeTasks === true);
  check("L-UI-07", "the bridge stays inside the column", bridge.wide <= bridge.column, `${bridge.wide} in ${bridge.column}`);
  // SMOKE_SHOT is for a human looking at the bridge, not for the run.
  if (process.env.SMOKE_SHOT) {
    await js(`document.querySelector('.bridge').scrollIntoView({block: 'start'}); await new Promise(r => setTimeout(r, 200));`);
    const top = await send("Page.captureScreenshot", {format: "png"});
    await writeFile(process.env.SMOKE_SHOT, Buffer.from(top.data, "base64"));
    await js(`scrollBy(0, 760); await new Promise(r => setTimeout(r, 200));`);
    const rest = await send("Page.captureScreenshot", {format: "png"});
    await writeFile(process.env.SMOKE_SHOT.replace(/\.png$/, "-2.png"), Buffer.from(rest.data, "base64"));
  }

const EXPECTED_AT_LEAST = 144;
if (results.length < EXPECTED_AT_LEAST) check("smoke", `at least ${EXPECTED_AT_LEAST} checks ran`, false, `${results.length} ran`);
const failed = results.filter(result => !result.pass);
for (const result of failed) console.error(`FAIL  ${result.lesson}  ${result.name}${result.detail ? `  [${result.detail}]` : ""}`);
console.log(`smoke-ui: ${results.length - failed.length} of ${results.length} interface checks pass${failed.length ? "" : " (desktop, 1280px; Chrome headless)"}.`);
socket.close();
process.exit(failed.length ? 1 : 0);
