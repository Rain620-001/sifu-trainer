"""Sifu Trainer - a featherweight native front-end for trainer_host.py.

No WPF, no animations, no updater. Plain Win32 controls that only repaint when a
value actually changes. Runs on the trainer's own bundled Python + Frida.

Hotkeys (work while the game is focused):
    F7  toggle auto-deflect
    F8  toggle auto-dodge

When Sifu closes after the trainer was connected to it, a small window asks for a
Ko-fi donation ("Later" = ask again on the 5th game quit, "NEVER!!!" = never again).
The choice is kept in data\\donation.json. A clickable Ko-fi strip along the bottom of
the window opens the same page (plain text; nothing is downloaded or shown from the web).
"""
import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path, PureWindowsPath

HERE = Path(__file__).resolve().parent
# Portable layout:  <folder with Sifu Trainer.vbs>\runtime\  (this script, python.exe, frida, agent)
#                   <folder with Sifu Trainer.vbs>\data\     (settings + logs)
APP_DIR = HERE.parent / 'data'
DATA_DIR = APP_DIR / 'logs-release'

HOTKEY_DEFLECT = 0x76  # F7
HOTKEY_AVOID = 0x77    # F8


# ---------------------------------------------------------------- pure logic

VK_NAMES = {0x02: 'Right mouse', 0x04: 'Middle mouse', 0x05: 'Mouse 4', 0x06: 'Mouse 5', 0x08: 'Backspace',
            0x09: 'Tab', 0x0D: 'Enter', 0x10: 'Shift', 0x11: 'Ctrl', 0x12: 'Alt', 0x14: 'Caps Lock', 0x20: 'Space', 0x21: 'Page Up', 0x22: 'Page Down',
            0x23: 'End', 0x24: 'Home', 0x25: 'Left', 0x26: 'Up', 0x27: 'Right', 0x28: 'Down', 0x2D: 'Insert',
            0x2E: 'Delete', 0xA0: 'Left Shift', 0xA1: 'Right Shift', 0xA2: 'Left Ctrl', 0xA3: 'Right Ctrl',
            0xA4: 'Left Alt', 0xA5: 'Right Alt', 0xC0: '`', 0xBA: ';', 0xBB: '=', 0xBC: ',', 0xBD: '-', 0xBE: '.',
            0xBF: '/', 0xDB: '[', 0xDC: '\\', 0xDD: ']', 0xDE: "'"}
PAD_NAMES = [(0x0100, 'LB'), (0x0200, 'RB'), (0x10000, 'LT'), (0x20000, 'RT'), (0x1000, 'A'), (0x2000, 'B'),
             (0x4000, 'X'), (0x8000, 'Y'), (0x0040, 'L3'), (0x0080, 'R3'), (0x0001, 'D-pad Up'),
             (0x0002, 'D-pad Down'), (0x0004, 'D-pad Left'), (0x0008, 'D-pad Right'), (0x0010, 'Start'),
             (0x0020, 'Back')]


def key_name(vk):
    if not vk:
        return 'none'
    if vk in VK_NAMES:
        return VK_NAMES[vk]
    if 0x30 <= vk <= 0x39 or 0x41 <= vk <= 0x5A:
        return chr(vk)
    if 0x70 <= vk <= 0x87:
        return 'F%d' % (vk - 0x6F)
    if 0x60 <= vk <= 0x69:
        return 'Num %d' % (vk - 0x60)
    return 'key 0x%02X' % vk


def pad_name(mask):
    if not mask:
        return 'none'
    names = [n for bit, n in PAD_NAMES if mask & bit]
    return ' + '.join(names) if names else 'mask 0x%X' % mask


BIND_DEFAULT_KEY = {'guard': 0x20, 'dodge': 0x10}  # Space, Shift (either)


def bind_label(which, settings):
    return '%s: %s   \u00b7   Pad: %s' % (which.capitalize(),
                                         key_name(settings.get(which + '_key', BIND_DEFAULT_KEY[which])),
                                         pad_name(settings.get(which + '_pad', 0)))


def guard_label(settings):
    return bind_label('guard', settings)


def dodge_label(settings):
    return bind_label('dodge', settings)


def first_pad_bit(buttons, lt, rt):
    if lt > 40:
        return 0x10000
    if rt > 40:
        return 0x20000
    for bit, _ in PAD_NAMES:
        if bit <= 0xFFFF and buttons & bit:
            return bit
    return 0

def short_error(text, limit=150):
    """First meaningful line of a host/agent error, without the JS stack trace."""
    if not text:
        return ''
    line = str(text).strip().splitlines()[0].strip()
    if line.startswith('Error: '):
        line = line[7:]
    return line if len(line) <= limit else line[:limit - 1] + '…'


def describe(status):
    """Turn a host status record into (headline, detail) strings for the window."""
    if not status:
        return 'Starting trainer host…', ''
    err = short_error(status.get('error'))
    attached = bool(status.get('attached'))
    ready = bool(status.get('ready'))
    pid = status.get('pid')
    if attached and ready:
        head = 'Connected to Sifu (PID %s) — active' % pid
    elif attached:
        head = 'Attached (PID %s) — waiting for gameplay' % pid
    elif err:
        head = 'Not connected'
    elif status.get('auto_connect', True):
        head = 'Waiting for Sifu to start…'
    else:
        head = 'Paused — press Reconnect'
    if err:
        return head, err
    detail = []
    image = status.get('image') or {}
    if attached and image.get('store'):
        detail.append('Build: ' + ('Epic' if image['store'] == 'epic' else 'Steam'))
    raw = status.get('raw') or {}
    want = status.get('desired') or {}
    if ready and (want.get('deflect') or want.get('avoid')) and (raw.get('avoid') or raw.get('deflect')):
        detail.append('Auto deflect/dodge paused: the game\'s own Guard: Auto Avoid/Deflect modifier is on')
    rem, mx = raw.get('structure_remaining'), raw.get('structure_max')
    if ready and isinstance(rem, (int, float)) and isinstance(mx, (int, float)) and mx > 0:
        detail.append('Structure: %d%% full' % round(max(0.0, min(100.0, (1 - rem / mx) * 100))))
    target = status.get('target_executable') or ''
    if target:
        parents = PureWindowsPath(target).parents
        target = str(parents[3]) if len(parents) > 4 else target  # ...\Sifu (game root)
    detail.append('Game: ' + (target or 'auto-detect'))
    return head, '   ·   '.join(detail)


def threshold_help(value, enabled=True):
    v = int(value) if isinstance(value, (int, float)) else 70
    state = ('ON at %d%%' % v) if enabled else 'OFF'
    return (
        'Only matters when Auto deflect AND Auto dodge are both on.\n\n'
        'Your Structure bar (Sifu\'s posture meter) fills up as you block and take hits. '
        'If it fills completely you get guard-broken.\n\n'
        'With the threshold on, the trainer deflects attacks until your Structure bar is %d%% full, '
        'then switches to dodging instead. Once the bar drains back below %d%%, it goes back to deflecting.\n\n'
        '\u2022  Lower %% = starts dodging sooner (safer, fewer deflects)\n'
        '\u2022  Higher %% = keeps deflecting longer (more deflects, riskier)\n'
        '\u2022  Unchecked = always deflects; it only dodges when the game won\'t allow a deflect.\n\n'
        'The status line at the top shows how full your Structure bar is right now.\n\n'
        'Current setting: %s' % (v, v, state))


HACK_KEYS = ('atk_lbl', 'atk_val', 'atk_slider', 'atk_reset', 'whiff', 'hit_deflect', 'hit_deflect_all', 'praise', 'hack_note')
EXTRAS_KEYS = ('dom_lbl', 'dom_val', 'dom_bar', 'dom_step', 'extras_note', 'replay', 'login', 'bodies', 'push', 'opt_note')
MOD_KEYS = ('mod_cat', 'mod_reset', 'mod_list', 'mod_force', 'mod_opt_lbl', 'mod_opt', 'mod_desc')
ASSIST_KEYS = ('deflect', 'avoid', 'grab', 'thresh_on', 'thresh_help', 'thresh_val', 'slider',
               'guard_on', 'guard_lbl', 'guard_set', 'guard_clr', 'dodge_on', 'dodge_lbl', 'dodge_set', 'dodge_clr')


def hack_note(status):
    """Status text for the Hack tab."""
    status = status or {}
    if not status.get('attached'):
        return 'Connect to Sifu to use these.'
    h = status.get('hack')
    if not isinstance(h, dict):
        return 'This trainer runtime has no Hack support. Update the runtime files.'
    settings = status.get('settings') or {}
    lines = []
    speed = settings.get('attack_speed', h.get('attack_speed', 1))
    if not h.get('speed_available'):
        lines.append('Attack speed: not available in this game build.')
    elif speed != 1 and h.get('speed_orders'):
        lines.append('Attack speed: %.2fx on your current attack.' % speed)
    else:
        lines.append('Attack speed: %.2fx%s' % (speed, ' (normal)' if speed == 1 else ''))
    if not h.get('whiff_available'):
        lines.append('Whiff slowdown: not available in this game build.')
    elif settings.get('no_whiff_slowdown', h.get('no_whiff_slowdown')):
        lines.append('Whiff slowdowns cancelled this session: %d' % int(h.get('whiff_cancelled') or 0))
    if 'deflect_available' in h and not h.get('deflect_available'):
        lines.append('Deflect when hit: not available in this game build.')
    elif settings.get('deflect_when_hit', h.get('deflect_when_hit')):
        lines.append("Hits deflected for you this session: %d (with the game's full deflect: %d)"
                     % (int(h.get('deflected_hits') or 0), int(h.get('full_deflects') or 0)))
    if 'praise_available' in h and not h.get('praise_available'):
        lines.append('Enemy praise: not available in this game build.')
    elif settings.get('enemy_praise', h.get('enemy_praise')):
        lines.append('Enemy praise lines played: %d' % int(h.get('praise_played') or 0))
    if h.get('error'):
        lines.append('Note: ' + short_error(h['error'], 90))
    return '\r\n'.join(lines)


def extras_view(status):
    """(value text, bar position 0-1000 or None, step text, note text) for the Extras tab."""
    status = status or {}
    if not status.get('attached'):
        return '', None, '', 'Connect to Sifu to see these.'
    x = status.get('extras')
    if not isinstance(x, dict):
        return '', None, '', 'This trainer runtime has no Extras support. Update the runtime files.'
    if not x.get('available'):
        return '', None, '', 'Domination gauge: not available in this game build.' + (
            '\r\nNote: ' + short_error(x['error'], 90) if x.get('error') else '')
    gauge, top = x.get('gauge'), x.get('max')
    if not isinstance(gauge, (int, float)):
        return '-', None, '', 'The game has no AI manager right now (menu or loading).'
    value = '%.1f / %.0f' % (gauge, top) if isinstance(top, (int, float)) and top > 0 else '%.1f' % gauge
    pos = int(round(max(0.0, min(1.0, gauge / top)) * 1000)) if isinstance(top, (int, float)) and top > 0 else None
    step = 'Step: %s' % (x.get('step_name') or x.get('step'))
    lines = []
    th, names = x.get('thresholds'), x.get('step_names')
    if isinstance(th, list) and isinstance(names, list) and len(th) == len(names):
        lines.append('Steps (this difficulty): ' + ', '.join('%s %.0f+' % (n, t) for n, t in zip(names, th)))
    lines.append('Rises with your clean hits, deflects, dodges, takedowns and taunts; '
                 'falls when enemies land clean hits on you.')
    return value, pos, step, '\r\n'.join(lines)


def _replay_length(ms):
    if ms >= 3600000:
        return '%g hours' % round(ms / 3600000.0, 1)
    if ms >= 60000:
        return '%g minutes' % round(ms / 60000.0, 1)
    return '%g seconds' % round(ms / 1000.0, 1)


def login_note(status):
    """One status line for the sign-in popup checkbox (Extras tab)."""
    p = status.get('login_popup')
    if not isinstance(p, dict):
        return 'Sign-in popup: update the runtime files.'
    if not p.get('available'):
        return 'Sign-in popup: not available in this game build.'
    on = (status.get('settings') or {}).get('block_login_popup', p.get('block'))
    blocked, shown = int(p.get('blocked') or 0), int(p.get('shown') or 0)
    if on:
        return 'Sign-in popup: %s, blocked %d.' % (
            'blocking now' if p.get('active') else 'blocks in levels (menu still shows it)', blocked)
    return 'Sign-in popup: off, %d failed sign-ins seen.' % (blocked + shown)


def replay_note(status):
    """One status line for the replay limit checkbox (Extras tab)."""
    r = status.get('replay')
    if not isinstance(r, dict):
        return 'Replay: update the runtime files.'
    if not r.get('available'):
        return 'Replay: not available in this game build.'
    on = (status.get('settings') or {}).get('no_replay_limit', r.get('no_limit'))
    limit, default = r.get('limit_ms'), r.get('default_ms')
    if not isinstance(limit, (int, float)):
        return 'Replay: waiting for the game to load its replay settings.'
    if on:
        return 'Replay: records up to %s, no size cap%s.' % (
            _replay_length(limit),
            ' (game: %s)' % _replay_length(default) if isinstance(default, (int, float)) else '')
    return 'Replay: the game stops recording after %s.' % _replay_length(limit)


