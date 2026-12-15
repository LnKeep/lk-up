import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Button } from "../components/Button.tsx";
import { Dialog } from "../components/Dialog.tsx";

describe("Dialog", () => {
  it("is a labelled modal dialog that takes focus and closes on Escape and the backdrop", () => {
    const onClose = vi.fn();
    render(
      <Dialog
        title="Remove Tom?"
        onClose={onClose}
        closeLabel="Cancel"
        actions={<Button variant="danger">Remove</Button>}
      >
        <p>Their devices lose access.</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Remove Tom?" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(dialog);
    expect(dialog.textContent).toContain("Their devices lose access.");
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("ignores Escape and the backdrop while busy", () => {
    const onClose = vi.fn();
    render(
      <Dialog title="Working" onClose={onClose} closeLabel="Cancel" busy actions={<span />} />,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
  });
});
