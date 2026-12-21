// updraft-helper: the native half of Updraft.
//
//   updraft-helper serve   JSON-lines RPC on stdin/stdout: mouse, keyboard, apps,
//                           permissions, plus events (user took over, Esc Esc).
//   updraft-helper listen  On-device speech recognition, streamed as JSON lines.
//
// Every event Updraft posts is tagged with MAGIC in eventSourceUserData, so the
// event tap can tell Claude's input apart from the person's own mouse and keys.

import AppKit
import ApplicationServices
import AVFoundation
import CoreBluetooth
import CoreGraphics
import CoreImage
import Foundation
import Network
import Speech

let MAGIC: Int64 = 0x5550_4452  // "UPDR"

// MARK: - Output

let outQueue = DispatchQueue(label: "updraft.out")

func emit(_ obj: [String: Any]) {
  outQueue.async {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  }
}

// MARK: - Key codes (ANSI layout)

let keyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "equal": 24, "9": 25, "7": 26, "-": 27, "minus": 27,
  "8": 28, "0": 29, "]": 30, "bracketright": 30, "o": 31, "u": 32, "[": 33, "bracketleft": 33,
  "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "apostrophe": 39, "k": 40, ";": 41,
  "semicolon": 41, "\\": 42, "backslash": 42, ",": 43, "comma": 43, "/": 44, "slash": 44,
  "n": 45, "m": 46, ".": 47, "period": 47, "`": 50, "grave": 50, "quoteleft": 50,
  "return": 36, "enter": 36, "kp_enter": 76, "tab": 48, "space": 49, " ": 49,
  "backspace": 51, "delete": 117, "forwarddelete": 117, "escape": 53, "esc": 53,
  "left": 123, "right": 124, "down": 125, "up": 126,
  "home": 115, "end": 119, "page_up": 116, "pageup": 116, "prior": 116,
  "page_down": 121, "pagedown": 121, "next": 121,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
  "f9": 101, "f10": 109, "f11": 103, "f12": 111, "f13": 105, "f14": 107, "f15": 113,
  "capslock": 57, "caps_lock": 57,
]

// xdotool-style names map to the codes above; "BackSpace" -> backspace and so on.
func keyCode(for raw: String) -> CGKeyCode? {
  let k = raw.lowercased()
  if let c = keyCodes[k] { return c }
  let aliases: [String: String] = [
    "backspace": "backspace", "back_space": "backspace", "del": "delete",
    "arrowleft": "left", "arrowright": "right", "arrowup": "up", "arrowdown": "down",
    "pgup": "page_up", "pgdn": "page_down", "ret": "return", "spacebar": "space",
  ]
  if let a = aliases[k], let c = keyCodes[a] { return c }
  return nil
}

struct Modifiers {
  var flags: CGEventFlags = []
  var keys: [CGKeyCode] = []
}

func parseModifiers(_ names: [String]) throws -> Modifiers {
  var m = Modifiers()
  for raw in names {
    switch raw.lowercased() {
    case "": continue
    case "shift": m.flags.insert(.maskShift); m.keys.append(56)
    case "ctrl", "control": m.flags.insert(.maskControl); m.keys.append(59)
    case "alt", "option", "opt": m.flags.insert(.maskAlternate); m.keys.append(58)
    case "cmd", "command", "super", "meta", "win", "windows":
      m.flags.insert(.maskCommand); m.keys.append(55)
    case "fn": m.flags.insert(.maskSecondaryFn)
    default: throw HelperError.bad("Unknown modifier: \(raw)")
    }
  }
  return m
}

enum HelperError: Error { case bad(String) }

// MARK: - Event posting

let source = CGEventSource(stateID: .combinedSessionState)

// Everything Updraft posted in the last half second. Events posted at the HID level
// come back through the window server, which can drop the MAGIC tag, so the event
// tap also matches incoming events against this list before calling them yours.
struct Posted { let kind: Int; let point: CGPoint; let code: Int64; let at: TimeInterval }
let postedLock = NSLock()
var posted: [Posted] = []
var lastOwnPoint = CGPoint(x: -1e6, y: -1e6)
var lastOwnAt: TimeInterval = 0

func kindOf(_ t: CGEventType) -> Int {
  switch t {
  case .keyDown, .keyUp, .flagsChanged: return 1
  case .scrollWheel: return 2
  case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp: return 3
  default: return 0 // moves and drags
  }
}

