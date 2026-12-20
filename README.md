# français

A flashcard site. Each card is a French sentence with one word marked. Reveal shows the English,
the gloss, and speaks the sentence. Grade it and the card comes back on a fixed ladder; anything
missed replays in the same sitting and goes on the gaps list.

Live at https://ammaarkhan.github.io/learn-french-web/, and that is the one to use: it syncs, so
the phone and the laptop share one ladder. Space reveals, 1 to 4 grades, 5 retires a word you
already own. The gaps tab lists what is still open and can run them as practice, which writes
nothing.

## How it works

The one place for the mechanics. `app.js` is the implementation; nothing here needs it. The
ladder, grades, gaps and retiring are specified in `../ladder.md` and not repeated.

1. **Words.** Three sources. Duolingo: every word on `duolingo.tsv`, his export, wherever its
   card lives; a word on that list is Duolingo's even if he also collected it or it is on the
   frequency list. His own words: the rest of `vocab.json`. The list: `frequency-3000.json`.

2. **Cards.** One French→English card per word from the start. The English→French card appears
   when the first card reaches rung 3. A card that has never been answered is due today at rung 0.
   In `progress.json` a card is `r:<word id>` or `p:<word id>`; hand words are `w001`..., list
   words `f-<word>`. Each record holds rung, due, reps, lapses, streak, updatedAt, known.

3. **The queue.** First, every card missed in an earlier sitting and not answered since, due or
   not, the latest day's misses first. Then every card due today or earlier (UTC), minus retired
   words. Reviews are never capped. Cards never answered come in on their own, at most 40 per
   sitting; that is a ceiling, since they are mixed into their tier and a sitting left early meets
   fewer. The two directions mix.

   **Priority** (his call, 2026-11-26). Every word has a tier in `priority.json`, and the queue
   runs them in order, shuffled only inside a tier, so stopping early skips the least useful cards:

   | Tier | Words |
   |---|---|
   | 0 | From the tutor's lessons |
   | 0.5 | The 300 most frequent verbs, most common first (`top-verbs.txt`, 2026-12-16) |
   | 1 | Other verbs and nouns |
   | 2 | Adjectives, numbers, meaningful adverbs |
   | 3 | Phrases and small words (*en fait*, *pour*, *ce*). Parked: never queued; the home page counts them |

   The 40 new places fill by tier, new words before a word's english-to-french card, and the top
   verbs before even the lesson words' english-to-french cards. A word added after the last build
   is tier 0 if hand-added, tier 1 if a list word.

   **Add 40 more**, on the home page, pulls the next 40 cards resting at the one-day step forward to
   today, earliest first; when that step is empty it invites words never shown, his own first, then
   the list. Press it as often as wanted.

4. **A sitting.** A missed card is asked again before the sitting ends, and again until it is
   passed (`../ladder.md`, Gaps). Once 25 are waiting (`REPLAY_AT`) they are replayed mid-sitting, with
   a message before and Keep going / Stop here after. Leave early and the missed cards lead the next
   sitting, on any device; the home page says how many. Nothing extra is stored: a card is waiting
   when its newest gap is as late as its last answer. Every grade saves to the browser at once and
   pushes 2.5 seconds later. Each sitting is one entry in the session log, rewritten as it goes, so
   one abandoned halfway still counts. Progress arriving from another device mid-sitting drops the
   cards that device has already answered.

5. **Sync.** Progress is `progress.json` in the private `learn-french-data` repo, read and
   written through the GitHub contents API with a fine-grained token (Contents: read and
   write) that each browser stores once. On open the browser shows its own copy, fetches the
   repo, and either merges and pushes (if it had unsaved work) or takes the repo copy. Merging
   is per card by timestamp, gaps and sessions by id. Reads and writes take turns, an answer given
   while a save is in flight goes out with the next one, and leaving the page saves at once. Every
   push is a commit, so `git log` in `data/` is the record of what reached the repo. On `localhost`
   nothing leaves the browser.

   The dot in the masthead: grey saved, pale violet syncing, hollow offline and retrying every
   20 seconds (also GitHub asking it to slow down), red not saving with the reason on the home page.
   While it is red or hollow, every review since lives in that browser only.

   The API returns files up to 1 MB; `progress.json` was 299 KB on 2026-12-20. When it nears the limit,
   drop the indent in all three writers (`app.js`, `mark_known.py`, `pull_forward.py`) together.

6. **The Words page** (2026-11-26). Every word in one group, closed until tapped: one group
   per tutor lesson (the `# LNN · Title` blocks of `lessons.txt`), Asking questions, 23 topics
   (People and family, Food and drink…), Miscellaneous, and last the parked phrases and small
   words. Each heading shows how many of its words he has met and a thin bar of where they sit
   on the ladder (known, then the ramp, then not yet met). Inside, met words first, then the
   rest dimmed. Groups come from `priority.json`; `build_priority.py` says which group wins
   when a word fits several. Topics live in `themes.json`, sorted once on 2026-11-26. Six of them are verb
   groups by meaning (giving, taking and keeping; thinking and knowing…), split out of Everyday
   actions on 2026-12-16 because grouping helps him learn them.

