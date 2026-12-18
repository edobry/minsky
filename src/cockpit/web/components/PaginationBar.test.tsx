/**
 * PaginationBar tests (mt#5359).
 *
 * Pins the properties the four paged list widgets rely on: prev/next disable at
 * the bounds, the bar can be hidden outright, and the controls can be suppressed
 * while the label stays (MemoriesList search mode).
 *
 * Run via:
 *   bun test --preload ./tests/dom-setup.ts src/cockpit/web/components/PaginationBar.test.tsx
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { PaginationBar, formatCountLabel } from "./PaginationBar";

afterEach(cleanup);

function renderBar(overrides: Partial<Parameters<typeof PaginationBar>[0]> = {}) {
  const pages: number[] = [];
  const utils = render(
    <PaginationBar
      page={2}
      pageCount={3}
      onPage={(p) => pages.push(p)}
      label="30 tasks"
      spacingClassName="pt-2 mt-1"
      textClassName="text-xs"
      {...overrides}
    />
  );
  return { pages, ...utils };
}

describe("PaginationBar (mt#5359)", () => {
  test("mid-range: both buttons enabled, readout and label render, clicks page", () => {
    const { pages } = renderBar();
    const prev = screen.getByRole("button", { name: "Previous page" }) as HTMLButtonElement;
    const next = screen.getByRole("button", { name: "Next page" }) as HTMLButtonElement;
    expect(prev.disabled).toBe(false);
    expect(next.disabled).toBe(false);
    expect(screen.getByText("30 tasks")).toBeTruthy();
    expect(screen.getByText("2 / 3")).toBeTruthy();

    fireEvent.click(prev);
    fireEvent.click(next);
    expect(pages).toEqual([1, 3]);
  });

  test("first page disables Previous only", () => {
    renderBar({ page: 1 });
    expect(
      (screen.getByRole("button", { name: "Previous page" }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect((screen.getByRole("button", { name: "Next page" }) as HTMLButtonElement).disabled).toBe(
      false
    );
  });

  test("last page disables Next only", () => {
    renderBar({ page: 3 });
    expect(
      (screen.getByRole("button", { name: "Previous page" }) as HTMLButtonElement).disabled
    ).toBe(false);
    expect((screen.getByRole("button", { name: "Next page" }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });

  test("hidden renders nothing", () => {
    const { container } = renderBar({ hidden: true });
    expect(container.innerHTML).toBe("");
  });

  test("single page shows the label without controls", () => {
    renderBar({ pageCount: 1, page: 1 });
    expect(screen.getByText("30 tasks")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
  });

  test("controlsHidden keeps the label but drops the controls", () => {
    renderBar({ controlsHidden: true });
    expect(screen.getByText("30 tasks")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  });

  test("carries the per-widget wrapper, text and label classes through", () => {
    const { container } = renderBar({
      spacingClassName: "pt-3 mt-2",
      textClassName: "text-small",
      labelClassName: "tabular-nums",
    });
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).toBe(
      "flex items-center justify-between pt-3 mt-2 border-t border-border"
    );
    expect(screen.getByText("30 tasks").className).toBe(
      "text-small text-muted-foreground tabular-nums"
    );
    expect(screen.getByText("2 / 3").className).toBe(
      "text-small text-muted-foreground px-1 tabular-nums"
    );
  });
});

describe("formatCountLabel", () => {
  test("unfiltered pluralises, filtered reports the shown count", () => {
    expect(formatCountLabel("task", 1, 1)).toBe("1 task");
    expect(formatCountLabel("task", 5, 5)).toBe("5 tasks");
    expect(formatCountLabel("task", 2, 5)).toBe("2 of 5 shown");
  });
});
