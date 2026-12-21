// The connection to Updraft on your Mac: finding it (Wi-Fi or Bluetooth),
// pairing, and one link that carries your requests, Claude's progress,
// approvals and live JPEG frames of the screen. Transports.swift has the links.
import Foundation
import Network
import UIKit

struct FoundMac: Identifiable, Hashable {
    let id: String
    let name: String
    let kind: LinkKind
    var endpoint: NWEndpoint? = nil
    var bleId: UUID? = nil
}

/// Finds Macs running Updraft on the local network (Bonjour, _updraft._tcp).
final class MacFinder: ObservableObject {
    @Published var macs: [FoundMac] = []
    @Published var problem: String?
    private var browser: NWBrowser?

    func start() {
        stop()
        let b = NWBrowser(for: .bonjour(type: "_updraft._tcp", domain: nil), using: .tcp)
        b.browseResultsChangedHandler = { [weak self] results, _ in
            let list: [FoundMac] = results.compactMap { r in
                guard case let .service(name, _, _, _) = r.endpoint else { return nil }
                let shown = name.hasPrefix("Updraft on ") ? String(name.dropFirst("Updraft on ".count)) : name
                return FoundMac(id: name, name: shown, kind: .wifi, endpoint: r.endpoint)
            }.sorted { $0.name < $1.name }
            DispatchQueue.main.async { self?.macs = list }
        }
        b.stateUpdateHandler = { [weak self] state in
            DispatchQueue.main.async {
                switch state {
                case .failed(let e), .waiting(let e):
                    self?.problem = "Can't look for your Mac (\(e.localizedDescription)). Allow Local Network for Updraft in Settings."
                case .ready:
                    self?.problem = nil
                default: break
                }
            }
        }
        b.start(queue: .main)
        browser = b
    }

    func stop() {
        browser?.cancel()
        browser = nil
    }
}

struct TranscriptLine: Identifiable, Equatable {
    enum Kind { case you, claude, note, error }
    let id = UUID()
    let kind: Kind
    let text: String
}

struct Approval: Identifiable, Equatable {
    let id: Int
    let action: String
    let allowAll: Bool
}

/// An AI and model the Mac can use, from its list.
struct ModelChoice: Identifiable, Hashable {
    var id: String { "\(engine)|\(model)" }
    let engine: String
    let model: String
    let label: String
    let group: String
    let ready: Bool
    let free: Bool
    let worked: Bool?
    let fix: String
    let note: String
}

/// Where a paired Mac is: its Bonjour name, the last address that worked, and
/// its Bluetooth identity once it has been reached that way.
struct SavedMac: Codable, Equatable {
    var name: String
    var service: String?
    var host: String?
    var port: UInt16?
    var bleId: String?
}

final class MacLink: ObservableObject {
    enum State: Equatable { case idle, connecting, connected, offline(String) }

    @Published var state: State = .idle
    @Published var via: LinkKind?
    @Published var frame: UIImage?
    @Published var status = ""
    @Published var working = false
    @Published var lines: [TranscriptLine] = []
    @Published var approval: Approval?
    @Published var pairError: String?
    @Published var saved: SavedMac?
    @Published var noVideo = false
    /// The AI doing the work, as the Mac names it: "Claude", "ChatGPT", "Gemini"…
    @Published var assistantName = "Claude"
    @Published var assistantModel = ""
    @Published var modelChoices: [ModelChoice] = []
    @Published var currentChoice = ""

    let isDemo: Bool
    private var transport: Transport?
    private var pendingPairCode: String?
    private var pendingSave: SavedMac?
    private var wantVideo = false
    private var retry: DispatchWorkItem?
    private var generation = 0
    private var demo: DemoScript?

    init(demo: Bool = false) {
        isDemo = demo
        if demo {
            saved = SavedMac(name: "Demo Mac")
            self.demo = DemoScript(link: self)
        } else if let data = UserDefaults.standard.data(forKey: "savedMac"),
                  let mac = try? JSONDecoder().decode(SavedMac.self, from: data),
                  Keychain.read("token") != nil {
            saved = mac
        }
    }

