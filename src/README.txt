SIFU TRAINER
============

A small trainer window for Sifu (PC). It connects to the running game by itself.

INSTALL
-------
1. Unzip the "Sifu Trainer" folder anywhere (Desktop, Documents, ...).
   Keep "Sifu Trainer.vbs" and the "runtime" folder next to each other.
2. Double-click "Sifu Trainer.vbs".
3. Start Sifu. The trainer connects automatically
   ("Connected to Sifu ... active" at the top of the window).

   If it can't find the game, press "Pick game exe..." and choose
   Sifu\Sifu\Binaries\Win64\Sifu-Win64-Shipping.exe.

No game files are changed. Close the trainer to restore the game to normal.

WHAT IT DOES
------------
Assist     Auto deflect (F7) and auto dodge (F8), always dodge grabs,
           Structure threshold, pause while holding guard / dodge.
Hack       Attack speed, no whiff slowdown, deflect when hit, enemy reactions.
Modifiers  The game's own Advanced Settings (Modifiers & Cheats), switchable
           at any time from the trainer.
Extras     Domination gauge, no replay length limit, block the offline
           sign-in popup, keep defeated enemies' bodies, push bodies around.

Hotkeys work while the game is focused: F7 = auto deflect, F8 = auto dodge.

SETTINGS
--------
Settings and logs are saved in the "data" folder next to "Sifu Trainer.vbs"
(it is created the first time you run the trainer).
Delete the "data" folder to reset everything.

SUPPORT
-------
When you quit Sifu, the trainer may ask if you'd like to support it on Ko-fi:
    https://ko-fi.com/illbeacatwhenidie
  "Later"    - it asks again after 5 more game quits.
  "NEVER!!!" - it never asks again.
The strip at the bottom of the trainer window opens the same page when
clicked. It's plain text: no ads, nothing is loaded from the internet.

ANTIVIRUS NOTE
--------------
The trainer uses Frida (https://frida.re) to hook into the game, the same way
any trainer or mod tool works. Some antivirus programs flag tools that do this.
The full source code and build steps are on the mod's GitHub page, so you can
read it or build it yourself.