func post(_ e: CGEvent?) {
  guard let e = e else { return }
  e.setIntegerValueField(.eventSourceUserData, value: MAGIC)
  let now = ProcessInfo.processInfo.systemUptime
  let rec = Posted(kind: kindOf(e.type), point: e.location, code: e.getIntegerValueField(.keyboardEventKeycode), at: now)
  postedLock.lock()
  posted.append(rec)
  posted.removeAll { now - $0.at > 0.6 }
  if rec.kind != 1 { lastOwnPoint = rec.point; lastOwnAt = now }
  postedLock.unlock()
  e.post(tap: .cghidEventTap)
}

// True when an event the tap sees is one Updraft just posted, tagged or not.
func isOwn(_ type: CGEventType, _ e: CGEvent) -> Bool {
  if e.getIntegerValueField(.eventSourceUserData) == MAGIC { return true }
  let now = ProcessInfo.processInfo.systemUptime
  let kind = kindOf(type)
  let code = e.getIntegerValueField(.keyboardEventKeycode)
  let p = e.location
  postedLock.lock()
  defer { postedLock.unlock() }
  for r in posted.reversed() where now - r.at < 0.6 && r.kind == kind {
    if kind == 1 { if r.code == code { return true } }
    else if kind == 2 { return true }
    else if hypot(r.point.x - p.x, r.point.y - p.y) < 4 { return true }
  }
  // The cursor settling where Updraft just put it.
  if kind == 0 && now - lastOwnAt < 0.3 && hypot(lastOwnPoint.x - p.x, lastOwnPoint.y - p.y) < 6 { return true }
  return false
}

func currentPoint() -> CGPoint {
  return CGEvent(source: nil)?.location ?? .zero
}

var leftDown = false

func moveTo(_ p: CGPoint, duration: Double) {
  let start = currentPoint()
  let type: CGEventType = leftDown ? .leftMouseDragged : .mouseMoved
  if duration > 0.01 {
    let steps = max(6, Int(duration * 90))
    for i in 1...steps {
      let t = Double(i) / Double(steps)
      let e = 1 - pow(1 - t, 3)  // ease out cubic
      let q = CGPoint(x: start.x + (p.x - start.x) * e, y: start.y + (p.y - start.y) * e)
      post(CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: q, mouseButton: .left))
      usleep(useconds_t(duration / Double(steps) * 1_000_000))
    }
  } else {
    post(CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: .left))
  }
}

func buttonTypes(_ b: String) -> (CGEventType, CGEventType, CGMouseButton) {
  switch b {
  case "right": return (.rightMouseDown, .rightMouseUp, .right)
  case "middle": return (.otherMouseDown, .otherMouseUp, .center)
  default: return (.leftMouseDown, .leftMouseUp, .left)
  }
}

func pressModifiers(_ m: Modifiers, down: Bool) {
  var flags: CGEventFlags = []
  let keys = down ? m.keys : m.keys.reversed()
  for k in keys {
    if down {
      switch k {
      case 56: flags.insert(.maskShift)
      case 59: flags.insert(.maskControl)
      case 58: flags.insert(.maskAlternate)
      case 55: flags.insert(.maskCommand)
      default: break
      }
    }
    let e = CGEvent(keyboardEventSource: source, virtualKey: k, keyDown: down)
    e?.flags = down ? flags : []
    post(e)
  }
}

func click(at p: CGPoint, button: String, count: Int, mods: Modifiers) {
  let (downT, upT, btn) = buttonTypes(button)
  pressModifiers(mods, down: true)
  for i in 1...max(1, count) {
    let d = CGEvent(mouseEventSource: source, mouseType: downT, mouseCursorPosition: p, mouseButton: btn)
    d?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
    d?.flags = mods.flags
    post(d)
    let u = CGEvent(mouseEventSource: source, mouseType: upT, mouseCursorPosition: p, mouseButton: btn)
    u?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
    u?.flags = mods.flags
    post(u)
    if i < count { usleep(35_000) }
  }
  pressModifiers(mods, down: false)
}

