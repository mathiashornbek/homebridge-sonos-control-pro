'use strict';

const { performance: perf } = require('node:perf_hooks');
const { resolveTargets, describeTarget } = require('./targets');
const { classify } = require('../sonos/didl');
const { t, tFirst } = require('../i18n');

/**
 * The action catalogue.
 *
 * Every entry is both the implementation *and* the description the UI renders,
 * so adding a new action never means editing the front-end by hand.
 *
 *   category    key into `category.*`, grouping in the action picker
 *   targets     'multi' | 'single' | 'none'  — what the target picker offers
 *   params      field descriptors for the editor
 *   run         (ctx, step, players) => Promise<string>  returns a log summary
 *
 * No visible text lives here. Labels, help and placeholders are looked up by
 * convention when the catalogue is built, so the same definition renders in
 * whichever language the user picked:
 *
 *   label        action.<id>.label
 *   help         action.<id>.help          (optional)
 *   param label  action.<id>.<paramKey>    falling back to param.<paramKey>
 *   param help   action.<id>.<paramKey>Help
 *   placeholder  action.<id>.<paramKey>Placeholder
 */

/** The repeat modes, in the active language. */
function repeatModes() {
  return [
    { value: 'none', label: t('repeat.none') },
    { value: 'all', label: t('repeat.all') },
    { value: 'one', label: t('repeat.one') },
  ];
}

/**
 * Reduce a set of players to the coordinators that actually own their transport.
 *
 * Sonos slaves a grouped speaker's transport to its coordinator: sending Pause
 * to a follower answers "transition not available" and changes nothing. Asking
 * the coordinators instead is both correct and far fewer round trips — thirteen
 * grouped speakers become one request.
 *
 * @param {import('../sonos/system').SonosSystem} system
 * @param {import('../sonos/player').SonosPlayer[]} players
 */
function toCoordinators(system, players) {
  const seen = new Set();
  const out = [];
  for (const player of players) {
    const coordinator = inheritSignal(player, system.coordinatorFor(player) || player);
    if (seen.has(coordinator.uuid)) continue;
    seen.add(coordinator.uuid);
    out.push(coordinator);
  }
  return out;
}

/**
 * Carry a player's cancellation signal across to another player.
 *
 * `system.coordinatorFor()` hands back the raw player from the registry, which
 * has no signal attached. Without this, cancelling a scene stops the commands
 * aimed at the speakers it named but not the ones aimed at their group leader
 * — so an abandoned scene could still finish setting the music, and beat the
 * scene that replaced it.
 */
/**
 * Which snapshot drawer a step uses.
 *
 * The memory is shared across every scene, and the slot defaulted to the
 * literal string "default" — so a doorbell scene and an alarm scene, each left
 * on the default, silently wrote over one another and each restored the other's
 * rooms. Naming a slot explicitly is how you ask for that sharing, and it still
 * works. Leaving it blank now means "mine", which is what it looks like it
 * means.
 */
function snapshotSlot(ctx, step) {
  const explicit = String(step.params?.slot || '').trim();
  if (explicit) return explicit;
  return ctx.sceneId ? `default:${ctx.sceneId}` : 'default';
}

/**
 * A stopwatch that a clock correction cannot move.
 * @returns {() => number} milliseconds since this was called.
 */
function monotonic() {
  const from = perf.now();
  return () => perf.now() - from;
}

function inheritSignal(source, target) {
  if (!target || !source?._signal || target === source) return target;
  return target.withSignal(source._signal);
}

/**
 * The player that should receive a "play this" command for a given room.
 *
 * Picking a grouped room in the Sonos app and starting something plays it for
 * the whole group; this keeps that behaviour rather than silently tearing the
 * group apart.
 */
function playbackTarget(system, player) {
  if (!player) return player;
  return inheritSignal(player, system.coordinatorFor(player) || player);
}

/**
 * Run a job over many players, a few at a time.
 *
 * Every grouping change makes Sonos broadcast a new topology to the whole
 * household, so firing eleven of them into the same instant means the players
 * spend their time gossiping instead of answering us. A modest cap keeps the
 * wall-clock the same and the network calm.
 *
 * @param {Array} items
 * @param {(item: any) => Promise<any>} worker
 * @param {number} limit
 */
async function inBatches(items, worker, limit = 6) {
  const results = [];
  for (let index = 0; index < items.length; index += limit) {
    const batch = items.slice(index, index + limit);
    results.push(...(await Promise.allSettled(batch.map(worker))));
  }
  return results;
}

/** Run the same operation on many players at once, tolerating individual failures. */
async function forEachPlayer(players, log, worker) {
  const results = await Promise.allSettled(players.map((player) => worker(player)));
  const failed = [];
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      failed.push(players[index].name);
      // Den første årsag følger med ud. "Ingen tog imod det" uden et hvorfor
      // er en fejlmelding, ingen kan bruge til noget.
      failed.reason ??= result.reason?.message || String(result.reason);
      log.debug?.(`  ↳ ${players[index].name}: ${result.reason?.message || result.reason}`);
    }
  });
  return failed;
}

function summarise(players, failed, skipped, verb) {
  const done = players.length - failed.length;
  // One speaker of six failing is a partial success, and stays one. *Every*
  // speaker failing is not: the step used to return "Volume 11% on 0 speakers ·
  // failed: …" and be recorded as ok, so a step marked "stop the scene if this
  // fails" did not stop it, and the run went green with nothing done at all.
  if (players.length > 0 && done === 0) {
    throw new Error(
      `${t('error.everyPlayerFailed', { names: failed.join(', ') })}${failed.reason ? ` — ${failed.reason}` : ''}`,
    );
  }
  const parts = [
    done === 1 ? t('result.onOneSpeaker', { verb }) : t('result.onSpeakers', { verb, done }),
  ];
  if (skipped?.length) parts.push(t('result.skippedSilent', { count: skipped.length }));
  if (failed.length) parts.push(t('result.failed', { names: failed.join(', ') }));
  return parts.join(' · ');
}

/**
 * Sæt en kilde på, og bed scenen om at sikre sig, at den kommer til at spille.
 *
 * Slår starten fejl, er det ikke nødvendigvis slut: scenen prøver igen, når
 * resten er på plads. Kun et trin markeret "stop scenen, hvis det fejler" fejler
 * med det samme — det er præcis, hvad markeringen beder om.
 *
 * @returns {Promise<{how: 'loaded'|'reused', error: Error|null}>}
 */
