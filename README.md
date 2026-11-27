# Radio

A mobile-first internet radio web app. Bulgaria is the home country; browse every country and music style, search by name, keep favorites.

- Station data: [Radio Browser](https://www.radio-browser.info) (free, no key).
- Plain static files, no build step. Host anywhere with HTTPS, e.g. GitHub Pages (Settings › Pages › Deploy from branch › `main` / root).
- On iPhone: open the link in Safari › Share › **Add to Home Screen** to get a full-screen app with lock-screen controls.

## Notes
- By default only HTTPS streams are listed, because iPhone blocks plain-http audio on an https page. Settings can show all stations.
- iOS doesn't let web pages change volume, so the slider is replaced by a hint there; it works on desktop and Android.
- Favorites, recent stations and settings are stored on each device.

Run locally: `python3 -m http.server` and open http://localhost:8000.

## Releasing
Bump `?v=` on app.js/styles.css in index.html and sw.js, and `VERSION` in sw.js, so phones pick up the change right away.