func pressKey(_ combo: String, repeatCount: Int, holdSeconds: Double = 0) throws {
  // "cmd+shift+t", "Return", "ctrl+a". A literal "+" key is written as "plus".
  var parts = combo.split(separator: "+", omittingEmptySubsequences: false).map { String($0) }
  if combo.hasSuffix("++") { parts = Array(parts.dropLast(2)) + ["="] }  // "cmd++" means cmd+= on US keyboards
  guard let keyName = parts.last, !keyName.isEmpty else { throw HelperError.bad("Empty key: \(combo)") }
  let mods = try parseModifiers(Array(parts.dropLast()))
  var name = keyName
  var flags = mods.flags
  if name.lowercased() == "plus" { name = "="; flags.insert(.maskShift) }
  // A bare uppercase letter or a shifted symbol types the shifted character.
  if name.count == 1, let ch = name.first, ch.isUppercase { name = name.lowercased(); flags.insert(.maskShift) }
  guard let code = keyCode(for: name) else {
    if name.count == 1 && mods.keys.isEmpty {  // a symbol not on the map: type it literally
      typeText(name); return
    }
    throw HelperError.bad("Unknown key: \(keyName)")
  }
  for _ in 0..<max(1, repeatCount) {
    pressModifiers(mods, down: true)
    let d = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)
    d?.flags = flags
    post(d)
    if holdSeconds > 0 { usleep(useconds_t(min(holdSeconds, 300) * 1_000_000)) }
    let u = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    u?.flags = flags
    post(u)
    pressModifiers(mods, down: false)
    if repeatCount > 1 { usleep(12_000) }
  }
}

func typeText(_ text: String, charDelay: useconds_t = 4_000) {
  for ch in text {
    if ch == "\n" || ch == "\r" { try? pressKey("Return", repeatCount: 1); continue }
    if ch == "\t" { try? pressKey("Tab", repeatCount: 1); continue }
    let utf16 = Array(String(ch).utf16)
    let d = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
    d?.flags = []
    d?.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
    post(d)
    let u = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
    u?.flags = []
    u?.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
    post(u)
    usleep(charDelay)
  }
}

func scroll(at p: CGPoint?, direction: String, amount: Int, mods: Modifiers) {
  if let p = p { moveTo(p, duration: 0) }
  pressModifiers(mods, down: true)
  var dy: Int32 = 0, dx: Int32 = 0
  switch direction {
  case "up": dy = 3
  case "down": dy = -3
  case "left": dx = 3
  case "right": dx = -3
  default: break
  }
  for _ in 0..<max(1, min(amount, 50)) {
    let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
    e?.flags = mods.flags
    post(e)
    usleep(10_000)
  }
  pressModifiers(mods, down: false)
}

// MARK: - Secrets to keep out of screenshots

// Apps whose windows are blanked out entirely while Claude looks at the screen.
let privateApps: [String: String] = [
  "com.1password.1password": "1Password", "com.agilebits.onepassword7": "1Password",
  "com.bitwarden.desktop": "Bitwarden", "com.apple.keychainaccess": "Keychain Access",
  "com.apple.Passwords": "Passwords", "com.lastpass.LastPass": "LastPass",
  "com.dashlane.dashlanephonefinal": "Dashlane", "in.sinew.Enpass-Desktop": "Enpass",
  "org.keepassxc.keepassxc": "KeePassXC", "com.apple.SecurityAgent": "a password prompt",
]
var manualAXSet = Set<pid_t>()

func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}

func axElement(_ v: CFTypeRef?) -> AXUIElement? {
  guard let v = v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}

func axFrame(_ el: AXUIElement) -> [String: Double]? {
  guard let pv = axAttr(el, kAXPositionAttribute), let sv = axAttr(el, kAXSizeAttribute),
        CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID() else { return nil }
  var p = CGPoint.zero, s = CGSize.zero
  guard AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s),
        s.width.isFinite, s.height.isFinite, s.width > 0, s.height > 0 else { return nil }
  return ["x": p.x, "y": p.y, "w": s.width, "h": s.height]
}

func isSecureField(_ el: AXUIElement) -> Bool {
  let role = axAttr(el, kAXRoleAttribute) as? String
  let subrole = axAttr(el, kAXSubroleAttribute) as? String
  return subrole == "AXSecureTextField" || role == "AXSecureTextField"
}

func secureRects() -> [String: Any] {
  var rects: [[String: Double]] = []
  let deadline = Date().addingTimeInterval(0.15)
  // The focused element anywhere on screen first: it covers prompts in other processes.
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 0.08)
  if let focused = axElement(axAttr(system, kAXFocusedUIElementAttribute)), isSecureField(focused),
     let r = axFrame(focused) { rects.append(r) }

  guard let app = NSWorkspace.shared.frontmostApplication else { return ["rects": rects] }
  let pid = app.processIdentifier
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 0.05)

  if let id = app.bundleIdentifier, let name = privateApps[id] {
    let windows = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    for w in windows { if let r = axFrame(w) { rects.append(r) } }
    return ["rects": rects, "private": name]
  }
  // Electron and Chromium apps only expose their web content to Accessibility on request.
  if !manualAXSet.contains(pid) {
    AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    manualAXSet.insert(pid)
  }
  // Best effort: other password fields in the focused window, within a budget.
  guard let window = axElement(axAttr(axApp, kAXFocusedWindowAttribute)) else { return ["rects": rects] }
  var queue: [AXUIElement] = [window]
  var visited = 0
  while !queue.isEmpty && visited < 1500 && Date() < deadline {
    let el = queue.removeFirst()
    visited += 1
    if isSecureField(el), let r = axFrame(el) { rects.append(r); continue }
    if let kids = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] { queue.append(contentsOf: kids) }
  }
  return ["rects": rects]
}

