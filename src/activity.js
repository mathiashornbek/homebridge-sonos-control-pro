'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ACTIVITY_FILE } = require('./settings');

/** Kørsler kommer ofte i klynger; de skrives samlet. */
const WRITE_DELAY_MS = 5000;

/**
 * De seneste kørsler på disk.
 *
 * Kun til opslag. Kan filen ikke læses eller skrives, mister man historikken og
 * intet andet, så her kastes der aldrig.
 */
class ActivityLog {
  /** @param {{dir: string, log: object, delayMs?: number}} options */
  constructor({ dir, log, delayMs = WRITE_DELAY_MS }) {
    this.file = path.join(dir, ACTIVITY_FILE);
    this.log = log;
    this.delayMs = delayMs;
    this._timer = null;
    this._waiting = null;
  }

  /** @returns {object[]} Nyeste først. */
  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const entries = Array.isArray(parsed?.history) ? parsed.history : [];
      // Siden tegner felterne direkte, så en halv post er værre end ingen.
      return entries.filter((entry) => entry && typeof entry.sceneName === 'string' && Array.isArray(entry.steps));
    } catch (error) {
      if (error.code !== 'ENOENT') this.log.debug?.(`${ACTIVITY_FILE}: ${error.message}`);
      return [];
    }
  }

  /** @param {object[]} history */
  save(history) {
    this._waiting = history;
    if (this._timer) return;
    this._timer = setTimeout(() => this.flush(), this.delayMs);
    this._timer.unref?.();
  }

  /** Skriv nu. Synkront, fordi den også kaldes, når broen lukker ned. */
  flush() {
    clearTimeout(this._timer);
    this._timer = null;
    if (!this._waiting) return;
    const history = this._waiting;
    this._waiting = null;
    const temp = `${this.file}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify({ history })}\n`, 'utf8');
      fs.renameSync(temp, this.file);
    } catch (error) {
      this.log.debug?.(`${ACTIVITY_FILE}: ${error.message}`);
    }
  }
}

module.exports = { ActivityLog };
