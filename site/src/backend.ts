// Decides which Undrop backend this page talks to, if any.

declare global {
  interface Window {
    // Set by config.js, which is loaded before this code.
    UNDROP_BACKEND?: string;
  }
}

// The WebSocket address of the signaling server, or null when there is no
// backend and the page can only show its simulation.
export function findBackend(): string | null {
  // 1. "?backend=ws://localhost:8080/ws" in the address bar. For trying the
  //    public page against a system running on your own computer. Only this
  //    computer is accepted here: otherwise a crafted link could make the
  //    real page send someone's microphone to a stranger's server.
  const asked = new URLSearchParams(location.search).get("backend");
  if (asked !== null) {
    const local = parseLocal(asked);
    if (local) return local;
    console.warn("Ignored ?backend=: only ws://localhost or ws://127.0.0.1 is accepted there.");
  }

  // 2. What config.js says.
  const configured = (window.UNDROP_BACKEND ?? "").trim();
  if (configured === "same-origin") {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    return `${scheme}://${location.host}/ws`;
  }
  if (configured.startsWith("wss://") || configured.startsWith("ws://")) return configured;
  return null;
}

// Where the page can reach the coordinator: "state" to ask about the media
// servers, "crash" to make one fail. Both are served next to the WebSocket:
// ".../ws" becomes ".../api/state".
export function apiUrl(backend: string, name: "state" | "crash"): string {
  const url = new URL(backend);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = url.pathname.replace(/\/ws$/, "") + "/api/" + name;
  url.search = "";
  return url.toString();
}

function parseLocal(address: string): string | null {
  try {
    const url = new URL(address);
    const isWebSocket = url.protocol === "ws:" || url.protocol === "wss:";
    const isThisComputer = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return isWebSocket && isThisComputer ? url.toString() : null;
  } catch {
    return null;
  }
}
