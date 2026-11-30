// season-payout.js, d173-24 - run-once league season payout + BP reset, for GitHub Actions.
// Same logic as season-job.js but runs once and exits (no timer).
// The schedule lives in .github/workflows/season-payout.yml (every 3 hours).
//
// Needs the secret FIREBASE_SERVICE_ACCOUNT (the whole key JSON) in:
// repo Settings > Secrets and variables > Actions.

const admin = require("firebase-admin");

// ----- season clock (his rules) -----
const LEAGUE_SECS = 30 * 86400;   // 1 month season = fixed 30 days (his word 39632020; assumption: not a calendar month)
const REST_SECS = 1 * 86400;      // 1 rest day between leagues
const CYCLE_SECS = LEAGUE_SECS + REST_SECS;

// The season-1 anchor lives in Firestore (league_meta/state.anchor), not in code.
// On the first run ever the job sets anchor = now, so season 1 starts then.
// No hardcoded date anywhere.

// Which season the unix time t is in. Seasons start at 1.
function seasonAt(anchor, t) {
  if (!anchor || t < anchor) return 0;
  return Math.floor((t - anchor) / CYCLE_SECS) + 1;
}

// When season s stops counting BP (end of its 7 league days).
function seasonEnd(anchor, s) {
  return anchor + s * CYCLE_SECS - REST_SECS;
}

// ----- prizes, in GOLD (دهب) - his table, confirmed 39605684 + his screenshot 39607444 -----
// Rank 1..10 below; after rank 10 nothing. Clan season prizes: he never gave any - players only.
const PRIZES = [150, 130, 110, 90, 70, 50, 30, 20, 10, 5];

// Clan season prizes in gold, ranks 1-5 (his screenshot 39622346, confirmed 39624383).
// The prize is SPLIT EQUALLY among the clan's members, rounded DOWN to whole gold
// (his correction 39634692, confirmed 39637488).
// Clans are matched by clan NAME (players_public.clan has no clan id - known limitation).
// Ranked by sum of member trophies. After rank 5: nothing.
const CLAN_PRIZES = [500, 400, 300, 200, 200];

