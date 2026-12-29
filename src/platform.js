'use strict';

const { PLATFORM_NAME, PLUGIN_NAME, ACCESSORY_NAMESPACE } = require('./settings');
const { SceneStore } = require('./store');
const { SonosSystem } = require('./sonos/system');
const { SceneRunner } = require('./engine/runner');
const { SceneSwitch } = require('./accessory');
const { ControlApi } = require('./api');
const { ActivityLog } = require('./activity');
const { listPresets, getPreset, validatePreset } = require('./presets');
const { agent } = require('./sonos/soap');
const { setLanguage, t, currentLanguage } = require('./i18n');

const VERSION = require('../package.json').version;

/**
 * The Homebridge platform.
 *
 * Job list, in order:
 *   1. load the scenes from disk
 *   2. find the Sonos household on the local network
 *   3. publish one HomeKit switch per scene
 *   4. open a loopback control API so the settings UI can drive all of it live
 */
class SonosControlPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.version = VERSION;
    this.startedAt = Date.now();
    // Settled before anything else: every message from here on — including the
    // ones thrown from deep inside an action — is looked up in this language.
    this.language = setLanguage(this.config.language);
    /**
     * Homebridge keys a dynamic platform by the string in the user's config
     * block, and this plugin still answers to two names it used to have. So
     * registering accessories under the name we *prefer* rather than the one we
     * were *loaded* as meant Homebridge could not match them back on the next
     * restart: "Failed to find plugin to handle accessory", every switch
     * orphaned, removed and recreated — losing its room and its automations —
     * once per restart, forever.
     */
    this.platformName =
      typeof this.config.platform === 'string' && this.config.platform
        ? this.config.platform
        : PLATFORM_NAME;

    /** @type {Map<string, object>} accessory UUID → cached PlatformAccessory */
    this.cachedAccessories = new Map();
    /** @type {Map<string, SceneSwitch>} scene id → handler */
    this.handlers = new Map();

    if (!api) {
      this.log.error(t('error.apiMissing'));
      return;
    }

    this.store = new SceneStore({ storagePath: api.user.storagePath(), log });
    this.system = new SonosSystem({
      log,
      seedHosts: parseHosts(this.config.playerIps),
      discoveryTimeout: clampNumber(this.config.discoveryTimeoutMs, 1000, 15000, 4000),
      topologyIntervalMs: clampNumber(this.config.topologyIntervalMs, 5000, 600000, 30000),
      libraryTtlMs: clampNumber(this.config.libraryTtlMs, 10000, 3600000, 300000),
    });
    this.runner = new SceneRunner({
      system: this.system,
      log,
      getScenes: () => this.store.scenes,
    });

    // A scene that has just resolved its favourite writes the URI back into
    // its own step, so that next time the list is not needed. That step is
    // the store's object; the store is what has to be written. A run may
    // resolve several sources in a row, so the write is coalesced.
    this._saveTimer = null;
    this.system.on('sourceRemembered', () => {
      clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(() => {
        this._saveTimer = null;
        this.store.save().catch(() => {});
      }, 1500);
      this._saveTimer.unref?.();
    });

    // Broen genstartes hver nat, og aktiviteten lå kun i hukommelsen. Det, man
    // helst vil slå op — hvad skete der kl. 6:30 i forgårs? — var altid væk.
    this.activity = new ActivityLog({ dir: this.store.dir, log });
    this.runner.on('finish', () => this.activity.save(this.runner.history));

    this._announced = false;
    this.system.on('players', (players) => this._announceHousehold(players));

    this.api.on('didFinishLaunching', () => {
      this.start().catch((error) => {
        this.log.error(t('log.startFailed', { message: error.stack || error.message }));
      });
    });

    // Six teardown calls, any of which could throw on a half-started plugin.
    // A shutdown handler that throws takes the whole bridge down with it, and
    // there is nothing left to save by then anyway.
    this.api.on('shutdown', () => {
      try {
        this.stop();
      } catch (error) {
        this.log.warn(t('log.stopFailed', { message: error.message || String(error) }));
      }
    });
  }

  /**
   * Point discovery at a fixed set of addresses, without a restart.
   *
   * The one setting a user on a segmented network genuinely needs, and the one
   * they could not reach: a custom settings UI replaces Homebridge's form, so
   * `playerIps` could only be set by hand-editing config.json — which is a poor
   * answer for the very people whose speakers are not being found.
   *
   * @param {string|string[]} value
   * @returns {Promise<{hosts: string[], found: number}>}
   */
  async setPlayerIps(value) {
    const hosts = parseHosts(value);
    this.config.playerIps = hosts.join(', ');
    this.system.seedHosts = hosts;
    // Discovery keeps what it already knows unless asked afresh, and the point
    // of typing an address is to try it now rather than at the next sweep.
    await this.system.discover({ force: true });
    await this.system.getLibrary({ force: true }).catch(() => {});
    return { hosts, found: this.system.list().length };
  }

  /**
   * Change the language of everything this process says, without a restart.
   *
   * The settings UI writes the choice to config.json for next time and calls
   * this so the log, the step descriptions and the error messages follow along
   * immediately — otherwise picking English would leave every scene run still
   * reporting itself in Danish until the bridge was restarted.
   *
   * @param {string} language `auto`, `da`, `en`, or empty for the default.
   */
  setLanguage(language) {
    this.config.language = language;
    this.language = setLanguage(language);
    // The accessory model string is language-dependent; re-stamp it so Apple
    // Home does not keep showing yesterday's wording.
    for (const [id, handler] of this.handlers) {
      const scene = this.store.get(id);
      if (scene) handler.update(scene);
    }
    this.log.debug?.(t('log.language', { language: this.language }));
    return this.language;
  }

  /** Homebridge hands back every accessory it restored from its cache. */
  configureAccessory(accessory) {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  async start() {
    this.store.load();
    this.runner.restoreHistory(this.activity.load());
    const count = this.store.scenes.size;
    this.log.info(
      t(count === 1 ? 'log.loadedOne' : 'log.loaded', { name: t('app.name'), version: VERSION, count }),
    );
    this.log.debug?.(t('log.language', { language: currentLanguage() }));

    // Publish switches immediately from the stored scenes: HomeKit should not
    // wait for the network sweep, and a scene pressed early simply discovers
    // the speakers on demand.
    this.syncAccessories();

    this.api_ = new ControlApi({
      platform: this,
      storagePath: this.api.user.storagePath(),
      port: clampNumber(this.config.controlPort, 0, 65535, 0),
      log: this.log,
    });
    try {
      await this.api_.start();
    } catch (error) {
      this.log.warn(t('log.apiFailed', { message: error.message }));
    }

    this.store.watch(() => {
      this.log.debug?.(t('log.scenesChanged'));
      this.syncAccessories();
    });

    // Overvågningen startes før søgningen og uanset hvad den finder. Den blev
    // før kun startet, hvis nogen svarede — så efter et strømsvigt, hvor Pi'en
    // var hurtigst oppe, blev grupperingen aldrig opdateret igen, og nye
    // højttalere aldrig fundet, før nogen genstartede broen.
    this.system.startTopologyWatch();
    this.system.startDiscoveryWatch(clampNumber(this.config.rediscoverIntervalMs, 60000, 3600000, 300000));

    try {
      await this.system.discover();
    } catch (error) {
      this.log.warn(t('log.discoveryFailed', { message: error.message }));
    }
  }

  /** @private Første gang husstanden er fundet — ved opstart, eller når strømmen er tilbage. */
  _announceHousehold(players) {
    if (this._announced || players.length === 0) return;
    this._announced = true;
    this.log.info(
      t('log.foundPlayers', {
        count: players.length,
        names: players.map((player) => player.name).join(', '),
      }),
    );
    this.system
      .getLibrary()
      .then((library) =>
        // At info, once, at startup: which room served the list and how
        // long it is. When a favourite is reported missing an hour later,
        // this line is what says whether the list was ever there.
        this.log.info(
          t(library.loaded ? 'log.libraryLoaded' : 'log.libraryNotLoaded', {
            favorites: library.favorites.length,
            playlists: library.playlists.length,
            radio: library.radio.length,
            source: library.source || '?',
          }),
        ),
      )
      .catch(() => {});
  }

  /**
   * Which rooms have no explicit level in any music scene.
   *
   * A speaker that nobody has given a volume is almost always one that was
   * added after the scenes were built — surfacing it is how "add a speaker"
   * stays a ten-second job.
   */
  unconfiguredPlayers() {
    const known = new Set();
    for (const scene of this.store.list()) {
      for (const list of ['steps', 'elseSteps', 'offSteps']) {
        for (const step of scene[list] || []) {
          for (const name of Object.keys(step.params?.volumes || {})) known.add(name);
          for (const name of step.params?.members || []) known.add(name);
          for (const name of step.params?.leave || []) known.add(name);
          for (const name of step.target?.names || []) known.add(name);
        }
      }
    }
    return this.system
      .list()
      .map((player) => player.name)
      .filter((name) => !known.has(name));
  }

  /**
   * Give one or more rooms a level in every music scene that has levels.
   * Scenes set to "everyone except…" already include them; this just stops
   * them playing at whatever volume they happened to be left on.
   *
   * @param {string[]} names
   * @param {number|Record<string, number>} volume Either one level for all, or per room.
   */
  async adoptPlayers(names, volume) {
    const rooms = (names || []).map((name) => this.system.resolve(name)?.name).filter(Boolean);
    if (rooms.length === 0) throw new Error(t('error.noKnownSpeakers'));

    const levelFor = (room) => {
      const value = typeof volume === 'object' && volume !== null ? volume[room] : volume;
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error(t('error.invalidVolumeFor', { room }));
      return Math.min(100, Math.max(0, Math.round(number)));
    };
    // Every level is worked out before a single scene is touched. Doing it room
    // by room inside the loop meant a request naming three rooms and giving a
    // level for two of them wrote the first room's level into every scene, then
    // threw — leaving a half-applied change sitting in memory, reported as an
    // error, and quietly persisted by the next unrelated save.
    const levels = new Map(rooms.map((room) => [room, levelFor(room)]));

    const touched = [];
    for (const scene of this.store.list()) {
      let changed = false;
      for (const list of ['steps', 'elseSteps', 'offSteps']) {
        for (const step of scene[list] || []) {
          if (step.action !== 'groupAndPlay') continue;
          const params = step.params || {};
          // A scene that sets no levels at all is deliberately hands-off.
          if (Object.keys(params.volumes || {}).length === 0) continue;
          for (const room of rooms) {
            if (room === params.coordinator) continue;
            if ((params.leave || []).includes(room)) continue;
            params.volumes = { ...(params.volumes || {}), [room]: levels.get(room) };
            if ((params.membersMode || 'all') === 'list' && !(params.members || []).includes(room)) {
              params.members = [...(params.members || []), room];
            }
            changed = true;
          }
        }
      }
      if (changed) {
        this.store.upsert(scene);
        touched.push(scene.name);
      }
    }

    await this.store.save();
    this.syncAccessories();
    return { rooms, scenes: touched, scenesList: this.store.list() };
  }

  stop() {
    this.runner.cancelAll();
    this.activity.flush();
    clearTimeout(this._saveTimer);
    this.store.unwatch();
    this.system.stop();
    this.api_?.stop();
    for (const handler of this.handlers.values()) handler.dispose();
    // Keep-alive sockets would otherwise hold the process open past shutdown.
    agent.destroy();
  }

  // ------------------------------------------------------------- accessories

  /** Bring the published accessories in line with the current scene list. */
  syncAccessories() {
    // A store we could not read is not a user who has deleted all their scenes.
    // Telling those two apart is the difference between waiting for someone to
    // fix a file permission, and removing every switch from Apple Home — which
    // takes each one's room assignment and every automation pointing at it, and
    // no restore brings those back.
    if (this.store.degraded) {
      this.log.warn(t('log.syncSkipped'));
      return;
    }

    const scenes = this.store.list().filter((scene) => !scene.hidden);
    const wanted = new Map();
    for (const scene of scenes) {
      // The namespace is fixed, not the package name: renaming the plugin must
      // not hand every switch a new identity in Apple Home.
      wanted.set(this.api.hap.uuid.generate(`${ACCESSORY_NAMESPACE}:${scene.id}`), scene);
    }

    // Nothing below is written into `handlers` or `cachedAccessories` until the
    // matching HAP call has actually succeeded. Booking it first meant that a
    // failed registration left the plugin certain the switches were published,
    // so it never tried again.
    const toRegister = [];
    const pending = [];
    const toUpdate = [];
    for (const [uuid, scene] of wanted) {
      const cached = this.cachedAccessories.get(uuid);
      if (cached) {
        const before = this._nameFingerprint(cached);
        cached.context.scene = { id: scene.id, name: scene.name };
        const handler = this.handlers.get(scene.id);
        if (handler) handler.update(scene);
        else this.handlers.set(scene.id, new SceneSwitch(this, cached, scene));
        // Homebridge writes its accessory cache only when it is told to. A
        // rename made purely in memory was back to the old name after the next
        // restart — in the log, in the Homebridge UI, and for Siri.
        if (this._nameFingerprint(cached) !== before) toUpdate.push(cached);
        continue;
      }
      const accessory = new this.api.platformAccessory(scene.name, uuid);
      accessory.context.scene = { id: scene.id, name: scene.name };
      // The services have to exist before the accessory is registered, so the
      // handler is built now; it is only *adopted* if the registration works.
      const handler = new SceneSwitch(this, accessory, scene);
      toRegister.push(accessory);
      pending.push({ uuid, scene, accessory, handler });
    }

    const toRemove = [];
    for (const [uuid, accessory] of this.cachedAccessories) {
      if (wanted.has(uuid)) continue;
      toRemove.push({ uuid, accessory });
    }

    if (toRegister.length) {
      try {
        this.api.registerPlatformAccessories(PLUGIN_NAME, this.platformName, toRegister);
        for (const entry of pending) {
          this.handlers.set(entry.scene.id, entry.handler);
          this.cachedAccessories.set(entry.uuid, entry.accessory);
          this.log.info(t('log.accessoryAdded', { name: entry.scene.name }));
        }
      } catch (error) {
        for (const entry of pending) entry.handler.dispose();
        this.log.error(t('log.accessoryAddFailed', { message: error.message || String(error) }));
      }
    }

    if (toRemove.length) {
      try {
        this.api.unregisterPlatformAccessories(
          PLUGIN_NAME,
          this.platformName,
          toRemove.map((entry) => entry.accessory),
        );
        for (const { uuid, accessory } of toRemove) {
          this.cachedAccessories.delete(uuid);
          const sceneId = accessory.context?.scene?.id;
          if (sceneId) {
            this.handlers.get(sceneId)?.dispose();
            this.handlers.delete(sceneId);
          }
          this.log.info(t('log.accessoryRemoved', { name: accessory.displayName }));
        }
      } catch (error) {
        this.log.error(t('log.accessoryRemoveFailed', { message: error.message || String(error) }));
      }
    }

    if (toUpdate.length) {
      try {
        this.api.updatePlatformAccessories?.(toUpdate);
      } catch (error) {
        this.log.debug?.(t('log.accessoryAddFailed', { message: error.message || String(error) }));
      }
    }
  }

  /**
   * Every name HomeKit will be shown for this accessory, as one string.
   *
   * There are two, and only comparing the first missed the one that mattered.
   * The accessory carries a name and so does the switch service inside it, and
   * both are written into Homebridge's accessory cache — but it is the
   * service's that Homebridge validates when it reads that cache back. A scene
   * renamed after it was created kept the service name it was born with, and
   * because the accessory name *had* been updated, nothing here noticed a
   * change and the cache was never rewritten. The old name came back at every
   * restart, for as long as the scene existed.
   *
   * @private
   */
  _nameFingerprint(accessory) {
    const service = accessory.getService?.(this.api.hap.Service.Switch);
    return JSON.stringify([accessory.displayName, service?.displayName ?? '']);
  }

  /** Execution context for one-off step tests from the settings UI. */
  testContext() {
    const controller = new AbortController();
    return {
      system: this.system,
      log: this.log,
      signal: controller.signal,
      snapshots: this.runner.snapshots,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      runScene: async (id) => {
        const result = await this.runner.run(id, { trigger: t('trigger.uiTest') });
        if (!result.ok) {
          throw new Error(result.error || t('error.sceneFailedNested', { name: result.sceneName }));
        }
        return result.sceneName;
      },
    };
  }

  // ----------------------------------------------------------------- presets

  listPresets() {
    return listPresets();
  }

  /**
   * Load a preset. `replace` wipes what is there; `merge` adds alongside.
   * The household is validated first so the user is told about a renamed room
   * before they wonder why one speaker stays silent.
   */
  async applyPreset(id, { mode = 'merge' } = {}) {
    const preset = getPreset(id);
    if (!preset) throw new Error(t('error.unknownPreset', { id }));

    if (this.system.list().length === 0) {
      await this.system.discover({ force: true }).catch(() => {});
    }
    const validation = await validatePreset(preset, this.system);

    const scenes = JSON.parse(JSON.stringify(preset.scenes));
    // A preset may leave a blank where only the live household can answer —
    // which speaker leads the group, for instance.
    preset.hydrate?.(scenes, this.system);
    if (mode === 'replace') this.store.replaceAll(scenes);
    else this.store.merge(scenes);
    await this.store.save();
    this.syncAccessories();

    if (validation.missingRooms.length) {
      this.log.warn(t('log.presetMissingRooms', { names: validation.missingRooms.join(', ') }));
    }
    if (validation.missingFavorites.length) {
      this.log.warn(t('log.presetMissingFavorites', { names: validation.missingFavorites.join(', ') }));
    }

    return {
      scenes: this.store.list(),
      applied: scenes.length,
      validation,
    };
  }
}

function parseHosts(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[\s,;]+/);
  return list.map((entry) => String(entry).trim()).filter(Boolean);
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

module.exports = { SonosControlPlatform };
