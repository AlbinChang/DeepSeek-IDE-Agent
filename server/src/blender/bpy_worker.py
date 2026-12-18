# -*- coding: utf-8 -*-
"""bpy 常驻 Worker：从 stdin 读取 NDJSON 请求，用 Blender Python 模块（bpy）执行，
再把结果以 NDJSON 写回。协议与 server/src/blender/blenderProtocol.ts 保持一致。

请求  {"id":1,"op":"info"|"run_python"|"render"|"export_glb"|"ping"|"shutdown","payload":{...}}
响应  {"id":1,"ok":true,"result":{...}}
      {"id":1,"ok":false,"error":{"code":"BLENDER_ERROR","message":"...","detail":"..."}}
启动  {"type":"ready","protocolVersion":1,"pid":123,"runtime":"CPython 3.13.3","bpyVersion":"5.2.2"}

stdout 只承载协议：启动时先把真正的 stdout 复制成专用通道，再把 fd 1 指向 stderr，
这样 Blender C 层打印（Cycles 进度、"Saved: ..." 等）不会污染协议流。

安全说明：run_python / render / export_glb 期间启用 sys.addaudithook 钩子，拦截网络、
子进程创建与受限工作目录之外的写入。这是纵深防御，不是完整沙箱：ctypes 之外的原生代码、
解释器内部路径无法在纯 Python 层彻底封死。

本进程同一时刻只处理一条请求（主循环同步执行），因此取消只能由 Node 侧终止进程实现。
"""
from __future__ import annotations

import contextlib
import io
import json
import math
import os
import platform
import struct
import sys
import time
import traceback

PROTOCOL_VERSION = 1
MAX_MESSAGE_BYTES = 4 * 1024 * 1024
MAX_CAPTURE_CHARS = 200_000
MAX_RETURN_VALUE_CHARS = 20_000
MAX_OBJECT_NAMES = 50

CODES = {
    'unavailable': 'BLENDER_UNAVAILABLE',
    'error': 'BLENDER_ERROR',
    'invalid': 'BLENDER_INVALID_REQUEST',
    'outside': 'BLENDER_PATH_OUTSIDE_WORKDIR',
    'sandbox': 'BLENDER_SANDBOX_VIOLATION',
    'protocol': 'BLENDER_PROTOCOL_ERROR',
}

bpy = None  # 在 main() 中导入后赋值
_CAPABILITIES: dict = {}
_PROTO = None


class WorkerError(Exception):
    """带机器可读 code 的结构化错误。"""

    def __init__(self, code: str, message: str, detail: str | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail

    def payload(self) -> dict:
        data = {'code': self.code, 'message': self.message}
        if self.detail:
            data['detail'] = self.detail
        return data


class SandboxViolation(PermissionError):
    """受限执行期间触发的沙箱拦截。"""


# ---------------------------------------------------------------------------
# 协议通道
# ---------------------------------------------------------------------------

def _open_protocol_channel():
    """把真实 stdout 复制成协议专用通道，再把 fd 1 指向 stderr。"""
    try:
        sys.stdout.flush()
    except Exception:
        pass
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return os.fdopen(proto_fd, 'wb')


def _encode(message: dict) -> bytes:
    return (json.dumps(message, ensure_ascii=False, default=str) + '\n').encode('utf-8')


def send(message: dict) -> bool:
    try:
        data = _encode(message)
        if len(data) > MAX_MESSAGE_BYTES:
            return False
        _PROTO.write(data)
        _PROTO.flush()
        return True
    except (OSError, ValueError):
        # 父进程已关闭管道：没有可回包的对象，直接退出。
        os._exit(0)


def log(level: str, message: str) -> None:
    try:
        sys.stderr.write(f'[bpy-worker {level}] {message}\n')
        sys.stderr.flush()
    except (OSError, ValueError):
        pass


def respond(rid: int, ok: bool, result=None, error: dict | None = None) -> None:
    if ok:
        message = {'id': rid, 'ok': True, 'result': result}
        if len(_encode(message)) > MAX_MESSAGE_BYTES:
            message = {
                'id': rid,
                'ok': False,
                'error': WorkerError(CODES['error'], '响应超过 IPC 上限，已丢弃。').payload(),
            }
    else:
        message = {'id': rid, 'ok': False, 'error': error}
    send(message)


# ---------------------------------------------------------------------------
# 沙箱（审计钩子）
# ---------------------------------------------------------------------------

_NETWORK_EVENT_PREFIXES = (
    'socket.', 'urllib.', 'http.client.', 'ftplib.', 'smtplib.',
    'telnetlib.', 'imaplib.', 'poplib.', 'nntplib.',
)
_BLOCKED_EVENTS = frozenset({
    'subprocess.Popen', 'os.system', 'os.exec', 'os.fork', 'os.forkpty',
    'os.posix_spawn', 'os.spawn', 'os.startfile', 'os.kill',
    'ctypes.dlopen', 'ctypes.dlsym', 'webbrowser.open',
})
_FS_EVENTS = frozenset({
    'os.remove', 'os.rmdir', 'os.mkdir', 'os.rename', 'os.link', 'os.symlink',
    'os.truncate', 'os.chmod', 'os.chown', 'os.utime',
})
_WRITE_FLAGS = (
    getattr(os, 'O_WRONLY', 1) | getattr(os, 'O_RDWR', 2)
    | getattr(os, 'O_CREAT', 0x100) | getattr(os, 'O_TRUNC', 0x200)
    | getattr(os, 'O_APPEND', 0x400)
)


def _is_write(mode, flags) -> bool:
    if isinstance(mode, str) and any(ch in mode for ch in 'wax+'):
        return True
    if isinstance(flags, int) and not isinstance(flags, bool):
        return bool(flags & _WRITE_FLAGS)
    return False


class Sandbox:
    """受限执行期间生效的审计钩子。钩子一旦注册无法移除，只能用 active 开关控制。"""

    def __init__(self):
        self.active = False
        self.workdir = os.path.realpath(os.getcwd())
        self.violations = 0

    @contextlib.contextmanager
    def context(self):
        previous = self.active
        self.active = True
        try:
            yield
        finally:
            self.active = previous

    def contains(self, path) -> bool:
        if not isinstance(path, (str, bytes)):
            # fd / None：没有路径信息，无法判断，放行（写入前必然先经过带路径的 open）。
            return True
        try:
            resolved = os.path.realpath(os.path.abspath(os.fsdecode(path)))
        except (OSError, ValueError):
            return False
        root = os.path.normcase(self.workdir)
        try:
            return os.path.commonpath([os.path.normcase(resolved), root]) == root
        except ValueError:
            return False

    def _reject(self, message: str):
        self.violations += 1
        raise SandboxViolation(message)

    def audit(self, event: str, args) -> None:
        if not self.active:
            return
        if event.startswith(_NETWORK_EVENT_PREFIXES):
            self._reject(f'禁止网络访问（{event}）')
        if event in _BLOCKED_EVENTS:
            self._reject(f'禁止创建子进程或加载原生库（{event}）')
        if event == 'os.chdir':
            self._reject('禁止切换工作目录（os.chdir）')
        if event == 'open':
            path, mode, flags = (list(args) + [None, None, None])[:3]
            if _is_write(mode, flags) and not self.contains(path):
                self._reject(f'禁止写入受限工作目录之外的路径：{path!r}')
            return
        if event in _FS_EVENTS:
            for path in list(args)[:2]:
                if isinstance(path, (str, bytes)) and not self.contains(path):
                    self._reject(f'禁止修改受限工作目录之外的路径：{path!r}')


_SANDBOX = Sandbox()


# ---------------------------------------------------------------------------
# 参数校验
# ---------------------------------------------------------------------------

def _as_bool(value, default: bool, name: str) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    raise WorkerError(CODES['invalid'], f'{name} 必须是布尔值。')


def _as_number(value, default: float, name: str, low: float | None = None, high: float | None = None) -> float:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise WorkerError(CODES['invalid'], f'{name} 必须是有限数字。')
    number = float(value)
    if low is not None and number < low:
        raise WorkerError(CODES['invalid'], f'{name} 不能小于 {low}。')
    if high is not None and number > high:
        raise WorkerError(CODES['invalid'], f'{name} 不能大于 {high}。')
    return number


def _clamp_int(value, default: int, low: int, high: int, name: str) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise WorkerError(CODES['invalid'], f'{name} 必须是数字。')
    number = int(value)
    if number < low or number > high:
        raise WorkerError(CODES['invalid'], f'{name} 必须在 {low}..{high} 之间。')
    return number


def _as_vector(value, default, name: str) -> list:
    if value is None:
        return list(default)
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        raise WorkerError(CODES['invalid'], f'{name} 必须是长度为 3 的数组。')
    result = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item):
            raise WorkerError(CODES['invalid'], f'{name} 必须是有限数字数组。')
        result.append(float(item))
    return result


