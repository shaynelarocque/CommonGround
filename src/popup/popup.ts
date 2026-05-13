const gStatus = document.getElementById("g-status")!;
const oStatus = document.getElementById("o-status")!;
gStatus.textContent = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ? "set" : "missing";
gStatus.className = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ? "ok" : "miss";
oStatus.textContent = import.meta.env.VITE_OPENAI_API_KEY ? "set" : "missing";
oStatus.className = import.meta.env.VITE_OPENAI_API_KEY ? "ok" : "miss";

const link = document.getElementById("history-link") as HTMLAnchorElement;
link.href = chrome.runtime.getURL("src/history/history.html");
link.target = "_blank";
