# Sifu Trainer

A small, portable trainer for **Sifu** (PC, Steam and Epic). It connects to the running game by itself and
adds auto deflect / auto dodge, attack speed and other combat tweaks, the game's own Modifiers menu, and some extras.

This repository has the full source and a script that builds the ready-to-run trainer, so you can read every
line and build it yourself instead of trusting a download.

## Features

| Tab | What's in it |
| --- | --- |
| **Assist** | Auto deflect (**F7**), auto dodge (**F8**), always dodge grabs, Structure threshold (deflect until your Structure bar is X% full, then dodge), pause while holding guard / dodge (keyboard or gamepad) |
| **Hack** | Attack speed (0.5x to 3x), no slowdown when an enemy dodges your attack, deflect when hit, enemy voice reactions |
| **Modifiers** | Every option from the game's Advanced Settings (Modifiers & Cheats), switchable at any time |
| **Extras** | Domination gauge readout, no replay length limit, block the offline sign-in popup, keep defeated enemies' bodies, push bodies around |

No game files are changed. Closing the trainer restores the game to normal.

## Project layout

```
src/
  Sifu Trainer.vbs     launcher: runs runtime\python.exe sifu_lite.py with no console window
  sifu_lite.py         the trainer window (plain Win32 through ctypes)
  trainer_host.py      background process: finds Sifu, attaches with Frida, relays settings
  defense_agent.js     Frida agent that runs inside the game
  README.txt           end-user readme that ships in the zip
build.ps1              builds the portable trainer + zip
build.cmd              double-click wrapper for build.ps1
```

## Build

Requirements: Windows 10/11 (64-bit) and an internet connection. Nothing else needs to be installed, because
the build downloads its own Python and Frida.

1. Download or clone this repository.
2. Double-click **`build.cmd`**, or from PowerShell in the repository folder run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\build.ps1
   ```

3. When it says **Done**, the trainer is in:
   - `build\Sifu Trainer\`: the portable folder. Run `Sifu Trainer.vbs`.
   - `dist\SifuTrainer.zip`: the same folder zipped.

### What the build does

1. Downloads the official **Python 3.13.14 embeddable package** (64-bit) from python.org and the
   **Frida 17.16.4** wheel (`cp37-abi3-win_amd64`) from PyPI.
2. Checks both downloads against fixed SHA-256 hashes (set at the top of `build.ps1`), and stops if they don't match.
3. Builds the layout below, copies in the trainer source, checks that the bundled Python can import Frida,
   and zips the result.

```
Sifu Trainer/
  Sifu Trainer.vbs
  README.txt
  runtime/
    python.exe, python313.dll, python313.zip, python313._pth, ...
    DLLs/            Python extension modules
    frida/           Frida Python bindings
    licenses/        Frida license metadata
    sifu_lite.py, trainer_host.py, defense_agent.js
```

Settings and logs are written to `Sifu Trainer\data\` the first time the trainer runs.

### Running from source without building

If you already have 64-bit Python 3.13 installed:

```powershell
py -3.13 -m pip install frida==17.16.4
py -3.13 src\sifu_lite.py
```

## Usage

1. Run `Sifu Trainer.vbs`.
2. Start Sifu. The trainer connects automatically. If it can't find the game, press **Pick game exe…** and choose
   `Sifu\Sifu\Binaries\Win64\Sifu-Win64-Shipping.exe`.
3. F7 / F8 toggle auto deflect / auto dodge while the game is focused.

## Antivirus false positives

The trainer uses [Frida](https://frida.re) to hook into the game process, the same way any trainer does. Some
antivirus programs and upload scanners flag tools like this. The source here is the whole program, and the build
only uses official Python and Frida downloads, checked by hash.

## Support

If the trainer made your runs more fun, you can buy me a coffee on Ko-fi:
**https://ko-fi.com/illbeacatwhenidie**

When you quit Sifu, the trainer may ask about this once in a while. Pick **Later** (asked again after 5 game quits)
or **NEVER!!!** (never asked again). The choice is stored in `data\donation.json`.

There is also a small "Support it on Ko-fi" strip at the bottom of the trainer window. It is plain text
drawn by the trainer (no ads, nothing loaded from the web) and only opens the Ko-fi page when you click it.

## Credits

- [Python](https://www.python.org): Python Software Foundation License
- [Frida](https://frida.re): wxWindows Library Licence 3.1