async function startSource(ctx, step, player, item, start = () => ctx.system.playOn(player, item)) {
  let how = 'loaded';
  let error = null;
  try {
    how = await start();
  } catch (problem) {
    if (problem?.aborted || !ctx.confirm || step.stopOnError) throw problem;
    error = problem;
  }
  ctx.confirm?.({ player, item, error });
  return { how, error };
}

/** Er 701 "der er intet at pause" — eller "ikke lige nu"? */
async function pausePlayer(player) {
  try {
    await player.pause();
  } catch (error) {
    if (error.upnpErrorCode !== 701 && error.upnpErrorCode !== 800) throw error;
    // Mens en station buffer, afviser højttaleren Pause med samme kode, som når
    // den er stille — og begynder så at spille et øjeblik efter. Stop virker.
    // Kun TRANSITIONING: en soundbar på TV-lyd står i PLAYING og skal have fred.
    const info = await player.getTransportInfo().catch(() => null);
    if (info?.state === 'TRANSITIONING') await player.stop();
  }
}

/** Næste/forrige. En radiostation har ingen numre at springe i, og det er ikke en fejl. */
async function skipTrack(ctx, step, players, command) {
  const targets = toCoordinators(ctx.system, players);
  const stations = [];
  const failed = await forEachPlayer(targets, ctx.log, async (player) => {
    try {
      await player[command]();
    } catch (error) {
      if (error.upnpErrorCode === undefined) throw error;
      const media = await player.getMediaInfo().catch(() => null);
      if (!media || !classify(media.uri).isStream) throw error;
      stations.push(player.name);
    }
  });
  const nothingToSkip = stations.length ? t('result.nothingToSkip', { names: stations.join(', ') }) : '';
  if (nothingToSkip) ctx.log.info(`   ${nothingToSkip}`);
  if (stations.length === targets.length && stations.length > 0) return nothingToSkip;
  const summary = summarise(
    targets.filter((player) => !stations.includes(player.name)),
    failed,
    step._skipped,
    t(`verb.${command}`),
  );
  return nothingToSkip ? `${summary} · ${nothingToSkip}` : summary;
}

/** Så længe må de langsomste højttalere holde musikken tilbage. */
const VOLUME_GRACE_MS = 1500;

/**
 * Read a numeric parameter, refusing blanks.
 *
 * Coercing an empty field to 0 would mute the house and report success; a step
 * that is not fully configured has to say so instead.
 *
 * @param {*} value
 * @param {string} labelKey A dictionary key naming the field, for the message.
 */
function requireNumber(value, labelKey, min, max) {
  const label = tFirst([labelKey, `param.${labelKey}`]) || labelKey;
  if (value === '' || value === null || value === undefined) {
    throw new Error(t('error.missingNumber', { label: label.toLowerCase() }));
  }
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(t('error.invalidNumber', { value, label: label.toLowerCase() }));
  }
  if (number < min || number > max) {
    throw new Error(t('error.numberRange', { label, min, max, value: number }));
  }
  return number;
}

/**
 * Turn a source descriptor into something a player can be handed.
 * @param {import('../sonos/system').SonosSystem} system
 * @param {{type: string, value: string, title?: string}} source
 */
/**
 * The single-purpose actions keep their title in `params.favorite`,
 * `params.playlist` or `params.radio`. This gives them the same source object
 * the music scene has, with the same `remembered` slot — kept on the step's
 * params under `source`, so it is saved with the scene and survives a restart.
 */
function sourceOf(step, kind) {
  const params = step.params || (step.params = {});
  const value = params[kind] || '';
  if (!params.source || params.source.type !== kind || params.source.value !== value) {
    params.source = { type: kind, value };
  }
  return params.source;
}

/**
 * Turn a scene's source — "the favourite called X" — into something a speaker
 * can be handed: a URI and its metadata.
 *
 * The household's list is the truth and is consulted first. But a scene that
 * has played its favourite once has seen the URI, and a URI does not change
 * when a speaker is asleep, or answers a Browse with an error, or a list comes
 * back empty. So what was resolved last time is written back into the source
 * — `remembered`, tagged with the title it was resolved for — and used when the
 * list cannot be. A renamed favourite still plays; a favourite removed and
 * recreated under the same name is found in the list first and refreshes what
 * is remembered. The tag means a scene edited to name a different favourite
 * never plays the old one.
 *
 * Only when neither the list nor memory has an answer is the favourite
 * reported missing — and then the message says whether the list could be
 * fetched at all, because "no longer exists" was being said about favourites
 * that existed all along.
 *
 * @param {import('../sonos/system').SonosSystem} system
 * @param {object} source The step's `params.source`, mutated to remember.
 */
async function resolveSource(system, source) {
  const value = source.value || '';
  const kind = source.type;

  if (kind === 'uri') {
    if (!value) throw new Error(t('error.noUri'));
    return { uri: value, title: source.title || 'Stream', isContainer: false, metadata: '' };
  }

  const find = { favorite: 'findFavorite', playlist: 'findPlaylist', radio: 'findRadio' }[kind];
  if (!find) throw new Error(t('error.unknownSource', { type: kind }));

  const shape = (item) =>
    kind === 'playlist'
      ? { ...item, isContainer: true }
      : kind === 'radio'
        ? { ...item, isContainer: false }
        : item;

  let live = null;
  try {
    live = await system[find](value);
  } catch {
    live = null;
  }
  if (live) {
    const item = shape(live);
    const next = {
      for: value,
      uri: item.uri,
      title: item.title,
      metadata: item.metadata || '',
      upnpClass: item.upnpClass || '',
      isContainer: Boolean(item.isContainer),
    };
    if (JSON.stringify(next) !== JSON.stringify(source.remembered || null)) {
      source.remembered = next;
      // The step lives in the store; whoever owns the store saves it.
      system.emit?.('sourceRemembered', { title: item.title });
    }
    return item;
  }

  const remembered = source.remembered;
  if (remembered && remembered.for === value && remembered.uri) {
    return {
      uri: remembered.uri,
      title: remembered.title || value,
      metadata: remembered.metadata || '',
      upnpClass: remembered.upnpClass || '',
      isContainer: Boolean(remembered.isContainer),
      fromMemory: true,
    };
  }

  const status = system.libraryStatus?.();
  const gone = t({ favorite: 'error.favoriteGone', playlist: 'error.playlistGone', radio: 'error.radioGone' }[kind], {
    name: value,
  });
  if (status && !status.loaded) {
    throw new Error(`${gone} ${t('error.libraryUnavailable', { message: status.error || '?' })}`);
  }
  if (status) {
    throw new Error(`${gone} ${t('error.libraryFrom', { source: status.source || '?', count: status.favorites })}`);
  }
  throw new Error(gone);
}

