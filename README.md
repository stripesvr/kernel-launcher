# Kernel Launcher

A mod loader UI for rooted Android, plus the catalog it reads from. This repository is the UI only: nothing here touches a device yet.

## See it

```
python preview.py            # the launcher, in a 1280x720 landscape window
python preview.py --site     # the catalog website
python preview.py --shots    # save a PNG of every screen into screenshots/
```

Only Python 3 and Edge or Chrome are needed.

Flow: **Boot Up** -> superuser request -> boot sequence -> library -> **Start**.
In the preview the superuser prompt is a stand-in for your root manager's own dialog.

## Layout

| Path | What it is |
| --- | --- |
| `app/` | The launcher UI. The APK will show this in a full-screen landscape WebView. |
| `app/config.js` | Name, loader version and the GitHub repository to read the catalog from. |
| `games.json` | The catalog: every game and every mod version. |
| `games/<id>/` | Each game's cover picture and `mods-<version>.zip` files. |
| `index.html` | The website. Works as-is on GitHub Pages. |
| `worker/` | The private upload page. Only your IP address can open it. |
| `tools/add_game.py` | Adds a game or a new mod version from the command line instead. |

The catalog starts empty. Add games through the upload page, or with the tool below.

## What a mod pack is

A pack is a `.zip` that contains a `run.sh` (at the top, or inside one folder). To start a game the launcher downloads the zip, checks its sha256, extracts it and runs `su -c "sh <folder>/run.sh"`. The script does the rest: it stages its own files, starts the game and reports when it is loaded. The catalog records where `run.sh` is as `entry`.

## Add a game or a new version

```
python tools/add_game.py my-game --name "My Game" --version 1.0.0 --zip path/to/mods.zip --cover path/to/picture.png --package com.studio.mygame --desc "One line." --note "First release"
python tools/add_game.py my-game --version 1.1.0 --zip path/to/mods.zip --note "What changed"
```

Then commit and push. Old versions stay listed, so the launcher and the website can roll back to them, and a published version is never overwritten. To remove one, use the upload page's **Delete mods** tab.

## Upload page (only your IP)

GitHub Pages is a plain file host: it cannot check who is visiting, and anything in its pages is readable by everyone. So the upload page is a small Cloudflare Worker in `worker/`. It checks the visitor's address on the server. Everyone else gets a 404, and your address is stored as a Worker secret, never in a page or in this repository.

The page has three tabs:

- **Mod** — the game name, the app package (`com.…`), a description, the icon and the mods `.zip`, plus a version number. The zip becomes a GitHub Release asset and `games.json` is updated for you.
- **App update** — a built `.apk` plus a version number and notes. The APK becomes a Release asset too, and its version is recorded in `games.json` under `app`. The website's "Download the app" button then points at it, with full version history, so you can ship a new launcher build without touching git.

- **Delete mods** — every published mod with its versions. Delete one version, or a whole mod. It comes out of `games.json` first, then its release, zip and icon are deleted from GitHub. This cannot be undone from the page. Copies already installed on a headset are not touched, and app updates are not listed here.

The website shows a change about a minute later, and the launcher within about five. Versions are never overwritten, and a deleted version number cannot be used again (`removed` in `games.json` keeps them): the launcher only compares numbers, so a headset with the old one would never fetch the new one.

One-time setup (free Cloudflare account needed):

1. In `worker/wrangler.toml`, check that `REPO` is your repository.
2. `cd worker` then `npx wrangler deploy`. It prints your upload address.
3. Open that address. It shows the IP you are visiting from.
4. `npx wrangler secret put ALLOWED_IPS` and paste that IP.
5. On GitHub: Settings > Developer settings > Fine-grained tokens. Create one for this repository only with **Contents: Read and write**.
6. `npx wrangler secret put GITHUB_TOKEN` and paste the token.

Limits: uploads up to 100 MB. If your internet provider changes your IP, repeat step 4. Anyone on your own network shares your IP and can open the page too.

After changing the Worker (`worker/worker.js`), run `cd worker` then `npx wrangler deploy` again to publish it. Secrets you already set stay in place.

Note on app updates: for one APK to install over another on the device, both must be signed with the same key. The CI build signs with the debug key, which can differ per runner, so a device may ask you to uninstall first. For seamless updates, build with a fixed signing key.

## Where it lives

- Repository: https://github.com/stripesvr/kernel-launcher
- Website: https://stripesvr.github.io/kernel-launcher/

## The Android app

`android/` is the app: a fullscreen landscape WebView that shows the same UI as the website, plus a backend (`android/app/src/main/java/com/kernel/launcher/Backend.java`) that does the real device steps. Starting a game: download the version's zip, check its sha256, unzip it, and run the pack's `run.sh` through `su`. The pack's own script does the rest and launches the game. Needs a rooted device with a root manager (Magisk / KernelSU).

Build it two ways:

- **On GitHub (no tools needed):** the workflow in `.github/workflows/android.yml` builds `kernel-launcher.apk` on every push (Actions tab > latest run > Artifacts). Push a tag like `v0.1.0` and it also attaches the APK to a Release.
- **Locally:** needs the Android SDK and a Java 17 runtime.
  ```
  cd android
  ./gradlew :app:assembleDebug
  ```
  The APK lands at `android/app/build/outputs/apk/debug/app-debug.apk`. Copy it to the headset and install it (allow installing from unknown sources).

The app reads the catalog from the GitHub repository in `app/config.js`, the same as the website, so a mod pushed through the upload page shows up in the app with no rebuild.

## Changing device behaviour

All device work goes through the `backend` object in `app/index.html` (the simulation used by the website and preview) and `Backend.java` in the app (the real one). They share the same method names: `info`, `requestRoot`, `task`, `stop`.
