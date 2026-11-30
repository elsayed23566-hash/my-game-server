// season-payout.js — run-once league season payout, for GitHub Actions.
// Same logic as season-job.js but runs once and exits (no timer).
// The schedule lives in .github/workflows/season-payout.yml.
//
// Needs the secret FIREBASE_SERVICE_ACCOUNT (the whole key JSON) in:
// repo Settings > Secrets and variables > Actions.

const admin = require("firebase-admin");

// ----- season clock (must match the game) -----
// ANCHOR = the start of season 1, in unix seconds. TODO: set the real value when the league ships.
const SEASON_ANCHOR = 0;          // MUST EQUAL the game's SEASON_ANCHOR constant
const LEAGUE_SECS = 7 * 86400;    // 1 week league (his rule)
const REST_SECS = 1 * 86400;      // 1 rest day between leagues (his rule)
const CYCLE_SECS = LEAGUE_SECS + REST_SECS;

// Which season the unix time t is in. Seasons start at 1.
function seasonAt(t) {
  if (SEASON_ANCHOR <= 0 || t < SEASON_ANCHOR) return 0;
  return Math.floor((t - SEASON_ANCHOR) / CYCLE_SECS) + 1;
}

// Prizes in gold, players only, his table. Rank 1..10; after 10 nothing.
const PRIZES = [150, 130, 110, 90, 70, 50, 30, 20, 10, 5];

async function main() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    console.error("FIREBASE_SERVICE_ACCOUNT is not set");
    process.exit(1);
  }
  const key = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT.replace(/"(?:[^"\\]|\\.)*"/g, (m) => m.replace(/\r?\n/g, "\\n")));
  admin.initializeApp({ credential: admin.credential.cert(key) });
  const db = admin.firestore();

  const now = Math.floor(Date.now() / 1000);
  const current = seasonAt(now);
  if (current < 1) {
    console.log("anchor not set or before season 1, nothing to do");
    return;
  }
  const metaRef = db.collection("league_meta").doc("state");
  const meta = await metaRef.get();
  const lastPaid = meta.exists && Number.isInteger(meta.data().last_paid) ? meta.data().last_paid : 0;

  // Pay every ended, unpaid season, oldest first. Safe to re-run:
  // reward docs are created once (id = uid_season); existing docs are never touched.
  for (let s = lastPaid + 1; s <= current - 1; s++) {
    const top = await db.collection("players_public")
      .orderBy("trophies", "desc")
      .limit(10)
      .get();
    let rank = 0;
    for (const doc of top.docs) {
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
    await metaRef.set({ last_paid: s, paid_at: now }, { merge: true });
    console.log("season " + s + " paid, " + rank + " rewards");
  }
  console.log("done");
}

main().catch((e) => {
  console.error("season-payout error:", e);
  process.exit(1);
});