def _as_color(value, default, name: str) -> list:
    if value is None:
        return list(default)
    if not isinstance(value, (list, tuple)) or len(value) not in (3, 4):
        raise WorkerError(CODES['invalid'], f'{name} 必须是长度为 3 或 4 的数组。')
    color = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item):
            raise WorkerError(CODES['invalid'], f'{name} 必须是有限数字数组。')
        color.append(min(1.0, max(0.0, float(item))))
    if len(color) == 3:
        color.append(1.0)
    return color


def _truncate(text: str, limit: int) -> tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    return text[:limit] + f'\n...[已截断，共 {len(text)} 字符]', True


def _resolve_output(payload: dict, key: str) -> str:
    raw = payload.get(key)
    if not isinstance(raw, str) or not raw.strip():
        raise WorkerError(CODES['invalid'], f'{key} 必须是非空字符串。')
    candidate = os.path.abspath(os.path.join(_SANDBOX.workdir, raw.strip()))
    resolved = os.path.realpath(candidate)
    if not _SANDBOX.contains(resolved):
        raise WorkerError(CODES['outside'], f'{key} 必须位于受限工作目录内：{resolved}')
    try:
        os.makedirs(os.path.dirname(resolved), exist_ok=True)
    except OSError as error:
        raise WorkerError(CODES['error'], f'无法创建输出目录：{error}') from None
    return resolved


# ---------------------------------------------------------------------------
# 能力探测
# ---------------------------------------------------------------------------

def _probe_capabilities() -> dict:
    engines: list[str] = []
    try:
        engines = [item.identifier for item in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items]
    except Exception:
        engines = []

    scene = bpy.context.scene
    original_engine = scene.render.engine
    cycles_available = False
    try:
        scene.render.engine = 'CYCLES'
        cycles_available = True
    except Exception:
        cycles_available = False

    eevee_engine = None
    for candidate in ('BLENDER_EEVEE', 'BLENDER_EEVEE_NEXT'):
        try:
            scene.render.engine = candidate
            eevee_engine = candidate
            break
        except Exception:
            continue
    try:
        scene.render.engine = original_engine
    except Exception:
        pass

    # GPU 后端在 bpy 模块里默认未初始化（gpu.platform 会抛 SystemError）。这里只记录
    # 原因，不主动初始化：实测初始化 + EEVEE 首帧在本机要三十多秒，真正探测交给
    # info 的 probeGpu 按需触发，并缓存结果。
    gpu_info: dict = {
        'probed': False,
        'headlessGpu': None,
        'eeveeRenderable': None,
        'backend': None,
        'vendor': None,
        'renderer': None,
        'probeSeconds': None,
    }
    try:
        import gpu  # type: ignore
        gpu_info['backend'] = gpu.platform.backend_type_get()
        gpu_info['vendor'] = gpu.platform.vendor_get()
        gpu_info['renderer'] = gpu.platform.renderer_get()
    except BaseException as error:
        gpu_info['error'] = f'{type(error).__name__}: {error}'

    gltf_available = False
    try:
        gltf_available = hasattr(bpy.ops.export_scene, 'gltf')
    except Exception:
        gltf_available = False

    return {
        'bpyVersion': bpy.app.version_string,
        'pythonVersion': platform.python_version(),
        'protocolVersion': PROTOCOL_VERSION,
        'pid': os.getpid(),
        'engines': engines,
        'cyclesAvailable': cycles_available,
        'eeveeAvailable': eevee_engine is not None,
        'eeveeEngine': eevee_engine,
        'headlessGpu': gpu_info['headlessGpu'],
        'eeveeRenderable': gpu_info['eeveeRenderable'],
        'gpu': gpu_info,
        'gltfExporterAvailable': gltf_available,
        'device': 'CPU',
    }


