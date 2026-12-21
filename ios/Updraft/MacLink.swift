// The connection to Updraft on your Mac: finding it on the Wi-Fi, pairing,
// and one WebSocket that carries your requests, Claude's progress, approvals
// and live JPEG frames of the screen.
import Foundation
import Network
import UIKit

struct FoundMac: Identifiable, Hashable {
    let id: String
    let name: String
    let endpoint: NWEndpoint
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
                return FoundMac(id: name, name: shown, endpoint: r.endpoint)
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

/// Where a paired Mac is: its Bonjour name, and the last address that worked.
struct SavedMac: Codable, Equatable {
    var name: String
    var service: String?
    var host: String?
    var port: UInt16?
}

final class MacLink: ObservableObject {
    enum State: Equatable { case idle, connecting, connected, offline(String) }

    @Published var state: State = .idle
    @Published var frame: UIImage?
    @Published var status = ""
    @Published var working = false
    @Published var lines: [TranscriptLine] = []
    @Published var approval: Approval?
    @Published var pairError: String?
    @Published var saved: SavedMac?
    @Published var noVideo = false

    let isDemo: Bool
    private var conn: NWConnection?
    private var pendingPairCode: String?
    private var wantVideo = false
    private var retry: DispatchWorkItem?
    private var generation = 0
    private let queue = DispatchQueue(label: "updraft.link")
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
        saved = nil
        pairError = nil
        pendingPairCode = code
        open(mac.endpoint, savedName: mac.name, service: mac.id)
    }

