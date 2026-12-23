import { LitElement, html, nothing, unsafeCSS } from 'lit';
import { property, state } from 'lit/decorators.js';
import {
  CustomCardSuggestion,
  HomeAssistant,
  LovelaceCard,
  LovelaceCardEditor,
  WindyCardConfig,
  LovelaceGridOptions,
} from './types.js';
import { localize } from './localize.js';
import { normalizeConfig } from './utils.js';
import cardStyles from './styles/card.styles.scss';
import { ELEMENT_NAME, EDITOR_ELEMENT_NAME } from './constants.js';
import { resolveEntity } from './entity.js';
import {
  hasFixedProduct,
  isKnownOverlay,
  isAccumulationOverlay,
  isImageryOverlay,
  normalizeOverlay,
  supportsElevation,
} from './overlays.js';

type ViewMode = 'map' | 'forecast';

const EMBED_URL = 'https://embed.windy.com/embed.html';
/**
 * Windy needs scripts and its own origin to run, and popups for its attribution links.
 * Everything else (top navigation, downloads, modals) stays blocked.
 */
// How long a frame may take to fire `load` before the card offers a retry, and the minimum gap
// between automatic retries triggered by `online` / `visibilitychange`.
const FRAME_STALL_MS = 15000;
const AUTO_RELOAD_MIN_MS = 30000;

const IFRAME_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox';

/** Common ratios as YAML 1.1 reads them unquoted: `16:9` is the base-60 number 969. */
const SEXAGESIMAL_RATIOS: Record<number, string> = {
  61: '1:1',
  121: '2:1',
  182: '3:2',
  243: '4:3',
  969: '16:9',
  1269: '21:9',
};

const isLatitude = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 90;
const isLongitude = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 180;

export class WindyCard extends LitElement implements LovelaceCard {
  @property({ attribute: false }) public hass!: HomeAssistant;
  @state() private _config!: WindyCardConfig;
  @state() private _mode: ViewMode = 'map';
  @state() private _isStatic: boolean = false;
  @state() private _isFullscreen: boolean = false;
  @state() private _mapUrl: string = '';
  @state() private _forecastUrl: string = '';

  @state() private _loopIndex: number = 0;
  @state() private _loopPaused: boolean = false;

  private _lastUpdateTime: number = 0;
  private _throttleTimer?: ReturnType<typeof setTimeout>;
  private _pendingMapUrl: string = '';
  private _pendingForecastUrl: string = '';
  private _bypassThrottle: boolean = false;
  private _loopTimer?: ReturnType<typeof setInterval>;
  private _trackerCentre?: { lat: number; lon: number };
  private _lastLoopParams?: { overlays: string[]; delay: number };
  private _insecureContextWarned: boolean = false;

  // Windy can be blocked or unreachable (ad blocker, offline, DNS). The iframe is cross-origin,
  // so its state cannot be read: a frame that Windy has not confirmed (see _handleFrameLoad) after
  // FRAME_STALL_MS, or that loaded while the browser was offline, is treated as stalled and gets a retry notice.
  @state() private _stalled: boolean = false;
  private _frameSrc = new WeakMap<HTMLIFrameElement, string>();
  private _confirmedFrames = new WeakSet<HTMLIFrameElement>();
  private _frameTimers = new Map<HTMLIFrameElement, ReturnType<typeof setTimeout>>();
  private _lastAutoReload: number = 0;

  public setConfig(config: WindyCardConfig): void {
    if (!config) {
      throw new Error('Invalid configuration');
    }
    const newConfig = normalizeConfig(config);

    if (newConfig.overlay_loop_delay !== undefined) {
      const delay = Number(newConfig.overlay_loop_delay);
      newConfig.overlay_loop_delay = delay >= 1 ? delay : 30;
    }

    if (newConfig.aspect_ratio !== undefined && typeof newConfig.aspect_ratio !== 'string') {
      // YAML 1.1 reads an unquoted `16:9` as a base-60 number (16 * 60 + 9 = 969).
      const raw: unknown = newConfig.aspect_ratio;
      const restored = typeof raw === 'number' ? SEXAGESIMAL_RATIOS[raw] : undefined;
      if (!restored) {
        throw new Error(
          `Invalid aspect_ratio ${JSON.stringify(raw)}: write the ratio as a quoted string, e.g. aspect_ratio: '16:9'`,
        );
      }
      newConfig.aspect_ratio = restored;
    }

    if (newConfig.location !== this._config?.location) this._trackerCentre = undefined;
    this._config = newConfig;
    if (config.default_mode === 'forecast' || config.default_mode === 'forecast_only') {
      this._mode = 'forecast';
    } else {
      this._mode = 'map';
    }

    this._isStatic = !!newConfig.static_map;
    this._bypassThrottle = true;
    this._updateUrls(true);
    this._warnIfInsecureContext();
  }