def _probe_headless_gpu() -> dict:
    """实际尝试初始化无头 GPU 并渲染一帧 8×8 EEVEE，结果缓存到进程级能力表。"""
    info: dict = {
        'probed': True,
        'headlessGpu': False,
        'eeveeRenderable': False,
        'backend': None,
        'vendor': None,
        'renderer': None,
        'probeSeconds': None,
    }
    started = time.perf_counter()
    try:
        import gpu  # type: ignore
        if hasattr(gpu, 'init'):
            try:
                gpu.init()
            except BaseException as error:
                info['error'] = f'gpu.init 失败: {type(error).__name__}: {error}'
        try:
            info['backend'] = gpu.platform.backend_type_get()
            info['vendor'] = gpu.platform.vendor_get()
            info['renderer'] = gpu.platform.renderer_get()
            backend = str(info['backend'] or '').upper()
            info['headlessGpu'] = bool(backend) and backend not in ('UNKNOWN', 'NONE')
        except BaseException as error:
            info.setdefault('error', f'gpu.platform 失败: {type(error).__name__}: {error}')
    except BaseException as error:
        info['error'] = f'import gpu 失败: {type(error).__name__}: {error}'

    engine_id = _CAPABILITIES.get('eeveeEngine')
    if engine_id:
        scene = bpy.context.scene
        saved = (
            scene.render.engine,
            scene.render.resolution_x,
            scene.render.resolution_y,
            scene.render.resolution_percentage,
            scene.render.filepath,
        )
        try:
            scene.render.engine = engine_id
            scene.render.resolution_x = 8
            scene.render.resolution_y = 8
            scene.render.resolution_percentage = 100
            bpy.ops.render.render(write_still=False)
            info['eeveeRenderable'] = True
        except BaseException as error:
            info['eeveeError'] = f'{type(error).__name__}: {error}'[:500]
        finally:
            scene.render.engine, scene.render.resolution_x, scene.render.resolution_y, \
                scene.render.resolution_percentage, scene.render.filepath = saved
    info['probeSeconds'] = round(time.perf_counter() - started, 2)
    return info


# ---------------------------------------------------------------------------
# 场景构建
# ---------------------------------------------------------------------------

_PRIMITIVE_ADDERS = {
    'cube': lambda **kw: bpy.ops.mesh.primitive_cube_add(size=1, **kw),
    'sphere': lambda **kw: bpy.ops.mesh.primitive_uv_sphere_add(radius=0.5, segments=32, ring_count=16, **kw),
    'cylinder': lambda **kw: bpy.ops.mesh.primitive_cylinder_add(radius=0.5, depth=1, vertices=32, **kw),
    'cone': lambda **kw: bpy.ops.mesh.primitive_cone_add(radius1=0.5, depth=1, vertices=32, **kw),
    'plane': lambda **kw: bpy.ops.mesh.primitive_plane_add(size=1, **kw),
    'torus': lambda **kw: bpy.ops.mesh.primitive_torus_add(major_radius=0.5, minor_radius=0.2, **kw),
    'monkey': lambda **kw: bpy.ops.mesh.primitive_monkey_add(size=1, **kw),
}
_LIGHT_TYPES = {'sun': 'SUN', 'point': 'POINT', 'area': 'AREA', 'spot': 'SPOT'}
_LIGHT_DEFAULT_ENERGY = {'sun': 3.0, 'point': 1000.0, 'area': 300.0, 'spot': 1000.0}


def _clear_scene() -> None:
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    # 递归清理孤儿数据块（mesh/armature/action/image/node_group/hair 等），避免反复建场景
    # （尤其是带贴图、粒子头发与动作的真人角色）时内存只增不减。
    try:
        bpy.data.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)
    except Exception:
        for collection in (bpy.data.meshes, bpy.data.materials, bpy.data.lights, bpy.data.cameras,
                           bpy.data.armatures, bpy.data.actions, bpy.data.curves, bpy.data.node_groups,
                           bpy.data.images, bpy.data.textures):
            for block in list(collection):
                if block.users == 0:
                    collection.remove(block)


def _enable_nodes(block) -> None:
    """Blender 5.x 起 use_nodes 已弃用且默认启用；只有拿不到 node_tree 时才回退设置。"""
    if getattr(block, 'node_tree', None) is not None:
        return
    try:
        block.use_nodes = True
    except Exception:
        pass


def _make_material(name: str, spec: dict):
    material = bpy.data.materials.new(name)
    _enable_nodes(material)
    node_tree = getattr(material, 'node_tree', None)
    bsdf = node_tree.nodes.get('Principled BSDF') if node_tree else None
    if bsdf is None:
        return material
    inputs = bsdf.inputs
    if 'Base Color' in inputs:
        inputs['Base Color'].default_value = _as_color(spec.get('color'), (0.8, 0.8, 0.8, 1.0), 'color')
    if 'Metallic' in inputs:
        inputs['Metallic'].default_value = _as_number(spec.get('metallic'), 0.0, 'metallic', 0.0, 1.0)
    if 'Roughness' in inputs:
        inputs['Roughness'].default_value = _as_number(spec.get('roughness'), 0.5, 'roughness', 0.0, 1.0)
    if spec.get('emission') is not None:
        if 'Emission Color' in inputs:
            inputs['Emission Color'].default_value = _as_color(spec.get('emission'), (1.0, 1.0, 1.0, 1.0), 'emission')
        if 'Emission Strength' in inputs:
            inputs['Emission Strength'].default_value = _as_number(
                spec.get('emissionStrength'), 1.0, 'emissionStrength', 0.0, 1000.0)
    return material


def _add_object(scene, spec: dict, index: int) -> None:
    kind = str(spec.get('type') or '').lower()
    adder = _PRIMITIVE_ADDERS.get(kind)
    if adder is None:
        raise WorkerError(
            CODES['invalid'],
            f"objects[{index}].type 必须是 {', '.join(sorted(_PRIMITIVE_ADDERS))} 之一。",
        )
    kwargs = {
        'location': _as_vector(spec.get('location'), (0.0, 0.0, 0.0), f'objects[{index}].location'),
        'rotation': _as_vector(spec.get('rotation'), (0.0, 0.0, 0.0), f'objects[{index}].rotation'),
        'scale': _as_vector(spec.get('scale'), (1.0, 1.0, 1.0), f'objects[{index}].scale'),
    }
    adder(**kwargs)
    obj = bpy.context.view_layer.objects.active
    if obj is None:
        raise WorkerError(CODES['error'], f'创建对象失败：{kind}')
    name = spec.get('name')
    if isinstance(name, str) and name.strip():
        obj.name = name.strip()
    if obj.type == 'MESH' and obj.data is not None:
        obj.data.materials.append(_make_material(f'{obj.name}-material', spec))


def _add_light(scene, spec: dict, index: int) -> None:
    kind = str(spec.get('type') or 'point').lower()
    light_type = _LIGHT_TYPES.get(kind)
    if light_type is None:
        raise WorkerError(
            CODES['invalid'],
            f"lights[{index}].type 必须是 {', '.join(sorted(_LIGHT_TYPES))} 之一。",
        )
    name = spec.get('name') if isinstance(spec.get('name'), str) and spec['name'].strip() else f'Light-{index}'
    data = bpy.data.lights.new(name, light_type)
    data.energy = _as_number(spec.get('energy'), _LIGHT_DEFAULT_ENERGY[kind], f'lights[{index}].energy', 0.0, 1e7)
    data.color = _as_color(spec.get('color'), (1.0, 1.0, 1.0, 1.0), f'lights[{index}].color')[:3]
    obj = bpy.data.objects.new(name, data)
    scene.collection.objects.link(obj)
    obj.location = _as_vector(spec.get('location'), (3.0, -3.0, 4.0), f'lights[{index}].location')
    obj.rotation_euler = _as_vector(spec.get('rotation'), (0.6, 0.0, 0.8), f'lights[{index}].rotation')


