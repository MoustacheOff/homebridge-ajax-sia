/** How long the same warning stays quiet once it was shown. */
const QUIET_MS = 60 * 60_000;
/** How many different warnings are remembered; the oldest is forgotten first. */
const MAX_REMEMBERED = 64;

interface Shown {
  at: number;
  hidden: number;
}

/**
 * Lets a warning through once, then at most once an hour: a hub with a wrong key or account resends every message,
 * and so would anything else on the network that sends garbage. What is held back is counted, and said at the next one.
 */
export class WarningThrottle {
  private readonly shown = new Map<string, Shown>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * @param key what makes two warnings the same one; digits are ignored, so "off by 12s" and "off by 13s" are alike.
   * @returns the text to warn with, or `undefined` when this one was shown recently.
   */
  check(key: string, text: string): string | undefined {
    const id = key.replace(/\d+/g, '#');
    const now = this.now();
    const before = this.shown.get(id);
    if (before && now - before.at < QUIET_MS) {
      before.hidden++;
      return undefined;
    }
    // Set again, so that the map stays in the order the warnings were last shown in.
    this.shown.delete(id);
    this.shown.set(id, { at: now, hidden: 0 });
    if (this.shown.size > MAX_REMEMBERED) {
      this.shown.delete(this.shown.keys().next().value!);
    }
    return before && before.hidden > 0 ? `${text} (${before.hidden} like it held back since)` : text;
  }
}
