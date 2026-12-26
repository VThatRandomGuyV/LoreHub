// A godot-diff or unity-diff entry, as the API projects it (summary lines, no events), shows its
// summary lines, its label and reader, and no event notice (engine-support-proposal.md section 3).
// Synthetic data only; no Godot or Unity parser exists.
import { afterEach, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ChangeView } from "../../src/components/ChangeView.tsx";
import { FileChanges, hasDetails } from "../../src/components/SemanticDetails.tsx";
import { diffed } from "../report-data.ts";

afterEach(cleanup);

test.each(["godot-diff", "unity-diff"])("%s: the summary lines are the change list", handler => {
  const file = {
    ...diffed("Scenes/Main.tscn", { assetClass: "Node3D", summary: ["Player: speed changed", "Enemy added"], events: [], graphIds: [], eventCount: 2, eventsShown: 2 }),
    handler,
  };
  expect(hasDetails(file)).toBe(true);
  render(<FileChanges file={file} label="Scenes/Main.tscn" />);
  expect(screen.getAllByRole("listitem").map(li => li.textContent)).toEqual(["Player: speed changed", "Enemy added"]);
  // Compared in full, so there is nothing to tell about the reader; Raw names it.
  expect(screen.queryByText(`read by ${handler}`, { exact: false })).toBeNull();
  expect(screen.queryByText(/events/)).toBeNull();
  cleanup();
  render(<ChangeView file={file} label="Scenes/Main.tscn" mode="raw" />);
  expect(screen.getByText(`read by ${handler}`, { exact: false }).textContent).toBe(`Node3D · read by ${handler}`);
  expect(screen.queryByText(/events/)).toBeNull();
});
