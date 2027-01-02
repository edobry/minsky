import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { TaskStatusBadge } from "./TaskStatusBadge";

afterEach(cleanup);

function classesOf(el: HTMLElement): string[] {
  return el.className.split(/\s+/).filter(Boolean).sort();
}

describe("TaskStatusBadge", () => {
  test("renders the status text with the shared pill classes plus caller classes", () => {
    const { getByText } = render(
      <TaskStatusBadge status="IN-PROGRESS" className="text-small whitespace-nowrap" />
    );
    const el = getByText("IN-PROGRESS");
    expect(classesOf(el)).toEqual(
      ["font-medium", "px-1.5", "py-0.5", "rounded-full", "text-small", "whitespace-nowrap"].sort()
    );
  });

  test("passes through a different layout class without adding others", () => {
    const { getByText } = render(
      <TaskStatusBadge status="DONE" className="text-xs flex-shrink-0" />
    );
    expect(classesOf(getByText("DONE"))).toEqual(
      ["flex-shrink-0", "font-medium", "px-1.5", "py-0.5", "rounded-full", "text-xs"].sort()
    );
  });

  test("renders only the base classes when no className is given", () => {
    const { getByText } = render(<TaskStatusBadge status="TODO" />);
    expect(classesOf(getByText("TODO"))).toEqual(
      ["font-medium", "px-1.5", "py-0.5", "rounded-full"].sort()
    );
  });
});