def _apply_world(scene, world_spec) -> None:
    world = scene.world or bpy.data.worlds.new('World')
    scene.world = world
    _enable_nodes(world)
    node_tree = getattr(world, 'node_tree', None)
    background = node_tree.nodes.get('Background') if node_tree else None
    if background is None:
        return
    color = _as_color((world_spec or {}).get('color'), (0.05, 0.05, 0.05, 1.0), 'world.color')
    strength = _as_number((world_spec or {}).get('strength'), 1.0, 'world.strength', 0.0, 1000.0)
    background.inputs[0].default_value = color
    background.inputs[1].default_value = strength


def _build_scene(scene, spec: dict) -> None:
    if spec.get('clear', True):
        _clear_scene()
    objects = spec.get('objects') or []
    lights = spec.get('lights') or []
    if not isinstance(objects, list) or not isinstance(lights, list):
        raise WorkerError(CODES['invalid'], 'scene.objects 与 scene.lights 必须是数组。')
    if len(objects) > 200 or len(lights) > 50:
        raise WorkerError(CODES['invalid'], 'scene.objects 最多 200 个，scene.lights 最多 50 个。')
    for index, item in enumerate(objects):
        if not isinstance(item, dict):
            raise WorkerError(CODES['invalid'], f'objects[{index}] 必须是对象。')
        _add_object(scene, item, index)
    if not lights and not any(obj.type == 'LIGHT' for obj in scene.objects):
        # 没有灯光时默认补一盏太阳灯，避免渲染出纯黑图。
        _add_light(scene, {'type': 'sun'}, 0)
    for index, item in enumerate(lights):
        if not isinstance(item, dict):
            raise WorkerError(CODES['invalid'], f'lights[{index}] 必须是对象。')
        _add_light(scene, item, index)
    if spec.get('world') is not None or scene.world is None:
        _apply_world(scene, spec.get('world'))


def _objects_bounds(objects):
    from mathutils import Vector  # type: ignore
    try:
        bpy.context.view_layer.update()
    except Exception:
        pass
    try:
        depsgraph = bpy.context.evaluated_depsgraph_get()
    except Exception:
        depsgraph = None
    mins = [float('inf')] * 3
    maxs = [float('-inf')] * 3
    found = False
    for obj in objects:
        if obj.type != 'MESH':
            continue
        found = True
        source = obj
        if depsgraph is not None:
            try:
                source = obj.evaluated_get(depsgraph)
            except Exception:
                source = obj
        try:
            corners = source.bound_box
            matrix = source.matrix_world
        except Exception:
            corners = obj.bound_box
            matrix = obj.matrix_world
        for corner in corners:
            world = matrix @ Vector(corner)
            for axis in range(3):
                mins[axis] = min(mins[axis], world[axis])
                maxs[axis] = max(maxs[axis], world[axis])
    if not found:
        return [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]
    return mins, maxs


def _scene_bounds(scene):
    return _objects_bounds(list(scene.objects))


def _frame_camera(scene, camera_obj) -> None:
    from mathutils import Vector  # type: ignore
    mins, maxs = _scene_bounds(scene)
    center = Vector([(mins[i] + maxs[i]) / 2 for i in range(3)])
    radius = max(0.5, max(maxs[i] - mins[i] for i in range(3)) / 2)
    camera_obj.location = center + Vector((1.0, -1.0, 0.8)).normalized() * (radius * 3.2)
    direction = center - camera_obj.location
    camera_obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    camera_obj.data.lens = 50
    camera_obj.data.clip_start = 0.01
    camera_obj.data.clip_end = max(1000.0, radius * 100)


def _setup_camera(scene, spec) -> None:
    camera_obj = scene.camera
    if camera_obj is None or camera_obj.type != 'CAMERA':
        data = bpy.data.cameras.new('BlenderWorkerCamera')
        camera_obj = bpy.data.objects.new('BlenderWorkerCamera', data)
        scene.collection.objects.link(camera_obj)
        scene.camera = camera_obj
        _frame_camera(scene, camera_obj)
    if not spec:
        return
    from mathutils import Vector  # type: ignore
    if spec.get('location') is not None:
        camera_obj.location = _as_vector(spec.get('location'), (0.0, 0.0, 0.0), 'camera.location')
    if spec.get('target') is not None:
        target = Vector(_as_vector(spec.get('target'), (0.0, 0.0, 0.0), 'camera.target'))
        direction = target - camera_obj.location
        if direction.length > 1e-9:
            camera_obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    if spec.get('lens') is not None:
        camera_obj.data.lens = _as_number(spec.get('lens'), 50.0, 'camera.lens', 1.0, 1000.0)


# ---------------------------------------------------------------------------
# 操作实现
# ---------------------------------------------------------------------------

def op_ping(payload: dict) -> dict:
    return {'pong': True, 'pid': os.getpid()}


def op_info(payload: dict) -> dict:
    with _SANDBOX.context():
        if payload.get('probeGpu') and not _CAPABILITIES.get('gpu', {}).get('probed'):
            # 探测可能很慢（EEVEE 首帧）甚至在部分机器上直接崩溃进程；因此只在显式请求时做一次。
            gpu_info = _probe_headless_gpu()
            _CAPABILITIES['gpu'] = gpu_info
            _CAPABILITIES['headlessGpu'] = gpu_info['headlessGpu']
            _CAPABILITIES['eeveeRenderable'] = gpu_info['eeveeRenderable']
        return dict(_CAPABILITIES, objects=len(bpy.data.objects))