/**
 * Look up a per-room volume, tolerating the room having been renamed in Sonos.
 * Keys are matched by identity first, then by the system's own name resolver.
 * @returns {number|null}
 */
function findVolumeFor(volumeMap, player, system) {
  if (!volumeMap || typeof volumeMap !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(volumeMap, player.name)) {
    const direct = Number(volumeMap[player.name]);
    return Number.isFinite(direct) ? direct : null;
  }
  if (Object.prototype.hasOwnProperty.call(volumeMap, player.uuid)) {
    const byId = Number(volumeMap[player.uuid]);
    return Number.isFinite(byId) ? byId : null;
  }
  for (const [key, value] of Object.entries(volumeMap)) {
    const resolved = system.resolve(key);
    if (resolved && resolved.uuid === player.uuid) {
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    }
  }
  return null;
}

const ACTIONS = {
  // ---------------------------------------------------------- music scene

  groupAndPlay: {
    category: 'musicScene',
    targets: 'none',
    composite: true,
    params: [
      { key: 'coordinator', type: 'player', required: true },
      { key: 'source', type: 'source', default: { type: 'keep', value: '' } },
      {
        key: 'membersMode',
        type: 'select',
        default: 'all',
        options: [
          { value: 'all', labelKey: 'action.groupAndPlay.membersModeAll' },
          { value: 'list', labelKey: 'action.groupAndPlay.membersModeList' },
        ],
      },
      { key: 'leave', type: 'players', default: [] },
      { key: 'members', type: 'players', default: [], showWhen: { membersMode: 'list' } },
      { key: 'volumes', type: 'volumeMap', default: {} },
      { key: 'defaultVolume', type: 'volume', min: 0, max: 100 },
      {
        key: 'timing',
        type: 'select',
        default: 'auto',
        options: [
          { value: 'auto', labelKey: 'action.groupAndPlay.timingAuto' },
          { value: 'fixed', labelKey: 'action.groupAndPlay.timingFixed' },
        ],
      },
      { key: 'volumeDelayMs', type: 'delay', default: 1000, showWhen: { timing: 'fixed' } },
      { key: 'groupDelayMs', type: 'delay', default: 2000, showWhen: { timing: 'fixed' } },
      { key: 'shuffle', type: 'tristate', default: null },
      { key: 'repeat', type: 'tristateRepeat', default: null },
      { key: 'crossfade', type: 'tristate', default: null },
      { key: 'modeDelayMs', type: 'delay', default: 3000, advanced: true, showWhen: { timing: 'fixed' } },
      { key: 'startPlaying', type: 'boolean', default: true, advanced: true },
    ],

    async run(ctx, step) {
      const params = step.params || {};
      const system = ctx.system;
      const startedAt = Date.now();
      // Elapsed time is measured on the monotonic clock, not the wall clock.
      // A box that has just booted, or a VM coming back from a suspend, gets
      // its clock stepped by NTP — and with Date.now() a backward step stretched
      // every phase by the size of the correction, while a forward step
      // collapsed all three into the same instant. That collapse is exactly the
      // shock-volume moment fixed timing exists to prevent.
      const elapsed = monotonic();
      const fixedTiming = (params.timing || 'auto') === 'fixed';
      const bind = (player) => (player && ctx.signal ? player.withSignal(ctx.signal) : player);

      // In "fixed" mode a phase begins at a set offset from the scene's start —
      // measured against the clock, not stacked on top of however long the
      // previous phase happened to take.
      const phaseAt = async (offsetMs) => {
        if (ctx.signal?.aborted) throw Object.assign(new Error(t('error.aborted')), { aborted: true });
        if (!fixedTiming) return;
        await ctx.sleep(Math.max(0, (Number(offsetMs) || 0) - elapsed()));
      };

      await system.ensureReady().catch(() => {});
      await system.refreshTopology(undefined, { maxAgeMs: 750 }).catch(() => {});

      let coordinatorRoom = system.resolve(params.coordinator);
      if (!coordinatorRoom && params.coordinator) {
        // En højttaler, der lige har været slukket, er glemt, til næste søgning
        // finder den. Led nu i stedet for at opgive scenen.
        await system.discover({ force: true }).catch(() => {});
        coordinatorRoom = system.resolve(params.coordinator);
      }
      const coordinator = bind(coordinatorRoom);
      if (!coordinator) throw new Error(t('error.coordinatorGone', { name: params.coordinator }));

      // Everything that can be decided without touching a speaker is decided
      // here, before anything is touched.
      //
      // The source used to be looked up inside the opening phase — after the
      // leader and the leavers had been pulled out of their groups and every
      // volume had been turned down ready for the music. So a favourite that
      // had been renamed, or a leader that happened to be mid-reboot, left the
      // household ungrouped, silent, and set to listening volume, with whatever
      // had been playing still playing at a whisper. Failing before anything
      // has changed is a far better outcome than failing halfway.
      //
      // The default volume is validated here for a subtler reason: setVolume
      // checks its argument *synchronously*, so an unusable value threw before
      // there was a promise for the per-speaker .catch to attach to. The guard
      // could never fire, and one bad number took the whole step down after the
      // groups had already been broken.
      const source = params.source || { type: 'keep' };
      const wantsSource = Boolean(source.type) && source.type !== 'keep';
      const item = wantsSource ? await resolveSource(system, source) : null;
      const hasDefault =
        params.defaultVolume !== undefined && params.defaultVolume !== null && params.defaultVolume !== '';
      const fallbackVolume = hasDefault
        ? requireNumber(params.defaultVolume, 'param.volume', 0, 100)
        : null;

      const unknown = [];
      const pick = (names) => {
        const out = [];
        const seen = new Set([coordinatorRoom.uuid]);
        for (const name of names || []) {
          const player = system.resolve(name);
          if (!player) {
            unknown.push(name);
            continue;
          }
          if (seen.has(player.uuid)) continue;
          seen.add(player.uuid);
          out.push(bind(player));
        }
        return out;
      };

      // Leavers are resolved first: in "alle"-mode they are what defines the group.
      const leavers = pick(params.leave);
      const leaverUuids = new Set(leavers.map((player) => player.uuid));

      let members;
      if ((params.membersMode || 'all') === 'all') {
        // Self-maintaining: everything the household currently has, minus the
        // leader and minus whoever was explicitly told to stay out. A speaker
        // added to Sonos next month joins this scene without any editing.
        members = system
          .list()
          .filter((player) => player.uuid !== coordinatorRoom.uuid && !leaverUuids.has(player.uuid))
          .map(bind);
      } else {
        // A speaker cannot both join and leave — the explicit member list wins.
        members = pick(params.members).filter((player) => !leaverUuids.has(player.uuid));
      }

      if (unknown.length > 0) ctx.log.warn(t('log.unknownSpeaker', { names: unknown.join(', ') }));

      // If the chosen leader is currently following someone else's group, break
      // it out first — otherwise its transport is slaved and the source would
      // either be refused or start playing in the wrong group.
      if (!coordinator.isCoordinator) {
        await coordinator
          .leaveGroup()
          // Book it immediately. Reading the topology back would be answered
          // from the cache we filled moments ago, and leaving the model
          // believing the leader is still inside its old group makes every
          // later decision in this scene wrong — including "is this member
          // already following?", which would skip joins that are needed.
          .then(() => system.noteGrouping(coordinatorRoom.uuid, coordinatorRoom.uuid))
          .catch((error) => {
            ctx.log.debug?.(`  ↳ ${coordinator.name}: ${error.message}`);
          });
      }

      const notes = [];
      const volumeDelay = Number(params.volumeDelayMs) || 0;
      const groupDelay = Number(params.groupDelayMs) || 0;
      const modeDelay = Number(params.modeDelayMs) || 0;

      // Grouping calls are the slowest thing a scene does, and most of them
      // are no-ops on a repeat press: the house is usually already grouped
      // exactly the way this scene wants it. The topology was just refreshed,
      // so we can tell, and skipping them is both faster and quieter.
      const alreadyAlone = (player) => system.groupMembers(player).length <= 1;
      const alreadyFollowing = (player) =>
        system.coordinatorFor(player)?.uuid === coordinatorRoom.uuid;

      const leaversToMove = leavers.filter((player) => !alreadyAlone(player));
      const membersToJoin = members.filter((player) => !alreadyFollowing(player));
      const skippedGrouping =
        leavers.length - leaversToMove.length + (members.length - membersToJoin.length);

      // ── opening ── the leavers step out and the leader loads its source.
      //
      // Held as thunks, not as promises: a promise starts the moment it is
      // built, and the whole point below is that nothing makes a sound until
      // the levels are in place.
      const opening = [];
      for (const player of leaversToMove) {
        opening.push(() =>
          player
            .leaveGroup()
            .then(() => system.noteGrouping(player.uuid, player.uuid))
            .catch((error) => {
              ctx.log.debug?.(`  ↳ ${player.name}: ${error.message}`);
            }),
        );
      }

      let sourceError = null;
      let willRetry = false;
      if (item) {
        opening.push(async () => {
          try {
            const { how, error } = await startSource(ctx, step, coordinator, item);
            if (error) {
              willRetry = true;
              throw error;
            }
            notes.push(
              how === 'reused'
                ? t('describe.continuedPlaying', { title: item.title })
                : t('describe.playingNow', { title: item.title }),
            );
          } catch (error) {
            // Remembered, not thrown. A leader that will not take the source is
            // a bad outcome; a leader that will not take the source *and* a
            // household left half-taken-apart because the grouping phase never
            // ran is a worse one. The step still ends by reporting the failure.
            sourceError = error;
            notes.push(t('result.sourceFailed', { message: error.message }));
          }
        });
      } else if (params.startPlaying !== false) {
        opening.push(() => coordinator.play().catch(() => {}));
      }

      // ── volume ── set before a note is played.
      //
      // A speaker left at 60 % from last night would otherwise blast for the
      // fraction of a second it takes the level to catch up. On automatic
      // timing the levels therefore go out first and the source waits for
      // them; it costs one round trip, which is nothing next to the shock.
      // Fixed timing keeps the source first, because that is what choosing it
      // asks for.
      const volumeMap = params.volumes || {};
      const volumeTargets = [coordinator, ...members];
      const volumeWork = [];
      const levelMissing = new Set();
      for (const player of volumeTargets) {
        const explicit = findVolumeFor(volumeMap, player, system);
        const value = explicit !== null ? explicit : fallbackVolume;
        if (value === null) continue;
        levelMissing.add(player.name);
        volumeWork.push(
          (async () => {
            await phaseAt(volumeDelay);
            await player.setVolume(value).then(
              () => levelMissing.delete(player.name),
              (error) => ctx.log.debug?.(`  ↳ ${player.name}: ${error.message}`),
            );
          })(),
        );
      }

      if (fixedTiming) {
        // The source starts at t=0 and the levels land at their own offset.
        await Promise.all([...opening.map((start) => start()), ...volumeWork]);
      } else {
        // Levels first, then everything that makes a sound.
        //
        // Men ikke for enhver pris. En vågen højttaler har sit niveau på under
        // 50 ms; én der er slukket ved kontakten, brugte fire sekunder på ikke
        // at svare, og så længe var hele huset stille.
        let grace;
        await Promise.race([
          Promise.all(volumeWork),
          new Promise((resolve) => {
            grace = setTimeout(resolve, VOLUME_GRACE_MS);
          }),
        ]).finally(() => clearTimeout(grace));
        await phaseAt(0);
        await Promise.all(opening.map((start) => start()));
      }
      if (leaversToMove.length) {
        notes.push(t('result.left', { names: leaversToMove.map((p) => p.name).join(', ') }));
      }
      if (volumeWork.length) {
        notes.push(t('result.volumesSet', { count: volumeWork.length - levelMissing.size }));
        if (levelMissing.size) {
          const line = t('result.volumesFailed', { names: [...levelMissing].join(', ') });
          notes.push(line);
          ctx.log.warn(`   ${line}`);
        }
      }

      // ── grouping ── one shared moment where the whole group forms.
      if (membersToJoin.length > 0) {
        await phaseAt(groupDelay);
        const joined = await inBatches(membersToJoin, (player) =>
          player
            .joinGroup(coordinator.uuid)
            .then(() => system.noteGrouping(player.uuid, coordinatorRoom.uuid)),
        );
        const failedNames = membersToJoin
          .filter((_, index) => joined[index].status === 'rejected')
          .map((player) => player.name);
        notes.push(
          t('result.joined', {
            count: membersToJoin.length - failedNames.length,
            player: coordinator.name,
          }),
        );
        if (failedNames.length) notes.push(t('result.joinFailed', { names: failedNames.join(', ') }));
        ctx.confirmGroup?.({ coordinator, members: membersToJoin });
      }
      if (skippedGrouping > 0) notes.push(t('result.alreadyInPlace', { count: skippedGrouping }));

      // ── modes ── play modes last, once the group exists.
      const wantsModes =
        params.shuffle !== null && params.shuffle !== undefined
          ? true
          : (params.repeat !== null && params.repeat !== undefined) ||
            (params.crossfade !== null && params.crossfade !== undefined);
      if (wantsModes) {
        await phaseAt(modeDelay);
        try {
          const work = [];
          if (
            (params.shuffle !== null && params.shuffle !== undefined) ||
            (params.repeat !== null && params.repeat !== undefined)
          ) {
            work.push(
              system.setPlayModeOn(coordinator, { shuffle: params.shuffle, repeat: params.repeat }),
            );
          }
          if (params.crossfade !== null && params.crossfade !== undefined) {
            work.push(coordinator.setCrossfade(Boolean(params.crossfade)));
          }
          await Promise.all(work);
          notes.push(t('result.modesSet'));
        } catch (error) {
          ctx.log.debug?.(`  ↳ ${coordinator.name}: ${error.message}`);
        }
      }

      notes.push(`${Date.now() - startedAt} ms`);
      const summary = `${coordinator.name}: ${notes.join(' · ')}`;
      // The grouping has been done; now say that the music was not.
      if (sourceError && !willRetry) throw new Error(summary);
      return summary;
    },
  },

  // ------------------------------------------------------------- playback

  playFavorite: {
    category: 'playback',
    targets: 'single',
    params: [{ key: 'favorite', type: 'favorite', required: true }],
    async run(ctx, step, players) {
      const player = playbackTarget(ctx.system, players[0]);
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const favorite = await resolveSource(ctx.system, sourceOf(step, 'favorite'));
      const { how, error } = await startSource(ctx, step, player, favorite);
      if (error) return t('result.sourceFailed', { message: error.message });
      return t(how === 'reused' ? 'result.continuing' : 'result.playing', {
        title: favorite.title,
        player: player.name,
      });
    },
  },

  playPlaylist: {
    category: 'playback',
    targets: 'single',
    params: [{ key: 'playlist', type: 'playlist', required: true }],
    async run(ctx, step, players) {
      const player = playbackTarget(ctx.system, players[0]);
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const playlist = await resolveSource(ctx.system, sourceOf(step, 'playlist'));
      const { how, error } = await startSource(ctx, step, player, playlist);
      if (error) return t('result.sourceFailed', { message: error.message });
      return t(how === 'reused' ? 'result.continuingPlaylist' : 'result.playingPlaylist', {
        title: playlist.title,
        player: player.name,
      });
    },
  },

  playRadio: {
    category: 'playback',
    targets: 'single',
    params: [{ key: 'radio', type: 'radio', required: true }],
    async run(ctx, step, players) {
      const player = playbackTarget(ctx.system, players[0]);
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const station = await resolveSource(ctx.system, sourceOf(step, 'radio'));
      const { error } = await startSource(ctx, step, player, station);
      if (error) return t('result.sourceFailed', { message: error.message });
      return t('result.playingRadio', { title: station.title, player: player.name });
    },
  },

  playUri: {
    category: 'playback',
    targets: 'single',
    params: [
      { key: 'uri', type: 'text', required: true },
      { key: 'title', type: 'text' },
    ],
    async run(ctx, step, players) {
      const player = playbackTarget(ctx.system, players[0]);
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const item = { uri: step.params.uri, title: step.params.title || 'Stream' };
      const { error } = await startSource(ctx, step, player, item, () => player.playItem(item));
      if (error) return t('result.sourceFailed', { message: error.message });
      return t('result.playingUri', { uri: step.params.uri, player: player.name });
    },
  },

  play: {
    category: 'playback',
    targets: 'multi',
    params: [],
    async run(ctx, step, players) {
      const targets = toCoordinators(ctx.system, players);
      const failed = await forEachPlayer(targets, ctx.log, (player) => player.play());
      return summarise(targets, failed, step._skipped, t('verb.play'));
    },
  },

  pause: {
    category: 'playback',
    targets: 'multi',
    params: [],
    async run(ctx, step, players) {
      const targets = toCoordinators(ctx.system, players);
      const failed = await forEachPlayer(targets, ctx.log, pausePlayer);
      return summarise(targets, failed, step._skipped, t('verb.pause'));
    },
  },

  stop: {
    category: 'playback',
    targets: 'multi',
    params: [],
    async run(ctx, step, players) {
      const targets = toCoordinators(ctx.system, players);
      const failed = await forEachPlayer(targets, ctx.log, async (player) => {
        try {
          await player.stop();
        } catch (error) {
          if (error.upnpErrorCode === 701 || error.upnpErrorCode === 800) return;
          throw error;
        }
      });
      return summarise(targets, failed, step._skipped, t('verb.stop'));
    },
  },

  togglePlay: {
    category: 'playback',
    targets: 'multi',
    params: [],
    async run(ctx, step, players) {
      const targets = toCoordinators(ctx.system, players);
      const failed = await forEachPlayer(targets, ctx.log, async (player) => {
        const info = await player.getTransportInfo();
        if (info.state === 'PLAYING') await player.pause();
        else await player.play();
      });
      return summarise(targets, failed, step._skipped, t('verb.togglePlay'));
    },
  },

  next: {
    category: 'playback',
    targets: 'multi',
    params: [],
    run: (ctx, step, players) => skipTrack(ctx, step, players, 'next'),
  },

  previous: {
    category: 'playback',
    targets: 'multi',
    params: [],
    run: (ctx, step, players) => skipTrack(ctx, step, players, 'previous'),
  },

  playLineIn: {
    category: 'playback',
    targets: 'single',
    params: [],
    async run(ctx, step, players) {
      const player = players[0];
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      await player.playLineIn();
      await player.play();
      return t('result.lineIn', { player: player.name });
    },
  },

  playTVInput: {
    category: 'playback',
    targets: 'single',
    params: [],
    async run(ctx, step, players) {
      const player = players[0];
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      await player.playTVInput();
      return t('result.tvInput', { player: player.name });
    },
  },

  // --------------------------------------------------------------- volume

  setVolume: {
    category: 'volume',
    targets: 'multi',
    params: [{ key: 'volume', type: 'volume', required: true, min: 0, max: 100, default: 10 }],
    async run(ctx, step, players) {
      const volume = requireNumber(step.params.volume, 'param.volume', 0, 100);
      const failed = await forEachPlayer(players, ctx.log, (player) => player.setVolume(volume));
      return summarise(players, failed, step._skipped, t('result.volumeAt', { volume }));
    },
  },

  adjustVolume: {
    category: 'volume',
    targets: 'multi',
    params: [{ key: 'delta', type: 'number', required: true, min: -100, max: 100, step: 1, default: 5 }],
    async run(ctx, step, players) {
      const delta = requireNumber(step.params.delta, 'param.delta', -100, 100);
      const changes = [];
      const failed = await forEachPlayer(players, ctx.log, async (player) => {
        const next = await player.setRelativeVolume(delta);
        changes.push(`${player.name}→${next}%`);
      });
      const verb = t('verb.delta', { delta: `${delta > 0 ? '+' : ''}${delta}` });
      const summary = summarise(players, failed, step._skipped, verb);
      return changes.length ? `${summary} · ${changes.sort().join(', ')}` : summary;
    },
  },

  setGroupVolume: {
    category: 'volume',
    targets: 'single',
    params: [{ key: 'volume', type: 'volume', required: true, min: 0, max: 100 }],
    async run(ctx, step, players) {
      const player = players[0];
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const coordinator = playbackTarget(ctx.system, player);
      const volume = requireNumber(step.params.volume, 'param.volume', 0, 100);
      await coordinator.setGroupVolume(volume);
      return t('result.groupVolume', { volume, player: coordinator.name });
    },
  },

  adjustGroupVolume: {
    category: 'volume',
    targets: 'single',
    params: [{ key: 'delta', type: 'number', required: true, min: -100, max: 100 }],
    async run(ctx, step, players) {
      const player = players[0];
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const coordinator = playbackTarget(ctx.system, player);
      const delta = requireNumber(step.params.delta, 'param.delta', -100, 100);
      await coordinator.setRelativeGroupVolume(delta);
      return t('result.groupVolumeDelta', { player: coordinator.name, delta });
    },
  },

  setMute: {
    category: 'volume',
    targets: 'multi',
    params: [{ key: 'muted', type: 'boolean', default: true }],
    async run(ctx, step, players) {
      const muted = step.params.muted !== false;
      const failed = await forEachPlayer(players, ctx.log, (player) => player.setMute(muted));
      return summarise(players, failed, step._skipped, t(muted ? 'verb.muted' : 'verb.unmuted'));
    },
  },

  toggleMute: {
    category: 'volume',
    targets: 'multi',
    params: [],
    async run(ctx, step, players) {
      const failed = await forEachPlayer(players, ctx.log, async (player) => {
        const muted = await player.getMute();
        await player.setMute(!muted);
      });
      return summarise(players, failed, step._skipped, t('verb.toggleMute'));
    },
  },

  // -------------------------------------------------------------- grouping

  joinGroup: {
    category: 'grouping',
    targets: 'multi',
    params: [{ key: 'coordinator', type: 'player', required: true }],
    async run(ctx, step, players) {
      // Først topologien, så lederen. Den anden vej rundt blev lederen valgt ud
      // fra et billede, der kunne være et halvt minut gammelt.
      await ctx.system.refreshTopology(undefined, { maxAgeMs: 750 }).catch(() => {});
      const chosen = ctx.system.resolve(step.params.coordinator);
      if (!chosen) throw new Error(t('error.coordinatorMissing', { name: step.params.coordinator }));
      // `x-rincon:` only accepts a group coordinator. If the chosen room is
      // itself following someone, joining its UUID would fault on every member.
      const coordinator = inheritSignal(chosen, ctx.system.coordinatorFor(chosen) || chosen);
      const joiners = players.filter(
        (player) =>
          player.uuid !== coordinator.uuid &&
          ctx.system.coordinatorFor(player)?.uuid !== coordinator.uuid,
      );
      if (joiners.length === 0) return t('result.joinedAll', { player: coordinator.name });
      const failed = await forEachPlayer(joiners, ctx.log, (player) =>
        player.joinGroup(coordinator.uuid).then(() => ctx.system.noteGrouping(player.uuid, coordinator.uuid)),
      );
      return summarise(joiners, failed, step._skipped, t('verb.joined', { player: coordinator.name }));
    },
  },

  leaveGroup: {
    category: 'grouping',
    targets: 'multi',
    params: [],
    async run(ctx, step, players) {
      const failed = await forEachPlayer(players, ctx.log, (player) =>
        player.leaveGroup().then(() => ctx.system.noteGrouping(player.uuid, player.uuid)),
      );
      return summarise(players, failed, step._skipped, t('verb.leftGroup'));
    },
  },

  // ----------------------------------------------------------------- modes

  setShuffle: {
    category: 'settings',
    targets: 'single',
    params: [{ key: 'enabled', type: 'boolean', default: true }],
    async run(ctx, step, players) {
      const player = players[0];
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const coordinator = playbackTarget(ctx.system, player);
      const on = step.params.enabled !== false;
      await ctx.system.setPlayModeOn(coordinator, { shuffle: on });
      return t('result.shuffle', {
        state: t(on ? 'tristate.on' : 'tristate.off').toLowerCase(),
        player: coordinator.name,
      });
    },
  },

  setRepeat: {
    category: 'settings',
    targets: 'single',
    params: [{ key: 'mode', type: 'select', optionsKey: 'repeat', default: 'none' }],
    async run(ctx, step, players) {
      const player = players[0];
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const coordinator = playbackTarget(ctx.system, player);
      const mode = step.params.mode || 'none';
      await ctx.system.setPlayModeOn(coordinator, { repeat: mode });
      return t('result.repeat', { mode: t(`repeat.${mode}`), player: coordinator.name });
    },
  },

  setCrossfade: {
    category: 'settings',
    targets: 'single',
    params: [{ key: 'enabled', type: 'boolean', default: true }],
    async run(ctx, step, players) {
      const player = players[0];
      if (!player) throw new Error(t('error.noSpeakerChosen'));
      const coordinator = playbackTarget(ctx.system, player);
      const on = step.params.enabled !== false;
      await coordinator.setCrossfade(on);
      return t('result.crossfade', {
        state: t(on ? 'tristate.on' : 'tristate.off').toLowerCase(),
        player: coordinator.name,
      });
    },
  },

  setLoudness: {
    category: 'settings',
    targets: 'multi',
    params: [{ key: 'enabled', type: 'boolean', default: true }],
    async run(ctx, step, players) {
      const failed = await forEachPlayer(players, ctx.log, (player) =>
        player.setLoudness(step.params.enabled !== false),
      );
      return summarise(players, failed, step._skipped, t('verb.loudness'));
    },
  },

  setBassTreble: {
    category: 'settings',
    targets: 'multi',
    params: [
      { key: 'bass', type: 'number', min: -10, max: 10, default: 0 },
      { key: 'treble', type: 'number', min: -10, max: 10, default: 0 },
    ],
    async run(ctx, step, players) {
      const failed = await forEachPlayer(players, ctx.log, async (player) => {
        await player.setBass(step.params.bass ?? 0);
        await player.setTreble(step.params.treble ?? 0);
      });
      return summarise(players, failed, step._skipped, t('verb.bassTreble'));
    },
  },

  // ------------------------------------------------------------- flow logic

  wait: {
    category: 'flow',
    targets: 'none',
    params: [{ key: 'seconds', type: 'number', required: true, min: 0, max: 300, step: 0.5 }],
    async run(ctx, step) {
      // A blank field used to become a zero-second wait that reported success.
      // In a doorbell scene — snapshot, announce, wait, restore — that means the
      // restore fires while the announcement is still loading, and the log line
      // reads "Waited s". A step that is not finished has to say so.
      const seconds = requireNumber(step.params.seconds, 'param.seconds', 0, 300);
      await ctx.sleep(seconds * 1000);
      return t('result.waited', { seconds });
    },
  },

  snapshot: {
    category: 'flow',
    targets: 'multi',
    params: [{ key: 'slot', type: 'text', default: 'default' }],
    async run(ctx, step, players) {
      const slot = snapshotSlot(ctx, step);
      const entries = await Promise.all(
        players.map(async (player) => {
          const coordinator = inheritSignal(player, ctx.system.coordinatorFor(player) || player);
          const isCoordinator = coordinator.uuid === player.uuid;
          const [volume, muted, media, transport, position] = await Promise.all([
            player.getVolume().catch(() => null),
            player.getMute().catch(() => null),
            isCoordinator ? player.getMediaInfo().catch(() => null) : Promise.resolve(null),
            isCoordinator ? player.getTransportInfo().catch(() => null) : Promise.resolve(null),
            isCoordinator ? player.getPositionInfo().catch(() => null) : Promise.resolve(null),
          ]);
          return {
            uuid: player.uuid,
            name: player.name,
            volume,
            muted,
            coordinatorUuid: coordinator.uuid,
            isCoordinator,
            uri: media?.uri || '',
            metadata: media?.metadata || '',
            state: transport?.state || '',
            track: position?.track || 0,
            position: position?.position || '',
          };
        }),
      );
      // Every read above is `.catch(() => null)`, which is right while the
      // speakers are merely slow — but a snapshot cancelled halfway answers
      // null for everything, and storing *that* wiped a good snapshot and left
      // the matching restore rebuilding groups from a record with no volumes
      // and no sources in it. A snapshot that learned nothing is not a snapshot.
      if (ctx.signal?.aborted) {
        throw Object.assign(new Error(t('error.aborted')), { aborted: true });
      }
      const useful = entries.filter(
        (entry) => entry.volume !== null || entry.muted !== null || entry.uri || entry.state,
      );
      if (useful.length === 0) throw new Error(t('error.snapshotEmpty', { slot }));

      ctx.snapshots.set(slot, { savedAt: Date.now(), entries: useful });
      return t('result.snapshotSaved', { count: useful.length, slot });
    },
  },

  restore: {
    category: 'flow',
    targets: 'none',
    params: [
      { key: 'slot', type: 'text', default: 'default' },
      { key: 'restoreVolume', type: 'boolean', default: true },
      { key: 'restorePlayback', type: 'boolean', default: true },
    ],
    async run(ctx, step) {
      const slot = snapshotSlot(ctx, step);
      const snapshot = ctx.snapshots.get(slot);
      if (!snapshot) throw new Error(t('error.noSnapshot', { slot }));

      // `targets: 'none'` means the runner hands this action nothing, so it
      // fetches the players itself — and it used to fetch them *raw*, with no
      // signal on them. Nothing here read ctx.signal either. A doorbell scene
      // that was superseded therefore carried on regardless: measured at forty
      // SOAP commands over 1.2 seconds *after* the cancel, pulling every room
      // out of the group the new scene was busy building, and then setting last
      // night's volumes on top. The user heard the party form and fall apart,
      // and the activity feed said it had all gone well.
      const stopped = () => Boolean(ctx.signal?.aborted);
      const bind = (player) => (player && ctx.signal ? player.withSignal(ctx.signal) : player);
      const byUuid = new Map(ctx.system.list().map((player) => [player.uuid, bind(player)]));
      const coordinators = snapshot.entries.filter((entry) => entry.isCoordinator);
      const followers = snapshot.entries.filter((entry) => !entry.isCoordinator);

      if (step.params.restorePlayback !== false) {
        for (const entry of coordinators) {
          if (stopped()) break;
          const player = byUuid.get(entry.uuid);
          if (!player) continue;
          try {
            await player.leaveGroup();
            // Book the change, the way every other grouping mutation does.
            // Skipping it left the model believing the old groups were still
            // there, and the next scene to start within the topology cache's
            // window skipped exactly the joins it needed.
            ctx.system.noteGrouping(entry.uuid, entry.uuid);
            if (entry.uri) await player.setAVTransportURI(entry.uri, entry.metadata);
          } catch (error) {
            ctx.log.debug?.(`  ↳ ${entry.name}: ${error.message}`);
          }
        }
        for (const entry of followers) {
          if (stopped()) break;
          const player = byUuid.get(entry.uuid);
          if (!player) continue;
          try {
            await player.joinGroup(entry.coordinatorUuid);
            ctx.system.noteGrouping(entry.uuid, entry.coordinatorUuid);
          } catch (error) {
            ctx.log.debug?.(`  ↳ ${entry.name}: ${error.message}`);
          }
        }
      }

      if (step.params.restoreVolume !== false && !stopped()) {
        await Promise.allSettled(
          snapshot.entries.map(async (entry) => {
            const player = byUuid.get(entry.uuid);
            if (!player || stopped()) return;
            if (entry.volume !== null) await player.setVolume(entry.volume);
            if (entry.muted !== null) await player.setMute(entry.muted);
          }),
        );
      }

      if (step.params.restorePlayback !== false && !stopped()) {
        await Promise.allSettled(
          coordinators.map(async (entry) => {
            const player = byUuid.get(entry.uuid);
            if (!player || entry.state !== 'PLAYING' || stopped()) return;
            if (entry.track > 1) await player.seekTrack(entry.track).catch(() => {});
            await player.play().catch(() => {});
          }),
        );
      }

      if (stopped()) throw Object.assign(new Error(t('error.aborted')), { aborted: true });
      return t('result.restored', { slot, count: snapshot.entries.length });
    },
  },

  runScene: {
    category: 'flow',
    targets: 'none',
    params: [{ key: 'sceneId', type: 'scene', required: true }],
    async run(ctx, step) {
      const name = await ctx.runScene(step.params.sceneId);
      return t('result.ranScene', { name });
    },
  },
};