// MARK: - Commands

func point(_ a: [String: Any], _ xk: String = "x", _ yk: String = "y") -> CGPoint? {
  guard let x = a[xk] as? Double, let y = a[yk] as? Double else { return nil }
  return CGPoint(x: x, y: y)
}

func mods(_ a: [String: Any]) throws -> Modifiers {
  let names = (a["mods"] as? [String]) ?? []
  return try parseModifiers(names)
}

func frontmostInfo() -> [String: Any] {
  guard let app = NSWorkspace.shared.frontmostApplication else { return [:] }
  return ["pid": Int(app.processIdentifier), "name": app.localizedName ?? "", "bundleId": app.bundleIdentifier ?? ""]
}

func handle(_ a: [String: Any]) throws -> [String: Any] {
  let cmd = a["cmd"] as? String ?? ""
  let duration = (a["duration"] as? Double) ?? 0
  switch cmd {
  case "ping":
    return ["pong": true]
  case "selftest":
    // Moves the pointer in a small circle and back, plus a harmless Shift tap, then
    // reports how the event tap classified what it saw.
    guard tap != nil else { return ["tap": false] }
    let start = currentPoint()
    DispatchQueue.main.sync { testSeen = 0; testTagged = 0; testEchoes = 0; testUser = 0; testing = true }
    for i in 0..<36 {
      let a = Double(i) / 36 * 2 * Double.pi
      post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                   mouseCursorPosition: CGPoint(x: start.x + 30 * cos(a), y: start.y + 30 * sin(a)), mouseButton: .left))
      usleep(10_000)
    }
    post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left))
    try? pressKey("F13", repeatCount: 1)  // a key no app uses
    usleep(600_000)
    var res: [String: Any] = [:]
    DispatchQueue.main.sync {
      testing = false
      res = ["tap": true, "seen": testSeen, "tagged": testTagged, "echoes": testEchoes, "countedAsUser": testUser]
    }
    return res
  case "permissions":
    return ["accessibility": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess()]
  case "request_accessibility":
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    return ["accessibility": AXIsProcessTrustedWithOptions(opts)]
  case "request_screen":
    return ["screen": CGRequestScreenCaptureAccess()]
  case "cursor":
    let p = currentPoint()
    return ["x": p.x, "y": p.y]
  case "move":
    guard let p = point(a) else { throw HelperError.bad("move needs x, y") }
    moveTo(p, duration: duration)
    return [:]
  case "click":
    let p = point(a) ?? currentPoint()
    if point(a) != nil { moveTo(p, duration: duration) }
    click(at: p, button: a["button"] as? String ?? "left", count: a["count"] as? Int ?? 1, mods: try mods(a))
    return [:]
  case "down", "up":
    let p = currentPoint()
    let (downT, upT, btn) = buttonTypes(a["button"] as? String ?? "left")
    post(CGEvent(mouseEventSource: source, mouseType: cmd == "down" ? downT : upT, mouseCursorPosition: p, mouseButton: btn))
    if btn == .left { leftDown = (cmd == "down") }
    return [:]
  case "drag":
    guard let from = point(a, "x1", "y1"), let to = point(a, "x2", "y2") else { throw HelperError.bad("drag needs x1 y1 x2 y2") }
    let m = try mods(a)
    moveTo(from, duration: duration)
    pressModifiers(m, down: true)
    let d = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: from, mouseButton: .left)
    d?.flags = m.flags
    post(d)
    leftDown = true
    usleep(60_000)
    moveTo(to, duration: max(duration, 0.25))
    usleep(60_000)
    let u = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: to, mouseButton: .left)
    u?.flags = m.flags
    post(u)
    leftDown = false
    pressModifiers(m, down: false)
    return [:]
  case "scroll":
    scroll(at: point(a), direction: a["direction"] as? String ?? "down", amount: a["amount"] as? Int ?? 3, mods: try mods(a))
    return [:]
  case "type":
    typeText(a["text"] as? String ?? "", charDelay: useconds_t((a["charDelayMs"] as? Double ?? 4) * 1000))
    return [:]
  case "key":
    try pressKey(a["combo"] as? String ?? "", repeatCount: a["repeat"] as? Int ?? 1)
    return [:]
  case "hold_key":
    try pressKey(a["combo"] as? String ?? "", repeatCount: 1, holdSeconds: duration)
    return [:]
  case "frontmost":
    return frontmostInfo()
  case "secure_rects":
    return AXIsProcessTrusted() ? secureRects() : ["rects": [], "error": "no accessibility"]
  case "activate":
    guard let pid = a["pid"] as? Int, let app = NSRunningApplication(processIdentifier: pid_t(pid)) else {
      throw HelperError.bad("No app with that pid")
    }
    var ok = false
    DispatchQueue.main.sync { ok = app.activate(options: [.activateIgnoringOtherApps]) }
    return ["ok": ok]
  case "qr":
    // A QR code as a PNG, for the Connect iPhone window.
    guard let text = a["text"] as? String, let data = text.data(using: .utf8),
          let filter = CIFilter(name: "CIQRCodeGenerator") else { throw HelperError.bad("qr needs text") }
    filter.setValue(data, forKey: "inputMessage")
    filter.setValue("M", forKey: "inputCorrectionLevel")
    guard let img = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 12, y: 12)),
          let cg = CIContext().createCGImage(img, from: img.extent) else { throw HelperError.bad("qr failed") }
    let rep = NSBitmapImageRep(cgImage: cg)
    guard let png = rep.representation(using: .png, properties: [:]) else { throw HelperError.bad("qr failed") }
    return ["png": png.base64EncodedString()]
  case "ble_start":
    guard let port = a["port"] as? Int else { throw HelperError.bad("ble_start needs port") }
    let name = (a["name"] as? String) ?? "Updraft"
    DispatchQueue.main.async { ble.start(port: port, name: name) }
    return [:]
  case "ble_stop":
    DispatchQueue.main.async { ble.stop() }
    return [:]
  case "bridge_selftest":
    // Relays a local TCP connection exactly like a Bluetooth channel, for tests.
    guard let port = a["port"] as? Int, let framePort = a["framePort"] as? Int else { throw HelperError.bad("needs port and framePort") }
    var i: InputStream?, o: OutputStream?
    Stream.getStreamsToHost(withName: "127.0.0.1", port: framePort, inputStream: &i, outputStream: &o)
    guard let i, let o else { throw HelperError.bad("could not connect") }
    DispatchQueue.main.async { ble.port = port; ble.attach(input: i, output: o, keep: nil) }
    return [:]
  default:
    throw HelperError.bad("Unknown command: \(cmd)")
  }
}