def op_run_python(payload: dict) -> dict:
    code = payload.get('code')
    if not isinstance(code, str) or not code.strip():
        raise WorkerError(CODES['invalid'], 'code 必须是非空字符串。')
    if len(code) > MAX_MESSAGE_BYTES:
        raise WorkerError(CODES['invalid'], 'code 超过长度上限。')
    namespace = {'__name__': '__blender_run_python__', 'bpy': bpy, 'result': None}
    stdout, stderr = io.StringIO(), io.StringIO()
    started = time.perf_counter()
    with _SANDBOX.context():
        previous_out, previous_err = sys.stdout, sys.stderr
        sys.stdout, sys.stderr = stdout, stderr
        try:
            exec(compile(code, '<blender_run_python>', 'exec'), namespace)
        except SandboxViolation as error:
            raise WorkerError(CODES['sandbox'], str(error), _detail(traceback.format_exc(), stderr.getvalue())) from None
        except BaseException as error:
            raise WorkerError(
                CODES['error'],
                f'{type(error).__name__}: {error}',
                _detail(traceback.format_exc(), stderr.getvalue()),
            ) from None
        finally:
            sys.stdout, sys.stderr = previous_out, previous_err

    out_text, out_truncated = _truncate(stdout.getvalue(), MAX_CAPTURE_CHARS)
    err_text, err_truncated = _truncate(stderr.getvalue(), MAX_CAPTURE_CHARS)
    return_value = None
    return_truncated = False
    if namespace.get('result') is not None:
        try:
            return_value, return_truncated = _truncate(repr(namespace['result']), MAX_RETURN_VALUE_CHARS)
        except Exception as error:
            return_value = f'<repr 失败: {type(error).__name__}: {error}>'
    scene = bpy.context.scene
    names = [f'{obj.name} ({obj.type})' for obj in list(scene.objects)[:MAX_OBJECT_NAMES]]
    return {
        'stdout': out_text,
        'stderr': err_text,
        'stdoutTruncated': out_truncated,
        'stderrTruncated': err_truncated,
        'returnValue': return_value,
        'returnValueTruncated': return_truncated,
        'objects': len(bpy.data.objects),
        'objectNames': names,
        'durationMs': int((time.perf_counter() - started) * 1000),
    }


def _detail(trace: str, captured_stderr: str) -> str:
    if captured_stderr:
        return f'{trace}\n--- stderr ---\n{captured_stderr}'
    return trace


def _read_image_size(path: str):
    try:
        image = bpy.data.images.load(path, check_existing=False)
        try:
            return int(image.size[0]), int(image.size[1])
        finally:
            bpy.data.images.remove(image)
    except Exception:
        return None


def _relative_to_workdir(path: str) -> str:
    try:
        return os.path.relpath(path, _SANDBOX.workdir).replace(os.sep, '/')
    except ValueError:
        return path.replace(os.sep, '/')


def _apply_render_settings(scene, payload: dict, width: int, height: int, samples: int,
                           engine: str, film_transparent: bool, animation: bool):
    """统一配置分辨率、引擎、采样/降噪、运动模糊与色彩管理，返回实际生效的设置快照。"""
    if engine == 'CYCLES':
        scene.render.engine = 'CYCLES'
        scene.cycles.device = 'CPU'
        scene.cycles.samples = samples
        adaptive = _as_bool(payload.get('adaptive'), True, 'adaptive')
        threshold = _as_number(payload.get('adaptiveThreshold'), 0.01, 'adaptiveThreshold', 0.0, 1.0)
        scene.cycles.use_adaptive_sampling = adaptive
        try:
            scene.cycles.adaptive_threshold = threshold
        except Exception:
            pass
        denoise = _as_bool(payload.get('denoise'), True, 'denoise')
        if denoise:
            try:
                scene.cycles.denoiser = 'OPENIMAGEDENOISE'
            except Exception:
                pass
        scene.cycles.use_denoising = denoise
        try:
            scene.cycles.use_animated_seed = bool(animation)
        except Exception:
            pass
        engine_id = 'CYCLES'
        device = 'CPU'
    else:
        engine_id = _CAPABILITIES.get('eeveeEngine')
        if not engine_id:
            raise WorkerError(CODES['unavailable'], '当前 bpy 不提供 EEVEE 引擎。')
        scene.render.engine = engine_id
        device = str(_CAPABILITIES.get('gpu', {}).get('backend') or 'UNKNOWN')
        try:
            scene.eevee.taa_render_samples = samples
        except Exception:
            pass
        adaptive = False
        denoise = False

    motion_blur = _as_bool(payload.get('motionBlur'), bool(animation), 'motionBlur')
    shutter = _as_number(payload.get('motionBlurShutter'), 0.5, 'motionBlurShutter', 0.0, 2.0)
    persistent = _as_bool(payload.get('persistentData'), bool(animation), 'persistentData')
    try:
        scene.render.use_motion_blur = motion_blur
        scene.render.motion_blur_shutter = shutter
    except Exception:
        pass
    try:
        scene.render.use_persistent_data = persistent
    except Exception:
        pass

    if payload.get('viewTransform') is not None:
        value = payload.get('viewTransform')
        if not isinstance(value, str) or not value.strip():
            raise WorkerError(CODES['invalid'], 'viewTransform 必须是非空字符串，如 AgX / Filmic / Standard。')
        try:
            scene.view_settings.view_transform = value.strip()
        except Exception as error:
            raise WorkerError(CODES['invalid'], f'viewTransform 无效：{value!r}（{error}）') from None
    if payload.get('look') is not None:
        value = payload.get('look')
        if not isinstance(value, str) or not value.strip():
            raise WorkerError(CODES['invalid'], 'look 必须是非空字符串，如 "AgX - Medium High Contrast"。')
        try:
            scene.view_settings.look = value.strip()
        except Exception as error:
            raise WorkerError(CODES['invalid'], f'look 无效：{value!r}（{error}）') from None
    if payload.get('exposure') is not None:
        scene.view_settings.exposure = _as_number(payload.get('exposure'), 0.0, 'exposure', -20.0, 20.0)

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = film_transparent
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA' if film_transparent else 'RGB'

    return {
        'engine_id': engine_id,
        'device': device,
        'denoised': bool(scene.cycles.use_denoising) if engine == 'CYCLES' else False,
        'adaptive': adaptive,
        'motionBlur': motion_blur,
        'persistentData': persistent,
        'viewTransform': str(scene.view_settings.view_transform),
        'look': str(scene.view_settings.look),
        'exposure': float(scene.view_settings.exposure),
    }


def _build_scene_and_camera(payload: dict):
    scene = bpy.context.scene
    spec = payload.get('scene')
    if spec is not None:
        if not isinstance(spec, dict):
            raise WorkerError(CODES['invalid'], 'scene 必须是对象。')
        _build_scene(scene, spec)
    if payload.get('frame') is not None:
        frame = _clamp_int(payload.get('frame'), int(scene.frame_current), -100000, 100000, 'frame')
        scene.frame_set(frame)
    camera_spec = payload.get('camera')
    if camera_spec is not None and not isinstance(camera_spec, dict):
        raise WorkerError(CODES['invalid'], 'camera 必须是对象。')
    _setup_camera(scene, camera_spec)
    return scene


