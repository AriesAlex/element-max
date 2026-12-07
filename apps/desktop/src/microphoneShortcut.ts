/*
Copyright 2026 Element Max contributors

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import type { BrowserWindow } from "electron";
import koffi from "koffi";

const WM_INPUT = 0x00ff;
const RIDEV_INPUTSINK = 0x00000100;
const RID_INPUT = 0x10000003;
const RIM_TYPEKEYBOARD = 1;
const RI_KEY_BREAK = 1;
const RI_KEY_E0 = 2;
const RI_KEY_E1 = 4;
const MAPVK_VSC_TO_VK_EX = 3;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_PAUSE = 0x13;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;
const VK_F1 = 0x70;
const VK_SCROLL = 0x91;
const VK_LSHIFT = 0xa0;
const VK_RSHIFT = 0xa1;
const VK_LCONTROL = 0xa2;
const VK_RCONTROL = 0xa3;
const VK_LMENU = 0xa4;
const VK_RMENU = 0xa5;

const RawInputDevice = koffi.struct({
    usagePage: "uint16_t",
    usage: "uint16_t",
    flags: "uint32_t",
    target: "uintptr_t",
});
const RawInputHeader = koffi.struct({
    type: "uint32_t",
    size: "uint32_t",
    device: "uintptr_t",
    wParam: "uintptr_t",
});
const RawKeyboard = koffi.struct({
    makeCode: "uint16_t",
    flags: "uint16_t",
    reserved: "uint16_t",
    virtualKey: "uint16_t",
    message: "uint32_t",
    extraInformation: "uint32_t",
});

// The settings field records KeyboardEvent.code, so match the physical positions
// of letters and digits even when the foreground application uses another layout.
const scanCodes = new Map<string, number>();
for (const [first, row] of [
    [0x02, "1234567890"],
    [0x10, "QWERTYUIOP"],
    [0x1e, "ASDFGHJKL"],
    [0x2c, "ZXCVBNM"],
] as const) {
    Array.from(row).forEach((key, index) => scanCodes.set(key, first + index));
}

export function parseMicrophoneShortcut(accelerator: string) {
    const match = /^(?:(Ctrl)\+)?(?:(Alt)\+)?(?:(Shift)\+)?(ScrollLock|Pause|F(?:[1-9]|1\d|2[0-4])|[A-Z0-9])$/.exec(
        accelerator,
    );
    if (!match) throw new Error("Invalid microphone shortcut");
    const [, ctrl, alt, shift, key] = match;
    const scanCode = scanCodes.get(key);
    if (scanCode !== undefined && !ctrl && !alt) throw new Error("Invalid microphone shortcut");

    let virtualKey: number | undefined;
    if (key === "ScrollLock") virtualKey = VK_SCROLL;
    else if (key === "Pause") virtualKey = VK_PAUSE;
    else if (scanCode === undefined) virtualKey = VK_F1 + Number(key.slice(1)) - 1;

    return {
        accelerator,
        ctrl: !!ctrl,
        alt: !!alt,
        shift: !!shift,
        scanCode,
        virtualKey,
    };
}

type Shortcut = ReturnType<typeof parseMicrophoneShortcut>;

export class MicrophoneShortcut {
    public binding: Shortcut;

    public constructor(window: BrowserWindow, accelerator: string) {
        this.binding = parseMicrophoneShortcut(accelerator);
        const user32 = koffi.load("user32.dll");
        const registerRawInputDevices = user32.func("__stdcall", "RegisterRawInputDevices", "int", [
            koffi.pointer(RawInputDevice),
            "uint32_t",
            "uint32_t",
        ]);
        const getRawInputData = user32.func(
            "uint32_t __stdcall GetRawInputData(uintptr_t input, uint32_t command, void *data, _Inout_ uint32_t *size, uint32_t headerSize)",
        );
        const mapVirtualKey = user32.func("uint32_t __stdcall MapVirtualKeyW(uint32_t code, uint32_t mapType)");
        const getAsyncKeyState = user32.func("int16_t __stdcall GetAsyncKeyState(int virtualKey)");

        const headerSize = koffi.sizeof(RawInputHeader);
        const keyboardSize = headerSize + koffi.sizeof(RawKeyboard);
        const buffer = Buffer.alloc(headerSize + 24); // RAWINPUT also has room for a RAWMOUSE payload.
        const size = [buffer.length];
        const modifiers = new Set(
            [VK_LSHIFT, VK_RSHIFT, VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU, VK_LWIN, VK_RWIN].filter(
                (key) => getAsyncKeyState(key) < 0,
            ),
        );
        let heldBinding: Shortcut | undefined;

        const device = {
            usagePage: 1, // Generic Desktop Controls
            usage: 6, // Keyboard
            flags: RIDEV_INPUTSINK,
            target: koffi.decode(window.getNativeWindowHandle(), "uintptr_t"),
        };
        // Raw Input delivers a copy to the window in the background. Windows
        // continues its usual delivery to the application that has focus.
        if (!registerRawInputDevices(device, 1, koffi.sizeof(RawInputDevice))) {
            throw new Error("RegisterRawInputDevices failed");
        }

        window.hookWindowMessage(WM_INPUT, (_wParam, lParam) => {
            size[0] = buffer.length;
            const input = koffi.decode(lParam, "uintptr_t");
            const bytesRead = getRawInputData(input, RID_INPUT, buffer, size, headerSize);
            if (bytesRead < keyboardSize || bytesRead > buffer.length) return;
            if (buffer.readUInt32LE(0) !== RIM_TYPEKEYBOARD) return;

            const { makeCode, flags, virtualKey } = koffi.decode(buffer, headerSize, RawKeyboard);
            const released = !!(flags & RI_KEY_BREAK);
            const extended = flags & (RI_KEY_E0 | RI_KEY_E1);
            let modifier = virtualKey;
            if (virtualKey === VK_SHIFT || virtualKey === VK_CONTROL || virtualKey === VK_MENU) {
                const prefix = extended & RI_KEY_E0 ? 0xe000 : extended & RI_KEY_E1 ? 0xe100 : 0;
                modifier = mapVirtualKey(makeCode | prefix, MAPVK_VSC_TO_VK_EX);
            }
            if ((modifier >= VK_LSHIFT && modifier <= VK_RMENU) || modifier === VK_LWIN || modifier === VK_RWIN) {
                if (released) modifiers.delete(modifier);
                else modifiers.add(modifier);
                return;
            }

            const binding = this.binding;
            const matchesKey =
                binding.scanCode === undefined
                    ? virtualKey === binding.virtualKey
                    : makeCode === binding.scanCode && !extended;
            if (!matchesKey) return;
            if (released) {
                heldBinding = undefined;
                return;
            }
            if (heldBinding === binding) return;
            // Pause can send a press without a corresponding release on Windows.
            if (virtualKey !== VK_PAUSE) heldBinding = binding;

            const ctrl = modifiers.has(VK_LCONTROL) || modifiers.has(VK_RCONTROL);
            const alt = modifiers.has(VK_LMENU) || modifiers.has(VK_RMENU);
            const shift = modifiers.has(VK_LSHIFT) || modifiers.has(VK_RSHIFT);
            if (ctrl !== binding.ctrl || alt !== binding.alt || shift !== binding.shift) return;
            if (modifiers.has(VK_LWIN) || modifiers.has(VK_RWIN)) return;
            window.webContents.send("toggleMicrophone");
        });
    }
}