    var isPaired: Bool { saved != nil }

    // MARK: pairing and connecting

    func pair(with mac: FoundMac, code: String) {
        startPairing(code)
        switch mac.kind {
        case .wifi:
            guard let ep = mac.endpoint else { return }
            pendingSave = SavedMac(name: mac.name, service: mac.id)
            use(wifi(ep, last: nil))
        case .bluetooth:
            pendingSave = SavedMac(name: mac.name, bleId: mac.bleId?.uuidString)
            use(bluetooth(id: mac.bleId, name: mac.name))
        }
    }

    func pair(host: String, port: UInt16, code: String) {
        startPairing(code)
        pendingSave = SavedMac(name: host, host: host, port: port)
        use(wifi(.hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port) ?? 47470), last: nil))
    }

    /// A pairing link from the QR code in the Mac's Connect iPhone window:
    /// updraft://pair?code=123456&name=…&host=…&port=…
    /// Tries Wi-Fi to that address, then Bluetooth to a Mac with that name.
    @discardableResult
    func pair(link url: URL) -> Bool {
        guard url.scheme == "updraft", url.host == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
        let q = Dictionary(items.compactMap { i in i.value.map { (i.name, $0) } }, uniquingKeysWith: { a, _ in a })
        guard let code = q["code"], code.count == 6, code.allSatisfy(\.isNumber) else { return false }
        let name = q["name"]?.replacingOccurrences(of: "+", with: " ")
        startPairing(code)
        if let host = q["host"], let port = q["port"].flatMap(UInt16.init) {
            pendingSave = SavedMac(name: name ?? host, host: host, port: port)
            let t = wifi(.hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port) ?? 47470), last: nil)
            use(t) { [weak self] _ in
                guard let self, let name else { return self?.offline("Can't reach your Mac on this Wi-Fi.") ?? () }
                self.use(self.bluetooth(id: nil, name: name))
            }
        } else if let name {
            pendingSave = SavedMac(name: name)
            use(bluetooth(id: nil, name: name))
        } else {
            return false
        }
        return true
    }

    private var savedBeforePairing: SavedMac?

    private func startPairing(_ code: String) {
        disconnect()
        if saved != nil { savedBeforePairing = saved }
        saved = nil
        pairError = nil
        pendingPairCode = code
    }

    /// Wi-Fi first; if the Mac isn't on this network, Bluetooth.
    func connect() {
        if isDemo { state = .connected; demo?.start(); return }
        if transport != nil, state == .connected || state == .connecting { return }
        guard let mac = saved else { return }
        pendingSave = mac
        if let t = wifiTransport(for: mac) {
            use(t) { [weak self] _ in self?.useBluetooth(for: mac, afterWiFi: true) }
        } else {
            useBluetooth(for: mac)
        }
    }

    private func useBluetooth(for mac: SavedMac, afterWiFi: Bool = false) {
        triedWiFi = afterWiFi
        use(bluetooth(id: mac.bleId.flatMap(UUID.init(uuidString:)), name: mac.name))
    }
    private var triedWiFi = false

    private func wifiTransport(for mac: SavedMac) -> WiFiTransport? {
        let last = mac.host.flatMap { h in mac.port.map { (h, $0) } }
        if let service = mac.service {
            return wifi(.service(name: service, type: "_updraft._tcp", domain: "local.", interface: nil), last: last)
        }
        if let (h, p) = last {
            return wifi(.hostPort(host: NWEndpoint.Host(h), port: NWEndpoint.Port(rawValue: p) ?? 47470), last: nil)
        }
        return nil
    }

    private func wifi(_ endpoint: NWEndpoint, last: (String, UInt16)?) -> WiFiTransport {
        let t = WiFiTransport(target: endpoint, lastAddress: last)
        t.onResolved = { [weak self] host, port in
            self?.pendingSave?.host = host
            self?.pendingSave?.port = port
        }
        return t
    }

    private func bluetooth(id: UUID?, name: String?) -> BluetoothTransport {
        let t = BluetoothTransport(id: id, name: name)
        t.onIdentified = { [weak self] uuid in self?.pendingSave?.bleId = uuid.uuidString }
        return t
    }

    /// Starts a link. `otherwise` runs if it fails before connecting (the fallback).
    private func use(_ t: Transport, otherwise: ((String) -> Void)? = nil) {
        retry?.cancel()
        generation += 1
        let gen = generation
        transport?.cancel()
        transport = t
        state = .connecting
        var reachedMac = false
        t.onReady = { [weak self] in
            guard let self, gen == self.generation else { return }
            reachedMac = true
            if let code = self.pendingPairCode {
                self.send(["type": "pair", "code": code, "device": UIDevice.current.name, "via": t.kind.rawValue])
            } else if let token = Keychain.read("token") {
                self.send(["type": "hello", "token": token, "via": t.kind.rawValue])
            }
        }
        t.onText = { [weak self] data in
            guard let self, gen == self.generation,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            self.handle(obj)
        }
        t.onBinary = { [weak self] data in
            guard let self, gen == self.generation, let img = UIImage(data: data) else { return }
            self.frame = img
            self.noVideo = false
        }
        t.onFail = { [weak self] why in
            guard let self, gen == self.generation else { return }
            self.transport = nil
            if !reachedMac, let otherwise { otherwise(why) }
            else { self.offline(why) }
        }
        t.start()
    }

    func disconnect() {
        retry?.cancel()
        generation += 1
        transport?.cancel()
        transport = nil
        if !isDemo { state = .idle; via = nil }
    }

    func forgetMac() {
        disconnect()
        Keychain.delete("token")
        UserDefaults.standard.removeObject(forKey: "savedMac")
        saved = nil
        lines = []
        frame = nil
    }

    private func offline(_ why: String) {
        working = false
        via = nil
        if pendingPairCode != nil {
            pendingPairCode = nil
            pairError = why
            state = .idle
            // A failed pairing doesn't lose the Mac you had before.
            if let prev = savedBeforePairing, Keychain.read("token") != nil { saved = prev }
            savedBeforePairing = nil
            return
        }
        state = .offline(triedWiFi ? "Can't reach your Mac on this Wi-Fi or over Bluetooth. \(why)" : why)
        triedWiFi = false
        // Try again in a few seconds while the app is open.
        let work = DispatchWorkItem { [weak self] in
            guard let self, case .offline = self.state else { return }
            self.connect()
        }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
    }

    private func unpaired() {
        let wasPairing = pendingPairCode != nil
        forgetMac()
        if !wasPairing { pairError = "This iPhone isn't paired with that Mac anymore. Pair it again." }
    }

    private func remember(_ mac: SavedMac) {
        saved = mac
        if let data = try? JSONEncoder().encode(mac) { UserDefaults.standard.set(data, forKey: "savedMac") }
    }

    private func handle(_ m: [String: Any]) {
        let type = m["type"] as? String ?? ""
        let text = m["text"] as? String ?? ""
        switch type {
        case "paired":
            if let token = m["token"] as? String {
                Keychain.save("token", token)
                pendingPairCode = nil
                savedBeforePairing = nil
                if var mac = pendingSave {
                    if let n = m["mac"] as? String { mac.name = n }
                    remember(mac)
                }
            }
        case "pair-failed":
            pairError = text
            pendingPairCode = nil
            disconnect()
            if let prev = savedBeforePairing, Keychain.read("token") != nil { saved = prev }
            savedBeforePairing = nil
        case "unpaired":
            unpaired()
        case "welcome":
            state = .connected
            via = transport?.kind
            if var mac = pendingSave ?? saved {
                if let n = m["mac"] as? String { mac.name = n }
                remember(mac)
            }
            if let s = m["status"] as? [String: Any] { applyStatus(s) }
            if let a = m["assistant"] as? [String: Any] { applyAssistant(a) }
            if wantVideo { setVideo(true) }
        case "assistant":
            applyAssistant(m)
        case "models":
            let cur = m["current"] as? [String: Any] ?? [:]
            currentChoice = "\(cur["engine"] as? String ?? "")|\(cur["model"] as? String ?? "")"
            modelChoices = (m["options"] as? [[String: Any]] ?? []).map { o in
                ModelChoice(
                    engine: o["engine"] as? String ?? "", model: o["model"] as? String ?? "",
                    label: o["label"] as? String ?? "", group: o["group"] as? String ?? "",
                    ready: o["ready"] as? Bool ?? true, free: o["free"] as? Bool ?? false,
                    worked: o["worked"] as? Bool, fix: o["fix"] as? String ?? "", note: o["note"] as? String ?? "")
            }
        case "status":
            applyStatus(m)
        case "user":
            if (m["source"] as? String) != "phone", !text.isEmpty { add(.you, text) }
        case "progress":
            if !text.isEmpty { add(.note, text) }
        case "reply":
            if !text.isEmpty { add((m["kind"] as? String) == "error" ? .error : .claude, text) }
        case "error":
            if !text.isEmpty { add(.error, text) }
        case "remembered":
            if let note = m["note"] as? String { add(.note, "Remembered: \(note)") }
        case "confirm":
            if let id = m["id"] as? Int, let action = m["action"] as? String {
                approval = Approval(id: id, action: action, allowAll: m["allowAll"] as? Bool ?? false)
            }
        case "confirm-clear":
            if let id = m["id"] as? Int, approval?.id == id { approval = nil }
        case "novideo":
            noVideo = true
        default: break
        }
    }

    private func applyAssistant(_ a: [String: Any]) {
        if let n = a["name"] as? String, !n.isEmpty { assistantName = n }
        assistantModel = a["model"] as? String ?? ""
    }

    private func applyStatus(_ s: [String: Any]) {
        let st = s["state"] as? String ?? "idle"
        working = st != "idle"
        status = s["text"] as? String ?? ""
    }

    func add(_ kind: TranscriptLine.Kind, _ text: String) {
        lines.append(TranscriptLine(kind: kind, text: text))
        if lines.count > 60 { lines.removeFirst(lines.count - 60) }
    }

    // MARK: commands

    func send(_ obj: [String: Any]) {
        guard let t = transport, let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        t.send(text: data)
    }

    func submit(_ text: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        add(.you, t)
        if isDemo { demo?.run(t); return }
        send(["type": "submit", "text": t])
    }

    func stop() {
        if isDemo { demo?.stop(); return }
        send(["type": "stop"])
    }

    func newSession() {
        lines = []
        if !isDemo { send(["type": "new"]) }
    }

    /// Asks the Mac to switch to this AI and model.
    func choose(_ c: ModelChoice) {
        guard c.ready else { add(.error, c.fix); return }
        if isDemo { assistantModel = c.label; return }
        send(["type": "set-model", "engine": c.engine, "model": c.model])
        add(.note, "Switched to \(c.label).")
    }

    func refreshModels() { if !isDemo { send(["type": "models"]) } }

    func answer(_ ok: Bool, allTask: Bool = false) {
        guard let a = approval else { return }
        approval = nil
        if isDemo { demo?.answered(ok); return }
        if allTask { send(["type": "confirm", "id": a.id, "ok": "all"]) }
        else { send(["type": "confirm", "id": a.id, "ok": ok]) }
    }

    func setVideo(_ on: Bool) {
        wantVideo = on
        if isDemo { return }
        if transport?.kind == .bluetooth {
            // Bluetooth carries far less than Wi-Fi: small frames, a few a second.
            send(["type": "video", "on": on, "maxWidth": 480, "quality": 0.45, "fps": 3])
        } else {
            let width = Int(UIScreen.main.nativeBounds.height.rounded()) // the long edge, for landscape
            send(["type": "video", "on": on, "maxWidth": min(1280, max(640, width)), "quality": 0.6, "fps": 6])
        }
    }
}
