// The app's settings: what's stored, and the dialog that edits them.
import { BUNDLED_FONTS, CUSTOM_FONT, DEFAULT_FONT, boldWeight, fontAvailable, fontStack } from "./fonts";
import type { Session } from "./main";
import type { ThemeName } from "./themes";
import { $, getSegment, setSegment, store } from "./ui";

// ---------- persisted settings ----------

export type ThemePref = "system" | ThemeName;

export interface Settings {
  binary: string;
  /** A bundled font's name, or CUSTOM_FONT to use `customFont`. */
  font: string;
  /** Name of a font installed on this computer (when `font` is CUSTOM_FONT). */
  customFont: string;
  /** Terminal font size in pixels. */
  fontSize: number;
  lineHeight: number;
  /** Settings schema version, for migrating old defaults. */
  v?: number;
  theme: ThemePref;
  notifications: boolean;
  /** Reopen last session's workspace on launch. */
  restore: boolean;
  /** Stop two sessions editing the same file at the same time. */
  interlock?: boolean;
}

export let settings: Settings = store.get<Settings>("settings", {
  binary: "",
  font: "Cascadia Mono",
  customFont: "",
  fontSize: 12,
  lineHeight: 1,
  theme: "dark",
  notifications: true,
  restore: true,
});
// v1 saved the old default size (13) with every setting; move it to the new default.
if ((settings.v ?? 1) < 2) {
  if (settings.fontSize === 13) settings.fontSize = 12;
  settings.v = 2;
}
// Sizes are in pixels. A build that briefly stored points (v3: 12 kept as 12, others
// converted px → pt) is converted back.
if (settings.v === 3 && settings.fontSize !== 12) settings.fontSize = Math.round((settings.fontSize * 4) / 3);
if ((settings.v ?? 1) < 4) settings.v = 4;
if (settings.font !== CUSTOM_FONT && !BUNDLED_FONTS.some((f) => f.name === settings.font)) settings.font = DEFAULT_FONT;
if (typeof settings.customFont !== "string") settings.customFont = "";

/** The terminal's font family: the chosen bundled font, or the custom installed one. */
export const termFont = () =>
  settings.font === CUSTOM_FONT ? settings.customFont.trim() || DEFAULT_FONT : settings.font;

/** The terminal font size in CSS pixels. */
export const fontPx = () => settings.fontSize;

export interface SettingsDeps {
  sessions: Session[];
  applyTheme(): void;
  checkCli(): Promise<void>;
}

// ---------- settings ----------

export function openSettings() {
  $<HTMLInputElement>("#s-binary").value = settings.binary;
  $<HTMLInputElement>("#s-font").value = String(settings.fontSize);
  $<HTMLInputElement>("#s-notify").checked = settings.notifications;
  $<HTMLInputElement>("#s-restore").checked = settings.restore;
  $<HTMLInputElement>("#s-interlock").checked = settings.interlock !== false;
  setSegment("#s-theme", settings.theme);
  setSegment("#s-line", String(settings.lineHeight));
  $<HTMLSelectElement>("#s-termfont").value = settings.font;
  $<HTMLInputElement>("#s-customfont").value = settings.customFont;
  updateFontFields();
  const dlg = $<HTMLDialogElement>("#settings-dialog");
  dlg.returnValue = "";
  dlg.showModal();
}

export function initSettings(deps: SettingsDeps) {
  $<HTMLDialogElement>("#settings-dialog").addEventListener("close", () => {
    if ($<HTMLDialogElement>("#settings-dialog").returnValue !== "ok") return;
    const font = Number($<HTMLInputElement>("#s-font").value);
    settings = {
      binary: $<HTMLInputElement>("#s-binary").value.trim(),
      font: $<HTMLSelectElement>("#s-termfont").value || DEFAULT_FONT,
      customFont: $<HTMLInputElement>("#s-customfont").value.trim(),
      fontSize: Number.isFinite(font) && font >= 8 && font <= 32 ? Math.round(font * 2) / 2 : 12,
      lineHeight: Number(getSegment("#s-line")) || 1,
      theme: (getSegment("#s-theme") || "dark") as ThemePref,
      notifications: $<HTMLInputElement>("#s-notify").checked,
      restore: $<HTMLInputElement>("#s-restore").checked,
      interlock: $<HTMLInputElement>("#s-interlock").checked,
      v: 4,
    };
    store.set("settings", settings);
    deps.applyTheme();
    // Load the font before handing it to xterm so it measures the real glyphs.
    void Promise.all(["400", "600"].map((w) => document.fonts.load(`${w} ${fontPx()}px "${termFont()}"`)))
      .catch(() => {})
      .then(() => {
        for (const s of deps.sessions) {
          s.term.options.fontFamily = fontStack(termFont());
          s.term.options.fontWeightBold = boldWeight(termFont());
          s.term.options.fontSize = fontPx();
          s.term.options.lineHeight = settings.lineHeight;
          s.refit();
        }
      });
    void deps.checkCli();
  });

  // The font picker: bundled fonts, plus "Custom…" for any font installed on this computer.
  {
    const select = $<HTMLSelectElement>("#s-termfont");
    for (const f of BUNDLED_FONTS) {
      const opt = document.createElement("option");
      opt.value = f.name;
      opt.textContent = f.name === DEFAULT_FONT ? `${f.name} (default)` : f.name;
      opt.style.fontFamily = fontStack(f.name);
      select.appendChild(opt);
    }
    const custom = document.createElement("option");
    custom.value = CUSTOM_FONT;
    custom.textContent = "Custom… (a font installed on this computer)";
    select.appendChild(custom);
    select.addEventListener("change", updateFontFields);
    $("#s-customfont").addEventListener("input", updateFontFields);
  }
}

function updateFontFields() {
  const choice = $<HTMLSelectElement>("#s-termfont").value;
  const isCustom = choice === CUSTOM_FONT;
  const name = $<HTMLInputElement>("#s-customfont").value.trim();
  $("#s-customfont-row").hidden = !isCustom;
  const family = isCustom ? name || DEFAULT_FONT : choice;
  const preview = $("#s-fontpreview");
  preview.style.fontFamily = fontStack(family);
  preview.style.fontSize = `${Math.max(12, fontPx())}px`;
  const hint = $("#s-fonthint");
  if (isCustom && name && !fontAvailable(name)) {
    hint.textContent = `"${name}" doesn't seem to be installed; the preview shows the fallback. Use the font's exact name, e.g. "Berkeley Mono" or "FiraCode Nerd Font Mono".`;
    hint.classList.add("warn");
  } else {
    hint.textContent = isCustom
      ? "Any monospaced font installed on this computer, by its exact name."
      : "Ligatures (e.g. in Fira Code) aren't drawn: the terminal shows each character separately.";
    hint.classList.remove("warn");
  }
}
