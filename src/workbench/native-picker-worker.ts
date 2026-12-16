/**
 * 方案A 的独立子进程入口：在子进程的 STA 线程里弹出 Windows 原生“选择文件夹”
 * 对话框，并把初始目录定位到宿主传来的当前工作区目录。
 *
 * 阻塞式的 IFileDialog::Show 只卡住这个子进程，宿主的事件循环照常服务；结果
 * 通过 IPC 回传：`{ kind: 'done', path }`（取消时 path 为 null）或
 * `{ kind: 'error', message }`。koffi 由父进程解析出绝对路径后通过环境变量
 * DSH_COCOS_KOFFI 传入——插件自身不声明 koffi 依赖，复用 DSH 宿主自带的那份。
 *
 * @module dsh-cocos-workbench/workbench/native-picker-worker
 */

import { createRequire } from 'node:module'

/** koffi 的模块对象（插件不依赖 koffi 的类型声明，按 any 使用）。 */
type Koffi = any

interface PickerRequest {
  readonly title?: string
  readonly initialDir?: string | null
}

/** 把标准 GUID 文本编码成 COM 期望的 16 字节小端内存布局。 */
function guidBytes(text: string): Buffer {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(text)
  if (match === null) throw new Error(`native-picker-worker: 无效的 GUID ${text}`)
  const bytes = Buffer.alloc(16)
  bytes.writeUInt32LE(parseInt(match[1] ?? '', 16), 0)
  bytes.writeUInt16LE(parseInt(match[2] ?? '', 16), 4)
  bytes.writeUInt16LE(parseInt(match[3] ?? '', 16), 6)
  Buffer.from((match[4] ?? '') + (match[5] ?? ''), 'hex').copy(bytes, 8)
  return bytes
}

const CLSID_FILE_OPEN_DIALOG = guidBytes('dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7')
const IID_IFILE_OPEN_DIALOG = guidBytes('d57c7288-d4ad-4768-be02-9d969532d960')
const IID_ISHELL_ITEM = guidBytes('43826d1e-e718-42ee-bc55-a1e261c37bfe')

const COINIT_APARTMENTTHREADED = 2
const CLSCTX_INPROC_SERVER = 1
const SIGDN_FILESYSPATH = -2147123200
/** 用户取消时 Show 的返回值（HRESULT 0x800704c7）。 */
const HRESULT_CANCELLED = -2147023673

// IFileOpenDialog 的 vtable 槽位：IUnknown 占 0-2，IModalWindow::Show 是 3，
// IFileDialog 的方法从 4 起算。SetFolder 是 12（SetDefaultFolder 11、SetFolder 12）。
const SLOT_RELEASE = 2
const SLOT_SHOW = 3
const SLOT_SET_OPTIONS = 9
const SLOT_SET_FOLDER = 12
const SLOT_SET_TITLE = 17
const SLOT_GET_RESULT = 20
const SLOT_GET_DISPLAY_NAME = 5

const FOS_PICKFOLDERS = 0x20
const FOS_FORCEFILESYSTEM = 0x40
const FOS_NOCHANGEDIR = 0x8
const FOLDER_DIALOG_OPTIONS = FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR

const DPI_AWARENESS_CONTEXTS = [-4, -3, -2]
const VK_MENU = 18
const KEYEVENTF_KEYUP = 2

/** 读出 _Out_ void ** 给出的 UTF-16 字符串地址（不依赖外部缓冲区）。 */
function readUtf16(koffi: Koffi, address: unknown, pointerSize: number): string {
  const pointer = Buffer.alloc(8)
  pointer.writeBigUInt64LE(BigInt(address as bigint | number | string))
  return koffi.decode(pointer.subarray(0, pointerSize), 'str16') as string
}

/** HRESULT 小于 0 即失败，抛错时带上十六进制 HRESULT。 */
function check(hr: number, what: string): number {
  if (hr < 0) throw new Error(`${what} failed: HRESULT 0x${(hr >>> 0).toString(16)}`)
  return hr
}

