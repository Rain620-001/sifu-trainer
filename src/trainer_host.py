"""Owned external host. JSON-lines control; no game launch and no game files written."""
import argparse
import ctypes
import json
import os
from pathlib import Path
import queue
import re
import sys
import threading
import time
import traceback
import frida

VERSION = '1.0.4'
parser = argparse.ArgumentParser()
parser.add_argument('--data', required=True)
parser.add_argument('--edition', choices=('Release', 'Development'), default='Development')
parser.add_argument('--fixture-pid', type=int)
parser.add_argument('--start-paused', action='store_true')
args = parser.parse_args()
data_dir = Path(args.data)
data_dir.mkdir(parents=True, exist_ok=True)
session_name = time.strftime('%Y%m%d-%H%M%S') + '-' + str(os.getpid())
event_path = data_dir / ('events-' + session_name + '.jsonl')
event_paths = [str(event_path)]
next_part_number = 1
EVENT_NAME = re.compile(r'^events-(\d{8}-\d{6}-\d+)(?:-part(\d+))?\.jsonl$')
HOST_VERSION = re.compile(r'^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$')
HOST_EVENT_KINDS = frozenset(('agent', 'connected', 'disconnected', 'error', 'native_query_audit', 'reply',
                              'settings_warning', 'started', 'status', 'stopped'))
EVENT_RETENTION_BYTES = 64 * 1024 * 1024 if args.edition == 'Release' else 256 * 1024 * 1024
EVENT_RETENTION_AGE = 14 * 24 * 60 * 60
write_lock = threading.Lock()
last_log_warning = 0.0
last_status_log = 0.0
last_status_signature = None

def next_event_path():
    global next_part_number
    result = data_dir / f'events-{session_name}-part{next_part_number}.jsonl'
    next_part_number += 1
    return result

def cleanup_event_logs():
    global event_paths
    now = time.time()
    files = []
    try:
        candidates = list(data_dir.glob('events-*.jsonl'))
    except OSError:
        candidates = []
    for path in candidates:
        if not EVENT_NAME.fullmatch(path.name):
            continue
        try:
            with path.open('r', encoding='utf-8') as source:
                first = source.readline()
            record = json.loads(first)
            if (not isinstance(record, dict) or not isinstance(record.get('kind'), str) or
                    record.get('kind') not in HOST_EVENT_KINDS or
                    not isinstance(record.get('edition'), str) or record.get('edition') != args.edition or
                    not isinstance(record.get('version'), str) or not HOST_VERSION.fullmatch(record['version'])):
                continue
            stat = path.stat()
            files.append((path, stat.st_size, stat.st_mtime))
        except (OSError, ValueError, AttributeError):
            continue
    newest = {str(item[0]) for item in sorted(files, key=lambda item: item[2], reverse=True)[:2]}
    protected = newest | {str(event_path)}
    total = sum(size for _, size, _ in files)
    for path, size, modified in sorted(files, key=lambda item: (item[2], item[0].name)):
        expired = now - modified > EVENT_RETENTION_AGE
        over_limit = total > EVENT_RETENTION_BYTES
        if (expired or over_limit) and str(path) not in protected:
            try:
                path.unlink()
                total -= size
            except OSError:
                pass
    event_paths = [value for value in event_paths if value == str(event_path) or Path(value).exists()]

def status_signature(record):
    keys = ('ready', 'attached', 'pid', 'error', 'desired', 'settings', 'down', 'compatibility')
    health = record.get('health')
    critical = {key: record.get(key) for key in keys}
    critical['health'] = {
        'current': health.get('current'),
        'down': health.get('down'),
    } if isinstance(health, dict) else health
    return json.dumps(critical, sort_keys=True, ensure_ascii=False)

def _matches_target_process(name, fixture=False):
    expected = ('SifuTrainer-Fixture.exe',) if fixture else (
        'Sifu-Win64-Shipping.exe', 'Sifu-WinGDK-Shipping.exe')
    return name.lower() in {candidate.lower() for candidate in expected}

def _normalized_executable_path(path):
    return os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(path))))