// MARK: - Watching the person's own input

var lastMouseEmit = Date.distantPast
var lastKeyEmit = Date.distantPast
var tap: CFMachPort?
// A takeover is a deliberate move (about 20 points within 0.6 s), or a real click
// or scroll. A hand resting on the trackpad doesn't count.
var moveAnchor: CGPoint? = nil
var moveAnchorAt = Date.distantPast
// Self-test counters.
var testing = false
var testSeen = 0, testTagged = 0, testEchoes = 0, testUser = 0

func startEventTap() {
  let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .leftMouseDragged, .scrollWheel, .keyDown]
  var mask: CGEventMask = 0
  for t in types { mask |= (1 << CGEventMask(t.rawValue)) }
  let callback: CGEventTapCallBack = { _, type, event, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }
      return Unmanaged.passUnretained(event)
    }
    if testing {
      testSeen += 1
      if event.getIntegerValueField(.eventSourceUserData) == MAGIC { testTagged += 1 }
      else if isOwn(type, event) { testEchoes += 1 }
    }
    if isOwn(type, event) { return Unmanaged.passUnretained(event) }
    if testing { testUser += 1 }
    let now = Date()
    if type == .keyDown {
      let code = event.getIntegerValueField(.keyboardEventKeycode)
      if code == 53 {
        emit(["event": "esc"])
      } else if now.timeIntervalSince(lastKeyEmit) > 0.25 {
        lastKeyEmit = now
        emit(["event": "user_key"])
      }
      return Unmanaged.passUnretained(event)
    }
    let p = event.location
    var deliberate = type == .leftMouseDown || type == .rightMouseDown || type == .scrollWheel
    if !deliberate {
      if let a = moveAnchor, now.timeIntervalSince(moveAnchorAt) < 0.6 {
        deliberate = hypot(p.x - a.x, p.y - a.y) >= 20
      } else {
        moveAnchor = p
        moveAnchorAt = now
      }
    }
    if deliberate && now.timeIntervalSince(lastMouseEmit) > 0.15 {
      lastMouseEmit = now
      moveAnchor = nil
      emit(["event": "user_mouse", "x": p.x, "y": p.y])
    }
    return Unmanaged.passUnretained(event)
  }
  tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                          eventsOfInterest: mask, callback: callback, userInfo: nil)
  if tap == nil {
    // A listen-only tap for keys needs Input Monitoring; fall back to mouse only.
    var mouseMask: CGEventMask = 0
    for t in types where t != .keyDown { mouseMask |= (1 << CGEventMask(t.rawValue)) }
    tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                            eventsOfInterest: mouseMask, callback: callback, userInfo: nil)
    emit(["event": "tap", "ok": tap != nil, "keys": false])
  } else {
    emit(["event": "tap", "ok": true, "keys": true])
  }
  if let t = tap {
    let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
    CGEvent.tapEnable(tap: t, enable: true)
  }
}

