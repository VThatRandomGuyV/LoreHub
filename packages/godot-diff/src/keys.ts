/**
 * Godot key names, for labelling input events only (never for matching): the key code to name
 * table of Godot's `keycode_get_string`, extracted from the engine source and identical at both
 * pinned tags, 4.4-stable (4c311cbee68c0b66ff8ebb8b0defdd9979dd2a41) and 4.6.3-stable
 * (35e80b3a8822a9df9be390814b62f44c0a9c69e8): values from `enum class Key` in
 * core/os/keyboard.h, names from `_keycodes[]` in core/os/keyboard.cpp. Where the name depends on
 * the platform (Meta, Alt), the table takes the generic (Linux) one. Mouse and joypad names are
 * readable forms of the enum names in core/input/input_enums.h at the same tags.
 */

/** [code, name], ascending by code. */
const KEYS: readonly (readonly [number, string])[] = [
  [32, "Space"], [33, "Exclam"], [34, "QuoteDbl"], [35, "NumberSign"], [36, "Dollar"], [37, "Percent"],
  [38, "Ampersand"], [39, "Apostrophe"], [40, "ParenLeft"], [41, "ParenRight"], [42, "Asterisk"], [43, "Plus"],
  [44, "Comma"], [45, "Minus"], [46, "Period"], [47, "Slash"], [48, "0"], [49, "1"],
  [50, "2"], [51, "3"], [52, "4"], [53, "5"], [54, "6"], [55, "7"],
  [56, "8"], [57, "9"], [58, "Colon"], [59, "Semicolon"], [60, "Less"], [61, "Equal"],
  [62, "Greater"], [63, "Question"], [64, "At"], [65, "A"], [66, "B"], [67, "C"],
  [68, "D"], [69, "E"], [70, "F"], [71, "G"], [72, "H"], [73, "I"],
  [74, "J"], [75, "K"], [76, "L"], [77, "M"], [78, "N"], [79, "O"],
  [80, "P"], [81, "Q"], [82, "R"], [83, "S"], [84, "T"], [85, "U"],
  [86, "V"], [87, "W"], [88, "X"], [89, "Y"], [90, "Z"], [91, "BracketLeft"],
  [92, "BackSlash"], [93, "BracketRight"], [94, "AsciiCircum"], [95, "UnderScore"], [96, "QuoteLeft"], [123, "BraceLeft"],
  [124, "Bar"], [125, "BraceRight"], [126, "AsciiTilde"], [165, "Yen"], [167, "Section"], [4194305, "Escape"],
  [4194306, "Tab"], [4194307, "Backtab"], [4194308, "Backspace"], [4194309, "Enter"], [4194310, "Kp Enter"], [4194311, "Insert"],
  [4194312, "Delete"], [4194313, "Pause"], [4194314, "Print"], [4194315, "SysReq"], [4194316, "Clear"], [4194317, "Home"],
  [4194318, "End"], [4194319, "Left"], [4194320, "Up"], [4194321, "Right"], [4194322, "Down"], [4194323, "PageUp"],
  [4194324, "PageDown"], [4194325, "Shift"], [4194326, "Ctrl"], [4194327, "Meta"], [4194328, "Alt"], [4194329, "CapsLock"],
  [4194330, "NumLock"], [4194331, "ScrollLock"], [4194332, "F1"], [4194333, "F2"], [4194334, "F3"], [4194335, "F4"],
  [4194336, "F5"], [4194337, "F6"], [4194338, "F7"], [4194339, "F8"], [4194340, "F9"], [4194341, "F10"],
  [4194342, "F11"], [4194343, "F12"], [4194344, "F13"], [4194345, "F14"], [4194346, "F15"], [4194347, "F16"],
  [4194348, "F17"], [4194349, "F18"], [4194350, "F19"], [4194351, "F20"], [4194352, "F21"], [4194353, "F22"],
  [4194354, "F23"], [4194355, "F24"], [4194356, "F25"], [4194357, "F26"], [4194358, "F27"], [4194359, "F28"],
  [4194360, "F29"], [4194361, "F30"], [4194362, "F31"], [4194363, "F32"], [4194364, "F33"], [4194365, "F34"],
  [4194366, "F35"], [4194370, "Menu"], [4194371, "Hyper"], [4194373, "Help"], [4194376, "Back"], [4194377, "Forward"],
  [4194378, "Stop"], [4194379, "Refresh"], [4194380, "VolumeDown"], [4194381, "VolumeMute"], [4194382, "VolumeUp"], [4194388, "MediaPlay"],
  [4194389, "MediaStop"], [4194390, "MediaPrevious"], [4194391, "MediaNext"], [4194392, "MediaRecord"], [4194393, "HomePage"], [4194394, "Favorites"],
  [4194395, "Search"], [4194396, "StandBy"], [4194397, "OpenURL"], [4194398, "LaunchMail"], [4194399, "LaunchMedia"], [4194400, "Launch0"],
  [4194401, "Launch1"], [4194402, "Launch2"], [4194403, "Launch3"], [4194404, "Launch4"], [4194405, "Launch5"], [4194406, "Launch6"],
  [4194407, "Launch7"], [4194408, "Launch8"], [4194409, "Launch9"], [4194410, "LaunchA"], [4194411, "LaunchB"], [4194412, "LaunchC"],
  [4194413, "LaunchD"], [4194414, "LaunchE"], [4194415, "LaunchF"], [4194416, "Globe"], [4194417, "On-screen keyboard"], [4194418, "JIS Eisu"],
  [4194419, "JIS Kana"], [4194433, "Kp Multiply"], [4194434, "Kp Divide"], [4194435, "Kp Subtract"], [4194436, "Kp Period"], [4194437, "Kp Add"],
  [4194438, "Kp 0"], [4194439, "Kp 1"], [4194440, "Kp 2"], [4194441, "Kp 3"], [4194442, "Kp 4"], [4194443, "Kp 5"],
  [4194444, "Kp 6"], [4194445, "Kp 7"], [4194446, "Kp 8"], [4194447, "Kp 9"], [8388607, "Unknown"],
];

const BY_CODE: ReadonlyMap<number, string> = new Map(KEYS);

/** Godot's name for a key code, or undefined for a code it does not name. */
export const keyName = (code: number): string | undefined => BY_CODE.get(code);

/** MouseButton (input_enums.h). */
export const MOUSE_BUTTONS: Readonly<Record<number, string>> = {
  1: "left", 2: "right", 3: "middle", 4: "wheel up", 5: "wheel down", 6: "wheel left", 7: "wheel right", 8: "extra 1", 9: "extra 2",
};

/** JoyButton (input_enums.h), SDL names. */
export const JOY_BUTTONS: Readonly<Record<number, string>> = {
  0: "A", 1: "B", 2: "X", 3: "Y", 4: "Back", 5: "Guide", 6: "Start", 7: "left stick", 8: "right stick", 9: "left shoulder",
  10: "right shoulder", 11: "D-pad up", 12: "D-pad down", 13: "D-pad left", 14: "D-pad right", 15: "Misc 1",
  16: "paddle 1", 17: "paddle 2", 18: "paddle 3", 19: "paddle 4", 20: "touchpad",
};

/** JoyAxis (input_enums.h). */
export const JOY_AXES: Readonly<Record<number, string>> = {
  0: "left stick X", 1: "left stick Y", 2: "right stick X", 3: "right stick Y", 4: "left trigger", 5: "right trigger",
};