  /**
   * Outside a secure context the browser drops the delegated geolocation permission
   * without a prompt, an error, or any visible change, so the option looks broken
   * rather than unavailable. Say so once per card instead of failing silently.
   */
  private _warnIfInsecureContext(): void {
    if (this._insecureContextWarned || !this._config?.allow_geolocation || window.isSecureContext) {
      return;
    }
    this._insecureContextWarned = true;
    console.warn(
      `${ELEMENT_NAME}: "allow_geolocation" has no effect on ${window.location.origin} because it is not a secure context. ` +
        'Browsers only grant geolocation over HTTPS (or localhost), so Windy keeps locating the viewer by IP address.',
    );
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this._warnIfInsecureContext();
    this._setupLoopTimer();
    document.addEventListener('fullscreenchange', this._handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', this._handleFullscreenChange);
    window.addEventListener('online', this._handleReconnect);
    document.addEventListener('visibilitychange', this._handleReconnect);
    // disconnectedCallback dropped the stall clocks and any deferred move. Naming `_config` gets this
    // past shouldUpdate() even when a new `hass` arrives in the same batch.
    if (this.hasUpdated) this.requestUpdate('_config');
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this._throttleTimer) {
      clearTimeout(this._throttleTimer);
      this._throttleTimer = undefined;
    }
    if (this._loopTimer) {
      clearInterval(this._loopTimer);
      this._loopTimer = undefined;
    }
    document.removeEventListener('fullscreenchange', this._handleFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', this._handleFullscreenChange);
    window.removeEventListener('keydown', this._handleFullscreenKeyDown);
    window.removeEventListener('online', this._handleReconnect);
    document.removeEventListener('visibilitychange', this._handleReconnect);
    this._clearFrameTimers();
    if (this._isFullscreen) {
      this._isFullscreen = false;
      this._exitNativeFullscreen();
    }
  }

  /**
   * Home Assistant sets a new `hass` whenever any entity in the house changes. State objects keep
   * their identity while they do not change, so comparing the parts the card reads is enough.
   */
  protected shouldUpdate(changedProperties: Map<string | number | symbol, unknown>): boolean {
    const old = changedProperties.get('hass') as HomeAssistant | undefined;
    if (changedProperties.size !== 1 || !old || !this.hass) return true;
    return (
      old.language !== this.hass.language ||
      old.config !== this.hass.config ||
      [this._config?.location, this._config?.overlay_entity].some(
        (entityId) => entityId && old.states?.[entityId] !== this.hass.states?.[entityId],
      )
    );
  }

  protected willUpdate(changedProperties: Map<string | number | symbol, unknown>): void {
    super.willUpdate(changedProperties);

    if (changedProperties.has('_config')) {
      const newLoop = this._config?.overlay_loop || [];
      const newDelay = this._config?.overlay_loop_delay ?? 30;

      const oldParams = this._lastLoopParams;
      const isLoopEqual =
        oldParams &&
        oldParams.overlays.length === newLoop.length &&
        oldParams.overlays.every((val, i) => val === newLoop[i]) &&
        oldParams.delay === newDelay;

      if (!isLoopEqual) {
        this._lastLoopParams = { overlays: [...newLoop], delay: newDelay };
        this._loopIndex = 0;
        this._loopPaused = false;
        this._setupLoopTimer();
      }
    }

    if (
      changedProperties.has('hass') ||
      changedProperties.has('_config') ||
      changedProperties.has('_loopIndex') ||
      this._bypassThrottle
    ) {
      const force = this._bypassThrottle || changedProperties.has('_loopIndex');
      this._updateUrls(force);
      this._bypassThrottle = false;
    }
  }

  private _setupLoopTimer(): void {
    if (this._loopTimer) {
      clearInterval(this._loopTimer);
      this._loopTimer = undefined;
    }

    const loop = this._config?.overlay_loop;
    if (Array.isArray(loop) && loop.length > 1 && !this._loopPaused) {
      const delay = (this._config?.overlay_loop_delay ?? 30) * 1000;
      this._loopTimer = setInterval(() => {
        // Each step is a full Windy reload; a background tab or minimised window would take
        // ~120 of them an hour for nobody to see.
        if (document.hidden) return;
        this._loopIndex = (this._loopIndex + 1) % loop.length;
      }, delay);
    }
  }

  private _updateUrls(force: boolean = false): void {
    const targetMapUrl = this._computeMapUrl();
    const targetForecastUrl = this._computeForecastUrl();

    if (targetMapUrl !== this._mapUrl || targetForecastUrl !== this._forecastUrl) {
      const updateInterval = this._config?.update_interval ?? 0;
      if (updateInterval <= 0 || force || !this._mapUrl) {
        this._mapUrl = targetMapUrl;
        this._forecastUrl = targetForecastUrl;
        this._lastUpdateTime = Date.now();
        if (this._throttleTimer) {
          clearTimeout(this._throttleTimer);
          this._throttleTimer = undefined;
        }
      } else {
        const now = Date.now();
        const timeSinceLastUpdate = now - this._lastUpdateTime;
        this._pendingMapUrl = targetMapUrl;
        this._pendingForecastUrl = targetForecastUrl;

        if (timeSinceLastUpdate >= updateInterval * 1000) {
          this._mapUrl = targetMapUrl;
          this._forecastUrl = targetForecastUrl;
          this._lastUpdateTime = now;
          if (this._throttleTimer) {
            clearTimeout(this._throttleTimer);
            this._throttleTimer = undefined;
          }
        } else if (!this._throttleTimer) {
          const remaining = updateInterval * 1000 - timeSinceLastUpdate;
          this._throttleTimer = setTimeout(() => {
            this._mapUrl = this._pendingMapUrl;
            this._forecastUrl = this._pendingForecastUrl;
            this._lastUpdateTime = Date.now();
            this._throttleTimer = undefined;
          }, remaining);
        }
      }
    } else if (this._throttleTimer) {
      // Back where the map already is: the deferred move is stale.
      clearTimeout(this._throttleTimer);
      this._throttleTimer = undefined;
    }
  }

  public static async getConfigElement(): Promise<LovelaceCardEditor> {
    await import('./editor.js');
    return document.createElement(EDITOR_ELEMENT_NAME) as unknown as LovelaceCardEditor;
  }

  /**
   * What "Add card" starts the user off with.
   *
   * Only keys that differ from what the card does anyway: a stub that restates the
   * defaults writes them into the user's dashboard as noise, and worse, pins them - the
   * day a default changes, every card added before that day keeps the old value with
   * nobody having chosen it. `aspect_ratio` is the one real choice here, since without
   * it the map falls back to a fixed pixel height instead of following the column.
   *
   * Home Assistant may call this before it has a `hass` to give, so nothing here may
   * assume one.
   */
  public static getStubConfig(hass?: HomeAssistant, entities?: string[]): Record<string, unknown> {
    const stub: Record<string, unknown> = { aspect_ratio: '16:9' };

    // A zone the user drew is a place worth centring on. `zone.home` is not offered:
    // the card already falls back to the instance's own coordinates, so naming it would
    // only bake in what happens anyway.
    const candidates = entities?.length ? entities : Object.keys(hass?.states ?? {});
    const location = candidates.find((entityId) => entityId.startsWith('zone.') && entityId !== 'zone.home');
    if (location) {
      stub.location = location;
    }

    return stub;
  }

  /**
   * The card the picker suggests for an entity (Home Assistant 2026.6+), or null.
   *
   * Only for a zone, and only one that carries usable coordinates: the map centres on the
   * zone's `latitude`/`longitude`, so a zone without them would preview a map of somewhere
   * else. Passive zones qualify too - passive only keeps a zone out of presence detection,
   * its coordinates are as good as any other zone's. `zone.home` qualifies as well, and gets
   * `getStubConfig`'s answer for it: no `location`, because the card centres on the
   * instance's own coordinates by itself, and those are what `zone.home` is made from.
   *
   * The config is `getStubConfig`'s for that entity, so the preview is the card the picker
   * would otherwise create. `location` rather than the deprecated `zone_entity`, which
   * `setConfig` would only migrate to `location` anyway.
   *
   * Home Assistant catches a throw here, but nothing in it may throw regardless.
   */
  public static getEntitySuggestion(hass: HomeAssistant | undefined, entityId: string): CustomCardSuggestion | null {
    if (typeof entityId !== 'string' || !entityId.startsWith('zone.')) return null;
    const attributes = hass?.states?.[entityId]?.attributes;
    if (!isLatitude(attributes?.latitude) || !isLongitude(attributes?.longitude)) return null;
    return { config: { type: `custom:${ELEMENT_NAME}`, ...WindyCard.getStubConfig(hass, [entityId]) } };
  }

  public getCardSize(): number {
    return 10;
  }

  /**
   * Sections dashboards lay cards out in grid rows instead of letting them size
   * themselves, and a card that does not answer is given a default box that has nothing
   * to do with the map inside it.
   *
   * `rows: 'auto'` rather than the panel height plus the tab strip plus the padding
   * converted into rows. That sum had to be kept in step with the card's own layout by
   * hand, and it could not be right at all where `aspect_ratio` is set: the height then
   * follows the column width, which is not knowable here, so it fell back to the default
   * height and reserved a box of the wrong size. Whether the panel is sized by an
   * explicit height or by an aspect ratio's padding, both are intrinsic - Home Assistant
   * measures the rendered card and gets either one right.
   */
  public getGridOptions(): LovelaceGridOptions {
    return { columns: 'full', min_columns: 6, rows: 'auto', min_rows: 2 };
  }

  private get _isMapOnly(): boolean {
    return this._config.default_mode === 'map_only';
  }

  private get _isForecastOnly(): boolean {
    return this._config.default_mode === 'forecast_only';
  }

  private _handleTabKeyDown(ev: KeyboardEvent): void {
    const tabs = ['map', 'forecast'] as ViewMode[];
    const currentIndex = tabs.indexOf(this._mode);

    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      const nextIndex = (currentIndex + 1) % tabs.length;
      this._mode = tabs[nextIndex];
      this._focusTab(this._mode);
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      const nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
      this._mode = tabs[nextIndex];
      this._focusTab(this._mode);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      this._mode = tabs[0];
      this._focusTab(this._mode);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      this._mode = tabs[tabs.length - 1];
      this._focusTab(this._mode);
    }
  }

