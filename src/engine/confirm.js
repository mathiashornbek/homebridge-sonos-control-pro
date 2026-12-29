'use strict';

const { performance: perf } = require('node:perf_hooks');
const { classify } = require('../sonos/didl');
const { sourceKey } = require('../sonos/player');
const { t } = require('../i18n');

/**
 * Kom der lyd?
 *
 * `Play` svarer OK, så snart højttaleren har taget imod kommandoen — ikke når
 * den spiller. Fem morgener i september 2026 svarede højttaleren OK, stod i
 * TRANSITIONING i ti sekunder og gik så i STOPPED. Scenen meldte "færdig", og
 * der var helt stille i køkkenet.
 *
 * Derfor spørger scenen højttaleren bagefter. Spiller den ikke, indlæses kilden
 * forfra og prøves igen, med længere og længere pause imellem.
 */

const CONFIRM_TIMINGS = {
  /** Hvor ofte højttaleren spørges. */
  pollMs: 500,
  /** Hvor længe den må buffere, før forsøget er tabt. */
  settleMs: 15000,
  /** Pausen før hvert nyt forsøg. Antallet er også antallet af nye forsøg. */
  retryDelays: [1000, 5000, 15000],
  /** Så længe får husstanden til at fortælle om en ny gruppe, før den tjekkes. */
  regroupMs: 1500,
};

/** En statuslæsning må ikke selv koste flere sekunder. */
const GLANCE = { timeout: 1500, retry: false };

function abortable(error) {
  if (error?.aborted) throw error;
  return null;
}

/**
 * Er transporten på det, vi selv satte på?
 * En container spilles fra højttalerens egen kø, alt andet på sin egen adresse.
 */
function isOurs(player, item, uri) {
  const derived = classify(item.uri, item.upnpClass);
  const queued = !derived.isStream && (derived.isContainer || Boolean(item.isContainer));
  if (queued) return uri === `x-rincon-queue:${player.uuid}#0`;
  return uri === item.uri || sourceKey(uri) === sourceKey(item.uri);
}

/**
 * Vent på lyd.
 * @returns {Promise<'playing'|'silent'|'stuck'|'unreachable'|'halted'>}
 */
async function waitForSound(player, { timings, sleep, halted }) {
  const from = perf.now();
  let quiet = 0;
  let started = false;
  for (;;) {
    if (halted()) return 'halted';
    const info = await player.getTransportInfo(GLANCE).catch(abortable);
    if (info?.state === 'PLAYING') return 'playing';
    if (info?.state === 'TRANSITIONING') {
      started = true;
      quiet = 0;
    } else if (info) {
      // På pause *efter* at den var i gang: det gør en højttaler ikke selv.
      // Nogen har trykket pause i Sonos-appen, og så skal der være stille.
      if (started && info.state === 'PAUSED_PLAYBACK') return 'halted';
      // To læsninger i træk, så øjeblikket mellem Play og TRANSITIONING ikke
      // forveksles med en højttaler, der har givet op.
      quiet += 1;
      if (quiet >= 2) return 'silent';
    }
    if (perf.now() - from >= timings.settleMs) return info ? 'stuck' : 'unreachable';
    await sleep(timings.pollMs);
  }
}

/**
 * Sørg for at `item` rent faktisk spiller på `player`.
 *
 * Giver op uden at røre noget, hvis nogen i mellemtiden har trykket pause eller
 * sat noget andet på. En scene må aldrig slås med den, der står i rummet.
 *
 * @param {object} options
 * @param {import('../sonos/player').SonosPlayer} options.player
 * @param {object} options.item   Det, der skulle spilles.
 * @param {Error|null} [options.error] Sat, hvis starten allerede er slået fejl.
 * @param {number} options.halts  `player.commands.halts`, da der blev trykket play.
 * @param {(ms: number) => Promise<void>} options.sleep Afviser, når scenen afbrydes.
 * @param {(info: {message: string, delayMs: number}) => void} [options.onRetry]
 * @returns {Promise<{playing: boolean, attempts: number}>}
 * @throws når alle forsøg er brugt.
 */