/**
 * Actions that decide what plays or who is grouped with whom.
 *
 * Two scenes containing any of these must not overlap: they would issue
 * contradictory AVTransport commands to the same speakers, which Sonos
 * serialises and answers slowly. The later press wins.
 */
const EXCLUSIVE_ACTIONS = new Set([
  'groupAndPlay',
  'playFavorite',
  'playPlaylist',
  'playRadio',
  'playUri',
  'playLineIn',
  'playTVInput',
  'joinGroup',
  'leaveGroup',
  'restore',
  'runScene',
  // A toggle reads the current state and writes the opposite of it, so two
  // overlapping runs both read "unmuted" and both write "muted" — and the house
  // stays muted however many times the tile is tapped, until the taps stop
  // overlapping. Deciding what plays is the criterion for this set anyway.
  'togglePlay',
  'toggleMute',
]);

/** @param {string} action */
function isExclusiveAction(action) {
  return EXCLUSIVE_ACTIONS.has(action);
}

/** The order categories appear in the action picker — most used first. */
const CATEGORY_ORDER = ['musicScene', 'playback', 'volume', 'grouping', 'settings', 'flow'];

/**
 * Translate one parameter descriptor.
 *
 * The label is looked up per action first, so "Volume" can be "Threshold" in
 * one place and "Level" in another without either action needing to spell it
 * out; the generic `param.*` entry catches the ones that are simply the same
 * word everywhere.
 *
 * @param {string} actionId
 * @param {object} param
 */