/** 在调用线程里跑完一次模态“选择文件夹”对话，返回选中的路径或取消时的 null。 */
function runFolderDialog(koffi: Koffi, title: string, initialDir: string | null): string | null {
  const ole32 = koffi.load('ole32.dll')
  const user32 = koffi.load('user32.dll')
  const shell32 = koffi.load('shell32.dll')
  const pointerSize = koffi.sizeof('void *') as number

  const coInitializeEx = ole32.func('__stdcall', 'CoInitializeEx', 'int32', ['void *', 'uint32'])
  const coUninitialize = ole32.func('__stdcall', 'CoUninitialize', 'void', [])
  const coCreateInstance = ole32.func('__stdcall', 'CoCreateInstance', 'int32', ['void *', 'void *', 'uint32', 'void *', 'void *'])
  const coTaskMemFree = ole32.func('__stdcall', 'CoTaskMemFree', 'void', ['void *'])
  const keybdEvent = user32.func('__stdcall', 'keybd_event', 'void', ['uint8', 'uint8', 'uint32', 'uintptr'])
  const shCreateItemFromParsingName = shell32.func('__stdcall', 'SHCreateItemFromParsingName', 'int32', ['str16', 'void *', 'void *', 'void *'])

  const protoShow = koffi.proto('int32 __stdcall DshDialogShow(void *self, void *owner)')
  const protoSetOptions = koffi.proto('int32 __stdcall DshDialogSetOptions(void *self, uint32 options)')
  const protoSetFolder = koffi.proto('int32 __stdcall DshDialogSetFolder(void *self, void *folder)')
  const protoSetTitle = koffi.proto('int32 __stdcall DshDialogSetTitle(void *self, str16 title)')
  const protoGetResult = koffi.proto('int32 __stdcall DshDialogGetResult(void *self, _Out_ void **item)')
  const protoGetDisplayName = koffi.proto('int32 __stdcall DshItemGetDisplayName(void *self, int32 form, _Out_ void **name)')
  const protoRelease = koffi.proto('uint32 __stdcall DshComRelease(void *self)')

  /** 把 COM 对象 self 的 vtable 槽位 slot 绑定成可直接调用的函数。 */
  const method = (self: unknown, slot: number, proto: unknown): ((...args: unknown[]) => any) => {
    const vtable = koffi.decode(self, 'void *')
    const fn = koffi.decode(vtable, slot * pointerSize, 'void *')
    return (...args: unknown[]) => koffi.call(fn, proto, self, ...args)
  }

  // 与宿主一致，做 DPI 感知的最佳努力：不支持就沿用系统默认。
  try {
    const setContext = user32.func('__stdcall', 'SetThreadDpiAwarenessContext', 'void *', ['intptr'])
    for (const context of DPI_AWARENESS_CONTEXTS) {
      if (setContext(context) !== null) break
    }
  } catch {
    // 旧系统没有这个导出，忽略即可。
  }

  check(coInitializeEx(null, COINIT_APARTMENTTHREADED), 'CoInitializeEx')
  try {
    const out = Buffer.alloc(pointerSize)
    const created = coCreateInstance(CLSID_FILE_OPEN_DIALOG, null, CLSCTX_INPROC_SERVER, IID_IFILE_OPEN_DIALOG, out)
    if (created < 0) throw new Error(`CoCreateInstance(FileOpenDialog) failed: HRESULT 0x${(created >>> 0).toString(16)}`)
    const dialog = koffi.decode(out, 'void *')
    try {
      check(method(dialog, SLOT_SET_OPTIONS, protoSetOptions)(FOLDER_DIALOG_OPTIONS), 'SetOptions')
      check(method(dialog, SLOT_SET_TITLE, protoSetTitle)(title), 'SetTitle')

      // 初始目录：SHCreateItemFromParsingName 把路径变成 IShellItem，再交给
      // IFileDialog::SetFolder。目录不存在或解析失败时不阻断对话框，只是回落到系统默认位置。
      if (initialDir !== null && initialDir.length > 0) {
        const itemOut = Buffer.alloc(pointerSize)
        const parsed = shCreateItemFromParsingName(initialDir, null, IID_ISHELL_ITEM, itemOut)
        if (parsed >= 0) {
          const item = koffi.decode(itemOut, 'void *')
          if (item !== null) {
            try {
              method(dialog, SLOT_SET_FOLDER, protoSetFolder)(item)
            } finally {
              method(item, SLOT_RELEASE, protoRelease)()
            }
          }
        }
      }

      // 后台宿主（web GUI 服务）没有前台权限：Show 前补一次 Alt 按键让对话框激活到前台。
      keybdEvent(VK_MENU, 0, 0, 0)
      keybdEvent(VK_MENU, 0, KEYEVENTF_KEYUP, 0)

      const shown = method(dialog, SLOT_SHOW, protoShow)(null) as number
      if (shown === HRESULT_CANCELLED) return null
      check(shown, 'Show')

      const itemOut = [null] as unknown[]
      const gotItem = method(dialog, SLOT_GET_RESULT, protoGetResult)(itemOut) as number
      if (gotItem < 0) throw new Error(`GetResult failed: HRESULT 0x${(gotItem >>> 0).toString(16)}`)
      const item = itemOut[0]
      try {
        const nameOut = [null] as unknown[]
        const gotName = method(item, SLOT_GET_DISPLAY_NAME, protoGetDisplayName)(SIGDN_FILESYSPATH, nameOut) as number
        if (gotName < 0) throw new Error(`GetDisplayName failed: HRESULT 0x${(gotName >>> 0).toString(16)}`)
        const path = readUtf16(koffi, nameOut[0], pointerSize)
        coTaskMemFree(nameOut[0])
        return path
      } finally {
        method(item, SLOT_RELEASE, protoRelease)()
      }
    } finally {
      method(dialog, SLOT_RELEASE, protoRelease)()
    }
  } finally {
    coUninitialize()
  }
}

const channel = process.send
if (typeof channel !== 'function') {
  throw new Error('native-picker-worker 必须作为带 IPC 通道的子进程运行')
}
const send = channel.bind(process)

/** 发送一条 IPC 消息，随后断开通道让进程自然退出。 */
function post(message: unknown): void {
  send(message, () => {
    if (process.connected) process.disconnect()
  })
}

process.on('disconnect', () => process.exit(0))

process.once('message', (raw: unknown) => {
  const request = (raw ?? {}) as PickerRequest
  try {
    const koffiPath = process.env.DSH_COCOS_KOFFI ?? ''
    if (koffiPath === '') throw new Error('未提供 DSH_COCOS_KOFFI，无法加载 koffi。')
    const koffi: Koffi = createRequire(import.meta.url)(koffiPath)
    const title = typeof request.title === 'string' && request.title.length > 0 ? request.title : '选择文件夹'
    const initialDir = typeof request.initialDir === 'string' ? request.initialDir : null
    post({ kind: 'done', path: runFolderDialog(koffi, title, initialDir) })
  } catch (error) {
    post({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
  }
})