def op_render(payload: dict) -> dict:
    output = _resolve_output(payload, 'outputPath')
    width = _clamp_int(payload.get('width'), 512, 1, 4096, 'width')
    height = _clamp_int(payload.get('height'), 512, 1, 4096, 'height')
    samples = _clamp_int(payload.get('samples'), 32, 1, 4096, 'samples')
    engine = str(payload.get('engine') or 'CYCLES').upper()
    if engine not in ('CYCLES', 'EEVEE'):
        raise WorkerError(CODES['invalid'], 'engine 只能是 CYCLES 或 EEVEE。')
    transparent = _as_bool(payload.get('filmTransparent'), False, 'filmTransparent')

    scene = _build_scene_and_camera(payload)
    started = time.perf_counter()
    with _SANDBOX.context():
        settings = _apply_render_settings(scene, payload, width, height, samples, engine, transparent, animation=False)
        scene.render.filepath = output
        try:
            bpy.ops.render.render(write_still=True)
        except SandboxViolation:
            raise
        except BaseException as error:
            raise WorkerError(
                CODES['error'],
                f'{engine} 渲染失败：{type(error).__name__}: {error}',
                traceback.format_exc(),
            ) from None
    duration_ms = int((time.perf_counter() - started) * 1000)

    if not os.path.isfile(output):
        raise WorkerError(CODES['error'], f'渲染结束但未找到输出文件：{output}')
    try:
        size = os.path.getsize(output)
    except OSError as error:
        raise WorkerError(CODES['error'], f'无法读取渲染输出：{error}') from None
    actual = _read_image_size(output)
    return {
        'outputPath': output,
        'bytes': size,
        'width': actual[0] if actual else width,
        'height': actual[1] if actual else height,
        'samples': samples,
        'engine': settings['engine_id'],
        'device': settings['device'],
        'durationMs': duration_ms,
        'objects': len(scene.objects),
        'frame': int(scene.frame_current),
        'denoised': settings['denoised'],
        'adaptive': settings['adaptive'],
        'motionBlur': settings['motionBlur'],
        'viewTransform': settings['viewTransform'],
        'look': settings['look'],
        'exposure': settings['exposure'],
    }


def op_render_animation(payload: dict) -> dict:
    output_dir = _resolve_output(payload, 'outputDir')
    try:
        os.makedirs(output_dir, exist_ok=True)
    except OSError as error:
        raise WorkerError(CODES['error'], f'无法创建动画输出目录：{error}') from None
    if not os.path.isdir(output_dir):
        raise WorkerError(CODES['invalid'], f'outputDir 必须是目录：{output_dir}')
    width = _clamp_int(payload.get('width'), 512, 1, 4096, 'width')
    height = _clamp_int(payload.get('height'), 512, 1, 4096, 'height')
    samples = _clamp_int(payload.get('samples'), 32, 1, 4096, 'samples')
    engine = str(payload.get('engine') or 'CYCLES').upper()
    if engine not in ('CYCLES', 'EEVEE'):
        raise WorkerError(CODES['invalid'], 'engine 只能是 CYCLES 或 EEVEE。')
    transparent = _as_bool(payload.get('filmTransparent'), False, 'filmTransparent')

    scene = _build_scene_and_camera(payload)
    frame_start = _clamp_int(payload.get('frameStart'), int(scene.frame_start), -100000, 100000, 'frameStart')
    frame_end = _clamp_int(payload.get('frameEnd'), int(scene.frame_end), -100000, 100000, 'frameEnd')
    if frame_end < frame_start:
        raise WorkerError(CODES['invalid'], f'frameEnd（{frame_end}）不能小于 frameStart（{frame_start}）。')
    frame_step = _clamp_int(payload.get('frameStep'), 1, 1, 1000, 'frameStep')
    frames = len(range(frame_start, frame_end + 1, frame_step))
    if frames > 14400:
        raise WorkerError(CODES['invalid'], f'一次最多渲染 14400 帧（当前 {frames} 帧），请分段调用。')
    default_fps = int(round((scene.render.fps or 24) / (scene.render.fps_base or 1.0)))
    fps = _clamp_int(payload.get('fps'), default_fps, 1, 120, 'fps')
    scene.render.fps = fps
    scene.render.fps_base = 1.0
    scene.frame_start = frame_start
    scene.frame_end = frame_end

    digits = max(4, len(str(max(abs(frame_start), abs(frame_end))))) + (1 if frame_start < 0 < frame_end else 0)
    frame_pattern = f'frame-%0{digits}d.png'

    def frame_path(frame: int) -> str:
        return os.path.join(output_dir, f'frame-{frame:0{digits}d}.png')

    started = time.perf_counter()
    total_bytes = 0
    rendered_paths: list[str] = []
    with _SANDBOX.context():
        settings = _apply_render_settings(scene, payload, width, height, samples, engine, transparent, animation=True)
        for index, frame in enumerate(range(frame_start, frame_end + 1, frame_step)):
            target = frame_path(frame)
            scene.frame_set(frame)
            scene.render.filepath = target
            try:
                bpy.ops.render.render(write_still=True)
            except SandboxViolation:
                raise
            except BaseException as error:
                raise WorkerError(
                    CODES['error'],
                    f'{engine} 第 {frame} 帧渲染失败（已完成 {index}/{frames} 帧）：{type(error).__name__}: {error}',
                    traceback.format_exc(),
                ) from None
            if not os.path.isfile(target):
                raise WorkerError(CODES['error'], f'第 {frame} 帧渲染结束但未找到输出文件：{target}')
            total_bytes += os.path.getsize(target)
            rendered_paths.append(target)
    duration_ms = int((time.perf_counter() - started) * 1000)

    relative_paths = [_relative_to_workdir(item) for item in rendered_paths]
    preview = relative_paths if len(relative_paths) <= 6 else relative_paths[:3] + relative_paths[-3:]
    return {
        'outputDir': output_dir,
        'framePattern': frame_pattern,
        'frameStart': frame_start,
        'frameEnd': frame_end,
        'frameStep': frame_step,
        'fps': fps,
        'frames': frames,
        'width': width,
        'height': height,
        'samples': samples,
        'engine': settings['engine_id'],
        'device': settings['device'],
        'denoise': bool(settings['denoised']),
        'adaptive': settings['adaptive'],
        'motionBlur': settings['motionBlur'],
        'durationSec': round((frame_end - frame_start + 1) / float(fps), 4),
        'durationMs': duration_ms,
        'avgFrameMs': int(round(duration_ms / max(1, frames))),
        'totalBytes': total_bytes,
        'firstFrame': relative_paths[0],
        'lastFrame': relative_paths[-1],
        'frameFiles': preview,
        'objects': len(scene.objects),
        'viewTransform': settings['viewTransform'],
        'look': settings['look'],
        'exposure': settings['exposure'],
    }


def _read_glb_summary(path: str) -> dict:
    summary = {'animations': 0, 'skins': 0, 'morphTargets': False}
    try:
        with open(path, 'rb') as handle:
            header = handle.read(12)
            if len(header) < 12:
                return summary
            magic, version, _total = struct.unpack('<4sII', header)
            if magic != b'glTF' or version != 2:
                return summary
            chunk = handle.read(8)
            if len(chunk) < 8:
                return summary
            chunk_len, chunk_type = struct.unpack('<I4s', chunk)
            if chunk_type != b'JSON':
                return summary
            document = json.loads(handle.read(chunk_len).decode('utf-8'))
        summary['animations'] = len(document.get('animations') or [])
        summary['skins'] = len(document.get('skins') or [])
        summary['morphTargets'] = any(
            bool(primitive.get('targets'))
            for mesh in (document.get('meshes') or [])
            for primitive in (mesh.get('primitives') or [])
        )
    except Exception:
        pass
    return summary