function translateParam(actionId, param) {
  const out = { ...param };
  out.label = tFirst([`action.${actionId}.${param.key}`, `param.${param.key}`]) || param.key;
  const help = tFirst([`action.${actionId}.${param.key}Help`]);
  if (help) out.help = help;
  const placeholder = tFirst([`action.${actionId}.${param.key}Placeholder`]);
  if (placeholder) out.placeholder = placeholder;
  if (param.optionsKey === 'repeat') out.options = repeatModes();
  else if (param.options) {
    out.options = param.options.map((option) => ({
      value: option.value,
      label: option.labelKey ? t(option.labelKey) : option.label,
    }));
  }
  return out;
}

/**
 * Catalogue in the shape the UI wants: grouped, ordered, translated, and
 * without the code. Rebuilt on every request, so switching language in the
 * settings takes effect on the next render rather than on the next restart.
 */
function actionCatalogue() {
  const byCategory = new Map();
  for (const [id, definition] of Object.entries(ACTIONS)) {
    const entry = {
      id,
      label: t(`action.${id}.label`),
      help: tFirst([`action.${id}.help`]),
      targets: definition.targets,
      composite: Boolean(definition.composite),
      params: (definition.params || []).map((param) => translateParam(id, param)),
    };
    if (!byCategory.has(definition.category)) byCategory.set(definition.category, []);
    byCategory.get(definition.category).push(entry);
  }
  return [...byCategory.entries()]
    .sort((a, b) => {
      const left = CATEGORY_ORDER.indexOf(a[0]);
      const right = CATEGORY_ORDER.indexOf(b[0]);
      return (left === -1 ? 99 : left) - (right === -1 ? 99 : right);
    })
    .map(([category, actions]) => ({ id: category, category: t(`category.${category}`), actions }));
}

