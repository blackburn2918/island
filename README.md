# Island

A Dynamic Island / notch for the GNOME Shell top bar. The pill shows what is going on right now; hover over it or press `Super+I` to open the full card.

![Island card](screenshots/home.png) ![Stats tab](screenshots/stats.png)

## Features

- **Media:** cover art, seek bar, player switching and synced lyrics
- **Notifications:** new ones appear briefly in the pill
- **Focus timer:** keeps counting while the screen is locked
- **Quick controls:** volume, brightness, microphone, Do Not Disturb, Night Light and Wi-Fi
- **File shelf and QR share:** send files and text between the PC and a phone on the same Wi-Fi
- **Clipboard history:** last 15 text items, kept in memory only
- **System monitor:** CPU, RAM, network and NVIDIA GPU
- **Tools:** screenshot, screen recording, colour picker, website shortcuts, weather and a quick note
- **Token counter:** reads local [Antigravity](https://antigravity.google) logs, if you use it

## Requirements

- GNOME Shell 49, 50 or 51 (tested on 50.1, Wayland)
- `python3` for QR share
- `glib-compile-schemas` to install (`libglib2.0-bin` on Ubuntu, `glib2-devel` on Fedora)
- Optional: `zenity` to add files to the shelf, `nvidia-smi` for GPU stats

## Install

Download or clone this repository, then run this in its folder:

```bash
./install.sh
```

Log out and log back in to load it.

## Shortcuts

| Action | Shortcut |
|---|---|
| Open or close the card | `Super+I` |
| Mute or unmute the microphone | `Super+Alt+M` |
| Open the GNOME calendar | Right-click the pill |

Other options are in the extension's preferences:

```bash
gnome-extensions prefs island@sam.local
```

## Privacy

Island has no analytics. These features contact other services:

| Feature | Service | What is sent |
|---|---|---|
| Missing cover art | iTunes Search | Artist and title |
| Cover art from the player | The address the player gives | Image request only |
| Lyrics, when opened | lrclib.net | Artist, title, album and length |
| Weather, when the Stats tab is opened | wttr.in | City, or your IP address if no city is set |

- **QR share** runs only while you turn it on. The link holds a random code, but it uses plain HTTP, so avoid sharing private files on public Wi-Fi. Received files go to `~/Downloads/IslandShare`.
- **Clipboard history** skips text that a password manager marks as secret. Many browser extensions do not mark it, so remove such items by hand.

## Uninstall

```bash
gnome-extensions uninstall island@sam.local
```

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
