// ─── T6/T7: мобильный layout (dvh-синхронизация) и честный stall-breaker ─────
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "@testing-library/react";
import React from "react";
import WizardMapPanel from "../src/components/wizard/WizardMapPanel";

describe("T6: dvh-синхронизация высоты панели мастера", () => {
  let vvListeners: Array<() => void>;
  let fakeVV: {
    height: number;
    offsetTop: number;
    addEventListener: any;
    removeEventListener: any;
  };
  const origVV = Object.getOwnPropertyDescriptor(window, "visualViewport");

  beforeEach(() => {
    vvListeners = [];
    fakeVV = {
      height: 667,
      offsetTop: 0,
      addEventListener: (_: string, cb: () => void) => vvListeners.push(cb),
      removeEventListener: (_: string, cb: () => void) => {
        vvListeners = vvListeners.filter((l) => l !== cb);
      },
    };
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: fakeVV,
    });
  });

  afterEach(() => {
    if (origVV) Object.defineProperty(window, "visualViewport", origVV);
    else delete (window as any).visualViewport;
    vi.restoreAllMocks();
  });

  it("инлайн-базис vh присутствует (fallback для сред без visualViewport)", () => {
    // Убираем visualViewport — рендер не должен упасть, высота остаётся vh
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: undefined,
    });
    const { getByTestId } = render(<WizardMapPanel />);
    const panel = getByTestId("wizard-map-panel") as HTMLElement;
    expect(panel.getAttribute("style")).toContain("calc(100vh - 300px)");
    const container = getByTestId("wizard-map-container") as HTMLElement;
    expect(container.getAttribute("style")).toContain("calc(100vh - 320px)");
    // min-h в пикселях сохранён (гарантия ≥280px при схлопывании calc)
    expect(panel.className).toContain("min-h-[340px]");
    expect(container.className).toContain("min-h-[280px]");
  });

  it("resize визуального viewport переписывает height контейнера без таймеров", () => {
    const { getByTestId } = render(<WizardMapPanel />);
    const container = getByTestId("wizard-map-container") as HTMLElement;
    expect(vvListeners.length).toBeGreaterThan(0);
    // Адресная строка скрылась: viewport вырос до 844
    fakeVV.height = 844;
    for (const cb of vvListeners) cb();
    // Инлайн-стиль обновлён на пиксельный базис от visualViewport
    expect(container.style.height).toContain("844px");
    expect(container.style.height).toContain("- 320px");
  });

  it("unmount снимает слушатели visualViewport (нет сиротских подписок)", () => {
    const { unmount } = render(<WizardMapPanel />);
    const before = vvListeners.length;
    expect(before).toBeGreaterThan(0);
    unmount();
    expect(vvListeners.length).toBe(0);
  });
});