def op_export_glb(payload: dict) -> dict:
    output = _resolve_output(payload, 'outputPath')
    if not hasattr(bpy.ops.export_scene, 'gltf'):
        raise WorkerError(CODES['unavailable'], '当前 bpy 未启用 glTF 导出器（io_scene_gltf2）。')
    scene = bpy.context.scene
    selected_only = _as_bool(payload.get('selectedOnly'), False, 'selectedOnly')
    apply_modifiers = _as_bool(payload.get('applyModifiers'), True, 'applyModifiers')
    animations = _as_bool(payload.get('animations'), True, 'animations')
    skins = _as_bool(payload.get('skins'), True, 'skins')
    morph = _as_bool(payload.get('morph'), True, 'morph')
    cameras = _as_bool(payload.get('cameras'), False, 'cameras')
    lights = _as_bool(payload.get('lights'), False, 'lights')
    yup = _as_bool(payload.get('yup'), True, 'yup')
    frame_range = _as_bool(payload.get('frameRange'), False, 'frameRange')
    force_sampling = _as_bool(payload.get('forceSampling'), False, 'forceSampling')
    frame_step = _clamp_int(payload.get('frameStep'), 1, 1, 1000, 'frameStep')
    saved_range = (int(scene.frame_start), int(scene.frame_end))
    if payload.get('frameStart') is not None or payload.get('frameEnd') is not None:
        start = _clamp_int(payload.get('frameStart'), saved_range[0], -100000, 100000, 'frameStart')
        end = _clamp_int(payload.get('frameEnd'), saved_range[1], -100000, 100000, 'frameEnd')
        if end < start:
            raise WorkerError(CODES['invalid'], f'frameEnd（{end}）不能小于 frameStart（{start}）。')
        scene.frame_start = start
        scene.frame_end = end

    started = time.perf_counter()
    try:
        with _SANDBOX.context():
            try:
                bpy.ops.export_scene.gltf(
                    filepath=output,
                    export_format='GLB',
                    use_selection=selected_only,
                    export_apply=apply_modifiers,
                    export_animations=animations,
                    export_skins=skins,
                    export_morph=morph,
                    export_cameras=cameras,
                    export_lights=lights,
                    export_yup=yup,
                    export_frame_range=frame_range,
                    export_frame_step=frame_step,
                    export_force_sampling=force_sampling,
                )
            except SandboxViolation:
                raise
            except BaseException as error:
                raise WorkerError(
                    CODES['error'],
                    f'glb 导出失败：{type(error).__name__}: {error}',
                    traceback.format_exc(),
                ) from None
    finally:
        scene.frame_start, scene.frame_end = saved_range
    duration_ms = int((time.perf_counter() - started) * 1000)

    if not os.path.isfile(output):
        raise WorkerError(CODES['error'], f'导出结束但未找到输出文件：{output}')
    try:
        size = os.path.getsize(output)
    except OSError as error:
        raise WorkerError(CODES['error'], f'无法读取导出文件：{error}') from None

    triangles = 0
    meshes = 0
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for obj in scene.objects:
        if obj.type != 'MESH' or obj.data is None:
            continue
        meshes += 1
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        try:
            mesh.calc_loop_triangles()
            triangles += len(mesh.loop_triangles)
        finally:
            evaluated.to_mesh_clear()
    mins, maxs = _scene_bounds(scene)
    summary = _read_glb_summary(output)
    return {
        'outputPath': output,
        'bytes': size,
        'triangles': triangles,
        'meshes': meshes,
        'objects': len(scene.objects),
        'bbox': {'min': [round(value, 6) for value in mins], 'max': [round(value, 6) for value in maxs]},
        'durationMs': duration_ms,
        'animations': summary['animations'],
        'skins': summary['skins'],
        'morphTargets': summary['morphTargets'],
    }


_IMPORT_EXTENSIONS = {
    '.glb': 'gltf', '.gltf': 'gltf', '.fbx': 'fbx', '.obj': 'obj', '.stl': 'stl',
    '.usd': 'usd', '.usdc': 'usd', '.usda': 'usd', '.usdz': 'usd',
}
_IMPORT_FORMATS = ('gltf', 'fbx', 'obj', 'stl', 'usd')


