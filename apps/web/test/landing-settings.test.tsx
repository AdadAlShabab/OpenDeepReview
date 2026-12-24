import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { clearSessionKeys, db, saveSessionKeys } from "../src/db/index.js";
import { createKeyPoolEntry } from "../src/state/review-coordinator.js";
import { bindInMemoryTablesToRealDb } from "./in-memory-db.js";

describe("LandingView & SettingsModal (Key Pool + Privacy Gate)", () => {
  beforeEach(() => {
    bindInMemoryTablesToRealDb(db);
    clearSessionKeys();
  });

  it("opens SettingsModal, omits GitHub Models, and adds a provider key with privacy badge", async () => {
    render(
      <App
        RouterComponent={({ children }) => (
          <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
        )}
      />,
    );

    const pill = await screen.findByTestId("key-pool-pill");
    expect(pill).toHaveTextContent(/Configure API Keys/i);

    fireEvent.click(pill);

    const dialog = await screen.findByRole("dialog", {
      name: /Key Pool, Privacy & Vault Settings/i,
    });
    expect(dialog).toBeInTheDocument();

    const providerSelect = screen.getByLabelText("Provider") as HTMLSelectElement;
    const optionTexts = Array.from(providerSelect.options).map((o) => o.text);
    expect(optionTexts.join(" ")).not.toMatch(/GitHub Models/i);
    expect(providerSelect.options.length).toBe(10);

    fireEvent.change(providerSelect, { target: { value: "openrouter" } });
    fireEvent.change(screen.getByLabelText("API Key"), {
      target: { value: "sk-or-test-123" },
    });
    fireEvent.change(screen.getByLabelText("Key label"), {
      target: { value: "OR Free" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add Key to Pool/i }));

    await waitFor(() => {
      expect(screen.getByText("OR Free")).toBeInTheDocument();
      expect(screen.getByText("ZERO RETENTION")).toBeInTheDocument();
    });
  });

  it("shows MAY_TRAIN consent checkbox for Google AI Studio keys and blocks start until consented", async () => {
    const geminiKey = createKeyPoolEntry({
      provider: "google-ai-studio",
      apiKey: "AIza-test-free",
      label: "Gemini Free",
      model: "gemini-4-hydrogen",
    });
    saveSessionKeys([geminiKey]);

    render(
      <App
        RouterComponent={({ children }) => (
          <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
        )}
      />,
    );

    const consentCheckbox = await screen.findByTestId("privacy-consent-checkbox");
    expect(consentCheckbox).not.toBeChecked();

    // Switch to paste tab & click Start without checking consent
    fireEvent.click(screen.getByRole("button", { name: /Paste Text/i }));
    fireEvent.change(screen.getByLabelText("Paste document content"), {
      target: { value: "# Paper\nSome draft content." },
    });
    fireEvent.click(screen.getByTestId("start-review-btn"));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/MAY_TRAIN/i);
    });

    fireEvent.click(consentCheckbox);
    expect(consentCheckbox).toBeChecked();
  });
});