def _validate_target_executable(path, require_existing=True):
    if not isinstance(path, str) or not path.strip():
        raise ValueError('Game EXE path must be a non-empty absolute path')
    candidate = Path(path.strip())
    if not candidate.is_absolute():
        raise ValueError('Game EXE path must be absolute')
    if candidate.suffix.lower() != '.exe':
        raise ValueError('Game target must be an .exe file')
    if require_existing and not candidate.is_file():
        raise ValueError('Game EXE does not exist: ' + str(candidate))
    return str(candidate.resolve())

def _load_target_settings(path):
    if not path.exists():
        return '', False, ''
    try:
        saved = json.loads(path.read_text(encoding='utf-8'))
        if not isinstance(saved, dict):
            raise ValueError('Target settings must be a JSON object')
        if 'game_exe' not in saved:
            raise ValueError('Target settings are missing game_exe')
        value = saved['game_exe']
        target = '' if value == '' else _validate_target_executable(value, require_existing=False)
        return target, False, ''
    except Exception as exc:
        return '', True, str(exc)

def _auto_connect_allowed(start_paused, target_settings_invalid):
    return not start_paused and not target_settings_invalid

def _validate_guard_settings(values):
    result = {}
    for prefix, label in (('guard', 'Guard'), ('dodge', 'Dodge')):
        name = prefix + '_pause_enabled'
        if name in values:
            if not isinstance(values[name], bool): raise ValueError(label + ' pause enabled must be boolean')
            result[name] = values[name]
        name = prefix + '_key'
        if name in values:
            v = values[name]
            if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 255: raise ValueError(label + ' key must be 0-255')
            result[name] = v
        name = prefix + '_pad'
        if name in values:
            v = values[name]
            if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 0x3ffff: raise ValueError(label + ' pad must be an XInput mask')
            result[name] = v
    if 'grab_dodge_enabled' in values:
        if not isinstance(values['grab_dodge_enabled'], bool): raise ValueError('Grab dodge enabled must be boolean')
        result['grab_dodge_enabled'] = values['grab_dodge_enabled']
    if 'attack_speed' in values:
        v = values['attack_speed']
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0.5 <= v <= 3: raise ValueError('Attack speed must be 0.5-3')
        result['attack_speed'] = round(float(v), 2)
    if 'no_whiff_slowdown' in values:
        if not isinstance(values['no_whiff_slowdown'], bool): raise ValueError('No whiff slowdown must be boolean')
        result['no_whiff_slowdown'] = values['no_whiff_slowdown']
    for name, label in (('deflect_when_hit', 'Deflect when hit'), ('deflect_all', 'Deflect all'),
                        ('enemy_praise', 'Enemy praise'), ('no_replay_limit', 'No replay limit'),
                        ('block_login_popup', 'Block sign-in popup'),
                        ('keep_dead_bodies', 'Keep dead bodies'),
                        ('push_dead_bodies', 'Push dead bodies')):
        if name in values:
            if not isinstance(values[name], bool): raise ValueError(label + ' must be boolean')
            result[name] = values[name]
    return result

_MODIFIER_TAG = re.compile(r'^Cheat\.[A-Za-z0-9.]{1,60}$')
_MODIFIER_ARG = re.compile(r'^[A-Za-z0-9._ -]{0,64}$')


def _validate_modifier_map(values):
    """Trainer-run modifiers: {cheat tag: argument}."""
    if not isinstance(values, dict) or len(values) > 64:
        raise ValueError('Trainer modifiers must be a small tag map')
    for tag, argument in values.items():
        if not isinstance(tag, str) or not _MODIFIER_TAG.match(tag):
            raise ValueError('Modifier must be a game cheat tag')
        if not isinstance(argument, str) or not _MODIFIER_ARG.match(argument):
            raise ValueError('Invalid modifier argument')
    return dict(values)

