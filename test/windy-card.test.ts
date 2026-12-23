import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from 'lit';
import '../src/windy-card.js';
import { WindyCard } from '../src/windy-card.js';
import type { HomeAssistant, WindyCardConfig } from '../src/types.js';

// Minimal HomeAssistant mock
const mockHass = {
  language: 'en',
  config: { latitude: 48.0, longitude: 11.0 },
  states: {} as Record<string, { attributes: Record<string, unknown> }>,
  entities: {},
  localize: () => '',
  locale: { language: 'en' },
  callWS: vi.fn(),
};

function makeCard(config: Partial<WindyCardConfig> = {}): WindyCard {
  const card = new WindyCard();
  card.hass = mockHass as unknown as typeof card.hass;
  card.setConfig({ type: 'custom:windy-card', ...config });
  return card;
}

// Helper: extract the src of the first iframe rendered by the card
function getIframeSrc(card: WindyCard): string {
  // Access private method via cast
  const rendered = (
    card as unknown as { _renderMap: () => { strings: TemplateStringsArray; values: unknown[] } }
  )._renderMap();
  // The URL is always the 2nd value in the lit template (after the ratio wrapper check)
  // Instead, let's use the public render path via shadowRoot after connectedCallback
  // For unit testing URL logic, we test the private method output indirectly via the URL string
  // We'll parse the template values array which contains the URL
  const values = (rendered as unknown as { values: unknown[] }).values;
  // Find the string value that starts with https://
  const url = values.find((v) => typeof v === 'string' && (v as string).startsWith('https://'));
  return url as string;
}

function getForecastIframeSrc(card: WindyCard): string {
  const rendered = (
    card as unknown as { _renderForecast: () => { strings: TemplateStringsArray; values: unknown[] } }
  )._renderForecast();
  const values = rendered.values;
  const url = values.find((v) => typeof v === 'string' && (v as string).startsWith('https://'));
  return url as string;
}

/** Renders the whole card into a detached container, so attributes and rows can be read. */
function renderCard(card: WindyCard): HTMLElement {
  const container = document.createElement('div');
  render((card as unknown as { render: () => unknown }).render(), container);
  return container;
}