func watchApps() {
  NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
  ) { note in
    guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
    emit(["event": "app_activated", "pid": Int(app.processIdentifier), "name": app.localizedName ?? "",
          "bundleId": app.bundleIdentifier ?? ""])
  }
}

func serve() {
  let work = DispatchQueue(label: "updraft.work")
  DispatchQueue.global().async {
    while let line = readLine(strippingNewline: true) {
      guard let data = line.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
      let id = obj["id"] ?? NSNull()
      work.async {
        do {
          var res = try handle(obj)
          res["id"] = id
          res["ok"] = res["ok"] ?? true
          emit(res)
        } catch HelperError.bad(let msg) {
          emit(["id": id, "ok": false, "error": msg])
        } catch {
          emit(["id": id, "ok": false, "error": "\(error)"])
        }
      }
    }
    exit(0)  // stdin closed: the app quit
  }
  if AXIsProcessTrusted() { startEventTap() } else { emit(["event": "tap", "ok": false, "keys": false]) }
  watchApps()
  emit(["event": "ready", "frontmost": frontmostInfo()])
  NSApplication.shared.setActivationPolicy(.prohibited)
  RunLoop.main.run()
}

// MARK: - Speech

final class Listener {
  let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
  let engine = AVAudioEngine()
  var request: SFSpeechAudioBufferRecognitionRequest?
  var task: SFSpeechRecognitionTask?
  var lastText = ""
  var lastChange = Date()
  var timer: Timer?

  func start() {
    SFSpeechRecognizer.requestAuthorization { status in
      guard status == .authorized else {
        emit(["event": "error", "error": "Speech recognition is not allowed. Turn it on in System Settings > Privacy & Security > Speech Recognition."])
        exit(2)
      }
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        guard granted else {
          emit(["event": "error", "error": "Microphone access is not allowed. Turn it on in System Settings > Privacy & Security > Microphone."])
          exit(3)
        }
        DispatchQueue.main.async { self.begin() }
      }
    }
  }

  func begin() {
    guard let recognizer = recognizer, recognizer.isAvailable else {
      emit(["event": "error", "error": "Speech recognition is not available right now."])
      exit(4)
    }
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      self.request?.append(buffer)
      if let ch = buffer.floatChannelData?[0] {
        let n = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0..<n { sum += ch[i] * ch[i] }
        let rms = sqrt(sum / Float(max(n, 1)))
        emit(["event": "level", "rms": Double(rms)])
      }
    }
    engine.prepare()
    do { try engine.start() } catch {
      emit(["event": "error", "error": "Could not start the microphone: \(error.localizedDescription)"])
      exit(5)
    }
    newRequest()
    emit(["event": "listening", "onDevice": recognizer.supportsOnDeviceRecognition])
    timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in self.checkSilence() }
  }

  func newRequest() {
    task?.cancel()
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if recognizer?.supportsOnDeviceRecognition == true { req.requiresOnDeviceRecognition = true }
    request = req
    lastText = ""
    task = recognizer?.recognitionTask(with: req) { result, error in
      if let result = result {
        let text = result.bestTranscription.formattedString
        if text != self.lastText {
          self.lastText = text
          self.lastChange = Date()
          emit(["event": "partial", "text": text])
        }
      }
      if error != nil && self.lastText.isEmpty {
        // Recognition sessions time out after about a minute of silence: start another.
        DispatchQueue.main.async { self.newRequest() }
      }
    }
  }

  func checkSilence() {
    // A pause of 1.1 s after speech ends the utterance; listening goes on for the next one.
    if !lastText.isEmpty && Date().timeIntervalSince(lastChange) > 1.1 {
      emit(["event": "final", "text": lastText])
      request?.endAudio()
      newRequest()
    }
  }
}

let listener = Listener()