  private _focusTab(mode: ViewMode): void {
    this.updateComplete.then(() => {
      const tab = this.shadowRoot?.querySelector(`.mode-tab[data-mode="${mode}"]`) as HTMLElement;
      tab?.focus();
    });
  }

  /** Resolve overlay from entity state or explicit config value */
  private _getOverlay(): string {
    let rawOverlay: string;
    const loop = this._config.overlay_loop;
    if (Array.isArray(loop) && loop.length > 0) {
      const idx = this._loopIndex % loop.length;
      rawOverlay = (loop[idx] ?? 'wind').toLowerCase();
    } else {
      rawOverlay = (this._config.overlay ?? 'wind').toLowerCase();
      // Only a usable state that actually names a layer replaces the configured one -
      // anything else keeps the fallback and is reported by _entityProblems() instead.
      if (this._config.overlay_entity) {
        const resolved = resolveEntity(this.hass, this._config.overlay_entity);
        if (resolved.ok && isKnownOverlay(resolved.state)) {
          rawOverlay = resolved.state.toLowerCase();
        }
      }
    }

    return normalizeOverlay(rawOverlay);
  }

  /** Resolve map center lat/lon from zone entity or explicit config values */
  private _getLocation(): { lat: number; lon: number } {
    const defaultLat = this.hass?.config?.latitude ?? 51.9503;
    const defaultLon = this.hass?.config?.longitude ?? 7.9855;

    // Deliberately not resolved through resolveEntity(): the map needs coordinates, not a state.
    const locationEntity = this._config.location ? this.hass?.states?.[this._config.location] : undefined;
    if (locationEntity) {
      const lat = locationEntity.attributes['latitude'] as number | undefined;
      const lon = locationEntity.attributes['longitude'] as number | undefined;
      if (lat !== undefined && lon !== undefined) {
        // A tracker reports a new fix every few metres, and each distinct value would build
        // a new iframe URL and reload Windy. Three decimals (about 100 m) are far finer than
        // any map zoom this card allows, so rounding keeps the frame still while moving.
        // Rounding alone flips on every fix when a parked phone sits near x.xxx5, so the
        // centre only moves once the fix is about 200 m away from it.
        const last = this._trackerCentre;
        if (last && Math.abs(lat - last.lat) < 0.002 && Math.abs(lon - last.lon) < 0.002) return last;
        this._trackerCentre = { lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 };
        return this._trackerCentre;
      }
    }

    // Home Assistant drops the coordinates of an unavailable tracker, so the map stays where it was.
    if (this._trackerCentre) return this._trackerCentre;

    return {
      lat: this._config.latitude ?? defaultLat,
      lon: this._config.longitude ?? defaultLon,
    };
  }