7. **The home page.** *Cards due*: missed cards waiting, plus reviews due, plus up to 40 cards
   never shown, so new words arrive without pressing Add 40 more. *Days to NCLC 7* counts to
   `TARGET` in `app.js`, 2027-01-15 until he books the exam. *Sources*: a Duolingo word counts as checked once answered; the 439
   seeded from the export (`src: "duolingo"`) arrived as met once, so those need a second
   answer. Own and list words count as met once answered at all. *Rung chart*:
   every answered card by its rung, rung 0 with 1d, retired words last. *Every day you turned up*: a calendar of
   the last five weeks, Monday first, above the rung chart (his call, 2026-12-20). The number is the cards answered
   that UTC day, from the session log, replays included; the shade steps at 50 and 150; today is outlined. The
   label counts every day since the first. *Time on French*: hours per week since 2026-08-17, this week first, learning
   apart from videos and setup; empty weeks in a row share a line. Tapping a week opens
   its breakdown by activity, one week at a time. Read from `hours.json` in the data repo, written by
   `hours.py` there; each browser keeps the last copy. *Last saved*: the last push that landed,
   from any device. *Words unlocked both ways*: words whose first card has reached rung 3, so the
   english-to-french card is in play. *Open gaps*: gap words whose card has not passed twice since, parked words left out because they are never asked (his call, 2026-12-20).

**"Why does it show N due?"** `python3 ../data/due.py` prints the number the home page should
show, new words included, by source and rung. A different number on screen means a device holds reviews the repo has not
seen: look at that device's dot.

## How to

**Add a word.** Pushes itself.

    python3 add.py "le chien = the dog"
    python3 add.py "la maison | n.f. | the house | note"

Add only what he asks for. Nouns take `le`/`la`; a vowel-initial noun goes bare (`histoire`).
A list word he has already reviewed must not be hand-added, or its history is orphaned: `add.py`
checks `../data/progress.json` and refuses, so `git pull` in `data/` first.

**Fix a gloss or sentence.** Edit `vocab.json`, or `frequency-3000.json` for an `f-` word. Tag a
hand-written gloss `en_src: "hand"` and a hand-written sentence `ex.src: "hand"`. Commit, push.
Wiktionary often leads with an obscure sense and the sentence picker matches any sense in the
gloss, so check the first sense and the sentence agree. Everyday sense first, a second only if useful
(his call, 2026-12-20). **No French in the gloss:** the english-to-french card shows it as the question. A reflexive
sense ends in `(se)`; phrases like *se lever = to get up* go in `note`, shown after the reveal.

**After a tutor lesson.** Add a `# LNN` block of its content words to `lessons.txt`, add
any card he wants that does not exist yet (`add.py`), run `python3 build_priority.py`, deploy.
A word added that is not a lesson word: give it a topic in `themes.json`
(slugs in `THEMES` in `build_priority.py`) before rebuilding, or it lands in Miscellaneous.
A word in the wrong group: move it in `themes.json` or `lessons.txt`. A word wrongly parked or kept: the `KEEP`, `PARK` or `NOT_LESSON` sets in `build_priority.py`.

**Unpark everything.** Delete `priority.json` and deploy: every word comes back into play.

**Retire words.** `python3 ../data/mark_known.py je tu "ça va"`

**More cards today.** The Add 40 more button on the home page. From the terminal,
`python3 ../data/pull_forward.py 80` does the first half of the same thing for Duolingo cards.

**Deploy.** Bump `?v=N` on both lines of `index.html`, commit, push, then curl the live URL for a
string from the change until it appears. Pages lags by a minute or so.

**Rebuild the list.** Needs `fra.txt` (36 MB, not checked in):

    curl -O https://www.manythings.org/anki/fra-eng.zip && unzip fra-eng.zip
    python3 build_pool.py Lexique383.tsv kaikki-fr.jsonl frequency-3000.json
    python3 build_order.py --dry-run     # then without the flag
    python3 fill_sentences.py --dry-run  # sentences for hand-added words only

## Files

| File | What |
|---|---|
| `index.html`, `app.js`, `styles.css` | The app. No build step. |
| `duolingo.tsv` | His Duolingo export, word and gloss per line. `# skip:` names homographs of unrelated list words |
| `vocab.json` | Hand-collected words, including the 439 seeded from Duolingo (`src: "duolingo"`) |
| `frequency-3000.json` | The list: 2,997 lemmas with gloss, IPA and a sentence, in teaching order |
| `add.py` | Adds a word, fills POS and IPA from `ipa.json.gz`, pushes |
| `lessons.txt` | Words from each tutor lesson, by lesson. Moves existing cards to tier 0 and into that lesson's group; adds none |
| `top-verbs.txt` | The 300 most frequent verbs in film speech, minus three vulgar ones, in order. Sets tier 0.5 |
| `themes.json` | Topic of every word outside the lessons and the parked set. A word not in it shows under Miscellaneous |
| `build_priority.py` | Writes `priority.json` (tiers and Words-page groups) from `lessons.txt`, `top-verbs.txt`, `themes.json` and part of speech. Overrides at its top |
| `curriculum.py`, `build_order.py` | The 34 situations and the teaching order |
| `build_pool.py`, `fill_sentences.py` | Build the list; attach sentences to hand words |

## Where the data comes from

| What | Source | Licence |
|---|---|---|
| Frequency, lemma, POS, gender, IPA | Lexique 3.83, http://www.lexique.org | CC BY-SA |
| English glosses | English Wiktionary via https://kaikki.org/dictionary/French/ | CC BY-SA 3.0 |
| Example sentences | Tatoeba, https://tatoeba.org, `fra-eng` export | CC BY 2.0 FR |

`frequency-3000.json` is a derivative of Lexique and Wiktionary and is redistributed under the
same terms. Every sentence carries `ex.src`: `tatoeba` is an unmodified pair verified against
`fra.txt`, `hand` was written for this project.