def _validate_modifier(values):
    off = values.get('off', [])
    on = values.get('on')
    argument = values.get('argument', '')
    if not isinstance(off, list) or len(off) > 16 or not all(isinstance(t, str) and _MODIFIER_TAG.match(t) for t in off):
        raise ValueError('Modifier list must be game cheat tags')
    if on is not None and (not isinstance(on, str) or not _MODIFIER_TAG.match(on)):
        raise ValueError('Modifier must be a game cheat tag')
    if not isinstance(argument, str) or not _MODIFIER_ARG.match(argument):
        raise ValueError('Invalid modifier argument')
    return [t for t in off if t != on], on, argument

class HostDiagnosticError(RuntimeError):
    def __init__(self, code, stage, details):
        super().__init__(details)
        self.code = code
        self.stage = stage

def _frida_attach_diagnostic(exc, pid, frida_module):
    if isinstance(exc, getattr(frida_module, 'PermissionDeniedError', ())):
        return HostDiagnosticError('ACCESS_DENIED', 'frida_attach',
            'Frida attach permission denied for PID ' + str(pid) + ': ' + str(exc))
    if isinstance(exc, getattr(frida_module, 'ProcessNotFoundError', ())):
        return HostDiagnosticError('STALE_PID', 'frida_attach',
            'Process exited before Frida could attach (PID ' + str(pid) + ')')
    return None

def emit(kind, **values):
    global event_path, event_paths, last_log_warning, last_status_log, last_status_signature
    record = dict(kind=kind, time=time.strftime('%Y-%m-%dT%H:%M:%S%z'), version=VERSION, **values)
    record['edition'] = args.edition
    with write_lock:
        event_paths[:] = [value for value in event_paths if value == str(event_path) or Path(value).exists()]
        if 'log_path' in record: record['log_path'] = str(event_path)
        if 'log_paths' in record: record['log_paths'] = list(event_paths)
        persist = True
        if kind == 'status' and args.edition == 'Release':
            now = time.monotonic()
            signature = status_signature(record)
            changed = signature != last_status_signature
            persist = last_status_signature is None or changed or now-last_status_log >= 30
            last_status_signature = signature
            if persist: last_status_log = now
        if persist:
            line = json.dumps(record, ensure_ascii=False)
            try:
                if event_path.exists() and event_path.stat().st_size + len((line + '\n').encode('utf-8')) > 4 * 1024 * 1024:
                    event_path = next_event_path()
                    event_paths.append(str(event_path))
                    cleanup_event_logs()
                    if 'log_path' in record: record['log_path'] = str(event_path)
                    if 'log_paths' in record: record['log_paths'] = list(event_paths)
                    line = json.dumps(record, ensure_ascii=False)
            except OSError:
                pass
        else:
            line = json.dumps(record, ensure_ascii=False)
        log_error = None
        changed_path = False
        if persist:
            try:
                with event_path.open('a', encoding='utf-8') as out:
                    out.write(line + '\n')
            except PermissionError as exc:
                # Another process may briefly hold this JSONL without write sharing.
                # Continue this session in a new owned file instead of dropping the
                # Frida host; both paths remain visible through status/CLI.
                prior_path = event_path
                fallback = next_event_path()
                try:
                    event_path = fallback
                    event_paths.append(str(fallback))
                    cleanup_event_logs()
                    if 'log_path' in record: record['log_path'] = str(event_path)
                    if 'log_paths' in record: record['log_paths'] = list(event_paths)
                    line = json.dumps(record, ensure_ascii=False)
                    with event_path.open('a', encoding='utf-8') as out:
                        out.write(line + '\n')
                    changed_path = True
                except OSError as backup_error:
                    event_path = prior_path
                    event_paths = [value for value in event_paths if value != str(fallback)]
                    log_error = backup_error
                    if 'log_path' in values: record['log_path'] = values['log_path']
                    if 'log_paths' in values: record['log_paths'] = values['log_paths']
                    line = json.dumps(record, ensure_ascii=False)
            except OSError as exc:
                log_error = exc
        print(line, flush=True)
        if changed_path:
            print(json.dumps(dict(kind='error',error='事件日志已切换到 '+str(event_path),
                log_paths=event_paths),ensure_ascii=False),flush=True)
        if log_error is not None and time.monotonic()-last_log_warning>5:
            last_log_warning = time.monotonic()
            print(json.dumps(dict(kind='error',error='事件日志暂时无法写入：'+str(log_error)),ensure_ascii=False),flush=True)
        if kind in ('status', 'stopped'):
            try:
                temporary = data_dir / 'current.tmp'
                temporary.write_text(line, encoding='utf-8')
                os.replace(temporary, data_dir / 'current.json')
            except OSError as exc:
                if time.monotonic()-last_log_warning>5:
                    last_log_warning = time.monotonic()
                    print(json.dumps(dict(kind='error',error='状态文件暂时无法写入：'+str(exc)),ensure_ascii=False),flush=True)