  /** Convert aspect_ratio string like "16:9" to a CSS padding-bottom percentage */
  private _getRatioPadding(): string | null {
    if (this._isForecastOnly) return null;
    const ratio = this._config.aspect_ratio;
    if (!ratio) return null;
    const parts = ratio.split(':');
    if (parts.length !== 2) return null;
    const w = parseFloat(parts[0]);
    const h = parseFloat(parts[1]);
    if (!w || !h) return null;
    return `${((h / w) * 100).toFixed(4)}%`;
  }

  /**
   * The entity options that cannot be used right now, with the reason.
   *
   * Recomputed on every render from `hass` and the config rather than remembered, so it
   * cannot go stale and needs no reactive state of its own.
   */
  private _entityProblems(): { entityId: string; reason: string; value?: string }[] {
    const problems: { entityId: string; reason: string; value?: string }[] = [];
    const loop = this._config.overlay_loop;
    const loopWins = Array.isArray(loop) && loop.length > 0;

    // The loop overrides the entity, so a broken entity is not worth a row while it runs.
    if (this._config.overlay_entity && !loopWins) {
      const resolved = resolveEntity(this.hass, this._config.overlay_entity);
      if (!resolved.ok) {
        problems.push({ entityId: resolved.entityId, reason: resolved.reason });
      } else if (!isKnownOverlay(resolved.state)) {
        problems.push({ entityId: this._config.overlay_entity, reason: 'unknown_value', value: resolved.state });
      }
    }

    if (this._config.location) {
      const attributes = this.hass?.states?.[this._config.location]?.attributes;
      if (attributes?.['latitude'] === undefined || attributes['longitude'] === undefined) {
        // Any domain may carry coordinates, so this is about the attributes, not the domain. An entity
        // without a usable state has none, and then the state is the reason worth naming.
        const resolved = resolveEntity(this.hass, this._config.location);
        problems.push({ entityId: this._config.location, reason: resolved.ok ? 'no_coordinates' : resolved.reason });
      }
    }

    return problems;
  }

  private _renderEntityProblems() {
    const problems = this._entityProblems();
    if (!problems.length) return nothing;

    return html`
      <div class="entity-problems">
        ${problems.map(
          (problem) => html`
            <div class="entity-problem" role="alert">
              <ha-icon icon="mdi:alert-outline"></ha-icon>
              <span
                >${localize(this.hass, `component.windy-card.card.entity_problem.${problem.reason}`, {
                  entity: problem.entityId,
                  value: problem.value ?? '',
                })}</span
              >
            </div>
          `,
        )}
      </div>
    `;
  }