def bodies_note(status):
    """One status line for the two dead body checkboxes (Extras tab)."""
    b = status.get('bodies')
    if not isinstance(b, dict) or 'push_available' not in b:
        return 'Bodies: update the runtime files.'
    settings = status.get('settings') or {}
    keep = settings.get('keep_dead_bodies', b.get('keep'))
    push = settings.get('push_dead_bodies', b.get('push'))
    parts = []
    if keep:
        if not b.get('available'):
            parts.append('keeping not available in this build')
        else:
            parts.append('kept (no display cap)' if b.get('keep_active') else 'keep starting')
    if push:
        if not b.get('push_available'):
            parts.append('push not available in this build')
        elif b.get('tuned'):
            parts.append('stronger push on (%d settings asset%s)' % (b['tuned'], '' if b['tuned'] == 1 else 's'))
        else:
            parts.append('push on, waiting for a body to appear')
    if not parts:
        return 'Bodies: game default (extra bodies vanish, light push).'
    return 'Bodies: ' + ', '.join(parts) + '.'


def options_note(status):
    """Status box under the Extras checkboxes: one line per option, then any errors."""
    status = status or {}
    if not status.get('attached'):
        return ''
    lines = [replay_note(status), login_note(status), bodies_note(status)]
    for key, field, label in (('replay', 'error', 'Replay'), ('login_popup', 'error', 'Sign-in popup'),
                              ('bodies', 'error', 'Bodies'), ('bodies', 'push_error', 'Push')):
        part = status.get(key)
        if isinstance(part, dict) and part.get(field):
            lines.append('%s note: %s' % (label, short_error(part[field], 80)))
    return '\r\n'.join(lines)


# ---------------------------------------------------------------- Modifiers tab
# The game's own Advanced Settings (Modifiers & Cheats), row for row as the in-game menu shows them.
# Each option: (label, game cheat tag or None for the default, argument the menu passes, description,
# True if the game counts it as a Cheat - progress/high scores are not saved while one is on).
# Taken from the game's BP_CheatSettings, BP_Menu_Options_Cheat and UI_Cheats_List string table.
MODIFIER_ROWS = [
    ('Character', 'Health', [
        ('Default', None, '', '', False),
        ('One Health Point', 'Cheat.MCOneHP', '', 'Any damage to your health kills you.', False),
        ('Invincible', 'Cheat.MCinvicible', '', 'Your health cannot decrease.', True),
        ('Double Health', 'Cheat.MCDoubleHealth', '', 'Doubles your base health.', True),
        ('Year by Year', 'Cheat.DamageChangeAge', '', 'Your health bar is disabled. Each hit received ages you of one year. Game Over when you go above 70 years old.', False),
    ]),
    ('Character', 'Health Recovery', [
        ('Default', None, '', '', False),
        ('Permanent Damage', 'Cheat.MCNoHealthRegen', '', 'You do not recover your health, even with shrines.', False),
        ('Legacy', 'Cheat.HealthRecoveryLegacy', '', 'Your health goes back to full at the end of fights, but it is not restored by beating enemies.', True),
    ]),
    ('Character', 'Structure', [
        ('Default', None, '', '', False),
        ('Infinite Structure', 'Cheat.InfiniteStructure', '', 'Your structure cannot be damaged.', True),
        ('Lifeline', 'Cheat.Lifeline', '', 'Any hit breaking your structure instantly kills you.', False),
    ]),
    ('Character', 'Structure-Cracking Deflect', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.StructureBreakingDeflect', '', 'Deflects deal tremendous damage to enemy structure.', True),
    ]),
    ('Character', 'Guard', [
        ('Default', None, '', '', False),
        ('Ignored', 'Cheat.MCignoreGuard', '', 'Enemy attacks go past your guard, you can only deflect or avoid them.', False),
        ('Auto Avoid', 'Cheat.AutoAvoid', '', 'When guarding, you automatically avoid enemy attacks.', True),
        ('Auto Deflect', 'Cheat.AutoDeflect', '', 'When guarding, you automatically deflect enemy attacks.', True),
    ]),
    ('Character', 'Offensive Avoid', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.OffensiveAvoid', '', 'Avoiding attacks deals damage to the avoided enemy.', True),
    ]),
    ('Character', 'Skills', [
        ('Default', None, '', '', False),
        ('Disabled', 'Cheat.LockAllSkills', '', 'All skills are disabled.', False),
        ('All unlocked', 'Cheat.UnlockAllSkills', '', 'You can use all skills.', True),
    ]),
    ('Character', 'Shrine Rewards', [
        ('Default', None, '', '', False),
        ('Disabled', 'Cheat.LockAllShrinesEffects', '', 'All shrine rewards are disabled.', False),
        ('All (Max)', 'Cheat.UnlockAllShrineEffects', '', 'You benefit from all shrine rewards at their maximum level.', True),
    ]),
    ('Character', 'Focus', [
        ('Default', None, '', '', False),
        ('Disabled', 'Cheat.FocusDisabled', '', 'You cannot use Focus attacks.', False),
        ('Infinite Focus', 'Cheat.InfiniteFocus', '', 'Your unlocked Focus attacks can be used without filling up Focus bars.', True),
    ]),
    ('Character', 'One Punch', [
        ('Default', None, '', '', False),
        ('Touch of Death', 'Cheat.OnePunchMan', '', 'Enemies die on the first successful hit.', True),
        ('One-Punch Breaker', 'Cheat.OnePunchBreak', '', "The enemies' structure breaks in one hit.", True),
    ]),
    ('Character', 'Pendant', [
        ('Default', None, '', '', False),
        ('No Pendant', 'Cheat.NoPendant', '', 'You cannot revive.', False),
        ('Hard Death Counter', 'Cheat.NoDeathCounterDecrement', '', 'Your death counter cannot decrease (no effect in Student difficulty).', False),
        ('Infinite Lives', 'Cheat.InfiniteLives', '', 'You do not age upon reviving.', True),
    ]),
    ('Character', 'Vampire', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.Vampire', '', 'Beating some specific enemies decreases your age by one. Is a modifier in Student difficulty only.', True),
    ]),
    ('Character', 'Reversed Aging', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.ReversedAging', '', 'Each death makes you younger. Game Over when you go under 20 years old. On a new run, you start at 70 years old.', False),
    ]),
    ('Character', 'Starting Age', [
        ('Default', None, '', '', False),
        ('20', 'Cheat.ChooseAge.20', '0', 'Temporarily overwrite your starting age for the level.', True),
        ('30', 'Cheat.ChooseAge.30', '10', 'Temporarily overwrite your starting age for the level.', True),
        ('40', 'Cheat.ChooseAge.40', '20', 'Temporarily overwrite your starting age for the level.', True),
        ('50', 'Cheat.ChooseAge.50', '30', 'Temporarily overwrite your starting age for the level.', True),
        ('60', 'Cheat.ChooseAge.60', '40', 'Temporarily overwrite your starting age for the level.', True),
        ('70', 'Cheat.ChooseAge.70', '50', 'Temporarily overwrite your starting age for the level.', True),
    ]),
    ('Character', 'Golden Weapon', [
        ('Default', None, '', '', False),
        ('Bat', 'Cheat.GoldenBat', 'bat', 'Start the level with an unbreakable bat equipped.', True),
        ('Pipe', 'Cheat.GoldenPipe', 'pipe', 'Start the level with an unbreakable pipe equipped.', True),
        ('Bamboo Stick', 'Cheat.GoldenBambooStick', 'bamboostick', 'Start the level with an unbreakable bamboo stick equipped.', True),
        ('Stick', 'Cheat.GoldenWoodenStick', 'woodenstick', 'Start the level with an unbreakable wooden stick equipped.', True),
        ('Machete', 'Cheat.GoldenMachete', 'machete', 'Start the level with an unbreakable machete equipped.', True),
        ('Kodachi', 'Cheat.GoldenKodachi', 'kodachi', 'Start the level with an unbreakable kodachi equipped.', True),
        ('Staff', 'Cheat.GoldenStaff', 'staff', 'Start the level with an unbreakable staff equipped.', True),
        ('Mop', 'Cheat.GoldenMop', 'mop', 'Start the level with an unbreakable mop equipped.', True),
        ('Broom', 'Cheat.GoldenBroom', 'broom', 'Start the level with an unbreakable broom equipped.', True),
    ]),
    ('Character', 'Free Throw', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.Autothrow', '', 'You can throw enemies at any time.', True),
    ]),
    ('Character', 'Free Takedown', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.FreeTakedown', '', 'You can takedown enemies at any time.', True),
    ]),
    ('Character', 'Barehanded', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.NoEnvironmentalWeapons', '', 'You cannot pick up weapons or throwable items.', False),
    ]),
    ('Character', 'Firm Grip', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.FirmGrip', '', 'You do not drop your weapon from enemy attacks.', True),
    ]),
    ('Character', 'Lethal Weapons', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.LethalWeapons', '', 'Your weapon attacks deal twice as much damage.', True),
    ]),
    ('Character', 'Firewalk', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.Firewalk', '', 'You gradually lose health if you stop moving for too long.', False),
    ]),
    ('Character', 'Costly Setup', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.EnvironmentDamage', '', 'You take damage when you break elements.', False),
    ]),
    ('Character', 'Large Hitboxes', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.LargeHitboxes', '', "Your attacks' area of effect greatly increases.", True),
    ]),
    ('Enemies', 'Enemy Attack Speed', [
        ('Default', None, '', '', False),
        ('Slower', 'Cheat.SlowEnemies', '', 'Slower enemy attacks build-up. Is a modifier in Student difficulty only.', True),
        ('Faster', 'Cheat.FastEnemies', '', 'Faster enemy attacks build-up.', False),
    ]),
    ('Enemies', 'Enemy Level', [
        ('Default', None, '', '', False),
        ('Weaker', 'Cheat.WeakerArchetype', '', 'Advanced enemies get a weaker variation. Is a modifier in Student difficulty only.', True),
        ('Stronger', 'Cheat.StrongerArchetypes', '', 'Most enemies get a stronger variation.', False),
    ]),
    ('Enemies', 'Damage Multiplier', [
        ('Default', None, '', '', False),
        ('x0.5', 'Cheat.MCDamageMultiplier.05', 'x0.5', 'Enemy attacks deal half less damage.', True),
        ('x0.75', 'Cheat.MCDamageMultiplier.075', 'x0.75', 'Enemy attacks deal slightly less damage.', True),
        ('x2', 'Cheat.MCDamageMultiplier.2', 'x2', 'Enemy attacks deal twice as much damage.', False),
        ('x3', 'Cheat.MCDamageMultiplier.3', 'x3', 'Enemy attacks deal three times as much damage.', False),
        ('x4', 'Cheat.MCDamageMultiplier.4', 'x4', 'Enemy attacks deal four times as much damage.', False),
    ]),
    ('Enemies', 'Health Management', [
        ('Default', None, '', '', False),
        ('Structure Only', 'Cheat.DamageStructureOnly', '', 'Enemies do not use health.', False),
        ('Health Only', 'Cheat.DamageHealthOnly', '', 'Enemies do not use structure.', False),
    ]),
    ('Enemies', 'Enemy Appearance', [
        ('Default', None, '', '', False),
        ('Invisible Enemies', 'Cheat.InvisibleEnemies', '', 'You can barely see enemies.', False),
        ('Doppelgangers', 'Cheat.Doppelgangers', '', 'Enemies have a similar appearance to yours.', False),
    ]),
    ('Enemies', 'Men at Arms', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.AICantDropWeapon', '', 'Enemies do not drop their weapons until being defeated.', False),
    ]),
    ('Enemies', 'Weapons Masters', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.WeaponMultiplier', '', 'Enemy weapon attacks deal more damage.', False),
    ]),
    ('Enemies', 'Random Moveset', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.EnemyRandomMoveset', '', 'All enemies use a random attack moveset.', True),
    ]),
    ('Enemies', 'Unlimited Threats', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.UnlimitedThreats', '', 'All enemies attack whenever they can, independently from each other.', False),
    ]),
    ('Enemies', 'Relentless Goons', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.ForcedLastMan', '', "Grunts' second breath always triggers upon takedown.", False),
    ]),
    ('Enemies', 'Life-stealing Foes', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.LifestealFoes', '', 'Enemies recover some health and structure each time they hit you.', False),
    ]),
    ('Enemies', 'Lazy Enemies', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.WalkOnly', '', 'Enemies can only move by walking.', True),
    ]),
    ('Enemies', 'Environmental Weakness', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.SlapstickFights', '', 'Enemies do not take any type of damage until they have received environmental damages (thrown item, wallsplash, fall...).', False),
    ]),
    ('Miscellaneous', 'Bullet Time', [
        ('Default', None, '', '', False),
        ('Action', 'Cheat.BulletTime.Action', '', 'Slow down time when holding Action long enough.', True),
        ('Guard', 'Cheat.BulletTime.Guard', '', 'Slow down time when guarding.', True),
        ('Focus', 'Cheat.BulletTime.Focus', '', 'Slow down time with the Focus button. Focus attacks are disabled.', True),
    ]),
    ('Miscellaneous', 'Low Gravity', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.LowGravity', '', 'Some elements are a lot less affected by gravity.', False),
    ]),
    ('Miscellaneous', 'Squeaky Toy', [
        ('Off', None, '', '', False),
        ('On', 'Cheat.SqueakyToy', '', 'All hits make squeaky toy sounds.', False),
    ]),
    ('Miscellaneous', 'Voices', [
        ('Default', None, '', '', False),
        ('Low Voice Pitch', 'Cheat.LowVoicePitch', '', 'All voices are pitched down.', False),
        ('High Voice Pitch', 'Cheat.HighVoicePitch', '', 'All voices are pitched up.', False),
    ]),
    ('Moveset', 'Movesets', [
        ('Default', None, '', '', False),
        ('Master', 'Cheat.MoveSet.Combo.PakMei', 'Attack.Modifiers.ComboPakMei', 'A technical yet effective moveset, including alternative forms of Pak Mei attacks like claw strikes.', True),
        ('Brawler', 'Cheat.MoveSet.Combo.Brawler', 'Attack.Modifiers.ComboBrawler', 'A headstrong moveset focused on body blows and heavy punches.', True),
        ('Agile', 'Cheat.MoveSet.Combo.Agile', 'Attack.Modifiers.ComboAgile', 'A dynamic and aerial moveset, intertwining quick movements and leg strikes.', True),
    ]),
    ('Moveset', 'Palm Strike', [
        ('Default', None, '', '', False),
        ('Front Kick', 'Cheat.MoveSet.FrontKick', 'Attack.Modifiers.FrontKick', 'Kick with a powerful push effect.', True),
        ('Thrust Palm', 'Cheat.MoveSet.ThrustPalm', 'Attack.Modifiers.ThrustPalm', 'Palm attack with forward movement that pushes an enemy.', True),
        ('Shoulder Strike', 'Cheat.MoveSet.ShoulderStrike', 'Attack.Modifiers.ShoulderStrike', 'Strike that withstands attacks.', True),
    ]),
    ('Moveset', 'Duck Strike', [
        ('Default', None, '', '', False),
        ('Hammer Kick', 'Cheat.MoveSet.HammerKick', 'Attack.Modifiers.HammerKick', 'Axe kick that stuns an enemy.', True),
        ('Jump Punch', 'Cheat.MoveSet.FalconPunch', 'Attack.Modifiers.FalconPunch', 'Jump punch with forward movement.', True),
        ('Strike Combination', 'Cheat.MoveSet.TripleHitPunish', 'Attack.Modifiers.TripleHitPunish', 'Triple hit series with important forward movement.', True),
    ]),
    ('Moveset', 'Khap Choy', [
        ('Default', None, '', '', False),
        ('Thrust Kick', 'Cheat.MoveSet.GSPKickRunning', 'Attack.Modifiers.GSPKickRunning', 'Rotating kick that stuns an enemy.', True),
        ('Grab', 'Cheat.MoveSet.GrabTakedown', 'Attack.Modifiers.GrabTakedown', 'Grab leading to multiple hits, leaving an enemy down.', True),
        ('Jump Kicks', 'Cheat.MoveSet.RushJumpKicks', 'Attack.Modifiers.RushJumpKick', 'Jump followed by three successive aerial kicks.', True),
    ]),
    ('Moveset', 'Sweep', [
        ('Default', None, '', '', False),
        ('Low Kick', 'Cheat.MoveSet.LowKick360', 'Attack.Modifiers.LowKick360', 'Low spin kick that knocks down enemies.', True),
        ('Jump Kick', 'Cheat.MoveSet.540JumpKick', 'Attack.Modifiers.540JumpKick', 'Horizontal jump kick that knocks down enemies.', True),
        ('Crouch Sweep', 'Cheat.MoveSet.Sweep', 'Attack.Modifiers.Sweep', 'Crouched spin kick knocking down enemies around you.', True),
    ]),
    ('Moveset', 'Snap Kick', [
        ('Default', None, '', '', False),
        ('Tornado Kick', 'Cheat.MoveSet.TornadoKick', 'Attack.Modifiers.TornadoKick', 'Spin kick with important forward movement.', True),
        ('Double Kick', 'Cheat.MoveSet.CobraDoubleBite', 'Attack.Modifiers.CobraDoubleBite', 'Quick kicks with forward movement.', True),
        ('Jump Double Kick', 'Cheat.MoveSet.SpinTrickKicks', 'Attack.Modifiers.SpinTrickKicks', 'Jump kicks that knock down enemies.', True),
    ]),
    ('Moveset', 'Crooked Foot', [
        ('Default', None, '', '', False),
        ('Bounce Kick', 'Cheat.MoveSet.BounceKick', 'Attack.Modifiers.BounceKick', 'Unblockable attack that knocks down an enemy.', True),
        ('Elbow Combination', 'Cheat.MoveSet.DeadlyWaltz', 'Attack.Modifiers.DeadlyWaltz', 'Series of strikes that knocks down an enemy.', True),
        ('Grab', 'Cheat.MoveSet.FarGrab', 'Attack.Modifiers.FarGrab', 'Powerful throw that slams down an enemy.', True),
    ]),
    ('Moveset', 'Crotch Punch', [
        ('Default', None, '', '', False),
        ('Crotch Strikes', 'Cheat.MoveSet.YangGroundPunch', 'Attack.Modifiers.GroundPunch', 'Crouch punch followed by a rising claw strike.', True),
        ('Spin Kick', 'Cheat.MoveSet.RisingFalcon', 'Attack.Modifiers.RisingFalcon', 'Crouch high kick.', True),
        ('Reverse Kick', 'Cheat.MoveSet.NajaReverseLash', 'Attack.Modifiers.NajaReverseLash', 'Long range kick that pushes an enemy.', True),
    ]),
    ('Moveset', 'Hook Intercept', [
        ('Default', None, '', '', False),
        ('Elbow Strike', 'Cheat.MoveSet.ElbowStrike', 'Attack.Modifiers.ElbowStrike', 'Powerful strike that withstands attacks.', True),
        ('Jump Knees', 'Cheat.MoveSet.JumpKnee', 'Attack.Modifiers.JumpKnee', 'Double knee hits that withstand attacks.', True),
        ('Uppercut Combination', 'Cheat.MoveSet.DoubleHitUppercut', 'Attack.Modifiers.DoubleHitUppercut', 'Punches that withstand attacks.', True),
    ]),
]