commands = queue.Queue()
def read_commands():
    try:
        for line in sys.stdin:
            try: commands.put(json.loads(line))
            except Exception as exc: emit('error', error='Invalid command: ' + str(exc))
    finally: commands.put({'command': 'shutdown'})

class Host:
    def __init__(self):
        self.session = self.script = self.mutex = None
        self.pid = None
        self.desired = dict(deflect=False, avoid=False)
        self.settings_path = data_dir.parent / 'defense-settings.json'
        self.target_settings_path = data_dir.parent / 'target-settings.json'
        (self.target_executable, self.target_settings_invalid,
         target_settings_error) = _load_target_settings(self.target_settings_path)
        if self.target_settings_invalid:
            emit('settings_warning', error='TARGET_SETTINGS_INVALID: ' + target_settings_error)
        self.settings = dict(structure_threshold=70, structure_threshold_enabled=True,
                             guard_pause_enabled=False, guard_key=0x20, guard_pad=0,
                             dodge_pause_enabled=False, dodge_key=0x10, dodge_pad=0,
                             grab_dodge_enabled=False, attack_speed=1.0, no_whiff_slowdown=False,
                             deflect_when_hit=False, deflect_all=False,
                             enemy_praise=False, no_replay_limit=False, block_login_popup=False,
                             keep_dead_bodies=False, push_dead_bodies=False)
        if self.settings_path.exists():
            try:
                saved = json.loads(self.settings_path.read_text(encoding='utf-8'))
                value = saved['structure_threshold']
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 100:
                    raise ValueError('Threshold must be between 0 and 100')
                enabled = saved.get('structure_threshold_enabled', True)
                if not isinstance(enabled, bool): raise ValueError('Threshold enabled must be boolean')
                self.settings = dict(self.settings, structure_threshold=round(value), structure_threshold_enabled=enabled)
                guard = _validate_guard_settings(saved)
                self.settings.update(guard)
            except Exception as exc:
                emit('settings_warning', error=str(exc))
        # Modifiers the trainer runs itself (kept out of the game's own modifier menu and save).
        self.modifiers_path = self.settings_path.with_name('trainer-modifiers.json')
        self.modifiers = {}
        self.modifier_force = True  # apply refused modifiers on the spot while in gameplay
        self.modifier_error = ''
        if self.modifiers_path.exists():
            try:
                saved = json.loads(self.modifiers_path.read_text(encoding='utf-8'))
                if isinstance(saved, dict) and isinstance(saved.get('modifiers'), dict):
                    force = saved.get('force', True)
                    if not isinstance(force, bool): raise ValueError('force must be boolean')
                    self.modifier_force = force
                    saved = saved['modifiers']
                self.modifiers = _validate_modifier_map(saved)
            except Exception as exc:
                emit('settings_warning', error='trainer-modifiers.json: ' + str(exc))
        self.auto_connect = _auto_connect_allowed(args.start_paused, self.target_settings_invalid)
        self.error = 'Target settings are invalid; select an explicit target or reset to automatic detection' \
            if self.target_settings_invalid else ''
        self.error_code = 'TARGET_SETTINGS_INVALID' if self.target_settings_invalid else ''
        self.error_stage = 'target_settings' if self.target_settings_invalid else ''
        self.next_retry = 0
        self.last_status = {}
        self.kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        self.kernel.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_bool, ctypes.c_ulong]
        self.kernel.OpenProcess.restype = ctypes.c_void_p
        self.kernel.QueryFullProcessImageNameW.argtypes = [ctypes.c_void_p, ctypes.c_ulong,
                                                            ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_ulong)]
        self.kernel.QueryFullProcessImageNameW.restype = ctypes.c_bool
        self.kernel.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        self.kernel.CreateMutexW.restype = ctypes.c_void_p
        self.kernel.CloseHandle.argtypes = [ctypes.c_void_p]

    def message(self, message, _data):
        if message['type'] == 'send': emit('agent', payload=message['payload'])
        else: emit('error', error=message.get('stack', str(message)))

    def detached(self, reason, crash=None):
        commands.put({'command': '_detached', 'reason': str(reason), 'pid': self.pid})

    def process_executable_path(self, pid):
        # Query only candidate Sifu processes; this avoids opening unrelated processes.
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        handle = self.kernel.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            code = ctypes.get_last_error()
            if code in (6, 87):  # invalid handle / invalid parameter: process exited during enumeration
                return None
            if code == 5:
                raise HostDiagnosticError('ACCESS_DENIED', 'path_query',
                    'Windows denied image-path inspection for PID ' + str(pid))
            raise ctypes.WinError(code)
        try:
            capacity = 32768
            buffer = ctypes.create_unicode_buffer(capacity)
            length = ctypes.c_ulong(capacity)
            if not self.kernel.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(length)):
                code = ctypes.get_last_error()
                if code in (6, 87):
                    return None
                if code == 5:
                    raise HostDiagnosticError('ACCESS_DENIED', 'path_query',
                        'Windows denied image-path inspection for PID ' + str(pid))
                raise ctypes.WinError(code)
            return _normalized_executable_path(buffer.value)
        finally:
            self.kernel.CloseHandle(handle)

    def discover(self):
        processes = frida.get_local_device().enumerate_processes()
        if args.fixture_pid:
            matches = [p for p in processes if _matches_target_process(p.name, args.fixture_pid)
                       and p.pid == args.fixture_pid]
        elif self.target_executable:
            target_path = _normalized_executable_path(self.target_executable)
            target_name = Path(self.target_executable).name.casefold()
            matches = []
            denied = []
            for process in processes:
                if str(process.name).casefold() != target_name:
                    continue
                try:
                    actual_path = self.process_executable_path(process.pid)
                except HostDiagnosticError as exc:
                    if exc.code == 'ACCESS_DENIED':
                        denied.append(exc)
                        continue
                    raise
                if actual_path == target_path:
                    matches.append(process)
            if len(matches) > 1:
                raise RuntimeError('MULTIPLE_GAMES: close the extra game instance')
            if not matches and denied:
                raise denied[0]
        else:
            matches = [p for p in processes if _matches_target_process(p.name)]
        if len(matches)>1: raise RuntimeError('MULTIPLE_GAMES: close the extra game instance')
        return matches[0].pid if matches else None

    def release_mutex(self):
        if self.mutex:
            self.kernel.CloseHandle(self.mutex)
            self.mutex = None

    def connect(self):
        pid = self.discover()
        if not pid: return
        handle = self.kernel.CreateMutexW(None, False, 'Local\\NYXEON.SifuTrainer.Target.' + str(pid))
        if not handle: raise ctypes.WinError(ctypes.get_last_error())
        if ctypes.get_last_error() == 183:
            self.kernel.CloseHandle(handle)
            raise RuntimeError('ALREADY_ATTACHED: another Sifu Trainer owns this process')
        self.mutex, self.pid = handle, pid
        try:
            self.session = frida.attach(pid)
            self.session.on('detached', self.detached)
            self.script = self.session.create_script(Path(__file__).with_name('defense_agent.js').read_text(encoding='utf-8'), runtime='v8')
            self.script.on('message', self.message)
            self.script.load()
            if self.target_executable and not args.fixture_pid:
                self.last_status = self.script.exports_sync.initialize(
                    {'selected_executable_name': Path(self.target_executable).name})
            else:
                self.last_status = self.script.exports_sync.initialize()
            self.script.exports_sync.configure(self.settings)
            self.script.exports_sync.setfeatures(self.desired['deflect'], self.desired['avoid'])
            try:
                self.script.exports_sync.setmodifiers(self.modifiers, self.modifier_force)
                self.modifier_error = ''
            except Exception as exc:
                self.modifier_error = str(exc)
            self.error = ''
            self.error_code = self.error_stage = ''
            emit('connected', pid=pid)
        except Exception as exc:
            self.disconnect()
            diagnostic = _frida_attach_diagnostic(exc, pid, frida)
            if diagnostic:
                raise diagnostic from exc
            raise

    def disconnect(self):
        # A failed cleanup is retained for retry; never terminate a live game or pretend it restored.
        if self.script and self.session and not self.session.is_detached:
            result = self.script.exports_sync.cleanup()
            if not result.get('restored'): raise RuntimeError('Cleanup did not confirm restoration')
            self.script.unload()
        if self.session and not self.session.is_detached:
            self.session.off('detached', self.detached)
            self.session.detach()
        self.script = self.session = None
        self.pid = None
        self.last_status = {}
        self.release_mutex()

    def status(self):
        if self.script:
            self.last_status = self.script.exports_sync.status()
        state = dict(self.last_status)
        state.update(pid=self.pid, attached=self.script is not None, desired=self.desired,
                     settings=self.settings, target_executable=self.target_executable,
                     auto_connect=self.auto_connect, error=self.error,
                     modifier_error=self.modifier_error, trainer_modifiers=dict(self.modifiers),
                     modifier_force=self.modifier_force,
                     error_code=self.error_code, error_stage=self.error_stage,
                     log_path=str(event_path), log_paths=list(event_paths))
        state.setdefault('ready', False)
        return state

    def select_target(self, requested):
        if requested == '':
            updated_target = ''
        else:
            updated_target = _validate_target_executable(requested)
        # Validate first, then make the old target safe before committing any new selection.
        self.disconnect()
        temporary = self.target_settings_path.with_suffix('.tmp')
        temporary.write_text(json.dumps({'game_exe': updated_target}), encoding='utf-8')
        os.replace(temporary, self.target_settings_path)
        self.target_executable = updated_target
        self.target_settings_invalid = False
        self.auto_connect = True
        self.next_retry = 0
        self.error = ''
        self.error_code = self.error_stage = ''

    def _save_modifiers(self, modifiers, force):
        temporary = self.modifiers_path.with_suffix('.tmp')
        temporary.write_text(json.dumps({'force': force, 'modifiers': modifiers}), encoding='utf-8')
        os.replace(temporary, self.modifiers_path)
        self.modifiers, self.modifier_force = modifiers, force

    def command(self, command):
        action = command.get('command', 'status')
        if action == 'set':
            for key in self.desired:
                if key in command:
                    if not isinstance(command[key], bool): raise ValueError(key + ' must be boolean')
                    self.desired[key] = command[key]
            if self.script: self.script.exports_sync.setfeatures(self.desired['deflect'], self.desired['avoid'])
        elif action == 'configure':
            updated = dict(self.settings)
            guard = _validate_guard_settings(command)
            if 'structure_threshold' not in command and 'structure_threshold_enabled' not in command and not guard:
                raise ValueError('No defense setting provided')
            updated.update(guard)
            if 'structure_threshold' in command:
                value = command['structure_threshold']
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 100:
                    raise ValueError('Threshold must be between 0 and 100')
                updated['structure_threshold'] = round(value)
            if 'structure_threshold_enabled' in command:
                enabled = command['structure_threshold_enabled']
                if not isinstance(enabled, bool): raise ValueError('Threshold enabled must be boolean')
                updated['structure_threshold_enabled'] = enabled
            if self.script: self.script.exports_sync.configure(updated)
            self.settings = updated
            temporary = self.settings_path.with_suffix('.tmp')
            temporary.write_text(json.dumps(self.settings), encoding='utf-8')
            os.replace(temporary, self.settings_path)
        elif action == 'modifier':
            # Reported on the Modifiers tab only; a refused modifier change is not a connection error.
            try:
                off, on, argument = _validate_modifier(command)
                updated = {tag: arg for tag, arg in self.modifiers.items() if tag not in off and tag != on}
                if on: updated[on] = argument
                self._save_modifiers(_validate_modifier_map(updated), self.modifier_force)
                self.modifier_error = ''
                if self.script: self.script.exports_sync.setmodifiers(self.modifiers, self.modifier_force)
            except Exception as exc:
                self.modifier_error = str(exc)
        elif action == 'modifier_force':
            try:
                enabled = command.get('enabled')
                if not isinstance(enabled, bool): raise ValueError('enabled must be boolean')
                self._save_modifiers(self.modifiers, enabled)
                self.modifier_error = ''
                if self.script: self.script.exports_sync.setmodifiers(self.modifiers, self.modifier_force)
            except Exception as exc:
                self.modifier_error = str(exc)
        elif action == 'modifier_clear_game':
            # Turns off modifiers that are on in the game's own menu (saved in the game profile).
            try:
                tags = command.get('tags')
                if not isinstance(tags, list) or len(tags) > 128 or \
                        not all(isinstance(t, str) and _MODIFIER_TAG.match(t) for t in tags):
                    raise ValueError('Modifier list must be game cheat tags')
                if not self.script: raise RuntimeError('Connect to Sifu first')
                self.script.exports_sync.cleargamemodifiers(tags)
                self.modifier_error = ''
            except Exception as exc:
                self.modifier_error = str(exc)
        elif action == 'target':
            self.select_target(command.get('game_exe', ''))
        elif action in ('connect', 'reload', 'reconnect'):
            self.auto_connect = _auto_connect_allowed(False, self.target_settings_invalid)
            self.disconnect()
            self.next_retry = 0
            if not self.target_settings_invalid:
                self.error = ''
                self.error_code = self.error_stage = ''
        elif action == 'audit':
            if not self.script: raise RuntimeError('Native agent is not connected')
            result = self.script.exports_sync.audit()
            emit('native_query_audit', result=result)
        elif action in ('stop', 'disconnect'):
            self.auto_connect = False
            self.desired = dict(deflect=False, avoid=False)
            self.disconnect()
        elif action == '_detached':
            if self.pid == command.get('pid'):
                self.script = self.session = None
                self.pid = None
                self.last_status = {}
                self.release_mutex()
                emit('disconnected', reason=command.get('reason'))
        elif action == 'shutdown':
            self.auto_connect = False
            self.disconnect()
            return False
        elif action != 'status': raise ValueError('Unknown command: ' + action)
        return True