  protected render() {
    if (!this._config || !this.hass) {
      return html``;
    }

    const noPadding = this._config.no_padding;

    // map_only: render only the map, no toggle
    if (this._isMapOnly) {
      return html`
        <ha-card .header=${this._config.title} class=${noPadding ? 'no-padding' : ''}>
          <div class="card-content">
            ${this._renderEntityProblems()}
            <div class="content">${this._renderMap()}</div>
          </div>
        </ha-card>
      `;
    }

    // forecast_only: render only the forecast widget, no toggle
    if (this._isForecastOnly) {
      return html`
        <ha-card .header=${this._config.title} class=${noPadding ? 'no-padding' : ''}>
          <div class="card-content">
            ${this._renderEntityProblems()}
            <div class="content">${this._renderForecast()}</div>
          </div>
        </ha-card>
      `;
    }

    // map + forecast with toggle
    return html`
      <ha-card .header=${this._config.title} class=${noPadding ? 'no-padding' : ''}>
        <div class="card-content">
          ${this._renderEntityProblems()}
          <div class="modes" role="tablist" aria-orientation="horizontal" @keydown=${this._handleTabKeyDown}>
            <button
              role="tab"
              aria-selected=${this._mode === 'map'}
              aria-controls="map-panel"
              id="map-tab"
              tabindex="0"
              data-mode="map"
              class="mode-tab ${this._mode === 'map' ? 'active' : ''}"
              @click=${() => (this._mode = 'map')}
            >
              ${localize(this.hass, 'component.windy-card.card.map')}
            </button>
            <button
              role="tab"
              aria-selected=${this._mode === 'forecast'}
              aria-controls="forecast-panel"
              id="forecast-tab"
              tabindex="0"
              data-mode="forecast"
              class="mode-tab ${this._mode === 'forecast' ? 'active' : ''}"
              @click=${() => (this._mode = 'forecast')}
            >
              ${localize(this.hass, 'component.windy-card.card.forecast')}
            </button>
          </div>
          <div class="content" role="tabpanel" id="${this._mode}-panel" aria-labelledby="${this._mode}-tab">
            ${this._mode === 'map' ? this._renderMap() : this._renderForecast()}
          </div>
        </div>
      </ha-card>
    `;
  }

  private _resetMap(e: Event) {
    if (e.currentTarget) {
      const container = (e.currentTarget as HTMLElement).closest('.iframe-container');
      const iframe = container?.querySelector('iframe');
      if (iframe) this._reloadFrame(iframe);
    }
  }

  /**
   * Forces an iframe to reload its current source. Setting `src` to the same value navigates
   * again; a detour through about:blank would let Lit render in between and record the blank
   * page as the frame's source, so the next update re-armed the stall clock on a healthy frame.
   */
  private _reloadFrame(iframe: HTMLIFrameElement): void {
    const currentSrc = iframe.getAttribute('src');
    if (currentSrc) {
      iframe.src = currentSrc;
      this._watchFrame(iframe);
    }
  }

  private get _frames(): HTMLIFrameElement[] {
    return Array.from(this.renderRoot?.querySelectorAll('iframe') ?? []);
  }

  private _clearFrameTimers(): void {
    this._frameTimers.forEach((timer) => clearTimeout(timer));
    this._frameTimers.clear();
  }

  /** Starts (or restarts) the "did Windy ever answer" clock for a frame. */
  private _watchFrame(iframe: HTMLIFrameElement): void {
    this._confirmedFrames.delete(iframe);
    const pending = this._frameTimers.get(iframe);
    if (pending) clearTimeout(pending);
    this._frameTimers.set(
      iframe,
      setTimeout(() => {
        this._frameTimers.delete(iframe);
        this._stalled = true;
      }, FRAME_STALL_MS),
    );
  }

  /**
   * Chrome fires `load` for its own error page too when a blocker refuses the request, so a
   * `load` alone is not proof that Windy answered. The
   * frame is cross-origin and Windy sends no postMessage, so the card confirms with a no-cors
   * request to the same URL (without the query): it resolves (opaque) only when the request
   * reached the network and rejects when it is blocked or offline. The stall clock keeps running
   * until that probe succeeds, which also covers a probe that hangs.
   */
  private _handleFrameLoad = (e: Event): void => {
    const iframe = e.currentTarget as HTMLIFrameElement;
    const src = iframe.getAttribute('src') ?? '';
    if (!src) return;
    if (navigator.onLine === false) {
      this._clearFrameTimer(iframe);
      this._stalled = true;
      return;
    }
    if (typeof fetch !== 'function') {
      this._confirmFrame(iframe);
      return;
    }
    let probeUrl = src;
    try {
      const url = new URL(src, window.location.href);
      probeUrl = url.origin + url.pathname;
    } catch {
      /* keep src */
    }
    fetch(probeUrl, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' }).then(
      () => {
        if (iframe.getAttribute('src') === src) this._confirmFrame(iframe);
      },
      () => {
        if (iframe.getAttribute('src') !== src) return;
        this._clearFrameTimer(iframe);
        this._stalled = true;
      },
    );
  };

  private _clearFrameTimer(iframe: HTMLIFrameElement): void {
    const pending = this._frameTimers.get(iframe);
    if (pending) clearTimeout(pending);
    this._frameTimers.delete(iframe);
  }

  private _confirmFrame(iframe: HTMLIFrameElement): void {
    this._clearFrameTimer(iframe);
    this._confirmedFrames.add(iframe);
    if (this._frameTimers.size === 0) this._stalled = false;
  }

  /** Back online or the tab is visible again: retry a stalled card, but not in a tight loop. */
  private _handleReconnect = (): void => {
    if (document.visibilityState === 'hidden' || navigator.onLine === false || !this._stalled) return;
    const now = Date.now();
    if (now - this._lastAutoReload < AUTO_RELOAD_MIN_MS) return;
    this._lastAutoReload = now;
    this._retryFrames();
  };

  private _retryFrames = (): void => {
    this._stalled = false;
    this._frames.forEach((iframe) => this._reloadFrame(iframe));
  };

