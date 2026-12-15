import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Lamp } from "../components/Lamp.tsx";
import { StatusBadge } from "../components/StatusBadge.tsx";

describe("Lamp", () => {
  it("is decorative without a label and carries its state", () => {
    const { container } = render(<Lamp state="run" />);
    const lamp = container.querySelector("i");
    expect(lamp).not.toBeNull();
    expect(lamp?.getAttribute("aria-hidden")).toBe("true");
    expect(lamp?.className).toContain("ui-lamp--run");
    expect(lamp?.className).toContain("ui-lamp--lit");
  });

  it("dims when lit is false and exposes a label when given", () => {
    render(<Lamp state="stop" lit={false} label="Stopped" />);
    const lamp = screen.getByRole("img", { name: "Stopped" });
    expect(lamp.className).toContain("ui-lamp--dim");
    expect(lamp.getAttribute("data-lit")).toBe("false");
  });
});

describe("StatusBadge", () => {
  it("colors the word by tone and lights the lamp", () => {
    render(<StatusBadge tone="warn">Waiting</StatusBadge>);
    const badge = screen.getByText("Waiting").closest(".ui-badge");
    expect(badge?.className).toContain("ui-badge--warn");
    expect(badge?.querySelector("i")?.getAttribute("data-lit")).toBe("true");
  });

  it("keeps the lamp unlit for the neutral tone", () => {
    render(<StatusBadge>Draft</StatusBadge>);
    const badge = screen.getByText("Draft").closest(".ui-badge");
    expect(badge?.querySelector("i")?.getAttribute("data-lit")).toBe("false");
  });
});
