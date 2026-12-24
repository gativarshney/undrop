# Decisions

Every real choice in this project is written down here: what was chosen, what
was rejected, and why. Newest entries are at the bottom of each section.

## Website

### 2026-12-24: The website is plain HTML, CSS and one small script

- **Chosen:** three static files in `site/` (`index.html`, `styles.css`,
  `failover.js`). No framework and no build step.
- **Rejected:** Next.js, or any other framework with a build.
- **Why:** the site is one page of text and one diagram. It has no data to
  load and no second page to route to, so a framework would add a build, a
  `node_modules` folder and regular dependency updates without giving anything
  back. Static files also keep the Vercel setup as it is: Vercel serves
  `site/` as it stands and every push to `main` is live in a few seconds.
- **Cost:** if the site later needs many pages or live data (for example,
  measured results pulled from a file), this choice should be looked at again.

### 2026-12-24: The diagram on the website is a drawing, not a live demo

- **Chosen:** the "crash the server" button on the site only changes a
  drawing in the browser. The pauses in it are fixed numbers in
  `site/failover.js`.
- **Rejected:** connecting the page to a real running system.
- **Why:** there is no public server to connect to, and the system itself is
  not built yet. The page says clearly that it is a drawing and that the
  pauses are not measurements, so it does not claim a result.

## Repository

### 2026-12-24: Text files use LF line endings on every machine

- **Chosen:** a `.gitattributes` file with `* text=auto eol=lf`.
- **Rejected:** leaving line endings to each machine's git settings.
- **Why:** the files are copied into Linux containers. On Windows, git can
  check files out with CRLF line endings, and a config file or script with
  CRLF can fail inside a container in ways that are hard to spot.