def op_import_asset(payload: dict) -> dict:
    raw = payload.get('path')
    if not isinstance(raw, str) or not raw.strip():
        raise WorkerError(CODES['invalid'], 'path 必须是非空字符串。')
    resolved = os.path.realpath(os.path.abspath(os.path.join(_SANDBOX.workdir, raw.strip())))
    if not _SANDBOX.contains(resolved):
        raise WorkerError(CODES['outside'], f'资产路径必须位于受限工作目录内：{resolved}')
    if not os.path.isfile(resolved):
        raise WorkerError(CODES['invalid'], f'资产文件不存在：{resolved}')
    fmt = payload.get('format')
    if fmt is None:
        fmt = _IMPORT_EXTENSIONS.get(os.path.splitext(resolved)[1].lower())
    fmt = str(fmt or '').lower()
    if fmt == 'glb':
        fmt = 'gltf'
    if fmt not in _IMPORT_FORMATS:
        raise WorkerError(
            CODES['invalid'],
            f"不支持的资产格式：{fmt or '未知'}；可用格式：{', '.join(_IMPORT_FORMATS)}（对应 .glb/.gltf/.fbx/.obj/.stl/.usd）。",
        )
    name = payload.get('name')
    location = _as_vector(payload.get('location'), (0.0, 0.0, 0.0), 'location')
    rotation = _as_vector(payload.get('rotation'), (0.0, 0.0, 0.0), 'rotation')
    scale = _as_vector(payload.get('scale'), (1.0, 1.0, 1.0), 'scale')
    has_transform = any(payload.get(key) is not None for key in ('location', 'rotation', 'scale'))
    if has_transform and any(abs(value) < 1e-9 for value in scale):
        raise WorkerError(CODES['invalid'], 'scale 分量不能为 0。')

    scene = bpy.context.scene
    before_objects = {obj.name for obj in bpy.data.objects}
    before_actions = {action.name for action in bpy.data.actions}
    started = time.perf_counter()
    with _SANDBOX.context():
        try:
            if fmt == 'gltf':
                if not hasattr(bpy.ops.import_scene, 'gltf'):
                    raise WorkerError(CODES['unavailable'], '当前 bpy 未启用 glTF 导入器。')
                bpy.ops.import_scene.gltf(filepath=resolved)
            elif fmt == 'fbx':
                if not hasattr(bpy.ops.import_scene, 'fbx'):
                    raise WorkerError(CODES['unavailable'], '当前 bpy 未启用 FBX 导入器。')
                bpy.ops.import_scene.fbx(filepath=resolved)
            elif fmt == 'obj':
                if hasattr(bpy.ops.wm, 'obj_import'):
                    bpy.ops.wm.obj_import(filepath=resolved)
                else:
                    bpy.ops.import_scene.obj(filepath=resolved)
            elif fmt == 'stl':
                if hasattr(bpy.ops.wm, 'stl_import'):
                    bpy.ops.wm.stl_import(filepath=resolved)
                else:
                    bpy.ops.import_scene.stl(filepath=resolved)
            elif fmt == 'usd':
                if not hasattr(bpy.ops.wm, 'usd_import'):
                    raise WorkerError(CODES['unavailable'], '当前 bpy 未启用 USD 导入器。')
                bpy.ops.wm.usd_import(filepath=resolved)
        except (WorkerError, SandboxViolation):
            raise
        except BaseException as error:
            raise WorkerError(
                CODES['error'],
                f'{fmt} 导入失败：{type(error).__name__}: {error}',
                traceback.format_exc(),
            ) from None

    imported = [obj for obj in bpy.data.objects if obj.name not in before_objects]
    if not imported:
        raise WorkerError(CODES['error'], f'{fmt} 导入完成但没有新增对象：{_relative_to_workdir(resolved)}')

    root_name = None
    if has_transform:
        root_name = name.strip() if isinstance(name, str) and name.strip() else 'ImportedAsset'
        root = bpy.data.objects.new(root_name, None)
        scene.collection.objects.link(root)
        root.location = location
        root.rotation_euler = rotation
        root.scale = scale
        imported_set = set(imported)
        for obj in imported:
            if obj.parent is None or obj.parent not in imported_set:
                obj.parent = root
        imported.append(root)

    bpy.context.view_layer.update()
    meshes = [obj for obj in imported if obj.type == 'MESH']
    armatures = [obj for obj in imported if obj.type == 'ARMATURE']
    triangles = 0
    depsgraph = bpy.context.evaluated_depsgraph_get()
    has_skin = False
    has_morph = False
    for obj in meshes:
        if obj.data is not None and obj.data.shape_keys is not None:
            has_morph = True
        if any(modifier.type == 'ARMATURE' for modifier in obj.modifiers):
            has_skin = True
        if obj.data is None:
            continue
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        try:
            mesh.calc_loop_triangles()
            triangles += len(mesh.loop_triangles)
        finally:
            evaluated.to_mesh_clear()
    mins, maxs = _objects_bounds(meshes)
    actions = [action.name for action in bpy.data.actions if action.name not in before_actions]
    duration_ms = int((time.perf_counter() - started) * 1000)
    if len(imported) > 0 and imported[-1].type == 'EMPTY' and root_name:
        imported = imported[:-1]
    result = {
        'path': _relative_to_workdir(resolved),
        'format': fmt,
        'objects': len(imported),
        'objectNames': [f'{obj.name} ({obj.type})' for obj in imported[:MAX_OBJECT_NAMES]],
        'meshes': len(meshes),
        'armatures': len(armatures),
        'actions': actions[:MAX_OBJECT_NAMES],
        'triangles': triangles,
        'hasSkin': has_skin,
        'hasMorph': has_morph,
        'bbox': {'min': [round(value, 6) for value in mins], 'max': [round(value, 6) for value in maxs]},
        'durationMs': duration_ms,
    }
    if root_name:
        result['root'] = root_name
    return result


HANDLERS = {
    'ping': op_ping,
    'info': op_info,
    'run_python': op_run_python,
    'render': op_render,
    'render_animation': op_render_animation,
    'export_glb': op_export_glb,
    'import_asset': op_import_asset,
}


# ---------------------------------------------------------------------------
# 主循环
# ---------------------------------------------------------------------------

def handle_request(request: dict) -> None:
    rid = request.get('id')
    op = request.get('op')
    if not isinstance(rid, int) or isinstance(rid, bool) or not isinstance(op, str):
        log('warn', 'dropped request with invalid id/op')
        return
    payload = request.get('payload') or {}
    if not isinstance(payload, dict):
        respond(rid, False, error=WorkerError(CODES['invalid'], 'payload 必须是对象。').payload())
        return
    if op == 'shutdown':
        respond(rid, True, {'shutdown': True})
        try:
            _PROTO.flush()
        except (OSError, ValueError):
            pass
        # 走正常解释器退出，让 Blender 清理资源（os._exit 会留下未释放内存报告）。
        sys.exit(0)
    handler = HANDLERS.get(op)
    if handler is None:
        respond(rid, False, error=WorkerError(CODES['invalid'], f'未知操作：{op}').payload())
        return
    try:
        respond(rid, True, handler(payload))
    except WorkerError as error:
        respond(rid, False, error=error.payload())
    except SandboxViolation as error:
        respond(rid, False, error=WorkerError(CODES['sandbox'], str(error), traceback.format_exc()).payload())
    except BaseException as error:
        respond(
            rid,
            False,
            error=WorkerError(CODES['error'], f'{type(error).__name__}: {error}', traceback.format_exc()).payload(),
        )


def main() -> int:
    global bpy, _PROTO, _CAPABILITIES
    _PROTO = _open_protocol_channel()
    sys.addaudithook(_SANDBOX.audit)
    try:
        import bpy as _bpy  # type: ignore
        bpy = _bpy
    except BaseException as error:
        log('error', f'IMPORT_BPY_FAILED: {type(error).__name__}: {error}')
        log('error', traceback.format_exc())
        return 2

    _CAPABILITIES = _probe_capabilities()
    if not send({
        'type': 'ready',
        'protocolVersion': PROTOCOL_VERSION,
        'pid': os.getpid(),
        'runtime': f'CPython {platform.python_version()}',
        'bpyVersion': bpy.app.version_string,
    }):
        return 3

    while True:
        raw = sys.stdin.buffer.readline()
        if not raw:
            break
        if len(raw) > MAX_MESSAGE_BYTES:
            log('warn', 'dropped oversized IPC request')
            continue
        text = raw.decode('utf-8', 'replace').strip()
        if not text:
            continue
        try:
            request = json.loads(text)
        except ValueError as error:
            log('warn', f'dropped malformed IPC request: {error}')
            continue
        if not isinstance(request, dict):
            log('warn', 'dropped IPC request that is not an object')
            continue
        if request.get('type') == 'cancel':
            # 主循环同步执行，收到 cancel 时不会有在途请求；真正取消由 Node 侧终止进程完成。
            continue
        handle_request(request)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        os._exit(0)