// d173-165b: BP back to 0 for every player, one season. Called after that season's payout.
async function resetAll(db, metaRef, s, now) {
    let done = 0;
    let lastDoc = null;
    for (;;) {
      let q = db.collection("players_public").orderBy("__name__").limit(400);
      if (lastDoc) q = q.startAfter(lastDoc);
      const page = await q.get();
      if (page.empty) break;
      const batch = db.batch();
      for (const doc of page.docs) {
        if ((doc.data().trophies || 0) !== 0) {
          batch.update(doc.ref, { trophies: 0 });
          done += 1;
        }
      }
      await batch.commit();
      lastDoc = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
    await metaRef.set({ last_reset: s, reset_at: now }, { merge: true });
    console.log("season " + s + " reset: " + done + " players back to 0 BP");
}

async function main() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    console.error("FIREBASE_SERVICE_ACCOUNT is not set");
    process.exit(1);
  }
  const key = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT.replace(/"(?:[^"\\]|\\.)*"/g, (m) => m.replace(/\r?\n/g, "\\n")));
  admin.initializeApp({ credential: admin.credential.cert(key) });
  const db = admin.firestore();

  const now = Math.floor(Date.now() / 1000);
  const metaRef = db.collection("league_meta").doc("state");
  let meta = await metaRef.get();

  // First run ever: start season 1 now. Nothing to pay yet.
  if (!meta.exists || !Number.isInteger(meta.data().anchor)) {
    await metaRef.set({ anchor: now, last_paid: 0, last_reset: 0 }, { merge: true });
    console.log("anchor initialized to " + now + " - season 1 starts now, nothing to pay");
    return;
  }

  const anchor = meta.data().anchor;
  const current = seasonAt(anchor, now);
  if (current < 1) {
    console.log("before season 1, nothing to do");
    return;
  }
  meta = await metaRef.get();
  const lastPaid = Number.isInteger(meta.data().last_paid) ? meta.data().last_paid : 0;
  const lastReset = Number.isInteger(meta.data().last_reset) ? meta.data().last_reset : 0;

  // Pay every ended, unpaid season, oldest first. Safe to re-run:
  // reward docs are created once (id = uid_season); existing docs are never touched.
  // FIX: a season is ended once its 30 league days are over (start of its rest day), not when the next season starts.
  const ended = Math.floor((now - anchor + REST_SECS) / CYCLE_SECS);
  let paidUpTo = lastPaid;
  const lateSeasons = {};
  const resetDone = {};
  for (let s = lastPaid + 1; s <= ended; s++) {
    // d173-165b: a season whose rest day already passed is paid LATE (his choice 40516071), once,
    // scored with the standings at payout time. Players/clans with 0 BP get nothing in a late payout.
    const late = now >= anchor + s * CYCLE_SECS;
    if (late) {
      console.log("season " + s + " paid LATE: rest window passed, scoring with current standings");
      lateSeasons[s] = true;
    }
    const top = await db.collection("players_public")
      .orderBy("trophies", "desc")
      .limit(10)
      .get();
    let rank = 0;
    for (const doc of top.docs) {
      if (late && !((doc.data().trophies || 0) > 0)) continue;
      rank += 1;
      const rewardRef = db.collection("league_rewards").doc(doc.id + "_" + s);
      try {
        await rewardRef.create({
          uid: doc.id,
          season: s,
          rank: rank,
          gold: PRIZES[rank - 1],
          collected: false,
          ts: now,
        });
      } catch (e) {
        // already exists: leave it alone (collected flag stays as the player left it)
      }
    }
    // clan prizes: rank clans by sum of member trophies, pay every member in full
    const all = await db.collection("players_public").get();
    const clans = {};   // name -> {bp, members:[uid]}
    for (const doc of all.docs) {
      const d = doc.data();
      const cn = (d.clan || "").trim();
      if (cn === "") continue;
      if (!clans[cn]) clans[cn] = { bp: 0, members: [] };
      clans[cn].bp += d.trophies || 0;
      clans[cn].members.push(doc.id);
    }
    const ranked = Object.keys(clans).sort((a, b) => clans[b].bp - clans[a].bp).slice(0, CLAN_PRIZES.length);
    for (let cr = 0; cr < ranked.length; cr++) {
      if (late && clans[ranked[cr]].bp <= 0) continue;
      const share = Math.floor(CLAN_PRIZES[cr] / clans[ranked[cr]].members.length);
      if (share < 1) continue;
      for (const muid of clans[ranked[cr]].members) {
        const crRef = db.collection("league_rewards").doc(muid + "_" + s + "_c");
        try {
          await crRef.create({
            uid: muid,
            season: s,
            rank: cr + 1,
            gold: share,
            clan: ranked[cr],
            kind: "clan",
            collected: false,
            ts: now,
          });
        } catch (e) {
          // already exists: leave it alone
        }
      }
    }
    console.log("season " + s + " clan prizes: " + ranked.length + " clans paid");
    await metaRef.set(late ? { last_paid: s, paid_at: now, late_paid: s } : { last_paid: s, paid_at: now }, { merge: true });
    paidUpTo = s;
    if (late) {   // late payout: reset right away so the next missed season is not scored with the same BP
      await resetAll(db, metaRef, s, now);
      resetDone[s] = true;
    }
    console.log("season " + s + " paid, " + rank + " gold rewards");
  }

  // BP reset (39582925): after payout, every player's trophies go back to 0.
  // One reset per season, and only while we are still inside that season's rest day.
  // The job runs every 3 hours so it always lands inside the window.
  // If the window already passed (server was down for over a day), we skip the reset
  // on purpose: players have already started earning BP in the new season.
  for (let s = lastReset + 1; s <= ended; s++) {
    if (resetDone[s]) continue;
    if (paidUpTo < s) break;   // FIX: never reset before that season is paid
    const resetDeadline = seasonEnd(anchor, s) + REST_SECS;
    if (now >= resetDeadline && !lateSeasons[s]) {
      console.log("season " + s + " reset skipped: rest window passed, new-season BP would be wiped");
      await metaRef.set({ last_reset: s }, { merge: true });
      continue;
    }
    // Page through ALL players, 400 writes per batch (Firestore limit is 500).
    await resetAll(db, metaRef, s, now);
  }
  console.log("done");
}

main().catch((e) => {
  console.error("season-payout error:", e);
  process.exit(1);
});
