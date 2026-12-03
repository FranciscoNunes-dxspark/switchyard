// Updates: looks for a newer release, offers it in a toast, installs it and restarts.
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

import type { Session } from "./main";
import { settings } from "./settings";
import { $, askToConfirm } from "./ui";

// ---------- updates ----------
//
// Like Fleet: every push to main publishes a signed release, and the latest
// release carries latest.json (see .github/workflows/release.yml). The app
// reads it shortly after starting; if it names a newer version a toast offers
// to install it. The download is checked against the public key in
// tauri.conf.json before it is installed, then the app restarts on it.

let pendingUpdate: Update | null = null;
let updateDismissed = "";
let sessions: Session[] = [];

export async function lookForUpdate(manual = false): Promise<void> {
  const status = $("#s-version");
  if (manual) status.textContent = "Checking…";
  let update: Update | null = null;
  try {
    update = await check();
  } catch (err) {
    // Offline, or no release yet: the next check tries again.
    if (manual) status.textContent = `Couldn't check for updates: ${err}`;
    return;
  }
  if (!update) {
    if (manual) status.textContent = `Switchyard ${await getVersion()} is up to date.`;
    return;
  }
  pendingUpdate = update;
  if (manual) status.textContent = `Switchyard ${update.version} is available.`;
  if (manual || updateDismissed !== update.version) showUpdateToast(update);
}

function showUpdateToast(update: Update) {
  const toastEl = $("#update-toast");
  toastEl.querySelector(".ut-text")!.textContent =
    `Switchyard ${update.version} is out (you have ${update.currentVersion})`;
  const go = toastEl.querySelector<HTMLButtonElement>(".ut-go")!;
  go.disabled = false;
  go.textContent = "Install and restart";
  toastEl.hidden = false;
}

async function installUpdate() {
  const update = pendingUpdate;
  if (!update) return;
  const running = sessions.filter((s) => s.running).length;
  if (
    running &&
    !(await askToConfirm(
      settings.restore
        ? `Install the update now? Your ${running} session${running === 1 ? "" : "s"} will reopen after the restart and continue where they left off.`
        : `Restarting ends ${running} running Claude session${running === 1 ? "" : "s"}. Install the update now?`,
      "Install and restart",
    ))
  ) {
    return;
  }
  const go = $("#update-toast").querySelector<HTMLButtonElement>(".ut-go")!;
  go.disabled = true;
  let total = 0;
  let done = 0;
  try {
    await update.downloadAndInstall((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength ?? 0;
      else if (ev.event === "Progress") {
        done += ev.data.chunkLength;
        go.textContent = total ? `Downloading… ${Math.round((done / total) * 100)}%` : "Downloading…";
      } else if (ev.event === "Finished") go.textContent = "Installing…";
    });
    go.textContent = "Restarting…";
    // Sessions end with the old window; the new one starts fresh.
    for (const s of sessions) s.dispose();
    await relaunch();
  } catch (err) {
    go.disabled = false;
    go.textContent = "Try again";
    $("#update-toast").querySelector(".ut-text")!.textContent = `Update failed: ${err}`;
  }
}

/** `all` is the app's sessions: an update asks before ending them. */
export function initUpdater(all: Session[]) {
  sessions = all;
  $("#update-toast").querySelector(".ut-go")!.addEventListener("click", () => void installUpdate());
  $("#update-toast").querySelector(".ut-later")!.addEventListener("click", () => {
    updateDismissed = pendingUpdate?.version ?? "";
    $("#update-toast").hidden = true;
  });
  $("#s-check").addEventListener("click", () => void lookForUpdate(true));
  void getVersion().then((v) => ($("#s-version").textContent = `Switchyard ${v}`)).catch(() => {});

  // Check 10 s after opening (as Fleet does), then every 6 hours for windows left open.
  setTimeout(() => void lookForUpdate(), 10_000);
  setInterval(() => void lookForUpdate(), 6 * 60 * 60 * 1000);
}
