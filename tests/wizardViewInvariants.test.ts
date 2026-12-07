// ─── T3: регрессионные инварианты вида / готовности / клик-в-гео (аудит §4) ──
// Закрепляет формулу вида (worldPx = canvasH·2^(z0+log2 scale)), санацию
// сохранённого вида и строгость wizardClickToGeo (null при отсутствии зеркала).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  worldPxOf,
  zoomOfView,
  sanitizeSavedView,
  sanitizeView,
  spbFallbackView,
  mapFitKey,
  ZOOM_REF,
  MIN_ZOOM,
  MAX_ZOOM,
} from "../src/components/map/viewMath";
import {
  wizardClickToGeo,
  readWizardViewMirror,
  type WizardViewMirror,
} from "../src/utils/mapGeoPick";
import { latToMerc, mercToLat } from "../src/components/map/viewMath";

describe("T3: инвариант вида worldPx = canvasH · 2^(z0 + log2 scale)", () => {
  // Детерминированный PRNG (mulberry32) — property-style без flaky.
  const rnd = (() => {
    let s = 0x9e3779b9;
    return () => {
      s |= 0;
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();

  it("согласованность worldPxOf ↔ zoomOfView на случайных валидных видах", () => {
    for (let i = 0; i < 200; i++) {
      const canvasH = 280 + rnd() * 800; // реальные высоты канваса
      const z = MIN_ZOOM + rnd() * (MAX_ZOOM - MIN_ZOOM); // z ∈ [3..19]
      const z0 = [10, 12, 14, 16][Math.floor(rnd() * 4)];
      const scale = Math.pow(2, z - z0);
      const wp = worldPxOf(canvasH, scale, z0);
      // Инвариант: мир = высота канваса × 2^zoom (в диапазоне clamp min 256)
      const expected = Math.max(256, canvasH * Math.pow(2, z));
      expect(wp).toBeCloseTo(expected, 6);
      // Обратный ход: zoom из worldPx даёт тот же z
      expect(zoomOfView(scale, z0)).toBeCloseTo(z, 9);
    }
  });

  it("ZOOM_REF=14: scale=1 ⇔ мир = canvasHeight·2^14 (эталон не менялся)", () => {
    expect(ZOOM_REF).toBe(14);
    expect(worldPxOf(500, 1)).toBe(500 * Math.pow(2, 14));
    expect(MIN_ZOOM).toBe(3);
    expect(MAX_ZOOM).toBe(19);
  });

  it("latToMerc ↔ mercToLat обратны (basis для fracY кликов)", () => {
    for (let i = 0; i < 100; i++) {
      const lat = -85 + rnd() * 170;
      expect(mercToLat(latToMerc(lat))).toBeCloseTo(lat, 8);
    }
  });
});

describe("T3: санация сохранённого вида (sanitizeSavedView)", () => {
  const key = "tiles|60,59,29,31";
  const valid = { offsetX: 100, offsetY: -5000, scale: 2, z0: ZOOM_REF };

  it("принимает валидный свой вид (тот же fitKey)", () => {
    expect(sanitizeSavedView(valid as any, key, key)).not.toBeNull();
  });

  it("отвергает NaN/Infinity/scale<=0", () => {
    expect(
      sanitizeSavedView({ ...valid, scale: NaN } as any, key, key),
    ).toBeNull();
    expect(
      sanitizeSavedView({ ...valid, offsetX: Infinity } as any, key, key),
    ).toBeNull();
    expect(
      sanitizeSavedView({ ...valid, scale: 0 } as any, key, key),
    ).toBeNull();
    expect(
      sanitizeSavedView({ ...valid, scale: -1 } as any, key, key),
    ).toBeNull();
    expect(sanitizeView({ offsetX: NaN, offsetY: 0, scale: 1 })).toBeNull();
  });

  it("отвергает абсурдный zoom вне [MIN_ZOOM−1, MAX_ZOOM+2]", () => {
    // scale≈3700 при z0=14 → z≈25.8 — исторический баг «камера в космосе»
    expect(
      sanitizeSavedView({ ...valid, scale: 3700 } as any, key, key),
    ).toBeNull();
    // слишком мелкий z (мир меньше экрана) — тоже битый
    expect(
      sanitizeSavedView({ ...valid, scale: 1e-9 } as any, key, key),
    ).toBeNull();
    // граничные допустимые: z = MAX_ZOOM+2 и MIN_ZOOM−1 включительно проходят
    expect(
      sanitizeSavedView(
        { ...valid, scale: Math.pow(2, MAX_ZOOM + 2 - ZOOM_REF) } as any,
        key,
        key,
      ),
    ).not.toBeNull();
    expect(
      sanitizeSavedView(
        { ...valid, scale: Math.pow(2, MIN_ZOOM - 1 - ZOOM_REF) } as any,
        key,
        key,
      ),
    ).not.toBeNull();
  });

  it("отвергает чужой fitKey (stale-вид от другой карты уводит камеру)", () => {
    expect(sanitizeSavedView(valid as any, key, "img|1,0,0,1")).toBeNull();
    expect(sanitizeSavedView(valid as any, key, null)).toBeNull();
  });

  it("mapFitKey различает тайловую и растровую карту и их bounds", () => {
    const tiles = { bounds: { north: 60, south: 59, west: 29, east: 31 } };
    const img = {
      dataUrl: "data:x",
      bounds: { north: 60, south: 59, west: 29, east: 31 },
    };
    expect(mapFitKey(tiles as any)).not.toBe(mapFitKey(img as any));
    expect(mapFitKey(null)).toBe("");
  });
});

describe("T3: строгость wizardClickToGeo (клики не ставят точки «в пустоту»)", () => {
  const KEY = "tq-view";
  beforeEach(() => localStorage.removeItem(KEY));
  afterEach(() => localStorage.removeItem(KEY));

  it("null при отсутствии зеркала вида", () => {
    expect(readWizardViewMirror()).toBeNull();
    expect(wizardClickToGeo(400, 300, 600)).toBeNull();
    expect(wizardClickToGeo(null, 400, 300)).toBeNull();
  });

  it("null при зеркале без валидного height (размер ещё не зафиксирован)", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ offsetX: 0, offsetY: 0, scale: 1, z0: 14 }),
    );
    // Без height fallback на canvasHeight аргумента старой сигнатуры не происходит
    // в явной форме (mirror, sx, sy) — обязана быть null.
    const m = readWizardViewMirror()!;
    expect(wizardClickToGeo(m, 400, 300)).toBeNull();
  });

  it("roundtrip гео→экран→гео с точностью ε (СПб)", () => {
    const canvasH = 600;
    const view = spbFallbackView(canvasH);
    const mirror: WizardViewMirror = {
      ...view,
      width: 900,
      height: canvasH,
    };
    // Центрируем по X: offsetX так, чтобы СПб была примерно по центру
    const worldPx = canvasH * Math.pow(2, view.z0! + Math.log2(view.scale));
    const lngSPB = 30.3146,
      latSPB = 59.9398;
    const fracX = (lngSPB + 180) / 360;
    const fracY = latToMerc(latSPB);
    const ox = 450 - fracX * worldPx;
    const oy = 300 - fracY * worldPx;
    const m: WizardViewMirror = {
      offsetX: ox,
      offsetY: oy,
      scale: view.scale,
      z0: view.z0,
      width: 900,
      height: canvasH,
    };
    localStorage.setItem(KEY, JSON.stringify(m));
    const geo = wizardClickToGeo(450, 300, canvasH);
    expect(geo).not.toBeNull();
    expect(geo!.lng).toBeCloseTo(lngSPB, 4);
    expect(geo!.lat).toBeCloseTo(latSPB, 4);
    void worldPx;
  });

  it("битое зеркало (NaN offset / scale<=0) читается как null", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ offsetX: NaN, offsetY: 0, scale: 1, height: 600 }),
    );
    expect(readWizardViewMirror()).toBeNull();
    localStorage.setItem(
      KEY,
      JSON.stringify({ offsetX: 0, offsetY: 0, scale: 0, height: 600 }),
    );
    expect(readWizardViewMirror()).toBeNull();
    localStorage.setItem(KEY, "{не json");
    expect(readWizardViewMirror()).toBeNull();
  });
});