    func pair(host: String, port: UInt16, code: String) {
        saved = nil
        pairError = nil
        pendingPairCode = code
        open(.hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port) ?? 47470),
             savedName: host, service: nil, host: host, port: port)
    }

    func connect() {
        if isDemo { state = .connected; demo?.start(); return }
        if conn != nil, state == .connected || state == .connecting { return }
        guard let mac = saved else { return }
        if let service = mac.service {
            open(.service(name: service, type: "_updraft._tcp", domain: "local.", interface: nil), savedName: mac.name, service: service)
        } else if let host = mac.host, let port = mac.port {
            open(.hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port) ?? 47470),
                 savedName: mac.name, service: nil, host: host, port: port)
        }
    }

    func disconnect() {
        retry?.cancel()
        generation += 1
        conn?.cancel()
        conn = nil
        if !isDemo { state = .idle }
    }

    func forgetMac() {
        disconnect()
        Keychain.delete("token")
        UserDefaults.standard.removeObject(forKey: "savedMac")
        saved = nil
        lines = []
        frame = nil
    }

    private var pendingSave: SavedMac?

    // A Bonjour name is resolved to an address first; the WebSocket then goes there.
    private func open(_ endpoint: NWEndpoint, savedName: String, service: String?, host: String? = nil, port: UInt16? = nil) {
        retry?.cancel()
        generation += 1
        let gen = generation
        conn?.cancel()
        state = .connecting
        pendingSave = SavedMac(name: savedName, service: service, host: host, port: port)
        if case .service = endpoint {
            // Prefer IPv4: a link-local IPv6 address can't be written into a URL reliably.
            let probeParams = NWParameters.tcp
            if let ip = probeParams.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options { ip.version = .v4 }
            let probe = NWConnection(to: endpoint, using: probeParams)
            probe.stateUpdateHandler = { [weak self] st in
                guard let self else { return }
                switch st {
                case .ready:
                    let remote = probe.currentPath?.remoteEndpoint
                    probe.cancel()
                    DispatchQueue.main.async {
                        guard gen == self.generation else { return }
                        if case let .hostPort(h, p)? = remote {
                            self.pendingSave?.host = Self.hostString(h)
                            self.pendingSave?.port = p.rawValue
                            self.openSocket(.hostPort(host: h, port: p), gen: gen)
                        } else {
                            self.openSocket(endpoint, gen: gen)
                        }
                    }
                case .failed, .waiting:
                    probe.cancel()
                    DispatchQueue.main.async {
                        guard gen == self.generation else { return }
                        // Fall back to the last address that worked.
                        if let h = self.saved?.host, let p = self.saved?.port {
                            self.openSocket(.hostPort(host: NWEndpoint.Host(h), port: NWEndpoint.Port(rawValue: p) ?? 47470), gen: gen)
                        } else {
                            self.offline("Can't reach your Mac. Check that it's awake, on the same Wi-Fi, and that Phone is on in Updraft's Settings.")
                        }
                    }
                default: break
                }
            }
            probe.start(queue: queue)
        } else {
            openSocket(endpoint, gen: gen)
        }
    }

    private static func hostString(_ h: NWEndpoint.Host) -> String {
        switch h {
        case .name(let n, _): return n
        case .ipv4(let a): return "\(a)"
        case .ipv6(let a): return "\(a)".components(separatedBy: "%").first ?? "\(a)"
        @unknown default: return "\(h)"
        }
    }

    private func openSocket(_ target: NWEndpoint, gen: Int) {
        // The WebSocket handshake needs a URL, so an address becomes ws://host:port/.
        var endpoint = target
        if case let .hostPort(h, p) = target {
            let hs = Self.hostString(h)
            if let url = URL(string: "ws://\(hs.contains(":") ? "[\(hs)]" : hs):\(p.rawValue)/") { endpoint = .url(url) }
        }
        let params = NWParameters.tcp
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        ws.maximumMessageSize = 16 * 1024 * 1024
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        let c = NWConnection(to: endpoint, using: params)
        conn = c
        c.stateUpdateHandler = { [weak self] st in
            DispatchQueue.main.async {
                guard let self, gen == self.generation else { return }
                switch st {
                case .ready:
                    if let code = self.pendingPairCode {
                        self.send(["type": "pair", "code": code, "device": UIDevice.current.name])
                    } else if let token = Keychain.read("token") {
                        self.send(["type": "hello", "token": token])
                    }
                    self.receive(on: c, gen: gen)
                case .failed(let e):
                    self.offline("Lost the connection to your Mac (\(e.localizedDescription)).")
                case .waiting(let e):
                    self.offline("Waiting for your Mac (\(e.localizedDescription)).")
                case .cancelled:
                    break
                default: break
                }
            }
        }
        c.start(queue: queue)
    }

    private func offline(_ why: String) {
        conn?.cancel()
        conn = nil
        working = false
        if pendingPairCode != nil {
            pendingPairCode = nil
            pairError = why
            state = .idle
            return
        }
        state = .offline(why)
        // Try again in a few seconds while the app is open.
        let work = DispatchWorkItem { [weak self] in
            guard let self, case .offline = self.state else { return }
            self.connect()
        }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
    }

    private func receive(on c: NWConnection, gen: Int) {
        c.receiveMessage { [weak self] data, context, _, error in
            guard let self else { return }
            if let error {
                DispatchQueue.main.async { if gen == self.generation { self.offline("Lost the connection to your Mac (\(error.localizedDescription)).") } }
                return
            }
            if let data, let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata {
                switch meta.opcode {
                case .binary:
                    if let img = UIImage(data: data) {
                        DispatchQueue.main.async { if gen == self.generation { self.frame = img; self.noVideo = false } }
                    }
                case .text:
                    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                        DispatchQueue.main.async { if gen == self.generation { self.handle(obj) } }
                    }
                case .close:
                    let code = meta.closeCode
                    DispatchQueue.main.async {
                        guard gen == self.generation else { return }
                        if case .privateCode(let n) = code, n == 4001 { self.unpaired(); return }
                        self.offline("Your Mac closed the connection.")
                    }
                    return
                default: break
                }
            }
            self.receive(on: c, gen: gen)
        }
    }

    private func unpaired() {
        let wasPairing = pendingPairCode != nil
        forgetMac()
        if !wasPairing { pairError = "This iPhone isn't paired with that Mac anymore. Pair it again." }
    }

    private func handle(_ m: [String: Any]) {
        let type = m["type"] as? String ?? ""
        let text = m["text"] as? String ?? ""
        switch type {
        case "paired":
            if let token = m["token"] as? String {
                Keychain.save("token", token)
                pendingPairCode = nil
                if var mac = pendingSave {
                    if let n = m["mac"] as? String { mac.name = n }
                    saved = mac
                    if let data = try? JSONEncoder().encode(mac) { UserDefaults.standard.set(data, forKey: "savedMac") }
                }
            }
        case "pair-failed":
            pairError = text
            pendingPairCode = nil
            disconnect()
        case "unpaired":
            unpaired()
        case "welcome":
            state = .connected
            if var mac = saved ?? pendingSave {
                if let n = m["mac"] as? String { mac.name = n }
                if let h = pendingSave?.host { mac.host = h; mac.port = pendingSave?.port }
                saved = mac
                if let data = try? JSONEncoder().encode(mac) { UserDefaults.standard.set(data, forKey: "savedMac") }
            }
            if let s = m["status"] as? [String: Any] { applyStatus(s) }
            if wantVideo { setVideo(true) }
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
        guard let c = conn, let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let ctx = NWConnection.ContentContext(identifier: "message", metadata: [meta])
        c.send(content: data, contentContext: ctx, isComplete: true, completion: .contentProcessed { _ in })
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
        let width = Int(UIScreen.main.nativeBounds.height.rounded()) // the long edge, for landscape
        send(["type": "video", "on": on, "maxWidth": min(1280, max(640, width))])
    }
}
