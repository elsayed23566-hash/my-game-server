// season-job.js — league season closer for my-game-server.
// Runs inside the existing always-on server. No player needs to open the game.
//
// Setup once:
//   npm install firebase-admin
//   In Railway (my-game-server > Variables) add:
//     FIREBASE_SERVICE_ACCOUNT = the whole service-account JSON file content, as one line
//   In the server entry file (the one that starts the server) add one line:
//     require("./season-job").startSeasonJob();
//
// The service-account key is full admin on the Firebase project.
// Never paste it in code, git, or chat. Railway Variables only.

const admin = require("firebase-admin");

// ----- season clock (must match the game) -----
// Both this file and the game use the same anchor and lengths.
// ANCHOR = the start of season 1, in unix seconds. TODO: set the real value when the league ships.
const SEASON_ANCHOR = 0;          // MUST EQUAL the game's SEASON_ANCHOR constant
const LEAGUE_SECS = 7 * 86400;    // 1 week league (his rule)
const REST_SECS = 1 * 86400;      // 1 rest day between leagues (his rule)
const CYCLE_SECS = LEAGUE_SECS + REST_SECS;

// Which season the unix time t is in. Seasons start at 1.
// A season is "ended" once its 7 league days are over.
function seasonAt(t) {
  if (SEASON_ANCHOR <= 0 || t < SEASON_ANCHOR) return 0;
  return Math.floor((t - SEASON_ANCHOR) / CYCLE_SECS) + 1;
}

// Prizes in gold, players only, his table. Rank 1..10; after 10 nothing.
const PRIZES = [150, 130, 110, 90, 70, 50, 30, 20, 10, 5];

// Pay every ended, unpaid season. Safe to run many times:
// reward docs are created once (id = uid_season); existing docs are never touched.
async function payEndedSeasons(db) {
  const now = Math.floor(Date.now() / 1000);
  const current = seasonAt(now);
  if (current < 1) return;
  const metaRef = db.collection("league_meta").doc("state");
  const meta = await metaRef.get();
  const lastPaid = meta.exists && Number.isInteger(meta.data().last_paid) ? meta.data().last_paid : 0;

  // During the rest day or the next league, "current" is the live season.
  // Everything below it that is ended and unpaid gets paid, oldest first.
  for (let s = lastPaid + 1; s <= current - 1; s++) {
    const top = await db.collection("players_public")
      .orderBy("trophies", "desc")
      .limit(10)
      .get();
    let rank = 0;
    for (const doc of top.docs) {
      rank += 1;
      const uid = doc.id;
      const rewardRef = db.collection("league_rewards").doc(uid + "_" + s);
      try {
        await rewardRef.create({
          uid: uid,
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
}

function startSeasonJob() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    console.error("season-job: FIREBASE_SERVICE_ACCOUNT is not set, job not started");
    return;
  }
  const key = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (admin.apps.length === 0) {
    admin.initializeApp({ credential: admin.credential.cert(key) });
  }
  const db = admin.firestore();
  const tick = () => payEndedSeasons(db).catch((e) => console.error("season-job error:", e));
  tick();                                  // once at boot
  setInterval(tick, 30 * 60 * 1000);       // then every 30 minutes
  console.log("season-job started");
}

module.exports = { startSeasonJob };