  /** Registers frames whose src Lit just set or changed with the stall clock. */
  protected updated(changedProperties: Map<string | number | symbol, unknown>): void {
    super.updated(changedProperties);
    const frames = this._frames;
    // A frame Lit removed (e.g. on a tab switch) must not keep its clock, or it flags the card later.
    for (const iframe of [...this._frameTimers.keys()]) {
      if (!frames.includes(iframe)) this._clearFrameTimer(iframe);
    }
    for (const iframe of frames) {
      const src = iframe.getAttribute('src') ?? '';
      if (this._frameSrc.get(iframe) !== src) {
        this._frameSrc.set(iframe, src);
        if (src) this._watchFrame(iframe);
      } else if (src && !this._stalled && !this._confirmedFrames.has(iframe) && !this._frameTimers.has(iframe)) {
        // Reconnected: disconnectedCallback dropped this frame's clock but its src did not change.
        this._watchFrame(iframe);
      }
    }
  }

  /** A loop of one layer never advances, so there is nothing to pause. */
  private get _hasLoop(): boolean {
    const loop = this._config?.overlay_loop;
    return Array.isArray(loop) && loop.length > 1;
  }

  /** Pausing holds the current layer; playing restarts the timer, so it gets a full delay again. */
  private _toggleLoop(e: Event) {
    e.preventDefault();
    this._loopPaused = !this._loopPaused;
    this._setupLoopTimer();
  }

  private _toggleStatic(e: Event) {
    e.preventDefault();
    this._isStatic = !this._isStatic;
  }

  private get _fullscreenEnabled(): boolean {
    return !this._config?.hide_fullscreen_button;
  }

  /** The element the browser currently shows natively fullscreen, if any. */
  private get _nativeFullscreenElement(): Element | null {
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    return document.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
  }