MOD_CATEGORIES = ['Character', 'Enemies', 'Miscellaneous', 'Moveset']


def mod_rows(category):
    return [i for i, row in enumerate(MODIFIER_ROWS) if row[0] == category]


def mod_row_tags(row):
    return [opt[1] for opt in row[2] if opt[1]]


def mod_row_index(row, owned):
    """Index of the option the trainer runs for this row (0 = default/off)."""
    owned = owned or {}
    for i, opt in enumerate(row[2]):
        if opt[1] and opt[1] in owned:
            return i
    return 0


def mod_request(row, index):
    """Host 'modifier' command values that switch this row to option `index`."""
    label, tag, arg, _desc, _cheat = row[2][index]
    return {'off': [t for t in mod_row_tags(row) if t != tag], 'on': tag, 'argument': arg or ''}


def mod_game_tags(row, status):
    """Tags of this row that are on in the game's own Modifiers menu."""
    m = (status or {}).get('modifiers')
    active = set(m.get('game_active') or []) if isinstance(m, dict) else set()
    return [t for t in mod_row_tags(row) if t in active]


def mod_row_label(row, index, status=None, pending=False):
    status = status or {}
    label, tag, _arg, _desc, _cheat = row[2][index]
    text = '%s:  %s' % (row[1], label)
    m = status.get('modifiers') if isinstance(status.get('modifiers'), dict) else {}
    if pending:
        text += '   \u2026'
    elif tag and status.get('attached') and tag in (m.get('held') or []):
        text += '   (paused: F7/F8 on)'
    elif tag and status.get('attached') and m.get('available') and tag not in (m.get('applied') or []):
        text += '   (waiting)'
    if mod_game_tags(row, status):
        text += '   [also on in game menu]'
    return text


def mod_detail(row, index, status, pending=False):
    """Text under the option picker for the selected row."""
    status = status or {}
    label, tag, _arg, desc, _cheat = row[2][index]
    m = status.get('modifiers')
    lines = []
    if status.get('attached') and not isinstance(m, dict):
        lines.append('This trainer runtime has no Modifier support. Update the runtime files.')
    elif status.get('attached') and not m.get('available'):
        lines.append('Modifiers are not available: ' + short_error(m.get('error') or 'unknown error', 110))
    if desc:
        lines.append(desc)
    elif not tag:
        lines.append('Off \u2014 the game plays normally for this one.')
    if pending:
        lines.append('Applying\u2026')
    elif tag:
        if not status.get('attached'):
            lines.append('Saved in the trainer. It turns on when the trainer connects to Sifu.')
        elif isinstance(m, dict) and m.get('available'):
            if tag.startswith('Cheat.MoveSet.') and m.get('spoof_moves') is False:
                lines.append('Note: this build could not safely hook the game\'s combo check, so trainer movesets '
                             'may not change your combos. Use the game\'s own menu for movesets.')
            if tag in (m.get('held') or []):
                lines.append('Paused while the trainer\'s Auto deflect / Auto dodge (F7/F8) is on: they do the same '
                             'job and would block each other. It turns back on when both are off.')
            elif tag in (m.get('no_data') or []):
                lines.append('The game has no cheat data for this one in this build, so it cannot be turned on.')
            elif tag in (m.get('applied') or []):
                lines.append('On now, run by the trainer (the game does not count it as a modifier or cheat).')
                if tag in (m.get('forced') or []):
                    lines.append('Turned on right away. The game normally only allows this one at the start of a '
                                 'level, so it may only fully kick in for things that spawn after this.')
            elif status.get('modifier_force', True) is not False and not m.get('in_gameplay'):
                lines.append('Waiting for you to be in gameplay, then it turns on right away.')
            else:
                lines.append('Waiting: the game only allows this one at certain moments (often the start of a '
                             'level). The trainer turns it on as soon as the game allows it.')
    game = mod_game_tags(row, status)
    if game:
        names = [opt[0] for opt in row[2] if opt[1] in game]
        lines.append('Also on in the game\'s own Modifiers menu (%s), so the game counts that one. '
                     '"Turn all off" or the game menu clears it.' % ', '.join(names))
    if status.get('modifier_error') or (isinstance(m, dict) and m.get('available') and m.get('error')):
        lines.append('Last error: ' + short_error(status.get('modifier_error') or m.get('error'), 100))
    return '\r\n'.join(lines)

BODY_H = 450                 # height of everything above the Ko-fi banner (DIP)
BANNER_H = 30                # Ko-fi banner strip along the bottom edge
BASE_W, BASE_H = 380, BODY_H + BANNER_H   # smallest client size (DIP); everything fits exactly at this size


def compute_layout(cw, ch, tab=0):
    """Control rectangles (x, y, w, h) in DIP for a client area of cw x ch DIP.
    Width stretches labels/slider/buttons; extra height goes to the status text box
    (on the Modifiers tab it goes to the modifier list instead). The Ko-fi banner
    always fills the bottom BANNER_H of the window."""
    cw, ch = max(cw, BASE_W), max(ch, BASE_H)
    L = _body_layout(cw, ch - BANNER_H, tab)
    L['banner'] = (0, ch - BANNER_H, cw, BANNER_H)
    return L


def _body_layout(cw, ch, tab):
    if tab == 2:
        L = _body_layout(cw, BODY_H, 0)
        inner = cw - 28
        bottom = ch - 46
        for key in ('pick', 'auto', 'reconnect'):
            x, _y, w_, h_ = L[key]
            L[key] = (x, bottom, w_, h_)
        y0 = 108
        L['mod_cat'] = (14, y0 + 2, 170, 300)
        L['mod_reset'] = (cw - 124, y0 + 1, 110, 28)
        desc_top = bottom - 8 - 62
        opt_top = desc_top - 34
        force_top = opt_top - 28
        L['mod_list'] = (14, y0 + 36, inner, force_top - 4 - (y0 + 36))
        L['mod_force'] = (14, force_top, inner, 24)
        L['mod_opt_lbl'] = (14, opt_top + 4, 60, 20)
        L['mod_opt'] = (78, opt_top, inner - 64, 300)
        L['mod_desc'] = (14, desc_top, inner, 62)
        return L
    inner = cw - 28
    detail_h = ch - (BODY_H - 34)
    dy = detail_h - 34
    bw = (inner - 12) // 3
    L = {
        'head': (14, 12, inner, 20),
        'detail': (14, 34, inner, detail_h),
        'deflect': (14, 76 + dy, inner, 24),
        'avoid': (14, 102 + dy, inner, 24),
        'thresh_on': (14, 136 + dy, 172, 24),
        'thresh_help': (190, 136 + dy, 24, 24),
        'thresh_val': (cw - 64, 140 + dy, 50, 20),
        'slider': (10, 162 + dy, cw - 80, 30),
        'pick': (14, 346 + dy, bw, 30),
        'auto': (14 + bw + 6, 346 + dy, bw, 30),
        'reconnect': (14 + 2 * (bw + 6), 346 + dy, inner - 2 * (bw + 6), 30),
    }
    for which, top in (('guard', 200), ('dodge', 262)):
        L[which + '_on'] = (14, top + dy, inner, 24)
        L[which + '_lbl'] = (32, top + 30 + dy, cw - 150, 20)
        L[which + '_set'] = (cw - 114, top + 25 + dy, 48, 28)
        L[which + '_clr'] = (cw - 62, top + 25 + dy, 48, 28)
    # 'Always dodge grabs' sits under Auto dodge; everything below it shifts down one row
    for key, (x, y, w_, h_) in list(L.items()):
        if key not in ('head', 'detail', 'deflect', 'avoid'):
            L[key] = (x, y + 26, w_, h_)
    L['grab'] = (14, 128 + dy, inner, 24)
    # tab strip under the status box; both tabs' contents start below it
    for key, (x, y, w_, h_) in list(L.items()):
        if key not in ('head', 'detail'):
            L[key] = (x, y + 32, w_, h_)
    L['tabs'] = (10, 76 + dy, inner + 8, 28)
    y0 = 108 + dy
    L['atk_lbl'] = (14, y0 + 4, 200, 20)
    L['atk_val'] = (cw - 64, y0 + 4, 50, 20)
    L['atk_slider'] = (10, y0 + 26, cw - 80, 30)
    L['atk_reset'] = (cw - 64, y0 + 26, 50, 28)
    L['whiff'] = (14, y0 + 70, inner, 24)
    L['hit_deflect'] = (14, y0 + 96, inner, 24)
    L['hit_deflect_all'] = (32, y0 + 122, inner - 18, 24)
    L['praise'] = (14, y0 + 148, inner, 24)
    L['hack_note'] = (14, y0 + 180, inner, 80)
    L['dom_lbl'] = (14, y0 + 4, 200, 20)
    L['dom_val'] = (cw - 134, y0 + 4, 120, 20)
    L['dom_bar'] = (14, y0 + 28, inner, 22)
    L['dom_step'] = (14, y0 + 58, inner, 20)
    L['extras_note'] = (14, y0 + 86, inner, 52)
    L['replay'] = (14, y0 + 142, inner, 22)
    L['login'] = (14, y0 + 166, inner, 22)
    L['bodies'] = (14, y0 + 190, inner, 22)
    L['push'] = (14, y0 + 214, inner, 22)
    L['opt_note'] = (14, y0 + 240, inner, 52)
    for key in MOD_KEYS:  # hidden on these tabs; keep them parked inside the window
        L[key] = (14, y0, 10, 10)
    return L


