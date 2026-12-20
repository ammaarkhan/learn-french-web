/* français — SIR ladder vocabulary trainer.
   Scheduling is the ladder from ~/Desktop/projects/quran-translation, see ../ladder.md.
   No streaks, no points. The gaps list is the score. */

// ---------- constants ----------

// interval ladder in days. rung 0 = never passed. rung n -> RUNGS[n-1] days.
const RUNGS = [1, 3, 8, 18, 40, 90];
const MAX_RUNG = RUNGS.length;

// a word's output card unlocks once its input card reaches this rung
const MATURE_RUNG = 3;

/* A retired card. "Known" is a flag on the record, not a rung: the queue skips it, the chart
   gives it its own column past the ramp, and it never comes back (Ammaar's call, 2026-09-09).
   The far due date is a guard, so a stale cached build that ignores the flag still never
   draws it. Reversible by deleting the flag. */
const KNOWN_DUE = "2099-12-31";

/* Word intake. frequency-3000.json holds the 3,000 most frequent French lemmas
   (Lexique 3.83 + Wiktionary, see build_pool.py), ordered for teaching rather than by
   rank (see build_order.py). Words enter the ladder on a drip: INTAKE_PER_DAY of them
   per calendar day since INTAKE_START.

   Promotion is a pure function of the date, not a stored counter, so every device
   computes the same answer and there is nothing to merge or drift. The session cap
   below, not the promotion, is what keeps a day's work finite. */
const INTAKE_START = "2026-08-25";
const INTAKE_PER_DAY = 40;

/* A session takes every due review, but only this many cards never seen before.
   It is a cap per sitting, not per day: finish a session with words still waiting
   and the closing screen offers the next batch. The pace is a floor, not a ceiling. */
const NEW_PER_SESSION = 40;

/* The Duolingo practice-hub export was ingested on 2026-09-08: 439 words he had already been
   taught there went onto the ladder as met once, 40 a day to 2026-09-18, so they are checked
   rather than taught. While that runs, a session is reviews only, and the pool drip stands
   still instead of running 11 days ahead — it resumes on the day it left off. Both ends are
   dates, so nothing has to be switched back by hand. To go faster, "Add more" on the home
   page (addMore) brings the next batch forward rather than lifting the hold. */
const INTAKE_PAUSE_FROM = "2026-09-08";
const NEW_PAUSE_UNTIL = "2026-09-19";   // exclusive: the first day new words come back

const newPaused = () => todayISO() < NEW_PAUSE_UNTIL;
const newPerSession = () => (newPaused() ? 0 : NEW_PER_SESSION);

const DATA_REPO = "ammaarkhan/learn-french-data";
const API = `https://api.github.com/repos/${DATA_REPO}/contents`;
const LS = { token: "lf.token", prog: "lf.progress.v1", hours: "lf.hours.v1" };

/* On localhost the app keeps progress in this browser only: no token, no network, same app.
   Anywhere else it reads and writes progress.json in the private data repo, so every device
   sees the same ladder. */
const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);

const PUSH_DEBOUNCE_MS = 2500;

const GRADES = [
  { key: "blank", name: "blank", gap: true },
  { key: "struggled", name: "struggled", gap: true },
  { key: "got", name: "got", gap: false },
  { key: "fluent", name: "fluent", gap: false },
];

// ---------- state ----------

const state = {
  words: [], // vocab.json words, then whatever the intake has promoted
  own: 0, // how many of state.words came from vocab.json
  pool: 0, // how many frequency words are promoted so far
  poolTotal: 0,
  duo: new Set(), // dedupe keys of every word on duolingo.tsv
  tiers: {}, // dedupe key -> tier, from priority.json
  groups: [], // [{slug, title}] in page order, from priority.json
  groupOf: {}, // dedupe key -> group slug
  rank: {}, // dedupe key -> place in the 300 most frequent verbs, from priority.json
  openGroups: new Set(), // groups expanded on the Words page
  openWeek: null, // the week whose hours are broken down, by its Monday
  token: localStorage.getItem(LS.token) || "",
  prog: null, // { data, sha, dirty }
  hours: null, // hours.json: minutes of French per week, read only
  sync: "idle",
  writeError: null,
  view: "today",
  session: null,
  reveal: false,
};

// ---------- dates ----------

const iso = (d) => d.toISOString().slice(0, 10);
const todayISO = () => iso(new Date());
const stamp = () => new Date().toISOString();

function addDays(d, n) {
  /* UTC like every day key: local arithmetic lands a day off around a clock change. */
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x;
}

function daysUntil(dateStr) {
  const a = new Date(todayISO() + "T00:00:00");
  const b = new Date(dateStr + "T00:00:00");
  return Math.round((b - a) / 86400000);
}

function whenText(dateStr) {
  const n = daysUntil(dateStr);
  if (n < 0) return `${-n}d overdue`;
  if (n === 0) return "today";
  if (n === 1) return "tomorrow";
  return `in ${n}d`;
}

function ivlText(days) {
  if (days >= 30) return `${Math.round(days / 30)}mo`;
  return `${days}d`;
}

// ---------- progress ----------

function emptyProgress() {
  return { version: 1, cards: {}, gaps: [], sessions: [], updatedAt: null };
}

const P = () => state.prog.data;

function loadProgLocal() {
  try {
    const raw = localStorage.getItem(LS.prog);
    if (raw) return JSON.parse(raw);
  } catch (e) {
    /* fall through to empty */
  }
  return null;
}

function saveProgLocal() {
  localStorage.setItem(LS.prog, JSON.stringify(state.prog));
}

/* Every mutation goes through here: persist locally at once, then push when the dust settles. */
let edits = 0; // counts saves, so a push can tell whether anything changed while it was in flight
function save() {
  edits += 1;
  state.prog.dirty = true;
  saveProgLocal();
  if (!LOCAL) schedulePush();
}

// ---------- github ----------

/* Encoded in chunks. Spreading the whole file into one fromCharCode call hits the engine's
   argument limit (about 124 KB in Chrome) and throws, which is how every push failed for a
   day once progress.json passed that size (2026-09-09). */