describe('WindyCard', () => {
  describe('getStubConfig()', () => {
    it('returns only what differs from the defaults', () => {
      const stub = WindyCard.getStubConfig();

      expect(stub.type).toBeUndefined(); // type is added by HA
      expect(stub.aspect_ratio).toBe('16:9');
      // Everything below is exactly what the card does when it is not told, so writing
      // it into the user's dashboard would only pin today's defaults forever.
      for (const key of ['default_mode', 'overlay', 'zoom', 'product', 'level', 'metric_temp', 'metric_rain']) {
        expect(stub[key], key).toBeUndefined();
      }
    });

    it('does not throw before hass is set', () => {
      expect(() => WindyCard.getStubConfig()).not.toThrow();
      expect(() => WindyCard.getStubConfig(undefined, [])).not.toThrow();
    });

    it('picks the first zone the user drew', () => {
      const stub = WindyCard.getStubConfig(undefined, ['sensor.temperature', 'zone.home', 'zone.sailing_club']);
      expect(stub.location).toBe('zone.sailing_club');
    });

    it('falls back to the states when no entity list is offered', () => {
      const hass = {
        states: { 'light.kitchen': {}, 'zone.allotment': {} },
      } as unknown as HomeAssistant;
      expect(WindyCard.getStubConfig(hass).location).toBe('zone.allotment');
    });

    // The card centres on the instance's own coordinates by itself, so naming zone.home
    // would bake in what already happens.
    it('leaves the location out when only zone.home exists', () => {
      const stub = WindyCard.getStubConfig(undefined, ['zone.home', 'sensor.wind']);
      expect(stub.location).toBeUndefined();
    });
  });

  describe('getGridOptions()', () => {
    it('asks for the full width and lets the grid measure the height', () => {
      // The row count used to be the panel height plus the tab strip plus the
      // padding, converted into rows - a sum kept in step with the card's own
      // layout by hand, and simply wrong where `aspect_ratio` decides the
      // height from a column width this code cannot see.
      const options = makeCard({ aspect_ratio: '16:9' }).getGridOptions();

      expect(options.columns).toBe('full');
      expect(options.min_columns).toBe(6);
      expect(options.min_rows).toBe(2);
      expect(options.rows).toBe('auto');
    });

    it('measures rather than guesses, whatever the mode or height', () => {
      const cases: Partial<WindyCardConfig>[] = [
        { default_mode: 'forecast_only' },
        { default_mode: 'map_only' },
        { height: 200 },
        { height: 800 },
        { no_padding: true },
      ];
      for (const config of cases) {
        expect(makeCard(config).getGridOptions().rows).toBe('auto');
      }
    });

    // HA asks the element for its grid options, and it may do so before setConfig().
    it('answers before a config is set', () => {
      expect(() => new WindyCard().getGridOptions()).not.toThrow();
      expect(new WindyCard().getGridOptions().rows).toBe('auto');
    });
  });

  describe('getCardSize()', () => {
    it('returns 10', () => {
      const card = makeCard();
      expect(card.getCardSize()).toBe(10);
    });
  });

  describe('setConfig()', () => {
    it('throws on falsy config', () => {
      const card = new WindyCard();
      expect(() => card.setConfig(null as unknown as WindyCardConfig)).toThrow('Invalid configuration');
    });

    it.each([
      [969, '16:9'],
      [243, '4:3'],
      [182, '3:2'],
      [61, '1:1'],
      [121, '2:1'],
      [1269, '21:9'],
    ])('restores unquoted YAML ratio %i to %s', (value, expected) => {
      const card = makeCard({ aspect_ratio: value as unknown as string });
      expect((card as unknown as { _config: WindyCardConfig })._config.aspect_ratio).toBe(expected);
      const getRatioPadding = (card as unknown as { _getRatioPadding: () => string | null })._getRatioPadding;
      expect(getRatioPadding.call(card)).not.toBeNull();
    });

    it('rejects an unknown numeric aspect_ratio with a hint to quote it', () => {
      const card = new WindyCard();
      expect(() => card.setConfig({ type: 'custom:windy-card', aspect_ratio: 5 as unknown as string })).toThrow(
        /quoted string/,
      );
    });

    it('sets default_mode from config', () => {
      const card = makeCard({ default_mode: 'forecast' });
      // _mode is private but we can verify via render (no hass → empty)
      // Just ensure setConfig doesn't throw
      expect(card).toBeTruthy();
    });
  });

  describe('URL generation — zoom clamping', () => {
    it('clamps zoom below 3 to 3', () => {
      const card = makeCard({ zoom: 0, overlay: 'wind' });
      const src = getIframeSrc(card);
      expect(src).toContain('zoom=3');
    });

    it('clamps zoom above 11 to 11', () => {
      const card = makeCard({ zoom: 99, overlay: 'wind' });
      const src = getIframeSrc(card);
      expect(src).toContain('zoom=11');
    });

    it('uses zoom value within range as-is', () => {
      const card = makeCard({ zoom: 7, overlay: 'wind' });
      const src = getIframeSrc(card);
      expect(src).toContain('zoom=7');
    });
  });

  describe('URL generation — overlay & product', () => {
    it('omits product for radar overlay', () => {
      const card = makeCard({ overlay: 'radar' });
      const src = getIframeSrc(card);
      expect(src).toContain('overlay=radar');
      expect(src).not.toContain('product=');
    });

    it('omits product for satellite overlay', () => {
      const card = makeCard({ overlay: 'satellite' });
      const src = getIframeSrc(card);
      expect(src).not.toContain('product=');
    });

    it('omits product for case-insensitive satellite overlay', () => {
      const card = makeCard({ overlay: 'Satellite' });
      const src = getIframeSrc(card);
      expect(src).not.toContain('product=');
    });

    it('omits product for case-insensitive radar overlay', () => {
      const card = makeCard({ overlay: 'Radar' });
      const src = getIframeSrc(card);
      expect(src).not.toContain('product=');
    });

    it('includes product for wind overlay', () => {
      const card = makeCard({ overlay: 'wind', product: 'gfs' });
      const src = getIframeSrc(card);
      expect(src).toContain('product=gfs');
    });

    it('includes product for wind overlay (UKV)', () => {
      const card = makeCard({ overlay: 'wind', product: 'ukv' });
      const src = getIframeSrc(card);
      expect(src).toContain('product=ukv');
    });

    it('includes product for wind overlay (ACCESS)', () => {
      const card = makeCard({ overlay: 'wind', product: 'bomAccess' });
      const src = getIframeSrc(card);
      expect(src).toContain('product=bomAccess');
    });

    it('defaults product to ecmwf', () => {
      const card = makeCard({ overlay: 'wind' });
      const src = getIframeSrc(card);
      expect(src).toContain('product=ecmwf');
    });

    it('falls back to ecmwf for rainAccu when product is unsupported', () => {
      const card = makeCard({ overlay: 'rainAccu', product: 'icon' });
      const src = getIframeSrc(card);
      expect(src).toContain('product=ecmwf');
    });

    it('allows gfs for rainAccu since it is supported', () => {
      const card = makeCard({ overlay: 'rainAccu', product: 'gfs' });
      const src = getIframeSrc(card);
      expect(src).toContain('product=gfs');
    });

    it('resolves rainAccu overlay with correct camelCase', () => {
      const card1 = makeCard({ overlay: 'rainAccu' });
      expect(getIframeSrc(card1)).toContain('overlay=rainAccu');

      const card2 = makeCard({ overlay: 'raincum' }); // legacy
      expect(getIframeSrc(card2)).toContain('overlay=rainAccu');

      const card3 = makeCard({ overlay: 'RAINACCU' }); // case-insensitive modern
      expect(getIframeSrc(card3)).toContain('overlay=rainAccu');
    });

    it('resolves snowAccu and gustAccu overlays with correct camelCase', () => {
      const card1 = makeCard({ overlay: 'snowAccu' });
      expect(getIframeSrc(card1)).toContain('overlay=snowAccu');

      const card2 = makeCard({ overlay: 'snow' }); // legacy
      expect(getIframeSrc(card2)).toContain('overlay=snowAccu');

      const card3 = makeCard({ overlay: 'gustAccu' });
      expect(getIframeSrc(card3)).toContain('overlay=gustAccu');

      const card4 = makeCard({ overlay: 'windcum' }); // legacy
      expect(getIframeSrc(card4)).toContain('overlay=gustAccu');
    });

    it('resolves currentsTide and other camelCase fixed product overlays, omitting product', () => {
      const card1 = makeCard({ overlay: 'currentsTide', product: 'gfs' });
      const src1 = getIframeSrc(card1);
      expect(src1).toContain('overlay=currentsTide');
      expect(src1).not.toContain('product=');

      const card2 = makeCard({ overlay: 'CURRENTSTIDE', product: 'gfs' });
      const src2 = getIframeSrc(card2);
      expect(src2).toContain('overlay=currentsTide');
      expect(src2).not.toContain('product=');
    });
  });

  describe('URL generation — forecast product', () => {
    it('uses forecast_product when provided', () => {
      const card = makeCard({ forecast_product: 'iconD2' });
      const src = getForecastIframeSrc(card);
      expect(src).toContain('product=iconD2');
    });

    it('uses forecast_product when provided (UKV)', () => {
      const card = makeCard({ forecast_product: 'ukv' });
      const src = getForecastIframeSrc(card);
      expect(src).toContain('product=ukv');
    });

    it('uses forecast_product when provided (ACCESS)', () => {
      const card = makeCard({ forecast_product: 'bomAccess' });
      const src = getForecastIframeSrc(card);
      expect(src).toContain('product=bomAccess');
    });

    it('falls back to product when forecast_product is absent', () => {
      const card = makeCard({ product: 'gfs' });
      const src = getForecastIframeSrc(card);
      expect(src).toContain('product=gfs');
    });

    it('defaults to ecmwf when both product and forecast_product are absent', () => {
      const card = makeCard();
      const src = getForecastIframeSrc(card);
      expect(src).toContain('product=ecmwf');
    });
  });

  describe('URL generation — elevation level', () => {
    it('includes level for wind overlay', () => {
      const card = makeCard({ overlay: 'wind', level: '850h' });
      const src = getIframeSrc(card);
      expect(src).toContain('level=850h');
    });

    it('forces level=surface for rain overlay (no elevation support)', () => {
      const card = makeCard({ overlay: 'rain', level: '850h' });
      const src = getIframeSrc(card);
      expect(src).toContain('level=surface');
    });
  });

  describe('URL generation — marker and spot', () => {
    it('includes marker params when show_marker is true', () => {
      const card = makeCard({ overlay: 'wind', latitude: 48.1, longitude: 11.5, show_marker: true });
      const src = getIframeSrc(card);
      expect(src).toContain('marker=true');
      expect(src).toContain('detailLat=48.1');
      expect(src).toContain('detailLon=11.5');
    });

    it('omits marker params when show_marker is false', () => {
      const card = makeCard({ overlay: 'wind', show_marker: false });
      const src = getIframeSrc(card);
      expect(src).not.toContain('marker=true');
    });

    it('includes detail params when show_spot is true', () => {
      const card = makeCard({ overlay: 'wind', latitude: 47.0, longitude: 10.0, show_spot: true });
      const src = getIframeSrc(card);
      expect(src).toContain('detail=true');
      expect(src).toContain('detailLat=47');
    });
  });

  describe('URL generation — pressure', () => {
    it('includes pressure param when show_pressure is true and overlay is wind', () => {
      const card = makeCard({ overlay: 'wind', show_pressure: true });
      const src = getIframeSrc(card);
      expect(src).toContain('pressure=true');
    });

    it('omits pressure param for radar even when show_pressure is true', () => {
      const card = makeCard({ overlay: 'radar', show_pressure: true });
      const src = getIframeSrc(card);
      expect(src).not.toContain('pressure=true');
    });
  });

  describe('URL generation — autoplay', () => {
    it('includes play param when autoplay is true', () => {
      const card = makeCard({ overlay: 'wind', autoplay: true });
      const src = getIframeSrc(card);
      expect(src).toContain('&play=true');
    });

    it('omits play param when autoplay is false or absent', () => {
      const card = makeCard({ overlay: 'wind', autoplay: false });
      const src = getIframeSrc(card);
      expect(src).not.toContain('&play=true');

      const card2 = makeCard({ overlay: 'wind' });
      const src2 = getIframeSrc(card2);
      expect(src2).not.toContain('&play=true');
    });
  });

  describe('URL generation — location resolution', () => {
    it('uses explicit latitude/longitude', () => {
      const card = makeCard({ overlay: 'wind', latitude: 52.5, longitude: 13.4 });
      const src = getIframeSrc(card);
      expect(src).toContain('lat=52.5');
      expect(src).toContain('lon=13.4');
    });

    it('falls back to hass config location when no lat/lon set', () => {
      const card = makeCard({ overlay: 'wind' });
      const src = getIframeSrc(card);
      expect(src).toContain('lat=48');
      expect(src).toContain('lon=11');
    });

    it('uses location when location is set', () => {
      const card = new WindyCard();
      const hassWithZone = {
        ...mockHass,
        states: {
          'zone.home': {
            attributes: { latitude: 53.0, longitude: 9.0 },
          },
        },
      };
      card.hass = hassWithZone as unknown as typeof card.hass;
      card.setConfig({ type: 'custom:windy-card', overlay: 'wind', location: 'zone.home' });
      const src = getIframeSrc(card);
      expect(src).toContain('lat=53');
      expect(src).toContain('lon=9');
    });

    it('rounds tracker coordinates so small GPS jitter keeps the same URL', () => {
      const urlFor = (latitude: number, longitude: number) => {
        const card = new WindyCard();
        card.hass = {
          ...mockHass,
          states: { 'device_tracker.phone': { attributes: { latitude, longitude } } },
        } as unknown as typeof card.hass;
        card.setConfig({ type: 'custom:windy-card', overlay: 'wind', location: 'device_tracker.phone' });
        return getIframeSrc(card);
      };
      const a = urlFor(51.950312, 7.985912);
      expect(urlFor(51.950341, 7.985798)).toBe(a);
      expect(a).toContain('lat=51.95');
      expect(a).toContain('lon=7.986');
      expect(urlFor(51.9513, 7.9855)).not.toBe(a);
    });

    it('keeps a parked tracker still when its fix jitters across a rounding boundary', () => {
      const card = new WindyCard();
      const fix = (latitude: number) => {
        card.hass = {
          ...mockHass,
          states: { 'device_tracker.phone': { attributes: { latitude, longitude: 8 } } },
        } as unknown as typeof card.hass;
        (card as unknown as { performUpdate: () => void }).performUpdate();
        return getIframeSrc(card);
      };
      card.setConfig({ type: 'custom:windy-card', overlay: 'wind', location: 'device_tracker.phone' });
      card.connectedCallback();
      const parked = fix(52.00049);
      // 2 m of jitter around 52.0005 would otherwise flip the rounded centre and reload Windy.
      expect(fix(52.00051)).toBe(parked);
      expect(fix(52.00049)).toBe(parked);
      expect(fix(52.003)).toContain('lat=52.003');
      card.disconnectedCallback();
    });

    describe('while the tracker is unavailable', () => {
      // Home Assistant drops latitude and longitude from an unavailable tracker.
      const at = (state: string, coordinates = {}) =>
        ({
          ...mockHass,
          states: {
            'device_tracker.car': {
              entity_id: 'device_tracker.car',
              state,
              attributes: { friendly_name: 'Car', ...coordinates },
            },
          },
        }) as unknown as HomeAssistant;
      const berlin = at('not_home', { latitude: 52.52, longitude: 13.405 });
      const gone = at('unavailable');

      function cardWith(...pushes: HomeAssistant[]): WindyCard {
        const card = makeCard({ location: 'device_tracker.car' });
        for (const hass of pushes) {
          card.hass = hass;
          (card as unknown as { _updateUrls: () => void })._updateUrls();
        }
        return card;
      }

      it('keeps the map and the forecast at the last known position', () => {
        const map = getIframeSrc(cardWith(berlin));
        const forecast = getForecastIframeSrc(cardWith(berlin));
        expect(map).toContain('lat=52.52&lon=13.405');

        expect(getIframeSrc(cardWith(berlin, gone))).toBe(map);
        expect(getForecastIframeSrc(cardWith(berlin, gone))).toBe(forecast);
        expect(getIframeSrc(cardWith(berlin, gone, berlin))).toBe(map);
      });

      it('names the outage, not the missing coordinates', () => {
        const row = renderCard(cardWith(berlin, gone)).querySelector('.entity-problem');
        expect(row?.textContent).toContain('device_tracker.car is unavailable.');
      });

      it('falls back to home when there never was a position, and moves once there is one', () => {
        expect(getIframeSrc(cardWith(gone))).toContain('lat=48&lon=11');
        expect(getIframeSrc(cardWith(gone, berlin))).toContain('lat=52.52&lon=13.405');
      });

      it('keeps the position across other config changes, but not for another location', () => {
        const card = cardWith(berlin, gone);
        card.setConfig({ type: 'custom:windy-card', location: 'device_tracker.car', zoom: 9 });
        expect(getIframeSrc(card)).toContain('lat=52.52&lon=13.405');

        card.setConfig({ type: 'custom:windy-card', location: 'device_tracker.boat' });
        expect(getIframeSrc(card)).toContain('lat=48&lon=11');
      });
    });

    it('falls back to lat/lon when zone entity is missing from states', () => {
      const card = makeCard({ overlay: 'wind', location: 'zone.nonexistent', latitude: 51.0, longitude: 7.0 });
      const src = getIframeSrc(card);
      expect(src).toContain('lat=51');
      expect(src).toContain('lon=7');
    });
  });

  describe('URL generation — metrics', () => {
    it('uses default metrics when not configured', () => {
      const card = makeCard({ overlay: 'wind' });
      const src = getIframeSrc(card);
      expect(src).toContain('metricTemp=default');
      expect(src).toContain('metricRain=default');
      expect(src).toContain('metricWind=default');
    });

    it('uses configured metric values', () => {
      const card = makeCard({ overlay: 'wind', metric_temp: '°C', metric_rain: 'mm', metric_wind: 'km/h' });
      // Read back through URL, not by substring: the degree sign and the slash are
      // percent-encoded in the query, and what matters is the value Windy decodes.
      const params = new URL(getIframeSrc(card)).searchParams;
      expect(params.get('metricTemp')).toBe('°C');
      expect(params.get('metricRain')).toBe('mm');
      expect(params.get('metricWind')).toBe('km/h');
    });
  });

  describe('URL generation — encoding', () => {
    it('encodes values that are not URL-safe', () => {
      const card = makeCard({ overlay: 'wind', metric_temp: '°C', metric_wind: 'm/s' });
      const src = getIframeSrc(card);

      // Raw in the query string these end the parameter early or change its meaning.
      expect(src).not.toContain('°C');
      expect(src).not.toContain('m/s');
      expect(new URL(src).searchParams.get('metricWind')).toBe('m/s');
    });

    it('keeps a value with a separator in it from becoming another parameter', () => {
      const card = makeCard({ overlay: 'wind&pressure=true&zoom=11' });
      const params = new URL(getIframeSrc(card)).searchParams;

      expect(params.get('overlay')).toBe('wind&pressure=true&zoom=11');
      expect(params.get('pressure')).toBeNull();
      expect(params.get('zoom')).toBe('5');
    });

    it('encodes the forecast parameters too', () => {
      const card = makeCard({ metric_wind: 'm/s' });
      const src = getForecastIframeSrc(card);

      expect(src).not.toContain('m/s');
      expect(new URL(src).searchParams.get('metricWind')).toBe('m/s');
    });
  });

  describe('URL generation — lang', () => {
    it('includes lang parameter based on HASS language', () => {
      const card = makeCard({ overlay: 'wind' });
      let src = getIframeSrc(card);
      expect(src).toContain('lang=en');

      card.hass = { ...mockHass, language: 'de' } as unknown as typeof card.hass;
      (card as unknown as { _updateUrls: (force: boolean) => void })._updateUrls(true);
      src = getIframeSrc(card);
      expect(src).toContain('lang=de');

      const forecastSrc = getForecastIframeSrc(card);
      expect(forecastSrc).toContain('lang=de');
    });
  });

  describe('aspect ratio', () => {
    it('returns correct padding for 16:9', () => {
      const card = makeCard({ overlay: 'wind', aspect_ratio: '16:9' });
      const getRatioPadding = (card as unknown as { _getRatioPadding: () => string | null })._getRatioPadding;
      const padding = getRatioPadding.call(card);
      expect(padding).toBe('56.2500%');
    });

    it('returns correct padding for 4:3', () => {
      const card = makeCard({ overlay: 'wind', aspect_ratio: '4:3' });
      const getRatioPadding = (card as unknown as { _getRatioPadding: () => string | null })._getRatioPadding;
      const padding = getRatioPadding.call(card);
      expect(padding).toBe('75.0000%');
    });

    it('returns null for empty aspect_ratio', () => {
      const card = makeCard({ overlay: 'wind', aspect_ratio: '' });
      const getRatioPadding = (card as unknown as { _getRatioPadding: () => string | null })._getRatioPadding;
      const padding = getRatioPadding.call(card);
      expect(padding).toBeNull();
    });

    it('returns null when aspect_ratio is not set', () => {
      const card = makeCard({ overlay: 'wind' });
      const getRatioPadding = (card as unknown as { _getRatioPadding: () => string | null })._getRatioPadding;
      const padding = getRatioPadding.call(card);
      expect(padding).toBeNull();
    });
  });

  describe('render wrappers', () => {
    it('adds a reset button for the map view', () => {
      const card = makeCard({ overlay: 'wind' });
      // We can inspect the strings of the lit HtmlTemplate since it contains the static DOM
      const rendered = (
        card as unknown as { _renderMap: () => { strings: TemplateStringsArray; values: unknown[] } }
      )._renderMap();

      // Depending on whether _renderMap returns a wrapper (due to aspect ratio or height)
      // the string will vary, but both wrapper versions now use the reset button logic
      // In this case, `values` contains the resetButton html piece which we need to check inside

      const values = rendered.values;
      const hasResetButtonValue = values.some((val) => {
        // Evaluate if one of the sub-templates has a reset-button
        if (val && typeof val === 'object' && 'strings' in val) {
          return (val as { strings: TemplateStringsArray }).strings.join(' ').includes('reset-button');
        }
        return false;
      });

      expect(hasResetButtonValue).toBe(true);
    });

    it('does not add a reset button for the forecast view', () => {
      const card = makeCard({ overlay: 'wind' });
      const rendered = (
        card as unknown as { _renderForecast: () => { strings: TemplateStringsArray; values: unknown[] } }
      )._renderForecast();

      const values = rendered.values;
      const hasResetButtonValue = values.some((val) => {
        if (val && typeof val === 'object' && 'strings' in val) {
          return (val as { strings: TemplateStringsArray }).strings.join(' ').includes('reset-button');
        }
        return false;
      });

      expect(hasResetButtonValue).toBe(false);
    });
  });

  describe('overlay_entity resolution', () => {
    function makeCardWith(states: Record<string, unknown>, config: Partial<WindyCardConfig>): WindyCard {
      const card = new WindyCard();
      card.hass = { ...mockHass, states } as unknown as typeof card.hass;
      card.setConfig({ type: 'custom:windy-card', ...config });
      return card;
    }

    // `unavailable`/`unknown` are Home Assistant saying "no value". Sent on as a layer
    // name they leave the Windy map blank, which looks like a broken card.
    it.each(['unavailable', 'unknown'])('keeps the configured layer while the entity state is %s', (state) => {
      const card = makeCardWith(
        { 'sensor.layer': { entity_id: 'sensor.layer', state, attributes: {} } },
        { overlay: 'rain', overlay_entity: 'sensor.layer' },
      );
      const src = getIframeSrc(card);

      expect(src).toContain('overlay=rain');
      expect(src).not.toContain(`overlay=${state}`);
    });

    it('keeps the configured layer while the entity has no state at all', () => {
      const card = makeCardWith(
        { 'sensor.layer': { entity_id: 'sensor.layer', state: '', attributes: {} } },
        { overlay: 'rain', overlay_entity: 'sensor.layer' },
      );
      expect(getIframeSrc(card)).toContain('overlay=rain');
    });

    it('keeps the configured layer when the state is not a Windy layer at all', () => {
      const card = makeCardWith(
        { 'binary_sensor.window': { entity_id: 'binary_sensor.window', state: 'on', attributes: {} } },
        { overlay: 'rain', overlay_entity: 'binary_sensor.window' },
      );
      expect(getIframeSrc(card)).toContain('overlay=rain');
    });

    it('keeps the configured layer when the entity does not exist', () => {
      const card = makeCardWith({}, { overlay: 'rain', overlay_entity: 'sensor.gone' });
      expect(getIframeSrc(card)).toContain('overlay=rain');
    });

    it('follows a usable state, aliases included', () => {
      const clouds = makeCardWith(
        { 'sensor.layer': { entity_id: 'sensor.layer', state: 'clouds', attributes: {} } },
        { overlay: 'rain', overlay_entity: 'sensor.layer' },
      );
      expect(getIframeSrc(clouds)).toContain('overlay=clouds');

      const legacy = makeCardWith(
        { 'sensor.layer': { entity_id: 'sensor.layer', state: 'cat', attributes: {} } },
        { overlay: 'rain', overlay_entity: 'sensor.layer' },
      );
      expect(getIframeSrc(legacy)).toContain('overlay=turbulence');
    });

    it('reports the unusable entity instead of failing silently', () => {
      const card = makeCardWith(
        { 'sensor.layer': { entity_id: 'sensor.layer', state: 'unavailable', attributes: {} } },
        { overlay: 'rain', overlay_entity: 'sensor.layer' },
      );
      const problems = renderCard(card).querySelectorAll('.entity-problem');

      expect(problems).toHaveLength(1);
      expect(problems[0].textContent).toContain('sensor.layer');
    });

    it('names the useless value when the state is not a layer', () => {
      const card = makeCardWith(
        { 'binary_sensor.window': { entity_id: 'binary_sensor.window', state: 'on', attributes: {} } },
        { overlay_entity: 'binary_sensor.window' },
      );
      const problem = renderCard(card).querySelector('.entity-problem');

      expect(problem?.textContent).toContain('binary_sensor.window');
      expect(problem?.textContent).toContain('on');
    });

    it('stays quiet while the overlay loop overrides the entity anyway', () => {
      const card = makeCardWith(
        { 'sensor.layer': { entity_id: 'sensor.layer', state: 'unavailable', attributes: {} } },
        { overlay_entity: 'sensor.layer', overlay_loop: ['wind', 'rain'] },
      );
      expect(renderCard(card).querySelectorAll('.entity-problem')).toHaveLength(0);
    });

    it('reports a location entity that carries no coordinates', () => {
      const card = makeCardWith(
        { 'zone.nowhere': { entity_id: 'zone.nowhere', state: 'zoning', attributes: {} } },
        { location: 'zone.nowhere' },
      );
      const problem = renderCard(card).querySelector('.entity-problem');

      expect(problem?.textContent).toContain('zone.nowhere');
    });

    it('paints no problem row when every configured entity resolves', () => {
      const card = makeCardWith(
        {
          'sensor.layer': { entity_id: 'sensor.layer', state: 'clouds', attributes: {} },
          'zone.spot': { entity_id: 'zone.spot', state: 'zoning', attributes: { latitude: 1, longitude: 2 } },
        },
        { overlay_entity: 'sensor.layer', location: 'zone.spot' },
      );
      expect(renderCard(card).querySelectorAll('.entity-problem')).toHaveLength(0);
    });
  });

  describe('aspect ratio applies to the map only', () => {
    function renderPanel(card: WindyCard, mode: 'map' | 'forecast'): HTMLElement {
      const container = document.createElement('div');
      const method = mode === 'map' ? '_renderMap' : '_renderForecast';
      render((card as unknown as Record<string, () => unknown>)[method](), container);
      return container;
    }

    it('wraps the map in the ratio wrapper', () => {
      const container = renderPanel(makeCard({ aspect_ratio: '16:9' }), 'map');
      expect(container.querySelector('.iframe-container.ratio-wrapper')).not.toBeNull();
    });

    // The forecast is a fixed-layout widget - given the map's ratio it just gained a
    // margin of empty space below it.
    it('leaves the forecast at its own height', () => {
      const container = renderPanel(makeCard({ aspect_ratio: '16:9' }), 'forecast');

      expect(container.querySelector('.ratio-wrapper')).toBeNull();
      expect(container.querySelector('iframe')?.getAttribute('height')).toBe('185');
    });

    it('still honours an explicit height on the forecast', () => {
      const container = renderPanel(makeCard({ aspect_ratio: '16:9', height: 320 }), 'forecast');
      expect(container.querySelector('iframe')?.getAttribute('height')).toBe('320');
    });
  });

  describe('accessible names', () => {
    function renderPanel(card: WindyCard, mode: 'map' | 'forecast' = 'map'): HTMLElement {
      const container = document.createElement('div');
      const method = mode === 'map' ? '_renderMap' : '_renderForecast';
      render((card as unknown as Record<string, () => unknown>)[method](), container);
      return container;
    }

    // Icon-only buttons announce as "button" and nothing else without a label.
    it('labels every toolbar button', () => {
      const container = renderPanel(makeCard({ static_map: true }));

      for (const selector of ['.reset-button', '.static-toggle-button', '.fullscreen-button']) {
        const button = container.querySelector(selector);
        expect(button, selector).not.toBeNull();
        expect(button?.getAttribute('aria-label'), selector).toBeTruthy();
      }
    });

    it('says which way the two toggles stand', () => {
      const locked = renderPanel(makeCard({ static_map: true }));
      expect(locked.querySelector('.static-toggle-button')?.getAttribute('aria-pressed')).toBe('true');
      expect(locked.querySelector('.fullscreen-button')?.getAttribute('aria-pressed')).toBe('false');

      const unlocked = renderPanel(makeCard({}));
      expect(unlocked.querySelector('.static-toggle-button')?.getAttribute('aria-pressed')).toBe('false');
    });

    // Hardcoded English is what the localize() call exists to avoid.
    it('titles both frames from the translations', () => {
      const card = makeCard({});
      card.hass = { ...mockHass, language: 'de' } as unknown as typeof card.hass;

      expect(renderPanel(card, 'map').querySelector('iframe')?.getAttribute('title')).toBe('Windy-Karte');
      expect(renderPanel(card, 'forecast').querySelector('iframe')?.getAttribute('title')).toBe('Windy-Ortsvorhersage');
    });
  });

  describe('recovery when Windy does not answer', () => {
    type Internals = {
      _stalled: boolean;
      _watchFrame: (i: HTMLIFrameElement) => void;
      _handleFrameLoad: (e: Event) => void;
      _handleReconnect: () => void;
      _lastAutoReload: number;
      _frames: HTMLIFrameElement[];
    };
    const internals = (card: WindyCard) => card as unknown as Internals;

    function mounted() {
      const card = makeCard({});
      const iframe = document.createElement('iframe');
      iframe.setAttribute('src', 'https://embed.windy.com/embed.html');
      vi.spyOn(internals(card), '_frames', 'get').mockReturnValue([iframe]);
      const reload = vi.spyOn(iframe, 'src', 'set');
      return { card, iframe, reload };
    }

    function setOnline(value: boolean) {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('flags a frame that never loads and shows a retry notice', () => {
      vi.useFakeTimers();
      const { card, iframe } = mounted();
      internals(card)._watchFrame(iframe);
      vi.advanceTimersByTime(14000);
      expect(internals(card)._stalled).toBe(false);
      vi.advanceTimersByTime(2000);
      expect(internals(card)._stalled).toBe(true);

      const container = renderCard(card);
      expect(container.querySelector('.frame-notice')).not.toBeNull();
      expect(container.querySelector('.frame-retry')).not.toBeNull();
    });

    it('shows no notice while healthy', () => {
      expect(renderCard(makeCard({})).querySelector('.frame-notice')).toBeNull();
    });

    it('clears the clock when the frame loads', async () => {
      vi.useFakeTimers();
      setOnline(true);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      const { card, iframe } = mounted();
      internals(card)._watchFrame(iframe);
      internals(card)._handleFrameLoad({ currentTarget: iframe } as unknown as Event);
      await vi.advanceTimersByTimeAsync(60000);
      expect(internals(card)._stalled).toBe(false);
    });

    it('treats a load while offline as stalled', () => {
      setOnline(false);
      const { card, iframe } = mounted();
      internals(card)._handleFrameLoad({ currentTarget: iframe } as unknown as Event);
      expect(internals(card)._stalled).toBe(true);
    });

    it('reloads a stalled frame when the browser comes back online', () => {
      vi.useFakeTimers();
      setOnline(true);
      const { card, reload } = mounted();
      internals(card)._stalled = true;
      internals(card)._handleReconnect();
      expect(internals(card)._stalled).toBe(false);
      expect(reload).toHaveBeenCalledExactlyOnceWith('https://embed.windy.com/embed.html');
    });

    it('does not auto-reload a healthy card, offline, or in a tight loop', () => {
      vi.useFakeTimers();
      const { card, reload } = mounted();

      setOnline(true);
      internals(card)._handleReconnect();
      expect(reload).not.toHaveBeenCalled();

      internals(card)._stalled = true;
      setOnline(false);
      internals(card)._handleReconnect();
      expect(reload).not.toHaveBeenCalled();

      setOnline(true);
      internals(card)._handleReconnect();
      expect(reload).toHaveBeenCalledTimes(1);
      internals(card)._stalled = true;
      internals(card)._handleReconnect();
      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('stall clock across reconnects and blocked frames', () => {
    type Internals = { _stalled: boolean; _frameTimers: Map<HTMLIFrameElement, unknown> };
    const internals = (card: WindyCard) => card as unknown as Internals;

    async function attach(config: Partial<WindyCardConfig> = {}) {
      const card = makeCard(config);
      document.body.appendChild(card);
      await card.updateComplete;
      const iframe = card.shadowRoot!.querySelector('iframe') as HTMLIFrameElement;
      return { card, iframe };
    }

    afterEach(() => {
      document.body.innerHTML = '';
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    // HA moves cards around (connect -> disconnect -> connect) while the dashboard builds. Before
    // the fix disconnectedCallback cleared the timer and updated() never restarted it for an
    // unchanged src, so a hanging frame sometimes never produced the retry notice.
    it('still flags a hanging frame after a disconnect and reconnect', async () => {
      vi.useFakeTimers();
      const { card, iframe } = await attach();
      expect(internals(card)._frameTimers.has(iframe)).toBe(true);

      card.remove();
      expect(internals(card)._frameTimers.size).toBe(0);
      document.body.appendChild(card);
      await card.updateComplete;

      expect(internals(card)._frameTimers.has(iframe)).toBe(true);
      vi.advanceTimersByTime(16000);
      expect(internals(card)._stalled).toBe(true);
    });

    it('does not restart the clock for a frame that already loaded when reconnecting', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      const { card, iframe } = await attach();
      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(0);
      expect(internals(card)._frameTimers.size).toBe(0);

      card.remove();
      document.body.appendChild(card);
      await card.updateComplete;

      vi.advanceTimersByTime(50000);
      expect(internals(card)._stalled).toBe(false);
    });

    // Chrome fires `load` for its own error page when a blocker refuses the request, so `load` alone
    // proves nothing. The card confirms Windy with a no-cors probe: it resolves only if the request
    // reached the network, and rejects when it is blocked.
    it('shows the retry notice when the frame fires load but Windy is blocked', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
      const { card, iframe } = await attach();
      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(0);
      expect(internals(card)._stalled).toBe(true);
      await card.updateComplete;
      expect(card.shadowRoot!.querySelector('.frame-notice')).not.toBeNull();
    });

    it('clears the notice once a load is confirmed', async () => {
      vi.useFakeTimers();
      const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('blocked')).mockResolvedValue({ type: 'opaque' });
      vi.stubGlobal('fetch', fetchMock);
      const { card, iframe } = await attach();
      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(0);
      expect(internals(card)._stalled).toBe(true);

      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(0);
      expect(internals(card)._stalled).toBe(false);
    });

    // Retry used to detour through about:blank. Lit rendered in between, recorded the blank page as
    // the frame's src, and the next hass update re-armed the clock on a frame that had loaded fine.
    it('does not flag a frame again after a successful retry and a hass update', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      const { card, iframe } = await attach();
      internals(card)._stalled = true;
      await card.updateComplete;

      (card.shadowRoot!.querySelector('.frame-retry') as HTMLButtonElement).click();
      await card.updateComplete;
      iframe.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(0);
      expect(internals(card)._stalled).toBe(false);

      card.hass = { ...mockHass } as unknown as typeof card.hass;
      await card.updateComplete;
      await vi.advanceTimersByTimeAsync(16000);
      expect(internals(card)._stalled).toBe(false);
    });

    // With aspect_ratio the map and the forecast use different templates, so a tab switch removes the
    // map iframe. Its clock used to keep running and flagged the healthy forecast 15 s later.
    it('drops the clock of a frame removed by a tab switch', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ type: 'opaque' }));
      const { card } = await attach({ aspect_ratio: '16:9' });
      (card as unknown as { _mode: string })._mode = 'forecast';
      await card.updateComplete;

      const forecast = card.shadowRoot!.querySelector('iframe') as HTMLIFrameElement;
      expect(forecast.getAttribute('src')).toContain('type=forecast');
      forecast.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(16000);
      expect(internals(card)._stalled).toBe(false);
    });

    it('keeps the stall clock running until the probe confirms Windy', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));
      const { card, iframe } = await attach();
      iframe.dispatchEvent(new Event('load'));
      vi.advanceTimersByTime(16000);
      expect(internals(card)._stalled).toBe(true);
    });
  });

  describe('customCards registration', () => {
    it('registers the card in window.customCards', () => {
      expect(window.customCards.some((c) => c.type === 'windy-card')).toBe(true);
    });

    it('registered card has name, description, and documentationURL', () => {
      const entry = window.customCards.find((c) => c.type === 'windy-card');
      expect(entry?.name).toBe('Windy Card');
      expect(entry?.description).toBeTruthy();
      expect(entry?.documentationURL).toBe('https://github.com/timmaurice/lovelace-windy-card');
    });
  });

  describe('getEntitySuggestion()', () => {
    const zoneHass = {
      ...mockHass,
      states: {
        'zone.home': { state: '1', attributes: { latitude: 48.0, longitude: 11.0, radius: 100 } },
        'zone.sailing_club': { state: '0', attributes: { latitude: 53.55, longitude: 9.99, radius: 200 } },
        'zone.office': { state: '0', attributes: { latitude: 51.2, longitude: 6.7, passive: true } },
        'zone.no_coords': { state: '0', attributes: {} },
        'zone.string_coords': { state: '0', attributes: { latitude: '53.5', longitude: '9.9' } },
        'zone.out_of_range': { state: '0', attributes: { latitude: 123, longitude: 9.9 } },
        'zone.nan': { state: '0', attributes: { latitude: NaN, longitude: 9.9 } },
        'device_tracker.phone': { state: 'home', attributes: { latitude: 53.55, longitude: 9.99 } },
      },
    } as unknown as HomeAssistant;

    // Through the registered entry, since that is the path Home Assistant takes.
    const suggest = (hass: HomeAssistant | undefined, entityId: string) =>
      window.customCards
        .find((card) => card.type === 'windy-card')
        ?.getEntitySuggestion?.(hass as HomeAssistant, entityId);

    it('suggests the card centred on a zone', () => {
      expect(suggest(zoneHass, 'zone.sailing_club')).toEqual({
        config: { type: 'custom:windy-card', aspect_ratio: '16:9', location: 'zone.sailing_club' },
      });
    });

    it('suggests exactly the card the picker would otherwise create', () => {
      for (const entityId of ['zone.sailing_club', 'zone.office', 'zone.home']) {
        const { type, ...rest } = suggest(zoneHass, entityId)?.config ?? {};
        expect(type, entityId).toBe('custom:windy-card');
        expect(rest, entityId).toEqual(WindyCard.getStubConfig(zoneHass, [entityId]));
      }
    });

    it('suggests a passive zone, whose coordinates are as usable as any', () => {
      expect(suggest(zoneHass, 'zone.office')?.config.location).toBe('zone.office');
    });

    // The card centres on the instance's own coordinates by itself, and zone.home is made
    // from them, so the suggestion does not pin it.
    it('suggests zone.home without naming it', () => {
      const config = suggest(zoneHass, 'zone.home')?.config;
      expect(config).toEqual({ type: 'custom:windy-card', aspect_ratio: '16:9' });
    });

    it('suggests a config the card accepts and centres on the zone', () => {
      const config = suggest(zoneHass, 'zone.sailing_club')?.config as WindyCardConfig;
      const card = new WindyCard();
      card.hass = zoneHass;
      expect(() => card.setConfig({ ...config, overlay: 'wind' })).not.toThrow();
      const src = getIframeSrc(card);
      expect(src).toContain('lat=53.55');
      expect(src).toContain('lon=9.99');
    });

    it('does not suggest the card for a zone without usable coordinates', () => {
      for (const entityId of ['zone.no_coords', 'zone.string_coords', 'zone.out_of_range', 'zone.nan']) {
        expect(suggest(zoneHass, entityId), entityId).toBeNull();
      }
    });

    it('does not suggest the card for other domains, even with coordinates', () => {
      expect(suggest(zoneHass, 'device_tracker.phone')).toBeNull();
      expect(suggest(zoneHass, 'sensor.zone_count')).toBeNull();
    });

    it('does not suggest the card for an unknown zone', () => {
      expect(suggest(zoneHass, 'zone.missing')).toBeNull();
    });

    it('does not throw on a missing hass or a malformed entity id', () => {
      expect(suggest(undefined, 'zone.sailing_club')).toBeNull();
      expect(suggest({} as HomeAssistant, 'zone.sailing_club')).toBeNull();
      expect(suggest(zoneHass, undefined as unknown as string)).toBeNull();
      expect(suggest(zoneHass, 42 as unknown as string)).toBeNull();
      expect(suggest({ states: { 'zone.x': null } } as unknown as HomeAssistant, 'zone.x')).toBeNull();
    });
  });

  describe('Modes and Padding', () => {
    it('sets isMapOnly when default_mode is map_only', () => {
      const card = makeCard({ default_mode: 'map_only' });
      const isMapOnly = (card as unknown as { _isMapOnly: boolean })._isMapOnly;
      expect(isMapOnly).toBe(true);
    });

    it('sets isForecastOnly when default_mode is forecast_only', () => {
      const card = makeCard({ default_mode: 'forecast_only' });
      const isForecastOnly = (card as unknown as { _isForecastOnly: boolean })._isForecastOnly;
      expect(isForecastOnly).toBe(true);
    });

    it('identifies no_padding correctly', () => {
      const card = makeCard({ default_mode: 'map_only', no_padding: true });
      // We can't easily check the private render logic here without full DOM,
      // but we can check if the config is correctly stored
      expect((card as unknown as { _config: WindyCardConfig })._config.no_padding).toBe(true);
    });
  });

  describe('allow_geolocation', () => {
    // Sniffing the template's `values` array cannot see attributes — render and read the DOM.
    function renderIframe(card: WindyCard, mode: 'map' | 'forecast' = 'map'): HTMLIFrameElement | null {
      const method = mode === 'map' ? '_renderMap' : '_renderForecast';
      const template = (card as unknown as Record<string, () => unknown>)[method]();
      const container = document.createElement('div');
      render(template, container);
      return container.querySelector('iframe');
    }

    it('delegates geolocation on the ratio-wrapper branch', () => {
      const card = makeCard({ aspect_ratio: '16:9', allow_geolocation: true });
      expect(renderIframe(card)?.getAttribute('allow')).toBe('geolocation');
    });

    it('delegates geolocation on the fixed-height branch', () => {
      const card = makeCard({ aspect_ratio: '', height: 400, allow_geolocation: true });
      expect(renderIframe(card)?.getAttribute('allow')).toBe('geolocation');
    });

    it('delegates geolocation on the forecast iframe', () => {
      const card = makeCard({ allow_geolocation: true });
      expect(renderIframe(card, 'forecast')?.getAttribute('allow')).toBe('geolocation');
    });

    it('sandboxes both iframes without blocking scripts, same-origin or popups', () => {
      for (const panel of ['map', 'forecast'] as const) {
        const sandbox = renderIframe(makeCard({ allow_geolocation: true }), panel)?.getAttribute('sandbox') ?? '';
        expect(sandbox.split(' ')).toEqual(
          expect.arrayContaining(['allow-scripts', 'allow-same-origin', 'allow-popups']),
        );
        expect(sandbox).not.toContain('allow-top-navigation');
      }
      expect(renderIframe(makeCard({ aspect_ratio: '', height: 400 }))?.hasAttribute('sandbox')).toBe(true);
    });

    it('omits the allow attribute when the option is off', () => {
      expect(renderIframe(makeCard({ aspect_ratio: '16:9' }))?.hasAttribute('allow')).toBe(false);
      expect(renderIframe(makeCard({ aspect_ratio: '', height: 400 }))?.hasAttribute('allow')).toBe(false);
      expect(renderIframe(makeCard({ allow_geolocation: false }))?.hasAttribute('allow')).toBe(false);
    });
  });

  describe('allow_geolocation — insecure context warning', () => {
    // jsdom does not define isSecureContext at all, so every case sets it explicitly.
    function setSecureContext(value: boolean): void {
      Object.defineProperty(window, 'isSecureContext', { value, configurable: true });
    }

    afterEach(() => {
      setSecureContext(true);
      vi.restoreAllMocks();
    });

    it('warns when the option is on but the context is not secure', () => {
      setSecureContext(false);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      makeCard({ allow_geolocation: true });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('allow_geolocation');
      expect(warn.mock.calls[0][0]).toContain('secure context');
    });

    it('stays silent in a secure context', () => {
      setSecureContext(true);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      makeCard({ allow_geolocation: true });
      expect(warn).not.toHaveBeenCalled();
    });

    it('stays silent when the option is off, however insecure the context', () => {
      setSecureContext(false);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      makeCard({});
      makeCard({ allow_geolocation: false });
      expect(warn).not.toHaveBeenCalled();
    });

    it('warns only once per card, not on every setConfig', () => {
      setSecureContext(false);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const card = makeCard({ allow_geolocation: true });
      card.setConfig({ type: 'custom:windy-card', allow_geolocation: true, zoom: 8 });
      card.setConfig({ type: 'custom:windy-card', allow_geolocation: true, zoom: 9 });
      card.connectedCallback();
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('Accessibility & Keyboard', () => {
    it('switches to forecast on ArrowRight', () => {
      const card = makeCard({ default_mode: 'map' });
      const handleKeyDown = (
        card as unknown as { _handleTabKeyDown: (ev: Partial<KeyboardEvent>) => void }
      )._handleTabKeyDown.bind(card);
      handleKeyDown({ key: 'ArrowRight', preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect((card as unknown as { _mode: string })._mode).toBe('forecast');
    });

    it('switches back to map on ArrowLeft', () => {
      const card = makeCard({ default_mode: 'forecast' });
      const handleKeyDown = (
        card as unknown as { _handleTabKeyDown: (ev: Partial<KeyboardEvent>) => void }
      )._handleTabKeyDown.bind(card);
      handleKeyDown({ key: 'ArrowLeft', preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect((card as unknown as { _mode: string })._mode).toBe('map');
    });

    it('wraps around from forecast to map on ArrowRight', () => {
      const card = makeCard({ default_mode: 'forecast' });
      const handleKeyDown = (
        card as unknown as { _handleTabKeyDown: (ev: Partial<KeyboardEvent>) => void }
      )._handleTabKeyDown.bind(card);
      handleKeyDown({ key: 'ArrowRight', preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect((card as unknown as { _mode: string })._mode).toBe('map');
    });

    it('goes to first tab on Home', () => {
      const card = makeCard({ default_mode: 'forecast' });
      const handleKeyDown = (
        card as unknown as { _handleTabKeyDown: (ev: Partial<KeyboardEvent>) => void }
      )._handleTabKeyDown.bind(card);
      handleKeyDown({ key: 'Home', preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect((card as unknown as { _mode: string })._mode).toBe('map');
    });

    it('goes to last tab on End', () => {
      const card = makeCard({ default_mode: 'map' });
      const handleKeyDown = (
        card as unknown as { _handleTabKeyDown: (ev: Partial<KeyboardEvent>) => void }
      )._handleTabKeyDown.bind(card);
      handleKeyDown({ key: 'End', preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect((card as unknown as { _mode: string })._mode).toBe('forecast');
    });
  });

  describe('Interaction & Static Map', () => {
    it('initializes _isStatic from config', () => {
      const card = makeCard({ static_map: true });
      expect((card as unknown as { _isStatic: boolean })._isStatic).toBe(true);
    });

    it('toggles _isStatic when _toggleStatic is called', () => {
      const card = makeCard({ static_map: false });
      const toggle = (card as unknown as { _toggleStatic: (ev: Partial<Event>) => void })._toggleStatic.bind(card);
      toggle({ preventDefault: vi.fn() } as unknown as Event);
      expect((card as unknown as { _isStatic: boolean })._isStatic).toBe(true);
      toggle({ preventDefault: vi.fn() } as unknown as Event);
      expect((card as unknown as { _isStatic: boolean })._isStatic).toBe(false);
    });

    it('applies pointer-events: none to iframe when _isStatic is true', () => {
      const card = makeCard({ static_map: true });
      const rendered = (
        card as unknown as { _renderMap: () => { strings: TemplateStringsArray; values: unknown[] } }
      )._renderMap();

      // The pointerEvents string is in the values array if it's rendered into the style attribute
      const hasPointerEventsNone = rendered.values.some(
        (val) => typeof val === 'string' && val.includes('pointer-events: none;'),
      );
      expect(hasPointerEventsNone).toBe(true);
    });

    it('does not apply pointer-events: none to the forecast iframe when _isStatic is true', () => {
      const card = makeCard({ static_map: true });
      const rendered = (
        card as unknown as { _renderForecast: () => { strings: TemplateStringsArray; values: unknown[] } }
      )._renderForecast();

      const hasPointerEventsNone = rendered.values.some(
        (val) => typeof val === 'string' && val.includes('pointer-events: none;'),
      );
      expect(hasPointerEventsNone).toBe(false);
    });

    it('does not render the interaction lock toggle on the forecast panel', () => {
      const card = makeCard({ static_map: true });
      const rendered = (
        card as unknown as { _renderForecast: () => { strings: TemplateStringsArray; values: unknown[] } }
      )._renderForecast();

      const toggleButtonTemplate = rendered.values.find(
        (val) =>
          val &&
          typeof val === 'object' &&
          'strings' in val &&
          (val as { strings: TemplateStringsArray }).strings.join(' ').includes('static-toggle-button'),
      );

      expect(toggleButtonTemplate).toBeFalsy();
    });

    it('renders the lock icon based on _isStatic state', () => {
      const card = makeCard({ static_map: true });
      const rendered = (
        card as unknown as { _renderMap: () => { strings: TemplateStringsArray; values: unknown[] } }
      )._renderMap();

      // The toggleStaticButton is a TemplateResult in the values
      const toggleButtonTemplate = rendered.values.find(
        (val) =>
          val &&
          typeof val === 'object' &&
          'strings' in val &&
          (val as { strings: TemplateStringsArray }).strings.join(' ').includes('static-toggle-button'),
      );

      expect(toggleButtonTemplate).toBeTruthy();
      const values = (toggleButtonTemplate as { values: unknown[] }).values;

      // When _isStatic is true, it should show mdi:lock
      expect(values).toContain('mdi:lock');
    });
  });

  describe('Fullscreen', () => {
    // Finds the sub-template of a rendered wrapper whose markup contains `needle`
    const findSubTemplate = (rendered: { values: unknown[] }, needle: string) =>
      rendered.values.find(
        (val) =>
          val &&
          typeof val === 'object' &&
          'strings' in val &&
          (val as { strings: TemplateStringsArray }).strings.join(' ').includes(needle),
      ) as { values: unknown[] } | undefined;

    const renderMap = (card: WindyCard) =>
      (card as unknown as { _renderMap: () => { strings: TemplateStringsArray; values: unknown[] } })._renderMap();

    const renderForecast = (card: WindyCard) =>
      (
        card as unknown as { _renderForecast: () => { strings: TemplateStringsArray; values: unknown[] } }
      )._renderForecast();

    const mockEvent = () =>
      ({ preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: null, target: null }) as unknown as Event;

    it('is not fullscreen initially', () => {
      const card = makeCard({ overlay: 'wind' });
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(false);
    });

    it('renders the fullscreen button on the map panel', () => {
      const card = makeCard({ overlay: 'wind' });
      expect(findSubTemplate(renderMap(card), 'fullscreen-button')).toBeTruthy();
    });

    it('does not render the fullscreen button on the forecast panel', () => {
      const card = makeCard({ overlay: 'wind' });
      expect(findSubTemplate(renderForecast(card), 'fullscreen-button')).toBeFalsy();
    });

    it('omits the fullscreen button when hide_fullscreen_button is set', () => {
      const card = makeCard({ overlay: 'wind', hide_fullscreen_button: true });
      expect(findSubTemplate(renderMap(card), 'fullscreen-button')).toBeFalsy();
    });

    it('toggles _isFullscreen from the button', () => {
      const card = makeCard({ overlay: 'wind' });
      const toggle = (card as unknown as { _toggleFullscreen: (ev: Event) => void })._toggleFullscreen.bind(card);

      toggle(mockEvent());
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(true);
      toggle(mockEvent());
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(false);
    });

    it('swaps the button icon while fullscreen', () => {
      const card = makeCard({ overlay: 'wind' });
      expect(findSubTemplate(renderMap(card), 'fullscreen-button')?.values).toContain('mdi:fullscreen');

      (card as unknown as { _isFullscreen: boolean })._isFullscreen = true;
      expect(findSubTemplate(renderMap(card), 'fullscreen-button')?.values).toContain('mdi:fullscreen-exit');
    });

    it('highlights the button while fullscreen, like the other toggles', () => {
      const card = makeCard({ overlay: 'wind' });
      const button = () => {
        const container = document.createElement('div');
        render(renderMap(card), container);
        return container.querySelector('.fullscreen-button');
      };
      expect(button()?.classList.contains('is-active')).toBe(false);

      (card as unknown as { _isFullscreen: boolean })._isFullscreen = true;
      expect(button()?.classList.contains('is-active')).toBe(true);
    });

    it('pins the map container to the viewport while fullscreen', () => {
      const card = makeCard({ overlay: 'wind', aspect_ratio: '16:9' });
      expect(renderMap(card).values.some((v) => typeof v === 'string' && v.includes('position: fixed'))).toBe(false);

      (card as unknown as { _isFullscreen: boolean })._isFullscreen = true;
      const values = renderMap(card).values;
      expect(values.some((v) => typeof v === 'string' && v.includes('position: fixed'))).toBe(true);
      expect(values).toContain('fullscreen');
    });

    it('leaves the forecast panel untouched while fullscreen', () => {
      const card = makeCard({ overlay: 'wind' });
      (card as unknown as { _isFullscreen: boolean })._isFullscreen = true;
      expect(renderForecast(card).values.some((v) => typeof v === 'string' && v.includes('position: fixed'))).toBe(
        false,
      );
    });

    it('exits fullscreen on Escape', () => {
      const card = makeCard({ overlay: 'wind' });
      const keyDown = (card as unknown as { _handleFullscreenKeyDown: (ev: KeyboardEvent) => void })
        ._handleFullscreenKeyDown;

      (card as unknown as { _isFullscreen: boolean })._isFullscreen = true;
      keyDown({ key: 'Escape' } as KeyboardEvent);
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(false);
    });

    it('ignores other keys while fullscreen', () => {
      const card = makeCard({ overlay: 'wind' });
      const keyDown = (card as unknown as { _handleFullscreenKeyDown: (ev: KeyboardEvent) => void })
        ._handleFullscreenKeyDown;

      (card as unknown as { _isFullscreen: boolean })._isFullscreen = true;
      keyDown({ key: 'Enter' } as KeyboardEvent);
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(true);
    });

    it('toggles fullscreen on double click', () => {
      const card = makeCard({ overlay: 'wind' });
      const dblClick = (card as unknown as { _handleContainerDblClick: (ev: Event) => void })._handleContainerDblClick;

      dblClick.call(card, mockEvent());
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(true);
      dblClick.call(card, mockEvent());
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(false);
    });

    it('does not toggle on double click when the fullscreen button is hidden', () => {
      const card = makeCard({ overlay: 'wind', hide_fullscreen_button: true });
      const dblClick = (card as unknown as { _handleContainerDblClick: (ev: Event) => void })._handleContainerDblClick;

      dblClick.call(card, mockEvent());
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(false);
    });

    it('ignores double clicks that land on a toolbar button', () => {
      const card = makeCard({ overlay: 'wind' });
      const dblClick = (card as unknown as { _handleContainerDblClick: (ev: Event) => void })._handleContainerDblClick;
      const button = document.createElement('button');
      button.className = 'action-button reset-button';

      dblClick.call(card, { target: button, currentTarget: null } as unknown as Event);
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(false);
    });

    it('leaves fullscreen when the card is removed from the DOM', () => {
      const card = makeCard({ overlay: 'wind' });
      (card as unknown as { _isFullscreen: boolean })._isFullscreen = true;
      card.disconnectedCallback();
      expect((card as unknown as { _isFullscreen: boolean })._isFullscreen).toBe(false);
    });
  });

  describe('Throttling & Refresh Frequency', () => {
    it('applies URL updates immediately on initial load', () => {
      const card = makeCard({ update_interval: 5, latitude: 48.0, longitude: 11.0 });
      const src = getIframeSrc(card);
      expect(src).toContain('lat=48');
      expect(src).toContain('lon=11');
    });

    it('throttles subsequent updates and triggers trailing edge', () => {
      vi.useFakeTimers();
      const card = makeCard({ update_interval: 5, latitude: 48.0, longitude: 11.0 });

      // Simulate a change in hass (e.g. coordinates updated)
      const hassWithNewLocation = {
        ...mockHass,
        states: {
          'zone.home': {
            attributes: { latitude: 53.0, longitude: 9.0 },
          },
        },
      };

      // Set config to track zone.home so coordinate changes can trigger updates
      card.setConfig({
        type: 'custom:windy-card',
        update_interval: 5,
        location: 'zone.home',
      });
      // Force initial load of zone.home
      card.hass = hassWithNewLocation as unknown as typeof card.hass;
      (card as unknown as { performUpdate: () => void }).performUpdate();

      let src = getIframeSrc(card);
      expect(src).toContain('lat=53');
      expect(src).toContain('lon=9');

      // Now update the zone attributes to simulate movement (first update within throttle window)
      card.hass = {
        ...hassWithNewLocation,
        states: { 'zone.home': { attributes: { latitude: 54.0, longitude: 10.0 } } },
      } as unknown as typeof card.hass;
      (card as unknown as { performUpdate: () => void }).performUpdate();

      // The URL should NOT change yet (still lat=53 lon=9) because we are throttled
      src = getIframeSrc(card);
      expect(src).toContain('lat=53');
      expect(src).toContain('lon=9');

      // Another change within throttle window
      card.hass = {
        ...hassWithNewLocation,
        states: { 'zone.home': { attributes: { latitude: 55.0, longitude: 11.0 } } },
      } as unknown as typeof card.hass;
      (card as unknown as { performUpdate: () => void }).performUpdate();

      // Still should not have changed
      src = getIframeSrc(card);
      expect(src).toContain('lat=53');
      expect(src).toContain('lon=9');

      // Fast-forward time by 5 seconds (5000ms) to trigger trailing edge
      vi.advanceTimersByTime(5000);

      // Now it should have updated to the last queued coordinates (lat=55 lon=11)
      src = getIframeSrc(card);
      expect(src).toContain('lat=55');
      expect(src).toContain('lon=11');

      vi.useRealTimers();
    });

    it('drops a deferred move when the tracker returns before it fires', () => {
      vi.useFakeTimers();
      const card = makeCard({ update_interval: 5, location: 'zone.home' });
      const hassAt = (latitude: number) =>
        ({
          ...mockHass,
          states: { 'zone.home': { attributes: { latitude, longitude: 9.0 } } },
        }) as unknown as typeof card.hass;
      const performUpdate = () => (card as unknown as { performUpdate: () => void }).performUpdate();

      card.hass = hassAt(53.0);
      performUpdate();
      card.hass = hassAt(54.0);
      performUpdate();
      card.hass = hassAt(53.0);
      performUpdate();
      vi.advanceTimersByTime(5000);

      expect(getIframeSrc(card)).toContain('lat=53');
      vi.useRealTimers();
    });

    it('bypasses throttle on config change', () => {
      vi.useFakeTimers();
      const card = makeCard({ update_interval: 5, latitude: 48.0, longitude: 11.0 });

      // Change coordinates through config
      card.setConfig({
        type: 'custom:windy-card',
        update_interval: 5,
        latitude: 52.0,
        longitude: 13.0,
      });
      (card as unknown as { performUpdate: () => void }).performUpdate();

      // Should be updated immediately even within the 5s window
      const src = getIframeSrc(card);
      expect(src).toContain('lat=52');
      expect(src).toContain('lon=13');

      vi.useRealTimers();
    });

    it('cancels throttle timer on disconnectedCallback', () => {
      vi.useFakeTimers();
      const card = makeCard({ update_interval: 5, location: 'zone.home' });
      const hassWithNewLocation = {
        ...mockHass,
        states: {
          'zone.home': {
            attributes: { latitude: 53.0, longitude: 9.0 },
          },
        },
      };
      card.hass = hassWithNewLocation as unknown as typeof card.hass;
      (card as unknown as { performUpdate: () => void }).performUpdate();

      // Trigger a throttled update
      card.hass = {
        ...hassWithNewLocation,
        states: { 'zone.home': { attributes: { latitude: 54.0, longitude: 10.0 } } },
      } as unknown as typeof card.hass;
      (card as unknown as { performUpdate: () => void }).performUpdate();

      // Verify timer is set
      const timer = (card as unknown as { _throttleTimer?: ReturnType<typeof setTimeout> })._throttleTimer;
      expect(timer).toBeDefined();

      // Disconnect the card
      card.disconnectedCallback();

      // Timer should be cleared
      expect((card as unknown as { _throttleTimer?: ReturnType<typeof setTimeout> })._throttleTimer).toBeUndefined();

      vi.useRealTimers();
    });
  });

  describe('Rendering on hass pushes', () => {
    const entity = (state: string, attributes = {}) => ({ state, attributes });
    const states = {
      'zone.spot': entity('0', { latitude: 52.52, longitude: 13.405 }),
      'sensor.layer': entity('rain'),
      'sensor.power': entity('100'),
    };
    const hassWith = (changes: Record<string, unknown> = {}) =>
      ({ ...mockHass, states, ...changes }) as unknown as HomeAssistant;

    async function attach(config: Partial<WindyCardConfig> = {}) {
      const card = makeCard({ location: 'zone.spot', overlay_entity: 'sensor.layer', ...config });
      card.hass = hassWith();
      document.body.appendChild(card);
      await card.updateComplete;
      const render = vi.spyOn(card as unknown as { render: () => unknown }, 'render');
      const push = async (hass: HomeAssistant) => {
        card.hass = hass;
        await card.updateComplete;
      };
      return { card, render, push };
    }

    afterEach(() => {
      document.body.innerHTML = '';
      vi.useRealTimers();
    });

    it('ignores a push that changes nothing the card uses', async () => {
      const { render, push } = await attach();
      await push(hassWith({ states: { ...states, 'sensor.power': entity('101') } }));
      expect(render).not.toHaveBeenCalled();
    });

    it.each([
      ['location', { states: { ...states, 'zone.spot': entity('0', { latitude: 1, longitude: 2 }) } }, 'lat=1&lon=2'],
      ['overlay entity', { states: { ...states, 'sensor.layer': entity('clouds') } }, 'overlay=clouds'],
      ['language', { language: 'de' }, 'lang=de'],
    ])('follows a change of the %s', async (_name, changes, expected) => {
      const { card, push } = await attach();
      await push(hassWith(changes));
      expect(card.shadowRoot!.querySelector('iframe')!.getAttribute('src')).toContain(expected);
    });

    it('follows a change of the home position', async () => {
      const { card, push } = await attach({ location: undefined });
      await push(hassWith({ config: { latitude: 1, longitude: 2 } }));
      expect(card.shadowRoot!.querySelector('iframe')!.getAttribute('src')).toContain('lat=1&lon=2');
    });

    // Leaving the view drops the deferred move, and no later push repeats it once unrelated
    // pushes are ignored - so coming back has to catch up by itself.
    it('catches up on a deferred move after a disconnect', async () => {
      vi.useFakeTimers();
      const { card, push } = await attach({ update_interval: 60 });
      const moved = hassWith({ states: { ...states, 'zone.spot': entity('0', { latitude: 1, longitude: 2 }) } });
      await push(moved);
      card.remove();
      await vi.advanceTimersByTimeAsync(120_000);

      card.hass = { ...moved };
      document.body.appendChild(card);
      await card.updateComplete;

      expect(card.shadowRoot!.querySelector('iframe')!.getAttribute('src')).toContain('lat=1&lon=2');
    });
  });

  describe('Overlay loop', () => {
    it('parses overlay_loop from array or comma-separated string', () => {
      const card = makeCard({ overlay_loop: ['wind', 'rain'] });
      expect((card as unknown as { _config: WindyCardConfig })._config.overlay_loop).toEqual(['wind', 'rain']);

      const card2 = makeCard({ overlay_loop: 'wind, rain, temp' as unknown as string[] });
      expect((card2 as unknown as { _config: WindyCardConfig })._config.overlay_loop).toEqual(['wind', 'rain', 'temp']);
    });

    it('sanitizes and defaults overlay_loop_delay', () => {
      const card = makeCard({ overlay_loop_delay: -10 });
      expect((card as unknown as { _config: WindyCardConfig })._config.overlay_loop_delay).toBe(30);

      const card2 = makeCard({ overlay_loop_delay: 15 });
      expect((card2 as unknown as { _config: WindyCardConfig })._config.overlay_loop_delay).toBe(15);
    });

    it('does not accept a loop delay below one second', () => {
      const delayOf = (overlay_loop_delay: number) =>
        (makeCard({ overlay_loop_delay }) as unknown as { _config: WindyCardConfig })._config.overlay_loop_delay;
      expect(delayOf(0.2)).toBe(30);
      expect(delayOf(1)).toBe(1);
    });

    it('resolves active loop overlay based on _loopIndex', () => {
      const card = makeCard({ overlay_loop: ['wind', 'rain', 'temp'] });

      const getOverlay = (card as unknown as { _getOverlay: () => string })._getOverlay.bind(card);

      expect(getOverlay()).toBe('wind');

      (card as unknown as { _loopIndex: number })._loopIndex = 1;
      expect(getOverlay()).toBe('rain');

      (card as unknown as { _loopIndex: number })._loopIndex = 2;
      expect(getOverlay()).toBe('temp');

      (card as unknown as { _loopIndex: number })._loopIndex = 3;
      expect(getOverlay()).toBe('wind'); // wraps around
    });

    it('sets up a timer to cycle the overlay loop', () => {
      vi.useFakeTimers();
      const card = makeCard({ overlay_loop: ['wind', 'rain'], overlay_loop_delay: 10 });
      card.connectedCallback();

      // Trigger a render/update to ensure willUpdate processes the configuration
      (card as unknown as { performUpdate: () => void }).performUpdate();

      let src = getIframeSrc(card);
      expect(src).toContain('overlay=wind');

      // Fast forward by 10s
      vi.advanceTimersByTime(10000);
      (card as unknown as { performUpdate: () => void }).performUpdate();

      src = getIframeSrc(card);
      expect(src).toContain('overlay=rain');

      // Fast forward by another 10s
      vi.advanceTimersByTime(10000);
      (card as unknown as { performUpdate: () => void }).performUpdate();

      src = getIframeSrc(card);
      expect(src).toContain('overlay=wind');

      card.disconnectedCallback();
      vi.useRealTimers();
    });

    it('does not cycle the overlay loop while the page is hidden', () => {
      vi.useFakeTimers();
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      const card = makeCard({ overlay_loop: ['wind', 'rain'], overlay_loop_delay: 10 });
      card.connectedCallback();
      (card as unknown as { performUpdate: () => void }).performUpdate();

      // Every step is a full Windy reload, so a background tab must not take any.
      vi.advanceTimersByTime(50000);
      (card as unknown as { performUpdate: () => void }).performUpdate();
      expect(getIframeSrc(card)).toContain('overlay=wind');

      hidden.mockReturnValue(false);
      vi.advanceTimersByTime(10000);
      (card as unknown as { performUpdate: () => void }).performUpdate();
      expect(getIframeSrc(card)).toContain('overlay=rain');

      card.disconnectedCallback();
      hidden.mockRestore();
      vi.useRealTimers();
    });

    it('clears loop timer on disconnectedCallback', () => {
      vi.useFakeTimers();
      const card = makeCard({ overlay_loop: ['wind', 'rain'], overlay_loop_delay: 10 });
      card.connectedCallback();
      (card as unknown as { performUpdate: () => void }).performUpdate();

      expect((card as unknown as { _loopTimer?: unknown })._loopTimer).toBeDefined();

      card.disconnectedCallback();
      expect((card as unknown as { _loopTimer?: unknown })._loopTimer).toBeUndefined();

      vi.useRealTimers();
    });

    it('resets index and updates loop timer when config changes', () => {
      vi.useFakeTimers();
      const card = makeCard({ overlay_loop: ['wind', 'rain'], overlay_loop_delay: 10 });
      card.connectedCallback();
      (card as unknown as { performUpdate: () => void }).performUpdate();

      (card as unknown as { _loopIndex: number })._loopIndex = 1;

      // Update config with different overlays
      card.setConfig({
        type: 'custom:windy-card',
        overlay_loop: ['temp', 'clouds'],
        overlay_loop_delay: 20,
      });
      (card as unknown as { performUpdate: () => void }).performUpdate();

      // Loop index should be reset to 0
      expect((card as unknown as { _loopIndex: number })._loopIndex).toBe(0);

      const src = getIframeSrc(card);
      expect(src).toContain('overlay=temp');

      // Timer should now fire at 20s
      vi.advanceTimersByTime(20000);
      (card as unknown as { performUpdate: () => void }).performUpdate();

      const src2 = getIframeSrc(card);
      expect(src2).toContain('overlay=clouds');

      card.disconnectedCallback();
      vi.useRealTimers();
    });
  });

  describe('Overlay loop stop/start', () => {
    function renderMap(card: WindyCard): HTMLElement {
      const container = document.createElement('div');
      // host binds `this` in @click handlers, as the card's own shadow root does.
      render((card as unknown as { _renderMap: () => unknown })._renderMap(), container, { host: card });
      return container;
    }
    const update = (card: WindyCard) => (card as unknown as { performUpdate: () => void }).performUpdate();

    it('only offers the button on the map while a loop of two or more layers runs', () => {
      expect(renderMap(makeCard({})).querySelector('.loop-toggle-button')).toBeNull();
      expect(renderMap(makeCard({ overlay_loop: ['wind'] })).querySelector('.loop-toggle-button')).toBeNull();
      expect(
        renderMap(makeCard({ overlay_loop: ['wind', 'rain'] })).querySelector('.loop-toggle-button'),
      ).not.toBeNull();

      const card = makeCard({ overlay_loop: ['wind', 'rain'] });
      const forecast = document.createElement('div');
      render((card as unknown as { _renderForecast: () => unknown })._renderForecast(), forecast);
      expect(forecast.querySelector('.loop-toggle-button')).toBeNull();
    });

    it('labels the button with what it will do and shows whether the loop runs', () => {
      const card = makeCard({ overlay_loop: ['wind', 'rain'] });
      card.hass = { ...mockHass, language: 'de' } as unknown as typeof card.hass;

      let button = renderMap(card).querySelector('.loop-toggle-button');
      expect(button?.tagName).toBe('BUTTON');
      expect(button?.getAttribute('aria-label')).toBe('Ebenen-Schleife stoppen');
      expect(button?.getAttribute('aria-pressed')).toBe('true');
      expect(button?.classList.contains('is-active')).toBe(true);
      expect(button?.querySelector('ha-icon')?.getAttribute('icon')).toBe('mdi:repeat');

      (card as unknown as { _loopPaused: boolean })._loopPaused = true;
      button = renderMap(card).querySelector('.loop-toggle-button');
      expect(button?.getAttribute('aria-label')).toBe('Ebenen-Schleife starten');
      expect(button?.getAttribute('aria-pressed')).toBe('false');
      expect(button?.classList.contains('is-active')).toBe(false);
      expect(button?.querySelector('ha-icon')?.getAttribute('icon')).toBe('mdi:repeat-off');
    });

    it('holds the current layer while stopped and gives it a full delay again on start', () => {
      vi.useFakeTimers();
      const card = makeCard({ overlay_loop: ['wind', 'rain', 'temp'], overlay_loop_delay: 10 });
      card.connectedCallback();
      update(card);

      vi.advanceTimersByTime(10000);
      update(card);
      expect(getIframeSrc(card)).toContain('overlay=rain');

      renderMap(card).querySelector<HTMLButtonElement>('.loop-toggle-button')?.click();
      vi.advanceTimersByTime(60000);
      update(card);
      expect(getIframeSrc(card)).toContain('overlay=rain');

      // A reconnect (view change) must not restart a loop the user stopped.
      card.disconnectedCallback();
      card.connectedCallback();
      vi.advanceTimersByTime(60000);
      update(card);
      expect(getIframeSrc(card)).toContain('overlay=rain');

      renderMap(card).querySelector<HTMLButtonElement>('.loop-toggle-button')?.click();
      vi.advanceTimersByTime(9999);
      update(card);
      expect(getIframeSrc(card)).toContain('overlay=rain');
      vi.advanceTimersByTime(1);
      update(card);
      expect(getIframeSrc(card)).toContain('overlay=temp');

      card.disconnectedCallback();
      vi.useRealTimers();
    });

    it('starts again when the loop itself is reconfigured', () => {
      const card = makeCard({ overlay_loop: ['wind', 'rain'] });
      update(card);
      (card as unknown as { _loopPaused: boolean })._loopPaused = true;

      card.setConfig({ type: 'custom:windy-card', overlay_loop: ['temp', 'clouds'] });
      update(card);
      expect((card as unknown as { _loopPaused: boolean })._loopPaused).toBe(false);
    });
  });

  describe('Duplicate resource registration', () => {
    it('should not throw when the bundle is evaluated a second time', async () => {
      vi.resetModules();
      await expect(import('../src/windy-card.js')).resolves.toBeDefined();
    });

    it('should register the card in customCards only once when loaded twice', async () => {
      vi.resetModules();
      await import('../src/windy-card.js');

      const entries = (window.customCards ?? []).filter((card) => card.type === 'windy-card');
      expect(entries).toHaveLength(1);
    });
  });
});