def load_window_prefs(path):
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
        rect = [int(v) for v in data['rect']]
        if len(rect) == 4 and rect[2] - rect[0] >= 100 and rect[3] - rect[1] >= 100:
            return {'rect': rect, 'maximized': bool(data.get('maximized'))}
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def save_window_prefs(path, rect, maximized):
    try:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(json.dumps({'rect': [int(v) for v in rect], 'maximized': bool(maximized)}),
                              encoding='utf-8')
    except OSError:
        pass


# ---------------------------------------------------------------- donation prompt
# Shown when Sifu closes after the trainer was connected to it.
#   "Later"    -> asked again on the 5th game quit after this one.
#   "NEVER!!!" -> says "Okay :')" and never asks again.

DONATE_URL = 'https://ko-fi.com/illbeacatwhenidie'
DONATE_LATER_QUITS = 5
DONATE_PREFS = APP_DIR / 'donation.json'


def load_donation(path):
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
        left = data.get('quits_left', 0)
        if isinstance(left, bool) or not isinstance(left, (int, float)):
            left = 0
        return {'never': data.get('never') is True, 'quits_left': max(0, int(left))}
    except (OSError, ValueError, AttributeError, TypeError):
        return {'never': False, 'quits_left': 0}


def save_donation(path, data):
    try:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(json.dumps({'never': bool(data.get('never')),
                                          'quits_left': int(data.get('quits_left') or 0)}), encoding='utf-8')
    except OSError:
        pass


def donation_on_game_quit(data):
    """Count one game quit. Returns (show the prompt now?, new state)."""
    if data.get('never'):
        return False, dict(data)
    left = int(data.get('quits_left') or 0)
    if left > 1:
        return False, dict(data, quits_left=left - 1)
    return True, dict(data, quits_left=0)


def donation_after_choice(data, choice):
    """New state after the user picks 'later' or 'never' in the prompt."""
    if choice == 'never':
        return dict(data, never=True, quits_left=0)
    return dict(data, never=False, quits_left=DONATE_LATER_QUITS)


def process_alive(pid):
    """False once the process with this PID has exited."""
    import ctypes
    from ctypes import wintypes as w
    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    k32.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
    k32.OpenProcess.restype = w.HANDLE
    k32.GetExitCodeProcess.argtypes = [w.HANDLE, ctypes.POINTER(w.DWORD)]
    k32.CloseHandle.argtypes = [w.HANDLE]
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    handle = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return ctypes.get_last_error() != 87  # ERROR_INVALID_PARAMETER: no such process
    try:
        code = w.DWORD()
        if not k32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return True
        return code.value == 259  # STILL_ACTIVE
    finally:
        k32.CloseHandle(handle)


_donate_ui = {}


def _donate_setup():
    """One-time Win32 setup for the donation window (class + callback live for the whole process)."""
    if _donate_ui:
        return _donate_ui
    import ctypes
    from ctypes import wintypes as w
    user32 = ctypes.WinDLL('user32', use_last_error=True)
    gdi32 = ctypes.WinDLL('gdi32', use_last_error=True)
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    LRESULT = ctypes.c_ssize_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, w.HWND, w.UINT, w.WPARAM, w.LPARAM)

    class WNDCLASSEXW(ctypes.Structure):
        _fields_ = [('cbSize', w.UINT), ('style', w.UINT), ('lpfnWndProc', WNDPROC),
                    ('cbClsExtra', ctypes.c_int), ('cbWndExtra', ctypes.c_int), ('hInstance', w.HINSTANCE),
                    ('hIcon', w.HICON), ('hCursor', w.HANDLE), ('hbrBackground', w.HBRUSH),
                    ('lpszMenuName', w.LPCWSTR), ('lpszClassName', w.LPCWSTR), ('hIconSm', w.HICON)]

    user32.DefWindowProcW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user32.DefWindowProcW.restype = LRESULT
    user32.CreateWindowExW.argtypes = [w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD, ctypes.c_int, ctypes.c_int,
                                       ctypes.c_int, ctypes.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID]
    user32.CreateWindowExW.restype = w.HWND
    user32.SendMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user32.SendMessageW.restype = LRESULT
    user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
    user32.RegisterClassExW.restype = w.ATOM
    user32.LoadCursorW.argtypes = [w.HINSTANCE, w.LPVOID]
    user32.LoadCursorW.restype = w.HANDLE
    user32.LoadIconW.argtypes = [w.HINSTANCE, w.LPVOID]
    user32.LoadIconW.restype = w.HICON
    user32.SetCursor.argtypes = [w.HANDLE]
    user32.GetMessageW.argtypes = [ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT]
    user32.TranslateMessage.argtypes = [ctypes.POINTER(w.MSG)]
    user32.DispatchMessageW.argtypes = [ctypes.POINTER(w.MSG)]
    user32.IsDialogMessageW.argtypes = [w.HWND, ctypes.POINTER(w.MSG)]
    user32.PostQuitMessage.argtypes = [ctypes.c_int]
    user32.DestroyWindow.argtypes = [w.HWND]
    user32.ShowWindow.argtypes = [w.HWND, ctypes.c_int]
    user32.UpdateWindow.argtypes = [w.HWND]
    user32.EnableWindow.argtypes = [w.HWND, w.BOOL]
    user32.SetForegroundWindow.argtypes = [w.HWND]
    user32.SetFocus.argtypes = [w.HWND]
    user32.MessageBoxW.argtypes = [w.HWND, w.LPCWSTR, w.LPCWSTR, w.UINT]
    user32.AdjustWindowRectEx.argtypes = [ctypes.POINTER(w.RECT), w.DWORD, w.BOOL, w.DWORD]
    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetSysColorBrush.argtypes = [ctypes.c_int]
    user32.GetSysColorBrush.restype = w.HBRUSH
    user32.GetDC.argtypes = [w.HWND]
    user32.GetDC.restype = w.HDC
    user32.ReleaseDC.argtypes = [w.HWND, w.HDC]
    gdi32.GetDeviceCaps.argtypes = [w.HDC, ctypes.c_int]
    gdi32.CreateFontW.argtypes = [ctypes.c_int] * 5 + [w.DWORD] * 8 + [w.LPCWSTR]
    gdi32.CreateFontW.restype = w.HFONT
    gdi32.DeleteObject.argtypes = [w.HGDIOBJ]
    gdi32.SetTextColor.argtypes = [w.HDC, w.DWORD]
    gdi32.SetBkMode.argtypes = [w.HDC, ctypes.c_int]
    kernel32.GetModuleHandleW.argtypes = [w.LPCWSTR]
    kernel32.GetModuleHandleW.restype = w.HMODULE

    ui = _donate_ui
    ctx = {}
    ui.update(ctypes=ctypes, w=w, user32=user32, gdi32=gdi32, ctx=ctx,
              hinst=kernel32.GetModuleHandleW(None), hand=user32.LoadCursorW(None, ctypes.c_void_p(32649)))

    def finish(hwnd, choice):
        if ctx.get('done'):
            return
        if choice == 'never':
            user32.MessageBoxW(hwnd, "Okay :')", 'Sifu Trainer', 0x40 | 0x40000)  # MB_ICONINFORMATION | MB_TOPMOST
        ctx['choice'] = choice
        ctx['done'] = True

    @WNDPROC
    def proc(hwnd, msg, wparam, lparam):
        try:
            if msg == 0x0111:  # WM_COMMAND
                cid, code = wparam & 0xFFFF, (wparam >> 16) & 0xFFFF
                if cid in (1, 2):           # Later button, Enter (IDOK) or Esc (IDCANCEL)
                    finish(hwnd, 'later')
                elif cid == 1002:           # NEVER!!!
                    finish(hwnd, 'never')
                elif cid == 1003 and code == 0:  # link clicked (STN_CLICKED)
                    try:
                        os.startfile(DONATE_URL)
                    except OSError:
                        pass
                return 0
            if msg == 0x0138 and lparam == ctx.get('link'):  # WM_CTLCOLORSTATIC for the link
                gdi32.SetTextColor(wparam, 0xCC6600)        # RGB(0, 102, 204)
                gdi32.SetBkMode(wparam, 1)                   # TRANSPARENT
                return user32.GetSysColorBrush(15)           # COLOR_BTNFACE
            if msg == 0x0020 and wparam == ctx.get('link'):  # WM_SETCURSOR over the link
                user32.SetCursor(ui['hand'])
                return 1
            if msg == 0x0010:  # WM_CLOSE (title bar X) = Later
                finish(hwnd, 'later')
                return 0
        except Exception:
            pass
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    ui['proc'] = proc  # keep the callback alive
    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
    wc.lpfnWndProc = proc
    wc.hInstance = ui['hinst']
    wc.hCursor = user32.LoadCursorW(None, ctypes.c_void_p(32512))
    wc.hIcon = wc.hIconSm = user32.LoadIconW(None, ctypes.c_void_p(32512))
    wc.hbrBackground = 15 + 1
    wc.lpszClassName = 'SifuTrainerDonate'
    user32.RegisterClassExW(ctypes.byref(wc))
    return ui