function b64encode(t) {
  const bytes = new TextEncoder().encode(t);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64decode = (t) =>
  new TextDecoder().decode(Uint8Array.from(atob(t.replace(/\n/g, "")), (c) => c.charCodeAt(0)));

/* A request that never answers must not hold up the ones behind it. */
const timeout = () => (window.AbortSignal && AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined);

function httpError(what, res) {
  const err = new Error(`${what} ${res.status}`);
  err.status = res.status;
  /* GitHub says 403 both for a bad key and for "slow down". Only the first is the key's fault. */
  err.limited =
    res.status === 429 ||
    (res.status === 403 && (!!res.headers.get("retry-after") || res.headers.get("x-ratelimit-remaining") === "0"));
  return err;
}

async function ghGet(file) {
  const res = await fetch(`${API}/${file}`, {
    signal: timeout(),
    headers: { Authorization: `Bearer ${state.token}`, Accept: "application/vnd.github+json" },
    cache: "no-store",
  });
  if (!res.ok) throw httpError(`GET ${file}`, res);
  const j = await res.json();
  return { data: JSON.parse(b64decode(j.content)), sha: j.sha };
}

async function ghPut(file, data, sha, message) {
  const body = { message, content: b64encode(JSON.stringify(data, null, 1)) };
  if (sha) body.sha = sha;
  const res = await fetch(`${API}/${file}`, {
    method: "PUT",
    signal: timeout(),
    headers: { Authorization: `Bearer ${state.token}`, Accept: "application/vnd.github+json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw httpError(`PUT ${file}`, res);
  return (await res.json()).content.sha;
}

// ---------- sync ----------

function setSync(status) {
  state.sync = status;
  const dot = document.getElementById("sync-dot");
  if (dot) {
    dot.className = "sync-dot " + status;
    dot.title = { idle: "synced", syncing: "syncing", offline: "offline", error: "not saving" }[status];
  }
}

const newer = (a, b) => {
  if (!a) return b;
  if (!b) return a;
  return (b.updatedAt || "") > (a.updatedAt || "") ? b : a;
};

/* Two devices reviewing the same day must not clobber each other: cards merge per id by
   updatedAt, gaps and sessions concatenate and dedupe. */
function mergeProgress(a, b) {
  const out = emptyProgress();
  const keys = new Set([...Object.keys(a.cards || {}), ...Object.keys(b.cards || {})]);
  for (const k of keys) out.cards[k] = newer((a.cards || {})[k], (b.cards || {})[k]);

  const dedupe = (arr, keyf) => {
    const seen = new Set();
    return arr.filter((x) => {
      const k = keyf(x);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  out.gaps = dedupe(
    [...(a.gaps || []), ...(b.gaps || [])].sort((x, y) => (y.at || "").localeCompare(x.at || "")),
    (x) => x.id + x.at
  );
  out.sessions = dedupe(
    [...(a.sessions || []), ...(b.sessions || [])].sort((x, y) =>
      (y.at || "").localeCompare(x.at || "")
    ),
    (x) => x.id || x.at
  ).slice(0, 200);
  /* Keep the later save time, or the home page reads "never" after every merge. */
  out.updatedAt = (a.updatedAt || "") > (b.updatedAt || "") ? a.updatedAt : b.updatedAt || null;
  return out;
}

/* Reads and writes take turns. Overlapping, a read that left before a save came back after it
   and put the old cards on screen again (2026-12-19). */
let turn = Promise.resolve();
const inTurn = (job) => (turn = turn.then(job, job));
const refreshRemote = () => inTurn(pullRemote);
const pushProgress = () => inTurn(pushNow);

const RETRY_MS = 20000;
let refreshTimer = null;

/* One-time repair. Until v43 a pass on a replay moved the card up, so a word missed and then got
   minutes later could rest up to 40 days. Those words were then missed 42% of the time, against
   10% for words that climbed on scheduled reviews (measured 2026-12-19). This puts them back on
   the rung the miss left them and makes them due. A card it has touched, or that has been
   answered since, no longer matches. Runs only on a fresh copy from the repo. */
const CLIMB_FIXED_AT = "2026-12-19T13:20:00Z"; // v43 live
function undoReplayClimbs() {
  const lastMiss = new Map();
  for (const g of P().gaps) if (g.at > (lastMiss.get(g.id) || "")) lastMiss.set(g.id, g.at);
  const t = todayISO();
  let n = 0;
  for (const [id, c] of Object.entries(P().cards)) {
    const climbed =
      !c.known && c.streak === 0 && c.lapses > 0 && c.rung >= 2 &&
      c.updatedAt < CLIMB_FIXED_AT && (lastMiss.get(id) || "") < c.updatedAt;
    if (!climbed) continue;
    P().cards[id] = { ...c, rung: c.rung >= 4 ? 3 : c.rung - 1, due: c.due < t ? c.due : t, updatedAt: stamp() };
    n += 1;
  }
  if (n) save();
  return n;
}

async function pullRemote() {
  clearTimeout(refreshTimer);
  if (LOCAL || !state.token) return;
  setSync("syncing");
  try {
    const pr = await ghGet("progress.json");
    if (state.prog && state.prog.dirty) {
      state.prog = { data: mergeProgress(state.prog.data, pr.data), sha: pr.sha, dirty: true };
      saveProgLocal();
      schedulePush(0);
    } else {
      state.prog = { data: pr.data, sha: pr.sha, dirty: false };
      saveProgLocal();
      setSync("idle");
    }
    undoReplayClimbs();
    /* Remote progress can name words this device had not promoted yet. Re-run
       promotion against the merged cards before painting, or they stay invisible
       until the next reload. */
    if (state.rawPool) {
      state.words = state.words.slice(0, state.own);   // must land before intake reads it
      state.words = state.words.concat(intake(state.rawPool));
    }
    trimSession();
    render();
  } catch (e) {
    if ((e.status === 401 || e.status === 403) && !e.limited) {
      setSync("error");
      state.token = "";
      localStorage.removeItem(LS.token);
      render("that key was not accepted. try again.");
    } else if (e.status === 404) {
      /* A fine-grained token returns 404, not 403, for a repo it cannot see. So this is either
         "progress.json does not exist yet" or "this key cannot see learn-french-data" and the
         app cannot tell them apart. Create it on first write and let a failed PUT say which. */
      state.prog = state.prog || { data: emptyProgress(), sha: null, dirty: true };
      state.prog.sha = null;
      state.prog.dirty = true;
      saveProgLocal();
      schedulePush(0);
      render();
    } else {
      setSync("offline");
      refreshTimer = setTimeout(refreshRemote, RETRY_MS);
    }
  }
}

let pushTimer = null;
function schedulePush(ms = PUSH_DEBOUNCE_MS) {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushProgress, ms);
}

/* The home page re-renders after a push settles so "last saved" and the error line are
   current; mid-session nothing is repainted, the dot alone reports. */
const repaintIfIdle = () => {
  if (!state.session || state.session.finished) render();
};

async function pushNow() {
  if (LOCAL || !state.token || !state.prog || !state.prog.dirty) return;
  clearTimeout(pushTimer);
  setSync("syncing");
  let wasSaved = state.prog.data.updatedAt;
  const put = async () => {
    const sent = edits;
    state.prog.data.updatedAt = stamp();
    state.prog.sha = await ghPut("progress.json", state.prog.data, state.prog.sha, `progress · ${stamp()}`);
    /* An answer given while this was in flight is not in it: stay dirty, its own push is coming. */
    state.prog.dirty = edits !== sent;
  };
  try {
    try {
      await put();
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      /* Another device saved first: take its cards in, then save both. */
      const remote = await ghGet("progress.json");
      state.prog.data.updatedAt = wasSaved;
      state.prog.data = mergeProgress(state.prog.data, remote.data);
      state.prog.sha = remote.sha;
      wasSaved = state.prog.data.updatedAt;
      if (trimSession()) render();
      await put();
    }
    saveProgLocal();
    if (state.prog.dirty) schedulePush();
    else setSync("idle");
    state.writeError = null;
    repaintIfIdle();
  } catch (e) {
    /* Not saved, so the save time must not say otherwise. */
    state.prog.data.updatedAt = wasSaved;
    saveProgLocal();
    const refused = !e.limited && [401, 403, 404, 422].includes(e.status);
    const network = e instanceof TypeError || e.name === "TimeoutError" || e.name === "AbortError";
    if (refused || (e.status === undefined && !network)) {
      /* Never treat these as offline. Offline retries forever, looks fine, and silently keeps
         every review in this one browser. Either the key was refused, or the app itself threw. */
      setSync("error");
      failWrite(e);
    } else {
      setSync("offline");
      schedulePush(RETRY_MS);
    }
  }
}

function failWrite(e) {
  state.writeError =
    e.status === 401 || e.status === 403 || e.status === 404
      ? "This key cannot write to learn-french-data. It needs that repo added to it with Contents: Read and write. Nothing is being saved beyond this browser until that is fixed."
      : `Could not save to the repo (${e.message || e}). Your work is still in this browser.`;
  render();
}

// ---------- intake ----------

/* How many frequency words are in play today. Pure function of the date: no counter,
   so two devices never disagree and a rebuilt pool cannot shift what you have seen. */
function intakeCount() {
  const days = -daysUntil(INTAKE_START); // days since the start, 0 on the first day
  if (days < 0) return 0;
  return (days + 1 - pausedDays()) * INTAKE_PER_DAY;
}

/* Whole days of the pause already elapsed. Subtracting them holds the promotion count still
   inside the window, so no day of the pool drip is skipped, only deferred. */
function pausedDays() {
  const t = todayISO();
  if (t <= INTAKE_PAUSE_FROM) return 0;
  const end = t < NEW_PAUSE_UNTIL ? t : NEW_PAUSE_UNTIL;
  return Math.round((Date.parse(end + "T00:00:00Z") - Date.parse(INTAKE_PAUSE_FROM + "T00:00:00Z")) / 86400000);
}

/* Two entries are the same word when they differ only by the oe ligature or a leading
   definite/possessive article: "soeur" (pool) and "sœur" (hand-added), "ma sœur" and "sœur".
   Indefinite articles are deliberately left alone — "un peu" is its own word, not a
   determiner in front of "peu", and folding it would hide "peu" from the curriculum. */
const dedupeKey = (s) =>
  s
    .toLowerCase()
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .replace(/^(le|la|les|mon|ma|mes|ton|ta|tes|son|sa|ses)\s+/, "");

/* ids are keyed on the word itself ("f-chien"), not on rank, so re-ranking the pool
   later cannot detach a card from its history. */
function intake(pool) {
  state.poolTotal = pool.length;
  const mine = new Set(state.words.map((w) => dedupeKey(w.fr)));
  const cards = P().cards;
  const taken = [];
  let promoted = 0;
  for (const p of pool) {
    if (mine.has(dedupeKey(p.fr))) continue; // already collected by hand
    const id = "f-" + p.fr;
    /* Under the promotion count, or already started. The second clause matters
       whenever the pool is re-ordered: a word he has reviewed must never drop out
       of rotation because the rebuild pushed its rank past today's intake. */
    const started = cards["r:" + id] || cards["p:" + id];
    if (promoted >= intakeCount() && !started) continue;
    if (promoted < intakeCount()) promoted += 1;
    taken.push({ id, fr: p.fr, pos: p.pos, en: p.en, ipa: p.ipa, note: p.note || "", ex: p.ex });
  }
  state.pool = taken.length;
  return taken;
}

// ---------- cards ----------
// id shape: "r:w001" input (fr -> en), "p:w001" output (en -> fr)

const parseId = (id) => ({ dir: id.slice(0, 1), wid: id.slice(2) });
/* Looked up by id through a map rebuilt whenever state.words is replaced: the tier sort calls
   this thousands of times per render, and a linear find made that quadratic. */
let byId = { words: null, map: null };
function wordOf(id) {
  if (byId.words !== state.words) byId = { words: state.words, map: new Map(state.words.map((w) => [w.id, w])) };
  return byId.map.get(parseId(id).wid);
}

function card(id) {
  return P().cards[id] || { rung: 0, due: todayISO(), reps: 0, lapses: 0 };
}

function wordIsMature(wid) {
  return card("r:" + wid).rung >= MATURE_RUNG;
}

const isKnown = (id) => !!card(id).known;
const wordIsKnown = (wid) => isKnown("r:" + wid);

/* Retire a word: both directions at once, or the output card would surface later on its
   own. Reps and lapses are kept, so the history survives an un-retire. */
function markKnown(wid) {
  for (const id of ["r:" + wid, "p:" + wid]) {
    P().cards[id] = { ...card(id), rung: MAX_RUNG, due: KNOWN_DUE, known: true, updatedAt: stamp() };
  }
  save();
}

/* Early stage: input only. Output unlocks at the maturity flip, which is
   what turns "one card type, fixed order" into "mixed types, shuffled". */
function activeIds() {
  const out = [];
  for (const w of state.words) {
    out.push("r:" + w.id);
    if (wordIsMature(w.id)) out.push("p:" + w.id);
  }
  return out;
}

/* Priority (Ammaar's call, 2026-11-26): words from the tutor's lessons first, then the 300 most
   frequent verbs, most common first (2026-12-16), then other verbs and
   nouns, then adjectives and the like. Phrases and small words (en fait, pour, ce) are parked:
   off the queue until he wants them back. Tiers come from priority.json, built by
   build_priority.py from lessons.txt and each word's part of speech. A word added since the
   last build counts as a lesson word if it is hand-added, core if it is a list word. */
const TIER = { lesson: 0, verbs: 0.5, core: 1, more: 2, later: 3 };
function tierOf(id) {
  const w = wordOf(id);
  if (!w) return TIER.core;
  const t = state.tiers[dedupeKey(w.fr)];
  if (t !== undefined) return t;
  return w.id.startsWith("f-") ? TIER.core : TIER.lesson;
}
const isParked = (id) => tierOf(id) === TIER.later;
function rankOf(id) {
  const w = wordOf(id);
  return (tierOf(id) === TIER.verbs && w && state.rank[dedupeKey(w.fr)]) || 0;
}
const byTier = (ids) => ids.slice().sort((a, b) => tierOf(a) - tierOf(b) || rankOf(a) - rankOf(b)); // stable

function dueIds() {
  const t = todayISO();
  return activeIds().filter((id) => !isKnown(id) && !isParked(id) && card(id).due <= t);
}

/* Parked cards that would otherwise be due today, for the home page. */
function parkedDue() {
  const t = todayISO();
  return activeIds().filter((id) => !isKnown(id) && isParked(id) && !isFresh(id) && card(id).due <= t).length;
}

/* A card counts as seen once it has been answered or retired. Words the drip has released
   but never shown stay out of the chart and the totals until they come up. */
const seen = (id) => card(id).reps > 0 || isKnown(id);
const seenIds = () => activeIds().filter(seen);

/* Where the words come from, three sources, each with done and to go.
   Duolingo words are checked (seeded as met once, so done means answered since);
   own words and list words are met (shown at least once). */
/* The Duolingo list, duolingo.tsv: every word Duolingo has taught him, one per line with its
   Duolingo gloss. A word is Duolingo's when its dedupe key is on the list, whichever file
   its card lives in. A `# skip:` line names words whose list entry is an unrelated homograph. */
function parseDuolingo(text) {
  const keys = new Set();
  const skip = new Set();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const m = line.match(/^#\s*skip:\s*(.+)$/);
      if (m) m[1].split(",").forEach((w) => skip.add(dedupeKey(w)));
      continue;
    }
    keys.add(dedupeKey(line.split("\t")[0]));
  }
  for (const k of skip) keys.delete(k);
  return keys;
}
const isDuo = (fr) => state.duo.has(dedupeKey(fr));

function sources() {
  const met = (w) => seen("r:" + w.id);
  const hand = state.words.slice(0, state.own);
  const pool = state.rawPool || [];
  const handKeys = new Set(hand.map((w) => dedupeKey(w.fr)));
  /* Duolingo is every listed word that has a card, in vocab.json or the pool. A word in both
     counts as Duolingo's. Cards seeded from the export (src "duolingo") arrived as met once,
     so they count as checked only once answered again. */
  const duoHand = hand.filter((w) => isDuo(w.fr));
  const duoPool = pool.filter((p) => isDuo(p.fr) && !handKeys.has(dedupeKey(p.fr)));
  const duoDone =
    duoHand.filter((w) => isKnown("r:" + w.id) || card("r:" + w.id).reps > (w.src === "duolingo" ? 1 : 0)).length +
    duoPool.filter((p) => seen("r:f-" + p.fr)).length;
  const own = hand.filter((w) => !isDuo(w.fr));
  /* The list is the whole top 3,000. A list word he collected by hand counts as met through
     its hand card, so the total stays the list and nothing is counted twice. */
  const handMet = new Set(hand.filter(met).map((w) => dedupeKey(w.fr)));
  const listTotal = pool.length;
  const listMet =
    state.words.slice(state.own).filter(met).length +
    pool.filter((p) => handMet.has(dedupeKey(p.fr))).length;
  return [
    { name: "Duolingo", total: duoHand.length + duoPool.length, done: duoDone, verb: "checked" },
    { name: "Your own words", total: own.length, done: own.filter(met).length, verb: "met" },
    { name: "Top 3,000 list", total: listTotal, done: listMet, verb: "met" },
  ];
}

function anyMature() {
  return state.words.some((w) => wordIsMature(w.id));
}

// ---------- grading ----------

function rungAfter(rung, g) {
  if (g === "blank") return 0;
  if (g === "struggled") return Math.max(1, rung);
  if (g === "got") return Math.min(MAX_RUNG, rung + 1);
  if (g === "fluent") return Math.min(MAX_RUNG, rung + (rung >= MATURE_RUNG ? 2 : 1));
  return rung;
}

const daysForRung = (rung) => (rung === 0 ? 1 : RUNGS[rung - 1]);

/* A pass on a replay is practice: the rung and the due date stay where the miss left them
   (Ammaar's call, 2026-12-19). It used to climb, and weak words ended up resting longer than
   before the miss. Another miss on the replay is still graded as a miss. */
const isMiss = (g) => g === "blank" || g === "struggled";
const holds = (g, replay) => replay && !isMiss(g);

function previewDays(id, g, replay = false) {
  if (holds(g, replay)) return Math.max(1, daysUntil(card(id).due));
  return daysForRung(rungAfter(card(id).rung, g));
}

/* `streak` counts scheduled passes since the card was last missed. The same-session requeue
   pass does not count: it is minutes later and proves nothing. Two in a row closes the card's
   gaps (Ammaar's rule, 2026-09-09). */
const GAP_CLOSES_AT = 2;

function grade(id, g, requeue = false) {
  const c = { ...card(id) };
  c.reps += 1;
  const missed = isMiss(g);
  if (missed) c.lapses += 1;
  if (!holds(g, requeue)) {
    c.rung = rungAfter(c.rung, g);
    c.due = iso(addDays(new Date(), daysForRung(c.rung)));
  }
  if (missed) c.streak = 0;
  else if (!requeue) c.streak = (c.streak || 0) + 1;
  c.updatedAt = stamp();
  P().cards[id] = c;

  if (missed) {
    const w = wordOf(id);
    P().gaps.unshift({ id, fr: w.fr, en: w.en, dir: parseId(id).dir, grade: g, at: stamp() });
  }
  pruneGaps();
  save();
}

// ---------- gaps ----------

/* A gap is open while its card has not yet passed GAP_CLOSES_AT scheduled reviews in a row.
   Nothing is stored on the gap itself: open/closed is read off the card, so two devices
   cannot disagree about it and a later miss reopens the old entries along with the new one. */
const gapOpen = (g) => !isKnown(g.id) && (card(g.id).streak || 0) < GAP_CLOSES_AT;

/* One row per card: the latest miss, and how many times it has been missed. Parked words are left
   out: they are never asked, so their gaps could never close (his call, 2026-12-20). */
function openGaps() {
  const rows = new Map();
  for (const g of P().gaps) {
    if (!gapOpen(g) || !wordOf(g.id) || isParked(g.id)) continue;
    const r = rows.get(g.id);
    if (r) r.n += 1;
    else rows.set(g.id, { ...g, fr: wordOf(g.id).fr, en: wordOf(g.id).en, n: 1 }); // today's gloss, not the one stored with the miss
  }
  return [...rows.values()];
}

/* Missed, and not answered since: the sitting was left before the card came back round. Read
   off the timestamps, nothing stored: grade() stamps the card and then the gap, and any later
   answer moves the card's stamp past the gap's. So it holds across reloads and devices.
   Latest day first, and inside a day the order the sitting would have replayed them in. */
function missedIds() {
  const last = new Map();
  for (const g of P().gaps) if (g.at > (last.get(g.id) || "")) last.set(g.id, g.at);
  return [...last.keys()]
    .filter((id) => P().cards[id] && last.get(id) >= (card(id).updatedAt || "") && wordOf(id) && !isKnown(id) && !isParked(id))
    .sort((a, b) => {
      const x = last.get(a), y = last.get(b);
      return y.slice(0, 10).localeCompare(x.slice(0, 10)) || x.localeCompare(y);
    });
}

/* Closed gaps are history: kept ninety days, then dropped so the file stays small. */
function pruneGaps() {
  const cutoff = iso(addDays(new Date(), -90));
  P().gaps = P().gaps.filter((g) => gapOpen(g) || g.at.slice(0, 10) >= cutoff);
}

// ---------- session ----------

function shuffle(a) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [x[i], x[j]] = [x[j], x[i]];
  }
  return x;
}

const isFresh = (id) => card(id).reps === 0;

/* Reviews are never capped: a card that is due is due, and letting them pile up is
   how a ladder rots. New cards are capped, so the day's work stays finite no matter
   how far the intake has run ahead. Hand-collected words enter before pool words. */
function todaysQueue() {
  /* Misses an earlier sitting never replayed lead the queue, due or not (2026-12-19). */
  const missed = missedIds();
  const again = new Set(missed);
  const due = byTier(dueIds()).filter((id) => !again.has(id));
  /* New words before the english-to-french card of a word already known one way, so a
     lesson's new words are not crowded out of the cap. The top verbs count as new words here:
     they come before the english-to-french cards of lesson words too (2026-12-16). */
  const lane = (id) => (id[0] === "r" && tierOf(id) <= TIER.verbs ? -1 : tierOf(id));
  const fresh = due
    .filter((id) => isFresh(id) && !invited(id))
    .sort((a, b) => lane(a) - lane(b) || (a[0] === "r" ? 0 : 1) - (b[0] === "r" ? 0 : 1))
    .slice(0, newPerSession());
  return missed.concat(due.filter((id) => !isFresh(id) || invited(id)), fresh);
}

/* A never-shown card that already has a record was asked for with "Add more", so it goes
   through regardless of the new-word cap or hold. The drip's own cards have no record. */
const invited = (id) => isFresh(id) && !!P().cards[id];

/* "Add more": bring the day forward by hand. First the cards resting at the one-day step
   that are not due yet, earliest date first (the seeded Duolingo checks live there); then
   words never shown, hand words first, then the list in teaching order, past the drip if
   need be. Writes through save(), so it syncs like a grade. */
const ADD_MORE = 40;
function addMore() {
  const t = todayISO();
  let left = ADD_MORE;
  const again = new Set(missedIds()); // already at the front of the queue
  const early = activeIds()
    .filter((id) => !again.has(id) && !isKnown(id) && !isParked(id) && !isFresh(id) && card(id).rung <= 1 && card(id).due > t)
    .sort((a, b) => tierOf(a) - tierOf(b) || card(a).due.localeCompare(card(b).due));
  for (const id of early.slice(0, left)) P().cards[id] = { ...card(id), due: t, updatedAt: stamp() };
  left -= Math.min(left, early.length);
  if (left > 0) {
    const mine = new Set(state.words.map((w) => dedupeKey(w.fr)));
    const unseen = byTier(
      activeIds()
        .filter((id) => id.startsWith("r:") && isFresh(id) && !invited(id))
        .concat((state.rawPool || []).filter((p) => !mine.has(dedupeKey(p.fr))).map((p) => "r:f-" + p.fr))
        .filter((id, i, all) => !isParked(id) && all.indexOf(id) === i)
    );
    for (const id of unseen.slice(0, left))
      P().cards[id] = { rung: 0, due: t, reps: 0, lapses: 0, streak: 0, updatedAt: stamp() };
  }
  save();
  if (state.rawPool) {
    state.words = state.words.slice(0, state.own);   // must land before intake reads it
    state.words = state.words.concat(intake(state.rawPool));
  }
  render();
}

/* Early stage keeps a fixed order and one card type; once any word has matured the
   queue mixes order and type. Volume, order, type: the three SIR variables. The shuffle stays
   inside each tier, so lesson words always come first and stopping early skips the least
   useful cards. Unreplayed misses go ahead of all of it, unshuffled. */
function buildQueue() {
  const ids = todaysQueue();
  if (!anyMature()) return ids;
  const again = new Set(missedIds());
  const out = ids.filter((id) => again.has(id));
  const rest = ids.filter((id) => !again.has(id));
  for (const t of [TIER.lesson, TIER.verbs, TIER.core, TIER.more]) out.push(...shuffle(rest.filter((id) => tierOf(id) === t)));
  return out;
}

/* Misses do not wait for the end of a long sitting. Once this many are requeued they are
   replayed there and then, ahead of the rest, and the sitting picks up where it was
   (Ammaar's call, 2026-12-19). `round` is how many of that batch are left; a card missed again
   inside the round joins the back of the requeue, for the next round or the end. */
const REPLAY_AT = 25;

/* Drop cards from the requeue without losing count of the round in progress. */
function keepRequeue(keep) {
  const s = state.session;
  s.round = s.requeue.slice(0, s.round).filter(keep).length;
  s.requeue = s.requeue.filter(keep);
}

function startSession(queue = buildQueue(), practice = false) {
  if (!queue.length) return;
  state.session = {
    queue,
    requeue: [],
    round: 0,
    notice: null, // "replay" before a round, "back" after it
    replayed: 0,
    total: queue.length,
    done: 0,
    gaps: 0,
    started: todayISO(),
    sid: stamp() + ":" + Math.random().toString(36).slice(2, 8),
    practice,
  };
  state.reveal = false;
  go("review");
}

/* Practice: the open gaps as a session of their own, same cards, same grades, same requeue
   loop, but nothing is written. Rungs, due dates, streaks and the gaps list are untouched, so
   it is extra reps, never a shortcut to closing a gap. */
function startPractice() {
  startSession(shuffle(openGaps().map((g) => g.id)), true);
}

function currentId() {
  const s = state.session;
  if (!s) return null;
  return (s.round ? null : s.queue[0]) || s.requeue[0] || null;
}

function advance() {
  const s = state.session;
  if (s.round) {
    s.requeue.shift();
    s.round -= 1;
  } else if (s.queue.length) s.queue.shift();
  else s.requeue.shift();
  state.reveal = false;
}

/* Progress from another device landed while a sitting was open: drop the cards it has already
   answered, so a tab left open does not ask them again and overwrite the newer answer.
   Returns true if the sitting changed. */
function trimSession() {
  const s = state.session;
  if (!s || s.finished || s.practice) return false;
  const was = currentId();
  const size = s.queue.length + s.requeue.length;
  const t = todayISO();
  const missed = new Set(missedIds());
  s.queue = s.queue.filter((id) => wordOf(id) && !isKnown(id) && (missed.has(id) || card(id).due <= t));
  keepRequeue((id) => missed.has(id));
  if (!s.round && s.notice === "replay") s.notice = null;
  if (currentId() !== was) state.reveal = false;
  if (!currentId()) state.session = s.done ? { ...s, finished: true } : null;
  return s.queue.length + s.requeue.length !== size;
}

/* Is the card on screen a replay of a miss? Either the sitting is down to its requeue, or the
   miss was carried over from an unfinished sitting and its due date has not come yet. */
function onReplay() {
  const id = currentId();
  return state.session.round > 0 || !state.session.queue.length || (card(id).due > todayISO() && missedIds().includes(id));
}

function answered(g) {
  const s = state.session;
  const id = currentId();
  if (!id) return;
  const replay = onReplay();
  const inRound = s.round > 0;
  if (!s.practice) grade(id, g, replay);
  s.done += 1;
  const missed = isMiss(g);
  if (missed) s.gaps += 1;
  else if (!replay) s.climbed = true;
  if (!s.practice) logSession();

  /* Gap-filling loop: a miss goes to the back of the replays, and the session does not close
     until it is passed. Off the front first: a card missed on its replay used to be dropped. */
  advance();
  if (missed && !s.requeue.includes(id)) s.requeue.push(id);
  if (inRound) {
    if (!s.round && s.queue.length) s.notice = "back";
  } else if (missed && s.queue.length && s.requeue.length >= REPLAY_AT) {
    s.round = s.replayed = s.requeue.length;
    s.notice = "replay";
  }
  if (!currentId()) return endSession();
  render();
}

/* "I know this": retire the word mid-session. Not a grade and not a rep, so the session
   count is untouched; the card and its partner leave the queue and the requeue loop. */
function retired() {
  const s = state.session;
  const id = currentId();
  if (!id) return;
  const { wid } = parseId(id);
  markKnown(wid);
  const gone = (x) => parseId(x).wid === wid;
  s.queue = s.queue.filter((x) => !gone(x));
  const inRound = s.round > 0;
  keepRequeue((x) => !gone(x));
  if (inRound && !s.round && s.queue.length) s.notice = "back";
  s.total = Math.max(s.done, s.total - 1);
  state.reveal = false;
  if (!currentId()) return endSession();
  render();
}

/* Upsert keyed on the session's own id, called after every card: a sitting abandoned
   halfway still counts, and rewriting the entry in place is what stops it counting twice.
   Two devices on one day keep separate ids, so the day's chart sums them. */
function logSession() {
  const s = state.session;
  if (!s) return;
  const rec = { id: s.sid, date: s.started, reps: s.done, gaps: s.gaps, at: stamp() };
  const list = P().sessions;
  const i = list.findIndex((x) => x.id === s.sid);
  if (i >= 0) list[i] = rec;
  else list.unshift(rec);
  P().sessions = list.slice(0, 200);
  save();
}

function endSession() {
  const s = state.session;
  if (!s.practice && s.done) logSession();
  state.session = { ...s, finished: true };
  render();
}

// ---------- render ----------

const esc = (t) =>
  String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function go(view) {
  state.view = view;
  if (state.session && state.session.finished) state.session = null;
  render();
}

/* Lit ticks step through the ramp, so the climb itself is the colour. */
function ladderHTML(rung, big) {
  return `<span class="ladder${big ? " ladder-lg" : ""}" aria-label="rung ${rung} of ${MAX_RUNG}">${RUNGS.map(
    (_, i) =>
      i < rung
        ? `<span class="tick lit" style="background:var(--r${i + 1})"></span>`
        : `<span class="tick"></span>`
  ).join("")}</span>`;
}

// ---------- speech ----------

/* Every browser ships a French voice, so hearing a card costs no files and no
   network. This replaced the IPA line on the card: it was notation Ammaar could
   not read (his call, 2026-08-27), sitting exactly where the audio belongs.
   Synthetic, so liaison and rhythm are flatter than a real speaker. */

const MUTE = "lf.mute";
let frVoice = null;

function pickVoice() {
  if (!("speechSynthesis" in window)) return null;
  const vs = speechSynthesis.getVoices();
  if (!vs.length) return null;      // Chrome populates these asynchronously
  /* macOS ships a pile of character voices — Eddy, Grandma, Rocko — and they all
     render as "Eddy (French (France))". The real system voices (Thomas, Jacques,
     Amélie) carry no bracket, so that is the whole test. Local beats network:
     it is instant and works on a plane. */
  const plain = (v) => !v.name.includes("(");
  const fr = vs.filter((v) => v.lang === "fr-FR");
  frVoice =
    fr.find((v) => plain(v) && v.localService) ||
    fr.find(plain) ||
    fr.find((v) => v.localService) ||
    fr[0] ||
    vs.find((v) => (v.lang || "").toLowerCase().startsWith("fr")) ||
    null;
  return frVoice;
}

if ("speechSynthesis" in window) {
  pickVoice();
  speechSynthesis.addEventListener("voiceschanged", pickVoice);
}

const canSpeak = () => "speechSynthesis" in window;
const muted = () => localStorage.getItem(MUTE) === "1";

function speak(text) {
  if (!text || !canSpeak()) return;
  try {
    speechSynthesis.cancel();       // a fast grader must not stack utterances
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "fr-FR";
    if (frVoice || pickVoice()) u.voice = frVoice;
    u.rate = 0.92;                  // just under natural: this is a model to copy
    speechSynthesis.speak(u);
  } catch (e) {
    /* speech is a nicety. It must never take a review down with it. */
  }
}

// the sentence if the card has one, else the bare word
const sayable = (w) => (w && w.ex ? w.ex.fr : w && w.fr) || "";

const SPEAKER = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.6L12 5.6v12.8L7.6 14.5H4z"/>` +
  `<path d="M15.4 9.1a4 4 0 0 1 0 5.8M18 6.6a7.5 7.5 0 0 1 0 10.8" fill="none"/></svg>`;

const sayButton = (extra) =>
  canSpeak() ? `<button class="say${extra || ""}" data-say aria-label="hear it">${SPEAKER}</button>` : "";

// ---------- charts ----------

const TARGET = "2027-01-15"; // placeholder until the exam is booked (2026-12-19)

/* The three places words come from, each as done over total. */
function chartSources() {
  const rows = sources()
    .map((r) => {
      const pct = r.total ? Math.round((r.done / r.total) * 100) : 0;
      const left = r.total - r.done;
      const n = (x) => x.toLocaleString("en-GB");
      const note = left ? `${n(r.done)} ${r.verb} · ${n(left)} to go` : `all ${r.verb}`;
      return `<div class="src-row">
        <span class="src-name">${esc(r.name)}</span>
        <span class="src-total meta">${r.total.toLocaleString("en-GB")}</span>
        <span class="src-bar"><span class="src-fill" style="width:${pct}%"></span></span>
        <span class="src-note meta">${esc(note)}</span>
      </div>`;
    })
    .join("");
  return `<div class="chart-block">
    <div class="chart-head">
      <h2 class="chart-title">Where your words come from</h2>
      <span class="meta">${newPaused() ? "duolingo first" : `up to ${NEW_PER_SESSION} new a sitting`}</span>
    </div>
    <div class="sources">${rows}</div>
  </div>`;
}

/* When progress last reached the repo. On localhost there is no repo. */
function lastSaved() {
  if (LOCAL) return "local";
  const at = state.prog && state.prog.data.updatedAt;
  if (!at) return "never";
  const d = new Date(at);
  const today = iso(d) === todayISO();
  return today
    ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/* How many cards sit on each rung, 1 through 6, then a last bucket for retired cards.
   A card at rung 0 comes back in a day, so it is counted with rung 1: no "new" column
   (Ammaar, 2026-09-09). Mass moving right is the progress. */
const KNOWN_COL = MAX_RUNG;   // index in counts: rungs 1..6 sit at 0..5

function rungCounts() {
  const counts = Array(KNOWN_COL + 1).fill(0);
  for (const id of seenIds()) counts[isKnown(id) ? KNOWN_COL : Math.max(1, card(id).rung) - 1] += 1;
  return counts;
}

function chartRungs() {
  const counts = rungCounts();
  const max = Math.max(...counts, 1);
  const labels = [...RUNGS.map((d) => ivlText(d)), "known"];

  const cols = counts
    .map((n, i) => {
      const h = n ? Math.max(6, Math.round((n / max) * 112)) : 2;
      // known sits past the end of the ramp, so it wears the ink, not a violet
      const fill = i === KNOWN_COL ? "var(--ink)" : `var(--r${i + 1})`;
      const tip = `${n} ${n === 1 ? "card" : "cards"} · ${
        i === KNOWN_COL ? "retired, never comes back" : "every " + labels[i]
      }`;
      return `<div class="rung-col" data-tip="${esc(tip)}">
        <span class="rung-n${n ? " has" : ""}">${n || ""}</span>
        <span class="rung-bar" style="height:${h}px;background:${n ? fill : "var(--rule)"}"></span>
      </div>`;
    })
    .join("");

  return `<div class="chart-block">
    <div class="chart-head">
      <h2 class="chart-title">Where your words sit</h2>
      <span class="meta">colour tracks the interval</span>
    </div>
    <p class="chart-note">Every card you have answered, by how long it rests before it comes back.
      Right is better. The last column is words you retired.</p>
    <div class="rungs">${cols}</div>
    <div class="rung-axis">${labels.map((l) => `<span class="rung-lbl">${l}</span>`).join("")}</div>
  </div>`;
}

/* The last five weeks as a calendar, one square a day, Monday first, with the number of cards
   written in it (Ammaar, 2026-12-20: the old strip of 56 thin bars was hard to read). Steps are
   fixed, so one huge day does not wash out the rest. Consistency, without counting a streak. */
const WEEKS = 5;
const dayDepth = (n) => (!n ? 0 : n < 50 ? 1 : n < 150 ? 2 : 3);

function chartActivity() {
  const byDay = {};
  for (const ses of P().sessions) if (ses.reps) byDay[ses.date] = (byDay[ses.date] || 0) + ses.reps;

  /* Day keys are UTC throughout (iso/todayISO are UTC), so step and label in UTC too. */
  const DAY = 86400000;
  const todayMs = Date.parse(todayISO() + "T00:00:00Z");
  const monday = todayMs - ((new Date(todayMs).getUTCDay() + 6) % 7) * DAY;
  const show = (ms, opts) => new Date(ms).toLocaleDateString("en-GB", { timeZone: "UTC", ...opts });

  let cells = `<span></span>` + [..."MTWTFSS"].map((d) => `<span class="cal-lbl">${d}</span>`).join("");
  for (let w = WEEKS - 1; w >= 0; w--) {
    const start = monday - w * 7 * DAY;
    cells += `<span class="cal-lbl cal-week">${show(start, { day: "numeric", month: "short" })}</span>`;
    for (let d = 0; d < 7; d++) {
      const ms = start + d * DAY;
      if (ms > todayMs) {
        cells += `<span></span>`;
        continue;
      }
      const n = byDay[iso(new Date(ms))] || 0;
      const tip = `${show(ms, { weekday: "short", day: "numeric", month: "short" })} · ${
        n ? `${n} ${n === 1 ? "card" : "cards"}` : "no cards"
      }`;
      cells += `<span class="day d${dayDepth(n)}${ms === todayMs ? " today" : ""}" data-tip="${tip}">${n || ""}</span>`;
    }
  }

  const keys = Object.keys(byDay).sort();
  const since = keys.length ? ` since ${show(Date.parse(keys[0] + "T00:00:00Z"), { month: "long" })}` : "";
  return `<div class="chart-block">
    <div class="chart-head">
      <h2 class="chart-title">Every day you turned up</h2>
      <span class="meta">${keys.length} ${keys.length === 1 ? "day" : "days"}${since}</span>
    </div>
    <p class="chart-note">The last five weeks. The number is how many cards you did that day. Darker means more.</p>
    <div class="cal">${cells}</div>
  </div>`;
}

/* Time on French, week by week, newest first (Ammaar, 2026-12-20). hours.json is written on his Mac by
   data/hours.py; the app only reads it. Weeks in a row with nothing in them share one line. */
function chartHours() {
  const weeks = (state.hours && state.hours.weeks) || [];
  if (!weeks.length) return "";
  const DAY = 86400000;
  const show = (ms) => new Date(ms).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
  const ms = (w) => Date.parse(w.start + "T00:00:00Z");
  const all = (w) => w.learn + w.setup;
  const hrs = (min) => (min / 60).toFixed(1);
  const clock = (min) => [min >= 60 ? `${Math.floor(min / 60)} h` : "", min % 60 ? `${min % 60} min` : ""].filter(Boolean).join(" ");
  const max = Math.max(...weeks.map(all), 1);
  const rows = [];
  for (let i = weeks.length - 1; i >= 0; i--) {
    const w = weeks[i];
    if (!all(w) && i < weeks.length - 1) {
      let j = i;
      while (j > 0 && !all(weeks[j - 1])) j -= 1;
      rows.push(`<p class="hr-none">${show(ms(weeks[j]))} to ${show(ms(w) + 6 * DAY)}: nothing logged</p>`);
      i = j;
      continue;
    }
    const bar = (min, cls) => (min ? `<span class="${cls}" style="width:${((min / max) * 100).toFixed(1)}%"></span>` : "");
    const parts = w.parts || []; // a copy saved before 12-20 has none
    const open = parts.length > 0 && state.openWeek === w.start;
    rows.push(`<button class="hr-row" data-week="${esc(w.start)}" aria-expanded="${open}"${parts.length ? "" : " disabled"}>
      <span class="cal-lbl cal-week">${show(ms(w))}</span>
      <span class="hr-bar">${bar(w.learn, "hr-learn")}${bar(w.setup, "hr-setup")}</span>
      <span class="hr-n">${hrs(all(w))} h</span>
      <span class="hr-more" aria-hidden="true">${parts.length ? (open ? "–" : "+") : ""}</span>
    </button>`);
    if (open) {
      rows.push(`<div class="hr-parts">
        <p class="hr-span">${show(ms(w))} to ${show(ms(w) + 6 * DAY)}</p>
        ${parts
          .map(
            (p) => `<p class="hr-part"><span><span class="hr-key ${p.setup ? "hr-setup" : "hr-learn"}"></span>${esc(p.name)}</span>
          <span class="hr-n">${clock(p.min)}</span></p>`
          )
          .join("")}
      </div>`);
    }
  }
  const total = Math.round(weeks.reduce((a, w) => a + all(w), 0) / 60);
  return `<div class="chart-block">
    <div class="chart-head">
      <h2 class="chart-title">Time on French</h2>
      <span class="meta">${total} hours since August</span>
    </div>
    <p class="chart-note">Week by week, this week first. Tap a week to see what it was made of.<br>
      <span class="hr-lbl"><span class="hr-key hr-learn"></span>Learning</span>
      <span class="hr-lbl"><span class="hr-key hr-setup"></span>Videos and setup</span></p>
    <div class="hours">${rows.join("")}</div>
  </div>`;
}

/* Never touches the sync dot: if the hours cannot be read, the last copy stays on screen. */
async function loadHours() {
  if (LOCAL || !state.token) return;
  try {
    const { data } = await ghGet("hours.json");
    if (!data || !Array.isArray(data.weeks)) return;
    const changed = JSON.stringify(data) !== JSON.stringify(state.hours);
    state.hours = data;
    localStorage.setItem(LS.hours, JSON.stringify(data));
    if (changed && state.view === "today") render();
  } catch (e) {
    /* offline, or no hours.json yet */
  }
}

function viewToday() {
  const due = todaysQueue().length;
  const missed = missedIds().length;
  const open = openGaps().length;
  const live = state.session && !state.session.finished;

  if (!state.words.length) {
    return `<div class="page">
      <h1 class="page-title">No words yet</h1>
      <p class="lede">Add words from the terminal, then reload.</p>
      <p class="hint"><code>python3 add.py "le chien = the dog"</code></p>
    </div>`;
  }

  const mature = state.words.filter((w) => wordIsMature(w.id)).length;
  const daysLeft = daysUntil(TARGET);

  return `<div class="page">
    <div class="chart-head" style="padding-bottom:0">
      <p class="meta">${esc(new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }))}</p>
      <p class="deadline">${daysLeft} ${daysLeft === 1 ? "day" : "days"} to NCLC 7</p>
    </div>
    <div class="count">
      <span class="count-n">${due}</span>
      <span class="meta">${due === 1 ? "card due" : "cards due"}</span>
    </div>
    <p class="lede">${due ? `About ${Math.max(1, Math.round((due * 12) / 60))} min.` : "Nothing due."}</p>
    ${
      live
        ? `<button class="start" data-go="review">Resume review</button>
           <p class="hint">${state.session.queue.length + state.session.requeue.length} cards still open in this session${
             state.session.requeue.length ? `, ${state.session.requeue.length} requeued` : ""
           }.</p>`
        : `<div class="starts">
             <button class="start" data-start ${due ? "" : "disabled"}>${due ? "Begin review" : "Nothing to review"}</button>
             <button class="start ghost" data-more>Add ${ADD_MORE} more</button>
           </div>
           <p class="hint">Add more brings forward the next ${ADD_MORE} cards resting at one day, then words not shown yet.</p>`
    }
    <p class="hint">${
      missed ? `${missed} missed ${missed === 1 ? "card" : "cards"} first, then lesson words` : "Lesson words first"
    }, then verbs and nouns.${
      parkedDue() ? ` ${parkedDue()} cards of phrases and small words are parked for later.` : ""
    }</p>

    ${chartSources()}
    ${chartActivity()}
    ${chartHours()}
    ${chartRungs()}

    <div class="stats">
      <div>
        <div class="stat-n">${esc(lastSaved())}</div>
        <div class="stat-l meta">last saved</div>
      </div>
      <div>
        <div class="stat-n is-deep">${mature}</div>
        <div class="stat-l meta">${mature === 1 ? "word unlocked both ways" : "words unlocked both ways"}</div>
      </div>
      <div>
        <div class="stat-n${open ? " is-gap" : ""}">${open}</div>
        <div class="stat-l meta">${open === 1 ? "open gap" : "open gaps"}</div>
      </div>
    </div>
  </div>`;
}

function viewReview() {
  const s = state.session;
  if (!s) return viewToday();

  if (s.finished && s.practice) {
    return `<div class="page">
      <h1 class="page-title">Practice closed</h1>
      <div class="summary-block">
        <div class="summary-n">${s.done}</div>
        <p class="meta">${s.done === 1 ? "card answered" : "cards answered"}</p>
      </div>
      <div class="summary-block">
        <div class="summary-n${s.gaps ? " is-gap" : ""}">${s.gaps}</div>
        <p class="meta">${s.gaps === 1 ? "miss" : "misses"}</p>
      </div>
      <p class="lede">Practice only: nothing moved on the ladder. A gap closes when its card
        passes its next ${GAP_CLOSES_AT} scheduled reviews in a row.</p>
      <button class="start" data-go="gaps">Back to gaps</button>
    </div>`;
  }

  if (s.finished) {
    const more = todaysQueue().length;
    return `<div class="page">
      <h1 class="page-title">Session closed</h1>
      <div class="summary-block">
        <div class="summary-n">${s.done}</div>
        <p class="meta">${s.done === 1 ? "card answered" : "cards answered"}</p>
      </div>
      <div class="summary-block">
        <div class="summary-n${s.gaps ? " is-gap" : ""}">${s.gaps}</div>
        <p class="meta">${s.gaps === 1 ? "gap found" : "gaps found"}</p>
      </div>
      <p class="lede">${
        s.gaps
          ? "Every gap came back before the session closed. They are logged under gaps."
          : s.climbed
          ? "Nothing missed. Those cards moved up the ladder."
          : "Nothing missed."
      }</p>
      ${
        more
          ? `<button class="start" data-start>Another ${more} ${more === 1 ? "card" : "cards"}</button>
             <p class="hint">The daily pace is a floor. Keep going as long as you want to.</p>
             <button class="start ghost" data-go="today">Back to today</button>`
          : `<button class="start" data-go="today">Back to today</button>`
      }
    </div>`;
  }

  if (s.notice === "replay") {
    return `<div class="page">
      <h1 class="page-title">${s.round} missed words are waiting</h1>
      <p class="lede">They come now, ahead of the other cards, while you still remember seeing them.
        After that the review picks up where it was.</p>
      <button class="start" data-ok>Replay the ${s.round}</button>
      <p class="hint">${s.queue.length} ${s.queue.length === 1 ? "card" : "cards"} left after these.</p>
    </div>`;
  }
  if (s.notice === "back") {
    const again = s.requeue.length;
    return `<div class="page">
      <h1 class="page-title">Replay done</h1>
      <p class="lede">${s.replayed} replayed${again ? `, ${again} missed again and coming back later` : ""}.
        ${s.queue.length} ${s.queue.length === 1 ? "card" : "cards"} left in this review.</p>
      <button class="start" data-ok>Keep going</button>
      <button class="start ghost" data-go="today">Stop here</button>
    </div>`;
  }

  const id = currentId();
  const w = wordOf(id);
  const { dir } = parseId(id);
  const c = card(id);
  const left = s.queue.length + s.requeue.length;

  const label = (s.practice ? "practice · " : "") + (dir === "r" ? "input · french to english" : "output · english to french");
  const ex = w.ex;

  /* Input shows the pronunciation with the french prompt: it is a cue for saying
     the word, not the answer. Output hides it until reveal, where it belongs to
     the french the card was asking for. */
  const glossLine = `<p class="gloss"><span class="gloss-fr">${esc(w.fr)}</span>${
    w.pos ? `<span class="gloss-pos">${esc(w.pos)}</span>` : ""
  }<span class="gloss-en">${esc(w.en)}</span></p>`;

  /* The card is the sentence, not the word. A bare gloss is unlearnable for the
     words that dominate the early list — "de", "ça", "y" have no stable English
     translation to memorise, only a use. The target is marked rather than blanked
     so the sentence still reads as French while the eye knows where to land. */
  const marked = ex
    ? esc(ex.fr.slice(0, ex.hl[0])) +
      `<b class="target">${esc(ex.fr.slice(ex.hl[0], ex.hl[1]))}</b>` +
      esc(ex.fr.slice(ex.hl[1]))
    : "";

  let prompt, sub, slot;
  if (dir === "r") {
    prompt = ex ? `<h1 class="phrase">${marked}</h1>` : `<h1 class="headword">${esc(w.fr)}</h1>`;
    sub = `${w.pos && !ex ? `<p class="pos">${esc(w.pos)}</p>` : ""}${sayButton()}`;
    slot = state.reveal
      ? ex
        ? `<div><p class="phrase-en">${esc(ex.en)}</p>${glossLine}</div>`
        : `<div><p class="definition">${esc(w.en)}</p></div>`
      : `<span class="slot-rule"></span>`;
  } else {
    prompt = `<h1 class="headword">${esc(w.en)}</h1>`;
    sub = ex ? `<p class="phrase-en cue">${esc(ex.en)}</p>` : "";
    slot = state.reveal
      ? `<div>${ex ? `<p class="phrase">${marked}</p>` : `<p class="definition">${esc(w.fr)}</p>`}${sayButton()}</div>`
      : `<span class="slot-rule"></span>`;
  }

  const replay = !s.practice && onReplay();
  const controls = state.reveal
    ? `<div class="grades${s.practice ? " practice" : ""}">${GRADES.map((g) => {
        // the interval wears the colour the card is about to become
        const next = holds(g.key, replay) ? c.rung : rungAfter(c.rung, g.key);
        const tint = g.gap ? "var(--gap)" : `var(--r${next})`;
        return `<button class="grade${g.gap ? " is-gap" : ""}" data-grade="${g.key}">
          <span class="grade-name">${g.name}</span>
          <span class="grade-ivl">${ivlText(previewDays(id, g.key, replay))}</span>
          <span class="grade-chip" style="background:${tint}"></span>
        </button>`;
      }).join("")}</div>
      <button class="retire" data-retire>I know this, retire it</button>
      <p class="meta dim keys">1 &nbsp;2 &nbsp;3 &nbsp;4 to grade &nbsp;·&nbsp; 5 retires</p>`
    : `<button class="reveal" data-reveal>Reveal</button>
       <p class="meta dim keys">space to reveal</p>`;

  return `<div class="review">
    <div class="progress">
      ${ladderHTML(c.rung)}
      <span class="meta">${
        s.round ? `replay · ${s.round} to go` : `${left} left${s.requeue.length ? ` · ${s.requeue.length} requeued` : ""}`
      }</span>
    </div>
    <div class="entry">
      <p class="direction">${label}</p>
      ${prompt}
      ${sub}
      <div class="slot">${slot}</div>
      ${state.reveal && w.note ? `<p class="note">${esc(w.note)}</p>` : ""}
    </div>
    ${controls}
  </div>`;
}

function viewGate(msg) {
  return `<div class="page gate">
    <h1 class="page-title">français</h1>
    <p class="lede">Vocabulary on a spaced ladder. This device needs the key to reach your progress.</p>
    ${msg ? `<p class="gate-msg">${esc(msg)}</p>` : ""}
    <label class="meta" for="gate-token">key</label>
    <input type="password" id="gate-token" placeholder="github_pat_…" autocomplete="off" />
    <button class="start" id="gate-go">Unlock</button>
    <p class="hint">A fine-grained GitHub token with <code>Contents: Read and write</code> on
    <code>learn-french-data</code>. It is stored in this browser only.</p>
  </div>`;
}

function viewGaps() {
  const gaps = openGaps();
  return `<div class="page">
    <h1 class="page-title">Gaps</h1>
    <p class="lede">Every word you drew a blank on or struggled with and have not yet put right.
      This is the score. There is no other one. A gap closes once its card passes its next
      ${GAP_CLOSES_AT} scheduled reviews in a row.</p>
    ${
      gaps.length
        ? `<button class="start" data-practice>Practise these ${gaps.length}</button>
           <p class="hint">Same cards, same grades, nothing written: the ladder does not move.</p>`
        : ""
    }
    ${
      gaps.length
        ? gaps
            .map(
              (g) => `<div class="row">
        <span class="row-main"><span class="gap-word">${esc(g.fr)}</span> <span class="row-en">${esc(g.en)}</span></span>
        <span class="row-side meta">${g.dir === "p" ? "en→fr · " : ""}${esc(g.grade)} · ${esc(g.at.slice(0, 10))}${
          g.n > 1 ? ` · ×${g.n}` : ""
        }</span>
      </div>`
            )
            .join("")
        : `<p class="empty">No open gaps.</p>`
    }
  </div>`;
}

/* The Words page: every word in one group (his call, 2026-11-26). Lessons first, then Asking
   questions, then topics, Miscellaneous, and the parked phrases last. Groups come from
   priority.json (build_priority.py); a word added since the last build sits in its lesson
   group if lessons.txt names it, else Miscellaneous. Rows are built only for open groups:
   there are 3,700 words. */
function wordRow(w) {
  const r = card("r:" + w.id);
  const known = wordIsKnown(w.id);
  const met = seen("r:" + w.id);
  const side = known
    ? "known"
    : !met
    ? "not yet"
    : isParked("r:" + w.id)
    ? "parked"
    : whenText(r.due) + (wordIsMature(w.id) ? " · both ways" : "");
  return `<div class="row${met ? "" : " row-unseen"}">
    <span class="row-main"><span class="row-fr">${esc(w.fr)}</span>${
      w.ipa ? ` <span class="row-ipa">${esc(w.ipa)}</span>` : ""
    } <span class="row-en">${esc(w.en)}</span></span>
    <span class="row-side">
      ${ladderHTML(r.rung, true)}
      <div class="meta dim" style="margin-top:5px">${esc(side)}</div>
    </span>
  </div>`;
}

/* One thin bar per group: how its words sit on the ladder, known first, then the ramp from
   the top rung down, then the words not met yet. Marks wear the ramp, text does not. */
function groupBar(ws) {
  const n = Array(MAX_RUNG + 2).fill(0); // [known, r6..r1, unseen]
  for (const w of ws) {
    const id = "r:" + w.id;
    if (isKnown(id)) n[0] += 1;
    else if (!seen(id)) n[MAX_RUNG + 1] += 1;
    else n[MAX_RUNG + 1 - Math.max(1, card(id).rung)] += 1;
  }
  const colour = (i) => (i === 0 ? "var(--ink)" : i === MAX_RUNG + 1 ? "var(--rule)" : `var(--r${MAX_RUNG + 1 - i})`);
  return `<span class="group-bar">${n
    .map((c, i) => (c ? `<span style="flex:${c};background:${colour(i)}"></span>` : ""))
    .join("")}</span>`;
}

function viewWords() {
  const slugs = new Set(state.groups.map((g) => g.slug));
  const buckets = new Map(state.groups.map((g) => [g.slug, []]));
  if (!buckets.has("misc")) buckets.set("misc", []);
  for (const w of state.words) {
    const g = state.groupOf[dedupeKey(w.fr)];
    buckets.get(slugs.has(g) ? g : "misc").push(w);
  }
  const groups = state.groups.length ? state.groups : [{ slug: "misc", title: "All words" }];

  const html = groups
    .map((g) => {
      const ws = buckets.get(g.slug) || [];
      if (!ws.length) return "";
      const met = ws.filter((w) => seen("r:" + w.id));
      const open = state.openGroups.has(g.slug);
      const rows = open ? met.concat(ws.filter((w) => !seen("r:" + w.id))).map(wordRow).join("") : "";
      return `<section class="group${open ? " open" : ""}">
        <button class="group-head" data-group="${esc(g.slug)}" aria-expanded="${open}">
          <span class="group-title">${esc(g.title)}</span>
          <span class="meta group-count">${met.length} of ${ws.length} met</span>
          ${groupBar(ws)}
        </button>
        ${open ? `<div class="group-rows">${rows}</div>` : ""}
      </section>`;
    })
    .join("");

  const shown = state.words.filter((w) => seen("r:" + w.id)).length;
  return `<div class="page">
    <h1 class="page-title">Words</h1>
    <p class="lede">${shown} words met so far, in groups: your lessons first, then topics. Tap a
    group to open it.</p>
    ${html || `<p class="empty">No words yet.</p>`}
    <p class="hint" style="margin-top:2rem">Add a word from the terminal: <code>python3 add.py "le chien = the dog"</code></p>
  </div>`;
}

function render(gateMsg) {
  const main = document.getElementById("main");
  const nav = document.querySelector(".tabs");
  const warn = document.getElementById("write-warning");

  const mute = document.getElementById("mute-btn");
  if (mute) {
    mute.hidden = !canSpeak();
    mute.classList.toggle("off", muted());
    mute.innerHTML = SPEAKER;
    // the button governs auto-play only: tapping the speaker on a card always speaks
    mute.title = muted() ? "speaks on reveal: off" : "speaks on reveal: on";
  }

  if (!LOCAL && !state.token) {
    nav.hidden = true;
    warn.hidden = true;
    main.innerHTML = viewGate(gateMsg);
    const go = () => {
      const t = document.getElementById("gate-token").value.trim();
      if (!t) return;
      state.token = t;
      localStorage.setItem(LS.token, t);
      render();
      refreshRemote();
      loadHours();
    };
    document.getElementById("gate-go").onclick = go;
    document.getElementById("gate-token").onkeydown = (e) => {
      if (e.key === "Enter") go();
    };
    return;
  }

  nav.hidden = false;
  warn.hidden = !state.writeError;
  warn.textContent = state.writeError || "";

  const views = { today: viewToday, review: viewReview, gaps: viewGaps, words: viewWords };
  main.innerHTML = (views[state.view] || viewToday)();
  document.querySelectorAll(".tabs button").forEach((b) => {
    b.classList.toggle("on", b.dataset.go === state.view || (state.view === "review" && b.dataset.go === "today"));
  });
  setSync(state.sync);
}

// ---------- tooltip ----------

function tipEl() {
  let el = document.getElementById("tip");
  if (!el) {
    el = document.createElement("div");
    el.id = "tip";
    document.body.appendChild(el);
  }
  return el;
}

document.addEventListener("mouseover", (e) => {
  const t = e.target.closest("[data-tip]");
  const el = tipEl();
  if (!t) return el.classList.remove("show");
  el.textContent = t.dataset.tip;
  const r = t.getBoundingClientRect();
  el.style.left = r.left + r.width / 2 + "px";
  el.style.top = r.top + "px";
  el.classList.add("show");
});

document.addEventListener("mouseout", (e) => {
  if (!e.relatedTarget || !e.relatedTarget.closest("[data-tip]")) {
    document.getElementById("tip")?.classList.remove("show");
  }
});

function dismissNotice() {
  state.session.notice = null;
  state.reveal = false;
  render();
}

/* Reveal is the moment the french is settled, so it is the moment to hear it.
   It always runs off a tap or a keypress, which is what iOS requires before it
   will let a page speak at all. */
function reveal() {
  state.reveal = true;
  render();
  if (!muted()) speak(sayable(wordOf(currentId())));
}

// ---------- events ----------

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-go], [data-start], [data-more], [data-practice], [data-reveal], [data-grade], [data-retire], [data-ok], [data-say], [data-mute], [data-group], [data-week]");
  if (!t) return;
  e.preventDefault();
  if (t.dataset.say !== undefined) return speak(sayable(wordOf(currentId())));
  if (t.dataset.mute !== undefined) {
    localStorage.setItem(MUTE, muted() ? "0" : "1");
    if (muted()) speechSynthesis.cancel();
    return render();
  }
  if (t.dataset.go) return go(t.dataset.go);
  if (t.dataset.group) {
    const g = t.dataset.group;
    state.openGroups.has(g) ? state.openGroups.delete(g) : state.openGroups.add(g);
    return render();
  }
  if (t.dataset.week) {
    const w = t.dataset.week;
    state.openWeek = state.openWeek === w ? null : w;
    render();
    return document.querySelector(`[data-week="${w}"]`)?.focus({ preventScroll: true });
  }
  if (t.dataset.ok !== undefined) return dismissNotice();
  if (t.dataset.start !== undefined) return startSession();
  if (t.dataset.more !== undefined) return addMore();
  if (t.dataset.practice !== undefined) return startPractice();
  if (t.dataset.reveal !== undefined) return reveal();
  if (t.dataset.grade) return answered(t.dataset.grade);
  if (t.dataset.retire !== undefined) return retired();
});

document.addEventListener("keydown", (e) => {
  if (state.view !== "review" || !state.session || state.session.finished) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return; // Cmd+1 switches tabs, it does not grade
  if (e.key === " " || e.key === "Enter") {
    e.preventDefault();
    if (state.session.notice) dismissNotice();
    else if (!state.reveal) reveal();
    return;
  }
  if (state.session.notice) return;
  if (state.reveal && ["1", "2", "3", "4"].includes(e.key)) {
    e.preventDefault();
    answered(GRADES[Number(e.key) - 1].key);
  }
  if (state.reveal && e.key === "5") {
    e.preventDefault();
    retired();
  }
});

// ---------- boot ----------

(async function boot() {
  const local = loadProgLocal();
  state.prog = local && local.data ? local : { data: local || emptyProgress(), sha: null, dirty: false };
  try {
    state.hours = JSON.parse(localStorage.getItem(LS.hours));
  } catch (e) {
    state.hours = null;
  }

  try {
    const res = await fetch("vocab.json?t=" + Date.now(), { cache: "no-store" });
    state.words = (await res.json()).words || [];
  } catch (e) {
    state.words = [];
  }
  state.own = state.words.length;

  try {
    const res = await fetch("duolingo.tsv?t=" + Date.now(), { cache: "no-store" });
    state.duo = parseDuolingo(await res.text());
  } catch (e) {
    state.duo = new Set(state.words.filter((w) => w.src === "duolingo").map((w) => dedupeKey(w.fr)));
  }

  try {
    const res = await fetch("priority.json?t=" + Date.now(), { cache: "no-store" });
    const pr = await res.json();
    state.tiers = pr.tiers || {};
    state.groups = pr.groups || [];
    state.groupOf = pr.group || {};
    state.rank = pr.rank || {};
  } catch (e) {
    /* no priority file: every word in play, as before */
  }

  try {
    const res = await fetch("frequency-3000.json?t=" + Date.now(), { cache: "no-store" });
    state.rawPool = (await res.json()).words || [];
    state.words = state.words.concat(intake(state.rawPool));
  } catch (e) {
    /* the app still works on vocab.json alone */
  }
  render();
  refreshRemote();
  loadHours();

  // another device may have reviewed since this tab was opened
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      loadHours();
      return refreshRemote();
    }
    /* Going away: the debounce timer may never fire on a locked phone, so save now. */
    if (state.prog && state.prog.dirty) pushProgress();
  });
  window.addEventListener("beforeunload", () => {
    if (state.prog && state.prog.dirty) pushProgress();
  });
})();