/**
 * Resolve the players a step should act on, honouring the action's target mode.
 * @returns {Promise<{players: object[], missing: string[], skipped: string[]}>}
 */
async function playersForStep(system, step) {
  const definition = ACTIONS[step.action];
  if (!definition) throw new Error(t('error.unknownAction', { action: step.action }));
  if (definition.targets === 'none') return { players: [], missing: [], skipped: [] };

  // Altid med frisk gruppering. Play, pause og spring sendes til gruppens leder,
  // og hvem det er, kan være ændret i Sonos-appen for et øjeblik siden. Med det
  // gamle billede gik Pause til en følger, der svarede 701 — "intet at pause" —
  // og scenen meldte succes, mens musikken spillede videre.
  const resolved = await resolveTargets(system, step.target, { refreshTopology: true });
  if (definition.targets === 'single') {
    // "One speaker" plus a target of "all speakers" is not a choice, it is a
    // missing choice — and taking the first of the list meant the step played
    // in whichever room sorts first alphabetically, and would silently move to
    // a different room the day someone added a speaker called Attic.
    const type = step.target?.type || 'all';
    if (type === 'all' || type === 'allExcept') {
      return { players: [], missing: [t('common.allSpeakers')], skipped: resolved.skipped };
    }
    return { ...resolved, players: resolved.players.slice(0, 1) };
  }
  return resolved;
}