def donation_dialog(owner=None):
    """Modal 'support the trainer' window. Returns 'later' or 'never'."""
    ui = _donate_setup()
    ctypes, w, user32, gdi32, ctx = ui['ctypes'], ui['w'], ui['user32'], ui['gdi32'], ui['ctx']
    ctx.clear()
    hdc = user32.GetDC(None)
    scale = gdi32.GetDeviceCaps(hdc, 88) / 96.0
    user32.ReleaseDC(None, hdc)
    S = lambda v: int(round(v * scale))
    font = gdi32.CreateFontW(-S(14), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI')
    bold = gdi32.CreateFontW(-S(16), 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI')
    under = gdi32.CreateFontW(-S(14), 0, 0, 0, 400, 0, 1, 0, 1, 0, 0, 5, 0, 'Segoe UI')

    style = 0x00C00000 | 0x00080000                  # WS_CAPTION | WS_SYSMENU
    ex = 0x00000001 | 0x00000008 | 0x00040000         # WS_EX_DLGMODALFRAME | WS_EX_TOPMOST | WS_EX_APPWINDOW
    cw, ch = 380, 170
    rect = w.RECT(0, 0, S(cw), S(ch))
    user32.AdjustWindowRectEx(ctypes.byref(rect), style, False, ex)
    ww, wh = rect.right - rect.left, rect.bottom - rect.top
    x = (user32.GetSystemMetrics(0) - ww) // 2
    y = (user32.GetSystemMetrics(1) - wh) // 2
    # Not owned by the trainer window, so it still shows when the trainer is minimized.
    dlg = user32.CreateWindowExW(ex, 'SifuTrainerDonate', 'Sifu Trainer', style, x, y, ww, wh,
                                 None, None, ui['hinst'], None)
    if not dlg:
        for f in (font, bold, under):
            gdi32.DeleteObject(f)
        return 'later'

    def add(cls, text, x, y, cw, ch, bits, cid=0, fnt=font):
        h = user32.CreateWindowExW(0, cls, text, 0x40000000 | 0x10000000 | bits, S(x), S(y), S(cw), S(ch),
                                   dlg, w.HMENU(cid), ui['hinst'], None)
        user32.SendMessageW(h, 0x30, fnt, 1)  # WM_SETFONT
        return h

    add('STATIC', 'Thanks for playing with Sifu Trainer!', 18, 16, cw - 36, 24, 0, fnt=bold)
    add('STATIC', 'If the trainer made your runs more fun, you can support it with a donation on Ko-fi:',
        18, 46, cw - 36, 40, 0)
    ctx['link'] = add('STATIC', DONATE_URL, 18, 90, cw - 36, 22, 0x0100, 1003, fnt=under)  # SS_NOTIFY
    later = add('BUTTON', 'Later', cw - 18 - 100 - 8 - 100, 124, 100, 30,
                0x00010000 | 0x0001, 1)                                   # WS_TABSTOP | BS_DEFPUSHBUTTON
    add('BUTTON', 'NEVER!!!', cw - 18 - 100, 124, 100, 30, 0x00010000, 1002)

    if owner:
        user32.EnableWindow(owner, False)
    user32.ShowWindow(dlg, 5)
    user32.UpdateWindow(dlg)
    user32.SetForegroundWindow(dlg)
    user32.SetFocus(later)

    msg = w.MSG()
    quit_code = None
    while not ctx.get('done'):
        r = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
        if r <= 0:
            quit_code = msg.wParam if r == 0 else 0
            break
        if not user32.IsDialogMessageW(dlg, ctypes.byref(msg)):
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

    if owner:
        user32.EnableWindow(owner, True)
    user32.DestroyWindow(dlg)
    for f in (font, bold, under):
        gdi32.DeleteObject(f)
    if quit_code is not None:
        user32.PostQuitMessage(quit_code)  # hand WM_QUIT back to the main loop
    return ctx.get('choice', 'later')


class HostLink:
    """Owns the trainer_host.py child process and its JSON-lines pipes."""

    def __init__(self, python_exe, host_script, data_dir):
        env = dict(os.environ, PYTHONIOENCODING='utf-8', PYTHONUTF8='1')
        flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
        self.proc = subprocess.Popen(
            [str(python_exe), str(host_script), '--data', str(data_dir), '--edition', 'Release'],
            cwd=str(Path(host_script).parent), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, env=env, creationflags=flags,
            encoding='utf-8', errors='replace', bufsize=1)
        self.events = queue.Queue()
        self.next_id = 1
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                record = {'kind': 'error', 'error': line}
            self.events.put(record)
        self.events.put({'kind': 'host_exit', 'code': self.proc.wait()})

    def send(self, command, **values):
        if self.proc.poll() is not None:
            return
        values.update(command=command, id=self.next_id)
        self.next_id += 1
        try:
            self.proc.stdin.write(json.dumps(values) + '\n')
            self.proc.stdin.flush()
        except (OSError, ValueError):
            pass

    def shutdown(self, timeout=10):
        """Ask the host to restore the game and exit; only force-kill as a last resort."""
        self.send('shutdown')
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()


# ---------------------------------------------------------------- Win32 UI

def run_ui():
    import ctypes
    from ctypes import wintypes as w

    user32 = ctypes.WinDLL('user32', use_last_error=True)
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    gdi32 = ctypes.WinDLL('gdi32', use_last_error=True)
    comctl32 = ctypes.WinDLL('comctl32', use_last_error=True)
    comdlg32 = ctypes.WinDLL('comdlg32', use_last_error=True)

    LRESULT = ctypes.c_ssize_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, w.HWND, w.UINT, w.WPARAM, w.LPARAM)

    class WNDCLASSEXW(ctypes.Structure):
        _fields_ = [('cbSize', w.UINT), ('style', w.UINT), ('lpfnWndProc', WNDPROC),
                    ('cbClsExtra', ctypes.c_int), ('cbWndExtra', ctypes.c_int), ('hInstance', w.HINSTANCE),
                    ('hIcon', w.HICON), ('hCursor', w.HANDLE), ('hbrBackground', w.HBRUSH),
                    ('lpszMenuName', w.LPCWSTR), ('lpszClassName', w.LPCWSTR), ('hIconSm', w.HICON)]

    class INITCOMMONCONTROLSEX(ctypes.Structure):
        _fields_ = [('dwSize', w.DWORD), ('dwICC', w.DWORD)]

    class OPENFILENAMEW(ctypes.Structure):
        _fields_ = [('lStructSize', w.DWORD), ('hwndOwner', w.HWND), ('hInstance', w.HINSTANCE),
                    ('lpstrFilter', w.LPCWSTR), ('lpstrCustomFilter', w.LPWSTR), ('nMaxCustFilter', w.DWORD),
                    ('nFilterIndex', w.DWORD), ('lpstrFile', w.LPWSTR), ('nMaxFile', w.DWORD),
                    ('lpstrFileTitle', w.LPWSTR), ('nMaxFileTitle', w.DWORD), ('lpstrInitialDir', w.LPCWSTR),
                    ('lpstrTitle', w.LPCWSTR), ('Flags', w.DWORD), ('nFileOffset', w.WORD),
                    ('nFileExtension', w.WORD), ('lpstrDefExt', w.LPCWSTR), ('lCustData', w.LPARAM),
                    ('lpfnHook', ctypes.c_void_p), ('lpTemplateName', w.LPCWSTR), ('pvReserved', ctypes.c_void_p),
                    ('dwReserved', w.DWORD), ('FlagsEx', w.DWORD)]

    user32.DefWindowProcW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user32.DefWindowProcW.restype = LRESULT
    user32.CreateWindowExW.argtypes = [w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD, ctypes.c_int, ctypes.c_int,
                                       ctypes.c_int, ctypes.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID]
    user32.CreateWindowExW.restype = w.HWND
    user32.SendMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user32.SendMessageW.restype = LRESULT
    user32.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user32.SetWindowTextW.argtypes = [w.HWND, w.LPCWSTR]
    user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
    user32.RegisterClassExW.restype = w.ATOM
    user32.LoadCursorW.argtypes = [w.HINSTANCE, w.LPVOID]
    user32.LoadCursorW.restype = w.HANDLE
    user32.LoadIconW.argtypes = [w.HINSTANCE, w.LPVOID]
    user32.LoadIconW.restype = w.HICON
    user32.GetMessageW.argtypes = [ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT]
    user32.TranslateMessage.argtypes = [ctypes.POINTER(w.MSG)]
    user32.DispatchMessageW.argtypes = [ctypes.POINTER(w.MSG)]
    user32.IsDialogMessageW.argtypes = [w.HWND, ctypes.POINTER(w.MSG)]
    user32.SetTimer.argtypes = [w.HWND, ctypes.c_size_t, w.UINT, ctypes.c_void_p]
    user32.SetTimer.restype = ctypes.c_size_t
    user32.KillTimer.argtypes = [w.HWND, ctypes.c_size_t]
    user32.RegisterHotKey.argtypes = [w.HWND, ctypes.c_int, w.UINT, w.UINT]
    user32.UnregisterHotKey.argtypes = [w.HWND, ctypes.c_int]
    user32.DestroyWindow.argtypes = [w.HWND]
    user32.ShowWindow.argtypes = [w.HWND, ctypes.c_int]
    user32.UpdateWindow.argtypes = [w.HWND]
    user32.EnableWindow.argtypes = [w.HWND, w.BOOL]
    user32.GetDC.argtypes = [w.HWND]
    user32.GetDC.restype = w.HDC
    user32.ReleaseDC.argtypes = [w.HWND, w.HDC]
    user32.MessageBoxW.argtypes = [w.HWND, w.LPCWSTR, w.LPCWSTR, w.UINT]
    user32.AdjustWindowRectEx.argtypes = [ctypes.POINTER(w.RECT), w.DWORD, w.BOOL, w.DWORD]
    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetClientRect.argtypes = [w.HWND, ctypes.POINTER(w.RECT)]
    user32.BeginDeferWindowPos.argtypes = [ctypes.c_int]
    user32.BeginDeferWindowPos.restype = w.HANDLE
    user32.DeferWindowPos.argtypes = [w.HANDLE, w.HWND, w.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                      ctypes.c_int, w.UINT]
    user32.DeferWindowPos.restype = w.HANDLE
    user32.EndDeferWindowPos.argtypes = [w.HANDLE]

    class WINDOWPLACEMENT(ctypes.Structure):
        _fields_ = [('length', w.UINT), ('flags', w.UINT), ('showCmd', w.UINT), ('ptMinPosition', w.POINT),
                    ('ptMaxPosition', w.POINT), ('rcNormalPosition', w.RECT)]

    user32.GetWindowPlacement.argtypes = [w.HWND, ctypes.POINTER(WINDOWPLACEMENT)]
    user32.SetWindowPlacement.argtypes = [w.HWND, ctypes.POINTER(WINDOWPLACEMENT)]
    gdi32.GetDeviceCaps.argtypes = [w.HDC, ctypes.c_int]
    gdi32.CreateFontW.argtypes = [ctypes.c_int] * 5 + [w.DWORD] * 8 + [w.LPCWSTR]
    gdi32.CreateFontW.restype = w.HFONT
    gdi32.GetStockObject.argtypes = [ctypes.c_int]
    gdi32.GetStockObject.restype = w.HGDIOBJ
    gdi32.DeleteObject.argtypes = [w.HGDIOBJ]
    kernel32.GetModuleHandleW.argtypes = [w.LPCWSTR]
    kernel32.GetModuleHandleW.restype = w.HMODULE
    kernel32.CreateMutexW.argtypes = [w.LPVOID, w.BOOL, w.LPCWSTR]
    kernel32.CreateMutexW.restype = w.HANDLE
    kernel32.Beep.argtypes = [w.DWORD, w.DWORD]
    kernel32.GetConsoleWindow.restype = w.HWND
    comctl32.InitCommonControlsEx.argtypes = [ctypes.POINTER(INITCOMMONCONTROLSEX)]
    user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
    user32.GetAsyncKeyState.restype = ctypes.c_short
    xinput = None
    for name in ('xinput1_4', 'xinput1_3', 'xinput9_1_0'):
        try:
            xinput = ctypes.WinDLL(name)
            xinput.XInputGetState.argtypes = [w.DWORD, ctypes.c_void_p]
            xinput.XInputGetState.restype = w.DWORD
            break
        except OSError:
            xinput = None
    pad_buf = ctypes.create_string_buffer(16)

    def pads_pressed():
        if not xinput:
            return 0
        for slot in range(4):
            if xinput.XInputGetState(slot, pad_buf) == 0:
                raw = pad_buf.raw
                bit = first_pad_bit(int.from_bytes(raw[4:6], 'little'), raw[6], raw[7])
                if bit:
                    return bit
        return 0

    CAPTURE_VKS = [vk for vk in range(0x02, 0xFF) if vk not in (0x10, 0x11, 0x12, 0x15, 0x19, 0x1B, 0x5B, 0x5C)]

    def keys_pressed():
        for vk in CAPTURE_VKS:
            if user32.GetAsyncKeyState(vk) & 0x8000:
                return vk
        return 0
    comdlg32.GetOpenFileNameW.argtypes = [ctypes.POINTER(OPENFILENAMEW)]

    WS_OVERLAPPED, WS_CAPTION, WS_SYSMENU, WS_MINIMIZEBOX = 0, 0x00C00000, 0x00080000, 0x00020000
    WS_THICKFRAME, WS_MAXIMIZEBOX, WS_CLIPCHILDREN = 0x00040000, 0x00010000, 0x02000000
    ES_MULTILINE, ES_AUTOVSCROLL, ES_READONLY = 0x0004, 0x0040, 0x0800
    WM_SIZE, WM_GETMINMAXINFO, SW_SHOWMAXIMIZED = 0x0005, 0x0024, 3
    WM_NOTIFY, TCM_INSERTITEMW, TCM_GETCURSEL, TCN_SELCHANGE = 0x004E, 0x133E, 0x130B, 0xFFFFFDD9

    class TCITEMW(ctypes.Structure):
        _fields_ = [('mask', w.UINT), ('dwState', w.DWORD), ('dwStateMask', w.DWORD), ('pszText', w.LPWSTR),
                    ('cchTextMax', ctypes.c_int), ('iImage', ctypes.c_int), ('lParam', w.LPARAM)]

    class NMHDR(ctypes.Structure):
        _fields_ = [('hwndFrom', w.HWND), ('idFrom', ctypes.c_size_t), ('code', w.UINT)]
    WS_CHILD, WS_VISIBLE, WS_TABSTOP = 0x40000000, 0x10000000, 0x00010000
    BS_PUSHBUTTON, BS_AUTOCHECKBOX, SS_LEFT, SS_ENDELLIPSIS = 0, 3, 0, 0x4000
    TBS_HORZ, TBS_NOTICKS = 0, 0x10
    WM_DESTROY, WM_CLOSE, WM_COMMAND, WM_TIMER, WM_HSCROLL = 0x2, 0x10, 0x111, 0x113, 0x114
    WM_SETFONT, WM_HOTKEY, WM_USER = 0x30, 0x312, 0x400
    BM_GETCHECK, BM_SETCHECK = 0xF0, 0xF1
    TBM_GETPOS, TBM_SETPOS, TBM_SETRANGE = WM_USER, WM_USER + 5, WM_USER + 6
    TB_THUMBPOSITION, TB_ENDTRACK = 4, 8
    MOD_NOREPEAT, CW_USEDEFAULT, SW_HIDE, SW_SHOW = 0x4000, -0x80000000, 0, 5
    MB_ICONERROR, MB_ICONWARNING = 0x10, 0x30

    # stray console from python.exe (when not launched through the .vbs)
    console = kernel32.GetConsoleWindow()
    if console:
        user32.ShowWindow(console, SW_HIDE)

    ctypes.set_last_error(0)
    kernel32.CreateMutexW(None, False, 'Local\\NYXEON.SifuTrainerLite')
    if ctypes.get_last_error() == 183:
        user32.MessageBoxW(None, 'Sifu Trainer is already running.', 'Sifu Trainer', MB_ICONWARNING)
        return

    try:
        ctypes.WinDLL('shcore').SetProcessDpiAwareness(1)
    except Exception:
        user32.SetProcessDPIAware()
    hdc = user32.GetDC(None)
    scale = gdi32.GetDeviceCaps(hdc, 88) / 96.0  # LOGPIXELSX
    user32.ReleaseDC(None, hdc)
    S = lambda v: int(round(v * scale))

    icc = INITCOMMONCONTROLSEX(ctypes.sizeof(INITCOMMONCONTROLSEX), 0x4 | 0x8)  # ICC_BAR_CLASSES | ICC_TAB_CLASSES
    comctl32.InitCommonControlsEx(ctypes.byref(icc))
    font = gdi32.CreateFontW(-S(14), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI')
    bold = gdi32.CreateFontW(-S(14), 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI')
    hinst = kernel32.GetModuleHandleW(None)
    gdi32.SetTextColor.argtypes = gdi32.SetBkColor.argtypes = [w.HDC, w.DWORD]
    gdi32.CreateSolidBrush.argtypes = [w.DWORD]
    gdi32.CreateSolidBrush.restype = w.HBRUSH
    user32.SetCursor.argtypes = [w.HANDLE]
    user32.InvalidateRect.argtypes = [w.HWND, w.LPVOID, w.BOOL]
    BANNER_BG = 0x82561D        # RGB(29, 86, 130): deep blue, white text stays readable
    banner_brush = gdi32.CreateSolidBrush(BANNER_BG)
    hand_cursor = user32.LoadCursorW(None, ctypes.c_void_p(32649))  # IDC_HAND

    host = HostLink(HERE / 'python.exe' if (HERE / 'python.exe').exists() else sys.executable,
                    HERE / 'trainer_host.py', DATA_DIR)

    ID_DEFLECT, ID_AVOID, ID_THRESH_ON, ID_SLIDER, ID_PICK, ID_AUTO, ID_RECONNECT, \
        ID_GUARD_ON, ID_GUARD_SET, ID_GUARD_CLR, ID_DODGE_ON, ID_DODGE_SET, ID_DODGE_CLR, ID_THRESH_HELP, \
        ID_GRAB, ID_TABS, ID_ATK_SLIDER, ID_ATK_RESET, ID_WHIFF, \
        ID_MOD_CAT, ID_MOD_RESET, ID_MOD_LIST, ID_MOD_OPT, ID_MOD_FORCE, ID_DEFLECT_HIT, ID_DEFLECT_ALL, ID_PRAISE, ID_REPLAY, ID_LOGIN, ID_BODIES, ID_PUSH, ID_BANNER = range(101, 133)
    ctl = {}
    state = {'status': None, 'shown': {}, 'dragging': False, 'closing': False, 'hotkeys': True, 'capture': None,
             'min_track': None, 'tab': 0, 'atk_dragging': False,
             'mod_cat': 0, 'mod_rows': [], 'mod_sel': 0, 'mod_pending': {}, 'mod_labels': [],
             'game_pid': None, 'quit_watch': None, 'donate_open': False}
    WM_APP_DONATE = 0x8000 + 1
    CB_ADDSTRING, CB_GETCURSEL, CB_RESETCONTENT, CB_SETCURSEL = 0x143, 0x147, 0x14B, 0x14E
    LB_ADDSTRING, LB_INSERTSTRING, LB_DELETESTRING, LB_RESETCONTENT = 0x180, 0x181, 0x182, 0x184
    LB_SETCURSEL, LB_GETCURSEL, LB_GETTOPINDEX, LB_SETTOPINDEX = 0x186, 0x188, 0x18E, 0x197

    def show_tab(index):
        state['tab'] = index
        for key in ASSIST_KEYS:
            user32.ShowWindow(ctl[key], SW_SHOW if index == 0 else SW_HIDE)
        for key in HACK_KEYS:
            user32.ShowWindow(ctl[key], SW_SHOW if index == 1 else SW_HIDE)
        for key in MOD_KEYS:
            user32.ShowWindow(ctl[key], SW_SHOW if index == 2 else SW_HIDE)
        for key in EXTRAS_KEYS:
            user32.ShowWindow(ctl[key], SW_SHOW if index == 3 else SW_HIDE)
        client = w.RECT()
        if user32.GetClientRect(hwnd, ctypes.byref(client)):
            relayout(hwnd, client.right, client.bottom)
        if index == 2:
            mod_refresh(full=True)
    WINDOW_PREFS = APP_DIR / 'lite-window.json'

    def relayout(hwnd, cw_px, ch_px):
        if 'reconnect' not in ctl:
            return
        rects = compute_layout(cw_px / scale, ch_px / scale, state['tab'])
        hdwp = user32.BeginDeferWindowPos(len(rects))
        for key, (x, y, cw, ch) in rects.items():
            if hdwp:
                hdwp = user32.DeferWindowPos(hdwp, ctl[key], None, S(x), S(y), S(cw), S(ch), 0x0014)
        if hdwp:
            user32.EndDeferWindowPos(hdwp)
        if ctl.get('banner'):  # centred text: repaint all of it, not only the newly exposed strip
            user32.InvalidateRect(ctl['banner'], None, True)

    def set_text(key, text):
        if state['shown'].get(key) != text:
            state['shown'][key] = text
            user32.SetWindowTextW(ctl[key], text)

    def checked(key):
        return user32.SendMessageW(ctl[key], BM_GETCHECK, 0, 0) == 1

    def set_check(key, value):
        if checked(key) != bool(value):
            user32.SendMessageW(ctl[key], BM_SETCHECK, 1 if value else 0, 0)

    def send_text(h, message, wparam, text):
        buf = ctypes.create_unicode_buffer(text)  # stays alive for the whole (synchronous) call
        return user32.SendMessageW(h, message, wparam, ctypes.addressof(buf))

    def mod_status():
        status = state['status'] or {}
        m = status.get('modifiers')
        return m if isinstance(m, dict) else {}

    def mod_owned():
        status = state['status'] or {}
        owned = status.get('trainer_modifiers')
        return owned if isinstance(owned, dict) else {}

    def mod_pending_index(ri):
        import time
        entry = state['mod_pending'].get(ri)
        if not entry:
            return None
        index, since = entry
        if mod_row_index(MODIFIER_ROWS[ri], mod_owned()) == index or time.monotonic() - since > 3:
            state['mod_pending'].pop(ri, None)
            return None
        return index

    def mod_current(ri):
        pend = mod_pending_index(ri)
        if pend is not None:
            return pend, True
        return mod_row_index(MODIFIER_ROWS[ri], mod_owned()), False

    def mod_fill_options():
        rows = state['mod_rows']
        sel = state['mod_sel']
        box = ctl['mod_opt']
        user32.SendMessageW(box, CB_RESETCONTENT, 0, 0)
        if not rows:
            return
        row = MODIFIER_ROWS[rows[sel]]
        for label, _tag, _a, _d, _cheat in row[2]:
            send_text(box, CB_ADDSTRING, 0, label)
        user32.SendMessageW(box, CB_SETCURSEL, mod_current(rows[sel])[0], 0)

    def mod_refresh(full=False):
        if 'mod_list' not in ctl:
            return
        status = state['status'] or {}
        m = mod_status()
        lst = ctl['mod_list']
        if full:
            state['mod_rows'] = mod_rows(MOD_CATEGORIES[state['mod_cat']])
            state['mod_sel'] = min(state['mod_sel'], max(0, len(state['mod_rows']) - 1))
            state['mod_labels'] = []
            user32.SendMessageW(lst, LB_RESETCONTENT, 0, 0)
        labels = []
        for ri in state['mod_rows']:
            index, pending = mod_current(ri)
            labels.append(mod_row_label(MODIFIER_ROWS[ri], index, status, pending))
        old = state['mod_labels']
        if len(old) != len(labels):
            user32.SendMessageW(lst, LB_RESETCONTENT, 0, 0)
            for text in labels:
                send_text(lst, LB_ADDSTRING, 0, text)
            full = True
        else:
            top = user32.SendMessageW(lst, LB_GETTOPINDEX, 0, 0)
            for i, (a, b) in enumerate(zip(old, labels)):
                if a != b:
                    user32.SendMessageW(lst, LB_DELETESTRING, i, 0)
                    send_text(lst, LB_INSERTSTRING, i, b)
            user32.SendMessageW(lst, LB_SETTOPINDEX, top, 0)
        state['mod_labels'] = labels
        if user32.SendMessageW(lst, LB_GETCURSEL, 0, 0) != state['mod_sel']:
            user32.SendMessageW(lst, LB_SETCURSEL, state['mod_sel'], 0)
        set_check('mod_force', status.get('modifier_force', True) is not False)
        usable = not (status.get('attached') and not m.get('available'))
        for key in ('mod_opt', 'mod_reset'):
            user32.EnableWindow(ctl[key], usable)
        if not state['mod_rows']:
            return
        ri = state['mod_rows'][state['mod_sel']]
        index, pending = mod_current(ri)
        if full:
            mod_fill_options()
        elif user32.SendMessageW(ctl['mod_opt'], CB_GETCURSEL, 0, 0) != index:
            user32.SendMessageW(ctl['mod_opt'], CB_SETCURSEL, index, 0)
        set_text('mod_desc', mod_detail(MODIFIER_ROWS[ri], index, status, pending))

    def mod_choose(ri, index):
        import time
        row = MODIFIER_ROWS[ri]
        if not 0 <= index < len(row[2]):
            return
        host.send('modifier', **mod_request(row, index))
        state['mod_pending'][ri] = (index, time.monotonic())
        mod_refresh()

    def mod_reset_all(hwnd):
        status = state['status'] or {}
        owned = mod_owned()
        rows = [ri for ri, row in enumerate(MODIFIER_ROWS) if set(owned) & set(mod_row_tags(row))]
        game = sorted({t for row in MODIFIER_ROWS for t in mod_game_tags(row, status)})
        if not rows and not game:
            return
        text = 'Turn off %d trainer modifier(s)' % len(rows)
        if game:
            text += ' and %d that are on in the game\'s own Modifiers menu' % len(game)
        if user32.MessageBoxW(hwnd, text + '?', 'Sifu Trainer', 0x24) != 6:  # MB_YESNO|MB_ICONQUESTION -> IDYES
            return
        for ri in rows:
            mod_choose(ri, 0)
        if game:
            host.send('modifier_clear_game', tags=game)

    def beep(on):
        threading.Thread(target=kernel32.Beep, args=(880 if on else 440, 70), daemon=True).start()

    def toggle(feature, sound=False):
        status = state['status'] or {}
        desired = dict(status.get('desired') or {})
        value = not bool(desired.get(feature))
        host.send('set', **{feature: value})
        set_check('deflect' if feature == 'deflect' else 'avoid', value)
        desired[feature] = value
        if state['status'] is not None:
            state['status']['desired'] = desired
        if sound:
            beep(value)

    def pick_target(hwnd):
        buf = ctypes.create_unicode_buffer(1024)
        ofn = OPENFILENAMEW()
        ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
        ofn.hwndOwner = hwnd
        ofn.lpstrFilter = 'Sifu game exe (Sifu-Win64-Shipping.exe)\0Sifu-Win64-Shipping.exe;Sifu-WinGDK-Shipping.exe\0All exe files\0*.exe\0\0'
        ofn.lpstrFile = ctypes.cast(buf, w.LPWSTR)
        ofn.nMaxFile = len(buf)
        ofn.lpstrTitle = 'Pick Sifu-Win64-Shipping.exe (Sifu\\Binaries\\Win64)'
        ofn.Flags = 0x00001000 | 0x00000800 | 0x00080000  # FILEMUSTEXIST | PATHMUSTEXIST | EXPLORER
        if comdlg32.GetOpenFileNameW(ctypes.byref(ofn)):
            host.send('target', game_exe=buf.value)

    def start_capture(hwnd, which):
        import time
        if state['capture']:
            stop_capture(hwnd)
        state['capture'] = {'until': time.monotonic() + 8, 'armed': False, 'which': which}
        set_text(which + '_lbl', 'Press your %s key or pad button\u2026  (Esc cancels)' % which)
        user32.SetTimer(hwnd, 2, 15, None)

    def stop_capture(hwnd, bind=None):
        user32.KillTimer(hwnd, 2)
        which = (state['capture'] or {}).get('which', 'guard')
        state['capture'] = None
        settings = dict((state['status'] or {}).get('settings') or {}, **(bind or {}))
        if bind:
            host.send('configure', **bind)
            if state['status'] is not None:
                state['status']['settings'] = settings
        set_text(which + '_lbl', bind_label(which, settings))

    def capture_tick(hwnd):
        import time
        cap = state['capture']
        if not cap:
            return
        if time.monotonic() > cap['until'] or user32.GetAsyncKeyState(0x1B) & 0x8000:
            return stop_capture(hwnd)
        vk, pad = keys_pressed(), pads_pressed()
        if not cap['armed']:
            cap['armed'] = not vk and not pad and not (user32.GetAsyncKeyState(0x01) & 0x8000)
            return
        which = cap['which']
        if vk:
            stop_capture(hwnd, {which + '_key': vk, which + '_pause_enabled': True})
        elif pad:
            stop_capture(hwnd, {which + '_pad': pad, which + '_pause_enabled': True})

    def refresh():
        status = state['status']
        head, detail = describe(status)
        set_text('head', head)
        set_text('detail', detail)
        if not status:
            return
        desired = status.get('desired') or {}
        set_check('deflect', desired.get('deflect'))
        set_check('avoid', desired.get('avoid'))
        settings = status.get('settings') or {}
        set_check('thresh_on', settings.get('structure_threshold_enabled', True))
        set_check('grab', settings.get('grab_dodge_enabled', False))
        set_check('whiff', settings.get('no_whiff_slowdown', False))
        set_check('hit_deflect', settings.get('deflect_when_hit', False))
        set_check('hit_deflect_all', settings.get('deflect_all', False))
        set_check('praise', settings.get('enemy_praise', False))
        user32.EnableWindow(ctl['hit_deflect_all'], bool(settings.get('deflect_when_hit', False)))
        speed = settings.get('attack_speed')
        if isinstance(speed, (int, float)) and not state['atk_dragging']:
            pos = int(round(speed * 100))
            if user32.SendMessageW(ctl['atk_slider'], TBM_GETPOS, 0, 0) != pos:
                user32.SendMessageW(ctl['atk_slider'], TBM_SETPOS, 1, pos)
            set_text('atk_val', '%.2fx' % speed)
        set_text('hack_note', hack_note(status))
        dom_value, dom_pos, dom_step, dom_note = extras_view(status)
        set_text('dom_val', dom_value)
        set_text('dom_step', dom_step)
        set_text('extras_note', dom_note)
        set_check('replay', settings.get('no_replay_limit', False))
        set_check('login', settings.get('block_login_popup', False))
        set_check('bodies', settings.get('keep_dead_bodies', False))
        set_check('push', settings.get('push_dead_bodies', False))
        set_text('opt_note', options_note(status))
        if dom_pos is not None and user32.SendMessageW(ctl['dom_bar'], 0x0408, 0, 0) != dom_pos:  # PBM_GETPOS
            user32.SendMessageW(ctl['dom_bar'], 0x0402, dom_pos, 0)  # PBM_SETPOS
        if state['tab'] == 2:
            mod_refresh()
        value = settings.get('structure_threshold')
        if isinstance(value, (int, float)) and not state['dragging']:
            if user32.SendMessageW(ctl['slider'], TBM_GETPOS, 0, 0) != int(value):
                user32.SendMessageW(ctl['slider'], TBM_SETPOS, 1, int(value))
            set_text('thresh_val', '%d%%' % int(value))
        user32.EnableWindow(ctl['slider'], bool(settings.get('structure_threshold_enabled', True)))
        gp = status.get('guard_pause') or {}
        busy = (state['capture'] or {}).get('which')
        for which, held in (('guard', gp.get('held_guard', gp.get('held'))), ('dodge', gp.get('held_dodge'))):
            set_check(which + '_on', settings.get(which + '_pause_enabled', False))
            if busy != which:
                set_text(which + '_lbl', bind_label(which, settings) +
                         ('   \u2014 holding' if held and status.get('ready') else ''))

    def pump():
        changed = False
        while True:
            try:
                record = host.events.get_nowait()
            except queue.Empty:
                break
            kind = record.get('kind')
            if kind == 'status':
                was_attached = bool((state['status'] or {}).get('attached'))
                if record.get('attached') and record.get('pid'):
                    state['game_pid'] = record.get('pid')
                    state['quit_watch'] = None
                elif was_attached and state['game_pid'] and not state['closing']:
                    # Lost the game: only a real game exit counts (not Reconnect / Pick exe).
                    state['quit_watch'] = (state['game_pid'], time.monotonic() + 8)
                    state['game_pid'] = None
                state['status'] = record
                changed = True
            elif kind == 'reply' and not record.get('ok', True):
                (state['status'] or {}).update(error=record.get('error', ''))
                changed = True
            elif kind == 'host_exit' and not state['closing']:
                state['status'] = dict(state['status'] or {}, attached=False, ready=False,
                                       error='Trainer host exited (code %s). Restart Sifu Trainer.' % record.get('code'))
                changed = True
        if changed:
            refresh()
        watch = state['quit_watch']
        if watch and not state['closing']:
            pid, deadline = watch
            if not process_alive(pid):
                state['quit_watch'] = None
                game_quit()
            elif time.monotonic() > deadline:
                state['quit_watch'] = None

    def game_quit():
        show, data = donation_on_game_quit(load_donation(DONATE_PREFS))
        save_donation(DONATE_PREFS, data)
        if show:
            user32.PostMessageW(hwnd, WM_APP_DONATE, 0, 0)

    def ask_donation(hwnd):
        if state['donate_open'] or state['closing']:
            return
        state['donate_open'] = True
        try:
            choice = donation_dialog(hwnd)
            save_donation(DONATE_PREFS, donation_after_choice(load_donation(DONATE_PREFS), choice))
        finally:
            state['donate_open'] = False

    @WNDPROC
    def wndproc(hwnd, msg, wparam, lparam):
        try:
            if msg == WM_TIMER:
                if wparam == 2:
                    capture_tick(hwnd)
                else:
                    pump()
                return 0
            if msg == WM_HOTKEY:
                toggle('deflect' if wparam == 1 else 'avoid', sound=True)
                return 0
            if msg == WM_APP_DONATE:
                ask_donation(hwnd)
                return 0
            if msg == WM_COMMAND and (wparam >> 16) == 1:  # LBN_SELCHANGE / CBN_SELCHANGE
                cid = wparam & 0xFFFF
                if cid == ID_MOD_CAT:
                    state['mod_cat'] = max(0, user32.SendMessageW(ctl['mod_cat'], CB_GETCURSEL, 0, 0))
                    state['mod_sel'] = 0
                    mod_refresh(full=True)
                elif cid == ID_MOD_LIST:
                    sel = user32.SendMessageW(ctl['mod_list'], LB_GETCURSEL, 0, 0)
                    if 0 <= sel < len(state['mod_rows']):
                        state['mod_sel'] = sel
                        mod_fill_options()
                        mod_refresh()
                elif cid == ID_MOD_OPT and state['mod_rows']:
                    index = user32.SendMessageW(ctl['mod_opt'], CB_GETCURSEL, 0, 0)
                    ri = state['mod_rows'][state['mod_sel']]
                    if index >= 0 and index != mod_current(ri)[0]:
                        mod_choose(ri, index)
                return 0
            if msg == WM_COMMAND and (wparam >> 16) == 0:  # BN_CLICKED
                cid = wparam & 0xFFFF
                if cid == ID_DEFLECT:
                    host.send('set', deflect=checked('deflect'))
                elif cid == ID_AVOID:
                    host.send('set', avoid=checked('avoid'))
                elif cid == ID_THRESH_ON:
                    on = checked('thresh_on')
                    user32.EnableWindow(ctl['slider'], on)
                    host.send('configure', structure_threshold_enabled=on)
                elif cid == ID_ATK_RESET:
                    user32.SendMessageW(ctl['atk_slider'], TBM_SETPOS, 1, 100)
                    set_text('atk_val', '1.00x')
                    host.send('configure', attack_speed=1.0)
                elif cid == ID_MOD_FORCE:
                    host.send('modifier_force', enabled=checked('mod_force'))
                elif cid == ID_MOD_RESET:
                    mod_reset_all(hwnd)
                elif cid == ID_WHIFF:
                    host.send('configure', no_whiff_slowdown=checked('whiff'))
                elif cid == ID_DEFLECT_HIT:
                    user32.EnableWindow(ctl['hit_deflect_all'], checked('hit_deflect'))
                    host.send('configure', deflect_when_hit=checked('hit_deflect'))
                elif cid == ID_DEFLECT_ALL:
                    host.send('configure', deflect_all=checked('hit_deflect_all'))
                elif cid == ID_PRAISE:
                    host.send('configure', enemy_praise=checked('praise'))
                elif cid == ID_REPLAY:
                    host.send('configure', no_replay_limit=checked('replay'))
                elif cid == ID_LOGIN:
                    host.send('configure', block_login_popup=checked('login'))
                elif cid == ID_BODIES:
                    host.send('configure', keep_dead_bodies=checked('bodies'))
                elif cid == ID_PUSH:
                    host.send('configure', push_dead_bodies=checked('push'))
                elif cid == ID_GRAB:
                    host.send('configure', grab_dodge_enabled=checked('grab'))
                elif cid == ID_THRESH_HELP:
                    pos = user32.SendMessageW(ctl['slider'], TBM_GETPOS, 0, 0)
                    user32.MessageBoxW(hwnd, threshold_help(pos, checked('thresh_on')),
                                       'What does Structure threshold do?', 0x40)  # MB_ICONINFORMATION
                elif cid == ID_GUARD_ON:
                    host.send('configure', guard_pause_enabled=checked('guard_on'))
                elif cid == ID_DODGE_ON:
                    host.send('configure', dodge_pause_enabled=checked('dodge_on'))
                elif cid in (ID_GUARD_SET, ID_DODGE_SET):
                    start_capture(hwnd, 'guard' if cid == ID_GUARD_SET else 'dodge')
                elif cid in (ID_GUARD_CLR, ID_DODGE_CLR):
                    which = 'guard' if cid == ID_GUARD_CLR else 'dodge'
                    reset = {which + '_key': BIND_DEFAULT_KEY[which], which + '_pad': 0}
                    host.send('configure', **reset)
                    if state['status'] is not None:
                        state['status']['settings'] = dict(state['status'].get('settings') or {}, **reset)
                    set_text(which + '_lbl', bind_label(which, reset))
                elif cid == ID_PICK:
                    pick_target(hwnd)
                elif cid == ID_AUTO:
                    host.send('target', game_exe='')
                elif cid == ID_RECONNECT:
                    host.send('reconnect')
                elif cid == ID_BANNER:  # STN_CLICKED on the Ko-fi banner
                    try:
                        os.startfile(DONATE_URL)
                    except OSError:
                        pass
                return 0
            if msg == 0x0138 and lparam and lparam == ctl.get('banner'):  # WM_CTLCOLORSTATIC
                gdi32.SetTextColor(wparam, 0xFFFFFF)
                gdi32.SetBkColor(wparam, BANNER_BG)
                return banner_brush
            if msg == 0x0020 and wparam and wparam == ctl.get('banner'):  # WM_SETCURSOR over the banner
                user32.SetCursor(hand_cursor)
                return 1
            if msg == WM_NOTIFY and lparam:
                hdr = ctypes.cast(lparam, ctypes.POINTER(NMHDR)).contents
                if hdr.hwndFrom == ctl.get('tabs') and hdr.code == TCN_SELCHANGE:
                    show_tab(user32.SendMessageW(ctl['tabs'], TCM_GETCURSEL, 0, 0))
                return 0
            if msg == WM_HSCROLL and lparam == ctl.get('atk_slider'):
                code = wparam & 0xFFFF
                pos = user32.SendMessageW(ctl['atk_slider'], TBM_GETPOS, 0, 0)
                set_text('atk_val', '%.2fx' % (pos / 100))
                state['atk_dragging'] = code != TB_ENDTRACK
                if code == TB_ENDTRACK:
                    host.send('configure', attack_speed=pos / 100)
                    if state['status'] is not None:
                        state['status']['settings'] = dict(state['status'].get('settings') or {}, attack_speed=pos / 100)
                return 0
            if msg == WM_HSCROLL and lparam == ctl.get('slider'):
                code = wparam & 0xFFFF
                pos = user32.SendMessageW(ctl['slider'], TBM_GETPOS, 0, 0)
                set_text('thresh_val', '%d%%' % pos)
                state['dragging'] = code not in (TB_ENDTRACK,)
                if code == TB_ENDTRACK:
                    host.send('configure', structure_threshold=int(pos))
                return 0
            if msg == WM_SIZE:
                if wparam != 1:  # not SIZE_MINIMIZED
                    relayout(hwnd, lparam & 0xFFFF, (lparam >> 16) & 0xFFFF)
                return 0
            if msg == WM_GETMINMAXINFO and state['min_track']:
                info = ctypes.cast(lparam, ctypes.POINTER(ctypes.c_long * 10)).contents
                info[6], info[7] = state['min_track']
                return 0
            if msg == WM_CLOSE:
                wp = WINDOWPLACEMENT()
                wp.length = ctypes.sizeof(WINDOWPLACEMENT)
                if user32.GetWindowPlacement(hwnd, ctypes.byref(wp)):
                    r = wp.rcNormalPosition
                    save_window_prefs(WINDOW_PREFS, (r.left, r.top, r.right, r.bottom), wp.showCmd == SW_SHOWMAXIMIZED)
                state['closing'] = True
                set_text('head', 'Restoring the game and closing…')
                set_text('detail', '')
                user32.UpdateWindow(hwnd)
                host.shutdown()
                user32.DestroyWindow(hwnd)
                return 0
            if msg == WM_DESTROY:
                user32.KillTimer(hwnd, 1)
                user32.KillTimer(hwnd, 2)
                user32.UnregisterHotKey(hwnd, 1)
                user32.UnregisterHotKey(hwnd, 2)
                user32.PostQuitMessage(0)
                return 0
        except Exception as exc:  # never let a Python error escape into Win32
            try:
                (state['status'] or {}).update(error='UI error: %s' % exc)
            except Exception:
                pass
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
    wc.lpfnWndProc = wndproc
    wc.hInstance = hinst
    wc.hCursor = user32.LoadCursorW(None, ctypes.c_void_p(32512))   # IDC_ARROW
    wc.hIcon = wc.hIconSm = user32.LoadIconW(None, ctypes.c_void_p(32512))  # IDI_APPLICATION
    wc.hbrBackground = 15 + 1                                        # COLOR_BTNFACE + 1
    wc.lpszClassName = 'SifuTrainerLite'
    if not user32.RegisterClassExW(ctypes.byref(wc)):
        raise ctypes.WinError(ctypes.get_last_error())

    style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_THICKFRAME | WS_CLIPCHILDREN
    W, H = S(BASE_W), S(BASE_H)
    rect = w.RECT(0, 0, W, H)
    user32.AdjustWindowRectEx(ctypes.byref(rect), style, False, 0)
    state['min_track'] = (rect.right - rect.left, rect.bottom - rect.top)
    hwnd = user32.CreateWindowExW(0, wc.lpszClassName, 'Sifu Trainer', style, CW_USEDEFAULT, CW_USEDEFAULT,
                                  rect.right - rect.left, rect.bottom - rect.top, None, None, hinst, None)
    if not hwnd:
        raise ctypes.WinError(ctypes.get_last_error())

    def add(key, cls, text, x, y, cw, ch, style_bits=0, cid=0, fnt=None):
        h = user32.CreateWindowExW(0, cls, text, WS_CHILD | WS_VISIBLE | style_bits, S(x), S(y), S(cw), S(ch),
                                   hwnd, w.HMENU(cid), hinst, None)
        user32.SendMessageW(h, WM_SETFONT, fnt or font, 1)
        ctl[key] = h
        state['shown'][key] = text
        return h

    add('head', 'STATIC', 'Starting trainer host…', 14, 12, 352, 20, SS_LEFT | SS_ENDELLIPSIS, fnt=bold)
    # read-only, word-wrapping text box: grows with the window, text can be selected and copied
    add('detail', 'EDIT', '', 14, 34, 352, 34, ES_MULTILINE | ES_AUTOVSCROLL | ES_READONLY)
    tabs = add('tabs', 'SysTabControl32', '', 10, 76, 360, 28, WS_TABSTOP, ID_TABS)
    for index, label in enumerate(('Assist', 'Hack', 'Modifiers', 'Extras')):
        item = TCITEMW()
        item.mask = 1  # TCIF_TEXT
        item.pszText = label
        user32.SendMessageW(tabs, TCM_INSERTITEMW, index, ctypes.addressof(item))
    add('atk_lbl', 'STATIC', 'Attack speed', 14, 112, 200, 20, SS_LEFT)
    add('atk_val', 'STATIC', '1.00x', 316, 112, 50, 20, SS_LEFT)
    atk = add('atk_slider', 'msctls_trackbar32', '', 10, 134, 300, 30, TBS_HORZ | TBS_NOTICKS | WS_TABSTOP, ID_ATK_SLIDER)
    user32.SendMessageW(atk, TBM_SETRANGE, 1, (300 << 16) | 50)
    user32.SendMessageW(atk, TBM_SETPOS, 1, 100)
    add('atk_reset', 'BUTTON', 'Reset', 316, 134, 50, 28, BS_PUSHBUTTON | WS_TABSTOP, ID_ATK_RESET)
    add('whiff', 'BUTTON', 'No slowdown when an enemy dodges my attack', 14, 178, 352, 24,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_WHIFF)
    add('hit_deflect', 'BUTTON', 'Deflect when hit (only hits that would cost me health)', 14, 204, 352, 24,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_DEFLECT_HIT)
    add('hit_deflect_all', 'BUTTON', "Also deflect attacks that normally can't be deflected", 32, 230, 334, 24,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_DEFLECT_ALL)
    user32.EnableWindow(ctl['hit_deflect_all'], False)
    add('praise', 'BUTTON', 'Enemies react when I deflect or dodge (game voice lines)', 14, 256, 352, 24,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_PRAISE)
    add('hack_note', 'EDIT', hack_note(None), 14, 288, 352, 80, ES_MULTILINE | ES_READONLY)
    add('dom_lbl', 'STATIC', 'Domination gauge', 14, 112, 200, 20, SS_LEFT, fnt=bold)
    add('dom_val', 'STATIC', '', 246, 112, 120, 20, 0x2)  # SS_RIGHT
    dom = add('dom_bar', 'msctls_progress32', '', 14, 136, 352, 22)
    user32.SendMessageW(dom, 0x0406, 0, 1000)  # PBM_SETRANGE32
    add('dom_step', 'STATIC', '', 14, 166, 352, 20, SS_LEFT)
    add('extras_note', 'EDIT', '', 14, 194, 352, 52, ES_MULTILINE | ES_READONLY)
    add('replay', 'BUTTON', 'No replay recording limit (the game stops at 10 minutes)', 14, 250, 352, 22,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_REPLAY)
    add('login', 'BUTTON', 'Block the offline sign-in popup during gameplay', 14, 274, 352, 22,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_LOGIN)
    add('bodies', 'BUTTON', "Defeated enemies' bodies don't disappear", 14, 298, 352, 22,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_BODIES)
    add('push', 'BUTTON', 'Bodies get pushed around when I walk into them', 14, 322, 352, 22,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_PUSH)
    add('opt_note', 'EDIT', '', 14, 348, 352, 52, ES_MULTILINE | ES_READONLY)
    cat = add('mod_cat', 'COMBOBOX', '', 14, 110, 170, 300, 0x0003 | 0x00200000 | WS_TABSTOP, ID_MOD_CAT)  # DROPDOWNLIST|VSCROLL
    for name in MOD_CATEGORIES:
        send_text(cat, CB_ADDSTRING, 0, name)
    user32.SendMessageW(cat, CB_SETCURSEL, 0, 0)
    add('mod_reset', 'BUTTON', 'Turn all off', 256, 109, 110, 28, BS_PUSHBUTTON | WS_TABSTOP, ID_MOD_RESET)
    add('mod_list', 'LISTBOX', '', 14, 144, 352, 150,
        0x0001 | 0x0100 | 0x00200000 | 0x00800000 | WS_TABSTOP, ID_MOD_LIST)  # NOTIFY|NOINTEGRALHEIGHT|VSCROLL|BORDER
    add('mod_force', 'BUTTON', 'Turn on right away (don\'t wait for the game\'s timing)', 14, 270, 352, 24,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_MOD_FORCE)
    add('mod_opt_lbl', 'STATIC', 'Setting:', 14, 304, 60, 20, SS_LEFT)
    add('mod_opt', 'COMBOBOX', '', 78, 300, 288, 300, 0x0003 | 0x00200000 | WS_TABSTOP, ID_MOD_OPT)
    add('mod_desc', 'EDIT', '', 14, 334, 352, 62, ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL)
    add('deflect', 'BUTTON', 'Auto deflect   (F7)', 14, 76, 340, 24, BS_AUTOCHECKBOX | WS_TABSTOP, ID_DEFLECT)
    add('avoid', 'BUTTON', 'Auto dodge   (F8)', 14, 102, 340, 24, BS_AUTOCHECKBOX | WS_TABSTOP, ID_AVOID)
    add('grab', 'BUTTON', 'Always dodge grabs (unblockable attacks)', 14, 128, 352, 24,
        BS_AUTOCHECKBOX | WS_TABSTOP, ID_GRAB)
    add('thresh_on', 'BUTTON', 'Structure threshold', 14, 136, 200, 24, BS_AUTOCHECKBOX | WS_TABSTOP, ID_THRESH_ON)
    add('thresh_help', 'BUTTON', '?', 190, 136, 24, 24, BS_PUSHBUTTON | WS_TABSTOP, ID_THRESH_HELP)
    add('thresh_val', 'STATIC', '70%', 316, 140, 50, 20, SS_LEFT)
    slider = add('slider', 'msctls_trackbar32', '', 10, 162, 300, 30, TBS_HORZ | TBS_NOTICKS | WS_TABSTOP, ID_SLIDER)
    user32.SendMessageW(slider, TBM_SETRANGE, 1, (100 << 16) | 0)
    user32.SendMessageW(slider, TBM_SETPOS, 1, 70)
    add('guard_on', 'BUTTON', 'Pause auto while holding guard', 14, 200, 352, 24, BS_AUTOCHECKBOX | WS_TABSTOP, ID_GUARD_ON)
    add('guard_lbl', 'STATIC', guard_label({}), 32, 230, 230, 20, SS_LEFT | SS_ENDELLIPSIS)
    add('guard_set', 'BUTTON', 'Set\u2026', 266, 225, 48, 28, BS_PUSHBUTTON | WS_TABSTOP, ID_GUARD_SET)
    add('guard_clr', 'BUTTON', 'Reset', 318, 225, 48, 28, BS_PUSHBUTTON | WS_TABSTOP, ID_GUARD_CLR)
    add('dodge_on', 'BUTTON', 'Pause auto while holding dodge', 14, 262, 352, 24, BS_AUTOCHECKBOX | WS_TABSTOP, ID_DODGE_ON)
    add('dodge_lbl', 'STATIC', dodge_label({}), 32, 292, 230, 20, SS_LEFT | SS_ENDELLIPSIS)
    add('dodge_set', 'BUTTON', 'Set\u2026', 266, 287, 48, 28, BS_PUSHBUTTON | WS_TABSTOP, ID_DODGE_SET)
    add('dodge_clr', 'BUTTON', 'Reset', 318, 287, 48, 28, BS_PUSHBUTTON | WS_TABSTOP, ID_DODGE_CLR)
    add('pick', 'BUTTON', 'Pick game exe\u2026', 14, 346, 118, 30, BS_PUSHBUTTON | WS_TABSTOP, ID_PICK)
    add('auto', 'BUTTON', 'Auto-detect', 138, 346, 106, 30, BS_PUSHBUTTON | WS_TABSTOP, ID_AUTO)
    add('reconnect', 'BUTTON', 'Reconnect', 250, 346, 116, 30, BS_PUSHBUTTON | WS_TABSTOP, ID_RECONNECT)
    # Ko-fi banner: plain text drawn by the trainer, opens the page only when clicked (no web content)
    add('banner', 'STATIC', '♥  Enjoying Sifu Trainer? Support it on Ko-fi', 0, BODY_H, BASE_W, BANNER_H,
        0x0100 | 0x0001 | 0x0200 | SS_ENDELLIPSIS, ID_BANNER, fnt=bold)  # SS_NOTIFY | SS_CENTER | SS_CENTERIMAGE

    ok1 = user32.RegisterHotKey(hwnd, 1, MOD_NOREPEAT, HOTKEY_DEFLECT)
    ok2 = user32.RegisterHotKey(hwnd, 2, MOD_NOREPEAT, HOTKEY_AVOID)
    if not (ok1 and ok2):
        user32.SetWindowTextW(ctl['deflect'], 'Auto deflect' + ('   (F7)' if ok1 else '   (F7 taken by another app)'))
        user32.SetWindowTextW(ctl['avoid'], 'Auto dodge' + ('   (F8)' if ok2 else '   (F8 taken by another app)'))

    show_tab(0)
    prefs = load_window_prefs(WINDOW_PREFS)
    show = SW_SHOW
    if prefs:
        wp = WINDOWPLACEMENT()
        wp.length = ctypes.sizeof(WINDOWPLACEMENT)
        wp.showCmd = 1  # SW_SHOWNORMAL; SetWindowPlacement keeps it on a visible monitor
        left, top, right, bottom = prefs['rect']
        mw, mh = state['min_track']
        wp.rcNormalPosition = w.RECT(left, top, max(right, left + mw), max(bottom, top + mh))
        user32.SetWindowPlacement(hwnd, ctypes.byref(wp))
        if prefs['maximized']:
            show = SW_SHOWMAXIMIZED
    client = w.RECT()
    user32.GetClientRect(hwnd, ctypes.byref(client))
    relayout(hwnd, client.right, client.bottom)

    user32.SetTimer(hwnd, 1, 250, None)
    user32.ShowWindow(hwnd, show)
    user32.UpdateWindow(hwnd)

    msg = w.MSG()
    while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
        if not user32.IsDialogMessageW(hwnd, ctypes.byref(msg)):
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
    gdi32.DeleteObject(font)
    gdi32.DeleteObject(bold)
    gdi32.DeleteObject(banner_brush)


if __name__ == '__main__':
    try:
        run_ui()
    except Exception as exc:
        import traceback
        try:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            (DATA_DIR / 'lite-crash.txt').write_text(traceback.format_exc(), encoding='utf-8')
        except OSError:
            pass
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, 'Sifu Trainer crashed:\n\n%s\n\nDetails: %s' %
                                             (exc, DATA_DIR / 'lite-crash.txt'), 'Sifu Trainer', 0x10)
        except Exception:
            raise