async function confirmPlaying({ player, item, error = null, halts, timings, sleep, onRetry }) {
  const halted = () => player.commands.halts !== halts;
  const mediaUri = async () => (await player.getMediaInfo(GLANCE).catch(abortable))?.uri ?? null;

  let failure = error;
  // Slog starten fejl, står transporten stadig på det gamle. Det er ikke et
  // tegn på, at nogen har taget over.
  const before = failure ? await mediaUri() : null;

  for (let attempt = 0; ; attempt += 1) {
    if (!failure) {
      const outcome = await waitForSound(player, { timings, sleep, halted });
      if (outcome === 'playing') return { playing: true, attempts: attempt + 1 };
      if (outcome === 'halted') return { playing: false, attempts: attempt + 1 };
      failure = new Error(
        t(outcome === 'unreachable' ? 'error.confirmUnreachable' : 'error.neverPlayed', {
          title: item.title || item.uri,
          player: player.name,
        }),
      );
    }
    if (attempt >= timings.retryDelays.length) throw failure;

    const delayMs = timings.retryDelays[attempt];
    onRetry?.({ message: failure.message, delayMs });
    await sleep(delayMs);
    if (halted()) return { playing: false, attempts: attempt + 1 };

    const [info, uri] = await Promise.all([
      player.getTransportInfo(GLANCE).catch(abortable),
      mediaUri(),
    ]);
    const ours = Boolean(uri) && isOurs(player, item, uri);
    if (ours && info?.state === 'PLAYING') {
      // Den kom i gang af sig selv i ventetiden. Lad den være.
      return { playing: true, attempts: attempt + 1 };
    }
    if (uri && !ours && uri !== before) return { playing: false, attempts: attempt + 1 };

    try {
      // En station, transporten allerede er i gang med, afvises med 402. Stands
      // den først — men kun når det er vores egen, aldrig musik der spiller.
      if (ours && info && info.state !== 'STOPPED') await player.resetTransport().catch(abortable);
      await player.playItem(item, { fresh: true });
      failure = null;
    } catch (problem) {
      if (problem?.aborted) throw problem;
      failure = problem;
    }
  }
}

/**
 * Kom alle rum med i gruppen?
 *
 * Et rum kan svare OK på at slutte sig til og alligevel ikke være med — eller
 * afvise, fordi det var midt i noget andet. Husstanden spørges, og de rum, der
 * mangler, får ét forsøg mere.
 *
 * @returns {Promise<{rejoined: string[], missing: string[]}>}
 */
async function confirmGroup({ system, coordinator, members, halts, timings, sleep }) {
  const absent = async () => {
    await system.refreshTopology();
    // Er lederen selv flyttet, er det en anden gruppe nu. Rør den ikke.
    if (system.coordinatorFor(system.players.get(coordinator.uuid))?.uuid !== coordinator.uuid) return [];
    return members.filter((member) => {
      const known = system.players.get(member.uuid);
      return known && system.coordinatorFor(known)?.uuid !== coordinator.uuid;
    });
  };

  await sleep(timings.regroupMs);
  if ((await absent()).length === 0) return { rejoined: [], missing: [] };
  // En ny gruppe er et par sekunder om at rygtes. Spørg igen, før der handles.
  await sleep(timings.regroupMs);
  const late = await absent();
  if (late.length === 0 || coordinator.commands.halts !== halts) return { rejoined: [], missing: [] };

  const outcomes = await Promise.allSettled(
    late.map((member) =>
      member.joinGroup(coordinator.uuid).then(() => system.noteGrouping(member.uuid, coordinator.uuid)),
    ),
  );
  const names = (status) => late.filter((_, index) => outcomes[index].status === status).map((m) => m.name);
  return { rejoined: names('fulfilled'), missing: names('rejected') };
}

module.exports = { CONFIRM_TIMINGS, confirmPlaying, confirmGroup, waitForSound };