host = Host()
cleanup_event_logs()
threading.Thread(target=read_commands, daemon=True).start()
emit('started', host_pid=os.getpid(), log_path=str(event_path))
running = True
try:
    while running:
        try: command = commands.get(timeout=0.5)
        except queue.Empty: command = None
        try:
            if command:
                running = host.command(command)
                if command.get('id') is not None:
                    emit('reply', id=command['id'], ok=True, status=host.status())
            if running and host.auto_connect and not host.session and time.monotonic() >= host.next_retry:
                host.next_retry = time.monotonic() + 3
                host.connect()
            if running: emit('status', **host.status())
        except Exception as exc:
            host.error = str(exc)
            host.error_code = getattr(exc, 'code', '')
            host.error_stage = getattr(exc, 'stage', '')
            emit('error', error=host.error, error_code=host.error_code, error_stage=host.error_stage)
            if command and command.get('id') is not None: emit('reply', id=command['id'], ok=False, error=host.error)
            if host.session and host.session.is_detached:
                host.script = host.session = None
                host.pid = None
                host.last_status = {}
                host.release_mutex()
            emit('status', **dict(host.last_status, pid=host.pid, attached=host.script is not None,
                 ready=False, desired=host.desired, error=host.error, auto_connect=host.auto_connect,
                 target_executable=host.target_executable,
                 error_code=host.error_code, error_stage=host.error_stage,
                 log_path=str(event_path), log_paths=list(event_paths)))
finally:
    host.disconnect()
    emit('stopped', restored=True, attached=False, ready=False)
