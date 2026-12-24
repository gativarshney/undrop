// Where this copy of the page finds a running Undrop backend.
//
//   ""               No backend. The page shows a simulation, clearly marked.
//   "same-origin"    The page was served by Undrop's own web server, which
//                    also passes /ws on to the backend (docker compose).
//   "wss://host/ws"  A public backend at that address.
//
// This file is what the public site uses. The Docker image replaces it with
// site/docker/config.js.
window.UNDROP_BACKEND = "";