func listen() {
  DispatchQueue.global().async {
    while let line = readLine() { if line.contains("stop") { break } }
    exit(0)
  }
  listener.start()
  NSApplication.shared.setActivationPolicy(.prohibited)
  RunLoop.main.run()
}

// MARK: - Bluetooth link to the iPhone app
//
// Updraft advertises a Bluetooth LE service. The iPhone app reads the L2CAP channel
// number from it and opens an encrypted L2CAP channel (iOS asks to pair the first
// time). Each channel is relayed to Updraft's phone server on localhost, so pairing
// codes, tokens and approvals work exactly as they do over Wi-Fi.
//
// Frames on the channel: 1 byte type (1 text JSON, 2 JPEG frame, 3 close),
// 4 bytes big-endian length, then the payload.

let bleServiceUUID = CBUUID(string: "6B1E4C9A-2D7F-4E8B-9C1A-5F3D2E7B8A10")
let blePSMUUID = CBUUID(string: "6B1E4C9A-2D7F-4E8B-9C1A-5F3D2E7B8A11")

final class FrameBridge: NSObject, StreamDelegate {
  let input: InputStream
  let output: OutputStream
  let port: Int
  let keep: AnyObject?          // the L2CAP channel; the streams die with it
  let onEnd: (FrameBridge) -> Void
  var ws: NWConnection?
  var inBuf = Data()
  var outBuf = Data()
  var waitingFrame: Data?       // newest video frame, sent when the link has room
  var ended = false
  var wsReady = false
  var early: [Data] = []        // messages from the phone before the relay is up

  init(input: InputStream, output: OutputStream, port: Int, keep: AnyObject?, onEnd: @escaping (FrameBridge) -> Void) {
    self.input = input; self.output = output; self.port = port; self.keep = keep; self.onEnd = onEnd
  }

  func start() {
    for s in [input as Stream, output as Stream] {
      s.delegate = self
      s.schedule(in: .main, forMode: .default)
      s.open()
    }
    let params = NWParameters.tcp
    let opts = NWProtocolWebSocket.Options()
    opts.autoReplyPing = true
    opts.maximumMessageSize = 16 << 20
    params.defaultProtocolStack.applicationProtocols.insert(opts, at: 0)
    let c = NWConnection(to: .url(URL(string: "ws://127.0.0.1:\(port)/")!), using: params)
    ws = c
    c.stateUpdateHandler = { [weak self] st in
      guard let self else { return }
      switch st {
      case .ready:
        self.wsReady = true
        for m in self.early { self.wsSend(m) }
        self.early = []
        self.receive()
      case .failed, .cancelled: self.end()
      default: break
      }
    }
    c.start(queue: .main)
  }

  func wsSend(_ data: Data) {
    let meta = NWProtocolWebSocket.Metadata(opcode: .text)
    ws?.send(content: data, contentContext: NWConnection.ContentContext(identifier: "m", metadata: [meta]), isComplete: true, completion: .contentProcessed { _ in })
  }

  func receive() {
    ws?.receiveMessage { [weak self] data, ctx, _, error in
      guard let self, !self.ended else { return }
      if error != nil { self.end(); return }
      if let data, let meta = ctx?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata {
        switch meta.opcode {
        case .text: self.enqueue(1, data)
        case .binary:
          // Bluetooth is slow: keep only the newest frame while the link is busy.
          if self.outBuf.count > 48_000 { self.waitingFrame = data } else { self.enqueue(2, data) }
        case .close: self.enqueue(3, Data()); self.end(); return
        default: break
        }
      }
      self.receive()
    }
  }

  func enqueue(_ type: UInt8, _ payload: Data) {
    var head = Data([type])
    var len = UInt32(payload.count).bigEndian
    head.append(Data(bytes: &len, count: 4))
    outBuf.append(head)
    outBuf.append(payload)
    flush()
  }

  func flush() {
    while output.hasSpaceAvailable && !outBuf.isEmpty {
      let n = outBuf.withUnsafeBytes { raw -> Int in
        output.write(raw.bindMemory(to: UInt8.self).baseAddress!, maxLength: min(raw.count, 8192))
      }
      if n <= 0 { break }
      outBuf.removeFirst(n)
    }
    if outBuf.isEmpty, let f = waitingFrame {
      waitingFrame = nil
      enqueue(2, f)
    }
  }

