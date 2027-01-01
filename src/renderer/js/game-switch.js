// The League / Valorant switch in the top bar: which game Play starts. The
// app shows League data only. Loaded after app.js and uses its globals.

let currentGameValue = "lol";

function currentGame() {
  return currentGameValue;
}

function applyGame(game) {
  currentGameValue = game === "valorant" ? "valorant" : "lol";
  document.querySelectorAll(".game-switch-btn").forEach((b) => {
    const on = b.dataset.game === currentGameValue;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

async function setGame(game) {
  if (game === currentGameValue) return;
  applyGame(game);
  const acc = selectedAccount();
  if (acc) updateDetailActions(acc);
  const res = await window.electronAPI.setConfig({ game: currentGameValue });
  if (res && res.success === false) showToast(res.message || "Could not switch the game", "error");
}

function initGameSwitch(config) {
  applyGame(config?.game);
  document.querySelectorAll(".game-switch-btn").forEach((b) =>
    b.addEventListener("click", () => setGame(b.dataset.game)),
  );
}
