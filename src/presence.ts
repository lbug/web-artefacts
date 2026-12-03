// Which viewers have an artifact open right now: in memory only, no content,
// just counts. Viewers report on open, on changes and every 20 s; a viewer
// that stops reporting expires. Lets a waiting agent tell "nobody looks" from
// "the user is writing drafts".

/** A viewer that stopped reporting counts as gone after this long. */
export const PRESENCE_TTL_MS = 45_000;
/** Browsers throttle timers in background tabs to once a minute, so hidden viewers get longer. */
export const HIDDEN_PRESENCE_TTL_MS = 150_000;

export interface PresenceReport {
  /** The version the viewer shows. */
  version: number;
  /** Whether the viewer's tab is visible. */
  visible: boolean;
  /** Unsent drafts in the viewer. */
  drafts: number;
}

export interface PresenceSummary {
  /** Open viewers (tabs). */
  viewers: number;
  /** Of those, the ones whose tab is visible. */
  visible: number;
  /** Unsent drafts. Drafts live in the browser and are shared by its tabs, so this is the most any viewer reported, not the sum. */
  drafts: number;
  /** The versions shown, ascending. */
  versions: number[];
}

export class Presence {
  private artifacts = new Map<string, Map<string, PresenceReport & { expires: number }>>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  report(id: string, viewer: string, r: PresenceReport) {
    this.prune(id);
    let viewers = this.artifacts.get(id);
    if (!viewers) this.artifacts.set(id, (viewers = new Map()));
    viewers.set(viewer, { ...r, expires: this.now() + (r.visible ? PRESENCE_TTL_MS : HIDDEN_PRESENCE_TTL_MS) });
  }

  /** The viewer closed the page. */
  leave(id: string, viewer: string) {
    const viewers = this.artifacts.get(id);
    viewers?.delete(viewer);
    if (viewers?.size === 0) this.artifacts.delete(id);
  }

  summary(id: string): PresenceSummary {
    this.prune(id);
    const open = [...(this.artifacts.get(id)?.values() ?? [])];
    return {
      viewers: open.length,
      visible: open.filter((r) => r.visible).length,
      drafts: Math.max(0, ...open.map((r) => r.drafts)),
      versions: [...new Set(open.map((r) => r.version))].sort((a, b) => a - b),
    };
  }

  private prune(id: string) {
    const now = this.now();
    for (const [viewer, r] of this.artifacts.get(id) ?? []) if (r.expires <= now) this.leave(id, viewer);
  }
}