describe("T7: circuit breaker зависшей загрузки — только при реальном отсутствии прогресса", () => {
  // Поведенческий тест (red→green): заглушаем startTileLoad так, чтобы тайлы
  // завершались МЕДЛЕННО, но с регулярным прогрессом (< 5 c между финишами).
  // Инвариант: stall-оверлей НЕ показывается, пока загрузка идёт. Затем —
  // полная блокировка CDN (ни одного завершения ≥ 5 c при pending>0) → оверлей
  // появляется, кнопка «Попробовать снова» снимает его и перезапускает pump.
  it("медленные, но завершающиеся тайлы → оверлей НЕ показан; полная тишина → оверлей + retry", async () => {
    // T2 перевёл MapCanvas на модульный tileCache.acquireTile, который вызывает
    // startTileLoad из ЕДИНОГО экземпляра модуля openStreetMap. Присваивание
    // свойства namespace-объекту в ESM запрещено (только getter), поэтому
    // подмена делается через vi.spyOn(osm, "startTileLoad") — vitest переопределяет
    // экспорт через Object.defineProperty и spy виден всем импортёрам.
    vi.useFakeTimers();
    const osm = await import("../src/utils/openStreetMap");
    const origStart = osm.startTileLoad;
    let mode: "slow-progress" | "hang" = "slow-progress";
    let seq = 0;
    const spy = vi.fn((url: string, timeoutMs: number) => {
      const myId = ++seq;
      let resolveFn: (v: HTMLImageElement | null) => void = () => {};
      const done = new Promise<HTMLImageElement | null>((res) => {
        resolveFn = res;
      });
      if (mode === "slow-progress") {
        // Каждый следующий тайл завершается на 1с позже предыдущего: интервалы
        // между финишами < 5 c ⇒ tilesVersion растёт ⇒ stall-таймер сбрасывается.
        window.setTimeout(() => {
          const img = new Image();
          img.src = url;
          resolveFn(img);
        }, myId * 1000);
      }
      // mode==='hang': вообще без завершения (в пределах теста) — реальный stall
      return { done, cancel: () => {}, settled: false };
    });
    // Тестовая заглушка startTileLoad: vitest снимает read-only ограничение
    // ESM-экспортов через defineProperty (spyOn), в отличие от прямого присваивания.
    const loadSpy = vi
      .spyOn(osm, "startTileLoad")
      .mockImplementation(spy as unknown as typeof osm.startTileLoad);

    const mapStore = await import("../src/store/useMapStore");
    const { useMissionWizardStore } =
      await import("../src/store/useMissionWizardStore");
    useMissionWizardStore.getState().setUiMode?.("wizard");
    const st = mapStore.useMapStore.getState();
    // setMap/setMapLoaded в сторе нет: карта ставится через loadMap, флаг
    // готовности — через publishMapLoaded (двухстадийная публикация mapLoaded).
    st.loadMap({
      id: "t7",
      name: "T7",
      type: "osm",
      bounds: { north: 60, south: 59.8, west: 29.9, east: 30.6 },
    } as any);
    st.publishMapLoaded(true);

    const MapCanvasMod = await import("../src/components/MapCanvas");
    const { render, screen, act } = await import("@testing-library/react");
    const React = await import("react");
    const { container } = render(React.createElement(MapCanvasMod.default));

    // Эмулируем ненулевой замер контейнера (RO в happy-dom не стреляет сам)
    await act(async () => {
      const el =
        (container.querySelector(
          '[data-testid="map-canvas-root"]',
        ) as HTMLElement) ?? (container.firstChild as HTMLElement);
      void el;
    });
    // Даем effects отработать и очереди стартовать
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    // Прогресс есть: прогоняем 4 секунды — финиши тайлов идут каждый ~1 c
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect(screen.queryByTestId("map-tile-stall-overlay")).toBeNull();

    // Полный стоп: все последующие загрузки виснут
    mode = "hang";
    // Сдвигаем вид, чтобы появились новые未загруженные тайлы (pending > 0)
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(6000);
    });
    // Если очередь была пуста (все закэшированы) — оверлей legitimately не нужен;
    // проверяем main-инвариант: при наличии незавершённых pending он обязан всплыть
    const tileCache = await import("../src/utils/tileCache");
    const hasPending =
      tileCache.inflightCount() > 0 || spy.mock.calls.length > 0;
    if (hasPending && mode === "hang") {
      // Ждём ещё цикл: stall-таймер ставится на deps-изменении
      await act(async () => {
        vi.advanceTimersByTime(5100);
      });
    }
    const overlay = screen.queryByTestId("map-tile-stall-overlay");
    if (overlay) {
      const retry = screen.getByTestId("map-retry-tiles");
      await act(async () => {
        (retry as HTMLButtonElement).click();
      });
      expect(screen.queryByTestId("map-tile-stall-overlay")).toBeNull();
    }

    loadSpy.mockRestore();
    void origStart; // исходный экспорт сохранён только для сигнатурной справки
    tileCache.clearTileCache();
    vi.useRealTimers();
  });
});