/** One-line human description of a configured step, for the UI and the log. */
function describeStep(step) {
  const definition = ACTIONS[step.action];
  if (!definition) return t('describe.unknownAction', { action: step.action });
  const params = step.params || {};

  if (step.action === 'groupAndPlay') {
    const bits = [];
    const source = params.source || {};
    if (source.type && source.type !== 'keep') bits.push(`"${source.value}"`);
    bits.push(t('describe.on', { name: params.coordinator || t('common.dash') }));
    if ((params.membersMode || 'all') === 'all') bits.push(t('describe.plusEveryoneElse'));
    else if ((params.members || []).length) {
      bits.push(t('describe.plusCount', { count: params.members.length }));
    }
    const leaveCount = (params.leave || []).length;
    if (leaveCount) bits.push(t('describe.minus', { names: (params.leave || []).join(', ') }));
    return t('describe.musicScene', { parts: bits.join(' ') });
  }

  const bits = [t(`action.${step.action}.label`)];
  if (params.favorite) bits.push(`"${params.favorite}"`);
  if (params.playlist) bits.push(`"${params.playlist}"`);
  if (params.radio) bits.push(`"${params.radio}"`);
  if (params.volume !== undefined) bits.push(`${params.volume}%`);
  if (params.delta !== undefined) bits.push(`${params.delta > 0 ? '+' : ''}${params.delta}%`);
  if (params.coordinator) bits.push(`→ ${params.coordinator}`);
  if (params.seconds !== undefined) bits.push(`${params.seconds} ${t('common.seconds')}`);
  if (definition.targets !== 'none') bits.push(`· ${describeTarget(step.target)}`);
  return bits.join(' ');
}

module.exports = {
  ACTIONS,
  inBatches,
  inheritSignal,
  EXCLUSIVE_ACTIONS,
  isExclusiveAction,
  toCoordinators,
  playbackTarget,
  requireNumber,
  actionCatalogue,
  playersForStep,
  describeStep,
  resolveSource,
  findVolumeFor,
  repeatModes,
};