  func readInput() {
    var chunk = [UInt8](repeating: 0, count: 4096)
    while input.hasBytesAvailable {
      let n = input.read(&chunk, maxLength: chunk.count)
      if n <= 0 { break }
      inBuf.append(contentsOf: chunk[0..<n])
    }
    while inBuf.count >= 5 {
      let type = inBuf[inBuf.startIndex]
      let len = inBuf.subdata(in: inBuf.startIndex + 1 ..< inBuf.startIndex + 5).reduce(0) { ($0 << 8) | Int($1) }
      if len > 1 << 20 { end(); return }
      guard inBuf.count >= 5 + len else { break }
      let payload = inBuf.subdata(in: inBuf.startIndex + 5 ..< inBuf.startIndex + 5 + len)
      inBuf.removeFirst(5 + len)
      if type == 1 { if wsReady { wsSend(payload) } else { early.append(payload) } }
      else if type == 3 { end(); return }
    }
  }

  func stream(_ s: Stream, handle e: Stream.Event) {
    switch e {
    case .hasBytesAvailable: if s === input { readInput() }
    case .hasSpaceAvailable: if s === output { flush() }
    case .errorOccurred, .endEncountered: end()
    default: break
    }
  }

  func end() {
    if ended { return }
    ended = true
    ws?.cancel()
    for s in [input as Stream, output as Stream] { s.close(); s.remove(from: .main, forMode: .default) }
    onEnd(self)
  }
}

final class BLEPeripheral: NSObject, CBPeripheralManagerDelegate {
  var manager: CBPeripheralManager?
  var port = 0
  var name = "Updraft"
  var psm: CBL2CAPPSM = 0
  var wanted = false
  var bridges: [FrameBridge] = []
  var state = "off"

  func start(port: Int, name: String) {
    self.port = port
    self.name = name
    wanted = true
    if manager == nil { manager = CBPeripheralManager(delegate: self, queue: .main) }
    else if manager?.state == .poweredOn && psm == 0 { manager?.publishL2CAPChannel(withEncryption: true) }
  }

  func stop() {
    wanted = false
    guard let m = manager else { return }
    m.stopAdvertising()
    m.removeAllServices()
    if psm != 0 { m.unpublishL2CAPChannel(psm) }
    psm = 0
    for b in bridges { b.end() }
    bridges = []
  }

  func report(_ extra: [String: Any] = [:]) {
    var e: [String: Any] = ["event": "ble", "state": state, "connections": bridges.count]
    for (k, v) in extra { e[k] = v }
    emit(e)
  }

  func peripheralManagerDidUpdateState(_ m: CBPeripheralManager) {
    switch m.state {
    case .poweredOn:
      state = "on"
      if wanted && psm == 0 { m.publishL2CAPChannel(withEncryption: true) }
    case .poweredOff: state = "off"; psm = 0
    case .unauthorized: state = "unauthorized"
    case .unsupported: state = "unsupported"
    default: state = "starting"
    }
    report()
  }

  func peripheralManager(_ m: CBPeripheralManager, didPublishL2CAPChannel PSM: CBL2CAPPSM, error: Error?) {
    if let error { report(["error": error.localizedDescription]); return }
    psm = PSM
    var le = PSM.littleEndian
    let ch = CBMutableCharacteristic(type: blePSMUUID, properties: [.read], value: Data(bytes: &le, count: 2), permissions: [.readable])
    let svc = CBMutableService(type: bleServiceUUID, primary: true)
    svc.characteristics = [ch]
    m.add(svc)
  }

  func peripheralManager(_ m: CBPeripheralManager, didAdd service: CBService, error: Error?) {
    if let error { report(["error": error.localizedDescription]); return }
    m.startAdvertising([CBAdvertisementDataLocalNameKey: name, CBAdvertisementDataServiceUUIDsKey: [bleServiceUUID]])
  }

  func peripheralManagerDidStartAdvertising(_ m: CBPeripheralManager, error: Error?) {
    if let error { report(["error": error.localizedDescription]); return }
    state = "advertising"
    report(["psm": Int(psm)])
  }

  func peripheralManager(_ m: CBPeripheralManager, didOpen channel: CBL2CAPChannel?, error: Error?) {
    guard let channel, error == nil else { report(["error": error?.localizedDescription ?? "channel failed"]); return }
    attach(input: channel.inputStream, output: channel.outputStream, keep: channel)
  }

  func attach(input: InputStream, output: OutputStream, keep: AnyObject?) {
    let b = FrameBridge(input: input, output: output, port: port, keep: keep) { [weak self] done in
      self?.bridges.removeAll { $0 === done }
      self?.report()
    }
    bridges.append(b)
    b.start()
    report()
  }
}

let ble = BLEPeripheral()

// MARK: - Main

setvbuf(stdout, nil, _IONBF, 0)
let mode = CommandLine.arguments.dropFirst().first ?? "serve"
switch mode {
case "listen": listen()
default: serve()
}
