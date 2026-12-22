// The Tools page: client fixes, settings backups, connection, performance,
// cleanup and loot. Loaded after app.js and uses its globals (showToast,
// showConfirm, allAccounts, REGIONS). Text from outside goes in through
// textContent only.
(function () {
  "use strict";

  const api = window.electronAPI.tools;
  const $ = (id) => document.getElementById(id);

  function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function formatBytes(n) {
    if (!n) return "0 MB";
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
    return `${(n / 1024 ** 3).toFixed(1)} GB`;
  }

  function formatDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(I18N.locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }

  // A row: main text, optional sub text, optional value, optional buttons.
  function row({ main, sub, value, valueCls, buttons = [], lead }) {
    const r = make("div", "tool-row");
    if (lead) r.appendChild(lead);
    const m = make("div", "tool-row-main");
    m.appendChild(make("span", "", main));
    if (sub) m.appendChild(make("span", "tool-row-sub", sub));
    r.appendChild(m);
    if (value !== undefined) r.appendChild(make("span", `tool-row-value ${valueCls || ""}`, value));
    for (const b of buttons) r.appendChild(b);
    return r;
  }

  function button(label, cls, onClick) {
    const b = make("button", cls || "action-btn", label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  // Disables the button while `work` runs; shows a toast for a failure.
  async function busy(btn, work) {
    if (btn) btn.disabled = true;
    try {
      const res = await work();
      if (res && res.success === false && res.message && !res.canceled) showToast(res.message, "error");
      return res;
    } catch (e) {
      showToast(e.message || "Something went wrong", "error");
      return null;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function setResult(id, text, cls) {
    const box = $(id);
    box.textContent = "";
    if (text) box.appendChild(make("span", cls || "", text));
  }

  // ── Fix the client ────────────────────────────────────────────────────────

  function wireFixes() {
    $("toolRestartUiBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.restartClientUi();
        if (res.success) showToast("The client window is restarting", "success");
        return res;
      }),
    );

    $("toolLoginLoopBtn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const ok = await showConfirm(
        "Fix a sign-in loop",
        "This closes the Riot Client and League, and clears the Riot Client's sign-in data. Play signs you in again afterwards. Continue?",
        "danger",
        "Fix sign-in",
      );
      if (!ok) return;
      busy(btn, async () => {
        const res = await api.fixLoginLoop();
        if (res.success) showToast("Sign-in data cleared. Press Play to sign in again.", "success");
        return res;
      });
    });

    $("toolRepairGameBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.repairGame();
        if (res.success) showToast("The Riot Client repairs League once the game is closed", "success");
        return res;
      }),
    );

    $("toolReconnectBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.reconnect();
        if (res.success) showToast("Reconnecting to your game", "success");
        return res;
      }),
    );

    const showVanguard = (res) => {
      if (!res?.success) return;
      const cls = res.state === "ok" ? "good" : res.state === "missing" ? "bad" : "warn";
      setResult("toolVanguardResult", res.message, cls);
      $("toolVanguardFixBtn").hidden = res.state !== "disabled";
    };
    $("toolVanguardBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.vanguardStatus();
        showVanguard(res);
        return res;
      }),
    );
    $("toolVanguardFixBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.vanguardRepair();
        showVanguard(res);
        return res;
      }),
    );
  }

  // ── Settings and keybinds ─────────────────────────────────────────────────

  async function loadSettings() {
    const res = await api.settingsState();
    if (!res?.success) return;
    $("toolLockToggle").checked = !!res.locked;
    const list = $("toolBackupList");
    list.textContent = "";
    if (!res.found) {
      list.appendChild(row({ main: "Select LeagueClient.exe in Settings first." }));
      return;
    }
    for (const b of res.backups.slice(0, 12)) {
      const name = b.label || (b.account ? `Settings of ${b.account}` : "Backup");
      const sub = [b.account && b.label ? b.account : "", formatDate(b.created)].filter(Boolean).join(" · ");
      list.appendChild(
        row({
          main: name,
          sub,
          buttons: [
            button("Restore", "action-btn", (e) => restoreBackup(e.currentTarget, b, name)),
            button("Delete", "action-btn", (e) => deleteBackup(e.currentTarget, b, name)),
          ],
        }),
      );
    }
  }

  async function restoreBackup(btn, b, name) {
    const ok = await showConfirm(
      "Restore settings",
      `Replace the current game settings with "${name}"? Back up first if you want to keep the current ones.`,
      "info",
      "Restore",
    );
    if (!ok) return;
    busy(btn, async () => {
      const res = await api.settingsRestore(b.id);
      if (res.success) showToast("Settings restored", "success");
      loadSettings();
      return res;
    });
  }

  async function deleteBackup(btn, b, name) {
    const ok = await showConfirm("Delete backup", `Delete "${name}"? This cannot be undone.`, "danger", "Delete");
    if (!ok) return;
    await busy(btn, () => api.settingsDelete(b.id));
    loadSettings();
  }

  function wireSettings() {
    $("toolBackupBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.settingsBackup("");
        if (res.success) {
          showToast("Settings backed up", "success");
          loadSettings();
        }
        return res;
      }),
    );
    $("toolLockToggle").addEventListener("change", async (e) => {
      const box = e.currentTarget; // gone from the event after the await
      const want = box.checked;
      const res = await busy(null, () => api.settingsLock(want));
      if (!res?.success) box.checked = !want;
      else showToast(want ? "Settings locked" : "Settings unlocked", "success");
    });
    $("toolResetSettingsBtn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const ok = await showConfirm(
        "Reset settings",
        "Your current settings are backed up first, then removed. The game starts with its default settings. Continue?",
        "danger",
        "Reset",
      );
      if (!ok) return;
      busy(btn, async () => {
        const res = await api.settingsReset();
        if (res.success) {
          showToast(res.removed ? "Settings reset. A backup was saved." : "There were no settings to reset", "success");
          loadSettings();
        }
        return res;
      });
    });
  }

  // ── Player lookup ─────────────────────────────────────────────────────────

  let lookupGen = 0;

  function showPlayer(res) {
    const list = $("toolPlayerList");
    list.textContent = "";
    const p = res.profile;
    list.appendChild(
      lobbyPlayerRow({
        gameName: p.gameName, tagLine: p.tagLine, note: res.note, met: res.met, tier: p.tier, lp: p.lp, ratio: p.ratio, scout: res.scouting,
        champion: (p.topChampions || []).map((c) => c.name).join(", "),
      }),
    );
    if (p.peak) list.appendChild(row({ main: "Best rank this season", value: p.peak }));
    for (const c of p.topChampions || []) {
      const wr = c.games ? `${Math.round((c.wins / c.games) * 100)}%` : "";
      list.appendChild(row({ main: c.name, value: [plural(c.games, "game"), wr].filter(Boolean).join(", ") }));
    }
    const live = res.live || {};
    if (live.needsKey) list.appendChild(row({ main: "To see the game a player is in, add a Riot API key in Settings." }));
    else if (live.error) list.appendChild(row({ main: "Could not look up the current game", sub: live.error }));
    else if (!live.players) list.appendChild(row({ main: "Not in a game now" }));
    else {
      list.appendChild(row({ main: "In a game now", value: live.queue || "" }));
      for (const team of ["mine", "enemy"]) {
        list.appendChild(make("div", "tool-row-sub", team === "mine" ? "Their team" : "Enemy team"));
        for (const x of live.players.filter((y) => y.team === team)) list.appendChild(lobbyPlayerRow(x));
      }
    }
  }

  function wirePlayer() {
    $("toolPlayerRegion").innerHTML = REGIONS.filter(([v]) => v !== "cn").map(([v, label]) => `<option value="${escapeHtml(v)}">${escapeHtml(label)}</option>`).join("");
    $("toolPlayerRegion").addEventListener("change", () => regionPicked.add("toolPlayerRegion"));
    $("toolPlayerForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const gen = ++lookupGen;
      $("toolPlayerList").textContent = ""; // the last player is not the answer
      busy($("toolPlayerBtn"), async () => {
        const res = await window.electronAPI.lookupPlayer($("toolPlayerInput").value, $("toolPlayerRegion").value);
        if (gen === lookupGen && res.success) showPlayer(res);
        return res;
      });
    });
  }

  // ── Connection ────────────────────────────────────────────────────────────

  function pingClass(s) {
    if (s.ms === null) return "bad";
    if (s.loss > 0 || s.ms > 120) return "warn";
    return s.ms <= 60 ? "good" : "";
  }

  function wireConnection() {
    $("toolPingBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const list = $("toolPingList");
        list.textContent = "";
        list.appendChild(row({ main: "Testing..." }));
        const res = await api.ping();
        list.textContent = "";
        if (!res.success) return res;
        for (const s of res.servers) {
          const value = s.ms === null ? "No answer" : `${s.ms} ms${s.loss ? ` · ${s.loss}% lost` : ""}`;
          list.appendChild(row({ main: s.name, value, valueCls: pingClass(s) }));
        }
        if (res.servers.filter((s) => s.ms === null).length > res.servers.length / 2) {
          list.appendChild(make("p", "desc", "Most of Riot's servers do not answer a test right now. You may still be able to play; the server status shows known problems."));
        }
        return res;
      }),
    );

    const select = $("toolStatusRegion");
    for (const [v, label] of REGIONS) {
      if (v === "cn") continue;
      const o = make("option", "", label);
      o.value = v;
      select.appendChild(o);
    }
    select.value = "euw";
    select.addEventListener("change", () => regionPicked.add("toolStatusRegion"));

    $("toolStatusBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const list = $("toolStatusList");
        list.textContent = "";
        const res = await api.serverStatus(select.value);
        if (!res.success) return res;
        if (!res.items.length) {
          list.appendChild(row({ main: `${res.name}: no problems reported`, value: "OK", valueCls: "good" }));
          return res;
        }
        for (const it of res.items) {
          list.appendChild(
            row({
              main: it.title || (it.kind === "maintenance" ? "Maintenance" : "Problem"),
              sub: it.detail,
              value: it.kind === "maintenance" ? "Maintenance" : "Problem",
              valueCls: it.severity === "critical" || it.kind === "maintenance" ? "bad" : "warn",
            }),
          );
        }
        return res;
      }),
    );

    $("toolFlushDnsBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.flushDns();
        if (res.success) showToast("DNS cache flushed", "success");
        return res;
      }),
    );
  }

  const regionPicked = new Set(); // selects the user changed
  // The server most of the saved accounts play on.
  function defaultRegion() {
    const counts = {};
    for (const a of (typeof allAccounts !== "undefined" && allAccounts) || []) {
      const r = String(a.region || "").toLowerCase();
      if (r) counts[r] = (counts[r] || 0) + 1;
    }
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
    const select = $("toolStatusRegion");
    for (const s of [select, $("toolPlayerRegion")]) {
      if (best && !regionPicked.has(s.id) && [...s.options].some((o) => o.value === best)) s.value = best;
    }
  }

  // ── Performance ───────────────────────────────────────────────────────────

  async function loadPerformance() {
    const res = await api.performanceState();
    if (!res?.success) return;
    $("toolBoostToggle").checked = !!res.gameBoost;
    const low = $("toolLowSpecToggle");
    low.checked = !!res.lowSpec;
    low.disabled = res.lowSpec === null;
  }

  function wirePerformance() {
    $("toolBoostToggle").addEventListener("change", async (e) => {
      const box = e.currentTarget; // gone from the event after the await
      const want = box.checked;
      const res = await busy(null, () => api.setGameBoost(want));
      if (!res?.success) box.checked = !want;
      else if (want && !res.gpu) showToast("Game boost on, but Windows did not take the graphics setting. Is the League path set in Settings?", "info");
      else showToast(want ? "Game boost on: it starts with your next game" : "Game boost off", "success");
    });
    $("toolLowSpecToggle").addEventListener("change", async (e) => {
      const box = e.currentTarget; // gone from the event after the await
      const want = box.checked;
      const res = await busy(null, () => api.setLowSpec(want));
      if (!res?.success) box.checked = !want;
      else box.checked = !!res.enabled;
    });
  }

  // ── Clean up ──────────────────────────────────────────────────────────────

  function wireCleanup() {
    const list = $("toolCleanupList");
    const cleanBtn = $("toolCleanBtn");

    const scan = async () => {
      const res = await api.cleanupScan();
      list.textContent = "";
      if (!res.success) return res;
      let total = 0;
      for (const c of res.categories) {
        const check = make("input", "tool-row-check");
        check.type = "checkbox";
        check.value = c.key;
        check.checked = c.bytes > 0 && c.key !== "screenshots";
        check.disabled = c.bytes === 0;
        check.setAttribute("aria-label", c.label);
        total += c.bytes;
        list.appendChild(row({ lead: check, main: c.label, sub: plural(c.files, "file"), value: formatBytes(c.bytes) }));
      }
      cleanBtn.hidden = total === 0;
      return res;
    };

    $("toolScanBtn").addEventListener("click", (e) => busy(e.currentTarget, scan));

    cleanBtn.addEventListener("click", async () => {
      const keys = [...list.querySelectorAll("input[type=checkbox]:checked")].map((c) => c.value);
      if (!keys.length) return showToast("Select what to delete", "info");
      const ok = await showConfirm("Delete files", "Delete the selected files? This cannot be undone.", "danger", "Delete");
      if (!ok) return;
      busy(cleanBtn, async () => {
        const res = await api.cleanupRun(keys);
        if (res.success) {
          showToast(`Freed ${formatBytes(res.freed)}${res.skipped ? ` (${plural(res.skipped, "file")} in use kept)` : ""}`, "success");
          await scan();
        }
        return res;
      });
    });

    $("toolLogsBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        const res = await api.logPackage();
        if (res.success) showToast(`Saved ${plural(res.files, "log file")}`, "success");
        return res;
      }),
    );

    document.querySelectorAll("[data-tool-folder]").forEach((b) =>
      b.addEventListener("click", (e) => busy(e.currentTarget, () => api.openFolder(b.dataset.toolFolder))),
    );
  }

  // ── Loot ──────────────────────────────────────────────────────────────────

  function wireLoot() {
    const runBtn = $("toolLootRunBtn");
    let planFor = null; // the account the numbers on screen are for
    $("toolLootBtn").addEventListener("click", (e) =>
      busy(e.currentTarget, async () => {
        runBtn.hidden = true;
        const res = await api.lootPlan();
        if (!res.success) {
          setResult("toolLootResult", "");
          return res;
        }
        if (!res.shardCount && !res.capsuleCount) {
          setResult("toolLootResult", "Nothing to do: no spare champion shards and no capsules without a key.", "good");
          return res;
        }
        const parts = [];
        if (res.shardCount) parts.push(`${plural(res.shardCount, "champion shard")} → ${res.totalBe.toLocaleString(I18N.locale)} Blue Essence`);
        if (res.capsuleCount) parts.push(`${plural(res.capsuleCount, "capsule")} to open`);
        setResult("toolLootResult", parts.join(" · "));
        planFor = res.puuid;
        runBtn.hidden = false;
        return res;
      }),
    );
    runBtn.addEventListener("click", async () => {
      const ok = await showConfirm(
        "Loot cleanup",
        "Disenchant the spare champion shards and open the capsules? This cannot be undone. One shard of each champion you do not own is kept.",
        "danger",
        "Disenchant and open",
      );
      if (!ok) return;
      busy(runBtn, async () => {
        const res = await api.lootRun(planFor);
        if (res.success) {
          runBtn.hidden = true;
          const msg = `${plural(res.shards, "shard")} → ${res.be.toLocaleString(I18N.locale)} BE, ${plural(res.capsules, "capsule")} opened`;
          setResult("toolLootResult", res.failed ? `${msg}. ${plural(res.failed, "step")} failed.` : msg, res.failed ? "warn" : "good");
        }
        return res;
      });
    });
  }

  function init() {
    if (!api || !$("toolsView")) return;
    wireFixes();
    wireSettings();
    wirePlayer();
    wireConnection();
    wirePerformance();
    wireCleanup();
    wireLoot();
    document.querySelector('.nav-btn[data-view="toolsView"]')?.addEventListener("click", () => {
      loadSettings();
      loadPerformance();
      defaultRegion();
    });
    // Low spec mode is a setting of the running client.
    window.electronAPI.onLcuConnected(() => loadPerformance());
    window.electronAPI.onLcuDisconnected(() => loadPerformance());
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