  /**
   * Native fullscreen is a bonus, not the mechanism: it also hides the browser chrome,
   * but it is unavailable in several webviews (notably iOS) and can be blocked by
   * permissions policy. The `.fullscreen` CSS overlay covers the viewport on its own,
   * so a rejected request is not an error.
   */
  private _requestNativeFullscreen(el: HTMLElement): void {
    const target = el as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };
    const request = target.requestFullscreen ?? target.webkitRequestFullscreen;
    if (typeof request !== 'function') return;
    Promise.resolve(request.call(target)).catch(() => undefined);
  }

  private _exitNativeFullscreen(): void {
    if (!this._nativeFullscreenElement) return;
    const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> | void };
    const exit = document.exitFullscreen ?? doc.webkitExitFullscreen;
    if (typeof exit !== 'function') return;
    Promise.resolve(exit.call(document)).catch(() => undefined);
  }

  /** Keep our state in sync when the browser leaves native fullscreen on its own (Esc, gesture). */
  private _handleFullscreenChange = (): void => {
    if (this._isFullscreen && !this._nativeFullscreenElement) {
      this._exitFullscreen();
    }
  };

  /** Escape is handled by the browser in native fullscreen, but not by the CSS overlay fallback. */
  private _handleFullscreenKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape' && this._isFullscreen) {
      this._exitFullscreen();
    }
  };

  private _enterFullscreen(container: HTMLElement | null): void {
    this._isFullscreen = true;
    window.addEventListener('keydown', this._handleFullscreenKeyDown);
    if (container) {
      this._requestNativeFullscreen(container);
    }
  }

  private _exitFullscreen(): void {
    this._isFullscreen = false;
    window.removeEventListener('keydown', this._handleFullscreenKeyDown);
    this._exitNativeFullscreen();
  }

  private _toggleFullscreen(e: Event) {
    e.preventDefault();
    e.stopPropagation();
    if (this._isFullscreen) {
      this._exitFullscreen();
      return;
    }
    const container = (e.currentTarget as HTMLElement)?.closest('.iframe-container') as HTMLElement | null;
    this._enterFullscreen(container);
  }

  /**
   * Double-click/tap to toggle fullscreen. This only reaches us while the interaction
   * lock is on — an interactive Windy iframe swallows the gesture itself.
   */
  private _handleContainerDblClick(e: Event) {
    if (!this._fullscreenEnabled) return;
    if ((e.target as HTMLElement)?.closest?.('.action-button')) return;
    if (this._isFullscreen) {
      this._exitFullscreen();
      return;
    }
    this._enterFullscreen(e.currentTarget as HTMLElement | null);
  }

  private _renderIframeWithWrapper(
    url: string,
    defaultHeight: number,
    title: string,
    showResetButton: boolean = false,
    respectStaticLock: boolean = true,
    allowFullscreen: boolean = false,
    useAspectRatio: boolean = true,
  ) {
    // `aspect_ratio` sizes the map. The spot forecast is a widget of its own with a fixed
    // layout, so stretching it to the map's ratio only padded it with empty space.
    const ratioPadding = useAspectRatio ? this._getRatioPadding() : null;
    const height = this._config.height;
    const isFullscreen = allowFullscreen && this._isFullscreen;

    // The static/lock toggle is meant to stop the map from hijacking page scroll/pan
    // gestures. It has no equivalent problem in the forecast panel, which should always
    // stay scrollable, so only the map iframe should ever get pointer-events disabled.
    const pointerEvents = respectStaticLock && this._isStatic ? 'pointer-events: none;' : '';

    // Lets Windy locate the viewer by GPS instead of by IP, which is what puts the radar
    // overlay's location dot in the right place.
    const allow = this._config.allow_geolocation ? 'geolocation' : nothing;

    // Every toolbar button is an icon and nothing else, so without a label a screen
    // reader announces "button" and no more. The label is the same string the tooltip
    // shows, and the two toggles also say which way they currently stand.
    const resetLabel = localize(this.hass, 'component.windy-card.card.reset_map') ?? 'Reset Map';
    const resetButton = showResetButton
      ? html`<button
          class="action-button reset-button"
          @click=${this._resetMap}
          title="${resetLabel}"
          aria-label="${resetLabel}"
        >
          <ha-icon icon="mdi:crosshairs-gps" aria-hidden="true"></ha-icon>
        </button>`
      : '';

    // Only meaningful where the lock actually disables interaction (the map) — showing it
    // on the forecast panel would suggest it does something there, which it no longer does.
    const staticLabel = this._isStatic
      ? (localize(this.hass, 'component.windy-card.card.enable_interaction') ?? 'Enable Interaction')
      : (localize(this.hass, 'component.windy-card.card.disable_interaction') ?? 'Disable Interaction');
    const toggleStaticButton = respectStaticLock
      ? html`<button
          class="action-button static-toggle-button ${this._isStatic ? 'is-active' : ''}"
          @click=${this._toggleStatic}
          title="${staticLabel}"
          aria-label="${staticLabel}"
          aria-pressed="${this._isStatic}"
        >
          <ha-icon icon="${this._isStatic ? 'mdi:lock' : 'mdi:lock-open-variant'}" aria-hidden="true"></ha-icon>
        </button>`
      : '';

    // The icon and highlight show the loop's state, not the action: a play triangle
    // would be confused with Windy's own timeline play button inside the frame.
    const loopRunning = !this._loopPaused;
    const loopLabel = loopRunning
      ? (localize(this.hass, 'component.windy-card.card.stop_loop') ?? 'Stop layer loop')
      : (localize(this.hass, 'component.windy-card.card.start_loop') ?? 'Start layer loop');
    const loopButton =
      respectStaticLock && this._hasLoop
        ? html`<button
            class="action-button loop-toggle-button ${loopRunning ? 'is-active' : ''}"
            @click=${this._toggleLoop}
            title="${loopLabel}"
            aria-label="${loopLabel}"
            aria-pressed="${loopRunning}"
          >
            <ha-icon icon="${loopRunning ? 'mdi:repeat' : 'mdi:repeat-off'}" aria-hidden="true"></ha-icon>
          </button>`
        : '';

    const fullscreenLabel = this._isFullscreen
      ? (localize(this.hass, 'component.windy-card.card.exit_fullscreen') ?? 'Exit full screen')
      : (localize(this.hass, 'component.windy-card.card.fullscreen') ?? 'Full screen');
    const fullscreenButton =
      allowFullscreen && this._fullscreenEnabled
        ? html`<button
            class="action-button fullscreen-button ${this._isFullscreen ? 'is-active' : ''}"
            @click=${this._toggleFullscreen}
            title="${fullscreenLabel}"
            aria-label="${fullscreenLabel}"
            aria-pressed="${this._isFullscreen}"
          >
            <ha-icon
              icon="${this._isFullscreen ? 'mdi:fullscreen-exit' : 'mdi:fullscreen'}"
              aria-hidden="true"
            ></ha-icon>
          </button>`
        : '';

    const retryLabel = localize(this.hass, 'component.windy-card.card.retry') ?? 'Retry';
    const stalledNotice = this._stalled
      ? html`<div class="frame-notice" role="status">
          <span
            >${
              localize(this.hass, 'component.windy-card.card.frame_stalled') ??
              'Windy did not respond. It may be blocked or you may be offline.'
            }</span
          >
          <button class="frame-retry" @click=${this._retryFrames}>${retryLabel}</button>
        </div>`
      : nothing;

    const dblClickHandler = allowFullscreen ? this._handleContainerDblClick : undefined;

    // Fullscreen overrides the inline geometry rather than swapping templates, so Lit keeps
    // the same iframe element alive and the map does not reload when entering/leaving.
    const fullscreenGeometry = 'position: fixed; inset: 0; width: auto; height: auto; padding: 0;';

    if (ratioPadding && !height) {
      return html`
        <div
          class="iframe-container ratio-wrapper ${isFullscreen ? 'fullscreen' : ''}"
          style="${
            isFullscreen
              ? fullscreenGeometry
              : `padding-bottom: ${ratioPadding}; position: relative; width: 100%; height: 0;`
          }"
          @dblclick=${dblClickHandler}
        >
          <iframe
            style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; border: none; ${pointerEvents}"
            src="${url}"
            title="${title}"
            allow="${allow}"
            sandbox="${IFRAME_SANDBOX}"
            @load=${this._handleFrameLoad}
          ></iframe>
          <div class="action-buttons">${resetButton} ${loopButton} ${toggleStaticButton} ${fullscreenButton}</div>
          ${stalledNotice}
        </div>
      `;
    }

    return html`
      <div
        class="iframe-container ${isFullscreen ? 'fullscreen' : ''}"
        style="${isFullscreen ? fullscreenGeometry : 'position: relative; width: 100%;'}"
        @dblclick=${dblClickHandler}
      >
        <iframe
          width="100%"
          height="${height ?? defaultHeight}"
          src="${url}"
          title="${title}"
          allow="${allow}"
          sandbox="${IFRAME_SANDBOX}"
          @load=${this._handleFrameLoad}
          style="${
            isFullscreen
              ? `position: absolute; inset: 0; width: 100%; height: 100%; border: none; display: block; ${pointerEvents}`
              : `border: none; display: block; ${pointerEvents}`
          }"
        ></iframe>
        <div class="action-buttons">${resetButton} ${loopButton} ${toggleStaticButton} ${fullscreenButton}</div>
        ${stalledNotice}
      </div>
    `;
  }

  private _computeMapUrl(): string {
    const { lat, lon } = this._getLocation();

    // Zoom limits 3-11
    let zoom = this._config.zoom ?? 5;
    if (zoom < 3) zoom = 3;
    if (zoom > 11) zoom = 11;

    const overlay = this._getOverlay();
    const isRadarOrSatellite = isImageryOverlay(overlay);

    let product = isRadarOrSatellite || hasFixedProduct(overlay) ? '' : (this._config.product ?? 'ecmwf');

    // Accumulation layers (rainAccu, snowAccu, gustAccu) only support ECMWF and GFS.
    // Fall back to ECMWF if an unsupported product is configured.
    if (isAccumulationOverlay(overlay)) {
      if (product && !['ecmwf', 'gfs'].includes(product)) {
        product = 'ecmwf';
      }
    }

    const level = supportsElevation(overlay) ? (this._config.level ?? 'surface') : 'surface';

    const metricTemp = this._config.metric_temp ?? 'default';
    const metricRain = this._config.metric_rain ?? 'default';
    const metricWind = this._config.metric_wind ?? 'default';

    const params = new URLSearchParams();
    // Built through URLSearchParams rather than string concatenation: several of these
    // values are user input (units like "m/s", a layer name that arrives from an entity
    // state), and unencoded they either break the parameter or smuggle another one in.
    params.set('type', 'map');
    params.set('location', 'coordinates');
    params.set('metricRain', metricRain);
    params.set('metricTemp', metricTemp);
    params.set('metricWind', metricWind);
    params.set('zoom', String(zoom));
    params.set('overlay', overlay);
    if (product) params.set('product', product);
    params.set('level', level);
    params.set('lat', String(lat));
    params.set('lon', String(lon));

    // Both the marker and the spot popup are placed at the same detail coordinates.
    if (this._config.show_marker || this._config.show_spot) {
      params.set('detailLat', String(lat));
      params.set('detailLon', String(lon));
    }
    if (this._config.show_marker) params.set('marker', 'true');
    if (this._config.show_spot) params.set('detail', 'true');
    if (this._config.show_pressure && !isRadarOrSatellite) params.set('pressure', 'true');
    if (this._config.hide_message) params.set('message', 'true');
    if (this._config.autoplay) params.set('play', 'true');
    params.set('lang', this.hass?.language || 'en');

    return `${EMBED_URL}?${params.toString()}`;
  }

  private _renderMap() {
    // The frame title is what a screen reader announces for the embed, so it belongs in
    // the translations like every other user-facing string.
    const title = localize(this.hass, 'component.windy-card.card.map_frame') ?? 'Windy Map';
    return this._renderIframeWithWrapper(this._mapUrl, 450, title, true, true, true);
  }

  private _computeForecastUrl(): string {
    const { lat, lon } = this._getLocation();
    const params = new URLSearchParams();
    params.set('type', 'forecast');
    params.set('location', 'coordinates');
    params.set('detail', 'true');
    params.set('detailLat', String(lat));
    params.set('detailLon', String(lon));
    params.set('metricTemp', this._config.metric_temp ?? 'default');
    params.set('metricRain', this._config.metric_rain ?? 'default');
    params.set('metricWind', this._config.metric_wind ?? 'default');
    params.set('product', this._config.forecast_product ?? this._config.product ?? 'ecmwf');
    params.set('lang', this.hass?.language || 'en');

    return `${EMBED_URL}?${params.toString()}`;
  }

  private _renderForecast() {
    const title = localize(this.hass, 'component.windy-card.card.forecast_frame') ?? 'Windy Forecast';
    return this._renderIframeWithWrapper(this._forecastUrl, 185, title, false, false, false, false);
  }

  static styles = unsafeCSS(cardStyles);
}

declare global {
  interface HTMLElementTagNameMap {
    'windy-card': WindyCard;
  }
  interface Window {
    customCards: Array<{
      type: string;
      name: string;
      description: string;
      documentationURL?: string;
      preview?: boolean;
      getEntitySuggestion?: (hass: HomeAssistant, entityId: string) => CustomCardSuggestion | null;
    }>;
  }
}

// A duplicate Lovelace resource entry loads this bundle twice. An unguarded define throws and
// takes the second copy down with it, so register only if nobody registered us before.
if (!customElements.get(ELEMENT_NAME)) {
  customElements.define(ELEMENT_NAME, WindyCard);
}

window.customCards = window.customCards || [];
// Same reason: a second evaluation would otherwise add a second picker entry for the same card,
// so the card appears twice in "Add card".
if (!window.customCards.some((card) => card.type === ELEMENT_NAME)) {
  window.customCards.push({
    type: ELEMENT_NAME,
    name: 'Windy Card',
    description: localize(undefined, 'component.windy-card.common.description'),
    documentationURL: 'https://github.com/timmaurice/lovelace-windy-card',
    preview: true,
    getEntitySuggestion: (hass: HomeAssistant, entityId: string) => WindyCard.getEntitySuggestion(hass, entityId),
  });
}
